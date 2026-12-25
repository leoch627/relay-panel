package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
)

func TestDownloadPrefixes(t *testing.T) {
	for _, c := range []struct {
		proxy, country string
		want           []string
	}{
		{"", "CN", []string{"https://gh-proxy.com/", "https://ghproxy.net/", ""}},
		{"", "HK", []string{""}},
		{"", "", []string{"", "https://gh-proxy.com/", "https://ghproxy.net/"}},
		{"none", "CN", []string{""}},
		{"https://m.example", "US", []string{"https://m.example/", ""}},
		{"http://m.example", "US", []string{""}},
	} {
		if got := downloadPrefixes(c.proxy, func() string { return c.country }); !slices.Equal(got, c.want) {
			t.Errorf("proxy=%q country=%q: %q", c.proxy, c.country, got)
		}
	}
}

func TestCountryParsing(t *testing.T) {
	for body, want := range map[string]string{
		"fl=1\nip=1.2.3.4\nloc=CN\ntls=TLSv1.3\n": "CN", "HK\n": "HK", "<html>CN</html>": "", "": "",
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(body)) }))
		u := &Updater{client: srv.Client()}
		if got := u.countryFrom(context.Background(), srv.URL); got != want {
			t.Errorf("%q: got %q want %q", body, got, want)
		}
		srv.Close()
	}
}

// github.com 不通时：校验值来自 API，发行包来自镜像；镜像给出的 SHA256SUMS 不会被使用。
func TestUpdateThroughMirror(t *testing.T) {
	good := fakeBinary("v9.9.9")
	evil := fakeBinary("v9.9.9 evil")
	sha := sha256.Sum256(good)
	for name, c := range map[string]struct {
		mirror   []byte
		apiOK    bool
		directOK bool
		ok       bool
	}{
		"镜像正常":        {good, true, false, true},
		"镜像篡改且直连不通":   {evil, true, false, false},
		"镜像篡改时改走直连":   {evil, true, true, true},
		"拿不到可信校验值就拒绝": {good, false, false, false},
	} {
		t.Run(name, func(t *testing.T) {
			u, _ := newTestUpdater(t, &fakeRelease{tag: "v9.9.9", binary: good}, false)
			asset, _ := u.assetName()
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				file := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
				switch {
				case strings.HasPrefix(r.URL.Path, "/repos/owner/repo/releases/tags/") && c.apiOK:
					_ = json.NewEncoder(w).Encode(map[string]any{"assets": []map[string]string{
						{"name": "other", "digest": "sha256:" + strings.Repeat("0", 64)},
						{"name": asset, "digest": "sha256:" + hex.EncodeToString(sha[:])}}})
				case strings.HasPrefix(r.URL.Path, "/mirror/") && file == "SHA256SUMS":
					t.Error("checksum requested from the mirror")
				case strings.HasPrefix(r.URL.Path, "/mirror/") && file == asset:
					_, _ = w.Write(c.mirror)
				case c.directOK && file == asset:
					_, _ = w.Write(good)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()
			u.apiBase, u.downloadBase, u.client = srv.URL, srv.URL+"/gh", srv.Client()
			u.mirrors = func(context.Context) []string { return []string{srv.URL + "/mirror/", ""} }
			tmp, err := u.Fetch(context.Background(), "v9.9.9")
			if (err == nil) != c.ok {
				t.Fatalf("err=%v", err)
			}
			if c.ok {
				if got, _ := os.ReadFile(tmp); string(got) != string(good) {
					t.Fatalf("got %q", got)
				}
			} else if left := leftoverUpdateFiles(t, u); len(left) != 0 {
				t.Fatalf("temp files left behind: %v", left)
			}
		})
	}
}
