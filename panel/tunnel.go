package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"strconv"
)

// gost TLS 隧道转发：用户 → 中转节点 tcp_pool → 本机 gost（127.0.0.1:本地端口）
// → relay+tls 隧道 → 出口节点 gost → 落地机。
//
// tcp_pool 仍负责监听、限速、配额、统计和 PROXY 头；PROXY 头作为普通数据经隧道
// 原样到达落地机，落地端 acceptProxyProtocol 照常拿到用户真实 IP。出口节点也是面板
// 里的被控节点，证书由出口节点自行生成，中转端只信任这一张证书（防中间人），并用
// 主控为出口节点生成的随机密码认证，未认证的连接无法把出口当作代理使用。

const (
	tunnelNone    = ""
	tunnelGostTLS = "gost_tls"

	// 出口证书的 SAN，与真实域名无关；中转端用它做主机名校验
	tunnelServerName = "relay-panel-tunnel"
	tunnelAuthUser   = "relay-panel"

	// 中转节点本机 gost 监听端口的分配范围（只绑 127.0.0.1）。同节点规则不能监听这些已分配的端口。
	tunnelLocalPortMin = 41000
	tunnelLocalPortMax = 44999
)

func ruleUsesTunnel(r *Rule) bool { return r != nil && r.Tunnel == tunnelGostTLS }

// tunnelPayload 是下发给中转节点的隧道参数；节点据此在本机生成 gost 配置。
type tunnelPayload struct {
	LocalPort int    `json:"local_port"`
	ExitAddr  string `json:"exit_addr"` // host:port
	Password  string `json:"password"`
	CertPEM   string `json:"cert_pem"`             // 出口节点自签证书，中转端只信任它
	TCPTarget string `json:"tcp_target,omitempty"` // 落地 host:port，空表示不转发 TCP
	UDPTarget string `json:"udp_target,omitempty"`
}

// tunnelServerPayload 是下发给出口节点的服务端参数，非出口节点为空。
type tunnelServerPayload struct {
	Port     int    `json:"port"`
	Password string `json:"password"`
}

