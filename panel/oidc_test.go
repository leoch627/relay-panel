package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	oidcTestSecret = "s3cret:/+ %"
	oidcTestCode   = "one-time-code"
)

// fakeOP 是最小的 OIDC 提供方；claims / userinfo / endpoints 可在用例里改写。
type fakeOP struct {
	t         *testing.T
	srv       *httptest.Server
	challenge string
	claims    map[string]any
	userinfo  map[string]any
	discovery map[string]any
	tokenHits int
	redirect  string // 非空时令牌端点返回跳转
}

func newFakeOP(t *testing.T) *fakeOP {
	op := &fakeOP{t: t}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, op.discovery)
	})
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		op.tokenHits++
		if op.redirect != "" {
			http.Redirect(w, r, op.redirect, http.StatusTemporaryRedirect)
			return
		}
		id, secret, _ := r.BasicAuth()
		id, _ = url.QueryUnescape(id)
		secret, _ = url.QueryUnescape(secret)
		sum := sha256.Sum256([]byte(r.PostFormValue("code_verifier")))
		if id != "relay" || secret != oidcTestSecret || r.PostFormValue("code") != oidcTestCode ||
			r.PostFormValue("client_secret") != "" ||
			r.PostFormValue("redirect_uri") != "https://panel.example.com/api/oidc/callback" ||
			base64.RawURLEncoding.EncodeToString(sum[:]) != op.challenge {
			errJSON(w, 400, "bad token request")
			return
		}
		payload, _ := json.Marshal(op.claims)
		writeJSON(w, 200, map[string]any{"access_token": "at", "token_type": "bearer",
			"id_token": "e30." + base64.RawURLEncoding.EncodeToString(payload) + ".sig"})
	})
	mux.HandleFunc("GET /userinfo", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer at" {
			errJSON(w, 401, "bad token")
			return
		}
		writeJSON(w, 200, op.userinfo)
	})
	op.srv = httptest.NewTLSServer(mux)
	t.Cleanup(op.srv.Close)
	op.discovery = map[string]any{"issuer": op.srv.URL, "authorization_endpoint": op.srv.URL + "/auth",
		"token_endpoint": op.srv.URL + "/token", "userinfo_endpoint": op.srv.URL + "/userinfo"}
	op.claims = map[string]any{"iss": op.srv.URL, "sub": "subject-1", "aud": []string{"relay"}, "azp": "relay",
		"exp": time.Now().Add(time.Hour).Unix()}
	op.userinfo = map[string]any{"sub": "subject-1", "preferred_username": "leo"}
	return op
}

func oidcTestAPI(t *testing.T, op *fakeOP) (*API, *http.ServeMux) {
	t.Helper()
	a, _, _ := testAPI(t)
	a.oidc = newOIDC(oidcConfig{Issuer: op.srv.URL, ClientID: "relay", ClientSecret: oidcTestSecret,
		RedirectURL: "https://panel.example.com/api/oidc/callback", AllowedUsers: []string{"leo"}}, op.srv.Client().Transport)
	mux := http.NewServeMux()
	a.Register(mux)
	return a, mux
}

func oidcGet(mux *http.ServeMux, target string, cookies ...*http.Cookie) *http.Response {
	r := httptest.NewRequest("GET", target, nil)
	for _, c := range cookies {
		r.AddCookie(c)
	}
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	return w.Result()
}

func findCookie(resp *http.Response, name string) *http.Cookie {
	for _, c := range resp.Cookies() {
		if c.Name == name {
			return c
		}
	}
	return nil
}

// start 走登录第一步，返回流程 Cookie 与授权请求参数，并让提供方按本次 nonce 签发令牌。
func (op *fakeOP) start(mux *http.ServeMux) (*http.Cookie, url.Values) {
	op.t.Helper()
	resp := oidcGet(mux, "/api/oidc/login")
	loc, err := resp.Location()
	if err != nil || !strings.HasPrefix(loc.String(), op.srv.URL+"/auth?") {
		op.t.Fatalf("login: HTTP %d, Location %q", resp.StatusCode, resp.Header.Get("Location"))
	}
	c := findCookie(resp, oidcCookieName)
	if c == nil || !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteLaxMode || c.MaxAge != 600 {
		op.t.Fatalf("流程 Cookie 属性不对: %+v", c)
	}
	q := loc.Query()
	op.challenge = q.Get("code_challenge")
	if _, fixed := op.claims["nonce"]; !fixed {
		op.claims["nonce"] = q.Get("nonce")
	}
	return c, q
}

func callbackURL(q url.Values) string {
	return "/api/oidc/callback?" + url.Values{"code": {oidcTestCode}, "state": {q.Get("state")}}.Encode()
}

