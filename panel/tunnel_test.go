package main

import (
	"crypto/tls"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// ---------- 协议：中转端 ↔ 出口端 ----------

func startTunnelExit(t *testing.T, password string) (addr, certPEM string) {
	t.Helper()
	d := t.TempDir()
	certPEM, err := ensureTunnelCert(filepath.Join(d, "c.crt"), filepath.Join(d, "c.key"))
	if err != nil {
		t.Fatal(err)
	}
	x, err := NewTunnelExit(&tunnelInstanceConfig{Mode: tunnelModeExit, Listen: "127.0.0.1:0", Password: password,
		CertFile: filepath.Join(d, "c.crt"), KeyFile: filepath.Join(d, "c.key")})
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go x.serve(tlsListener(ln, x))
	return ln.Addr().String(), certPEM
}

func freeLocalAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()
	return addr
}

func startTunnelEntry(t *testing.T, exitAddr, certPEM, password, tcpTarget, udpTarget string) string {
	t.Helper()
	listen := freeLocalAddr(t)
	e, err := NewTunnelEntry(&tunnelInstanceConfig{Mode: tunnelModeEntry, Listen: listen, Password: password,
		ExitAddr: exitAddr, CertPEM: certPEM, TCPTarget: tcpTarget, UDPTarget: udpTarget})
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = e.Serve() }()
	for i := 0; i < 50; i++ {
		if c, err := net.Dial("tcp", listen); err == nil {
			c.Close()
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	return listen
}

// echoTarget 记录第一条连接收到的全部字节，回写 "got:<bytes>" 后半关闭。
func echoTarget(t *testing.T) (string, chan []byte) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	got := make(chan []byte, 4)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				data, _ := io.ReadAll(c) // 读到中转端半关闭
				got <- data
				_, _ = c.Write(append([]byte("got:"), data...))
			}(c)
		}
	}()
	return ln.Addr().String(), got
}

func TestTunnelTCPCarriesProxyHeaderAndHalfClose(t *testing.T) {
	target, got := echoTarget(t)
	exitAddr, cert := startTunnelExit(t, "pw")
	entry := startTunnelEntry(t, exitAddr, cert, "pw", target, "")

	c, err := net.Dial("tcp", entry)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	payload := "PROXY TCP4 203.0.113.7 198.51.100.1 51234 443\r\nhello"
	if _, err := c.Write([]byte(payload)); err != nil {
		t.Fatal(err)
	}
	c.(*net.TCPConn).CloseWrite()
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	reply, err := io.ReadAll(c)
	if err != nil {
		t.Fatal(err)
	}
	if string(reply) != "got:"+payload {
		t.Fatalf("reply %q", reply)
	}
	if b := <-got; string(b) != payload {
		t.Fatalf("target received %q, want PROXY header untouched", b)
	}
}

func TestTunnelIdlePreconnectDoesNotReachTarget(t *testing.T) {
	// tcp_pool 预连接只建立到本机隧道的连接；用户没发数据前出口不应连接落地机。
	target, got := echoTarget(t)
	exitAddr, cert := startTunnelExit(t, "pw")
	entry := startTunnelEntry(t, exitAddr, cert, "pw", target, "")
	c, err := net.Dial("tcp", entry)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	c.Close()
	select {
	case b := <-got:
		t.Fatalf("idle preconnect reached target (%q)", b)
	case <-time.After(300 * time.Millisecond):
	}
}

func TestTunnelRejectsWrongPasswordAndCert(t *testing.T) {
	target, got := echoTarget(t)
	exitAddr, cert := startTunnelExit(t, "pw")
	_, otherCert := startTunnelExit(t, "pw")
	for name, entry := range map[string]string{
		"password": startTunnelEntry(t, exitAddr, cert, "wrong", target, ""),
		"cert":     startTunnelEntry(t, exitAddr, otherCert, "pw", target, ""),
	} {
		c, err := net.Dial("tcp", entry)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = c.Write([]byte("hello"))
		_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
		reply, _ := io.ReadAll(c)
		c.Close()
		if len(reply) != 0 {
			t.Fatalf("%s: unexpected reply %q", name, reply)
		}
	}
	select {
	case b := <-got:
		t.Fatalf("rejected tunnel reached target: %q", b)
	case <-time.After(200 * time.Millisecond):
	}
}

