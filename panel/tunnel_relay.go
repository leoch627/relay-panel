package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/go-gost/relay"
)

// 本文件是 gost relay 协议（github.com/go-gost/relay，MIT）在 TLS 之上的客户端与服务端实现，
// 线上格式与 gost v3 的 relay+tls 一致：中转端可以连 gost 的 relay+tls 服务端，出口端也接受
// gost 客户端。只实现隧道转发需要的部分：CONNECT（TCP）与 CONNECT|FUDP（UDP over TCP），
// 用户名密码认证，以及 gost 默认的「请求随首包发送、响应随首包返回」时序。
//
// 时序与 gost 相同：中转端收到连接即完成 TLS 握手（配合 tcp_pool 预连接池省掉握手时延），
// 但 relay 请求随第一段数据一起发出，出口只在用户真正有数据时才连接落地机。这样 tcp_pool
// 预连接不会在落地机上留下空闲连接，PROXY 头作为第一段数据与请求一起到达出口并原样转给落地机。

const (
	tunnelDialTimeout    = 10 * time.Second
	tunnelRequestTimeout = 15 * time.Second // 与 gost relay 服务端 readTimeout 默认值一致
	tunnelUDPIdle        = 3 * time.Minute
	tunnelUDPMaxDatagram = 65535
)

// ---------- TLS ----------

// tunnelClientTLS 只信任出口节点上报的那张自签证书，并校验其 SAN。
func tunnelClientTLS(certPEM string) (*tls.Config, error) {
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM([]byte(certPEM)) {
		return nil, errors.New("出口证书无法解析")
	}
	return &tls.Config{
		RootCAs:    pool,
		ServerName: tunnelServerName,
		MinVersion: tls.VersionTLS12,
	}, nil
}

// ---------- 客户端连接封装 ----------

// relayClientConn 缓存 relay 请求，随第一次 Write 一并发出；第一次 Read 先读取并检查响应。
type relayClientConn struct {
	net.Conn
	udp     bool
	wmu     sync.Mutex
	pending []byte // 尚未发出的请求
	rOnce   sync.Once
	rErr    error
}

func newRelayClientConn(conn net.Conn, network, target, password string) (*relayClientConn, error) {
	req := relay.Request{Version: relay.Version1, Cmd: relay.CmdConnect}
	udp := network == "udp"
	if udp {
		req.Cmd |= relay.FUDP
		req.Features = append(req.Features, &relay.NetworkFeature{Network: relay.NetworkUDP})
	}
	req.Features = append(req.Features, &relay.UserAuthFeature{Username: tunnelAuthUser, Password: password})
	af := &relay.AddrFeature{}
	if err := af.ParseFrom(target); err != nil {
		return nil, err
	}
	req.Features = append(req.Features, af)
	var buf bytes.Buffer
	if _, err := req.WriteTo(&buf); err != nil {
		return nil, err
	}
	return &relayClientConn{Conn: conn, udp: udp, pending: buf.Bytes()}, nil
}

func (c *relayClientConn) readResponse() error {
	c.rOnce.Do(func() {
		var resp relay.Response
		if _, err := resp.ReadFrom(c.Conn); err != nil {
			c.rErr = err
			return
		}
		if resp.Status != relay.StatusOK {
			c.rErr = fmt.Errorf("出口拒绝：%s", relayStatusText(resp.Status))
		}
	})
	return c.rErr
}

func (c *relayClientConn) Read(b []byte) (int, error) {
	if err := c.readResponse(); err != nil {
		return 0, err
	}
	if !c.udp {
		return c.Conn.Read(b)
	}
	return readUDPFrame(c.Conn, b)
}

func (c *relayClientConn) Write(b []byte) (int, error) {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	var out []byte
	if c.udp {
		if len(b) > math.MaxUint16 {
			return 0, errors.New("UDP 数据报过大")
		}
		out = make([]byte, 0, len(c.pending)+2+len(b))
		out = append(out, c.pending...)
		out = binary.BigEndian.AppendUint16(out, uint16(len(b)))
		out = append(out, b...)
	} else if len(c.pending) > 0 {
		out = append(append(make([]byte, 0, len(c.pending)+len(b)), c.pending...), b...)
	} else {
		return c.Conn.Write(b)
	}
	c.pending = nil
	if _, err := c.Conn.Write(out); err != nil {
		return 0, err
	}
	return len(b), nil
}

