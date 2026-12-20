package main

import (
	"bytes"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// SystemdManager 负责把规则落到 /etc/tcp_pool/<tag>.conf 并管理 tcp-pool@<tag> 实例。
// 面板同时维护 relays.conf 镜像，保持原版 relay CLI 工具可用。
type SystemdManager struct {
	prefix     string // 实例单元前缀，默认 tcp-pool@
	run        *Runner
	confDir    string
	relaysConf string
	bin        string
	parser     string
}

func NewSystemdManager(run *Runner, p Paths) *SystemdManager {
	return &SystemdManager{run: run, confDir: p.ConfDir, relaysConf: p.RelaysConf, bin: p.TCPPoolBin, parser: p.RelayParser}
}

// KernelSupportsProxyProtocol 检查本机 tcp_pool 能否发送 PROXY 头。主控在线升级不会更新本机内核，
// 旧内核会忽略 PROXY_PROTOCOL，所以只在 --version 明确列出特性且不含 proxy_protocol 时返回 false。
func (m *SystemdManager) KernelSupportsProxyProtocol() bool {
	if m.run == nil || m.run.DryRun || m.bin == "" {
		return true
	}
	out, _, err := m.run.Run(m.bin, "--version")
	if err != nil || !strings.Contains(out, "features:") {
		return true
	}
	return strings.Contains(out, kernelFeatureProxyProtocol)
}

const serviceTemplate = `[Unit]
Description=High Performance TCP Connection Pool (C Version)
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=/root/tcp_pool
EnvironmentFile=/etc/tcp_pool/%i.conf

Nice=-10
LimitNOFILE=1048576

Restart=always
RestartSec=3
User=root
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
`

func serviceTemplateFor(p Paths) string {
	bin := strings.NewReplacer("%", "%%", "$", "$$").Replace(p.TCPPoolBin)
	s := strings.Replace(serviceTemplate, "ExecStart=/root/tcp_pool", "ExecStart="+strconv.Quote(bin), 1)
	// EnvironmentFile= 不做引号解析：带引号的路径会被 systemd 当作非绝对路径整行忽略，
	// 实例拿不到任何配置（tcp_pool 报 LOCAL_IP not set）。路径按原样写，只转义 %。
	return strings.Replace(s, "EnvironmentFile=/etc/tcp_pool/%i.conf", "EnvironmentFile="+filepath.Join(strings.ReplaceAll(p.ConfDir, "%", "%%"), "%i.conf"), 1)
}

// EnvFileContent 生成 systemd EnvironmentFile 内容，键与底层 tcp_pool.c 一致。
func (m *SystemdManager) EnvFileContent(r *Rule) string {
	var b strings.Builder
	remoteHost, remoteTCP, remoteUDP := r.RemoteHost, r.RemoteTCPPort, r.RemoteUDPPort
	if r.TunnelExitID != 0 {
		//TLS 隧道：tcp_pool 转给本机隧道客户端，由它经出口节点连到落地
		remoteHost, remoteTCP, remoteUDP = "127.0.0.1", r.TunnelLocalPort, r.TunnelLocalPort
	}
	fmt.Fprintf(&b, "LOCAL_IP=%s\n", r.ListenIP)
	fmt.Fprintf(&b, "LOCAL_PORT=%d\n", r.ListenPort)
	fmt.Fprintf(&b, "REMOTE_IP=%s\n", remoteHost)
	fmt.Fprintf(&b, "REMOTE_TCP_PORT=%d\n", remoteTCP)
	fmt.Fprintf(&b, "REMOTE_UDP_PORT=%d\n", remoteUDP)
	fmt.Fprintf(&b, "ENABLE_TCP=%d\n", b2i(r.EnableTCP))
	fmt.Fprintf(&b, "ENABLE_UDP=%d\n", b2i(r.EnableUDP))
	//统计快照路径（新版内核支持；旧内核会忽略未知 env）
	fmt.Fprintf(&b, "STATS_FILE=%s\n", statsPath(r.Tag))
	if r.RateLimitKBps > 0 {
		fmt.Fprintf(&b, "RATE_LIMIT_KBPS=%d\n", r.RateLimitKBps)
	}
	//关闭时不写，老规则生成的配置与升级前逐字相同，实例无需因此重启
	if pp := ruleProxyProtocol(r); pp > 0 {
		fmt.Fprintf(&b, "PROXY_PROTOCOL=%d\n", pp)
	}
	for _, k := range advancedOrder {
		if v, ok := r.Advanced[k]; ok {
			fmt.Fprintf(&b, "%s=%d\n", k, v)
		}
	}
	return b.String()
}

// mirrorProxyProtocol 判断 relays.conf 镜像能否写入 PROXY_PROTOCOL。
// 旧版 tcp-pool-parse 先删除全部实例配置再解析，遇到未知键会中途退出，导致后续规则丢失配置；
// 因此本机装有不认识该键的旧解析器时不写入（重新执行 panel_install.sh 会刷新解析器）。
// 未安装解析器或无法读取时视为没有旧 CLI 风险。
func (m *SystemdManager) mirrorProxyProtocol() bool {
	if m.parser == "" {
		return true
	}
	data, err := os.ReadFile(m.parser)
	if err != nil {
		return true
	}
	return strings.Contains(string(data), "PROXY_PROTOCOL")
}

func (m *SystemdManager) mirror(rules []*Rule) []byte {
	return []byte(relaysMirror(rules, m.mirrorProxyProtocol()))
}

// relaysMirror 生成与原版 tcp-pool-parse 兼容的 relays.conf 内容。
// withProxy 为 false 时省略 PROXY_PROTOCOL，兼容不认识该键的旧解析器。
func relaysMirror(rules []*Rule, withProxy bool) string {
	var b strings.Builder
	b.WriteString("# 由 relay-panel 自动维护；手动修改会被面板覆盖。请使用面板或 relay 命令管理。\n")
	for _, r := range rules {
		fmt.Fprintf(&b, "\n[%s]\n", r.Tag)
		fmt.Fprintf(&b, "LOCAL_IP=%s\n", r.ListenIP)
		fmt.Fprintf(&b, "LOCAL_PORT=%d\n", r.ListenPort)
		fmt.Fprintf(&b, "REMOTE_IP=%s\n", r.RemoteHost)
		fmt.Fprintf(&b, "REMOTE_TCP_PORT=%d\n", r.RemoteTCPPort)
		fmt.Fprintf(&b, "REMOTE_UDP_PORT=%d\n", r.RemoteUDPPort)
		fmt.Fprintf(&b, "ENABLE_TCP=%d\n", b2i(r.EnableTCP))
		fmt.Fprintf(&b, "ENABLE_UDP=%d\n", b2i(r.EnableUDP))
		fmt.Fprintf(&b, "RATE_LIMIT_KBPS=%d\n", r.RateLimitKBps)
		if pp := ruleProxyProtocol(r); pp > 0 && withProxy {
			fmt.Fprintf(&b, "PROXY_PROTOCOL=%d\n", pp)
		}
		for _, k := range advancedOrder {
			if v, ok := r.Advanced[k]; ok {
				fmt.Fprintf(&b, "%s=%d\n", k, v)
			}
		}
	}
	return b.String()
}

// ruleProxyProtocol 返回实际生效的 PROXY protocol 版本：仅 TCP 转发发送，UDP 不发头。
func ruleProxyProtocol(r *Rule) int {
	if !r.EnableTCP || r.ProxyProtocol < 1 || r.ProxyProtocol > 2 {
		return 0
	}
	return r.ProxyProtocol
}

func b2i(b bool) int {
	if b {
		return 1
	}
	return 0
}

// localRules 过滤出跑在本机的规则（relays.conf 镜像与本机 env 只反映本机规则）。
func localRules(rules []*Rule) []*Rule {
	out := make([]*Rule, 0, len(rules))
	for _, r := range rules {
		if r.NodeID == 0 {
			out = append(out, r)
		}
	}
	return out
}

// WriteRuleFiles 写入本机 <tag>.conf 并同步 relays.conf 镜像。
// 远端规则的 env 由被控机通过 pull 接口获取，不落在本机。
func (m *SystemdManager) WriteRuleFiles(rules []*Rule, changed *Rule) error {
	if changed.NodeID != 0 || m.run.DryRun {
		return nil
	}
	if err := writeFileAtomic(m.confDir+"/"+changed.Tag+".conf", []byte(m.EnvFileContent(changed)), 0o600); err != nil {
		return err
	}
	return writeFileAtomic(m.relaysConf, m.mirror(localRules(rules)), 0o644)
}

// LocalApplied 判断本机规则的 env 文件是否已是当前配置、实例状态是否符合期望，
// 用于规则组编辑时跳过真正已生效的成员（之前保存后应用失败的仍会重试）。
func (m *SystemdManager) LocalApplied(r *Rule) bool {
	if r.NodeID != 0 || m.run.DryRun {
		return true
	}
	b, err := os.ReadFile(m.confDir + "/" + r.Tag + ".conf")
	if err != nil || string(b) != m.EnvFileContent(r) {
		return false
	}
	if r.DesiredState == "stopped" || r.OverQuota {
		return true
	}
	return m.Status(r.Tag).Active == "active"
}

// SyncAll 全量重写所有本机 env 文件与镜像（面板启动/规则删除后调用）。
func (m *SystemdManager) SyncAll(rules []*Rule) error {
	if m.run.DryRun {
		return nil
	}
	rules = localRules(rules)
	sort.Slice(rules, func(i, j int) bool { return rules[i].Tag < rules[j].Tag })
	for _, r := range rules {
		if err := writeFileAtomic(m.confDir+"/"+r.Tag+".conf", []byte(m.EnvFileContent(r)), 0o600); err != nil {
			return err
		}
	}
	return writeFileAtomic(m.relaysConf, m.mirror(rules), 0o644)
}

// RemoveRuleFiles 删除规则后清理本机 env 文件并刷新镜像。
func (m *SystemdManager) RemoveRuleFiles(rules []*Rule, tag string) error {
	if m.run.DryRun {
		return nil
	}
	_ = rmFile(m.confDir + "/" + tag + ".conf")
	return writeFileAtomic(m.relaysConf, m.mirror(localRules(rules)), 0o644)
}

func (m *SystemdManager) unit(tag string) string {
	prefix := m.prefix
	if prefix == "" {
		prefix = "tcp-pool@"
	}
	return prefix + tag + ".service"
}

func (m *SystemdManager) RestartRule(tag string) error {
	_, _, err := m.run.Run("systemctl", "enable", m.unit(tag))
	if err != nil {
		return err
	}
	_, _, err = m.run.Run("systemctl", "restart", m.unit(tag))
	return err
}

// Explicit starts begin a fresh quota counter; remove the old snapshot while stopped.
func (m *SystemdManager) RestartRuleFresh(tag string) error {
	if err := m.StopRule(tag); err != nil {
		return err
	}
	if !m.run.DryRun {
		if err := rmFile(statsPath(tag)); err != nil {
			return err
		}
	}
	return m.RestartRule(tag)
}

func (m *SystemdManager) StopRule(tag string) error {
	_, _, err := m.run.Run("systemctl", "disable", "--now", m.unit(tag))
	return err
}

func (m *SystemdManager) DeleteUnit(tag string) error {
	if err := m.StopRule(tag); err != nil {
		return err
	}
	_, _, _ = m.run.Run("systemctl", "reset-failed", m.unit(tag))
	return nil
}

type UnitStatus struct {
	Active    string `json:"active"`  // active / inactive / failed ...
	Enabled   string `json:"enabled"` // enabled / disabled ...
	StartedAt string `json:"started_at"`
	Restarts  string `json:"restarts"`
	MainPID   string `json:"main_pid"`
}

func (m *SystemdManager) Status(tag string) UnitStatus {
	st := UnitStatus{Active: "unknown", Enabled: "unknown"}
	out, _, _ := m.run.Run("systemctl", "is-active", m.unit(tag))
	st.Active = strings.TrimSpace(out)
	out, _, _ = m.run.Run("systemctl", "is-enabled", m.unit(tag))
	st.Enabled = strings.TrimSpace(out)
	out, _, _ = m.run.Run("systemctl", "show", m.unit(tag),
		"--property=ActiveEnterTimestamp,NRestarts,MainPID", "--no-pager")
	for _, line := range strings.Split(out, "\n") {
		kv := strings.SplitN(strings.TrimSpace(line), "=", 2)
		if len(kv) != 2 {
			continue
		}
		switch kv[0] {
		case "ActiveEnterTimestamp":
			st.StartedAt = kv[1]
		case "NRestarts":
			st.Restarts = kv[1]
		case "MainPID":
			st.MainPID = kv[1]
		}
	}
	return st
}

func (m *SystemdManager) Logs(tag string, lines int) (string, error) {
	n := fmt.Sprintf("%d", lines)
	out, _, err := m.run.Run("journalctl", "-u", m.unit(tag), "-n", n, "--no-pager", "-o", "short-iso")
	if m.run.DryRun {
		return "[dry-run] journalctl -u " + m.unit(tag) + "\n", nil
	}
	return out, err
}

func (m *SystemdManager) DaemonReload() {
	_, _, _ = m.run.Run("systemctl", "daemon-reload")
}

// ensureServiceTemplate 写入 tcp-pool@ 模板；内容有变化时执行 daemon-reload，
// 否则 systemd 仍按内存里的旧定义启动实例（例如 v1.3.0 带引号的 EnvironmentFile
// 导致实例读不到配置），正在自动重启的实例在下一次重启时用上新定义。
func ensureServiceTemplate(run *Runner, path string, p Paths) bool {
	want := []byte(serviceTemplateFor(p))
	if old, err := os.ReadFile(path); err == nil && bytes.Equal(old, want) {
		return false
	}
	if err := writeFileAtomic(path, want, 0o644); err != nil {
		log.Printf("写入 %s 失败: %v", path, err)
		return false
	}
	if _, _, err := run.Run("systemctl", "daemon-reload"); err != nil {
		log.Printf("systemctl daemon-reload 失败: %v", err)
	}
	return true
}
