package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// ---------- relay 协议字节格式（与 gost relay v1 一致） ----------

func TestRelayConnectWireFormatMatchesGost(t *testing.T) {
	got, err := marshalConnect("u", "p", "1.2.3.4:443")
	if err != nil {
		t.Fatal(err)
	}
	want := []byte{
		0x01, 0x01, 0x00, 0x16, // VER CMD=CONNECT FEALEN=22
		0x01, 0x00, 0x04, 0x01, 'u', 0x01, 'p', // UserAuth
		0x02, 0x00, 0x07, 0x01, 1, 2, 3, 4, 0x01, 0xBB, // Addr IPv4 1.2.3.4:443
		0x04, 0x00, 0x02, 0x00, 0x00, // Network TCP
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("wire format\n got %x\nwant %x", got, want)
	}
	for _, target := range []string{"example.com:8443", "[2001:db8::1]:443", "1.2.3.4:443"} {
		raw, err := marshalConnect("tag_1", "secret", target)
		if err != nil {
			t.Fatal(err)
		}
		req, err := readRelayRequest(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		back := net.JoinHostPort(req.Host, strconv.Itoa(int(req.Port)))
		if norm, _ := normalizeTarget(target); back != norm || req.User != "tag_1" || req.Pass != "secret" || req.Cmd != relayCmdConnect {
			t.Fatalf("%s round trip: %+v", target, req)
		}
	}
	// 响应：VER STATUS FEALEN，带特性时跳过特性。
	st, err := readRelayResponse(bytes.NewReader([]byte{1, 0, 0, 5, 9, 0, 2, 'a', 'b'}))
	if err != nil || st != relayStatusOK {
		t.Fatalf("response: %d %v", st, err)
	}
	if _, err := readRelayRequest(bytes.NewReader([]byte{2, 1, 0, 0})); err != errRelayBadVersion {
		t.Fatalf("bad version: %v", err)
	}
}

func TestRelayRequestRejectsTruncatedFeatures(t *testing.T) {
	for _, raw := range [][]byte{
		{1, 1, 0, 3, 1, 0, 5},                 // 特性长度超出
		{1, 1, 0, 5, 1, 0, 2, 5, 'a'},         // 用户名长度超出
		{1, 1, 0, 6, 2, 0, 3, 1, 1, 2},        // IPv4 地址不完整
		{1, 1, 0, 7, 2, 0, 4, 3, 9, 'a', 'b'}, // 域名长度超出
	} {
		if _, err := readRelayRequest(bytes.NewReader(raw)); err == nil {
			t.Fatalf("accepted truncated request %x", raw)
		}
	}
}

// ---------- 端到端：客户端 ↔ 服务端 ↔ 落地 ----------

type tunnelHarness struct {
	t        *testing.T
	dir      string
	pin      string
	srvPort  int
	srvConf  string
	cancel   context.CancelFunc
	ctx      context.Context
	landing  net.Listener
	received chan []byte
}

func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

func writeJSONFile(t *testing.T, path string, v any) {
	t.Helper()
	data, _ := json.Marshal(v)
	if err := writeFileAtomic(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

// newTunnelHarness 起一个落地（记录收到的全部字节并原样回显，读到 EOF 后关闭）和一个出口服务端。
func newTunnelHarness(t *testing.T, users func(landing string) []tunnelUser) *tunnelHarness {
	t.Helper()
	h := &tunnelHarness{t: t, dir: t.TempDir(), received: make(chan []byte, 16)}
	h.ctx, h.cancel = context.WithCancel(context.Background())
	t.Cleanup(h.cancel)
	var err error
	if h.landing, err = net.Listen("tcp", "127.0.0.1:0"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { h.landing.Close() })
	go func() {
		for {
			c, err := h.landing.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				var all bytes.Buffer
				buf := make([]byte, 32<<10)
				for {
					n, err := c.Read(buf)
					all.Write(buf[:n])
					if n > 0 {
						if _, werr := c.Write(buf[:n]); werr != nil {
							return
						}
					}
					if err != nil {
						break
					}
				}
				if all.Len() > 0 { // waitListening 的探测连接不带数据，不计入
					h.received <- all.Bytes()
				}
			}()
		}
	}()
	certFile, keyFile := filepath.Join(h.dir, "server.crt"), filepath.Join(h.dir, "server.key")
	cfg, err := GenerateSelfSigned(certFile, keyFile)
	if err != nil {
		t.Fatal(err)
	}
	h.pin = cfg.Fingerprint
	h.srvPort = freePort(t)
	h.srvConf = filepath.Join(h.dir, "server.json")
	writeJSONFile(t, h.srvConf, tunnelConfig{Role: "server", Port: h.srvPort, Cert: certFile, Key: keyFile, Users: users(h.landing.Addr().String())})
	go func() {
		if err := RunTunnel(h.ctx, h.srvConf); err != nil {
			t.Errorf("server: %v", err)
		}
	}()
	waitListening(t, "127.0.0.1:"+strconv.Itoa(h.srvPort))
	return h
}

func waitListening(t *testing.T, addr string) {
	t.Helper()
	for i := 0; i < 100; i++ {
		if c, err := net.DialTimeout("tcp", addr, 100*time.Millisecond); err == nil {
			c.Close()
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("%s 没有开始监听", addr)
}

// client 起一个隧道客户端，返回它的本地监听地址。
func (h *tunnelHarness) client(user, pass, target, pin string) string {
	h.t.Helper()
	listen := "127.0.0.1:" + strconv.Itoa(freePort(h.t))
	path := filepath.Join(h.dir, "c-"+strconv.Itoa(freePort(h.t))+".json")
	writeJSONFile(h.t, path, tunnelConfig{Role: "client", Listen: listen, Server: "127.0.0.1:" + strconv.Itoa(h.srvPort), Pin: pin, User: user, Pass: pass, Target: target})
	go func() { _ = RunTunnel(h.ctx, path) }()
	waitListening(h.t, listen)
	return listen
}

func TestTunnelCarriesProxyHeaderAndHalfClose(t *testing.T) {
	h := newTunnelHarness(t, func(landing string) []tunnelUser {
		return []tunnelUser{{User: "demo", Pass: "pw", Target: landing}}
	})
	local := h.client("demo", "pw", h.landing.Addr().String(), h.pin)

	// tcp_pool 写给下一跳的第一段字节就是 PROXY 头，隧道必须原样送到落地。
	header := []byte("PROXY TCP4 198.51.100.7 203.0.113.5 51234 20001\r\n")
	payload := bytes.Repeat([]byte("0123456789abcdef"), 64<<10) // 1 MiB
	c, err := net.Dial("tcp", local)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	go func() {
		_, _ = c.Write(header)
		_, _ = c.Write(payload)
		_ = c.(*net.TCPConn).CloseWrite() // 半关闭：落地仍要能把回显发完
	}()
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	echo, err := io.ReadAll(c)
	if err != nil {
		t.Fatalf("read echo: %v", err)
	}
	want := append(append([]byte{}, header...), payload...)
	if !bytes.Equal(echo, want) {
		t.Fatalf("echo mismatch: got %d bytes, want %d", len(echo), len(want))
	}
	select {
	case got := <-h.received:
		if !bytes.HasPrefix(got, header) || !bytes.Equal(got, want) {
			t.Fatalf("landing got %d bytes, prefix %q", len(got), got[:min(len(got), 60)])
		}
	case <-time.After(5 * time.Second):
		t.Fatal("landing saw nothing")
	}
}

func TestTunnelServerFirstProtocol(t *testing.T) {
	// 落地先说话（例如 SSH），客户端不发任何数据也要收到。
	banner := []byte("SSH-2.0-test\r\n")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				_, _ = c.Write(banner)
				time.Sleep(200 * time.Millisecond)
				c.Close()
			}()
		}
	}()
	h := newTunnelHarness(t, func(string) []tunnelUser {
		return []tunnelUser{{User: "ssh", Pass: "pw", Target: ln.Addr().String()}}
	})
	local := h.client("ssh", "pw", ln.Addr().String(), h.pin)
	c, err := net.Dial("tcp", local)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	got := make([]byte, len(banner))
	if _, err := io.ReadFull(c, got); err != nil || !bytes.Equal(got, banner) {
		t.Fatalf("banner: %q %v", got, err)
	}
}

// expectClosedWithoutData 连接应被关闭且收不到任何字节。
func expectClosedWithoutData(t *testing.T, addr string) {
	t.Helper()
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, _ = c.Write([]byte("hello"))
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	data, err := io.ReadAll(c)
	if len(data) != 0 {
		t.Fatalf("expected no data, got %q", data)
	}
	var ne net.Error
	if err != nil && errorsAs(err, &ne) && ne.Timeout() {
		t.Fatal("connection was left open")
	}
}

func errorsAs(err error, target *net.Error) bool {
	ne, ok := err.(net.Error)
	if ok {
		*target = ne
	}
	return ok
}

func TestTunnelRejectsBadCredentialsTargetAndPin(t *testing.T) {
	other, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	otherHit := make(chan struct{}, 4)
	go func() {
		for {
			c, err := other.Accept()
			if err != nil {
				return
			}
			otherHit <- struct{}{}
			c.Close()
		}
	}()
	h := newTunnelHarness(t, func(landing string) []tunnelUser {
		return []tunnelUser{{User: "demo", Pass: "pw", Target: landing}}
	})
	landing := h.landing.Addr().String()

	expectClosedWithoutData(t, h.client("demo", "wrong", landing, h.pin))
	expectClosedWithoutData(t, h.client("nobody", "pw", landing, h.pin))
	// 凭据对、目标不对：出口不能被当开放代理用。
	expectClosedWithoutData(t, h.client("demo", "pw", other.Addr().String(), h.pin))
	// 证书指纹不对：TLS 阶段就断开，请求根本不发出去。
	expectClosedWithoutData(t, h.client("demo", "pw", landing, strings.Repeat("0", 64)))

	select {
	case <-otherHit:
		t.Fatal("forbidden target was dialed")
	case got := <-h.received:
		t.Fatalf("landing received %q from a rejected tunnel", got)
	case <-time.After(300 * time.Millisecond):
	}
}

func TestTunnelServerHotReloadKeepsConnections(t *testing.T) {
	h := newTunnelHarness(t, func(landing string) []tunnelUser {
		return []tunnelUser{{User: "a", Pass: "pa", Target: landing}}
	})
	landing := h.landing.Addr().String()
	ca := h.client("a", "pa", landing, h.pin)
	cb := h.client("b", "pb", landing, h.pin)

	live, err := net.Dial("tcp", ca)
	if err != nil {
		t.Fatal(err)
	}
	defer live.Close()
	roundTrip := func(c net.Conn, msg string) {
		t.Helper()
		if _, err := c.Write([]byte(msg)); err != nil {
			t.Fatal(err)
		}
		_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
		buf := make([]byte, len(msg))
		if _, err := io.ReadFull(c, buf); err != nil || string(buf) != msg {
			t.Fatalf("round trip %q: %q %v", msg, buf, err)
		}
	}
	roundTrip(live, "before")
	expectClosedWithoutData(t, cb)

	cfg, _ := loadTunnelConfig(h.srvConf)
	cfg.Users = []tunnelUser{{User: "b", Pass: "pb", Target: landing}} // a 被移除，b 新增
	writeJSONFile(t, h.srvConf, cfg)
	deadline := time.Now().Add(6 * time.Second)
	for {
		c, err := net.Dial("tcp", cb)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = c.Write([]byte("x"))
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		b := make([]byte, 1)
		_, err = io.ReadFull(c, b)
		c.Close()
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("new user never accepted after reload")
		}
		time.Sleep(200 * time.Millisecond)
	}
	roundTrip(live, "after") // 已建立的连接不受重新加载影响
	expectClosedWithoutData(t, ca)
}

