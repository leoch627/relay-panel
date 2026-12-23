package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strings"
	"time"
)

// ---------- 消息内容 ----------

// alertBatch 是合并进同一条消息的告警与恢复。
type alertBatch struct {
	down, up []*alertIncident
}

func (b *alertBatch) empty() bool { return len(b.down) == 0 && len(b.up) == 0 }

const (
	alertMaxNames = 6    // 一行最多列几个规则名
	alertMaxLines = 12   // 每条消息最多几行，超出只报数量
	alertMaxRunes = 3500 // Telegram 单条上限 4096
)

func (b *alertBatch) render(now time.Time, nodesTotal int) string {
	var lines []string
	pick := func(list []*alertIncident, kind string) []*alertIncident {
		var out []*alertIncident
		for _, i := range list {
			if i.Kind == kind {
				out = append(out, i)
			}
		}
		sort.Slice(out, func(x, y int) bool { return out[x].Name < out[y].Name })
		return out
	}

	offline := pick(b.down, alertKindNode)
	for _, i := range offline {
		s := fmt.Sprintf("【掉线】中转节点 %s，已 %s没有心跳", i.Name, fmtAlertDuration(now.Sub(i.Since)))
		if i.Affected > 0 {
			s += fmt.Sprintf("，影响 %d 条规则", i.Affected)
		}
		lines = append(lines, s+repeatNote(i))
	}
	if len(offline) > 1 && len(offline) == nodesTotal {
		lines = append(lines, "（所有节点同时掉线，也可能是主控自己的网络问题）")
	}
	for _, g := range groupUnreachable(pick(b.down, alertKindProbe)) {
		lines = append(lines, "【不通】"+g.title()+"，已 "+fmtAlertDuration(now.Sub(g.since()))+"："+ruleNames(g.items)+g.via()+repeatNote(g.items...))
	}
	for _, g := range groupBy(pick(b.down, alertKindDown), func(i *alertIncident) string { return i.NodeName }) {
		lines = append(lines, fmt.Sprintf("【未运行】%s 上 %d 条规则没在正常运行：%s", g.key, len(g.items), ruleNames(g.items))+repeatNote(g.items...))
	}
	if q := pick(b.down, alertKindQuota); len(q) > 0 {
		var names []string
		for _, i := range q {
			names = append(names, fmt.Sprintf("%s（%s）", i.Name, fmtAlertBytes(i.Quota)))
		}
		lines = append(lines, "【停机】流量配额用完："+joinNames(names))
	}

	outage := func(items []*alertIncident) string {
		var d time.Duration
		for _, i := range items {
			d = max(d, i.RecoveredAt.Sub(i.Since))
		}
		return fmtAlertDuration(d)
	}
	for _, i := range pick(b.up, alertKindNode) {
		lines = append(lines, fmt.Sprintf("【恢复】中转节点 %s，掉线了 %s", i.Name, outage([]*alertIncident{i})))
	}
	for _, g := range groupUnreachable(pick(b.up, alertKindProbe)) {
		lines = append(lines, "【恢复】"+g.recovered()+"，断了 "+outage(g.items)+"："+ruleNames(g.items))
	}
	for _, g := range groupBy(pick(b.up, alertKindDown), func(i *alertIncident) string { return i.NodeName }) {
		lines = append(lines, fmt.Sprintf("【恢复】%s 上的规则重新运行，停了 %s：%s", g.key, outage(g.items), ruleNames(g.items)))
	}

	if len(lines) > alertMaxLines {
		lines = append(lines[:alertMaxLines:alertMaxLines], fmt.Sprintf("……另有 %d 项，详见面板", len(lines)-alertMaxLines))
	}
	text := []rune("转发面板\n" + strings.Join(lines, "\n"))
	if len(text) > alertMaxRunes {
		text = append(text[:alertMaxRunes:alertMaxRunes], '…')
	}
	return string(text)
}

// repeatNote 在短时间内反复出问题时说明一声，解释为什么恢复通知会晚来。
func repeatNote(items ...*alertIncident) string {
	n := 0
	for _, i := range items {
		n = max(n, i.Count)
	}
	if n < 2 {
		return ""
	}
	return fmt.Sprintf("（近期第 %d 次，稳定 %d 分钟后再通知恢复）", n, int(alertFlapStable.Minutes()))
}

type alertGroup struct {
	key    string
	byNode bool // 同一中转节点连不上多个落地
	items  []*alertIncident
}

func groupBy(items []*alertIncident, key func(*alertIncident) string) []*alertGroup {
	var out []*alertGroup
	index := map[string]*alertGroup{}
	for _, i := range items {
		k := key(i)
		if index[k] == nil {
			index[k] = &alertGroup{key: k}
			out = append(out, index[k])
		}
		index[k].items = append(index[k].items, i)
	}
	sort.Slice(out, func(x, y int) bool { return out[x].key < out[y].key })
	return out
}

func (g *alertGroup) distinct(f func(*alertIncident) string) []string {
	var out []string
	for _, i := range g.items {
		if v := f(i); !slices.Contains(out, v) {
			out = append(out, v)
		}
	}
	sort.Strings(out)
	return out
}

func (g *alertGroup) hosts() []string {
	return g.distinct(func(i *alertIncident) string { return i.Host })
}

