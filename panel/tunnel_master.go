package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net"
	"slices"
	"sort"
	"strconv"
)

// 主控侧的 TLS 隧道：校验、回环端口分配、凭据派生和下发内容。

const (
	nodeFeatureTLSTunnel = "tls_tunnel"
	// 隧道可以转发 UDP（relay 协议的 UDP over TCP，与 gost 兼容）
	nodeFeatureTLSTunnelUDP = "tls_tunnel_udp"
	// 隧道客户端的回环端口避开 Linux 默认的临时端口范围（32768-60999），
	// 免得本机出站连接偶尔占住它导致客户端起不来。
	tunnelLocalPortMax = 64999
	tunnelLocalPortMin = 61000
)

type tunnelClientPayload struct {
	Name   string `json:"name"`
	Listen string `json:"listen"`
	Server string `json:"server"`
	Pin    string `json:"pin"`
	User   string `json:"user"`
	Pass   string `json:"pass"`
	Target string `json:"target"`
	// UDPTarget 非空时客户端同时在本地端口监听 UDP，经隧道转到这里
	UDPTarget string `json:"udp_target,omitempty"`
}

type tunnelServerPayload struct {
	Port  int          `json:"port"`
	Users []tunnelUser `json:"users"`
}

type nodeTunnelPayload struct {
	Clients []tunnelClientPayload `json:"clients,omitempty"`
	Server  *tunnelServerPayload  `json:"server,omitempty"`
}

func tunnelClientName(tag string) string { return "c-" + tag }

// ruleTunnelTarget 是隧道的 TCP 落地地址；规则没开 TCP 时为空。
func ruleTunnelTarget(r *Rule) string {
	if !r.EnableTCP {
		return ""
	}
	return net.JoinHostPort(r.RemoteHost, strconv.Itoa(r.RemoteTCPPort))
}

// ruleTunnelUDPTarget 是隧道的 UDP 落地地址；规则没开 UDP 时为空。
func ruleTunnelUDPTarget(r *Rule) string {
	if !r.EnableUDP {
		return ""
	}
	port := r.RemoteUDPPort
	if port == 0 {
		port = r.RemoteTCPPort
	}
	return net.JoinHostPort(r.RemoteHost, strconv.Itoa(port))
}

func nodeTunnelAddr(n *Node) string {
	return net.JoinHostPort(n.Address, strconv.Itoa(n.TunnelPort))
}

// nodeHasFeature 按节点最近一次上报判断能力；从未上报过时返回 false。
func nodeHasFeature(n *Node, feature string) bool {
	return slices.Contains(ParseNodeReport(n).Features, feature)
}

func (s *Store) ensureTunnelKeyLocked() error {
	if s.st.TunnelKey != "" {
		return nil
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return err
	}
	s.st.TunnelKey = hex.EncodeToString(buf)
	return nil
}

// tunnelSecretFor 由主密钥和规则标签派生隧道密码，规则本身不存密码，规则接口也就不会泄露它。
func tunnelSecretFor(key, tag string) string {
	m := hmac.New(sha256.New, []byte(key))
	m.Write([]byte("relay-panel-tunnel\x00" + tag))
	return hex.EncodeToString(m.Sum(nil))[:32]
}

func (s *Store) tunnelSecret(tag string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return tunnelSecretFor(s.st.TunnelKey, tag)
}

func (s *Store) nodeLocked(id int64) *Node {
	for _, n := range s.st.Nodes {
		if n.ID == id {
			return n
		}
	}
	return nil
}

// tcpPortTakenLocked 报告节点上某个端口是否已被监听、隧道回环端口或隧道出口端口占用。
// 隧道客户端在回环端口上同时监听 TCP 和 UDP，所以 TCP、UDP 监听都算占用；
// 回环端口按任意监听地址算冲突（0.0.0.0 的监听同样会占住 127.0.0.1）。
func (s *Store) tcpPortTakenLocked(nodeID int64, port int, self *Rule) bool {
	if self != nil && (self.EnableTCP || self.EnableUDP) && self.ListenPort == port {
		return true
	}
	for _, x := range s.st.Rules {
		if x.NodeID != nodeID || (self != nil && x.Tag == self.Tag) {
			continue
		}
		if ((x.EnableTCP || x.EnableUDP) && x.ListenPort == port) || x.TunnelLocalPort == port {
			return true
		}
	}
	if n := s.nodeLocked(nodeID); n != nil && n.TunnelPort == port {
		return true
	}
	return false
}

// prepareTunnelLocked 校验隧道设置并分配（或沿用）中转节点上的回环端口。
func (s *Store) prepareTunnelLocked(r *Rule) error {
	if r.TunnelExitID == 0 {
		r.TunnelLocalPort = 0
		return nil
	}
	if r.NodeID == 0 {
		return fmt.Errorf("TLS 隧道的中转要放在被控节点上")
	}
	if r.TunnelExitID == r.NodeID {
		return fmt.Errorf("隧道出口不能是中转节点自己")
	}
	exit := s.nodeLocked(r.TunnelExitID)
	if exit == nil || exit.Deleting {
		return fmt.Errorf("所选出口节点不存在或正在清理")
	}
	if exit.TunnelPort == 0 || exit.Address == "" {
		return fmt.Errorf("出口节点 %s 还没设置入口地址和隧道端口", exit.Name)
	}
	keep := r.TunnelLocalPort
	for _, x := range s.st.Rules {
		if x.Tag == r.Tag {
			keep = 0
			if x.NodeID == r.NodeID {
				keep = x.TunnelLocalPort
			}
		}
	}
	if keep >= tunnelLocalPortMin && keep <= tunnelLocalPortMax && !s.tcpPortTakenLocked(r.NodeID, keep, r) {
		r.TunnelLocalPort = keep
		return nil
	}
	for p := tunnelLocalPortMax; p >= tunnelLocalPortMin; p-- {
		if !s.tcpPortTakenLocked(r.NodeID, p, r) {
			r.TunnelLocalPort = p
			return nil
		}
	}
	return fmt.Errorf("中转节点上没有空闲的隧道回环端口")
}

