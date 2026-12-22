package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const testBotToken = "123456789:AAEabcdefghijklmnopqrstuvwxyz012345"

// alertRig 用假时钟、假 Telegram 和真实 Store 驱动告警器。
type alertRig struct {
	t      *testing.T
	al     *Alerter
	store  *Store
	dir    string
	clock  time.Time
	srv    *httptest.Server
	mu     sync.Mutex
	msgs   []string
	status int    // 非 0 时 Telegram 返回该错误码
	body   string // 错误响应体
	onSend func()

	online map[int64]bool    // 在线并持续上报的节点
	probes map[string]string // 规则 -> ok / fail / soft
	units  map[string]UnitStatus
}

func newAlertRig(t *testing.T, nodes ...string) *alertRig {
	t.Helper()
	g := &alertRig{t: t, dir: t.TempDir(), clock: time.Now(), online: map[int64]bool{}, probes: map[string]string{}, units: map[string]UnitStatus{}}
	g.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/bot"+testBotToken+"/sendMessage" {
			t.Errorf("unexpected Telegram call %s", r.URL.Path)
		}
		var m struct {
			ChatID string `json:"chat_id"`
			Text   string `json:"text"`
		}
		_ = json.NewDecoder(r.Body).Decode(&m)
		if g.onSend != nil {
			g.onSend()
		}
		g.mu.Lock()
		defer g.mu.Unlock()
		if g.status != 0 {
			w.WriteHeader(g.status)
			_, _ = io.WriteString(w, g.body)
			return
		}
		g.msgs = append(g.msgs, m.Text)
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	t.Cleanup(g.srv.Close)
	s, err := LoadStore(filepath.Join(g.dir, "panel.json"))
	if err != nil {
		t.Fatal(err)
	}
	g.store = s
	for _, name := range nodes {
		n, err := s.CreateNode(name)
		if err != nil {
			t.Fatal(err)
		}
		g.online[n.ID] = true
	}
	g.start()
	g.configure(func(*alertConfigDTO) {})
	return g
}

// start 模拟主控（重新）启动：告警器从磁盘加载。
func (g *alertRig) start() {
	g.al = NewAlerter(g.store, filepath.Join(g.dir, "alerts.json"))
	g.al.now = func() time.Time { return g.clock }
	g.al.base = g.clock
	g.al.localProbe = func(tag string) *ProbeResult { return g.probe(tag) }
	g.al.localStatus = func(tag string) UnitStatus { return g.unit(tag) }
}

func (g *alertRig) configure(edit func(*alertConfigDTO)) {
	g.t.Helper()
	d := alertConfigDTO{Token: testBotToken, ChatID: "42", APIBase: g.srv.URL, Node: true, Probe: true, Quota: true, Down: true, NodeMinutes: 3, RuleMinutes: 5}
	edit(&d)
	if _, err := g.al.UpdateConfig(d); err != nil {
		g.t.Fatal(err)
	}
}

// 测活每分钟出一次新结果
func (g *alertRig) probe(tag string) *ProbeResult {
	v := g.probes[tag]
	if v == "" {
		v = "ok"
	}
	return &ProbeResult{Ok: v == "ok", Soft: v == "soft", At: g.clock.Truncate(time.Minute).Format(time.RFC3339)}
}

func (g *alertRig) unit(tag string) UnitStatus {
	if u, ok := g.units[tag]; ok {
		return u
	}
	return UnitStatus{Active: "active", Restarts: "0"}
}

func (g *alertRig) rule(tag string, node int64, host string, edit ...func(*Rule)) {
	g.t.Helper()
	r := &Rule{Tag: tag, NodeID: node, OwnerID: 1, ListenIP: "0.0.0.0", ListenPort: 20000 + len(g.store.ListRules(0, true)),
		RemoteHost: host, RemoteTCPPort: 443, EnableTCP: true, DesiredState: "running"}
	for _, f := range edit {
		f(r)
	}
	if err := g.store.UpsertRule(r); err != nil {
		g.t.Fatal(err)
	}
}