func TestTunnelUDP(t *testing.T) {
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	go func() {
		buf := make([]byte, 65535)
		for {
			n, addr, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			_, _ = pc.WriteTo(append([]byte("echo:"), buf[:n]...), addr)
		}
	}()
	exitAddr, cert := startTunnelExit(t, "pw")
	entry := startTunnelEntry(t, exitAddr, cert, "pw", "", pc.LocalAddr().String())
	time.Sleep(100 * time.Millisecond)
	c, err := net.Dial("udp", entry)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	big := strings.Repeat("x", 1400)
	for i, msg := range []string{"one", "two", big} {
		if _, err := c.Write([]byte(msg)); err != nil {
			t.Fatal(err)
		}
		_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
		buf := make([]byte, 65535)
		n, err := c.Read(buf)
		if err != nil {
			t.Fatalf("datagram %d: %v", i, err)
		}
		if string(buf[:n]) != "echo:"+msg {
			t.Fatalf("datagram %d: got %q", i, buf[:n])
		}
	}
}

func TestTunnelCertIsStable(t *testing.T) {
	d := t.TempDir()
	a, err := ensureTunnelCert(filepath.Join(d, "c.crt"), filepath.Join(d, "c.key"))
	if err != nil {
		t.Fatal(err)
	}
	b, err := ensureTunnelCert(filepath.Join(d, "c.crt"), filepath.Join(d, "c.key"))
	if err != nil || a != b {
		t.Fatal("certificate regenerated on second call")
	}
	if fi, _ := os.Stat(filepath.Join(d, "c.key")); fi.Mode().Perm() != 0o600 {
		t.Fatalf("key mode %v", fi.Mode())
	}
}

func TestTunnelServiceTemplateEscapesPaths(t *testing.T) {
	u := tunnelServiceTemplate("/opt/relay 50%/client", "/etc/tcp_pool")
	if !strings.Contains(u, `ExecStart="/opt/relay 50%%/client" -tunnel-config "/etc/tcp_pool/%i.tunnel.json"`) {
		t.Fatalf("unit:\n%s", u)
	}
}

// ---------- 主控：规则、节点与下发 ----------

func tunnelTestNodes(t *testing.T, a *API) (entry, exit *Node) {
	t.Helper()
	entry, err := a.store.CreateNode("entry")
	if err != nil {
		t.Fatal(err)
	}
	exit, err = a.store.CreateNode("exit")
	if err != nil {
		t.Fatal(err)
	}
	addr := "203.0.113.9"
	if _, err := a.store.UpdateNode(exit.ID, nil, &addr); err != nil {
		t.Fatal(err)
	}
	return entry, exit
}