// CloseWrite 半关闭。用户一个字节都没发就关闭（典型的是 tcp_pool 预连接到期）时请求从未发出，
// 直接关闭隧道连接，出口不会因此去连接落地机。
func (c *relayClientConn) CloseWrite() error {
	c.wmu.Lock()
	unused := len(c.pending) > 0
	c.wmu.Unlock()
	if unused {
		return c.Conn.Close()
	}
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

// relayServerConn 把成功响应缓存到第一次 Write 时发出（gost 默认行为）。
type relayServerConn struct {
	net.Conn
	udp     bool
	wmu     sync.Mutex
	pending []byte
}

func (c *relayServerConn) Read(b []byte) (int, error) {
	if !c.udp {
		return c.Conn.Read(b)
	}
	return readUDPFrame(c.Conn, b)
}

func (c *relayServerConn) Write(b []byte) (int, error) {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	var out []byte
	if c.udp {
		if len(b) > math.MaxUint16 {
			return 0, errors.New("UDP 数据报过大")
		}
		out = append(out, c.pending...)
		out = binary.BigEndian.AppendUint16(out, uint16(len(b)))
		out = append(out, b...)
	} else if len(c.pending) > 0 {
		out = append(append(out, c.pending...), b...)
	} else {
		return c.Conn.Write(b)
	}
	c.pending = nil
	if _, err := c.Conn.Write(out); err != nil {
		return 0, err
	}
	return len(b), nil
}

func (c *relayServerConn) CloseWrite() error {
	c.wmu.Lock()
	if len(c.pending) > 0 {
		_, err := c.Conn.Write(c.pending)
		c.pending = nil
		if err != nil {
			c.wmu.Unlock()
			return err
		}
	}
	c.wmu.Unlock()
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

func readUDPFrame(r io.Reader, b []byte) (int, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, err
	}
	n := int(binary.BigEndian.Uint16(hdr[:]))
	if len(b) >= n {
		return io.ReadFull(r, b[:n])
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(r, buf); err != nil {
		return 0, err
	}
	return copy(b, buf), nil
}

func relayStatusText(code uint8) string {
	switch code {
	case relay.StatusBadRequest:
		return "请求格式错误"
	case relay.StatusUnauthorized:
		return "认证失败"
	case relay.StatusForbidden:
		return "目标被禁止"
	case relay.StatusTimeout:
		return "超时"
	case relay.StatusServiceUnavailable:
		return "服务不可用"
	case relay.StatusHostUnreachable:
		return "落地主机不可达"
	case relay.StatusNetworkUnreachable:
		return "落地网络不可达"
	default:
		return "状态码 " + strconv.Itoa(int(code))
	}
}

// pipe 双向转发；一侧读完后半关闭另一侧的写方向，两侧都结束后关闭连接。
func pipe(a, b net.Conn) {
	var wg sync.WaitGroup
	cp := func(dst, src net.Conn) {
		defer wg.Done()
		_, _ = io.Copy(dst, src)
		if cw, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		} else {
			_ = dst.Close()
		}
	}
	wg.Add(2)
	go cp(a, b)
	go cp(b, a)
	wg.Wait()
	_ = a.Close()
	_ = b.Close()
}

// ---------- 中转端（entry） ----------

// TunnelEntry 在 127.0.0.1:本地端口 接收 tcp_pool 的 TCP/UDP，经 relay+tls 送到出口。
type TunnelEntry struct {
	Listen    string
	ExitAddr  string
	Password  string
	TCPTarget string
	UDPTarget string
	tlsCfg    *tls.Config
	dial      func(ctx context.Context) (net.Conn, error) // 测试可替换
	logMu     sync.Mutex
	logLast   time.Time
	logMuted  int
}

// logDialError 限频记录连接出口失败：tcp_pool 预连接池会持续补充连接，出口故障时每秒可能失败很多次。
func (e *TunnelEntry) logDialError(kind string, err error) {
	e.logMu.Lock()
	defer e.logMu.Unlock()
	if time.Since(e.logLast) < 10*time.Second {
		e.logMuted++
		return
	}
	suffix := ""
	if e.logMuted > 0 {
		suffix = fmt.Sprintf("（此前 10 秒内另有 %d 次失败）", e.logMuted)
	}
	log.Printf("[tunnel] %s连接出口 %s 失败: %v%s", kind, e.ExitAddr, err, suffix)
	e.logLast, e.logMuted = time.Now(), 0
}

func NewTunnelEntry(cfg *tunnelInstanceConfig) (*TunnelEntry, error) {
	tlsCfg, err := tunnelClientTLS(cfg.CertPEM)
	if err != nil {
		return nil, err
	}
	e := &TunnelEntry{Listen: cfg.Listen, ExitAddr: cfg.ExitAddr, Password: cfg.Password,
		TCPTarget: cfg.TCPTarget, UDPTarget: cfg.UDPTarget, tlsCfg: tlsCfg}
	e.dial = func(ctx context.Context) (net.Conn, error) {
		d := &tls.Dialer{NetDialer: &net.Dialer{Timeout: tunnelDialTimeout, KeepAlive: 30 * time.Second}, Config: e.tlsCfg}
		return d.DialContext(ctx, "tcp", e.ExitAddr)
	}
	return e, nil
}

func (e *TunnelEntry) dialRelay(network, target string) (*relayClientConn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), tunnelDialTimeout)
	defer cancel()
	conn, err := e.dial(ctx)
	if err != nil {
		return nil, err
	}
	rc, err := newRelayClientConn(conn, network, target, e.Password)
	if err != nil {
		conn.Close()
		return nil, err
	}
	return rc, nil
}

