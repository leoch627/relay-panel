package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

func groupTags(a *API, group string) []string {
	var out []string
	for _, r := range a.store.ListRules(0, true) {
		if r.Group == group {
			out = append(out, r.Tag)
		}
	}
	sort.Strings(out)
	return out
}

func TestRuleGroupCreateEditDelete(t *testing.T) {
	a, mux, _ := testAPI(t)
	n1, _ := a.store.CreateNode("hk1")
	n2, _ := a.store.CreateNode("hk2")
	n3, _ := a.store.CreateNode("hk3")
	body := map[string]any{"tag": "sakura", "listen_port": 30001, "remote_host": "1.2.3.4", "remote_tcp_port": 443,
		"enable_tcp": true, "node_ids": []int64{n1.ID, n2.ID, n1.ID}}
	if w := testCall(t, mux, "POST", "/api/rules", body); w.Code != 200 {
		t.Fatalf("create: HTTP %d: %s", w.Code, w.Body.String())
	}
	tags := groupTags(a, "sakura")
	if len(tags) != 2 || tags[0] != "sakura-n1" || tags[1] != "sakura-n2" {
		t.Fatalf("members = %v", tags)
	}
	// 同名组不能重复创建
	if w := testCall(t, mux, "POST", "/api/rules", body); w.Code != 409 {
		t.Fatalf("duplicate group: HTTP %d", w.Code)
	}
	// 编辑一个成员：目标同步到全组，hk1 移出、hk3 加入
	a.store.SetRuleDesiredState("sakura-n2", "stopped")
	edit := map[string]any{"tag": "sakura-n2", "listen_port": 30002, "remote_host": "5.6.7.8", "remote_tcp_port": 8443,
		"enable_tcp": true, "remark": "jp", "node_ids": []int64{n2.ID, n3.ID}}
	if w := testCall(t, mux, "PUT", "/api/rules/sakura-n2", edit); w.Code != 200 {
		t.Fatalf("edit: HTTP %d: %s", w.Code, w.Body.String())
	}
	tags = groupTags(a, "sakura")
	if len(tags) != 2 || tags[0] != "sakura-n2" || tags[1] != "sakura-n3" {
		t.Fatalf("members after edit = %v", tags)
	}
	if a.store.GetRule("sakura-n1") != nil {
		t.Fatal("removed node's member still exists")
	}
	for _, tag := range tags {
		r := a.store.GetRule(tag)
		if r.RemoteHost != "5.6.7.8" || r.RemoteTCPPort != 8443 || r.ListenPort != 30002 || r.Remark != "jp" {
			t.Fatalf("%s not synced: %+v", tag, r)
		}
	}
	if a.store.GetRule("sakura-n2").DesiredState != "stopped" || a.store.GetRule("sakura-n3").DesiredState != "running" {
		t.Fatal("desired state should stay per member")
	}
	// 端口冲突时整组都不改
	a.store.UpsertRule(&Rule{Tag: "other", NodeID: n3.ID, ListenIP: "0.0.0.0", ListenPort: 30003, RemoteHost: "1.1.1.1", RemoteTCPPort: 1, EnableTCP: true})
	edit["listen_port"] = 30003
	if w := testCall(t, mux, "PUT", "/api/rules/sakura-n2", edit); w.Code != 409 {
		t.Fatalf("conflict: HTTP %d: %s", w.Code, w.Body.String())
	}
	if a.store.GetRule("sakura-n2").ListenPort != 30002 {
		t.Fatal("failed validation partially applied")
	}
	// 普通编辑（不带 node_ids）保留分组
	single := *a.store.GetRule("sakura-n3")
	single.Remark = "only me"
	if w := testCall(t, mux, "PUT", "/api/rules/sakura-n3", single); w.Code != 200 {
		t.Fatalf("plain edit: HTTP %d: %s", w.Code, w.Body.String())
	}
	if a.store.GetRule("sakura-n3").Group != "sakura" {
		t.Fatal("plain edit dropped group")
	}
	// 只删一台
	if w := testCall(t, mux, "DELETE", "/api/rules/sakura-n3", nil); w.Code != 200 {
		t.Fatalf("delete one: HTTP %d", w.Code)
	}
	if got := groupTags(a, "sakura"); len(got) != 1 {
		t.Fatalf("after single delete = %v", got)
	}
	// 整组删
	testCall(t, mux, "PUT", "/api/rules/sakura-n2", map[string]any{"tag": "sakura-n2", "listen_port": 30002, "remote_host": "5.6.7.8",
		"remote_tcp_port": 8443, "enable_tcp": true, "node_ids": []int64{n1.ID, n2.ID}})
	if got := groupTags(a, "sakura"); len(got) != 2 {
		t.Fatalf("re-add = %v", got)
	}
	if w := testCall(t, mux, "DELETE", "/api/rules/sakura-n2?group=1", nil); w.Code != 200 {
		t.Fatalf("delete group: HTTP %d", w.Code)
	}
	if got := groupTags(a, "sakura"); len(got) != 0 {
		t.Fatalf("after group delete = %v", got)
	}
}

