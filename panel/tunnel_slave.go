package main

import (
	"bytes"
	"crypto/sha256"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// 被控端的 TLS 隧道管理：出口证书、隧道进程配置与生命周期。
//
// 每条隧道规则在中转节点上有一个客户端进程 c-<标签>，出口节点上有一个服务端进程 server。
// 有 systemd 时是 relay-tunnel@<名称> 单元，否则是代理的子进程；配置写在
// <状态目录>/tunnel/<名称>.json。服务端自己热加载配置，用户增减不会断开已有连接。

const tunnelServerName = "server"

var tunnelNameRe = regexp.MustCompile(`^(server|c-[A-Za-z0-9_-]{1,32})$`)

func (s *Slave) tunnelDir() string {
	return filepath.Join(filepath.Dir(s.statePath), "tunnel")
}

func (s *Slave) tunnelCertPaths() (string, string) {
	d := s.tunnelDir()
	return filepath.Join(d, "server.crt"), filepath.Join(d, "server.key")
}

// ensureTunnelCert 准备出口证书（首次运行时生成），返回叶子证书 SHA256。
// 证书只在本机生成和保存，私钥不经过主控；主控只收到指纹并转给中转节点固定。
func (s *Slave) ensureTunnelCert() (string, error) {
	if s.run.DryRun {
		return "", nil
	}
	certFile, keyFile := s.tunnelCertPaths()
	if fp, err := certFingerprint(certFile); err == nil {
		if _, kerr := os.Stat(keyFile); kerr == nil {
			return fp, nil
		}
	}
	cfg, err := GenerateSelfSigned(certFile, keyFile)
	if err != nil {
		return "", fmt.Errorf("生成隧道证书失败: %w", err)
	}
	return cfg.Fingerprint, nil
}

func certFingerprint(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "CERTIFICATE" {
		return "", fmt.Errorf("%s 不是 PEM 证书", path)
	}
	if _, err := x509.ParseCertificate(block.Bytes); err != nil {
		return "", err
	}
	return sha256Fingerprint(block.Bytes), nil
}

const tunnelUnitTemplate = `[Unit]
Description=Relay Panel TLS tunnel %i
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=EXEC -tunnel CONF
LimitNOFILE=1048576
Restart=always
RestartSec=3
User=root
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
`

func tunnelUnitFor(self, dir string) string {
	esc := strings.NewReplacer("%", "%%", "$", "$$")
	conf := strconv.Quote(esc.Replace(dir) + "/%i.json")
	s := strings.Replace(tunnelUnitTemplate, "EXEC", strconv.Quote(esc.Replace(self)), 1)
	return strings.Replace(s, "CONF", conf, 1)
}

// setupTunnels 准备隧道进程管理器；systemd 模式下写入（必要时更新）单元模板。
func (s *Slave) setupTunnels(self string) {
	if s.tunnelMgr != nil {
		return
	}
	if s.direct {
		pm := NewProcessManager(s.run, Paths{})
		pm.logPrefix = "tunnel-"
		dir := s.tunnelDir()
		pm.command = func(name string) *exec.Cmd {
			return exec.Command(self, "-tunnel", filepath.Join(dir, name+".json"))
		}
		s.tunnelProc = pm
		s.tunnelMgr = pm
		return
	}
	s.tunnelMgr = &SystemdManager{run: s.run, prefix: "relay-tunnel@"}
	if s.run.DryRun {
		return
	}
	unitPath := filepath.Join(s.unitDir, "relay-tunnel@.service")
	want := []byte(tunnelUnitFor(self, s.tunnelDir()))
	if cur, err := os.ReadFile(unitPath); err == nil && bytes.Equal(cur, want) {
		return
	}
	if err := writeFileAtomic(unitPath, want, 0o644); err != nil {
		log.Printf("[slave] 写入隧道单元模板失败: %v", err)
		return
	}
	_, _, _ = s.run.Run("systemctl", "daemon-reload")
}

// desiredTunnels 把主控下发的隧道配置转成 名称 → 配置文件内容。
func (s *Slave) desiredTunnels(t *nodeTunnelPayload) map[string][]byte {
	out := map[string][]byte{}
	if t == nil {
		return out
	}
	for _, c := range t.Clients {
		if !tunnelNameRe.MatchString(c.Name) || c.Name == tunnelServerName {
			log.Printf("[slave] 忽略名称不合法的隧道 %q", c.Name)
			continue
		}
		cfg := tunnelConfig{Role: "client", Listen: c.Listen, Server: c.Server, Pin: c.Pin, User: c.User, Pass: c.Pass, Target: c.Target, UDPTarget: c.UDPTarget}
		data, _ := json.MarshalIndent(&cfg, "", "  ")
		out[c.Name] = data
	}
	if t.Server != nil && validPort(t.Server.Port) {
		certFile, keyFile := s.tunnelCertPaths()
		users := t.Server.Users
		if users == nil {
			users = []tunnelUser{}
		}
		cfg := tunnelConfig{Role: "server", Port: t.Server.Port, Cert: certFile, Key: keyFile, CertFP: s.tunnelFP, Users: users}
		data, _ := json.MarshalIndent(&cfg, "", "  ")
		out[tunnelServerName] = data
	}
	return out
}

func tunnelHash(data []byte) string {
	sum := sha256.Sum256(data)
	return fmt.Sprintf("%x", sum[:8])
}

// reconcileTunnels 让本机隧道进程与下发一致。客户端配置变化就重启；服务端只在首次启动或端口
// 变化时重启，用户增减靠它自己热加载。失败的改动留到下一轮重试。
func (s *Slave) reconcileTunnels(t *nodeTunnelPayload, st *slaveState) bool {
	if s.tunnelMgr == nil {
		return false
	}
	if st.Tunnels == nil {
		st.Tunnels = map[string]string{}
	}
	changed := false
	desired := s.desiredTunnels(t)
	dir := s.tunnelDir()
	for name := range st.Tunnels {
		if _, ok := desired[name]; ok {
			continue
		}
		log.Printf("[slave] 移除隧道 %s", name)
		if err := s.tunnelMgr.DeleteUnit(name); err != nil {
			log.Printf("[slave] 移除隧道 %s 失败: %v", name, err)
			continue
		}
		if !s.run.DryRun {
			if err := rmFile(filepath.Join(dir, name+".json")); err != nil {
				log.Printf("[slave] 清理隧道 %s 配置失败: %v", name, err)
				continue
			}
		}
		delete(st.Tunnels, name)
		changed = true
	}
	for name, data := range desired {
		h := tunnelHash(data)
		path := filepath.Join(dir, name+".json")
		applied, known := st.Tunnels[name]
		staleServer := name == tunnelServerName && known && applied != "" && st.TunnelServerVersion != panelVersion
		if known && applied == h && !staleServer {
			if _, err := os.Stat(path); err == nil || s.run.DryRun {
				continue
			}
		}
		restart := true
		if name == tunnelServerName && known && applied != "" {
			if old, err := loadTunnelConfig(path); err == nil {
				var next tunnelConfig
				_ = json.Unmarshal(data, &next)
				restart = staleServer || old.Port != next.Port || old.CertFP != next.CertFP || s.tunnelMgr.Status(name).Active != "active"
			}
		}
		if !s.run.DryRun {
			if err := writeFileAtomic(path, data, 0o600); err != nil {
				log.Printf("[slave] 写入隧道 %s 配置失败: %v", name, err)
				continue
			}
		}
		if !known {
			st.Tunnels[name] = ""
			changed = true
		}
		if restart {
			log.Printf("[slave] 启动隧道 %s", name)
			if err := s.tunnelMgr.RestartRule(name); err != nil {
				log.Printf("[slave] 启动隧道 %s 失败: %v", name, err)
				continue
			}
		}
		if name == tunnelServerName && restart {
			st.TunnelServerVersion = panelVersion
		}
		st.Tunnels[name] = h
		changed = true
	}
	return changed
}

func (s *Slave) tunnelStatuses(st *slaveState) map[string]UnitStatus {
	out := map[string]UnitStatus{}
	if s.tunnelMgr == nil {
		return out
	}
	for name := range st.Tunnels {
		out[name] = s.tunnelMgr.Status(name)
	}
	return out
}

// ensureTunnelsAlive 直跑模式下拉起意外退出的隧道进程（systemd 模式由 Restart=always 负责）。
func (s *Slave) ensureTunnelsAlive(st *slaveState) {
	if s.tunnelProc == nil {
		return
	}
	for name, h := range st.Tunnels {
		if h != "" {
			s.tunnelProc.EnsureAlive(name)
		}
	}
}