// Serve 运行到出错为止（监听失败等）；返回前关闭已打开的监听。
func (e *TunnelEntry) Serve() error {
	errc := make(chan error, 2)
	var closers []io.Closer
	if e.TCPTarget != "" {
		ln, err := net.Listen("tcp", e.Listen)
		if err != nil {
			return err
		}
		closers = append(closers, ln)
		go func() { errc <- e.serveTCP(ln) }()
	}
	if e.UDPTarget != "" {
		pc, err := net.ListenPacket("udp", e.Listen)
		if err != nil {
			for _, c := range closers {
				c.Close()
			}
			return err
		}
		closers = append(closers, pc)
		go func() { errc <- e.serveUDP(pc) }()
	}
	if len(closers) == 0 {
		return errors.New("未配置任何转发目标")
	}
	log.Printf("[tunnel] 中转端 %s → %s（TCP %q UDP %q）", e.Listen, e.ExitAddr, e.TCPTarget, e.UDPTarget)
	err := <-errc
	for _, c := range closers {
		c.Close()
	}
	return err
}

func (e *TunnelEntry) serveTCP(ln net.Listener) error {
	for {
		c, err := ln.Accept()
		if err != nil {
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				time.Sleep(50 * time.Millisecond)
				continue
			}
			return err
		}
		go func() {
			rc, err := e.dialRelay("tcp", e.TCPTarget)
			if err != nil {
				e.logDialError("", err)
				c.Close()
				return
			}
			pipe(c, rc)
		}()
	}
}

type udpSession struct {
	conn  *relayClientConn // 连上出口前为 nil
	queue [][]byte         // 连上出口前到达的数据报
	last  time.Time
}

const udpSessionQueueMax = 64