func TestUngroupedRuleCanJoinGroupAndStillMove(t *testing.T) {
	a, mux, _ := testAPI(t)
	n1, _ := a.store.CreateNode("a")
	n2, _ := a.store.CreateNode("b")
	r := testRule("solo", 1)
	r.NodeID = n1.ID
	a.store.UpsertRule(r)
	// 只选一台：普通迁移，tag 不变、不分组
	body := map[string]any{"tag": "solo", "listen_ip": r.ListenIP, "listen_port": r.ListenPort, "remote_host": r.RemoteHost,
		"remote_tcp_port": r.RemoteTCPPort, "enable_tcp": true, "node_ids": []int64{n2.ID}}
	if w := testCall(t, mux, "PUT", "/api/rules/solo", body); w.Code != 200 {
		t.Fatalf("move: HTTP %d: %s", w.Code, w.Body.String())
	}
	if got := a.store.GetRule("solo"); got.NodeID != n2.ID || got.Group != "" {
		t.Fatalf("move result %+v", got)
	}
	body["node_ids"] = []int64{n2.ID, n1.ID}
	if w := testCall(t, mux, "PUT", "/api/rules/solo", body); w.Code != 200 {
		t.Fatalf("join: HTTP %d: %s", w.Code, w.Body.String())
	}
	if got := groupTags(a, "solo"); len(got) != 2 || got[0] != "solo" || got[1] != "solo-n1" {
		t.Fatalf("group = %v", got)
	}
}

func TestMemberTagTruncatesAndAvoidsCollisions(t *testing.T) {
	taken := map[string]bool{"abcdefghijklmnopqrstuvwxyz012-n7": true}
	got := memberTag("abcdefghijklmnopqrstuvwxyz0123456", 7, func(s string) bool { return taken[s] })
	if len(got) > 32 || got == "abcdefghijklmnopqrstuvwxyz012-n7" || !tagRe.MatchString(got) {
		t.Fatalf("memberTag = %q", got)
	}
}

func TestAddingGroupNodeDoesNotRestartUnchangedMembers(t *testing.T) {
	a, mux, _ := testAPI(t)
	n1, _ := a.store.CreateNode("a")
	n2, _ := a.store.CreateNode("b")
	n3, _ := a.store.CreateNode("c")
	body := map[string]any{"tag": "g", "listen_port": 31001, "remote_host": "1.2.3.4", "remote_tcp_port": 443,
		"enable_tcp": true, "node_ids": []int64{n1.ID, n2.ID}}
	if w := testCall(t, mux, "POST", "/api/rules", body); w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	before := a.store.GetRule("g-n1").UpdatedAt
	body["tag"] = "g-n1"
	body["node_ids"] = []int64{n1.ID, n2.ID, n3.ID}
	if w := testCall(t, mux, "PUT", "/api/rules/g-n1", body); w.Code != 200 {
		t.Fatalf("add node: %d %s", w.Code, w.Body.String())
	}
	if !a.store.GetRule("g-n1").UpdatedAt.Equal(before) {
		t.Fatal("unchanged member revision advanced (node would restart it)")
	}
	if a.store.GetRule("g-n3") == nil {
		t.Fatal("new member missing")
	}
	// 未分组规则加入组：只改组名，不推进版本
	r := testRule("solo", 1)
	r.NodeID = n1.ID
	r.ListenPort = 31002
	a.store.UpsertRule(r)
	before = a.store.GetRule("solo").UpdatedAt
	sb := map[string]any{"tag": "solo", "listen_ip": r.ListenIP, "listen_port": r.ListenPort, "remote_host": r.RemoteHost,
		"remote_tcp_port": r.RemoteTCPPort, "enable_tcp": true, "node_ids": []int64{n1.ID, n2.ID}}
	if w := testCall(t, mux, "PUT", "/api/rules/solo", sb); w.Code != 200 {
		t.Fatalf("join: %d %s", w.Code, w.Body.String())
	}
	got := a.store.GetRule("solo")
	if got.Group != "solo" || !got.UpdatedAt.Equal(before) {
		t.Fatalf("regroup: group=%q bumped=%v", got.Group, !got.UpdatedAt.Equal(before))
	}
}