func newTunnelSecret() (string, error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

// buildTunnelPayload 组装中转端隧道参数；出口未就绪时返回可展示的原因。
func buildTunnelPayload(r *Rule, exit *Node) (*tunnelPayload, string) {
	if exit == nil || exit.Deleting {
		return nil, "出口节点不存在或正在清理"
	}
	if exit.TunnelPort <= 0 || exit.TunnelSecret == "" || exit.Address == "" {
		return nil, "出口节点未开启 TLS 隧道或未填写入口地址"
	}
	cert := ParseNodeReport(exit).TunnelCert
	if cert == "" {
		return nil, "出口节点尚未上报隧道证书（需在线并升级到支持隧道的版本）"
	}
	p := &tunnelPayload{
		LocalPort: r.TunnelLocalPort,
		ExitAddr:  net.JoinHostPort(exit.Address, strconv.Itoa(exit.TunnelPort)),
		Password:  exit.TunnelSecret,
		CertPEM:   cert,
	}
	if r.EnableTCP {
		p.TCPTarget = net.JoinHostPort(r.RemoteHost, strconv.Itoa(r.RemoteTCPPort))
	}
	if r.EnableUDP {
		p.UDPTarget = net.JoinHostPort(r.RemoteHost, strconv.Itoa(r.RemoteUDPPort))
	}
	return p, ""
}

// tunnelRevision 把出口参数（地址、端口、证书、密码）折进下发版本：出口节点变化时
// 中转端会重新应用规则，而不依赖规则自身的修改时间。
func tunnelRevision(base int64, env string, p *tunnelPayload, pending string) int64 {
	h := sha256.New()
	fmt.Fprintf(h, "%d\x00%s\x00%s\x00", base, env, pending)
	if p != nil {
		data, _ := json.Marshal(p)
		h.Write(data)
	}
	sum := h.Sum(nil)
	return int64(binary.BigEndian.Uint64(sum[:8]) & 0x3fffffffffffffff)
}

// reservedPortsLocked 返回某节点上被隧道占用的端口：已分配给规则的本地 gost 端口，
// 以及该节点作为出口时的隧道监听端口。调用方持有 s.mu。
func (s *Store) reservedPortsLocked(nodeID int64, ignoreTag string) map[int]string {
	out := map[int]string{}
	if nodeID == 0 {
		return out
	}
	for _, x := range s.st.Rules {
		if x.Tag != ignoreTag && x.NodeID == nodeID && ruleUsesTunnel(x) && x.TunnelLocalPort > 0 {
			out[x.TunnelLocalPort] = "规则 " + x.Tag + " 的隧道本地端口"
		}
	}
	for _, n := range s.st.Nodes {
		if n.ID == nodeID && n.TunnelPort > 0 {
			out[n.TunnelPort] = "本节点的 TLS 隧道出口端口"
		}
	}
	return out
}

// prepareTunnelLocked 校验隧道规则的出口并分配（或沿用）本地端口；直连规则清空隧道字段。
func (s *Store) prepareTunnelLocked(r *Rule) error {
	reserved := s.reservedPortsLocked(r.NodeID, r.Tag)
	if why, ok := reserved[r.ListenPort]; ok {
		return fmt.Errorf("监听端口 %d 已被%s占用", r.ListenPort, why)
	}
	if !ruleUsesTunnel(r) {
		r.Tunnel, r.TunnelExitID, r.TunnelLocalPort = tunnelNone, 0, 0
		return nil
	}
	if r.NodeID == 0 {
		return fmt.Errorf("TLS 隧道只能用于被控节点上的规则")
	}
	if r.TunnelExitID == r.NodeID {
		return fmt.Errorf("出口节点不能与中转节点相同")
	}
	var exit *Node
	for _, n := range s.st.Nodes {
		if n.ID == r.TunnelExitID {
			exit = n
		}
	}
	if exit == nil || exit.Deleting {
		return fmt.Errorf("出口节点不存在或正在清理")
	}
	if exit.TunnelPort <= 0 || exit.Address == "" {
		return fmt.Errorf("出口节点 %s 未开启 TLS 隧道或未填写入口地址", exit.Name)
	}
	r.TunnelLocalPort = 0
	for _, x := range s.st.Rules {
		if x.Tag == r.Tag && ruleUsesTunnel(x) && x.NodeID == r.NodeID && x.TunnelLocalPort > 0 {
			r.TunnelLocalPort = x.TunnelLocalPort // 沿用，避免无谓重启
		}
	}
	if r.TunnelLocalPort == 0 {
		listen := map[int]bool{}
		for _, x := range s.st.Rules {
			if x.NodeID == r.NodeID && x.Tag != r.Tag {
				listen[x.ListenPort] = true
			}
		}
		listen[r.ListenPort] = true
		for p := tunnelLocalPortMin; p <= tunnelLocalPortMax; p++ {
			if _, used := reserved[p]; !used && !listen[p] {
				r.TunnelLocalPort = p
				break
			}
		}
		if r.TunnelLocalPort == 0 {
			return fmt.Errorf("该节点的隧道本地端口（%d-%d）已用完", tunnelLocalPortMin, tunnelLocalPortMax)
		}
	}
	return nil
}

// SetNodeTunnel 开启（port>0）或关闭（port=0）节点的 TLS 隧道出口；首次开启时生成认证密码。
func (s *Store) SetNodeTunnel(id int64, port int) (*Node, error) {
	if port != 0 && !validPort(port) {
		return nil, fmt.Errorf("隧道端口需在 1-65535")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var node *Node
	for _, n := range s.st.Nodes {
		if n.ID == id {
			node = n
		}
	}
	if node == nil {
		return nil, ErrNotFound
	}
	if port == node.TunnelPort {
		return cloneNode(node), nil
	}
	if port == 0 {
		for _, x := range s.st.Rules {
			if ruleUsesTunnel(x) && x.TunnelExitID == id {
				return nil, fmt.Errorf("规则 %s 正在使用该节点作为出口，不能关闭隧道", x.Tag)
			}
		}
	} else {
		for _, x := range s.st.Rules {
			if x.NodeID != id {
				continue
			}
			if x.ListenPort == port {
				return nil, fmt.Errorf("端口 %d 已被本节点规则 %s 监听", port, x.Tag)
			}
			if ruleUsesTunnel(x) && x.TunnelLocalPort == port {
				return nil, fmt.Errorf("端口 %d 已分配给规则 %s 的隧道", port, x.Tag)
			}
		}
	}
	old := *node
	node.TunnelPort = port
	if port > 0 && node.TunnelSecret == "" {
		secret, err := newTunnelSecret()
		if err != nil {
			return nil, err
		}
		node.TunnelSecret = secret
	}
	if err := s.saveLocked(); err != nil {
		*node = old
		return nil, err
	}
	return cloneNode(node), nil
}