// serveUDP 每个来源地址（tcp_pool 为每个用户开一个本地 UDP 套接字）对应一条到出口的隧道连接。
// 新会话在后台连接出口，期间到达的数据报先排队，不阻塞其他会话。
func (e *TunnelEntry) serveUDP(pc net.PacketConn) error {
	var mu sync.Mutex
	sessions := map[string]*udpSession{}
	closeAll := func() {
		mu.Lock()
		for k, s := range sessions {
			if s.conn != nil {
				s.conn.Close()
			}
			delete(sessions, k)
		}
		mu.Unlock()
	}
	stop := make(chan struct{})
	defer close(stop)
	go func() { // 回收空闲会话
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case now := <-t.C:
				mu.Lock()
				for k, s := range sessions {
					if s.conn != nil && now.Sub(s.last) > tunnelUDPIdle {
						s.conn.Close()
						delete(sessions, k)
					}
				}
				mu.Unlock()
			}
		}
	}()
	buf := make([]byte, tunnelUDPMaxDatagram)
	for {
		n, addr, err := pc.ReadFrom(buf)
		if err != nil {
			closeAll()
			return err
		}
		key := addr.String()
		mu.Lock()
		s := sessions[key]
		if s == nil {
			s = &udpSession{last: time.Now(), queue: [][]byte{append([]byte(nil), buf[:n]...)}}
			sessions[key] = s
			mu.Unlock()
			go e.startUDPSession(pc, addr, key, s, &mu, sessions)
			continue
		}
		s.last = time.Now()
		conn := s.conn
		if conn == nil {
			if len(s.queue) < udpSessionQueueMax {
				s.queue = append(s.queue, append([]byte(nil), buf[:n]...))
			}
			mu.Unlock()
			continue
		}
		mu.Unlock()
		if _, err := conn.Write(buf[:n]); err != nil {
			conn.Close()
		}
	}
}

func (e *TunnelEntry) startUDPSession(pc net.PacketConn, addr net.Addr, key string, s *udpSession, mu *sync.Mutex, sessions map[string]*udpSession) {
	remove := func() {
		mu.Lock()
		if sessions[key] == s {
			delete(sessions, key)
		}
		mu.Unlock()
	}
	rc, err := e.dialRelay("udp", e.UDPTarget)
	if err != nil {
		e.logDialError("UDP ", err)
		remove()
		return
	}
	// 先按顺序发完排队的数据报，队列清空后再交给主循环直接写，保持数据报顺序
	for {
		mu.Lock()
		if sessions[key] != s { // 监听已关闭
			mu.Unlock()
			rc.Close()
			return
		}
		queue := s.queue
		s.queue = nil
		if len(queue) == 0 {
			s.conn = rc
			mu.Unlock()
			break
		}
		mu.Unlock()
		for _, d := range queue {
			_, _ = rc.Write(d)
		}
	}
	rb := make([]byte, tunnelUDPMaxDatagram)
	for {
		m, err := rc.Read(rb)
		if err != nil {
			break
		}
		mu.Lock()
		s.last = time.Now()
		mu.Unlock()
		_, _ = pc.WriteTo(rb[:m], addr)
	}
	rc.Close()
	remove()
}

// ---------- 出口端（exit） ----------

// TunnelExit 是 relay+tls 服务端：认证后按请求连接落地机。
type TunnelExit struct {
	Listen   string
	Password string
	tlsCfg   *tls.Config
	dialer   net.Dialer
}

func NewTunnelExit(cfg *tunnelInstanceConfig) (*TunnelExit, error) {
	cert, err := tls.LoadX509KeyPair(cfg.CertFile, cfg.KeyFile)
	if err != nil {
		return nil, fmt.Errorf("加载出口证书失败: %w", err)
	}
	return &TunnelExit{
		Listen:   cfg.Listen,
		Password: cfg.Password,
		tlsCfg:   &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12},
		dialer:   net.Dialer{Timeout: tunnelDialTimeout, KeepAlive: 30 * time.Second},
	}, nil
}

func (x *TunnelExit) Serve() error {
	ln, err := net.Listen("tcp", x.Listen)
	if err != nil {
		return err
	}
	defer ln.Close()
	log.Printf("[tunnel] 出口端监听 %s", x.Listen)
	return x.serve(tls.NewListener(ln, x.tlsCfg))
}

func (x *TunnelExit) serve(ln net.Listener) error {
	for {
		c, err := ln.Accept()
		if err != nil {
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				time.Sleep(50 * time.Millisecond)
				continue
			}
			return err
		}
		go x.handle(c)
	}
}