func TestTunnelRuleLifecycle(t *testing.T) {
	a, mux, _ := testAPI(t)
	entry, exit := tunnelTestNodes(t, a)
	rule := map[string]any{"tag": "tun", "listen_port": 20001, "remote_host": "10.0.0.5", "remote_tcp_port": 443,
		"enable_tcp": true, "enable_udp": true, "node_id": entry.ID, "proxy_protocol": 1,
		"tunnel": tunnelGostTLS, "tunnel_exit_id": exit.ID}

	// 出口未开启隧道：拒绝
	if w := testCall(t, mux, "POST", "/api/rules", rule); w.Code != 400 || !strings.Contains(w.Body.String(), "未开启") {
		t.Fatalf("HTTP %d: %s", w.Code, w.Body.String())
	}
	if w := testCall(t, mux, "PUT", "/api/nodes/"+strconv.FormatInt(exit.ID, 10), map[string]any{"tunnel_port": 8443}); w.Code != 200 {
		t.Fatalf("enable tunnel: HTTP %d: %s", w.Code, w.Body.String())
	}
	// 出口与中转相同：拒绝
	same := map[string]any{}
	for k, v := range rule {
		same[k] = v
	}
	same["tunnel_exit_id"] = entry.ID
	if w := testCall(t, mux, "POST", "/api/rules", same); w.Code != 400 {
		t.Fatalf("same node accepted: %d", w.Code)
	}
	if w := testCall(t, mux, "POST", "/api/rules", rule); w.Code != 200 {
		t.Fatalf("create: HTTP %d: %s", w.Code, w.Body.String())
	}
	got := a.store.GetRule("tun")
	if got.TunnelLocalPort < tunnelLocalPortMin || got.TunnelLocalPort > tunnelLocalPortMax {
		t.Fatalf("local port %d", got.TunnelLocalPort)
	}
	env := a.sd.EnvFileContent(got)
	if !strings.Contains(env, "REMOTE_IP=127.0.0.1\n") || !strings.Contains(env, "REMOTE_TCP_PORT="+strconv.Itoa(got.TunnelLocalPort)+"\n") || strings.Contains(env, "10.0.0.5") {
		t.Fatalf("env must point tcp_pool at the local tunnel:\n%s", env)
	}
	if !strings.Contains(env, "PROXY_PROTOCOL=1") {
		t.Fatal("PROXY header must still be written by tcp_pool")
	}

	// 出口尚未上报证书：规则下发为 pending
	pull := func() pullResponse {
		w := testNodeCall(t, mux, entry.Key, "/api/node/pull", map[string]string{})
		var pr pullResponse
		if err := json.Unmarshal(w.Body.Bytes(), &pr); err != nil {
			t.Fatal(err)
		}
		return pr
	}
	pr := pull()
	if len(pr.Rules) != 1 || pr.Rules[0].Tunnel != nil || pr.Rules[0].TunnelPending == "" {
		t.Fatalf("expected pending tunnel: %+v", pr.Rules)
	}
	pendingRev := pr.Rules[0].Revision

	// 出口节点拉取到服务端参数并上报证书
	exitKey := a.store.GetNode(exit.ID).Key
	w := testNodeCall(t, mux, exitKey, "/api/node/pull", map[string]string{})
	var epr pullResponse
	_ = json.Unmarshal(w.Body.Bytes(), &epr)
	if epr.TunnelServer == nil || epr.TunnelServer.Port != 8443 || len(epr.TunnelServer.Password) < 32 {
		t.Fatalf("exit server payload: %s", w.Body.String())
	}
	d := t.TempDir()
	cert, err := ensureTunnelCert(filepath.Join(d, "c.crt"), filepath.Join(d, "c.key"))
	if err != nil {
		t.Fatal(err)
	}
	if w := testNodeCall(t, mux, exitKey, "/api/node/report", map[string]any{"tunnel_cert": cert}); w.Code != 200 {
		t.Fatalf("report: %d", w.Code)
	}
	pr = pull()
	tp := pr.Rules[0].Tunnel
	if tp == nil || tp.ExitAddr != "203.0.113.9:8443" || tp.CertPEM != cert || tp.Password != epr.TunnelServer.Password ||
		tp.TCPTarget != "10.0.0.5:443" || tp.UDPTarget != "10.0.0.5:443" || tp.LocalPort != got.TunnelLocalPort {
		t.Fatalf("tunnel payload: %+v", tp)
	}
	if pr.Rules[0].Revision == pendingRev {
		t.Fatal("revision must change once the exit becomes ready")
	}
	if pr.Rules[0].Probe != "203.0.113.9:8443" {
		t.Fatalf("probe %q", pr.Rules[0].Probe)
	}
	// 修改出口端口 → 中转端版本变化，重新应用
	rev := pr.Rules[0].Revision
	if w := testCall(t, mux, "PUT", "/api/nodes/"+strconv.FormatInt(exit.ID, 10), map[string]any{"tunnel_port": 9443}); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if pr = pull(); pr.Rules[0].Revision == rev || pr.Rules[0].Tunnel.ExitAddr != "203.0.113.9:9443" {
		t.Fatalf("exit change not propagated: %+v", pr.Rules[0].Tunnel)
	}
	// 正在使用的出口不能关闭隧道、不能删除
	if w := testCall(t, mux, "PUT", "/api/nodes/"+strconv.FormatInt(exit.ID, 10), map[string]any{"tunnel_port": 0}); w.Code == 200 {
		t.Fatal("disabled tunnel still in use")
	}
	if w := testCall(t, mux, "DELETE", "/api/nodes/"+strconv.FormatInt(exit.ID, 10), nil); w.Code == 200 {
		t.Fatal("deleted exit still in use")
	}
	// 同节点规则不能监听已分配的隧道端口
	clash := map[string]any{"tag": "clash", "listen_port": got.TunnelLocalPort, "remote_host": "1.1.1.1", "remote_tcp_port": 1, "enable_tcp": true, "node_id": entry.ID}
	if w := testCall(t, mux, "POST", "/api/rules", clash); w.Code == 200 {
		t.Fatal("rule listening on allocated tunnel port accepted")
	}
	// 改回直连：隧道字段清空
	rule["tunnel"] = ""
	if w := testCall(t, mux, "PUT", "/api/rules/tun", rule); w.Code != 200 {
		t.Fatalf("update: %d %s", w.Code, w.Body.String())
	}
	if r := a.store.GetRule("tun"); r.Tunnel != "" || r.TunnelLocalPort != 0 || r.TunnelExitID != 0 {
		t.Fatalf("direct rule kept tunnel fields: %+v", r)
	}
	if pr = pull(); pr.Rules[0].Tunnel != nil || pr.Rules[0].TunnelPending != "" || pr.Rules[0].Probe != "" {
		t.Fatalf("direct rule payload: %+v", pr.Rules[0])
	}
}

