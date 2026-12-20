package main

import (
	"sort"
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
