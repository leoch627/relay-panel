package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 首次启动迁移 relays.conf：冲突或残缺的规则不能随镜像重写消失。

const migrateConf = `# 手写的注释
[web]
LOCAL_IP=0.0.0.0
LOCAL_PORT=20000
REMOTE_IP=1.2.3.4
REMOTE_TCP_PORT=443

[web_v6]
LOCAL_IP=::
LOCAL_PORT=20000
REMOTE_IP=5.6.7.8
REMOTE_TCP_PORT=443
RATE_LIMIT_KBPS=512

[game]
LOCAL_IP=0.0.0.0
LOCAL_PORT=20001
REMOTE_IP=1.2.3.4
REMOTE_TCP_PORT=27015

[broken]
LOCAL_IP=0.0.0.0
REMOTE_IP=1.2.3.4

[bad tag!]
LOCAL_IP=0.0.0.0
LOCAL_PORT=20003
REMOTE_IP=1.2.3.4
REMOTE_TCP_PORT=80
`

func migrateFixture(t *testing.T, conf string) (*Store, Paths) {
	t.Helper()
	d := t.TempDir()
	s, err := LoadStore(filepath.Join(d, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	s.st.Users = []*User{{ID: 1, Username: "admin", IsAdmin: true}}
	paths := DefaultPaths()
	paths.ConfDir = filepath.Join(d, "conf")
	paths.RelaysConf = filepath.Join(d, "conf", "relays.conf")
	paths.RelayParser = filepath.Join(d, "tcp-pool-parse")
	if err := os.MkdirAll(paths.ConfDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(paths.RelaysConf, []byte(conf), 0o644); err != nil {
		t.Fatal(err)
	}
	return s, paths
}

func TestMigrationKeepsConflictingRules(t *testing.T) {
	s, paths := migrateFixture(t, migrateConf)
	now := time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC)
	m, err := migrateRelays(s, paths.RelaysConf, now)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(m.Imported, ",") != "web,game" {
		t.Fatalf("imported: %v", m.Imported)
	}
	if len(m.Unimported) != 1 || m.Unimported[0].Rule.Tag != "web_v6" || !strings.Contains(m.Unimported[0].Reason, "web") {
		t.Fatalf("unimported: %+v", m.Unimported)
	}
	if strings.Join(m.Incomplete, ",") != "bad tag!,broken" {
		t.Fatalf("incomplete: %v", m.Incomplete)
	}

	// 启动同步照常重写 relays.conf 镜像，但原文件已原样备份。
	if err := NewSystemdManager(&Runner{}, paths).SyncAll(s.ListRules(0, true)); err != nil {
		t.Fatal(err)
	}
	mirror, _ := os.ReadFile(paths.RelaysConf)
	if strings.Contains(string(mirror), "[web_v6]") {
		t.Fatal("conflicting rule should not be in the panel mirror")
	}
	if m.BackupPath != paths.RelaysConf+relaysBackupSuffix {
		t.Fatalf("backup path: %q", m.BackupPath)
	}
	bak, err := os.ReadFile(m.BackupPath)
	if err != nil || string(bak) != migrateConf {
		t.Fatalf("backup must be the untouched original: %q %v", bak, err)
	}

	// 未导入清单列出冲突规则的全部字段，且能直接喂给面板的导入接口。
	if m.UnimportedPath != paths.RelaysConf+relaysUnimportedSuffix {
		t.Fatalf("unimported path: %q", m.UnimportedPath)
	}
	data, err := os.ReadFile(m.UnimportedPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Rules      []ruleDTO           `json:"rules"`
		Reasons    []map[string]string `json:"reasons"`
		Incomplete []string            `json:"incomplete_sections"`
		Backup     string              `json:"backup"`
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Rules) != 1 {
		t.Fatalf("rules: %+v", doc.Rules)
	}
	r := doc.Rules[0]
	if r.Tag != "web_v6" || r.ListenIP != "::" || r.ListenPort != 20000 || r.RemoteHost != "5.6.7.8" ||
		r.RemoteTCPPort != 443 || r.RemoteUDPPort != 443 || !r.EnableTCP || !r.EnableUDP || r.RateLimitKBps != 512 {
		t.Fatalf("unimported rule lost fields: %+v", r)
	}
	if len(doc.Reasons) != 1 || doc.Reasons[0]["tag"] != "web_v6" || doc.Reasons[0]["reason"] == "" {
		t.Fatalf("reasons: %+v", doc.Reasons)
	}
	if strings.Join(doc.Incomplete, ",") != "bad tag!,broken" || doc.Backup != m.BackupPath {
		t.Fatalf("doc: %+v", doc)
	}

	// 改掉端口后，清单可以原样粘贴到“导入 JSON”。
	a, mux, _ := testAPI(t)
	doc.Rules[0].ListenPort = 20002
	w := testCall(t, mux, "POST", "/api/rules/import", map[string]any{"rules": doc.Rules})
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"imported":1`) {
		t.Fatalf("import unimported list: %d %s", w.Code, w.Body.String())
	}
	if got := a.store.GetRule("web_v6"); got == nil || got.ListenPort != 20002 || got.RateLimitKBps != 512 {
		t.Fatalf("re-imported rule: %+v", got)
	}
}

func TestMigrationAllImportedLeavesNoUnimportedList(t *testing.T) {
	conf := "[a]\nLOCAL_IP=0.0.0.0\nLOCAL_PORT=1000\nREMOTE_IP=1.2.3.4\nREMOTE_TCP_PORT=443\n"
	s, paths := migrateFixture(t, conf)
	m, err := migrateRelays(s, paths.RelaysConf, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if len(m.Imported) != 1 || len(m.Unimported) != 0 || m.UnimportedPath != "" {
		t.Fatalf("migration: %+v", m)
	}
	if _, err := os.Stat(paths.RelaysConf + relaysUnimportedSuffix); !os.IsNotExist(err) {
		t.Fatalf("no unimported list expected: %v", err)
	}
	// 全部成功也保留一份原样备份（镜像重写会丢掉注释和格式）。
	if bak, err := os.ReadFile(m.BackupPath); err != nil || string(bak) != conf {
		t.Fatalf("backup: %q %v", bak, err)
	}
	if got := s.GetRule("a"); got == nil || got.OwnerID != 1 {
		t.Fatalf("imported rule owner: %+v", got)
	}
}

func TestMigrationDuplicateTagIsKept(t *testing.T) {
	conf := "[a]\nLOCAL_IP=0.0.0.0\nLOCAL_PORT=1000\nREMOTE_IP=1.2.3.4\nREMOTE_TCP_PORT=443\n\n[a]\nLOCAL_IP=0.0.0.0\nLOCAL_PORT=1001\nREMOTE_IP=9.9.9.9\nREMOTE_TCP_PORT=80\n"
	s, paths := migrateFixture(t, conf)
	m, err := migrateRelays(s, paths.RelaysConf, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if len(m.Unimported) != 1 || m.Unimported[0].Rule.ListenPort != 1001 || m.Unimported[0].Rule.RemoteHost != "9.9.9.9" {
		t.Fatalf("duplicate section must be listed: %+v", m.Unimported)
	}
}

func TestMigrationDoesNotOverwriteEarlierBackup(t *testing.T) {
	s, paths := migrateFixture(t, migrateConf)
	earlier := []byte("[old]\nLOCAL_IP=0.0.0.0\n")
	if err := os.WriteFile(paths.RelaysConf+relaysBackupSuffix, earlier, 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC)
	m, err := migrateRelays(s, paths.RelaysConf, now)
	if err != nil {
		t.Fatal(err)
	}
	if m.BackupPath != paths.RelaysConf+relaysBackupSuffix+".20261219-100000" {
		t.Fatalf("backup path: %q", m.BackupPath)
	}
	if got, _ := os.ReadFile(paths.RelaysConf + relaysBackupSuffix); string(got) != string(earlier) {
		t.Fatal("earlier backup overwritten")
	}
	if got, _ := os.ReadFile(m.BackupPath); string(got) != migrateConf {
		t.Fatal("new backup content")
	}
}

func TestMigrationAbortsWhenBackupFails(t *testing.T) {
	s, paths := migrateFixture(t, migrateConf)
	// 备份路径被目录占住，写不进去。
	if err := os.MkdirAll(paths.RelaysConf+relaysBackupSuffix, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(paths.RelaysConf+relaysBackupSuffix, "x"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	stamp := paths.RelaysConf + relaysBackupSuffix + ".20261219-100000"
	if err := os.MkdirAll(stamp, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stamp, "x"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := migrateRelays(s, paths.RelaysConf, time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC))
	if err == nil {
		t.Fatal("expected backup error")
	}
	if n := len(s.ListRules(0, true)); n != 0 {
		t.Fatalf("no rule may be imported when the backup failed, got %d", n)
	}
	if got, _ := os.ReadFile(paths.RelaysConf); string(got) != migrateConf {
		t.Fatal("original relays.conf changed")
	}
}

func TestMigrationSkippedWhenPanelHasRules(t *testing.T) {
	s, paths := migrateFixture(t, migrateConf)
	if err := s.UpsertRule(testRule("existing", 1)); err != nil {
		t.Fatal(err)
	}
	m, err := migrateRelays(s, paths.RelaysConf, time.Now())
	if err != nil || m.Ran {
		t.Fatalf("migration must not run: %+v %v", m, err)
	}
	if _, err := os.Stat(paths.RelaysConf + relaysBackupSuffix); !os.IsNotExist(err) {
		t.Fatal("no backup expected")
	}
}

// 演练模式导入的规则会存进状态文件，之后正式启动不再迁移；备份必须在第一次就写好。
func TestMigrationRehearsalThenNormalStartKeepsBackup(t *testing.T) {
	s, paths := migrateFixture(t, migrateConf)
	m, err := migrateRelays(s, paths.RelaysConf, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if m.BackupPath == "" || m.UnimportedPath == "" {
		t.Fatalf("first start must write backup and list: %+v", m)
	}
	// 同一状态文件重新加载（模拟之后的正式启动）：已有规则，不再迁移。
	s2, err := LoadStore(s.path)
	if err != nil {
		t.Fatal(err)
	}
	m2, err := migrateRelays(s2, paths.RelaysConf, time.Now())
	if err != nil || m2.Ran {
		t.Fatalf("second start must not migrate again: %+v %v", m2, err)
	}
	if err := NewSystemdManager(&Runner{}, paths).SyncAll(s2.ListRules(0, true)); err != nil {
		t.Fatal(err)
	}
	if bak, err := os.ReadFile(m.BackupPath); err != nil || string(bak) != migrateConf {
		t.Fatalf("backup lost after normal start: %q %v", bak, err)
	}
	if data, err := os.ReadFile(m.UnimportedPath); err != nil || !strings.Contains(string(data), "web_v6") {
		t.Fatalf("unimported list lost: %v", err)
	}
}

// 原版 CLI 允许监听地址写主机名；清单里要写明导入前还得改成 IP。
func TestMigrationHintsHostnameListenAddress(t *testing.T) {
	conf := "[a]\nLOCAL_IP=::\nLOCAL_PORT=1000\nREMOTE_IP=1.2.3.4\nREMOTE_TCP_PORT=443\n\n[b]\nLOCAL_IP=localhost\nLOCAL_PORT=1000\nREMOTE_IP=1.2.3.4\nREMOTE_TCP_PORT=80\n"
	s, paths := migrateFixture(t, conf)
	m, err := migrateRelays(s, paths.RelaysConf, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if len(m.Unimported) != 1 || m.Unimported[0].Rule.Tag != "b" {
		t.Fatalf("unimported: %+v", m.Unimported)
	}
	reason := m.Unimported[0].Reason
	if !strings.Contains(reason, "占用") || !strings.Contains(reason, "localhost") || !strings.Contains(reason, "listen_ip") {
		t.Fatalf("reason must name both the conflict and the listen address: %q", reason)
	}
	// 只改端口仍过不了导入校验，改成 IP 后才行。
	_, mux, _ := testAPI(t)
	dto := m.Unimported[0].Rule
	dto.ListenPort = 1001
	if w := testCall(t, mux, "POST", "/api/rules/import", map[string]any{"rules": []ruleDTO{dto}}); !strings.Contains(w.Body.String(), `"imported":0`) {
		t.Fatalf("hostname listen address should still be rejected: %s", w.Body.String())
	}
	dto.ListenIP = "127.0.0.1"
	if w := testCall(t, mux, "POST", "/api/rules/import", map[string]any{"rules": []ruleDTO{dto}}); !strings.Contains(w.Body.String(), `"imported":1`) {
		t.Fatalf("fixed entry should import: %s", w.Body.String())
	}
}
