package main

// TLS 隧道（gost relay+tls 兼容）。
//
// 链路：用户 → 中转节点 tcp_pool → 本机隧道客户端 127.0.0.1:<本地端口>
//
//	→ TLS（固定出口证书指纹）+ relay CONNECT（用户名=规则标签，密码=规则密钥）
//	→ 出口节点隧道服务端 → 落地机
//
// 限速、配额、统计和 PROXY 头都仍由中转节点的 tcp_pool 负责：PROXY 头是 tcp_pool 写给
// 下一跳的第一段字节，隧道两端原样透传，落地机 acceptProxyProtocol 读到的仍是用户真实 IP。
//
// 隧道进程是被控端二进制的另一种运行方式（-tunnel <配置文件>），由被控代理按 systemd
// 单元 relay-tunnel@<名称> 或直跑子进程管理，代理重启或升级时不打断已有连接。

import (
	"context"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

const (
	tunnelDialTimeout      = 10 * time.Second
	tunnelHandshakeTimeout = 10 * time.Second
	tunnelReloadInterval   = 2 * time.Second
)

// tunnelUser 是出口节点允许的一条隧道：凭据只能连到对应规则的落地地址。
type tunnelUser struct {
	User      string `json:"user"`
	Pass      string `json:"pass"`
	Target    string `json:"target"`               // TCP 落地 host:port，空表示不允许 TCP
	UDPTarget string `json:"udp_target,omitempty"` // UDP 落地 host:port，空表示不允许 UDP
}

// tunnelConfig 是隧道进程的配置文件内容，由被控代理按主控下发写入。
type tunnelConfig struct {
	Role string `json:"role"` // client | server

	// client
	Listen    string `json:"listen,omitempty"` // 127.0.0.1:<本地端口>
	Server    string `json:"server,omitempty"` // 出口 host:port
	Pin       string `json:"pin,omitempty"`    // 出口证书 SHA256（叶子证书 DER）
	User      string `json:"user,omitempty"`
	Pass      string `json:"pass,omitempty"`
	Target    string `json:"target,omitempty"`     // TCP 落地 host:port，空表示不监听 TCP
	UDPTarget string `json:"udp_target,omitempty"` // UDP 落地 host:port，空表示不监听 UDP

	// server
	Port   int          `json:"port,omitempty"`
	Cert   string       `json:"cert,omitempty"`
	Key    string       `json:"key,omitempty"`
	CertFP string       `json:"cert_fp,omitempty"` // 证书换新时据此重新监听
	Users  []tunnelUser `json:"users,omitempty"`
}

func loadTunnelConfig(path string) (*tunnelConfig, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var c tunnelConfig
	if err := json.Unmarshal(data, &c); err != nil {
		return nil, fmt.Errorf("解析隧道配置 %s 失败: %w", path, err)
	}
	return &c, nil
}

// normalizeTarget 把 host:port 规范成与 relay 地址解码结果一致的写法（IP 用标准形式）。
func normalizeTarget(target string) (string, bool) {
	host, port, err := net.SplitHostPort(target)
	if err != nil {
		return "", false
	}
	p, err := strconv.Atoi(port)
	if err != nil || !validPort(p) || host == "" {
		return "", false
	}
	if ip := net.ParseIP(host); ip != nil {
		host = ip.String()
	}
	return net.JoinHostPort(host, strconv.Itoa(p)), true
}

// RunTunnel 按配置文件运行隧道客户端或服务端，直到 ctx 结束。
func RunTunnel(ctx context.Context, path string) error {
	cfg, err := loadTunnelConfig(path)
	if err != nil {
		return err
	}
	switch cfg.Role {
	case "client":
		return runTunnelClient(ctx, cfg)
	case "server":
		return runTunnelServer(ctx, path, cfg)
	default:
		return fmt.Errorf("未知隧道角色 %q", cfg.Role)
	}
}

// ---------- 客户端（中转节点） ----------

func pinnedTLSConfig(pin string) *tls.Config {
	return &tls.Config{
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: true, // 由指纹固定代替 CA 校验
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			if len(rawCerts) == 0 || sha256Fingerprint(rawCerts[0]) != pin {
				return errors.New("出口证书指纹不匹配")
			}
			return nil
		},
	}
}