func (g *alertRig) heartbeat() {
	g.store.mu.Lock()
	defer g.store.mu.Unlock()
	for _, n := range g.store.st.Nodes {
		if !g.online[n.ID] {
			continue
		}
		rep := NodeReport{At: g.clock, Statuses: map[string]UnitStatus{}, Probes: map[string]*ProbeResult{}}
		for _, r := range g.store.st.Rules {
			if r.NodeID == n.ID {
				rep.Statuses[r.Tag] = g.unit(r.Tag)
				rep.Probes[r.Tag] = g.probe(r.Tag)
			}
		}
		data, _ := json.Marshal(&rep)
		n.LastSeen, n.ReportJSON = g.clock, string(data)
	}
}

// run 让时间前进 d，每 15 秒一轮，返回这段时间里送达的消息。
func (g *alertRig) run(d time.Duration) []string {
	g.t.Helper()
	g.mu.Lock()
	before := len(g.msgs)
	g.mu.Unlock()
	for end := g.clock.Add(d); g.clock.Before(end); {
		g.clock = g.clock.Add(alertTick)
		g.heartbeat()
		g.al.Tick()
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]string(nil), g.msgs[before:]...)
}

func (g *alertRig) quiet(d time.Duration, why string) {
	g.t.Helper()
	if got := g.run(d); len(got) != 0 {
		g.t.Fatalf("%s: unexpected messages %q", why, got)
	}
}

func (g *alertRig) one(d time.Duration, want ...string) string {
	g.t.Helper()
	got := g.run(d)
	if len(got) != 1 {
		g.t.Fatalf("want exactly 1 message with %q, got %d: %q", want, len(got), got)
	}
	for _, w := range want {
		if !strings.Contains(got[0], w) {
			g.t.Fatalf("message %q lacks %q", got[0], w)
		}
	}
	return got[0]
}

func TestAlertNodeOfflineAndRecovery(t *testing.T) {
	g := newAlertRig(t, "hk", "jp")
	g.rule("a", 1, "1.1.1.1")
	g.rule("b", 1, "1.1.1.2")
	g.quiet(10*time.Minute, "healthy")
	g.online[1] = false
	g.quiet(150*time.Second, "below threshold")
	msg := g.one(2*time.Minute, "【掉线】中转节点 hk", "影响 2 条规则")
	if strings.Contains(msg, "jp") || strings.Contains(msg, "不通") || strings.Contains(msg, "未运行") {
		t.Fatalf("unrelated content: %q", msg)
	}
	g.quiet(3*time.Hour, "one message per incident")
	g.online[1] = true
	g.one(5*time.Minute, "【恢复】中转节点 hk，掉线了 3 小时")
	g.quiet(time.Hour, "after recovery")
}

func TestAlertAllNodesOfflineIsOneMessageWithHint(t *testing.T) {
	g := newAlertRig(t, "hk", "jp")
	g.run(time.Minute)
	g.online = map[int64]bool{}
	g.one(5*time.Minute, "hk", "jp", "主控自己的网络问题")
}

func TestAlertNeverSeenAndDeletingNodesAreSilent(t *testing.T) {
	g := newAlertRig(t, "hk", "new")
	g.online[2] = false // 从未连上
	g.quiet(time.Hour, "never seen")
	g.online[1] = false
	g.one(5*time.Minute, "hk")
	if _, err := g.store.BeginDeleteNode(1); err != nil {
		t.Fatal(err)
	}
	g.quiet(time.Hour, "deleted during incident")
	g.online[1] = true
	g.quiet(10*time.Minute, "deleting node returns to clean up")
}

func TestAlertLandingDownIsGrouped(t *testing.T) {
	g := newAlertRig(t, "hk", "jp")
	for i := range 20 {
		g.rule(fmt.Sprintf("r%02d", i), int64(1+i%2), "9.9.9.9")
	}
	g.rule("other", 1, "8.8.8.8")
	g.quiet(10*time.Minute, "healthy")
	// 两台中转的测活错开，仍应合成一条
	for i := 0; i < 20; i += 2 {
		g.probes[fmt.Sprintf("r%02d", i)] = "fail"
	}
	g.quiet(time.Minute, "just failed")
	for i := 1; i < 20; i += 2 {
		g.probes[fmt.Sprintf("r%02d", i)] = "fail"
	}
	msg := g.one(10*time.Minute, "【不通】落地 9.9.9.9", "等 20 个", "hk、jp")
	if strings.Contains(msg, "other") || strings.Count(msg, "【") != 1 {
		t.Fatalf("not grouped: %q", msg)
	}
	g.quiet(time.Hour, "no repeats")
	for i := range 20 {
		delete(g.probes, fmt.Sprintf("r%02d", i))
	}
	g.one(10*time.Minute, "【恢复】落地 9.9.9.9", "断了 1 小时", "等 20 个")
}