func (x *TunnelExit) handle(c net.Conn) {
	_ = c.SetReadDeadline(time.Now().Add(tunnelRequestTimeout))
	var req relay.Request
	if _, err := req.ReadFrom(c); err != nil {
		c.Close() // 预连接到期关闭或握手失败，属正常情况，不记日志
		return
	}
	_ = c.SetReadDeadline(time.Time{})
	reject := func(status uint8, why string, args ...any) {
		resp := relay.Response{Version: relay.Version1, Status: status}
		_, _ = resp.WriteTo(c)
		if why != "" {
			log.Printf("[tunnel] 拒绝 %s: "+why, append([]any{c.RemoteAddr()}, args...)...)
		}
		c.Close()
	}
	if req.Version != relay.Version1 {
		reject(relay.StatusBadRequest, "协议版本 %d", req.Version)
		return
	}
	var user, pass, target string
	network := "tcp"
	for _, f := range req.Features {
		switch v := f.(type) {
		case *relay.UserAuthFeature:
			user, pass = v.Username, v.Password
		case *relay.AddrFeature:
			target = net.JoinHostPort(v.Host, strconv.Itoa(int(v.Port)))
		case *relay.NetworkFeature:
			if v.Network == relay.NetworkUDP {
				network = "udp"
			}
		}
	}
	if req.Cmd&relay.FUDP == relay.FUDP {
		network = "udp"
	}
	okUser := subtle.ConstantTimeCompare([]byte(user), []byte(tunnelAuthUser)) == 1
	okPass := subtle.ConstantTimeCompare([]byte(pass), []byte(x.Password)) == 1
	if !okUser || !okPass {
		reject(relay.StatusUnauthorized, "认证失败")
		return
	}
	if cmd := req.Cmd & relay.CmdMask; cmd != 0 && cmd != relay.CmdConnect {
		reject(relay.StatusBadRequest, "不支持的命令 %d", cmd)
		return
	}
	if target == "" {
		reject(relay.StatusBadRequest, "未指定目标")
		return
	}
	rc, err := x.dialer.Dial(network, target)
	if err != nil {
		reject(relay.StatusNetworkUnreachable, "连接落地 %s/%s 失败: %v", target, network, err)
		return
	}
	var resp bytes.Buffer
	_, _ = (&relay.Response{Version: relay.Version1, Status: relay.StatusOK}).WriteTo(&resp)
	sc := &relayServerConn{Conn: c, udp: network == "udp", pending: resp.Bytes()}
	if network == "tcp" {
		pipe(sc, rc)
		return
	}
	pipeUDP(sc, rc)
}

// pipeUDP 在 TLS 流（带长度前缀的数据报）与已连接的 UDP 套接字之间转发；
// 两个方向都超过 tunnelUDPIdle 没有数据时关闭。
func pipeUDP(tun *relayServerConn, udp net.Conn) {
	var last atomic.Int64
	last.Store(time.Now().UnixNano())
	done := make(chan struct{}, 2)
	go func() {
		buf := make([]byte, tunnelUDPMaxDatagram)
		for {
			n, err := tun.Read(buf)
			if err != nil {
				break
			}
			last.Store(time.Now().UnixNano())
			_, _ = udp.Write(buf[:n])
		}
		done <- struct{}{}
	}()
	go func() {
		buf := make([]byte, tunnelUDPMaxDatagram)
		for {
			_ = udp.SetReadDeadline(time.Now().Add(tunnelUDPIdle / 6))
			n, err := udp.Read(buf)
			if err != nil {
				var ne net.Error
				if errors.As(err, &ne) && ne.Timeout() {
					if time.Since(time.Unix(0, last.Load())) < tunnelUDPIdle {
						continue
					}
					break
				}
				if errors.Is(err, net.ErrClosed) {
					break
				}
				continue // 例如 ICMP 端口不可达，忽略后继续等待
			}
			last.Store(time.Now().UnixNano())
			if _, err := tun.Write(buf[:n]); err != nil {
				break
			}
		}
		done <- struct{}{}
	}()
	<-done
	tun.Close()
	udp.Close()
	<-done
}
