package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// PROXY protocol 是规则级 TCP 选项：默认关闭且不改变老规则生成的配置，
// 开启后随 env 下发到本机和被控节点，UDP 不发头。

func TestProxyProtocolDefaultsOffAndKeepsLegacyEnv(t *testing.T) {
	// 升级前保存的状态没有 proxy_protocol 字段，加载后视为关闭。
	d := t.TempDir()
	path := filepath.Join(d, "state.json")
	legacy := `{"users":[],"rules":[{"tag":"old","listen_ip":"0.0.0.0","listen_port":20000,"remote_host":"1.2.3.4","remote_tcp_port":443,"remote_udp_port":443,"enable_tcp":true,"enable_udp":true,"owner_id":1,"desired_state":"running"}]}`
	if err := os.WriteFile(path, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := LoadStore(path)
	if err != nil {
		t.Fatal(err)
	}
	r := s.GetRule("old")
	if r == nil || r.ProxyProtocol != 0 {
		t.Fatalf("legacy rule: %+v", r)
	}
	m := &SystemdManager{}
	env := m.EnvFileContent(r)
	if strings.Contains(env, "PROXY_PROTOCOL") {
		t.Fatalf("disabled rule must not emit PROXY_PROTOCOL:\n%s", env)
	}
	if strings.Contains(relaysMirror([]*Rule{r}, true), "PROXY_PROTOCOL") {
		t.Fatal("disabled rule must not change relays.conf mirror")
	}
}

func TestProxyProtocolEnvOnlyForTCP(t *testing.T) {
	m := &SystemdManager{}
	r := &Rule{Tag: "pp", ListenIP: "0.0.0.0", ListenPort: 1, RemoteHost: "h", RemoteTCPPort: 2, RemoteUDPPort: 2, EnableTCP: true, EnableUDP: true, ProxyProtocol: 2}
	if env := m.EnvFileContent(r); !strings.Contains(env, "\nPROXY_PROTOCOL=2\n") {
		t.Fatalf("missing PROXY_PROTOCOL=2:\n%s", env)
	}
	if mirror := relaysMirror([]*Rule{r}, true); !strings.Contains(mirror, "\nPROXY_PROTOCOL=2\n") {
		t.Fatalf("relays.conf mirror missing PROXY_PROTOCOL:\n%s", mirror)
	}
	r.ProxyProtocol = 1
	if env := m.EnvFileContent(r); !strings.Contains(env, "\nPROXY_PROTOCOL=1\n") {
		t.Fatalf("missing PROXY_PROTOCOL=1:\n%s", env)
	}
	// UDP-only 规则即便带了旧值也不下发。
	r.EnableTCP = false
	if env := m.EnvFileContent(r); strings.Contains(env, "PROXY_PROTOCOL") {
		t.Fatalf("UDP-only rule emitted PROXY_PROTOCOL:\n%s", env)
	}
}

func TestProxyProtocolAPIValidationAndRoundTrip(t *testing.T) {
	a, mux, _ := testAPI(t)
	base := ruleDTO{Tag: "pp", ListenIP: "127.0.0.1", ListenPort: 28101, RemoteHost: "127.0.0.1", RemoteTCPPort: 28102, EnableTCP: true}

	bad := base
	bad.ProxyProtocol = 3
	if w := testCall(t, mux, "POST", "/api/rules", bad); w.Code != 400 {
		t.Fatalf("version 3 accepted: %d %s", w.Code, w.Body.String())
	}
	udpOnly := base
	udpOnly.EnableTCP, udpOnly.EnableUDP, udpOnly.RemoteTCPPort, udpOnly.RemoteUDPPort = false, true, 0, 53
	udpOnly.ProxyProtocol = 2
	if w := testCall(t, mux, "POST", "/api/rules", udpOnly); w.Code != 400 {
		t.Fatalf("UDP-only PROXY protocol accepted: %d %s", w.Code, w.Body.String())
	}

	ok := base
	ok.ProxyProtocol = 2
	if w := testCall(t, mux, "POST", "/api/rules", ok); w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	if got := a.store.GetRule("pp").ProxyProtocol; got != 2 {
		t.Fatalf("stored proxy_protocol=%d", got)
	}
	// 本机规则的 env 文件带上该参数（节点重启实例后生效）。
	conf, err := os.ReadFile(filepath.Join(a.sd.confDir, "pp.conf"))
	if err != nil || !strings.Contains(string(conf), "PROXY_PROTOCOL=2\n") {
		t.Fatalf("local env: %v\n%s", err, conf)
	}

	// 列表与导出都返回该字段。
	w := testCall(t, mux, "GET", "/api/rules", nil)
	var list struct {
		Rules []struct {
			Tag           string `json:"tag"`
			ProxyProtocol int    `json:"proxy_protocol"`
		} `json:"rules"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil || len(list.Rules) != 1 || list.Rules[0].ProxyProtocol != 2 {
		t.Fatalf("list: %v %s", err, w.Body.String())
	}
	w = testCall(t, mux, "GET", "/api/rules/export", nil)
	var exported struct {
		Rules []ruleDTO `json:"rules"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &exported); err != nil || len(exported.Rules) != 1 || exported.Rules[0].ProxyProtocol != 2 {
		t.Fatalf("export: %v %s", err, w.Body.String())
	}

	// 编辑可以关闭。
	ok.ProxyProtocol = 0
	if w := testCall(t, mux, "PUT", "/api/rules/pp", ok); w.Code != 200 {
		t.Fatalf("update: %d %s", w.Code, w.Body.String())
	}
	if got := a.store.GetRule("pp").ProxyProtocol; got != 0 {
		t.Fatalf("proxy_protocol not cleared: %d", got)
	}

	// 导入保留该字段。
	imp := exported.Rules[0]
	imp.Tag = "pp_import"
	imp.ListenPort = 28103
	if w := testCall(t, mux, "POST", "/api/rules/import", map[string]any{"rules": []ruleDTO{imp}}); w.Code != 200 {
		t.Fatalf("import: %d %s", w.Code, w.Body.String())
	}
	if got := a.store.GetRule("pp_import"); got == nil || got.ProxyProtocol != 2 {
		t.Fatalf("import lost proxy_protocol: %+v", got)
	}
}

func TestProxyProtocolDeliveredToNodeAndChecksKernel(t *testing.T) {
	a, mux, _ := testAPI(t)
	n, err := a.store.CreateNode("edge")
	if err != nil {
		t.Fatal(err)
	}
	// 节点上报旧内核（无 proxy_protocol 特性）时拒绝开启，避免落地端全部拒连。
	old := "tcp_pool v1.8 (features: enable_tcp, enable_udp, stats, rate_limit, udp_rate_limit)\n"
	if w := testNodeCall(t, mux, n.Key, "/api/node/report", map[string]any{"tcp_pool_version": old}); w.Code != 200 {
		t.Fatalf("report: %d %s", w.Code, w.Body.String())
	}
	dto := ruleDTO{Tag: "edge_pp", ListenIP: "0.0.0.0", ListenPort: 28201, RemoteHost: "203.0.113.1", RemoteTCPPort: 443, EnableTCP: true, NodeID: n.ID, ProxyProtocol: 1}
	if w := testCall(t, mux, "POST", "/api/rules", dto); w.Code != 400 || !strings.Contains(w.Body.String(), "PROXY") {
		t.Fatalf("old kernel accepted PROXY protocol: %d %s", w.Code, w.Body.String())
	}

	cur := strings.Replace(old, "udp_rate_limit)", "udp_rate_limit, proxy_protocol)", 1)
	if w := testNodeCall(t, mux, n.Key, "/api/node/report", map[string]any{"tcp_pool_version": cur}); w.Code != 200 {
		t.Fatalf("report: %d %s", w.Code, w.Body.String())
	}
	if w := testCall(t, mux, "POST", "/api/rules", dto); w.Code != 200 {
		t.Fatalf("create on node: %d %s", w.Code, w.Body.String())
	}
	w := testNodeCall(t, mux, n.Key, "/api/node/pull", nil)
	var pr pullResponse
	if err := json.Unmarshal(w.Body.Bytes(), &pr); err != nil || len(pr.Rules) != 1 {
		t.Fatalf("pull: %v %s", err, w.Body.String())
	}
	if !strings.Contains(pr.Rules[0].Env, "\nPROXY_PROTOCOL=1\n") {
		t.Fatalf("node env missing PROXY_PROTOCOL:\n%s", pr.Rules[0].Env)
	}
}

func TestImportRelaysReadsProxyProtocol(t *testing.T) {
	path := filepath.Join(t.TempDir(), "relays.conf")
	conf := "[a]\nLOCAL_IP=0.0.0.0\nLOCAL_PORT=1000\nREMOTE_IP=1.2.3.4\nREMOTE_TCP_PORT=443\nPROXY_PROTOCOL=2\n\n[b]\nLOCAL_IP=0.0.0.0\nLOCAL_PORT=1001\nREMOTE_IP=1.2.3.4\nREMOTE_TCP_PORT=443\nPROXY_PROTOCOL=9\n"
	if err := os.WriteFile(path, []byte(conf), 0o600); err != nil {
		t.Fatal(err)
	}
	rules := importRelays(path)
	if len(rules) != 2 || rules[0].ProxyProtocol != 2 || rules[1].ProxyProtocol != 0 {
		t.Fatalf("imported: %+v %+v", rules[0], rules[1])
	}
}

func TestProxyProtocolRejectedOnOldLocalKernel(t *testing.T) {
	a, mux, _ := testAPI(t)
	bin := filepath.Join(t.TempDir(), "tcp_pool")
	writeKernel := func(features string) {
		script := "#!/bin/sh\necho 'tcp_pool v1.8 (features: " + features + ")'\n"
		if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	a.sd.bin = bin
	writeKernel("enable_tcp, enable_udp, stats, rate_limit, udp_rate_limit")
	dto := ruleDTO{Tag: "local_pp", ListenIP: "127.0.0.1", ListenPort: 28301, RemoteHost: "127.0.0.1", RemoteTCPPort: 28302, EnableTCP: true, ProxyProtocol: 2}
	if w := testCall(t, mux, "POST", "/api/rules", dto); w.Code != 400 {
		t.Fatalf("old local kernel accepted PROXY protocol: %d %s", w.Code, w.Body.String())
	}
	// 关闭时不受内核版本影响。
	off := dto
	off.ProxyProtocol = 0
	if w := testCall(t, mux, "POST", "/api/rules", off); w.Code != 200 {
		t.Fatalf("plain rule rejected: %d %s", w.Code, w.Body.String())
	}
	writeKernel("enable_tcp, enable_udp, stats, rate_limit, udp_rate_limit, proxy_protocol")
	if w := testCall(t, mux, "PUT", "/api/rules/local_pp", dto); w.Code != 200 {
		t.Fatalf("new local kernel rejected: %d %s", w.Code, w.Body.String())
	}
}

// 旧版 relay CLI 的解析器会先删除实例配置再因未知键中止，镜像不能写入它不认识的 PROXY_PROTOCOL。
func TestProxyProtocolMirrorSkipsKeyForOldParser(t *testing.T) {
	d := t.TempDir()
	paths := DefaultPaths()
	paths.ConfDir = d
	paths.RelaysConf = filepath.Join(d, "relays.conf")
	paths.RelayParser = filepath.Join(d, "tcp-pool-parse")
	m := NewSystemdManager(&Runner{}, paths)
	r := &Rule{Tag: "pp", ListenIP: "0.0.0.0", ListenPort: 1, RemoteHost: "h", RemoteTCPPort: 2, RemoteUDPPort: 2, EnableTCP: true, ProxyProtocol: 2}
	mirrorOf := func() string {
		t.Helper()
		if err := m.SyncAll([]*Rule{r}); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(paths.RelaysConf)
		if err != nil {
			t.Fatal(err)
		}
		env, err := os.ReadFile(filepath.Join(d, "pp.conf"))
		if err != nil || !strings.Contains(string(env), "\nPROXY_PROTOCOL=2\n") {
			t.Fatalf("env must keep PROXY_PROTOCOL regardless of CLI: %q %v", env, err)
		}
		return string(data)
	}

	// 未安装 CLI：正常写入。
	if !strings.Contains(mirrorOf(), "\nPROXY_PROTOCOL=2\n") {
		t.Fatal("mirror without installed parser must contain PROXY_PROTOCOL")
	}
	// 旧解析器：白名单不含该键，省略。
	if err := os.WriteFile(paths.RelayParser, []byte("#!/bin/bash\ncase \"$key\" in\n  LOCAL_IP|RATE_LIMIT_KBPS) ;;\nesac\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(mirrorOf(), "PROXY_PROTOCOL") {
		t.Fatal("mirror must omit PROXY_PROTOCOL for an old parser")
	}
	// 新解析器：恢复写入。
	if err := os.WriteFile(paths.RelayParser, []byte("#!/bin/bash\ncase \"$key\" in\n  LOCAL_IP|PROXY_PROTOCOL) ;;\nesac\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(mirrorOf(), "\nPROXY_PROTOCOL=2\n") {
		t.Fatal("mirror must contain PROXY_PROTOCOL for a current parser")
	}
}

func TestExportDropsInactiveProxyProtocolOnUDPOnlyRule(t *testing.T) {
	a, mux, _ := testAPI(t)
	r := &Rule{Tag: "udp_pp", OwnerID: 1, ListenIP: "0.0.0.0", ListenPort: 28300, RemoteHost: "1.1.1.1",
		RemoteUDPPort: 53, EnableUDP: true, ProxyProtocol: 2, DesiredState: "running"}
	if err := a.store.UpsertRule(r); err != nil {
		t.Fatal(err)
	}
	w := testCall(t, mux, "GET", "/api/rules/export", nil)
	if w.Code != 200 {
		t.Fatalf("export HTTP %d", w.Code)
	}
	var out struct {
		Rules []ruleDTO `json:"rules"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Rules) != 1 || out.Rules[0].ProxyProtocol != 0 {
		t.Fatalf("exported inactive PROXY protocol: %+v", out.Rules)
	}
	if rule, _, msg := a.checkRule(&out.Rules[0], "udp_pp"); rule == nil {
		t.Fatalf("exported UDP-only rule does not restore: %s", msg)
	}
}

func TestLocalProxyProtocolRejectedWithLegacyParser(t *testing.T) {
	a, _, _ := testAPI(t)
	parser := filepath.Join(t.TempDir(), "tcp-pool-parse")
	if err := os.WriteFile(parser, []byte("#!/bin/bash\n# RATE_LIMIT_KBPS only\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	a.sd.parser = parser
	req := ruleDTO{Tag: "legacy_pp", ListenIP: "0.0.0.0", ListenPort: 28400, RemoteHost: "1.2.3.4", RemoteTCPPort: 443, EnableTCP: true, ProxyProtocol: 2}
	if r, code, _ := a.checkRule(&req, ""); r != nil || code != 400 {
		t.Fatal("local PROXY rule accepted although the legacy parser would drop it on relay restart")
	}
	req.ProxyProtocol = 0
	if r, _, msg := a.checkRule(&req, ""); r == nil {
		t.Fatalf("plain local rule rejected: %s", msg)
	}
	if err := os.WriteFile(parser, []byte("#!/bin/bash\n# PROXY_PROTOCOL\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	req.ProxyProtocol = 2
	if r, _, msg := a.checkRule(&req, ""); r == nil {
		t.Fatalf("refreshed parser still rejected: %s", msg)
	}
}
