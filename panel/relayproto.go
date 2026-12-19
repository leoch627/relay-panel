package main

// gost relay 协议（v1）的最小实现：只用 CONNECT 命令与 UserAuth / Addr / Network 三种特性，
// 字节格式与 gost v3 的 relay 协议一致，所以本面板的隧道两端都可以和官方 gost 的
// relay+tls 互通（例如出口改用 `gost -L relay+tls://user:pass@:8443`）。
//
// 编码格式摘自 github.com/go-gost/relay（relay.go、feature.go），按本项目需要做了删减和改写。
// 原项目许可证如下：
//
//	MIT License
//
//	Copyright (c) 2016 ginuerzh
//
//	Permission is hereby granted, free of charge, to any person obtaining a copy
//	of this software and associated documentation files (the "Software"), to deal
//	in the Software without restriction, including without limitation the rights
//	to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//	copies of the Software, and to permit persons to whom the Software is
//	furnished to do so, subject to the following conditions:
//
//	The above copyright notice and this permission notice shall be included in all
//	copies or substantial portions of the Software.
//
//	THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//	IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//	FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//	AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//	LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//	OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//	SOFTWARE.

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
)

const (
	relayVersion1 = 0x01

	relayCmdConnect = 0x01
	relayCmdMask    = 0x0F
	relayFlagUDP    = 0x80 // 旧版 gost 用来标记 UDP 的命令位

	relayStatusOK                  = 0x00
	relayStatusBadRequest          = 0x01
	relayStatusUnauthorized        = 0x02
	relayStatusForbidden           = 0x03
	relayStatusHostUnreachable     = 0x06
	relayStatusInternalServerError = 0x08

	relayFeatureUserAuth = 0x01
	relayFeatureAddr     = 0x02
	relayFeatureNetwork  = 0x04

	relayAddrIPv4   = 0x01
	relayAddrDomain = 0x03
	relayAddrIPv6   = 0x04

	relayNetworkTCP = 0x0000
	relayNetworkUDP = 0x0001
)

var errRelayBadVersion = errors.New("relay: 协议版本不对")

// relayRequest 是客户端发出的请求头。未知特性按 gost 的做法忽略，便于和新版 gost 互通。
type relayRequest struct {
	Cmd        byte
	User, Pass string
	HasAuth    bool
	Host       string
	Port       uint16
	HasAddr    bool
	Network    uint16
}

type relayFeature struct {
	typ  byte
	data []byte
}

func encodeRelayFeatures(fs []relayFeature) ([]byte, error) {
	n := 0
	for _, f := range fs {
		if len(f.data) > 0xFFFF {
			return nil, errors.New("relay: 特性过长")
		}
		n += 3 + len(f.data)
	}
	if n > 0xFFFF {
		return nil, errors.New("relay: 特性总长超出上限")
	}
	out := make([]byte, 0, n)
	for _, f := range fs {
		out = append(out, f.typ, byte(len(f.data)>>8), byte(len(f.data)))
		out = append(out, f.data...)
	}
	return out, nil
}

func decodeRelayFeatures(b []byte) ([]relayFeature, error) {
	var fs []relayFeature
	for len(b) > 0 {
		if len(b) < 3 {
			return nil, io.ErrUnexpectedEOF
		}
		l := int(binary.BigEndian.Uint16(b[1:3]))
		if len(b) < 3+l {
			return nil, io.ErrUnexpectedEOF
		}
		fs = append(fs, relayFeature{typ: b[0], data: b[3 : 3+l]})
		b = b[3+l:]
	}
	return fs, nil
}

// encodeRelayAddr 与 gost 的 AddrFeature 相同：ATYP | ADDR | PORT。
func encodeRelayAddr(host string, port uint16) ([]byte, error) {
	var b []byte
	if ip := net.ParseIP(host); ip != nil {
		if ip4 := ip.To4(); ip4 != nil {
			b = append([]byte{relayAddrIPv4}, ip4...)
		} else {
			b = append([]byte{relayAddrIPv6}, ip.To16()...)
		}
	} else {
		if len(host) == 0 || len(host) > 0xFF {
			return nil, errors.New("relay: 域名长度不合法")
		}
		b = append([]byte{relayAddrDomain, byte(len(host))}, host...)
	}
	return append(b, byte(port>>8), byte(port)), nil
}

