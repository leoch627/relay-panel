package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net"
	"os"
	"strconv"
	"time"
)

// 首次启动从原版 relays.conf 迁移规则。
//
// 面板启动后会用自己的规则重写 relays.conf 镜像，所以迁移必须保证原文件里的每条规则都有去处：
//   - 导入前先把原文件原样备份（relays.conf.pre-panel.bak），备份失败则整个迁移中止；
//   - 因冲突或其他原因没导进去的规则写进 relays.conf.unimported.json，
//     格式与面板“导入 JSON”一致，按原因改好后可直接粘贴导入；
//     监听地址是主机名等面板导入不接受的写法，会在原因里写明要改什么；
//   - 缺关键字段、无法解析成规则的分节在日志与清单里列出名字，内容在备份里；
//   - 演练模式同样写备份和清单（导入结果会进状态文件，下次正式启动不会再迁移）。

const (
	relaysBackupSuffix     = ".pre-panel.bak"
	relaysUnimportedSuffix = ".unimported.json"
)

// unimportedRule 是一条没导入的旧规则及原因。
type unimportedRule struct {
	Rule   ruleDTO `json:"rule"`
	Reason string  `json:"reason"`
}

// relaysMigration 记录一次迁移的结果，供启动日志与测试使用。
type relaysMigration struct {
	Ran            bool             // 本次启动是否执行了迁移
	Imported       []string         // 已导入的规则标签
	Unimported     []unimportedRule // 冲突等原因没导入的规则
	Incomplete     []string         // 缺关键字段、无法导入的分节名
	BackupPath     string           // 原文件备份路径（未写文件时为空）
	UnimportedPath string           // 未导入清单路径（全部导入成功或未写文件时为空）
	UnimportedErr  error            // 写清单失败（原文件仍在备份里）
}

// migrateRelays 在面板还没有任何规则时导入 path 指向的 relays.conf。
// 演练模式也照常写备份和清单：导入的规则会存进状态文件，之后正式启动不会再迁移，
// 那时再重写 relays.conf 就必须已有备份。
// 返回错误表示原文件没能备份，此时不导入任何规则，调用方不应再改写 relays.conf。
func migrateRelays(store *Store, path string, now time.Time) (*relaysMigration, error) {
	m := &relaysMigration{}
	if len(store.ListRules(0, true)) > 0 {
		return m, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return m, nil
	}
	rules, incomplete := parseRelays(data)
	if len(rules) == 0 && len(incomplete) == 0 {
		return m, nil
	}
	m.Ran = true
	m.Incomplete = incomplete

	bak, err := backupRelays(path, data, now)
	if err != nil {
		return m, fmt.Errorf("备份 %s 失败: %v", path, err)
	}
	m.BackupPath = bak

	var owner int64
	if users := store.ListUsers(); len(users) > 0 {
		for _, u := range users {
			if u.IsAdmin {
				owner = u.ID
				break
			}
		}
		if owner == 0 {
			owner = users[0].ID
		}
	}
	for _, r := range rules {
		r.OwnerID = owner
		err := store.CreateRule(r)
		if err == nil {
			m.Imported = append(m.Imported, r.Tag)
			continue
		}
		reason := err.Error()
		if err == ErrDuplicate {
			reason = "relays.conf 里有同名分节，已导入前一个"
		}
		for _, h := range importHints(r) {
			reason += "；" + h
		}
		m.Unimported = append(m.Unimported, unimportedRule{Rule: legacyRuleDTO(r), Reason: reason})
	}

	if len(m.Unimported) > 0 || len(m.Incomplete) > 0 {
		up := path + relaysUnimportedSuffix
		if err := writeUnimported(up, m, now); err != nil {
			m.UnimportedErr = err
		} else {
			m.UnimportedPath = up
		}
	}
	return m, nil
}

// backupRelays 原样备份 relays.conf；已有同名备份时追加时间戳，不覆盖更早的备份。
func backupRelays(path string, data []byte, now time.Time) (string, error) {
	bak := path + relaysBackupSuffix
	if _, err := os.Lstat(bak); err == nil {
		bak = path + relaysBackupSuffix + "." + now.Format("20060102-150405")
	} else if !os.IsNotExist(err) {
		return "", err
	}
	if err := writeFileAtomic(bak, data, 0o600); err != nil {
		return "", err
	}
	return bak, nil
}

