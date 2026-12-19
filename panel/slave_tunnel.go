package main

import (
	"bytes"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
)

// 被控端的 TLS 隧道实例管理：中转规则的 relay-tunnel@<tag>，以及出口节点的 relay-tunnel@tunnel.exit。

func (s *Slave) initTunnel(p Paths) {
	self, err := os.Executable()
	if err != nil || self == "" {
		self = "/usr/local/bin/relay-panel-client"
	}
	s.selfBin = self
	if s.systemdDir == "" {
		s.systemdDir = "/etc/systemd/system"
	}
	if s.direct {
		pm := NewProcessManager(s.run, p)
		pm.binPath = self
		pm.logSuffix = ".tunnel"
		confDir := s.confDir
		pm.argsFn = func(tag string) []string { return []string{"-tunnel-config", tunnelConfigPath(confDir, tag)} }
		s.tunnelProc = pm
		s.tunnelMgr = pm
	} else {
		sd := NewSystemdManager(s.run, p)
		sd.unitPrefix = tunnelUnitPrefix
		s.tunnelMgr = sd
	}
}

// ensureTunnelUnit 按需写入 systemd 模板；内容不变时不触发 daemon-reload。
func (s *Slave) ensureTunnelUnit() error {
	if s.direct || s.run.DryRun {
		return nil
	}
	path := filepath.Join(s.systemdDir, "relay-tunnel@.service")
	want := []byte(tunnelServiceTemplate(s.selfBin, s.confDir))
	if cur, err := os.ReadFile(path); err == nil && bytes.Equal(cur, want) {
		return nil
	}
	if err := writeFileAtomic(path, want, 0o644); err != nil {
		return fmt.Errorf("写入隧道 systemd 模板失败: %w", err)
	}
	_, _, err := s.run.Run("systemctl", "daemon-reload")
	return err
}

func (s *Slave) tunnelConfExists(instance string) bool {
	_, err := os.Stat(tunnelConfigPath(s.confDir, instance))
	return err == nil
}

// applyTunnelInstance 写入实例配置；run 为 true 时（重新）启动，否则停止。
// 配置未变且实例在运行时不重启，避免打断已有连接。
func (s *Slave) applyTunnelInstance(instance string, cfg *tunnelInstanceConfig, run bool, force bool) error {
	if err := s.ensureTunnelUnit(); err != nil {
		return err
	}
	data := marshalTunnelConfig(cfg)
	path := tunnelConfigPath(s.confDir, instance)
	changed := true
	if cur, err := os.ReadFile(path); err == nil && bytes.Equal(cur, data) {
		changed = false
	}
	if changed && !s.run.DryRun {
		if err := writeFileAtomic(path, data, 0o600); err != nil {
			return err
		}
	}
	if !run {
		return s.tunnelMgr.StopRule(instance)
	}
	if changed || force || s.tunnelMgr.Status(instance).Active != "active" {
		return s.tunnelMgr.RestartRule(instance)
	}
	return nil
}

// dropTunnelInstance 停止并清理实例；没有配置文件说明从未创建过，直接返回。
func (s *Slave) dropTunnelInstance(instance string) error {
	if s.tunnelMgr == nil || !s.tunnelConfExists(instance) {
		return nil
	}
	if err := s.tunnelMgr.DeleteUnit(instance); err != nil {
		return err
	}
	if s.run.DryRun {
		return nil
	}
	return rmFile(tunnelConfigPath(s.confDir, instance))
}

// applyRuleTunnel 在启动 tcp_pool 之前处理规则的隧道部分。
func (s *Slave) applyRuleTunnel(r nodeRulePayload, run bool) error {
	if r.Tunnel == nil {
		return s.dropTunnelInstance(r.Tag)
	}
	if !validPort(r.Tunnel.LocalPort) {
		return fmt.Errorf("隧道本地端口不合法: %d", r.Tunnel.LocalPort)
	}
	return s.applyTunnelInstance(r.Tag, entryInstanceConfig(r.Tunnel), run, false)
}

// syncTunnelServer 按主控下发维护出口服务端，返回要上报的证书与错误。
func (s *Slave) syncTunnelServer(ts *tunnelServerPayload) (cert string, errMsg string) {
	if ts == nil || !validPort(ts.Port) || ts.Password == "" {
		if err := s.dropTunnelInstance(tunnelExitInstance); err != nil {
			return "", "停止隧道出口失败: " + err.Error()
		}
		return "", ""
	}
	dir := filepath.Dir(s.statePath)
	certFile, keyFile := filepath.Join(dir, "tunnel-exit.crt"), filepath.Join(dir, "tunnel-exit.key")
	if s.run.DryRun {
		return "", ""
	}
	cert, err := ensureTunnelCert(certFile, keyFile)
	if err != nil {
		return "", "生成隧道证书失败: " + err.Error()
	}
	cfg := &tunnelInstanceConfig{
		Mode:     tunnelModeExit,
		Listen:   ":" + strconv.Itoa(ts.Port),
		Password: ts.Password,
		CertFile: certFile,
		KeyFile:  keyFile,
	}
	if err := s.applyTunnelInstance(tunnelExitInstance, cfg, true, false); err != nil {
		log.Printf("[slave] 启动隧道出口失败: %v", err)
		return cert, "启动隧道出口失败: " + err.Error()
	}
	if s.tunnelProc != nil {
		s.tunnelProc.EnsureAlive(tunnelExitInstance)
	}
	return cert, ""
}

// mergeTunnelStatus 把隧道实例状态并入规则状态：tcp_pool 在跑但隧道没起来时规则不算正常。
func (s *Slave) mergeTunnelStatus(r nodeRulePayload, st UnitStatus) UnitStatus {
	if r.TunnelPending != "" {
		st.Active = "tunnel-pending"
		return st
	}
	if r.Tunnel == nil || s.tunnelMgr == nil || st.Active != "active" {
		return st
	}
	if ts := s.tunnelMgr.Status(r.Tag); ts.Active != "active" {
		st.Active = "tunnel-" + ts.Active
	}
	return st
}