func decodeRelayAddr(b []byte) (string, uint16, error) {
	if len(b) < 4 {
		return "", 0, io.ErrUnexpectedEOF
	}
	pos := 1
	var host string
	switch b[0] {
	case relayAddrIPv4:
		if len(b) < 1+net.IPv4len+2 {
			return "", 0, io.ErrUnexpectedEOF
		}
		host = net.IP(b[1 : 1+net.IPv4len]).String()
		pos += net.IPv4len
	case relayAddrIPv6:
		if len(b) < 1+net.IPv6len+2 {
			return "", 0, io.ErrUnexpectedEOF
		}
		host = net.IP(b[1 : 1+net.IPv6len]).String()
		pos += net.IPv6len
	case relayAddrDomain:
		l := int(b[1])
		if len(b) < 2+l+2 {
			return "", 0, io.ErrUnexpectedEOF
		}
		host = string(b[2 : 2+l])
		pos += 1 + l
	default:
		return "", 0, fmt.Errorf("relay: 未知地址类型 %d", b[0])
	}
	return host, binary.BigEndian.Uint16(b[pos:]), nil
}

// marshalConnect 生成 TCP CONNECT 请求：VER | CMD | FEALEN | FEATURES。
func marshalConnect(user, pass, target string) ([]byte, error) {
	return marshalConnectNet(user, pass, target, false)
}

// marshalConnectNet 生成 CONNECT 请求；udp 为 true 时与 gost 一样同时设置 FUDP 命令位和网络特性 UDP，
// 之后每个数据报在流上以 2 字节长度前缀传输。
func marshalConnectNet(user, pass, target string, udp bool) ([]byte, error) {
	host, portStr, err := net.SplitHostPort(target)
	if err != nil {
		return nil, err
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return nil, fmt.Errorf("relay: 端口不合法 %q", portStr)
	}
	if len(user) > 0xFF || len(pass) > 0xFF {
		return nil, errors.New("relay: 用户名或密码过长")
	}
	auth := make([]byte, 0, 2+len(user)+len(pass))
	auth = append(auth, byte(len(user)))
	auth = append(auth, user...)
	auth = append(auth, byte(len(pass)))
	auth = append(auth, pass...)
	cmd, network := byte(relayCmdConnect), []byte{0, 0}
	if udp {
		cmd, network = relayCmdConnect|relayFlagUDP, []byte{0, relayNetworkUDP}
	}
	addr, err := encodeRelayAddr(host, uint16(port))
	if err != nil {
		return nil, err
	}
	feats, err := encodeRelayFeatures([]relayFeature{
		{typ: relayFeatureUserAuth, data: auth},
		{typ: relayFeatureAddr, data: addr},
		{typ: relayFeatureNetwork, data: network},
	})
	if err != nil {
		return nil, err
	}
	out := []byte{relayVersion1, cmd, byte(len(feats) >> 8), byte(len(feats))}
	return append(out, feats...), nil
}

func readRelayRequest(r io.Reader) (*relayRequest, error) {
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return nil, err
	}
	if hdr[0] != relayVersion1 {
		return nil, errRelayBadVersion
	}
	req := &relayRequest{Cmd: hdr[1]}
	body := make([]byte, binary.BigEndian.Uint16(hdr[2:]))
	if _, err := io.ReadFull(r, body); err != nil {
		return nil, err
	}
	fs, err := decodeRelayFeatures(body)
	if err != nil {
		return nil, err
	}
	for _, f := range fs {
		switch f.typ {
		case relayFeatureUserAuth:
			d := f.data
			if len(d) < 2 || len(d) < 2+int(d[0]) {
				return nil, io.ErrUnexpectedEOF
			}
			ul := int(d[0])
			pl := int(d[1+ul])
			if len(d) < 2+ul+pl {
				return nil, io.ErrUnexpectedEOF
			}
			req.User, req.Pass, req.HasAuth = string(d[1:1+ul]), string(d[2+ul:2+ul+pl]), true
		case relayFeatureAddr:
			if req.Host, req.Port, err = decodeRelayAddr(f.data); err != nil {
				return nil, err
			}
			req.HasAddr = true
		case relayFeatureNetwork:
			if len(f.data) < 2 {
				return nil, io.ErrUnexpectedEOF
			}
			req.Network = binary.BigEndian.Uint16(f.data)
		}
	}
	return req, nil
}

// writeRelayResponse 写回不带特性的响应：VER | STATUS | 0x0000。
func writeRelayResponse(w io.Writer, status byte) error {
	_, err := w.Write([]byte{relayVersion1, status, 0, 0})
	return err
}

// readRelayResponse 读取响应并跳过可能附带的特性，返回状态码。
func readRelayResponse(r io.Reader) (byte, error) {
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, err
	}
	if hdr[0] != relayVersion1 {
		return 0, errRelayBadVersion
	}
	if n := int64(binary.BigEndian.Uint16(hdr[2:])); n > 0 {
		if _, err := io.CopyN(io.Discard, r, n); err != nil {
			return 0, err
		}
	}
	return hdr[1], nil
}