func expectOIDCError(t *testing.T, resp *http.Response, code string) {
	t.Helper()
	if got, want := resp.Header.Get("Location"), "/?sso_error="+code; resp.StatusCode != http.StatusFound || got != want {
		t.Fatalf("HTTP %d, Location %q, want %q", resp.StatusCode, got, want)
	}
	if findCookie(resp, "panel_session") != nil {
		t.Fatal("失败的 SSO 登录不能下发会话")
	}
}

func TestOIDCSuccessAndReplay(t *testing.T) {
	op := newFakeOP(t)
	a, mux := oidcTestAPI(t, op)
	flow, q := op.start(mux)
	if q.Get("scope") != "openid profile" || q.Get("response_type") != "code" || q.Get("client_id") != "relay" ||
		q.Get("code_challenge_method") != "S256" || q.Get("redirect_uri") != "https://panel.example.com/api/oidc/callback" {
		t.Fatalf("授权请求参数不对: %v", q)
	}
	resp := oidcGet(mux, callbackURL(q), flow)
	session := findCookie(resp, "panel_session")
	if resp.StatusCode != http.StatusFound || resp.Header.Get("Location") != "/" || session == nil || !session.HttpOnly {
		t.Fatalf("HTTP %d, Location %q, session %v", resp.StatusCode, resp.Header.Get("Location"), session)
	}
	if c := findCookie(resp, oidcCookieName); c == nil || c.MaxAge >= 0 {
		t.Fatal("回调后应清除流程 Cookie")
	}
	if u := a.store.Auth(session.Value); u == nil || u.Username != "admin" {
		t.Fatalf("会话用户 = %v, want admin", u)
	}

	// 同一个回调地址和 Cookie 再来一次：必须拒绝，且不再请求令牌端点
	hits := op.tokenHits
	expectOIDCError(t, oidcGet(mux, callbackURL(q), flow), oidcErrState)
	if op.tokenHits != hits {
		t.Fatal("重放的授权码仍被送往令牌端点")
	}
}

func TestOIDCStateBinding(t *testing.T) {
	op := newFakeOP(t)
	a, mux := oidcTestAPI(t, op)

	flow, q := op.start(mux)
	expectOIDCError(t, oidcGet(mux, "/api/oidc/callback?code=x&state=wrong", flow), oidcErrState)
	// state 错过一次，这次登录即作废
	expectOIDCError(t, oidcGet(mux, callbackURL(q), flow), oidcErrState)

	_, q = op.start(mux)
	expectOIDCError(t, oidcGet(mux, callbackURL(q)), oidcErrState) // 没有 Cookie（别的浏览器）
	other, _ := op.start(mux)
	expectOIDCError(t, oidcGet(mux, callbackURL(q), other), oidcErrState) // 别人的 Cookie

	flow, q = op.start(mux)
	f, ok := a.oidc.open(flow.Value)
	if !ok {
		t.Fatal("流程 Cookie 解不开")
	}
	f.Expires = time.Now().Add(-time.Second).Unix()
	expired, err := a.oidc.seal(f)
	if err != nil {
		t.Fatal(err)
	}
	expectOIDCError(t, oidcGet(mux, callbackURL(q), &http.Cookie{Name: oidcCookieName, Value: expired}), oidcErrState)
	if op.tokenHits != 0 {
		t.Fatal("state 未通过时不应请求令牌端点")
	}
}

func TestOIDCRejects(t *testing.T) {
	cases := []struct {
		name   string
		change func(op *fakeOP, a *API)
		code   string
	}{
		{"nonce", func(op *fakeOP, _ *API) { op.claims["nonce"] = "other" }, oidcErrToken},
		{"iss", func(op *fakeOP, _ *API) { op.claims["iss"] = "https://evil.example" }, oidcErrToken},
		{"aud", func(op *fakeOP, _ *API) { op.claims["aud"] = "other" }, oidcErrToken},
		{"azp", func(op *fakeOP, _ *API) { op.claims["azp"] = "other" }, oidcErrToken},
		{"多个 aud 缺 azp", func(op *fakeOP, _ *API) {
			op.claims["aud"] = []string{"relay", "other"}
			delete(op.claims, "azp")
		}, oidcErrToken},
		{"exp 过期", func(op *fakeOP, _ *API) { op.claims["exp"] = time.Now().Add(-time.Hour).Unix() }, oidcErrToken},
		{"缺 exp", func(op *fakeOP, _ *API) { delete(op.claims, "exp") }, oidcErrToken},
		{"sub 不一致", func(op *fakeOP, _ *API) { op.userinfo["sub"] = "subject-2" }, oidcErrToken},
		{"sub 都缺失", func(op *fakeOP, _ *API) { delete(op.userinfo, "sub"); delete(op.claims, "sub") }, oidcErrToken},
		{"用户不在名单", func(op *fakeOP, _ *API) { op.userinfo["preferred_username"] = "mallory" }, oidcErrNotAllow},
		{"没有用户名", func(op *fakeOP, _ *API) { delete(op.userinfo, "preferred_username") }, oidcErrNotAllow},
		{"多个管理员", func(_ *fakeOP, a *API) { a.store.st.Users[1].IsAdmin = true }, oidcErrNoUser},
		{"本地用户不存在", func(_ *fakeOP, a *API) { a.oidc.cfg.LocalUser = "nobody" }, oidcErrNoUser},
		{"本地用户已禁用", func(_ *fakeOP, a *API) { a.store.st.Users[0].Disabled = true }, oidcErrNoUser},
		{"密钥错误", func(_ *fakeOP, a *API) { a.oidc.cfg.ClientSecret = "bad" }, oidcErrProvider},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			op := newFakeOP(t)
			a, mux := oidcTestAPI(t, op)
			tc.change(op, a)
			flow, q := op.start(mux)
			expectOIDCError(t, oidcGet(mux, callbackURL(q), flow), tc.code)
		})
	}
}

