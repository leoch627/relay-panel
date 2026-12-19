package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// systemd 的 EnvironmentFile= 不解析引号，带引号会被整行忽略，实例启动时没有任何配置。
func TestServiceTemplateEnvironmentFileUnquoted(t *testing.T) {
	unit := serviceTemplateFor(Paths{TCPPoolBin: "/root/tcp_pool", ConfDir: "/etc/tcp_pool"})
	if !strings.Contains(unit, "\nEnvironmentFile=/etc/tcp_pool/%i.conf\n") {
		t.Fatalf("EnvironmentFile 行不对:\n%s", unit)
	}
	unit = serviceTemplateFor(Paths{TCPPoolBin: "/opt/x/tcp_pool", ConfDir: "/srv/50%/conf"})
	if !strings.Contains(unit, "\nEnvironmentFile=/srv/50%%/conf/%i.conf\n") {
		t.Fatalf("百分号未转义:\n%s", unit)
	}
}

// 模板变化（如从 v1.3.0 带引号的写法升级）时必须 daemon-reload，内容相同则不重复执行。
func TestEnsureServiceTemplateReloadsOnlyOnChange(t *testing.T) {
	d := t.TempDir()
	logf := filepath.Join(d, "commands.log")
	if err := os.WriteFile(filepath.Join(d, "systemctl"), []byte("#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$TEST_COMMAND_LOG\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", d+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("TEST_COMMAND_LOG", logf)
	unit := filepath.Join(d, "tcp-pool@.service")
	p := Paths{TCPPoolBin: "/root/tcp_pool", ConfDir: "/etc/tcp_pool"}
	old := strings.Replace(serviceTemplateFor(p), "EnvironmentFile=/etc/tcp_pool/%i.conf", `EnvironmentFile="/etc/tcp_pool/%i.conf"`, 1)
	if err := os.WriteFile(unit, []byte(old), 0o644); err != nil {
		t.Fatal(err)
	}
	run := &Runner{}
	if !ensureServiceTemplate(run, unit, p) {
		t.Fatal("旧模板未被替换")
	}
	if got, _ := os.ReadFile(unit); string(got) != serviceTemplateFor(p) {
		t.Fatalf("模板内容不对:\n%s", got)
	}
	if ensureServiceTemplate(run, unit, p) {
		t.Fatal("内容相同时不应重写")
	}
	data, _ := os.ReadFile(logf)
	if strings.Count(string(data), "daemon-reload") != 1 {
		t.Fatalf("daemon-reload 次数不对: %q", data)
	}
}
