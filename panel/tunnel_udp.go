package main

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

// TLS 隧道的 UDP：gost relay 协议的 UDP over TCP。请求带 FUDP 命令位和网络特性 UDP，
// 之后每个数据报在 TLS 流上以 2 字节大端长度前缀传输，与 gost 的 relay+tls 互通。
//
// 中转端按来源地址（tcp_pool 为每个用户会话开一个本地 UDP 套接字）各建一条隧道连接；
// 出口端每条隧道连接对应一个连到落地 UDP 端口的套接字。两端都在双向空闲 tunnelUDPIdle 后回收。

const (
	tunnelUDPIdle        = 3 * time.Minute
	tunnelUDPMaxDatagram = math.MaxUint16
	tunnelUDPQueueMax    = 64 // 隧道建好前每个会话最多缓存的数据报
)

func writeUDPFrame(w io.Writer, b []byte) error {
	if len(b) > tunnelUDPMaxDatagram {
		return errors.New("UDP 数据报过大")
	}
	buf := make([]byte, 2+len(b))
	binary.BigEndian.PutUint16(buf, uint16(len(b)))
	copy(buf[2:], b)
	_, err := w.Write(buf)
	return err
}

func readUDPFrame(r io.Reader, b []byte) (int, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, err
	}
	n := int(binary.BigEndian.Uint16(hdr[:]))
	if n > len(b) {
		return 0, fmt.Errorf("UDP 数据报 %d 字节超出缓冲区", n)
	}
	return io.ReadFull(r, b[:n])
}

// ---------- 中转端 ----------

// udpClientSession 是一个来源地址的会话。监听循环只把数据报非阻塞地放进 out，
// 由会话自己的写协程发到隧道：某条隧道拥塞时只丢它自己的包，不会卡住其他来源。
type udpClientSession struct {
	out  chan []byte
	done chan struct{}
	once sync.Once
	last atomic.Int64
}

func (s *udpClientSession) close() { s.once.Do(func() { close(s.done) }) }

const tunnelUDPWriteTimeout = 10 * time.Second

func runTunnelClientUDP(ctx context.Context, pc net.PacketConn, cfg *tunnelConfig, tlsCfg *tls.Config) error {
	var mu sync.Mutex
	sessions := map[string]*udpClientSession{}
	defer func() {
		mu.Lock()
		for k, s := range sessions {
			s.close()
			delete(sessions, k)
		}
		mu.Unlock()
	}()
	go func() { // 回收空闲会话
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
			mu.Lock()
			for k, s := range sessions {
				if time.Since(time.Unix(0, s.last.Load())) > tunnelUDPIdle {
					s.close()
					delete(sessions, k)
				}
			}
			mu.Unlock()
		}
	}()
	buf := make([]byte, tunnelUDPMaxDatagram)
	for {
		n, addr, err := pc.ReadFrom(buf)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		key := addr.String()
		mu.Lock()
		s := sessions[key]
		if s == nil {
			s = &udpClientSession{out: make(chan []byte, tunnelUDPQueueMax), done: make(chan struct{})}
			sessions[key] = s
			go udpClientSessionRun(ctx, pc, addr, s, cfg, tlsCfg, func() {
				mu.Lock()
				if sessions[key] == s {
					delete(sessions, key)
				}
				mu.Unlock()
			})
		}
		mu.Unlock()
		s.last.Store(time.Now().UnixNano())
		select {
		case s.out <- append([]byte(nil), buf[:n]...):
		default: // 该会话的隧道发不动，丢弃（UDP 语义）
		}
	}
}