func TestOIDCLocalUser(t *testing.T) {
	op := newFakeOP(t)
	a, mux := oidcTestAPI(t, op)
	a.oidc.cfg.LocalUser = "Alice"
	a.store.st.Users[2].IsAdmin = true
	flow, q := op.start(mux)
	c := findCookie(oidcGet(mux, callbackURL(q), flow), "panel_session")
	if c == nil {
		t.Fatal("没有下发会话")
	}
	if u := a.store.Auth(c.Value); u == nil || u.Username != "alice" {
		t.Fatalf("会话用户 = %v, want alice", u)
	}
}

func TestOIDCProviderErrorIsNotReflected(t *testing.T) {
	op := newFakeOP(t)
	_, mux := oidcTestAPI(t, op)
	flow, q := op.start(mux)
	expectOIDCError(t, oidcGet(mux, "/api/oidc/callback?error=access_denied&error_description=%3Cb%3E&state="+q.Get("state"), flow), oidcErrDenied)
}

func TestOIDCDiscoveryChecks(t *testing.T) {
	for key, bad := range map[string]string{
		"issuer":                 "https://evil.example",
		"authorization_endpoint": "http://op.example/auth",
		"token_endpoint":         "http://op.example/token",
		"userinfo_endpoint":      "",
	} {
		t.Run(key, func(t *testing.T) {
			op := newFakeOP(t)
			_, mux := oidcTestAPI(t, op)
			good := op.discovery[key]
			op.discovery[key] = bad
			expectOIDCError(t, oidcGet(mux, "/api/oidc/login"), oidcErrProvider)
			op.discovery[key] = good
			op.start(mux) // 失败不缓存，恢复后立即可用
		})
	}
}

func TestOIDCDoesNotFollowRedirects(t *testing.T) {
	op := newFakeOP(t)
	_, mux := oidcTestAPI(t, op)
	followed := false
	evil := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { followed = true }))
	defer evil.Close()
	op.redirect = evil.URL
	flow, q := op.start(mux)
	expectOIDCError(t, oidcGet(mux, callbackURL(q), flow), oidcErrProvider)
	if followed {
		t.Fatal("令牌请求跟随了跳转")
	}
}

func TestOIDCProviderDown(t *testing.T) {
	op := newFakeOP(t)
	a, mux := oidcTestAPI(t, op)
	flow, q := op.start(mux)
	op.srv.Close()
	expectOIDCError(t, oidcGet(mux, callbackURL(q), flow), oidcErrProvider)
	a.oidc.endpoints = nil
	expectOIDCError(t, oidcGet(mux, "/api/oidc/login"), oidcErrProvider)

	if _, err := a.store.CreateUser("carol", "carol-password", false); err != nil {
		t.Fatal(err)
	}
	if w := testCall(t, mux, "POST", "/api/login", map[string]string{"username": "carol", "password": "carol-password"}); w.Code != 200 {
		t.Fatalf("身份提供方不可用时密码登录失败: HTTP %d", w.Code)
	}
}

func TestOIDCOff(t *testing.T) {
	_, mux, _ := testAPI(t)
	for _, path := range []string{"/api/oidc/login", "/api/oidc/callback?code=x&state=y"} {
		if resp := oidcGet(mux, path); resp.StatusCode != http.StatusNotFound {
			t.Fatalf("%s: HTTP %d, want 404", path, resp.StatusCode)
		}
	}
	status := func(mux *http.ServeMux) string {
		b, _ := io.ReadAll(oidcGet(mux, "/api/oidc/status").Body)
		return strings.TrimSpace(string(b))
	}
	if got := status(mux); got != `{"oidc":false}` {
		t.Fatalf("status = %s", got)
	}
	_, on := oidcTestAPI(t, newFakeOP(t))
	if got := status(on); got != `{"oidc":true}` {
		t.Fatalf("status = %s", got)
	}
}