func runTunnelClient(ctx context.Context, cfg *tunnelConfig) error {
	if cfg.Pin == "" {
		return errors.New("还没有出口证书指纹：出口节点需要先上线一次")
	}
	if cfg.Target == "" && cfg.UDPTarget == "" {
		return errors.New("没有落地地址")
	}
	for _, t := range []string{cfg.Target, cfg.UDPTarget} {
		if _, ok := normalizeTarget(t); t != "" && !ok {
			return fmt.Errorf("落地地址不合法: %q", t)
		}
	}
	tlsCfg := pinnedTLSConfig(cfg.Pin)
	if host, _, err := net.SplitHostPort(cfg.Server); err == nil && net.ParseIP(host) == nil {
		tlsCfg.ServerName = host
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	errc := make(chan error, 2)
	if cfg.UDPTarget != "" {
		pc, err := net.ListenPacket("udp", cfg.Listen)
		if err != nil {
			return err
		}
		go func() { <-ctx.Done(); pc.Close() }()
		go func() { errc <- runTunnelClientUDP(ctx, pc, cfg, tlsCfg) }()
	}
	if cfg.Target != "" {
		ln, err := net.Listen("tcp", cfg.Listen)
		if err != nil {
			return err
		}
		go func() { <-ctx.Done(); ln.Close() }()
		go func() { errc <- runTunnelClientTCP(ctx, ln, cfg, tlsCfg) }()
	}
	log.Printf("[tunnel] 客户端 %s → %s（TCP 落地 %q，UDP 落地 %q）", cfg.Listen, cfg.Server, cfg.Target, cfg.UDPTarget)
	select {
	case err := <-errc:
		if ctx.Err() != nil {
			return nil
		}
		return err
	case <-ctx.Done():
		return nil
	}
}

func runTunnelClientTCP(ctx context.Context, ln net.Listener, cfg *tunnelConfig, tlsCfg *tls.Config) error {
	for {
		c, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				time.Sleep(50 * time.Millisecond)
				continue
			}
			return err
		}
		go tunnelClientConn(ctx, c, cfg, tlsCfg)
	}
}

// tunnelClientConn 收到连接后立即建立到出口的隧道（tcp_pool 的预连接因此连同 TLS 一起预热），
// 发出请求后不等响应就开始转发上行数据：官方 gost 服务端默认把响应和落地的第一段数据一起发，
// 先等响应会让客户端先说话的协议卡住。
func tunnelClientConn(ctx context.Context, local net.Conn, cfg *tunnelConfig, tlsCfg *tls.Config) {
	defer local.Close()
	d := &tls.Dialer{NetDialer: &net.Dialer{Timeout: tunnelDialTimeout, KeepAlive: 30 * time.Second}, Config: tlsCfg}
	dctx, cancel := context.WithTimeout(ctx, tunnelDialTimeout)
	rc, err := d.DialContext(dctx, "tcp", cfg.Server)
	cancel()
	if err != nil {
		log.Printf("[tunnel] 连接出口 %s 失败: %v", cfg.Server, err)
		// 出口不通时稍等再断开：tcp_pool 的预连接被立刻断开会马上重连，出口拒连时会空转
		select {
		case <-ctx.Done():
		case <-time.After(time.Second):
		}
		return
	}
	remote := rc.(*tls.Conn)
	defer remote.Close()
	req, err := marshalConnect(cfg.User, cfg.Pass, cfg.Target)
	if err != nil {
		log.Printf("[tunnel] %v", err)
		return
	}
	if _, err := remote.Write(req); err != nil {
		return
	}
	pipeTunnel(local, remote, func(r io.Reader) error {
		status, err := readRelayResponse(r)
		if err != nil {
			return err
		}
		if status != relayStatusOK {
			return fmt.Errorf("出口拒绝（状态 %d）", status)
		}
		return nil
	})
}