// 官方 gost 服务端默认把响应和落地的第一段数据合在一起发（nodelay=false）。
// 客户端必须先把上行数据送过去，不能等响应。
func TestTunnelClientWorksWithDelayedGostResponse(t *testing.T) {
	dir := t.TempDir()
	cfg, err := GenerateSelfSigned(filepath.Join(dir, "c.crt"), filepath.Join(dir, "c.key"))
	if err != nil {
		t.Fatal(err)
	}
	tlsCfg, err := loadServerCert(&tunnelConfig{Cert: cfg.CertFile, Key: cfg.KeyFile})
	if err != nil {
		t.Fatal(err)
	}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", tlsCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				req, err := readRelayRequest(c)
				if err != nil || req.User != "g" {
					return
				}
				buf := make([]byte, 4)
				if _, err := io.ReadFull(c, buf); err != nil { // 先等客户端数据
					return
				}
				_, _ = c.Write(append([]byte{1, 0, 0, 0}, buf...)) // 响应 + 回显一起发
			}()
		}
	}()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	listen := "127.0.0.1:" + strconv.Itoa(freePort(t))
	path := filepath.Join(dir, "c.json")
	writeJSONFile(t, path, tunnelConfig{Role: "client", Listen: listen, Server: ln.Addr().String(), Pin: cfg.Fingerprint, User: "g", Pass: "p", Target: "192.0.2.1:443"})
	go func() { _ = RunTunnel(ctx, path) }()
	waitListening(t, listen)
	c, err := net.Dial("tcp", listen)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, _ = c.Write([]byte("ping"))
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	got := make([]byte, 4)
	if _, err := io.ReadFull(c, got); err != nil || string(got) != "ping" {
		t.Fatalf("got %q %v", got, err)
	}
}