func TestGroupEditRejectsTunnelPortClashWithoutDeleting(t *testing.T) {
	a, mux, _ := testAPI(t)
	n1, _ := a.store.CreateNode("a")
	n2, _ := a.store.CreateNode("b")
	n3, _ := a.store.CreateNode("c")
	a.store.mu.Lock()
	for _, n := range a.store.st.Nodes {
		if n.ID == n3.ID {
			n.TunnelPort = 443
		}
	}
	a.store.mu.Unlock()
	body := map[string]any{"tag": "g", "listen_port": 31001, "remote_host": "1.2.3.4", "remote_tcp_port": 443,
		"enable_tcp": true, "node_ids": []int64{n1.ID, n2.ID}}
	if w := testCall(t, mux, "POST", "/api/rules", body); w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	body["tag"] = "g-n1"
	body["listen_port"] = 443
	body["node_ids"] = []int64{n1.ID, n3.ID}
	if w := testCall(t, mux, "PUT", "/api/rules/g-n1", body); w.Code == 200 {
		t.Fatal("tunnel port clash accepted")
	}
	if a.store.GetRule("g-n2") == nil || a.store.GetRule("g-n1").ListenPort != 31001 || a.store.GetRule("g-n3") != nil {
		t.Fatal("rejected edit changed the group")
	}
}

func TestImportDoesNotMergeUnrelatedGroups(t *testing.T) {
	a, mux, _ := testAPI(t)
	n1, _ := a.store.CreateNode("a")
	n2, _ := a.store.CreateNode("b")
	body := map[string]any{"tag": "office", "listen_port": 31001, "remote_host": "1.2.3.4", "remote_tcp_port": 443,
		"enable_tcp": true, "node_ids": []int64{n1.ID, n2.ID}}
	if w := testCall(t, mux, "POST", "/api/rules", body); w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	mk := func(tag string, node int64, port int) map[string]any {
		return map[string]any{"tag": tag, "listen_port": port, "remote_host": "9.9.9.9", "remote_tcp_port": 80,
			"enable_tcp": true, "node_id": node, "group": "office"}
	}
	// 备份里的 office 与线上无关（tag 不同）
	w := testCall(t, mux, "POST", "/api/rules/import", map[string]any{"rules": []any{mk("x1", n1.ID, 31010), mk("x2", n2.ID, 31010)}})
	if w.Code != 200 {
		t.Fatalf("import: %d %s", w.Code, w.Body.String())
	}
	if got := groupTags(a, "office"); len(got) != 2 {
		t.Fatalf("unrelated import merged into office: %v", got)
	}
	if g := a.store.GetRule("x1").Group; g == "office" || g == "" || a.store.GetRule("x2").Group != g {
		t.Fatalf("imported group = %q / %q", g, a.store.GetRule("x2").Group)
	}
	// 恢复同一个组（含线上已有的成员 tag）沿用原名
	testCall(t, mux, "DELETE", "/api/rules/office-n2", nil)
	w = testCall(t, mux, "POST", "/api/rules/import", map[string]any{"rules": []any{mk("office-n1", n1.ID, 31001), mk("office-n2", n2.ID, 31001)}})
	if w.Code != 200 {
		t.Fatalf("restore: %d %s", w.Code, w.Body.String())
	}
	if got := groupTags(a, "office"); len(got) != 2 {
		t.Fatalf("restore did not rejoin office: %v", got)
	}
}