func TestAlertSameNodeManyLandings(t *testing.T) {
	g := newAlertRig(t, "hk", "jp")
	for i := range 4 {
		tag := fmt.Sprintf("r%d", i)
		g.rule(tag, 1, fmt.Sprintf("9.9.9.%d", i))
		g.probes[tag] = "fail"
	}
	msg := g.one(12*time.Minute, "中转 hk 连不上 4 个落地")
	if strings.Count(msg, "【") != 1 {
		t.Fatalf("not grouped by node: %q", msg)
	}
}

func TestAlertProbeNeedsConsecutiveFreshFailures(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.configure(func(d *alertConfigDTO) { d.RuleMinutes = 1 })
	g.rule("a", 1, "9.9.9.9")
	g.run(2 * time.Minute)
	for range 10 { // 失败两次成功一次，不算连续
		g.probes["a"] = "fail"
		g.quiet(2*time.Minute, "blip")
		g.probes["a"] = "ok"
		g.quiet(time.Minute, "blip over")
	}
	g.probes["a"] = "fail"
	g.one(5*time.Minute, "9.9.9.9")
}

func TestAlertIgnoresUDPStoppedAndOfflineRules(t *testing.T) {
	g := newAlertRig(t, "hk", "jp")
	g.rule("udp", 1, "9.9.9.9", func(r *Rule) { r.EnableTCP, r.EnableUDP, r.RemoteTCPPort, r.RemoteUDPPort = false, true, 0, 53 })
	g.rule("stopped", 1, "9.9.9.9", func(r *Rule) { r.DesiredState = "stopped" })
	g.probes["udp"], g.probes["stopped"] = "soft", "fail"
	g.units["stopped"] = UnitStatus{Active: "inactive"}
	g.quiet(time.Hour, "udp/stopped")

	// 规则刚开始不通，节点随后掉线：只报节点
	g.rule("a", 2, "7.7.7.7")
	g.probes["a"] = "fail"
	g.units["a"] = UnitStatus{Active: "failed"}
	g.quiet(3*time.Minute, "not long enough")
	g.online[2] = false
	msg := g.one(time.Hour, "【掉线】中转节点 jp")
	if strings.Contains(msg, "7.7.7.7") || strings.Contains(msg, "未运行") {
		t.Fatalf("rule on offline node alerted: %q", msg)
	}
}

func TestAlertRuleDisabledOrDeletedDuringIncident(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.rule("a", 1, "9.9.9.9")
	g.rule("b", 1, "9.9.9.9")
	g.probes["a"], g.probes["b"] = "fail", "fail"
	g.one(12*time.Minute, "a、b")
	_ = g.store.SetRuleDesiredState("a", "stopped")
	_, _ = g.store.DeleteRule("b")
	g.probes = map[string]string{}
	g.quiet(time.Hour, "disabled/deleted")
	_ = g.store.SetRuleDesiredState("a", "running")
	g.quiet(time.Hour, "re-enabled and healthy")
}

func TestAlertInstanceDownAndCrashLoop(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.rule("a", 1, "9.9.9.9")
	g.rule("local", 0, "9.9.9.8")
	g.run(2 * time.Minute)
	g.units["a"] = UnitStatus{Active: "failed", Restarts: "3"}
	g.one(8*time.Minute, "【未运行】hk 上 1 条规则", "a")
	delete(g.units, "a")
	g.one(5*time.Minute, "【恢复】hk 上的规则重新运行")

	// 反复崩溃：每次看都碰巧是 active，但重启次数一直在涨
	for i := range 28 {
		g.units["local"] = UnitStatus{Active: "active", Restarts: fmt.Sprint(i + 1)}
		g.run(alertTick)
	}
	last := g.msgs[len(g.msgs)-1]
	if len(g.msgs) != 3 || !strings.Contains(last, "【未运行】本机") {
		t.Fatalf("crash loop: %q", g.msgs)
	}
}