// 匿名反复发起登录不能占用内存，也不能挤掉别人进行中的登录。
func TestOIDCAnonymousStartsDoNotEvictLogin(t *testing.T) {
	op := newFakeOP(t)
	a, mux := oidcTestAPI(t, op)
	flow, q := op.start(mux)
	for range oidcUsedMax + 10 {
		if resp := oidcGet(mux, "/api/oidc/login"); findCookie(resp, oidcCookieName) == nil {
			t.Fatalf("login: HTTP %d", resp.StatusCode)
		}
	}
	// 没有 Cookie 或 Cookie 是伪造的回调也不留记录
	oidcGet(mux, callbackURL(q))
	oidcGet(mux, callbackURL(q), &http.Cookie{Name: oidcCookieName, Value: "forged"})
	if n := len(a.oidc.used); n != 0 {
		t.Fatalf("匿名请求留下了 %d 条记录", n)
	}
	if resp := oidcGet(mux, callbackURL(q), flow); findCookie(resp, "panel_session") == nil {
		t.Fatalf("先发起的登录被挤掉: %q", resp.Header.Get("Location"))
	}
}

func TestOIDCFlowCookieSealed(t *testing.T) {
	o := newOIDC(oidcConfig{}, nil)
	value, flow, err := o.begin()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{flow.State, flow.Nonce, flow.Verifier} {
		if strings.Contains(string(raw), secret) {
			t.Fatal("Cookie 里能看到明文")
		}
	}
	for i := range raw {
		bad := slices.Clone(raw)
		bad[i] ^= 1
		if _, ok := o.take(base64.RawURLEncoding.EncodeToString(bad)); ok {
			t.Fatalf("改动第 %d 字节后仍被接受", i)
		}
	}
	for _, bad := range []string{"", "!", "AAAA"} {
		if _, ok := o.take(bad); ok {
			t.Fatalf("接受了无效 Cookie %q", bad)
		}
	}
	if _, ok := newOIDC(oidcConfig{}, nil).take(value); ok {
		t.Fatal("其他进程的 Cookie 不应被接受")
	}
	if got, ok := o.take(value); !ok || got != flow {
		t.Fatal("原 Cookie 应仍可用")
	}
	if _, ok := o.take(value); ok {
		t.Fatal("同一个 Cookie 用了两次")
	}
}

func TestOIDCUsedStatesBounded(t *testing.T) {
	o := newOIDC(oidcConfig{}, nil)
	take := func() {
		t.Helper()
		value, _, err := o.begin()
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := o.take(value); !ok {
			t.Fatal("新登录被拒绝")
		}
	}
	for range oidcUsedMax + 10 {
		take()
	}
	if len(o.used) != oidcUsedMax {
		t.Fatalf("used = %d, want %d", len(o.used), oidcUsedMax)
	}
	for state := range o.used {
		o.used[state] = time.Now().Add(-time.Second).Unix()
	}
	take()
	if len(o.used) != 1 {
		t.Fatalf("过期记录没有清理: %d", len(o.used))
	}
}

func TestParseOIDCConfig(t *testing.T) {
	full := map[string]string{"OIDC_ISSUER": "https://auth.example.com", "OIDC_CLIENT_ID": "relay",
		"OIDC_CLIENT_SECRET": "topsecret", "OIDC_REDIRECT_URL": "https://panel.example.com/api/oidc/callback",
		"OIDC_ALLOWED_USERS": " leo, ,bob "}
	parse := func(override map[string]string) (*oidcConfig, string) {
		return parseOIDCConfig(func(k string) string {
			if v, ok := override[k]; ok {
				return v
			}
			return full[k]
		})
	}
	cfg, problem := parse(nil)
	if cfg == nil || problem != "" || !slices.Equal(cfg.AllowedUsers, []string{"leo", "bob"}) {
		t.Fatalf("cfg=%+v problem=%q", cfg, problem)
	}
	if cfg, problem := parseOIDCConfig(func(string) string { return "" }); cfg != nil || problem != "" {
		t.Fatalf("全部未设置时应静默关闭: %+v %q", cfg, problem)
	}
	for key, value := range map[string]string{"OIDC_CLIENT_ID": "", "OIDC_ALLOWED_USERS": " , ",
		"OIDC_ISSUER": "http://auth.example.com", "OIDC_REDIRECT_URL": "https://panel.example.com/"} {
		cfg, problem := parse(map[string]string{key: value})
		if cfg != nil || !strings.Contains(problem, key) || strings.Contains(problem, "topsecret") {
			t.Fatalf("%s=%q: cfg=%v problem=%q", key, value, cfg, problem)
		}
	}
}