// ---------- 服务端（出口节点） ----------

type tunnelServer struct {
	users atomic.Pointer[map[string]tunnelUser]
}

func (s *tunnelServer) setUsers(list []tunnelUser) {
	m := make(map[string]tunnelUser, len(list))
	for _, u := range list {
		if u.User == "" || u.Pass == "" {
			continue
		}
		tcp, tcpOK := normalizeTarget(u.Target)
		udp, udpOK := normalizeTarget(u.UDPTarget)
		if !tcpOK {
			tcp = ""
		}
		if !udpOK {
			udp = ""
		}
		if tcp == "" && udp == "" {
			continue
		}
		u.Target, u.UDPTarget = tcp, udp
		m[u.User] = u
	}
	s.users.Store(&m)
}

// authorize 校验凭据与目标；目标必须正好是这条规则的落地地址，出口不能被拿来当开放代理。
// 返回的 udp 表示这是 UDP over TCP 请求（gost 设置 FUDP 命令位，新版还带网络特性 UDP）。
func (s *tunnelServer) authorize(req *relayRequest) (target string, udp bool, status byte) {
	udp = req.Cmd&relayFlagUDP != 0 || req.Network == relayNetworkUDP
	if req.Cmd&relayCmdMask != relayCmdConnect || (req.Network != relayNetworkTCP && req.Network != relayNetworkUDP) {
		return "", udp, relayStatusBadRequest
	}
	target, status = s.authorizeTarget(req, udp)
	return target, udp, status
}

func (s *tunnelServer) authorizeTarget(req *relayRequest, udp bool) (string, byte) {
	if !req.HasAuth || !req.HasAddr {
		return "", relayStatusUnauthorized
	}
	m := s.users.Load()
	u, ok := (*m)[req.User]
	if !ok || subtle.ConstantTimeCompare([]byte(u.Pass), []byte(req.Pass)) != 1 {
		return "", relayStatusUnauthorized
	}
	allowed := u.Target
	if udp {
		allowed = u.UDPTarget
	}
	target, ok := normalizeTarget(net.JoinHostPort(req.Host, strconv.Itoa(int(req.Port))))
	if !ok || allowed == "" || target != allowed {
		return "", relayStatusForbidden
	}
	return target, relayStatusOK
}

func (s *tunnelServer) handle(ctx context.Context, c net.Conn) {
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(tunnelHandshakeTimeout))
	tc := c.(*tls.Conn)
	if err := tc.HandshakeContext(ctx); err != nil {
		return
	}
	req, err := readRelayRequest(tc)
	if err != nil {
		return
	}
	target, udp, status := s.authorize(req)
	if status != relayStatusOK {
		log.Printf("[tunnel] 拒绝 %s（用户 %q，状态 %d）", c.RemoteAddr(), req.User, status)
		_ = writeRelayResponse(tc, status)
		return
	}
	if udp {
		s.handleUDP(ctx, tc, req.User, target)
		return
	}
	dst, err := (&net.Dialer{Timeout: tunnelDialTimeout, KeepAlive: 30 * time.Second}).DialContext(ctx, "tcp", target)
	if err != nil {
		log.Printf("[tunnel] %s 连接落地 %s 失败: %v", req.User, target, err)
		_ = writeRelayResponse(tc, relayStatusHostUnreachable)
		return
	}
	defer dst.Close()
	if err := writeRelayResponse(tc, relayStatusOK); err != nil {
		return
	}
	_ = c.SetDeadline(time.Time{})
	pipeTunnel(dst, tc, nil)
}

func loadServerCert(cfg *tunnelConfig) (*tls.Config, error) {
	cert, err := tls.LoadX509KeyPair(cfg.Cert, cfg.Key)
	if err != nil {
		return nil, err
	}
	return &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}, nil
}