func TestTunnelClientRefusesToStartWithoutPin(t *testing.T) {
	path := filepath.Join(t.TempDir(), "c.json")
	writeJSONFile(t, path, tunnelConfig{Role: "client", Listen: "127.0.0.1:0", Server: "127.0.0.1:1", User: "a", Pass: "b", Target: "1.2.3.4:443"})
	if err := RunTunnel(context.Background(), path); err == nil || !strings.Contains(err.Error(), "指纹") {
		t.Fatalf("expected pin error, got %v", err)
	}
}

// ---------- 主控：规则校验、端口分配与下发 ----------

func setupTunnelNodes(t *testing.T) (*API, *http.ServeMux, *Node, *Node) {
	t.Helper()
	a, mux, _ := testAPI(t)
	entry, err := a.store.CreateNode("hk")
	if err != nil {
		t.Fatal(err)
	}
	exit, err := a.store.CreateNode("jp")
	if err != nil {
		t.Fatal(err)
	}
	report := func(n *Node, fp string) {
		body := map[string]any{"features": []string{nodeFeatureTLSTunnel}, "tunnel_fingerprint": fp}
		if w := testNodeCall(t, mux, n.Key, "/api/node/report", body); w.Code != 200 {
			t.Fatalf("report: %d %s", w.Code, w.Body.String())
		}
	}
	report(entry, strings.Repeat("a", 64))
	report(exit, strings.Repeat("b", 64))
	return a, mux, entry, exit
}

func tunnelDTO(tag string, entry, exit int64, port int) ruleDTO {
	return ruleDTO{Tag: tag, ListenIP: "0.0.0.0", ListenPort: port, RemoteHost: "203.0.113.9", RemoteTCPPort: 443, EnableTCP: true, NodeID: entry, TunnelExitID: exit, ProxyProtocol: 2}
}