// groupUnreachable 先按落地合并；只从同一台中转测不通的多个落地，再按中转合成一项
// （这种多半是中转的出口线路有问题）。
func groupUnreachable(items []*alertIncident) []*alertGroup {
	var out []*alertGroup
	single := map[string][]*alertIncident{}
	hostGroups := groupBy(items, func(i *alertIncident) string { return i.Host })
	perNode := map[string]int{}
	nodeOf := func(g *alertGroup) string {
		if n := g.distinct(func(i *alertIncident) string { return i.NodeName }); len(n) == 1 {
			return n[0]
		}
		return ""
	}
	for _, g := range hostGroups {
		perNode[nodeOf(g)]++
	}
	for _, g := range hostGroups {
		if n := nodeOf(g); n != "" && perNode[n] > 1 {
			single[n] = append(single[n], g.items...)
		} else {
			out = append(out, g)
		}
	}
	var names []string
	for n := range single {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		out = append(out, &alertGroup{key: n, byNode: true, items: single[n]})
	}
	return out
}

func hostLabel(h string) string {
	if strings.HasPrefix(h, "隧道出口") {
		return h
	}
	return "落地 " + h
}

func (g *alertGroup) title() string {
	if g.byNode {
		return fmt.Sprintf("中转 %s 连不上 %d 个落地（%s）", g.key, len(g.hosts()), joinNames(g.hosts()))
	}
	return hostLabel(g.key)
}

func (g *alertGroup) recovered() string {
	if g.byNode {
		return fmt.Sprintf("中转 %s 到 %d 个落地（%s）", g.key, len(g.hosts()), joinNames(g.hosts()))
	}
	return g.title()
}

func (g *alertGroup) via() string {
	if g.byNode {
		return ""
	}
	return "（从 " + joinNames(g.distinct(func(i *alertIncident) string { return i.NodeName })) + " 测）"
}

func (g *alertGroup) since() time.Time {
	t := g.items[0].Since
	for _, i := range g.items {
		if i.Since.Before(t) {
			t = i.Since
		}
	}
	return t
}

func ruleNames(items []*alertIncident) string {
	names := make([]string, len(items))
	for i, it := range items {
		names[i] = it.Name
	}
	return "规则 " + joinNames(names)
}

func joinNames(names []string) string {
	if len(names) > alertMaxNames {
		return strings.Join(names[:alertMaxNames], "、") + fmt.Sprintf(" 等 %d 个", len(names))
	}
	return strings.Join(names, "、")
}

func fmtAlertDuration(d time.Duration) string {
	m := int(d.Round(time.Minute) / time.Minute)
	switch {
	case m < 1:
		return "不到 1 分钟"
	case m < 60:
		return fmt.Sprintf("%d 分钟", m)
	case m < 24*60:
		if m%60 == 0 {
			return fmt.Sprintf("%d 小时", m/60)
		}
		return fmt.Sprintf("%d 小时 %d 分钟", m/60, m%60)
	}
	return fmt.Sprintf("%d 天 %d 小时", m/1440, m%1440/60)
}

func fmtAlertBytes(n int64) string {
	v, units := float64(n), []string{"B", "KB", "MB", "GB", "TB", "PB"}
	i := 0
	for v >= 1024 && i < len(units)-1 {
		v /= 1024
		i++
	}
	return strings.TrimSuffix(fmt.Sprintf("%.1f", v), ".0") + " " + units[i]
}

// ---------- Telegram ----------

func newTelegramClient() *http.Client {
	return &http.Client{
		Timeout: 15 * time.Second,
		// 地址里带着 Token，不跟随跳转，避免把它带到别处
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// sendTelegram 只调用 sendMessage（不拉取更新、不设 webhook），与共用同一个机器人的其他软件互不影响。
// 返回的错误不含 Token，可以记日志和展示。
func sendTelegram(client *http.Client, cfg AlertConfig, text string) (retryAfter time.Duration, err error) {
	defer func() {
		if err != nil && cfg.Token != "" {
			err = errors.New(strings.ReplaceAll(err.Error(), cfg.Token, "***"))
		}
	}()
	body, err := json.Marshal(map[string]any{"chat_id": cfg.ChatID, "text": text, "disable_web_page_preview": true})
	if err != nil {
		return 0, err
	}
	resp, err := client.Post(cfg.APIBase+"/bot"+cfg.Token+"/sendMessage", "application/json", bytes.NewReader(body))
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) { // url.Error 的文本带完整地址，只留里面的原因
			if ue.Timeout() {
				return 0, errors.New("连接 Telegram 超时，请确认主控能访问 API 地址")
			}
			err = ue.Err
		}
		return 0, fmt.Errorf("连不上 Telegram：%w", err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	var out struct {
		OK          bool   `json:"ok"`
		Description string `json:"description"`
		Parameters  struct {
			RetryAfter int `json:"retry_after"`
		} `json:"parameters"`
	}
	jsonErr := json.Unmarshal(data, &out)
	if resp.StatusCode == 200 && jsonErr == nil && out.OK {
		return 0, nil
	}
	desc := strings.ToLower(out.Description)
	switch {
	case out.Description != "" && (resp.StatusCode == 401 || resp.StatusCode == 404):
		return 0, errors.New("Bot Token 不正确或已失效")
	case strings.Contains(desc, "chat not found"):
		return 0, errors.New("找不到这个 Chat ID，请先在 Telegram 里给机器人发一条 /start")
	case resp.StatusCode == 403:
		return 0, errors.New("机器人被屏蔽、被移出群组，或还没给它发过 /start")
	case resp.StatusCode == 429:
		wait := min(time.Duration(max(out.Parameters.RetryAfter, 0))*time.Second, time.Hour)
		return wait, errors.New("Telegram 限流，稍后重试")
	case out.Description != "":
		return 0, fmt.Errorf("Telegram 返回 %d：%s", resp.StatusCode, truncateRunes(out.Description, 200))
	}
	return 0, fmt.Errorf("API 地址返回了意外的内容（HTTP %d）", resp.StatusCode)
}

func truncateRunes(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}
