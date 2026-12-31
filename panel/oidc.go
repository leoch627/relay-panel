package main

// OIDC 单点登录（可选，与密码登录并存）：授权码流程 + PKCE S256 + state + nonce。
// 五个必填环境变量都配置后才启用；身份提供方不可用时只影响 SSO，不影响启动和密码登录。

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	oidcCallbackPath = "/api/oidc/callback"
	oidcCookieName   = "relay_panel_oidc"
	oidcCookiePath   = "/api/oidc/"
	oidcFlowTTL      = 10 * time.Minute
	oidcUsedMax      = 4096 // 已用 state 的记录上限，超过时丢弃最早到期的
	oidcHTTPTimeout  = 8 * time.Second
	oidcBodyLimit    = 1 << 20
	oidcClockSkew    = time.Minute
)

// 失败时带回登录页的固定错误码，中文提示在 frontend/src/lib/sso.ts。
const (
	oidcErrState    = "state"       // 登录已过期或不是从本浏览器发起
	oidcErrDenied   = "denied"      // 身份提供方返回了 error
	oidcErrProvider = "provider"    // 连不上身份提供方或响应异常
	oidcErrToken    = "token"       // 令牌校验未通过
	oidcErrNotAllow = "not_allowed" // 不在 OIDC_ALLOWED_USERS 里
	oidcErrNoUser   = "no_user"     // 找不到可登录的面板用户
	oidcErrServer   = "server"      // 面板内部错误
)

type oidcConfig struct {
	Issuer       string
	ClientID     string
	ClientSecret string
	RedirectURL  string
	AllowedUsers []string
	LocalUser    string // 空表示唯一的管理员
}

// oidcFlow 是一次进行中的登录，加密后整个放在浏览器的 Cookie 里，面板不保存；
// 因此匿名反复发起登录不占内存，也挤不掉别人的登录。
type oidcFlow struct {
	State    string `json:"s"`
	Nonce    string `json:"n"`
	Verifier string `json:"v"`
	Expires  int64  `json:"e"` // Unix 秒
}

type oidcEndpoints struct {
	Issuer        string `json:"issuer"`
	Authorization string `json:"authorization_endpoint"`
	Token         string `json:"token_endpoint"`
	UserInfo      string `json:"userinfo_endpoint"`
}

type OIDC struct {
	cfg    oidcConfig
	client *http.Client
	aead   cipher.AEAD // 流程 Cookie 的密钥，每次启动随机生成

	mu        sync.Mutex
	used      map[string]int64 // 已用过的 state → 到期时间，只有持有效 Cookie 的回调才会写入
	endpoints *oidcEndpoints   // 只缓存成功的结果
}

// oidcError 的 reason 只进日志，且只由面板自己的文字组成，不含授权码、令牌或密钥。
type oidcError struct{ code, reason string }

func (e *oidcError) Error() string { return e.reason }

func oidcFail(code, format string, args ...any) error {
	return &oidcError{code: code, reason: fmt.Sprintf(format, args...)}
}

// LoadOIDC 从环境变量读取配置；未启用时返回 nil，只配了一部分或写错时打一条警告。
func LoadOIDC() *OIDC {
	cfg, problem := parseOIDCConfig(os.Getenv)
	if problem != "" {
		log.Printf("[oidc] SSO 未启用：%s", problem)
	}
	if cfg == nil {
		return nil
	}
	log.Printf("[oidc] SSO 已启用")
	return newOIDC(*cfg, http.DefaultTransport)
}

func parseOIDCConfig(getenv func(string) string) (*oidcConfig, string) {
	get := func(k string) string { return strings.TrimSpace(getenv(k)) }
	cfg := &oidcConfig{
		Issuer:       get("OIDC_ISSUER"),
		ClientID:     get("OIDC_CLIENT_ID"),
		ClientSecret: get("OIDC_CLIENT_SECRET"),
		RedirectURL:  get("OIDC_REDIRECT_URL"),
		LocalUser:    get("OIDC_LOCAL_USER"),
	}
	for _, name := range strings.Split(getenv("OIDC_ALLOWED_USERS"), ",") {
		if name = strings.TrimSpace(name); name != "" {
			cfg.AllowedUsers = append(cfg.AllowedUsers, name)
		}
	}
	required := []struct {
		name string
		set  bool
	}{
		{"OIDC_ISSUER", cfg.Issuer != ""},
		{"OIDC_CLIENT_ID", cfg.ClientID != ""},
		{"OIDC_CLIENT_SECRET", cfg.ClientSecret != ""},
		{"OIDC_REDIRECT_URL", cfg.RedirectURL != ""},
		{"OIDC_ALLOWED_USERS", len(cfg.AllowedUsers) > 0},
	}
	var missing []string
	for _, v := range required {
		if !v.set {
			missing = append(missing, v.name)
		}
	}
	if len(missing) == len(required) {
		return nil, ""
	}
	if len(missing) > 0 {
		return nil, "缺少环境变量 " + strings.Join(missing, "、")
	}
	if !isHTTPSURL(cfg.Issuer) {
		return nil, "OIDC_ISSUER 必须是 https 地址"
	}
	u, err := url.Parse(cfg.RedirectURL)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.Path != oidcCallbackPath {
		return nil, "OIDC_REDIRECT_URL 必须是以 " + oidcCallbackPath + " 结尾的完整地址"
	}
	return cfg, ""
}

func isHTTPSURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && u.Scheme == "https" && u.Host != "" && u.User == nil && u.Fragment == ""
}

func newOIDC(cfg oidcConfig, transport http.RoundTripper) *OIDC {
	key := make([]byte, 32)
	_, _ = rand.Read(key) // Go 1.24 起不会返回错误，系统随机源故障时直接终止进程
	block, err := aes.NewCipher(key)
	if err != nil {
		panic(err) // 密钥长度固定为 32，不会发生
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		panic(err)
	}
	return &OIDC{
		cfg:  cfg,
		aead: aead,
		used: map[string]int64{},
		client: &http.Client{
			Transport: transport,
			Timeout:   oidcHTTPTimeout,
			// 不跟随跳转：避免把客户端密钥、授权码或令牌带到别的地址
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

func oidcRandom() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// begin 生成一次新的登录，返回加密后的 Cookie 值。
func (o *OIDC) begin() (string, oidcFlow, error) {
	var v [3]string
	for i := range v {
		s, err := oidcRandom()
		if err != nil {
			return "", oidcFlow{}, err
		}
		v[i] = s
	}
	flow := oidcFlow{State: v[0], Nonce: v[1], Verifier: v[2], Expires: time.Now().Add(oidcFlowTTL).Unix()}
	sealed, err := o.seal(flow)
	return sealed, flow, err
}

func (o *OIDC) seal(flow oidcFlow) (string, error) {
	plain, err := json.Marshal(flow)
	if err != nil {
		return "", err
	}
	iv := make([]byte, o.aead.NonceSize())
	if _, err := rand.Read(iv); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(o.aead.Seal(iv, iv, plain, []byte(oidcCookieName))), nil
}

func (o *OIDC) open(value string) (oidcFlow, bool) {
	var flow oidcFlow
	data, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil || len(data) < o.aead.NonceSize() {
		return flow, false
	}
	n := o.aead.NonceSize()
	plain, err := o.aead.Open(nil, data[:n], data[n:], []byte(oidcCookieName))
	if err != nil {
		return flow, false
	}
	return flow, json.Unmarshal(plain, &flow) == nil
}

// take 解开 Cookie 并作废这次登录，保证 state / nonce / verifier 只能用一次。
// 记录满时丢弃最早到期的而不是拒绝登录：被丢弃的 Cookie 仍只对持有它的浏览器有效，
// 且授权码在身份提供方那边也只能用一次。
func (o *OIDC) take(value string) (oidcFlow, bool) {
	flow, ok := o.open(value)
	now := time.Now().Unix()
	if !ok || now >= flow.Expires {
		return oidcFlow{}, false
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if _, dup := o.used[flow.State]; dup {
		return oidcFlow{}, false
	}
	if len(o.used) >= oidcUsedMax {
		oldest := ""
		for state, exp := range o.used {
			if now >= exp {
				delete(o.used, state)
			} else if oldest == "" || exp < o.used[oldest] {
				oldest = state
			}
		}
		if len(o.used) >= oidcUsedMax {
			delete(o.used, oldest)
		}
	}
	o.used[flow.State] = flow.Expires
	return flow, true
}

// fetchJSON 执行请求并解析 JSON；错误里不带响应内容和请求地址。
func (o *OIDC) fetchJSON(req *http.Request, what string, v any) error {
	req.Header.Set("Accept", "application/json")
	resp, err := o.client.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return oidcFail(oidcErrProvider, "%s请求失败: %v", what, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return oidcFail(oidcErrProvider, "%s返回 HTTP %d", what, resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, oidcBodyLimit))
	if err != nil {
		return oidcFail(oidcErrProvider, "%s响应读取失败", what)
	}
	if json.Unmarshal(data, v) != nil {
		return oidcFail(oidcErrProvider, "%s响应不是有效的 JSON", what)
	}
	return nil
}

func (o *OIDC) discover(ctx context.Context) (*oidcEndpoints, error) {
	o.mu.Lock()
	cached := o.endpoints
	o.mu.Unlock()
	if cached != nil {
		return cached, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(o.cfg.Issuer, "/")+"/.well-known/openid-configuration", nil)
	if err != nil {
		return nil, oidcFail(oidcErrProvider, "OIDC_ISSUER 地址无效")
	}
	var ep oidcEndpoints
	if err := o.fetchJSON(req, "发现文档", &ep); err != nil {
		return nil, err
	}
	if ep.Issuer != o.cfg.Issuer {
		return nil, oidcFail(oidcErrProvider, "发现文档的 issuer 与 OIDC_ISSUER 不一致")
	}
	if !isHTTPSURL(ep.Authorization) || !isHTTPSURL(ep.Token) || !isHTTPSURL(ep.UserInfo) {
		return nil, oidcFail(oidcErrProvider, "发现文档缺少端点或端点不是 https")
	}
	o.mu.Lock()
	o.endpoints = &ep
	o.mu.Unlock()
	return &ep, nil
}

func (o *OIDC) authURL(ep *oidcEndpoints, flow oidcFlow) (string, error) {
	u, err := url.Parse(ep.Authorization)
	if err != nil {
		return "", err
	}
	challenge := sha256.Sum256([]byte(flow.Verifier))
	q := u.Query()
	q.Set("response_type", "code")
	q.Set("client_id", o.cfg.ClientID)
	q.Set("redirect_uri", o.cfg.RedirectURL)
	q.Set("scope", "openid profile")
	q.Set("state", flow.State)
	q.Set("nonce", flow.Nonce)
	q.Set("code_challenge", base64.RawURLEncoding.EncodeToString(challenge[:]))
	q.Set("code_challenge_method", "S256")
	u.RawQuery = q.Encode()
	return u.String(), nil
}

// identify 用授权码换取令牌并返回 preferred_username。
func (o *OIDC) identify(ctx context.Context, code string, flow oidcFlow) (string, error) {
	ep, err := o.discover(ctx)
	if err != nil {
		return "", err
	}
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {o.cfg.RedirectURL},
		"code_verifier": {flow.Verifier},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ep.Token, strings.NewReader(form.Encode()))
	if err != nil {
		return "", oidcFail(oidcErrProvider, "令牌端点地址无效")
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	// client_secret_basic 要求两段先各自做表单编码（RFC 6749 2.3.1）
	req.SetBasicAuth(url.QueryEscape(o.cfg.ClientID), url.QueryEscape(o.cfg.ClientSecret))
	var tok struct {
		AccessToken string `json:"access_token"`
		TokenType   string `json:"token_type"`
		IDToken     string `json:"id_token"`
	}
	if err := o.fetchJSON(req, "令牌端点", &tok); err != nil {
		return "", err
	}
	if tok.AccessToken == "" || !strings.EqualFold(tok.TokenType, "Bearer") {
		return "", oidcFail(oidcErrToken, "令牌端点没有返回可用的 access token")
	}
	sub, err := o.verifyIDToken(tok.IDToken, flow.Nonce, time.Now())
	if err != nil {
		return "", err
	}

	req, err = http.NewRequestWithContext(ctx, http.MethodGet, ep.UserInfo, nil)
	if err != nil {
		return "", oidcFail(oidcErrProvider, "userinfo 端点地址无效")
	}
	req.Header.Set("Authorization", "Bearer "+tok.AccessToken)
	var info struct {
		Sub      string `json:"sub"`
		Username string `json:"preferred_username"`
	}
	if err := o.fetchJSON(req, "userinfo 端点", &info); err != nil {
		return "", err
	}
	if info.Sub != sub {
		return "", oidcFail(oidcErrToken, "userinfo 的 sub 与 ID token 不一致")
	}
	return info.Username, nil
}

// oidcAudience 兼容 aud 的两种写法：单个字符串或数组。
type oidcAudience []string

func (a *oidcAudience) UnmarshalJSON(data []byte) error {
	var one string
	if json.Unmarshal(data, &one) == nil {
		*a = oidcAudience{one}
		return nil
	}
	var many []string
	if err := json.Unmarshal(data, &many); err != nil {
		return err
	}
	*a = many
	return nil
}

// verifyIDToken 校验 ID token 的声明并返回 sub。
//
// 这里不验签名：ID token 由面板经 TLS 直接从令牌端点取得，OIDC Core 3.1.3.7 第 6 条
// 允许用 TLS 服务器校验代替签名校验。discover 已保证令牌端点是 https；
// 若以后改为从浏览器等其它途径接收 ID token，必须补上签名校验。
func (o *OIDC) verifyIDToken(raw, nonce string, now time.Time) (string, error) {
	parts := strings.Split(raw, ".")
	if len(parts) != 3 {
		return "", oidcFail(oidcErrToken, "ID token 缺失或格式错误")
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return "", oidcFail(oidcErrToken, "ID token 格式错误")
	}
	var c struct {
		Iss   string       `json:"iss"`
		Sub   string       `json:"sub"`
		Aud   oidcAudience `json:"aud"`
		Azp   *string      `json:"azp"`
		Exp   float64      `json:"exp"`
		Nonce string       `json:"nonce"`
	}
	if json.Unmarshal(payload, &c) != nil {
		return "", oidcFail(oidcErrToken, "ID token 声明格式错误")
	}
	switch {
	case c.Iss != o.cfg.Issuer:
		return "", oidcFail(oidcErrToken, "ID token 的 iss 不匹配")
	case !slices.Contains(c.Aud, o.cfg.ClientID):
		return "", oidcFail(oidcErrToken, "ID token 的 aud 不匹配")
	case c.Azp != nil && *c.Azp != o.cfg.ClientID, c.Azp == nil && len(c.Aud) > 1:
		return "", oidcFail(oidcErrToken, "ID token 的 azp 不匹配")
	case float64(now.Add(-oidcClockSkew).Unix()) >= c.Exp:
		return "", oidcFail(oidcErrToken, "ID token 已过期")
	case subtle.ConstantTimeCompare([]byte(c.Nonce), []byte(nonce)) != 1:
		return "", oidcFail(oidcErrToken, "ID token 的 nonce 不匹配")
	case c.Sub == "":
		return "", oidcFail(oidcErrToken, "ID token 缺少 sub")
	}
	return c.Sub, nil
}

// ---------- HTTP ----------

// handleOIDCStatus 无需登录，供登录页判断是否显示 SSO 按钮。
func (a *API) handleOIDCStatus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, map[string]bool{"oidc": a.oidc != nil})
}

func (o *OIDC) setCookie(w http.ResponseWriter, r *http.Request, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name:     oidcCookieName,
		Value:    value,
		Path:     oidcCookiePath,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   requestIsHTTPS(r) || strings.HasPrefix(o.cfg.RedirectURL, "https://"),
		MaxAge:   maxAge,
	})
}