func TestTunnelRuleValidationAndDelivery(t *testing.T) {
	a, mux, entry, exit := setupTunnelNodes(t)
	dto := tunnelDTO("tun1", entry.ID, exit.ID, 20001)

	// 出口没有设置入口地址和隧道端口时拒绝。
	if w := testCall(t, mux, "POST", "/api/rules", dto); w.Code != 400 || !strings.Contains(w.Body.String(), "隧道端口") {
		t.Fatalf("exit without port: %d %s", w.Code, w.Body.String())
	}
	if w := testCall(t, mux, "PUT", "/api/nodes/"+strconv.FormatInt(exit.ID, 10), map[string]any{"address": "jp.example.com", "tunnel_port": 8443}); w.Code != 200 {
		t.Fatalf("set tunnel port: %d %s", w.Code, w.Body.String())
	}
	// 节点没上报 tls_tunnel_udp（旧版客户端）时，隧道规则不能开 UDP。
	bad := dto
	bad.EnableUDP = true
	if w := testCall(t, mux, "POST", "/api/rules", bad); w.Code != 400 || !strings.Contains(w.Body.String(), "UDP") {
		t.Fatalf("udp accepted on old nodes: %d %s", w.Code, w.Body.String())
	}
	bad = dto
	bad.TunnelExitID = entry.ID
	if w := testCall(t, mux, "POST", "/api/rules", bad); w.Code != 400 {
		t.Fatalf("self exit accepted: %d %s", w.Code, w.Body.String())
	}
	bad = dto
	bad.NodeID = 0
	if w := testCall(t, mux, "POST", "/api/rules", bad); w.Code != 400 {
		t.Fatalf("local entry accepted: %d %s", w.Code, w.Body.String())
	}
	if w := testCall(t, mux, "POST", "/api/rules", dto); w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	rule := a.store.GetRule("tun1")
	if rule.TunnelLocalPort < tunnelLocalPortMin || rule.TunnelLocalPort > tunnelLocalPortMax {
		t.Fatalf("local port %d", rule.TunnelLocalPort)
	}

	// 规则接口不暴露隧道密码。
	if w := testCall(t, mux, "GET", "/api/rules", nil); strings.Contains(w.Body.String(), a.store.tunnelSecret("tun1")) {
		t.Fatal("rule list leaked tunnel secret")
	} else if !strings.Contains(w.Body.String(), `"exit_name":"jp"`) {
		t.Fatalf("rule list lacks tunnel info: %s", w.Body.String())
	}

	// 中转：tcp_pool 转给本机回环端口（PROXY 头照常由 tcp_pool 写），并下发隧道客户端。
	var pe pullResponse
	if err := json.Unmarshal(testNodeCall(t, mux, entry.Key, "/api/node/pull", nil).Body.Bytes(), &pe); err != nil {
		t.Fatal(err)
	}
	env := pe.Rules[0].Env
	lp := strconv.Itoa(rule.TunnelLocalPort)
	for _, want := range []string{"\nREMOTE_IP=127.0.0.1\n", "\nREMOTE_TCP_PORT=" + lp + "\n", "\nENABLE_UDP=0\n", "\nPROXY_PROTOCOL=2\n"} {
		if !strings.Contains(env, want) {
			t.Fatalf("entry env missing %q:\n%s", want, env)
		}
	}
	if pe.Rules[0].Probe != "jp.example.com:8443" {
		t.Fatalf("probe target %q", pe.Rules[0].Probe)
	}
	if pe.Tunnel == nil || len(pe.Tunnel.Clients) != 1 || pe.Tunnel.Server != nil {
		t.Fatalf("entry tunnel payload: %+v", pe.Tunnel)
	}
	c := pe.Tunnel.Clients[0]
	if c.Name != "c-tun1" || c.Listen != "127.0.0.1:"+lp || c.Server != "jp.example.com:8443" || c.Pin != strings.Repeat("b", 64) || c.User != "tun1" || c.Target != "203.0.113.9:443" || len(c.Pass) != 32 {
		t.Fatalf("client payload: %+v", c)
	}

	// 出口：服务端只认这条规则的凭据和落地地址。
	var px pullResponse
	if err := json.Unmarshal(testNodeCall(t, mux, exit.Key, "/api/node/pull", nil).Body.Bytes(), &px); err != nil {
		t.Fatal(err)
	}
	if px.Tunnel == nil || px.Tunnel.Server == nil || px.Tunnel.Server.Port != 8443 || len(px.Tunnel.Server.Users) != 1 {
		t.Fatalf("exit payload: %+v", px.Tunnel)
	}
	if u := px.Tunnel.Server.Users[0]; u.User != "tun1" || u.Pass != c.Pass || u.Target != c.Target {
		t.Fatalf("exit user %+v vs client %+v", u, c)
	}

	// 出口还被规则引用时不能删除，也不能清空隧道端口。
	if w := testCall(t, mux, "DELETE", "/api/nodes/"+strconv.FormatInt(exit.ID, 10), nil); w.Code != 409 {
		t.Fatalf("delete referenced exit: %d %s", w.Code, w.Body.String())
	}
	if w := testCall(t, mux, "PUT", "/api/nodes/"+strconv.FormatInt(exit.ID, 10), map[string]any{"tunnel_port": 0}); w.Code != 400 {
		t.Fatalf("clear referenced tunnel port: %d %s", w.Code, w.Body.String())
	}

	// 改回直连：回环端口释放，不再下发隧道。
	direct := dto
	direct.TunnelExitID = 0
	if w := testCall(t, mux, "PUT", "/api/rules/tun1", direct); w.Code != 200 {
		t.Fatalf("to direct: %d %s", w.Code, w.Body.String())
	}
	if r := a.store.GetRule("tun1"); r.TunnelLocalPort != 0 {
		t.Fatalf("local port kept: %d", r.TunnelLocalPort)
	}
	pe = pullResponse{}
	_ = json.Unmarshal(testNodeCall(t, mux, entry.Key, "/api/node/pull", nil).Body.Bytes(), &pe)
	if pe.Tunnel != nil || !strings.Contains(pe.Rules[0].Env, "\nREMOTE_IP=203.0.113.9\n") || pe.Rules[0].Probe != "" {
		t.Fatalf("direct rule still tunnelled: %+v %s", pe.Tunnel, pe.Rules[0].Env)
	}
}