// runTunnelServer 监听出口端口；配置文件每 2 秒检查一次，用户变化即时生效，
// 端口或证书变化时换新监听，已建立的连接都不断开。
func runTunnelServer(ctx context.Context, path string, cfg *tunnelConfig) error {
	srv := &tunnelServer{}
	srv.setUsers(cfg.Users)
	var (
		mu  sync.Mutex
		ln  net.Listener
		cur tunnelConfig
	)
	listen := func(c *tunnelConfig) error {
		if !validPort(c.Port) {
			return fmt.Errorf("出口端口不合法: %d", c.Port)
		}
		tlsCfg, err := loadServerCert(c)
		if err != nil {
			return fmt.Errorf("加载出口证书失败: %w", err)
		}
		raw, err := net.Listen("tcp", net.JoinHostPort("", strconv.Itoa(c.Port)))
		if err != nil {
			return err
		}
		nl := tls.NewListener(raw, tlsCfg)
		mu.Lock()
		old := ln
		ln, cur = nl, *c
		mu.Unlock()
		if old != nil {
			old.Close()
		}
		log.Printf("[tunnel] 出口监听 :%d，%d 条隧道", c.Port, len(c.Users))
		go func() {
			for {
				conn, err := nl.Accept()
				if err != nil {
					var ne net.Error
					if errors.As(err, &ne) && ne.Timeout() {
						time.Sleep(50 * time.Millisecond)
						continue
					}
					return // 监听被替换或关闭
				}
				go srv.handle(ctx, conn)
			}
		}()
		return nil
	}
	if err := listen(cfg); err != nil {
		return err
	}
	lastMod := fileStamp(path)
	t := time.NewTicker(tunnelReloadInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			mu.Lock()
			ln.Close()
			mu.Unlock()
			return nil
		case <-t.C:
		}
		stamp := fileStamp(path)
		if stamp == lastMod {
			continue
		}
		next, err := loadTunnelConfig(path)
		if err != nil || next.Role != "server" {
			log.Printf("[tunnel] 重新加载配置失败，继续用旧配置: %v", err)
			continue
		}
		lastMod = stamp
		srv.setUsers(next.Users)
		mu.Lock()
		rebind := next.Port != cur.Port || next.Cert != cur.Cert || next.Key != cur.Key || next.CertFP != cur.CertFP
		mu.Unlock()
		if rebind {
			if err := listen(next); err != nil {
				log.Printf("[tunnel] 换新监听失败，继续用旧监听: %v", err)
			}
		} else {
			log.Printf("[tunnel] 已重新加载，%d 条隧道", len(next.Users))
		}
	}
}

func fileStamp(path string) string {
	fi, err := os.Stat(path)
	if err != nil {
		return ""
	}
	return fmt.Sprintf("%d-%d", fi.ModTime().UnixNano(), fi.Size())
}

// ---------- 双向转发 ----------

type closeWriter interface{ CloseWrite() error }

// pipeTunnel 双向拷贝并保留半关闭：一侧读到 EOF 后只关闭另一侧的写方向，
// 两个方向都结束才返回。preDown 非 nil 时，下行在拷贝前先由它消费响应头。
func pipeTunnel(local net.Conn, remote net.Conn, preDown func(io.Reader) error) {
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, err := io.Copy(remote, local)
		if cw, ok := remote.(closeWriter); ok && err == nil {
			_ = cw.CloseWrite()
		} else {
			remote.Close()
		}
	}()
	var err error
	if preDown != nil {
		if err = preDown(remote); err != nil {
			log.Printf("[tunnel] %v", err)
		}
	}
	if err == nil {
		_, err = io.Copy(local, remote)
	}
	if cw, ok := local.(closeWriter); ok && err == nil {
		_ = cw.CloseWrite()
	} else {
		local.Close()
		remote.Close()
	}
	wg.Wait()
}