// oidcRedirectError 只把固定错误码带回登录页；跳转目标始终是面板首页。
func oidcRedirectError(w http.ResponseWriter, r *http.Request, err error) {
	code := oidcErrServer
	var oe *oidcError
	if errors.As(err, &oe) {
		code = oe.code
	}
	log.Printf("[oidc] SSO 登录失败（%s）: %v", code, err)
	http.Redirect(w, r, "/?sso_error="+code, http.StatusFound)
}

func (a *API) handleOIDCLogin(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	ep, err := a.oidc.discover(r.Context())
	if err != nil {
		oidcRedirectError(w, r, err)
		return
	}
	id, flow, err := a.oidc.begin()
	if err != nil {
		oidcRedirectError(w, r, err)
		return
	}
	target, err := a.oidc.authURL(ep, flow)
	if err != nil {
		oidcRedirectError(w, r, err)
		return
	}
	a.oidc.setCookie(w, r, id, int(oidcFlowTTL/time.Second))
	http.Redirect(w, r, target, http.StatusFound)
}

func (a *API) handleOIDCCallback(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	a.oidc.setCookie(w, r, "", -1)
	token, u, err := a.finishOIDC(r)
	if err != nil {
		oidcRedirectError(w, r, err)
		return
	}
	log.Printf("[oidc] SSO 登录成功: %s", u.Username)
	setSessionCookie(w, r, token)
	http.Redirect(w, r, "/", http.StatusFound)
}