func TestTunnelPortsNeverCollide(t *testing.T) {
	a, mux, entry, exit := setupTunnelNodes(t)
	if w := testCall(t, mux, "PUT", "/api/nodes/"+strconv.FormatInt(exit.ID, 10), map[string]any{"address": "198.51.100.2", "tunnel_port": 8443}); w.Code != 200 {
		t.Fatalf("set tunnel port: %d %s", w.Code, w.Body.String())
	}
	// 普通规则占了分配区间的最高端口，隧道应跳过它。
	plain := ruleDTO{Tag: "plain", ListenIP: "0.0.0.0", ListenPort: tunnelLocalPortMax, RemoteHost: "1.1.1.1", RemoteTCPPort: 80, EnableTCP: true, NodeID: entry.ID}
	if w := testCall(t, mux, "POST", "/api/rules", plain); w.Code != 200 {
		t.Fatalf("plain: %d %s", w.Code, w.Body.String())
	}
	for i, tag := range []string{"t1", "t2"} {
		if w := testCall(t, mux, "POST", "/api/rules", tunnelDTO(tag, entry.ID, exit.ID, 21000+i)); w.Code != 200 {
			t.Fatalf("%s: %d %s", tag, w.Code, w.Body.String())
		}
	}
	p1, p2 := a.store.GetRule("t1").TunnelLocalPort, a.store.GetRule("t2").TunnelLocalPort
	if p1 == tunnelLocalPortMax || p2 == tunnelLocalPortMax || p1 == p2 {
		t.Fatalf("ports %d %d", p1, p2)
	}
	// 新规则不能监听已分配的回环端口，出口节点上也不能监听隧道端口。
	clash := ruleDTO{Tag: "clash", ListenIP: "0.0.0.0", ListenPort: p1, RemoteHost: "1.1.1.1", RemoteTCPPort: 80, EnableTCP: true, NodeID: entry.ID}
	if w := testCall(t, mux, "POST", "/api/rules", clash); w.Code != 409 {
		t.Fatalf("listen on tunnel loopback port: %d %s", w.Code, w.Body.String())
	}
	clash.NodeID, clash.ListenPort = exit.ID, 8443
	if w := testCall(t, mux, "POST", "/api/rules", clash); w.Code != 409 {
		t.Fatalf("listen on exit tunnel port: %d %s", w.Code, w.Body.String())
	}
	// 编辑规则时回环端口保持不变，tcp_pool 和隧道客户端不会无故换端口。
	edit := tunnelDTO("t1", entry.ID, exit.ID, 21000)
	edit.Remark = "edited"
	if w := testCall(t, mux, "PUT", "/api/rules/t1", edit); w.Code != 200 {
		t.Fatalf("edit: %d %s", w.Code, w.Body.String())
	}
	if got := a.store.GetRule("t1").TunnelLocalPort; got != p1 {
		t.Fatalf("local port changed on edit: %d -> %d", p1, got)
	}
}

func TestTunnelRequiresCapableNodes(t *testing.T) {
	a, mux, _ := testAPI(t)
	entry, _ := a.store.CreateNode("old-entry")
	exit, _ := a.store.CreateNode("old-exit")
	// 旧版客户端：上报里没有 tls_tunnel 特性，也没有证书指纹。
	for _, n := range []*Node{entry, exit} {
		testNodeCall(t, mux, n.Key, "/api/node/report", map[string]any{"panel_version": "relay-panel v1.2.0"})
	}
	if w := testCall(t, mux, "PUT", "/api/nodes/"+strconv.FormatInt(exit.ID, 10), map[string]any{"address": "x.example.com", "tunnel_port": 8443}); w.Code != 400 {
		t.Fatalf("old exit accepted tunnel port: %d %s", w.Code, w.Body.String())
	}
	_, _ = a.store.UpdateNode(exit.ID, nil, ptr("x.example.com"), ptr(8443))
	if w := testCall(t, mux, "POST", "/api/rules", tunnelDTO("t", entry.ID, exit.ID, 22000)); w.Code != 400 || !strings.Contains(w.Body.String(), "证书") {
		t.Fatalf("old exit accepted: %d %s", w.Code, w.Body.String())
	}
	testNodeCall(t, mux, exit.Key, "/api/node/report", map[string]any{"features": []string{nodeFeatureTLSTunnel}, "tunnel_fingerprint": strings.Repeat("c", 64)})
	if w := testCall(t, mux, "POST", "/api/rules", tunnelDTO("t", entry.ID, exit.ID, 22000)); w.Code != 400 || !strings.Contains(w.Body.String(), "中转节点") {
		t.Fatalf("old entry accepted: %d %s", w.Code, w.Body.String())
	}
}

func ptr[T any](v T) *T { return &v }

