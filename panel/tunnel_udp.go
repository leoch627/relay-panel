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

type udpClientSession struct {
	mu    sync.Mutex
	conn  *tls.Conn // 隧道建好前为 nil
	queue [][]byte
	last  atomic.Int64
}

func runTunnelClientUDP(ctx context.Context, pc net.PacketConn, cfg *tunnelConfig, tlsCfg *tls.Config) error {
	var mu sync.Mutex
	sessions := map[string]*udpClientSession{}
	defer func() {
		mu.Lock()
		for k, s := range sessions {
			s.mu.Lock()
			if s.conn != nil {
				s.conn.Close()
			}
			s.mu.Unlock()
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
					s.mu.Lock()
					if s.conn != nil {
						s.conn.Close()
					}
					s.mu.Unlock()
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
			s = &udpClientSession{queue: [][]byte{append([]byte(nil), buf[:n]...)}}
			s.last.Store(time.Now().UnixNano())
			sessions[key] = s
			mu.Unlock()
			go udpClientSessionRun(ctx, pc, addr, s, cfg, tlsCfg, func() {
				mu.Lock()
				if sessions[key] == s {
					delete(sessions, key)
				}
				mu.Unlock()
			})
			continue
		}
		mu.Unlock()
		s.last.Store(time.Now().UnixNano())
		s.mu.Lock()
		if s.conn == nil {
			if len(s.queue) < tunnelUDPQueueMax {
				s.queue = append(s.queue, append([]byte(nil), buf[:n]...))
			}
			s.mu.Unlock()
			continue
		}
		err = writeUDPFrame(s.conn, buf[:n])
		s.mu.Unlock()
		if err != nil {
			s.conn.Close()
		}
	}
}

func udpClientSessionRun(ctx context.Context, pc net.PacketConn, addr net.Addr, s *udpClientSession, cfg *tunnelConfig, tlsCfg *tls.Config, remove func()) {
	defer remove()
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
	// 请求和排队的数据报一起发出；之后主循环直接写，写锁保证帧不交错
	s.mu.Lock()
	out := append([]byte(nil), req...)
	for _, d := range s.queue {
		out = binary.BigEndian.AppendUint16(out, uint16(len(d)))
		out = append(out, d...)
	}
	s.queue = nil
	_, err = conn.Write(out)
	if err == nil {
		s.conn = conn
	}
	s.mu.Unlock()
	if err != nil {
		return
	}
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
