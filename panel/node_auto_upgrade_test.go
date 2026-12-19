package main

import "testing"

func TestNodeAutoUpgradeToMasterVersion(t *testing.T) {
	a, mux, _ := testAPI(t)
	a.updater, _ = newTestUpdater(t, &fakeRelease{tag: "v9.9.9", binary: fakeBinary("v9.9.9")}, false)
	a.updater.current = semver{1, 3, 1}
	a.autoNodeUpgrade = true

	old, _ := a.store.CreateNode("old")
	same, _ := a.store.CreateNode("same")
	legacy, _ := a.store.CreateNode("legacy")
	report := func(n *Node, ver string) {
		nodeCall(t, mux, n.Key, "/api/node/report", map[string]any{"panel_version": "relay-panel " + ver + " (tcp_pool v1.8)"})
	}
	report(old, "v1.3.0")
	report(same, "v1.3.1")
	report(legacy, "v1.1.0")

	if got := nodeCall(t, mux, old.Key, "/api/node/pull", map[string]any{})["upgrade_to"]; got != "v1.3.1" {
		t.Fatalf("落后节点没有自动下发升级: %v", got)
	}
	for _, n := range []*Node{same, legacy} {
		if got, ok := nodeCall(t, mux, n.Key, "/api/node/pull", map[string]any{})["upgrade_to"]; ok {
			t.Fatalf("节点 %s 不应被自动升级: %v", n.Name, got)
		}
	}

	// 达到主控版本后标记清除，且不再重复下发
	report(old, "v1.3.1")
	if got := a.store.GetNode(old.ID).UpgradeTo; got != "" {
		t.Fatalf("升级完成后标记未清除: %q", got)
	}

	// 管理员手动下发的更高版本不被自动逻辑覆盖
	if err := a.store.SetNodeUpgrade(same.ID, "v9.9.9"); err != nil {
		t.Fatal(err)
	}
	report(same, "v1.3.0")
	if got := a.store.GetNode(same.ID).UpgradeTo; got != "v9.9.9" {
		t.Fatalf("手动下发的目标被覆盖: %q", got)
	}

	// 关闭后不自动下发
	a.autoNodeUpgrade = false
	off, _ := a.store.CreateNode("off")
	report(off, "v1.3.0")
	if got := a.store.GetNode(off.ID).UpgradeTo; got != "" {
		t.Fatalf("关闭自动升级后仍下发: %q", got)
	}
}