func udpClientSessionRun(ctx context.Context, pc net.PacketConn, addr net.Addr, s *udpClientSession, cfg *tunnelConfig, tlsCfg *tls.Config, remove func()) {
	defer remove()
	defer s.close()
	d := &tls.Dialer{NetDialer: &net.Dialer{Timeout: tunnelDialTimeout, KeepAlive: 30 * time.Second}, Config: tlsCfg}
	dctx, cancel := context.WithTimeout(ctx, tunnelDialTimeout)
	rc, err := d.DialContext(dctx, "tcp", cfg.Server)
	cancel()
	if err != nil {
		log.Printf("[tunnel] UDP 连接出口 %s 失败: %v", cfg.Server, err)
		return
	}
	conn := rc.(*tls.Conn)
	defer conn.Close()
	req, err := marshalConnectNet(cfg.User, cfg.Pass, cfg.UDPTarget, true)
	if err != nil {
		log.Printf("[tunnel] %v", err)
		return
	}
	go func() { // 会话结束（空闲回收、监听关闭）时断开隧道，结束下面的读
		select {
		case <-s.done:
		case <-ctx.Done():
		}
		conn.Close()
	}()
	go func() { // 唯一的写协程：请求随第一批数据报发出，之后逐个写帧，带写超时
		pending := req
		for {
			var d []byte
			select {
			case <-s.done:
				return
			case d = <-s.out:
			}
			frame := binary.BigEndian.AppendUint16(pending, uint16(len(d)))
			frame = append(frame, d...)
			pending = nil
		drain: // 顺带合并已排队的数据报，减少 TLS 记录数
			for len(frame) < 32<<10 {
				select {
				case d = <-s.out:
					frame = binary.BigEndian.AppendUint16(frame, uint16(len(d)))
					frame = append(frame, d...)
				default:
					break drain
				}
			}
			_ = conn.SetWriteDeadline(time.Now().Add(tunnelUDPWriteTimeout))
			if _, err := conn.Write(frame); err != nil {
				s.close()
				return
			}
		}
	}()
	// 官方 gost 服务端把响应和第一个回包一起发，这里先读响应再读帧
	status, err := readRelayResponse(conn)
	if err != nil {
		return
	}
	if status != relayStatusOK {
		log.Printf("[tunnel] 出口拒绝 UDP（状态 %d）", status)
		return
	}
	buf := make([]byte, tunnelUDPMaxDatagram)
	for {
		n, err := readUDPFrame(conn, buf)
		if err != nil {
			return
		}
		s.last.Store(time.Now().UnixNano())
		_, _ = pc.WriteTo(buf[:n], addr)
	}
}

// ---------- 出口端 ----------

func (s *tunnelServer) handleUDP(ctx context.Context, tc *tls.Conn, user, target string) {
	dst, err := (&net.Dialer{Timeout: tunnelDialTimeout}).DialContext(ctx, "udp", target)
	if err != nil {
		log.Printf("[tunnel] %s 连接 UDP 落地 %s 失败: %v", user, target, err)
		_ = writeRelayResponse(tc, relayStatusHostUnreachable)
		return
	}
	defer dst.Close()
	if err := writeRelayResponse(tc, relayStatusOK); err != nil {
		return
	}
	_ = tc.SetDeadline(time.Time{})
	var last atomic.Int64
	last.Store(time.Now().UnixNano())
	done := make(chan struct{})
	go func() { // 落地 → 隧道
		defer close(done)
		buf := make([]byte, tunnelUDPMaxDatagram)
		for {
			_ = dst.SetReadDeadline(time.Now().Add(tunnelUDPIdle / 6))
			n, err := dst.Read(buf)
			if err != nil {
				var ne net.Error
				if errors.As(err, &ne) && ne.Timeout() {
					if time.Since(time.Unix(0, last.Load())) < tunnelUDPIdle {
						continue
					}
					return
				}
				if errors.Is(err, net.ErrClosed) {
					return
				}
				continue // 例如 ICMP 端口不可达，继续等
			}
			last.Store(time.Now().UnixNano())
			_ = tc.SetWriteDeadline(time.Now().Add(tunnelUDPWriteTimeout))
			if writeUDPFrame(tc, buf[:n]) != nil {
				return
			}
		}
	}()
	go func() { <-done; tc.Close() }() // 空闲超时后结束下面的读
	buf := make([]byte, tunnelUDPMaxDatagram)
	for { // 隧道 → 落地
		n, err := readUDPFrame(tc, buf)
		if err != nil {
			break
		}
		last.Store(time.Now().UnixNano())
		_, _ = dst.Write(buf[:n])
	}
	dst.Close()
	tc.Close()
	<-done
}