func TestAlertQuotaStopOnce(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.rule("a", 1, "9.9.9.9", func(r *Rule) { r.TrafficQuotaBytes = 100 << 30 })
	g.run(time.Minute)
	g.store.SetRuleOverQuota("a", true)
	g.units["a"] = UnitStatus{Active: "inactive"}
	g.probes["a"] = "fail"
	msg := g.one(time.Hour, "【停机】流量配额用完", "a（100 GB）")
	if strings.Contains(msg, "未运行") || strings.Contains(msg, "不通") {
		t.Fatalf("quota stop reported as failure: %q", msg)
	}
	g.start()
	g.quiet(10*time.Minute, "after restart")
	delete(g.units, "a")
	delete(g.probes, "a")
	_ = g.store.SetRuleDesiredState("a", "running") // 重新计数
	g.quiet(10*time.Minute, "reset")
	g.store.SetRuleOverQuota("a", true)
	g.one(time.Minute, "a（100 GB）")
}

func TestAlertMasterRestart(t *testing.T) {
	g := newAlertRig(t, "hk", "jp")
	g.rule("a", 2, "9.9.9.9")
	g.run(5 * time.Minute)
	g.online[1] = false
	g.one(5*time.Minute, "hk")

	// 主控停两小时后启动：健康的节点有时间连回来，已报过的不重复
	g.clock = g.clock.Add(2 * time.Hour)
	g.start()
	g.online[2] = false
	g.quiet(2*time.Minute, "grace after restart")
	g.online[2] = true
	g.quiet(20*time.Minute, "after restart")
	// 重启前的告警没有忘记，恢复照发
	g.online[1] = true
	g.one(5*time.Minute, "【恢复】中转节点 hk")
	g.start()
	g.quiet(time.Hour, "recovery not repeated")
}

func TestAlertMasterPauseIsNotNodeOutage(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.run(5 * time.Minute)
	g.clock = g.clock.Add(time.Hour) // 虚拟机挂起后恢复
	g.al.Tick()
	g.quiet(20*time.Minute, "after pause")
}

func TestAlertFlappingIsBounded(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.run(5 * time.Minute)
	total := 0
	for range 18 { // 三小时：每 10 分钟里掉 5 分钟
		g.online[1] = false
		total += len(g.run(5 * time.Minute))
		g.online[1] = true
		total += len(g.run(5 * time.Minute))
	}
	if total != 3 {
		t.Fatalf("flapping sent %d messages: %q", total, g.msgs)
	}
	if !strings.Contains(g.msgs[2], "近期第 2 次") {
		t.Fatalf("no flapping note: %q", g.msgs[2])
	}
	g.one(time.Hour, "【恢复】中转节点 hk，掉线了 2 小时")
}

func TestAlertFailedSendIsRetriedNotMarked(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.run(5 * time.Minute)
	g.status, g.body = 500, `{"ok":false,"description":"boom `+testBotToken+`"}`
	g.online[1] = false
	g.quiet(10*time.Minute, "Telegram down")
	if inc := g.al.db.Incidents["node:1"]; inc == nil || inc.DownSent {
		t.Fatalf("marked as sent: %+v", inc)
	}
	if e := g.al.db.LastError; e == "" || strings.Contains(e, testBotToken) {
		t.Fatalf("last error %q", e)
	}
	g.start() // 没送达的状态也要熬过重启
	g.status = 0
	g.one(10*time.Minute, "【掉线】中转节点 hk")

	// 恢复通知发送失败同样重试
	g.status = 429
	g.online[1] = true
	g.quiet(5*time.Minute, "rate limited")
	g.status = 0
	g.one(10*time.Minute, "【恢复】")

	// HTTP 200 但 ok=false 不算送达
	g.status, g.body = 200, `{"ok":false,"description":"nope"}`
	g.online[1] = false
	g.quiet(10*time.Minute, "ok=false")
	// 告警始终没送达就恢复了：只补一条恢复
	g.online[1] = true
	g.quiet(35*time.Minute, "still failing")
	g.status = 0
	msg := g.one(10*time.Minute, "【恢复】")
	if strings.Contains(msg, "【掉线】") {
		t.Fatalf("stale alert: %q", msg)
	}
}