func (a *API) finishOIDC(r *http.Request) (string, *User, error) {
	c, err := r.Cookie(oidcCookieName)
	if err != nil {
		return "", nil, oidcFail(oidcErrState, "缺少登录 Cookie")
	}
	flow, ok := a.oidc.take(c.Value)
	if !ok {
		return "", nil, oidcFail(oidcErrState, "登录已过期或已使用")
	}
	q := r.URL.Query()
	if subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(flow.State)) != 1 {
		return "", nil, oidcFail(oidcErrState, "state 不匹配")
	}
	if q.Has("error") {
		return "", nil, oidcFail(oidcErrDenied, "身份提供方拒绝了登录")
	}
	code := q.Get("code")
	if code == "" {
		return "", nil, oidcFail(oidcErrProvider, "回调缺少授权码")
	}
	name, err := a.oidc.identify(r.Context(), code, flow)
	if err != nil {
		return "", nil, err
	}
	if name == "" || !slices.Contains(a.oidc.cfg.AllowedUsers, name) {
		return "", nil, oidcFail(oidcErrNotAllow, "用户 %.64q 不在 OIDC_ALLOWED_USERS 中", name)
	}
	token, u, err := a.store.LoginSSO(a.oidc.cfg.LocalUser)
	if errors.Is(err, ErrSSOUser) {
		return "", nil, oidcFail(oidcErrNoUser, "%v", err)
	}
	return token, u, err
}