// tunnelPortClashLocked 检查规则的 TCP 监听端口是否撞上别的规则的隧道回环端口或节点的隧道出口端口。
func (s *Store) tunnelPortClashLocked(r *Rule) string {
	if !(r.EnableTCP || r.EnableUDP) || r.NodeID == 0 {
		return ""
	}
	for _, x := range s.st.Rules {
		if x.Tag != r.Tag && x.NodeID == r.NodeID && x.TunnelLocalPort == r.ListenPort {
			return fmt.Sprintf("端口 %d 已被规则 %s 的 TLS 隧道占用", r.ListenPort, x.Tag)
		}
	}
	if n := s.nodeLocked(r.NodeID); n != nil && n.TunnelPort == r.ListenPort && r.EnableTCP {
		return fmt.Sprintf("端口 %d 是该节点的 TLS 隧道出口端口", r.ListenPort)
	}
	return ""
}

func (s *Store) tunnelUsersOfExitLocked(id int64) int {
	n := 0
	for _, r := range s.st.Rules {
		if r.TunnelExitID == id {
			n++
		}
	}
	return n
}

// checkNodeTunnelLocked 校验节点的隧道出口设置（n 是准备写入的新值）。
func (s *Store) checkNodeTunnelLocked(n *Node) string {
	if n.TunnelPort != 0 {
		if !validPort(n.TunnelPort) {
			return "隧道端口需在 1-65535"
		}
		for _, x := range s.st.Rules {
			if x.NodeID != n.ID {
				continue
			}
			if (x.EnableTCP && x.ListenPort == n.TunnelPort) || x.TunnelLocalPort == n.TunnelPort {
				return fmt.Sprintf("端口 %d 已被该节点上的规则 %s 占用", n.TunnelPort, x.Tag)
			}
		}
	}
	if users := s.tunnelUsersOfExitLocked(n.ID); users > 0 && (n.TunnelPort == 0 || n.Address == "") {
		return fmt.Sprintf("还有 %d 条规则用它当 TLS 隧道出口，不能清空入口地址或隧道端口", users)
	}
	return ""
}

// TunnelPayloadForNode 生成下发给某节点的隧道配置：它作为中转要跑的客户端，以及它作为出口要跑的服务端。
// 出口还没上报证书指纹时先不下发对应客户端，避免客户端反复启动失败。
func (s *Store) TunnelPayloadForNode(nodeID int64) *nodeTunnelPayload {
	s.mu.Lock()
	defer s.mu.Unlock()
	self := s.nodeLocked(nodeID)
	if self == nil || self.Deleting {
		return nil
	}
	p := &nodeTunnelPayload{}
	if self.TunnelPort != 0 {
		p.Server = &tunnelServerPayload{Port: self.TunnelPort, Users: []tunnelUser{}}
	}
	for _, r := range s.st.Rules {
		if r.TunnelExitID == 0 {
			continue
		}
		exit := s.nodeLocked(r.TunnelExitID)
		if exit == nil {
			continue
		}
		pass := tunnelSecretFor(s.st.TunnelKey, r.Tag)
		if r.TunnelExitID == nodeID && p.Server != nil {
			// tunnelUser 的 Target/UDPTarget 为空表示该协议不放行
			p.Server.Users = append(p.Server.Users, tunnelUser{User: r.Tag, Pass: pass, Target: ruleTunnelTarget(r), UDPTarget: ruleTunnelUDPTarget(r)})
		}
		if r.NodeID == nodeID && r.TunnelLocalPort != 0 && exit.TunnelPort != 0 && exit.Address != "" {
			pin := ParseNodeReport(exit).TunnelFP
			if pin == "" {
				continue
			}
			p.Clients = append(p.Clients, tunnelClientPayload{
				Name:      tunnelClientName(r.Tag),
				Listen:    net.JoinHostPort("127.0.0.1", strconv.Itoa(r.TunnelLocalPort)),
				Server:    nodeTunnelAddr(exit),
				Pin:       pin,
				User:      r.Tag,
				Pass:      pass,
				Target:    ruleTunnelTarget(r),
				UDPTarget: ruleTunnelUDPTarget(r),
			})
		}
	}
	sort.Slice(p.Clients, func(i, j int) bool { return p.Clients[i].Name < p.Clients[j].Name })
	if p.Server != nil {
		sort.Slice(p.Server.Users, func(i, j int) bool { return p.Server.Users[i].User < p.Server.Users[j].User })
	}
	if p.Server == nil && len(p.Clients) == 0 {
		return nil
	}
	return p
}

// tunnelProbeAddr 中转节点测活时测到出口隧道端口这一跳（测回环端口只会得到 0ms）。
func (s *Store) tunnelProbeAddr(r *Rule) string {
	if r.TunnelExitID == 0 {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if exit := s.nodeLocked(r.TunnelExitID); exit != nil && exit.Address != "" && exit.TunnelPort != 0 {
		return nodeTunnelAddr(exit)
	}
	return ""
}