func TestAlertTunnelExitOffline(t *testing.T) {
	g := newAlertRig(t, "hk", "exit")
	g.run(time.Minute)
	g.store.mu.Lock()
	g.store.st.Nodes[1].Address, g.store.st.Nodes[1].TunnelPort = "5.5.5.5", 8443
	g.store.mu.Unlock()
	g.rule("t1", 1, "9.9.9.9", func(r *Rule) { r.TunnelExitID = 2 })
	g.run(2 * time.Minute)
	g.probes["t1"] = "fail"
	g.one(12*time.Minute, "隧道出口 exit", "t1")
	delete(g.probes, "t1")
	g.one(10*time.Minute, "【恢复】隧道出口 exit")
	g.run(2 * time.Hour)
	g.online[2] = false
	g.probes["t1"] = "fail"
	msg := g.one(time.Hour, "【掉线】中转节点 exit", "影响 1 条规则")
	if strings.Contains(msg, "不通") {
		t.Fatalf("exit outage reported twice: %q", msg)
	}
}

func TestAlertKindSwitchesAndDisable(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.configure(func(d *alertConfigDTO) { d.Node = false })
	g.run(time.Minute)
	g.online[1] = false
	g.quiet(time.Hour, "node alerts off")
	g.configure(func(d *alertConfigDTO) {}) // 打开后从现在起算
	g.quiet(2*time.Minute, "just enabled")
	g.one(3*time.Minute, "hk")
	g.configure(func(d *alertConfigDTO) { d.Token = ""; d.ClearToken = true })
	g.online[1] = true
	g.quiet(time.Hour, "token cleared")
}

func TestAlertSendsWithoutHoldingLocks(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.run(time.Minute)
	g.onSend = func() {
		done := make(chan struct{})
		go func() { g.store.ListNodes(); g.al.view(); close(done) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("lock held during network send")
		}
	}
	g.online[1] = false
	g.one(5*time.Minute, "hk")
}

func TestAlertAPI(t *testing.T) {
	a, mux, _ := testAPI(t)
	g := newAlertRig(t)
	path := filepath.Join(t.TempDir(), "alerts.json")
	a.alerter = NewAlerter(a.store, path)
	a.store.st.Sessions["alice"] = Session{UserID: 2, ExpiresAt: time.Now().Add(time.Hour)}
	for _, c := range [][2]string{{"GET", "/api/system/alerts"}, {"PUT", "/api/system/alerts"}, {"POST", "/api/system/alerts/test"}} {
		for cookie, want := range map[string]int{"": 401, "alice": 403} {
			r := httptest.NewRequest(c[0], c[1], strings.NewReader("{}"))
			r.AddCookie(&http.Cookie{Name: "panel_session", Value: cookie})
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, r)
			if w.Code != want {
				t.Fatalf("%v as %q: %d", c, cookie, w.Code)
			}
		}
	}
	if w := testCall(t, mux, "GET", "/api/system/alerts", nil); w.Code != 200 || !strings.Contains(w.Body.String(), `"enabled":false`) {
		t.Fatalf("default: %s", w.Body)
	}
	if w := testCall(t, mux, "POST", "/api/system/alerts/test", nil); w.Code != 400 {
		t.Fatalf("test without config: %d", w.Code)
	}
	good := map[string]any{"token": testBotToken, "chat_id": "-10042", "api_base": g.srv.URL + "/", "node": true, "probe": true, "quota": true, "down": true, "node_minutes": 3, "rule_minutes": 5}
	with := func(k string, v any) map[string]any {
		m := map[string]any{}
		for kk, vv := range good {
			m[kk] = vv
		}
		m[k] = v
		return m
	}
	for _, bad := range []map[string]any{with("token", "abc"), with("chat_id", "a b"), with("api_base", "ftp://x"), with("api_base", "https://u:p@x"), with("api_base", "https://x/?a=1"), with("node_minutes", 0), with("rule_minutes", 999)} {
		if w := testCall(t, mux, "PUT", "/api/system/alerts", bad); w.Code != 400 {
			t.Fatalf("%v: %d", bad, w.Code)
		}
	}
	if w := testCall(t, mux, "PUT", "/api/system/alerts", good); w.Code != 200 || strings.Contains(w.Body.String(), testBotToken) || !strings.Contains(w.Body.String(), "123456789:••") {
		t.Fatalf("save: %d %s", w.Code, w.Body)
	}
	if w := testCall(t, mux, "PUT", "/api/system/alerts", with("token", "")); w.Code != 200 || a.alerter.Config().Token != testBotToken {
		t.Fatalf("empty token must keep the old one: %d", w.Code)
	}
	steal := with("token", "")
	steal["api_base"] = "https://evil.example"
	if w := testCall(t, mux, "PUT", "/api/system/alerts", steal); w.Code != 400 || a.alerter.Config().APIBase != g.srv.URL {
		t.Fatalf("changing the base must require the token: %d", w.Code)
	}
	if w := testCall(t, mux, "POST", "/api/system/alerts/test", nil); w.Code != 200 || len(g.msgs) != 1 {
		t.Fatalf("test message: %d %s", w.Code, w.Body)
	}
	g.status, g.body = 400, `{"ok":false,"description":"Bad Request: chat not found"}`
	if w := testCall(t, mux, "POST", "/api/system/alerts/test", nil); w.Code != 400 || !strings.Contains(w.Body.String(), "/start") {
		t.Fatalf("chat not found: %d %s", w.Code, w.Body)
	}
	if st, err := os.Stat(path); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("alerts.json mode: %v %v", st, err)
	}
	if NewAlerter(a.store, path).Config().Token != testBotToken {
		t.Fatal("config not persisted")
	}
	// panel.json 不受影响，旧版本可直接读取
	if data, _ := os.ReadFile(a.store.path); strings.Contains(string(data), testBotToken) {
		t.Fatal("token leaked into panel.json")
	}
}