// importHints 列出这条旧规则还过不了面板“导入 JSON”校验的地方。
// 原版 relay CLI 允许监听地址写主机名，面板只接受 IP，不替用户选解析结果。
func importHints(r *Rule) []string {
	var hints []string
	if !validLocalIP(r.ListenIP) {
		hints = append(hints, fmt.Sprintf("监听地址 %s 不是 IP，导入前还要把 listen_ip 改成 IP 地址", r.ListenIP))
	}
	if net.ParseIP(r.RemoteHost) == nil && !remoteHostRe.MatchString(r.RemoteHost) {
		hints = append(hints, fmt.Sprintf("远端地址 %s 不合法，导入前还要改 remote_host", r.RemoteHost))
	}
	return hints
}

func legacyRuleDTO(r *Rule) ruleDTO {
	return ruleDTO{
		Tag: r.Tag, ListenIP: r.ListenIP, ListenPort: r.ListenPort, RemoteHost: r.RemoteHost,
		RemoteTCPPort: r.RemoteTCPPort, RemoteUDPPort: r.RemoteUDPPort,
		EnableTCP: r.EnableTCP, EnableUDP: r.EnableUDP, Advanced: r.Advanced,
		RateLimitKBps: r.RateLimitKBps, ProxyProtocol: r.ProxyProtocol,
	}
}

// writeUnimported 写出未导入清单。rules 字段可直接用于面板的“导入 JSON”。
func writeUnimported(path string, m *relaysMigration, now time.Time) error {
	doc := struct {
		Note       string              `json:"note"`
		CreatedAt  string              `json:"created_at"`
		Backup     string              `json:"backup,omitempty"`
		Rules      []ruleDTO           `json:"rules"`
		Reasons    []map[string]string `json:"reasons"`
		Incomplete []string            `json:"incomplete_sections,omitempty"`
	}{
		Note:       "首次启动从 relays.conf 迁移时这些规则没有导入，面板不管理它们（迁移前已在运行的实例不会被面板停掉）。按 reasons 改好监听端口、标签或地址后，可把整个文件粘贴到规则页的“导入 JSON”。incomplete_sections 是缺字段的分节，原文在备份文件里。",
		CreatedAt:  now.Format(time.RFC3339),
		Backup:     m.BackupPath,
		Rules:      []ruleDTO{},
		Reasons:    []map[string]string{},
		Incomplete: m.Incomplete,
	}
	for _, u := range m.Unimported {
		doc.Rules = append(doc.Rules, u.Rule)
		doc.Reasons = append(doc.Reasons, map[string]string{"tag": u.Rule.Tag, "reason": u.Reason})
	}
	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(path, append(data, '\n'), 0o600)
}

// Log 把迁移结果写进启动日志，没导入的规则逐条列出。
func (m *relaysMigration) Log(path string) {
	if !m.Ran {
		return
	}
	if m.BackupPath != "" {
		log.Printf("迁移前已备份 %s → %s", path, m.BackupPath)
	}
	log.Printf("已从 %s 导入 %d 条既有转发", path, len(m.Imported))
	if len(m.Unimported) == 0 && len(m.Incomplete) == 0 {
		return
	}
	log.Printf("警告：%d 条旧规则没有导入，面板不管理它们，请决定如何处理：", len(m.Unimported)+len(m.Incomplete))
	for _, u := range m.Unimported {
		log.Printf("  - %s（%s）：%s", u.Rule.Tag, net.JoinHostPort(u.Rule.ListenIP, strconv.Itoa(u.Rule.ListenPort)), u.Reason)
	}
	for _, tag := range m.Incomplete {
		log.Printf("  - %s：标签不合法或缺少监听地址、端口、远端，无法导入", tag)
	}
	switch {
	case m.UnimportedPath != "":
		log.Printf("清单已写入 %s，可改好后在规则页“导入 JSON”", m.UnimportedPath)
	case m.UnimportedErr != nil:
		log.Printf("写未导入清单失败: %v（原文件仍在备份 %s 里）", m.UnimportedErr, m.BackupPath)
	}
}