func TestTunnelSecretStableAndPersisted(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	s, err := LoadStore(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateUser("admin", "secret1", true); err != nil {
		t.Fatal(err)
	}
	first := s.tunnelSecret("x")
	s2, err := LoadStore(path)
	if err != nil {
		t.Fatal(err)
	}
	if s2.tunnelSecret("x") != first || s2.tunnelSecret("y") == first || len(first) != 32 {
		t.Fatal("tunnel secrets must be stable per tag and differ between tags")
	}
	// 老状态文件没有主密钥：加载时补上并立即落盘。
	legacy := filepath.Join(t.TempDir(), "old.json")
	_ = os.WriteFile(legacy, []byte(`{"users":[],"rules":[]}`), 0o600)
	s3, err := LoadStore(legacy)
	if err != nil {
		t.Fatal(err)
	}
	s4, _ := LoadStore(legacy)
	if s3.tunnelSecret("x") != s4.tunnelSecret("x") {
		t.Fatal("generated key was not persisted")
	}
}

// ---------- 被控端：隧道进程管理 ----------

func TestSlaveReconcilesTunnels(t *testing.T) {
	s, st, _ := newSlaveTest(t)
	tm := &slaveTestRunner{running: map[string]bool{}}
	s.tunnelMgr = tm
	s.tunnelFP = strings.Repeat("d", 64)
	payload := &nodeTunnelPayload{
		Clients: []tunnelClientPayload{{Name: "c-a", Listen: "127.0.0.1:64999", Server: "x:8443", Pin: "p", User: "a", Pass: "pw", Target: "1.2.3.4:443"}},
		Server:  &tunnelServerPayload{Port: 8443, Users: []tunnelUser{{User: "b", Pass: "pb", Target: "5.6.7.8:443"}}},
	}
	if !s.reconcileTunnels(payload, st) || !tm.running["c-a"] || !tm.running["server"] {
		t.Fatalf("tunnels not started: %+v", tm.running)
	}
	data, err := os.ReadFile(filepath.Join(s.tunnelDir(), "c-a.json"))
	if err != nil || !strings.Contains(string(data), `"role": "client"`) {
		t.Fatalf("client config: %s %v", data, err)
	}
	starts := tm.starts
	if s.reconcileTunnels(payload, st) || tm.starts != starts {
		t.Fatal("unchanged payload restarted tunnels")
	}
	// 出口用户变化：服务端热加载，不重启。
	payload.Server.Users = append(payload.Server.Users, tunnelUser{User: "c", Pass: "pc", Target: "9.9.9.9:443"})
	s.reconcileTunnels(payload, st)
	if tm.starts != starts {
		t.Fatal("server restarted for a user change")
	}
	cfg, _ := loadTunnelConfig(filepath.Join(s.tunnelDir(), "server.json"))
	if len(cfg.Users) != 2 || cfg.CertFP != s.tunnelFP {
		t.Fatalf("server config not updated: %+v", cfg)
	}
	// 客户端配置变化：重启该客户端。
	payload.Clients[0].Pin = "new"
	s.reconcileTunnels(payload, st)
	if tm.starts != starts+1 {
		t.Fatalf("client not restarted: %d", tm.starts-starts)
	}
	// 非法名称不落盘。
	payload.Clients = append(payload.Clients, tunnelClientPayload{Name: "../evil", Listen: "127.0.0.1:1"})
	s.reconcileTunnels(payload, st)
	if _, err := os.Stat(filepath.Join(s.tunnelDir(), "../evil.json")); err == nil {
		t.Fatal("wrote config outside tunnel dir")
	}
	// 下发清空：全部停止并清理配置。
	if !s.reconcileTunnels(nil, st) || len(tm.running) != 0 || len(st.Tunnels) != 0 {
		t.Fatalf("tunnels not removed: %+v %+v", tm.running, st.Tunnels)
	}
	if _, err := os.Stat(filepath.Join(s.tunnelDir(), "c-a.json")); err == nil {
		t.Fatal("client config left behind")
	}
}

func TestSlaveTunnelCertIsStable(t *testing.T) {
	s, _, _ := newSlaveTest(t)
	fp1, err := s.ensureTunnelCert()
	if err != nil || len(fp1) != 64 {
		t.Fatalf("cert: %q %v", fp1, err)
	}
	fp2, _ := s.ensureTunnelCert()
	if fp1 != fp2 {
		t.Fatal("certificate regenerated on every start")
	}
	certFile, _ := s.tunnelCertPaths()
	if got, _ := certFingerprint(certFile); got != fp1 {
		t.Fatalf("fingerprint mismatch %s %s", got, fp1)
	}
}

func TestTunnelUnitTemplate(t *testing.T) {
	u := tunnelUnitFor("/usr/local/bin/relay panel", "/etc/relay-panel/tunnel")
	if !strings.Contains(u, `ExecStart="/usr/local/bin/relay panel" -tunnel "/etc/relay-panel/tunnel/%i.json"`) {
		t.Fatalf("unit:\n%s", u)
	}
}

// ---------- UDP over 隧道 ----------

func udpEchoLanding(t *testing.T) net.PacketConn {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pc.Close() })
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
	return pc
}

// udpClient 起一个同时转发 TCP 和 UDP 的隧道客户端。
func (h *tunnelHarness) udpClient(user, pass, tcpTarget, udpTarget string) string {
	h.t.Helper()
	listen := "127.0.0.1:" + strconv.Itoa(freePort(h.t))
	path := filepath.Join(h.dir, "u-"+strconv.Itoa(freePort(h.t))+".json")
	writeJSONFile(h.t, path, tunnelConfig{Role: "client", Listen: listen, Server: "127.0.0.1:" + strconv.Itoa(h.srvPort), Pin: h.pin, User: user, Pass: pass, Target: tcpTarget, UDPTarget: udpTarget})
	go func() { _ = RunTunnel(h.ctx, path) }()
	if tcpTarget != "" {
		waitListening(h.t, listen)
	} else {
		time.Sleep(200 * time.Millisecond)
	}
	return listen
}

func udpRoundTrip(t *testing.T, addr string, msgs ...string) error {
	t.Helper()
	c, err := net.Dial("udp", addr)
	if err != nil {
		return err
	}
	defer c.Close()
	buf := make([]byte, 65535)
	for _, m := range msgs {
		if _, err := c.Write([]byte(m)); err != nil {
			return err
		}
		_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
		n, err := c.Read(buf)
		if err != nil {
			return err
		}
		if string(buf[:n]) != "echo:"+m {
			return fmt.Errorf("got %q", buf[:n])
		}
	}
	return nil
}

func TestTunnelUDPAndTCPOnSamePort(t *testing.T) {
	landing := udpEchoLanding(t)
	h := newTunnelHarness(t, func(tcp string) []tunnelUser {
		return []tunnelUser{{User: "u", Pass: "p", Target: tcp, UDPTarget: landing.LocalAddr().String()}}
	})
	listen := h.udpClient("u", "p", h.landing.Addr().String(), landing.LocalAddr().String())
	big := strings.Repeat("x", 1400)
	if err := udpRoundTrip(t, listen, "one", "two", big); err != nil {
		t.Fatal(err)
	}
	// 两个来源各自一条会话，互不串包
	if err := udpRoundTrip(t, listen, "other"); err != nil {
		t.Fatal(err)
	}
	// 同一本地端口上的 TCP 照常可用
	c, err := net.Dial("tcp", listen)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, _ = c.Write([]byte("tcp"))
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	got := make([]byte, 3)
	if _, err := io.ReadFull(c, got); err != nil || string(got) != "tcp" {
		t.Fatalf("tcp got %q %v", got, err)
	}
}