func TestAlertTokenNeverInNetworkErrors(t *testing.T) {
	var buf strings.Builder
	log.SetOutput(&buf)
	defer log.SetOutput(os.Stderr)
	g := newAlertRig(t, "hk")
	g.run(time.Minute)
	redirect := httptest.NewServer(http.RedirectHandler("http://127.0.0.1:1/x", http.StatusTemporaryRedirect))
	defer redirect.Close()
	for _, base := range []string{"http://127.0.0.1:1", "http://no-such-host.invalid", "http://[::1", redirect.URL} {
		_, err := sendTelegram(newTelegramClient(), AlertConfig{Token: testBotToken, ChatID: "1", APIBase: base}, "x")
		if err == nil || strings.Contains(err.Error(), "AAEabc") {
			t.Fatalf("%s: %v", base, err)
		}
	}
	g.srv.Close()
	g.online[1] = false
	g.run(5 * time.Minute)
	if out := buf.String(); !strings.Contains(out, "[alert]") || strings.Contains(out, "AAEabc") {
		t.Fatalf("log: %s", out)
	}
}

func TestAlertCorruptStateFileFallsBack(t *testing.T) {
	p := filepath.Join(t.TempDir(), "alerts.json")
	_ = os.WriteFile(p, []byte("{oops"), 0o600)
	al := NewAlerter(nil, p)
	if al.Config().enabled() || al.Config().NodeMinutes != 3 {
		t.Fatalf("%+v", al.Config())
	}
	if _, err := os.Stat(p + ".bad"); err != nil {
		t.Fatal(err)
	}
}

func TestAlertMessageIsBounded(t *testing.T) {
	now := time.Now()
	b := &alertBatch{}
	for i := range 200 {
		b.down = append(b.down, &alertIncident{alertInfo: alertInfo{Kind: alertKindNode, Name: strings.Repeat("节", 60) + fmt.Sprint(i)}, Since: now.Add(-time.Hour), Count: 1})
	}
	if msg := b.render(now, 500); len([]rune(msg)) > 4000 || !strings.Contains(msg, "另有 188 项") {
		t.Fatalf("%d runes: %s", len([]rune(msg)), msg)
	}
}

func TestAlertTargetChangeStartsOver(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.rule("web", 1, "old.example")
	g.quiet(3*time.Minute, "healthy")
	g.probes["web"] = "fail"
	g.one(10*time.Minute, "old.example")
	r := g.store.ListRules(0, true)[0]
	r.RemoteHost = "new.example"
	if err := g.store.UpsertRule(r); err != nil {
		t.Fatal(err)
	}
	g.quiet(4*time.Minute, "new target below threshold")
	g.one(6*time.Minute, "new.example")
	r = g.store.ListRules(0, true)[0]
	r.RemoteTCPPort = 8443
	if err := g.store.UpsertRule(r); err != nil {
		t.Fatal(err)
	}
	g.probes["web"] = "ok"
	g.quiet(10*time.Minute, "a healthy replacement is not a recovery")
}

