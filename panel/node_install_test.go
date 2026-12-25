package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestPanelServesVerifiedClients(t *testing.T) {
	bin := []byte("client-binary")
	h := sha256.Sum256(bin)
	sum := hex.EncodeToString(h[:])
	good := true
	hits := 0
	gh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		switch {
		case strings.HasSuffix(r.URL.Path, "/v1.2.0/SHA256SUMS"):
			io.WriteString(w, sum+"  relay-panel-client-linux-amd64\n"+sum+"  relay-panel-client-linux-arm64\n")
		case strings.Contains(r.URL.Path, "/v1.2.0/relay-panel-client-linux-") && good:
			w.Write(bin)
		default:
			io.WriteString(w, "tampered")
		}
	}))
	defer gh.Close()
	a, mux, _ := testAPI(t)
	u := &Updater{repo: "o/r", apiBase: gh.URL, downloadBase: gh.URL, client: gh.Client(), current: semver{1, 2, 0}}
	dir := t.TempDir()
	a.clients = NewClientStore(u, dir)
	srv := httptest.NewUnstartedServer(logRequests(securityHeaders(mux)))
	srv.Config.WriteTimeout = time.Minute
	srv.Start()
	defer srv.Close()
	get := func(arch string) (int, string) {
		res, err := http.Get(srv.URL + "/install/client/" + arch)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(b)
	}
	info := func() (out struct {
		Script  string            `json:"script_sha256"`
		Clients map[string]string `json:"clients"`
		Error   string            `json:"error"`
	}) {
		w := testCall(t, mux, "GET", "/api/nodes/install", nil)
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil {
			t.Fatalf("HTTP %d %s", w.Code, w.Body)
		}
		return
	}

	if code, _ := get("amd64"); code != 404 || hits != 0 {
		t.Fatalf("anonymous request reached GitHub: code=%d hits=%d", code, hits)
	}
	good = false
	if i := info(); i.Error == "" || i.Script != "" || len(i.Clients) != 0 {
		t.Fatalf("tampered client offered: %+v", i)
	}
	if code, _ := get("amd64"); code != 404 {
		t.Fatalf("tampered client served: %d", code)
	}
	good = true
	i := info()
	script, _ := os.ReadFile("../panel_install.sh")
	hs := sha256.Sum256(script)
	if i.Error != "" || i.Clients["amd64"] != sum || i.Clients["arm64"] != sum || i.Script != hex.EncodeToString(hs[:]) {
		t.Fatalf("%+v", i)
	}
	if code, body := get("amd64"); code != 200 || body != string(bin) {
		t.Fatalf("%d %q", code, body)
	}
	if code, _ := get("..%2f..%2fpanel.json"); code != 404 {
		t.Fatalf("traversal: %d", code)
	}
	// 重启后直接用缓存，不再访问 GitHub
	hits = 0
	a.clients = NewClientStore(u, dir)
	if i := info(); i.Clients["amd64"] != sum || hits != 0 {
		t.Fatalf("cache not reused: %+v hits=%d", i, hits)
	}
	a.store.st.Sessions["alice"] = Session{UserID: 2, ExpiresAt: time.Now().Add(time.Hour)}
	if w := testCallAs(t, mux, "alice", "GET", "/api/nodes/install", nil); w.Code != 403 {
		t.Fatalf("non-admin: %d", w.Code)
	}
}
