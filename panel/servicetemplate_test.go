package main

import (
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