func breakConfDir(t *testing.T, a *API) (restore func()) {
	t.Helper()
	dir := a.sd.confDir
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	return func() { os.Remove(dir); os.MkdirAll(dir, 0o755) }
}

func TestGroupRetryAfterLocalApplyFailure(t *testing.T) {
	a, mux, _ := testAPI(t)
	os.MkdirAll(a.sd.confDir, 0o755)
	n1, _ := a.store.CreateNode("a")
	body := map[string]any{"tag": "g", "listen_port": 31001, "remote_host": "1.2.3.4", "remote_tcp_port": 443,
		"enable_tcp": true, "node_ids": []int64{0, n1.ID}}
	if w := testCall(t, mux, "POST", "/api/rules", body); w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	// 改目标时本机写配置失败；之后用同样的表单重试，本机必须真正重写
	restore := breakConfDir(t, a)
	body["tag"] = "g-local"
	body["remote_host"] = "5.6.7.8"
	if w := testCall(t, mux, "PUT", "/api/rules/g-local", body); w.Code == 200 {
		t.Fatal("expected local apply failure")
	}
	restore()
	if w := testCall(t, mux, "PUT", "/api/rules/g-local", body); w.Code != 200 {
		t.Fatalf("retry: %d %s", w.Code, w.Body.String())
	}
	b, err := os.ReadFile(filepath.Join(a.sd.confDir, "g-local.conf"))
	if err != nil || !strings.Contains(string(b), "5.6.7.8") {
		t.Fatalf("local env not rewritten on retry: %q %v", b, err)
	}
	// 缩减到只剩本机时写配置失败：幸存成员保留组名，重试仍能删掉远端成员
	restore = breakConfDir(t, a)
	body["remote_host"] = "9.9.9.9"
	body["node_ids"] = []int64{0}
	if w := testCall(t, mux, "PUT", "/api/rules/g-local", body); w.Code == 200 {
		t.Fatal("expected local apply failure")
	}
	if a.store.GetRule("g-local").Group != "g" || a.store.GetRule("g-n1") == nil {
		t.Fatal("failed reduction should keep group intact")
	}
	restore()
	if w := testCall(t, mux, "PUT", "/api/rules/g-local", body); w.Code != 200 {
		t.Fatalf("retry reduce: %d %s", w.Code, w.Body.String())
	}
	if a.store.GetRule("g-n1") != nil || a.store.GetRule("g-local").Group != "" {
		t.Fatal("retry did not finish reduction")
	}
}

func TestImportRestoresIntoRenamedGroup(t *testing.T) {
	a, mux, _ := testAPI(t)
	n1, _ := a.store.CreateNode("a")
	n2, _ := a.store.CreateNode("b")
	testCall(t, mux, "POST", "/api/rules", map[string]any{"tag": "office", "listen_port": 31001, "remote_host": "1.2.3.4",
		"remote_tcp_port": 443, "enable_tcp": true, "node_ids": []int64{n1.ID, n2.ID}})
	mk := func(tag string, node int64) map[string]any {
		return map[string]any{"tag": tag, "listen_port": 31010, "remote_host": "9.9.9.9", "remote_tcp_port": 80,
			"enable_tcp": true, "node_id": node, "group": "office"}
	}
	backup := map[string]any{"rules": []any{mk("x1", n1.ID), mk("x2", n2.ID)}}
	testCall(t, mux, "POST", "/api/rules/import", backup)
	renamed := a.store.GetRule("x1").Group
	testCall(t, mux, "DELETE", "/api/rules/x2", nil)
	testCall(t, mux, "POST", "/api/rules/import", backup)
	if g := a.store.GetRule("x2").Group; g != renamed {
		t.Fatalf("restored x2 into %q, want %q", g, renamed)
	}
}