func TestAlertSlowCrashLoop(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.rule("web", 1, "1.1.1.1")
	g.quiet(3*time.Minute, "healthy")
	g.units["web"] = UnitStatus{Active: "active", Restarts: "1"}
	g.quiet(30*time.Minute, "one isolated restart")
	n := 1
	crash := func(times int) (out []string) {
		for range times {
			n++
			g.units["web"] = UnitStatus{Active: "active", Restarts: fmt.Sprint(n)}
			out = append(out, g.run(2*time.Minute)...)
		}
		return
	}
	if got := crash(30); len(got) != 1 || !strings.Contains(got[0], "web") {
		t.Fatalf("an hour of crashes should be one message, got %q", got)
	}
	g.quiet(7*time.Minute, "not stable yet")
	g.one(6*time.Minute, "恢复")
}

func TestAlertRecoveryWaitsWhileNodeIsOffline(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.configure(func(d *alertConfigDTO) { d.Node = false })
	g.rule("a", 1, "1.1.1.1")
	g.rule("b", 1, "1.1.1.1")
	g.quiet(3*time.Minute, "healthy")
	g.probes["a"], g.probes["b"] = "fail", "fail"
	g.one(10*time.Minute, "1.1.1.1")
	g.probes["a"] = "ok"
	for i := 0; g.al.db.Incidents["probe:a"].RecoveredAt.IsZero(); i++ {
		if i > 20 {
			t.Fatal("a never recovered")
		}
		g.quiet(alertTick, "held for b")
	}
	g.online[1] = false
	g.quiet(20*time.Minute, "node offline: recovery is not known any more")
	g.online[1] = true
	g.one(10*time.Minute, "恢复")
}

func TestAlertRelapseAtTheEndOfTheWindow(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.rule("web", 1, "1.1.1.1")
	g.quiet(3*time.Minute, "healthy")
	g.probes["web"] = "fail"
	g.one(10*time.Minute, "1.1.1.1")
	g.probes["web"] = "ok"
	g.one(5*time.Minute, "恢复")
	g.quiet(alertFlapWindow-g.clock.Sub(g.al.db.Incidents["probe:web"].ClosedAt)-2*time.Minute, "healthy")
	g.probes["web"] = "fail"
	g.one(10*time.Minute, "1.1.1.1")
	g.probes["web"] = "ok"
	g.quiet(25*time.Minute, "a relapse needs 30 stable minutes")
	g.one(10*time.Minute, "恢复")
}

func TestAlertPlainHTTPOnlyInside(t *testing.T) {
	for base, want := range map[string]bool{
		"": true, "https://tg.example/": true, "http://127.0.0.1:8080": true, "http://10.0.0.5": true, "http://[::1]:80": true,
		"http://localhost:81": true, "http://tgproxy:80": true, "http://tg.example": false, "http://8.8.8.8": false,
	} {
		if _, ok := normalizeAPIBase(base); ok != want {
			t.Errorf("%q: ok = %v", base, ok)
		}
	}
}

func TestAlertCrashLoopDoesNotWaitForTheRuleTimeout(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.configure(func(d *alertConfigDTO) { d.RuleMinutes = 20 })
	g.rule("web", 1, "1.1.1.1")
	g.quiet(3*time.Minute, "healthy")
	for i := 1; i <= 3; i++ {
		g.units["web"] = UnitStatus{Active: "active", Restarts: fmt.Sprint(i)}
		if i < 3 {
			g.quiet(alertTick, "not a loop yet")
		}
	}
	g.one(5*time.Minute, "web")
	g.one(15*time.Minute, "恢复")
}

func TestAlertRestartsWhileNodeWasAwayAreNotALoop(t *testing.T) {
	g := newAlertRig(t, "hk")
	g.configure(func(d *alertConfigDTO) { d.Node = false })
	g.rule("web", 1, "1.1.1.1")
	g.quiet(3*time.Minute, "healthy")
	g.online[1] = false
	g.quiet(3*time.Hour, "offline")
	g.units["web"] = UnitStatus{Active: "active", Restarts: "3"}
	g.online[1] = true
	g.quiet(30*time.Minute, "stable after reconnecting")
}