func TestTunnelUDPOnlyAndTargetEnforced(t *testing.T) {
	landing := udpEchoLanding(t)
	other := udpEchoLanding(t)
	h := newTunnelHarness(t, func(tcp string) []tunnelUser {
		return []tunnelUser{
			{User: "udp", Pass: "p", UDPTarget: landing.LocalAddr().String()},
			{User: "tcp", Pass: "p", Target: tcp},
		}
	})
	if err := udpRoundTrip(t, h.udpClient("udp", "p", "", landing.LocalAddr().String()), "hi"); err != nil {
		t.Fatalf("udp-only: %v", err)
	}
	// 凭据只放行自己的 UDP 落地：换目标、只有 TCP 授权、密码错误都收不到回包
	for name, listen := range map[string]string{
		"other target": h.udpClient("udp", "p", "", other.LocalAddr().String()),
		"tcp-only":     h.udpClient("tcp", "p", "", landing.LocalAddr().String()),
		"bad password": h.udpClient("udp", "x", "", landing.LocalAddr().String()),
	} {
		if err := udpRoundTrip(t, listen, "hi"); err == nil {
			t.Fatalf("%s: datagram got through", name)
		}
	}
}

func TestRelayUDPConnectWireFormatMatchesGost(t *testing.T) {
	b, err := marshalConnectNet("u", "p", "1.2.3.4:53", true)
	if err != nil {
		t.Fatal(err)
	}
	if b[1] != relayCmdConnect|relayFlagUDP {
		t.Fatalf("cmd %#x", b[1])
	}
	req, err := readRelayRequest(bytes.NewReader(b))
	if err != nil || req.Network != relayNetworkUDP || req.Host != "1.2.3.4" || req.Port != 53 {
		t.Fatalf("%+v %v", req, err)
	}
	var buf bytes.Buffer
	if err := writeUDPFrame(&buf, []byte("abc")); err != nil || !bytes.Equal(buf.Bytes(), []byte{0, 3, 'a', 'b', 'c'}) {
		t.Fatalf("frame %v %v", buf.Bytes(), err)
	}
}

func TestTunnelUDPRuleDelivery(t *testing.T) {
	a, mux, entry, exit := setupTunnelNodes(t)
	for _, n := range []*Node{entry, exit} {
		body := map[string]any{"features": []string{nodeFeatureTLSTunnel, nodeFeatureTLSTunnelUDP}, "tunnel_fingerprint": strings.Repeat("b", 64)}
		if w := testNodeCall(t, mux, n.Key, "/api/node/report", body); w.Code != 200 {
			t.Fatal(w.Body.String())
		}
	}
	if w := testCall(t, mux, "PUT", "/api/nodes/"+strconv.FormatInt(exit.ID, 10), map[string]any{"address": "jp.example.com", "tunnel_port": 8443}); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	dto := tunnelDTO("tu", entry.ID, exit.ID, 20001)
	dto.EnableUDP, dto.RemoteUDPPort = true, 8443
	if w := testCall(t, mux, "POST", "/api/rules", dto); w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	rule := a.store.GetRule("tu")
	var pe pullResponse
	_ = json.Unmarshal(testNodeCall(t, mux, entry.Key, "/api/node/pull", nil).Body.Bytes(), &pe)
	lp := strconv.Itoa(rule.TunnelLocalPort)
	for _, want := range []string{"\nREMOTE_UDP_PORT=" + lp + "\n", "\nENABLE_UDP=1\n"} {
		if !strings.Contains(pe.Rules[0].Env, want) {
			t.Fatalf("env missing %q:\n%s", want, pe.Rules[0].Env)
		}
	}
	if c := pe.Tunnel.Clients[0]; c.Target != "203.0.113.9:443" || c.UDPTarget != "203.0.113.9:8443" {
		t.Fatalf("client %+v", c)
	}
	var px pullResponse
	_ = json.Unmarshal(testNodeCall(t, mux, exit.Key, "/api/node/pull", nil).Body.Bytes(), &px)
	if u := px.Tunnel.Server.Users[0]; u.Target != "203.0.113.9:443" || u.UDPTarget != "203.0.113.9:8443" {
		t.Fatalf("server user %+v", u)
	}
	// UDP-only 隧道规则：TCP 落地为空，出口不放行 TCP
	dto2 := tunnelDTO("uo", entry.ID, exit.ID, 20002)
	dto2.EnableTCP, dto2.EnableUDP, dto2.RemoteUDPPort, dto2.ProxyProtocol = false, true, 53, 0
	if w := testCall(t, mux, "POST", "/api/rules", dto2); w.Code != 200 {
		t.Fatalf("udp-only: %d %s", w.Code, w.Body.String())
	}
	_ = json.Unmarshal(testNodeCall(t, mux, exit.Key, "/api/node/pull", nil).Body.Bytes(), &px)
	for _, u := range px.Tunnel.Server.Users {
		if u.User == "uo" && (u.Target != "" || u.UDPTarget != "203.0.113.9:53") {
			t.Fatalf("udp-only user %+v", u)
		}
	}
	// 其他规则的 UDP 监听不能占用隧道回环端口
	clash := ruleDTO{Tag: "clash", ListenIP: "0.0.0.0", ListenPort: rule.TunnelLocalPort, RemoteHost: "1.1.1.1", RemoteUDPPort: 53, EnableUDP: true, NodeID: entry.ID}
	if w := testCall(t, mux, "POST", "/api/rules", clash); w.Code == 200 {
		t.Fatal("udp listener on tunnel loopback port accepted")
	}
}