func TestRemarkOnlyEditDoesNotRestart(t *testing.T) {
	a, mux, log := testAPI(t)
	n1, _ := a.store.CreateNode("a")
	n2, _ := a.store.CreateNode("b")
	// 被控节点上的规则：版本不变，节点就不会重启实例
	remote := testRule("remote", 1)
	remote.NodeID = n1.ID
	a.store.UpsertRule(remote)
	before := a.store.GetRule("remote").UpdatedAt
	next := *a.store.GetRule("remote")
	next.Remark = "new"
	if w := testCall(t, mux, "PUT", "/api/rules/remote", next); w.Code != 200 {
		t.Fatalf("remote: %d %s", w.Code, w.Body.String())
	}
	if got := a.store.GetRule("remote"); got.Remark != "new" || !got.UpdatedAt.Equal(before) {
		t.Fatalf("remote: remark=%q bumped=%v", got.Remark, !got.UpdatedAt.Equal(before))
	}
	// 同时改了转发配置，版本必须推进
	next.Remark, next.RateLimitKBps = "both", 100
	if w := testCall(t, mux, "PUT", "/api/rules/remote", next); w.Code != 200 {
		t.Fatalf("both: %d %s", w.Code, w.Body.String())
	}
	if got := a.store.GetRule("remote"); got.Remark != "both" || got.RateLimitKBps != 100 || !got.UpdatedAt.After(before) {
		t.Fatalf("both: %+v", got)
	}
	// 规则组：备注同步到全组，都不重启
	body := map[string]any{"tag": "g", "listen_port": 31001, "remote_host": "1.2.3.4", "remote_tcp_port": 443,
		"enable_tcp": true, "node_ids": []int64{n1.ID, n2.ID}}
	if w := testCall(t, mux, "POST", "/api/rules", body); w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	t1, t2 := a.store.GetRule("g-n1").UpdatedAt, a.store.GetRule("g-n2").UpdatedAt
	body["tag"], body["remark"] = "g-n1", "grp"
	if w := testCall(t, mux, "PUT", "/api/rules/g-n1", body); w.Code != 200 {
		t.Fatalf("group: %d %s", w.Code, w.Body.String())
	}
	g1, g2 := a.store.GetRule("g-n1"), a.store.GetRule("g-n2")
	if g1.Remark != "grp" || g2.Remark != "grp" || !g1.UpdatedAt.Equal(t1) || !g2.UpdatedAt.Equal(t2) {
		t.Fatalf("group remark: %+v %+v", g1, g2)
	}
	// 缩到一台并同时改备注：退出分组时不能把旧备注写回去
	body["node_ids"], body["remark"] = []int64{n1.ID}, "last"
	body["listen_port"] = 31009
	if w := testCall(t, mux, "PUT", "/api/rules/g-n1", body); w.Code != 200 {
		t.Fatalf("shrink: %d %s", w.Code, w.Body.String())
	}
	if got := a.store.GetRule("g-n1"); got.Group != "" || got.Remark != "last" || got.ListenPort != 31009 {
		t.Fatalf("shrink: %+v", got)
	}
	// 本机规则：配置已生效且在运行时，不能调用 systemctl restart
	local := testRule("local", 2)
	local.ListenPort = 31020
	a.store.UpsertRule(local)
	if err := a.applyRule(a.store.GetRule("local"), 0); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(log, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	sc, _ := exec.LookPath("systemctl")
	if err := os.WriteFile(sc, []byte("#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$TEST_COMMAND_LOG\"\necho active\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if !a.sd.LocalApplied(a.store.GetRule("local")) {
		t.Fatal("local rule should count as applied")
	}
	next = *a.store.GetRule("local")
	next.Remark = "x"
	if w := testCall(t, mux, "PUT", "/api/rules/local", next); w.Code != 200 {
		t.Fatalf("local: %d %s", w.Code, w.Body.String())
	}
	calls, _ := os.ReadFile(log)
	if a.store.GetRule("local").Remark != "x" || strings.Contains(string(calls), "restart") {
		t.Fatalf("local: remark=%q calls=%q", a.store.GetRule("local").Remark, calls)
	}
}
