package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// 主控直接向被控机提供安装脚本和单文件客户端，被控机不需要连 GitHub。
//
//   - 安装脚本随前端内嵌，由静态文件服务提供（/install/panel_install.sh）；
//   - 客户端固定为与主控相同的版本，主控从 GitHub Releases 下载、校验后缓存；
//   - 两者都是公开内容，下载不需要登录。完整性由安装命令里的 SHA256 保证，
//     该命令只有登录后的管理员能看到。
const (
	installScriptPath     = "web/install/panel_install.sh"
	clientDownloadTimeout = 10 * time.Minute
	clientMaxDownloads    = 8
)

var clientArches = []string{"amd64", "arm64"}

type ClientStore struct {
	updater *Updater
	dir     string
	slots   chan struct{}

	mu   sync.Mutex
	sums map[string]string // 本进程已校验过的客户端
}

func NewClientStore(u *Updater, dir string) *ClientStore {
	return &ClientStore{updater: u, dir: dir, slots: make(chan struct{}, clientMaxDownloads), sums: map[string]string{}}
}

func (c *ClientStore) path(arch string) string {
	return filepath.Join(c.dir, c.updater.current.tag(), "relay-panel-client-linux-"+arch)
}

// Ready 返回已就绪客户端的校验和，不触发下载。
func (c *ClientStore) Ready(arch string) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	sum, ok := c.sums[arch]
	return sum, ok
}

// Ensure 准备好指定架构的客户端并返回 SHA256。同一时间只有一个下载。
func (c *ClientStore) Ensure(ctx context.Context, arch string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if sum := c.sums[arch]; sum != "" {
		return sum, nil
	}
	path := c.path(arch)
	asset := filepath.Base(path)
	// 校验通过后才会写 .sha256，因此缓存重启后仍可直接使用
	if want, err := os.ReadFile(path + ".sha256"); err == nil {
		if got, err := fileSHA256(path); err == nil && got == string(want) {
			c.sums[arch] = got
			return got, nil
		}
	}
	tag := c.updater.current.tag()
	sum, err := c.updater.fetchChecksum(ctx, tag, asset)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".download-*")
	if err != nil {
		return "", err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	prefixes := []string{""}
	if c.updater.mirrors != nil {
		prefixes = c.updater.mirrors(ctx)
	}
	for _, prefix := range prefixes {
		tryCtx, cancel := context.WithTimeout(ctx, updateTryTimeout)
		err = c.updater.downloadAsset(tryCtx, tmp, prefix+c.updater.releaseAssetURL(tag, asset), asset, sum)
		cancel()
		if err == nil {
			break
		}
	}
	if err != nil {
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return "", err
	}
	if err := os.WriteFile(path+".sha256", []byte(sum), 0o600); err != nil {
		return "", err
	}
	c.sums[arch] = sum
	return sum, nil
}

// Warm 启动后在后台准备好客户端，并清理旧版本的缓存。
func (c *ClientStore) Warm() {
	ctx, cancel := context.WithTimeout(context.Background(), updateTimeout)
	defer cancel()
	for _, arch := range clientArches {
		if _, err := c.Ensure(ctx, arch); err != nil {
			log.Printf("[install] 准备 %s 客户端失败（打开安装命令时会重试）: %v", arch, err)
			return
		}
	}
	entries, _ := os.ReadDir(c.dir)
	for _, e := range entries {
		if e.IsDir() && releaseTagRe.MatchString(e.Name()) && e.Name() != c.updater.current.tag() {
			os.RemoveAll(filepath.Join(c.dir, e.Name()))
		}
	}
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// handleNodeInstallInfo 返回安装命令要用的校验值；提供不了时说明原因，由界面改用 GitHub。
func (a *API) handleNodeInstallInfo(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := a.requireAdmin(w, r); !ok {
		return
	}
	out := map[string]any{"script_sha256": "", "clients": map[string]string{}}
	if a.clients == nil {
		out["error"] = "未启用"
		writeJSON(w, 200, out)
		return
	}
	script, err := fs.ReadFile(webFS, installScriptPath)
	if err != nil {
		out["error"] = "内嵌安装脚本缺失"
		writeJSON(w, 200, out)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 50*time.Second)
	defer cancel()
	clients := map[string]string{}
	for _, arch := range clientArches {
		sum, err := a.clients.Ensure(ctx, arch)
		if err != nil {
			out["error"] = fmt.Sprintf("主控下载 %s 客户端失败: %v", arch, err)
			break
		}
		clients[arch] = sum
	}
	if len(clients) == len(clientArches) {
		h := sha256.Sum256(script)
		out["script_sha256"] = hex.EncodeToString(h[:])
		out["clients"] = clients
	}
	writeJSON(w, 200, out)
}

// handleClientDownload 只发送已校验的缓存，不会因匿名请求去访问 GitHub。
func (a *API) handleClientDownload(w http.ResponseWriter, r *http.Request) {
	arch := r.PathValue("arch")
	if a.clients == nil {
		errJSON(w, 404, "未启用")
		return
	}
	if _, ok := a.clients.Ready(arch); !ok {
		errJSON(w, 404, "客户端未就绪")
		return
	}
	select {
	case a.clients.slots <- struct{}{}:
		defer func() { <-a.clients.slots }()
	default:
		w.Header().Set("Retry-After", "10")
		errJSON(w, 503, "下载过多，请稍后再试")
		return
	}
	f, err := os.Open(a.clients.path(arch))
	if err != nil {
		errJSON(w, 404, "客户端未就绪")
		return
	}
	defer f.Close()
	// 全局写超时是 60 秒，慢线路下载不完
	if err := http.NewResponseController(w).SetWriteDeadline(time.Now().Add(clientDownloadTimeout)); err != nil {
		log.Printf("[install] 无法延长下载超时: %v", err)
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	http.ServeContent(w, r, "", time.Time{}, f)
}
