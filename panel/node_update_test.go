package main

import (
	"encoding/json"
	"testing"
)

func TestNodeUpdateRenamesAndSetsAddress(t *testing.T) {
	a, mux, _ := testAPI(t)
	n1, err := a.store.CreateNode("HK-1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.store.CreateNode("JP-1"); err != nil {
		t.Fatal(err)
	}
	key := n1.Key

	w := testCall(t, mux, "PUT", "/api/nodes/1", map[string]any{"name": " HK-CMI ", "address": "hk.example.com"})
	if w.Code != 200 {
		t.Fatalf("HTTP %d: %s", w.Code, w.Body.String())
	}
	got := a.store.GetNode(1)
	if got.Name != "HK-CMI" || got.Address != "hk.example.com" || got.Key != key {
		t.Fatalf("unexpected node after update: %+v", got)
	}

	// Only the address: name stays.
	if w := testCall(t, mux, "PUT", "/api/nodes/1", map[string]any{"address": "203.0.113.9"}); w.Code != 200 {
		t.Fatalf("HTTP %d: %s", w.Code, w.Body.String())
	}
	if got := a.store.GetNode(1); got.Name != "HK-CMI" || got.Address != "203.0.113.9" {
		t.Fatalf("partial update changed the wrong field: %+v", got)
	}

	// List exposes the address.
	w = testCall(t, mux, "GET", "/api/nodes", nil)
	var list struct {
		Nodes []struct {
			ID      int64  `json:"id"`
			Address string `json:"address"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil || len(list.Nodes) != 2 || list.Nodes[0].Address != "203.0.113.9" {
		t.Fatalf("list missing address: %s", w.Body.String())
	}

	cases := []struct {
		body map[string]any
		code int
	}{
		{map[string]any{"name": "jp-1"}, 409},
		{map[string]any{"name": ""}, 400},
		{map[string]any{"address": "https://hk.example.com"}, 400},
		{map[string]any{"address": "hk.example.com:443"}, 400},
		{map[string]any{"address": "bad host"}, 400},
	}
	for _, c := range cases {
		if w := testCall(t, mux, "PUT", "/api/nodes/1", c.body); w.Code != c.code {
			t.Fatalf("%v: want %d, got %d %s", c.body, c.code, w.Code, w.Body.String())
		}
	}
	if w := testCall(t, mux, "PUT", "/api/nodes/99", map[string]any{"name": "x"}); w.Code != 404 {
		t.Fatalf("missing node: want 404, got %d", w.Code)
	}
	for _, ok := range []string{"", "2001:db8::1", "[2001:db8::1]", "a-b.example.com"} {
		if !validNodeAddress(ok) {
			t.Fatalf("%q should be valid", ok)
		}
	}
}

func TestNodeUpdateRequiresAdmin(t *testing.T) {
	a, mux, _ := testAPI(t)
	if _, err := a.store.CreateNode("HK-1"); err != nil {
		t.Fatal(err)
	}
	a.store.st.Sessions["test-admin"] = Session{UserID: 2, ExpiresAt: a.store.st.Sessions["test-admin"].ExpiresAt}
	if w := testCall(t, mux, "PUT", "/api/nodes/1", map[string]any{"name": "pwned"}); w.Code != 403 {
		t.Fatalf("non-admin: want 403, got %d %s", w.Code, w.Body.String())
	}
	if got := a.store.GetNode(1); got.Name != "HK-1" {
		t.Fatalf("non-admin changed node: %+v", got)
	}
}