func TestTunnelRuleRejectedOnMaster(t *testing.T) {
	a, mux, _ := testAPI(t)
	_, exit := tunnelTestNodes(t, a)
	if _, err := a.store.SetNodeTunnel(exit.ID, 8443); err != nil {
		t.Fatal(err)
	}
	w := testCall(t, mux, "POST", "/api/rules", map[string]any{"tag": "local", "listen_port": 20001, "remote_host": "10.0.0.5",
		"remote_tcp_port": 443, "enable_tcp": true, "tunnel": tunnelGostTLS, "tunnel_exit_id": exit.ID})
	if w.Code != 400 {
		t.Fatalf("HTTP %d", w.Code)
	}
}

// ---------- 被控端：实例管理 ----------

func TestSlaveStartsTunnelBeforeRuleAndCleansUp(t *testing.T) {
	s, st, m := newSlaveTest(t)
	s.direct = true // 不写 systemd 模板
	tm := &slaveTestRunner{running: map[string]bool{}}
	s.tunnelMgr = tm
	r := nodeRulePayload{Tag: "tun", Revision: 1, Desired: "running", Env: "REMOTE_IP=127.0.0.1\n",
		Tunnel: &tunnelPayload{LocalPort: 41000, ExitAddr: "203.0.113.9:8443", Password: "pw", CertPEM: "x", TCPTarget: "10.0.0.5:443"}}
	pr := &pullResponse{Rules: []nodeRulePayload{r}}
	s.reconcile(pr, st)
	if !tm.running["tun"] || !m.running["tun"] {
		t.Fatalf("tunnel=%v rule=%v", tm.running["tun"], m.running["tun"])
	}
	data, err := os.ReadFile(tunnelConfigPath(s.confDir, "tun"))
	if err != nil {
		t.Fatal(err)
	}
	var cfg tunnelInstanceConfig
	if err := json.Unmarshal(data, &cfg); err != nil || cfg.Listen != "127.0.0.1:41000" || cfg.Mode != tunnelModeEntry {
		t.Fatalf("config %s", data)
	}
	if got := s.mergeTunnelStatus(r, m.Status("tun")); got.Active != "active" {
		t.Fatalf("status %q", got.Active)
	}
	delete(tm.running, "tun")
	if got := s.mergeTunnelStatus(r, m.Status("tun")); got.Active != "tunnel-inactive" {
		t.Fatalf("status %q", got.Active)
	}
	// 只改规则其它参数（版本变化、隧道配置不变）时隧道不重启
	tm.running["tun"] = true
	starts := tm.starts
	pr.Rules[0].Revision = 2
	s.reconcile(pr, st)
	if tm.starts != starts {
		t.Fatal("unchanged tunnel restarted")
	}
	// 规则删除：隧道实例和配置一起清理
	s.reconcile(&pullResponse{}, st)
	if tm.running["tun"] || m.running["tun"] {
		t.Fatal("instances left running")
	}
	if _, err := os.Stat(tunnelConfigPath(s.confDir, "tun")); !os.IsNotExist(err) {
		t.Fatal("tunnel config left behind")
	}
}