func TestSlaveRestartsExitStartedByOlderAgent(t *testing.T) {
	// systemd 出口进程独立于代理：代理升级后出口仍跑旧程序，必须重启一次才能处理 UDP。
	s, st, _ := newSlaveTest(t)
	tm := &slaveTestRunner{running: map[string]bool{}}
	s.tunnelMgr = tm
	s.tunnelFP = strings.Repeat("d", 64)
	payload := &nodeTunnelPayload{Server: &tunnelServerPayload{Port: 8443, Users: []tunnelUser{{User: "b", Pass: "pb", Target: "5.6.7.8:443"}}}}
	s.reconcileTunnels(payload, st)
	if st.TunnelServerVersion != panelVersion {
		t.Fatalf("version %q", st.TunnelServerVersion)
	}
	st.TunnelServerVersion = "relay-panel 1.3.0" // 模拟旧代理启动的出口
	starts := tm.starts
	payload.Server.Users[0].UDPTarget = "5.6.7.8:443"
	s.reconcileTunnels(payload, st)
	if tm.starts != starts+1 || st.TunnelServerVersion != panelVersion {
		t.Fatalf("stale exit not restarted: %d %q", tm.starts-starts, st.TunnelServerVersion)
	}
	// 之后的普通改动照旧热加载
	payload.Server.Users = append(payload.Server.Users, tunnelUser{User: "c", Pass: "pc", Target: "9.9.9.9:443"})
	s.reconcileTunnels(payload, st)
	if tm.starts != starts+1 {
		t.Fatal("hot reload restarted the exit")
	}
	// 配置不变但版本旧也要重启
	st.TunnelServerVersion = "old"
	s.reconcileTunnels(payload, st)
	if tm.starts != starts+2 {
		t.Fatal("unchanged config with stale version not restarted")
	}
}

func TestTunnelUDPRequiresReportedEntry(t *testing.T) {
	a, mux, _, exit := setupTunnelNodes(t)
	body := map[string]any{"features": []string{nodeFeatureTLSTunnel, nodeFeatureTLSTunnelUDP}, "tunnel_fingerprint": strings.Repeat("b", 64)}
	if w := testNodeCall(t, mux, exit.Key, "/api/node/report", body); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if w := testCall(t, mux, "PUT", "/api/nodes/"+strconv.FormatInt(exit.ID, 10), map[string]any{"address": "jp.example.com", "tunnel_port": 8443}); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	fresh, err := a.store.CreateNode("new-relay") // 还没上线过
	if err != nil {
		t.Fatal(err)
	}
	dto := tunnelDTO("nu", fresh.ID, exit.ID, 20001)
	dto.EnableUDP = true
	if w := testCall(t, mux, "POST", "/api/rules", dto); w.Code != 400 || !strings.Contains(w.Body.String(), "UDP") {
		t.Fatalf("UDP tunnel on unreported relay accepted: %d %s", w.Code, w.Body.String())
	}
	dto.EnableUDP = false
	if w := testCall(t, mux, "POST", "/api/rules", dto); w.Code != 200 {
		t.Fatalf("TCP-only tunnel on unreported relay: %d %s", w.Code, w.Body.String())
	}
}

func TestTunnelUDPStalledSessionDoesNotBlockOthers(t *testing.T) {
	// 出口不读数据的“黑洞”：一个会话写满后，另一个来源的数据报仍能发出（到达出口）。
	pin, srvAddr, accepted := blackholeTLS(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg := &tunnelConfig{Role: "client", Server: srvAddr, Pin: pin, User: "u", Pass: "p", UDPTarget: "192.0.2.1:53"}
	go func() { _ = runTunnelClientUDP(ctx, pc, cfg, pinnedTLSConfig(pin)) }()
	bulk, _ := net.Dial("udp", pc.LocalAddr().String())
	defer bulk.Close()
	big := make([]byte, 60000)
	for i := 0; i < 500; i++ { // 远超 TLS 发送缓冲
		_, _ = bulk.Write(big)
	}
	<-accepted
	other, _ := net.Dial("udp", pc.LocalAddr().String())
	defer other.Close()
	// 监听套接字的接收缓冲可能还堆着大包，单个数据报会被内核丢掉，所以按 UDP 的方式重发
	deadline := time.After(10 * time.Second)
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		_, _ = other.Write([]byte("dns"))
		select {
		case <-accepted: // 第二个来源建立了自己的隧道连接
			return
		case <-tick.C:
		case <-deadline:
			t.Fatal("second source blocked by stalled session")
		}
	}
}

// blackholeTLS 起一个 TLS 服务端：完成握手后不再读取任何数据。
func blackholeTLS(t *testing.T) (pin, addr string, accepted chan struct{}) {
	t.Helper()
	dir := t.TempDir()
	cfg, err := GenerateSelfSigned(filepath.Join(dir, "c.crt"), filepath.Join(dir, "c.key"))
	if err != nil {
		t.Fatal(err)
	}
	cert, err := tls.LoadX509KeyPair(filepath.Join(dir, "c.crt"), filepath.Join(dir, "c.key"))
	if err != nil {
		t.Fatal(err)
	}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{cert}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	accepted = make(chan struct{}, 8)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.(*tls.Conn).Handshake()
			accepted <- struct{}{}
			t.Cleanup(func() { c.Close() })
		}
	}()
	return cfg.Fingerprint, ln.Addr().String(), accepted
}