func TestSlavePendingTunnelDoesNotStart(t *testing.T) {
	s, st, m := newSlaveTest(t)
	s.direct = true
	tm := &slaveTestRunner{running: map[string]bool{}}
	s.tunnelMgr = tm
	r := nodeRulePayload{Tag: "tun", Revision: 1, Desired: "running", Env: "REMOTE_IP=127.0.0.1\n", TunnelPending: "出口未就绪"}
	s.reconcile(&pullResponse{Rules: []nodeRulePayload{r}}, st)
	if m.running["tun"] || tm.running["tun"] {
		t.Fatal("pending tunnel rule started")
	}
	if got := s.mergeTunnelStatus(r, m.Status("tun")); got.Active != "tunnel-pending" {
		t.Fatalf("status %q", got.Active)
	}
}

func TestSlaveTunnelServerLifecycle(t *testing.T) {
	s, _, _ := newSlaveTest(t)
	s.direct = true
	tm := &slaveTestRunner{running: map[string]bool{}}
	s.tunnelMgr = tm
	cert, errMsg := s.syncTunnelServer(&tunnelServerPayload{Port: 8443, Password: "pw"})
	if errMsg != "" || !strings.HasPrefix(cert, "-----BEGIN CERTIFICATE-----") || !tm.running[tunnelExitInstance] {
		t.Fatalf("cert=%q err=%q", cert, errMsg)
	}
	starts := tm.starts
	again, _ := s.syncTunnelServer(&tunnelServerPayload{Port: 8443, Password: "pw"})
	if again != cert || tm.starts != starts {
		t.Fatal("unchanged exit server restarted or certificate changed")
	}
	if cert, _ := s.syncTunnelServer(nil); cert != "" || tm.running[tunnelExitInstance] {
		t.Fatal("exit server not stopped")
	}
}

func TestNodeProbeUsesTunnelExit(t *testing.T) {
	host, port, _, ok := nodeProbeTarget(nodeRulePayload{Env: "REMOTE_IP=127.0.0.1\nREMOTE_TCP_PORT=41000\n", Probe: "[2001:db8::1]:8443"})
	if !ok || host != "2001:db8::1" || port != 8443 {
		t.Fatalf("%s %d %v", host, port, ok)
	}
}

func tlsListener(ln net.Listener, x *TunnelExit) net.Listener { return tls.NewListener(ln, x.tlsCfg) }
