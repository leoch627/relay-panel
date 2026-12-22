package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Telegram 告警：主控每 15 秒看一遍已有的心跳、测活和实例状态，出问题发一条，恢复再发一条。
// 只读取节点本来就会上报的数据，所以节点无需升级。
//
// 设置和未结束的告警都存在状态目录的 alerts.json（0600），不写进 panel.json：旧版本不认识
// 这个文件，降级后照常运行，再升回来设置还在。
//
// 锁的顺序：Store 的锁只在 collect 里短暂持有；网络发送时不持有任何锁。

const (
	alertKindNode  = "node"  // 中转节点掉线
	alertKindProbe = "probe" // 落地不通
	alertKindQuota = "quota" // 配额用尽停机
	alertKindDown  = "down"  // 实例没在运行

	alertTick           = 15 * time.Second
	alertNodeFresh      = 30 * time.Second // 心跳在此之内算在线
	alertNodeStale      = time.Minute      // 超过此值开始算失联（到设定的分钟数才通知），其间的规则状态也不再采信
	alertMinSamples     = 3                // 规则类告警至少连续几次独立采样异常
	alertStable         = time.Minute      // 恢复后稳定多久才通知恢复
	alertFlapWindow     = time.Hour        // 恢复后这段时间内再次出问题，算反复
	alertFlapStable     = 30 * time.Minute // 反复的对象要稳定这么久才通知恢复
	alertHold           = 2 * time.Minute  // 等同一落地/节点的其他规则一起发，最多等这么久
	alertPauseGap       = 2 * time.Minute  // 两轮检查隔了这么久，说明主控自己停过，按刚启动处理
	alertCrashWindow    = 10 * time.Minute // 这段时间内自动重启满 alertCrashCount 次算反复崩溃，之后同样久没再重启才算好
	alertCrashCount     = 3
	alertRetryMin       = 15 * time.Second
	alertRetryMax       = 5 * time.Minute
	alertMinutesMax     = 120
	telegramDefaultBase = "https://api.telegram.org"
)

type AlertConfig struct {
	Token       string `json:"token"`
	ChatID      string `json:"chat_id"`
	APIBase     string `json:"api_base"`
	Node        bool   `json:"node"`
	Probe       bool   `json:"probe"`
	Quota       bool   `json:"quota"`
	Down        bool   `json:"down"`
	NodeMinutes int    `json:"node_minutes"`
	RuleMinutes int    `json:"rule_minutes"`
}

func defaultAlertConfig() AlertConfig {
	return AlertConfig{APIBase: telegramDefaultBase, Node: true, Probe: true, Quota: true, Down: true, NodeMinutes: 3, RuleMinutes: 5}
}

func (c AlertConfig) enabled() bool { return c.Token != "" && c.ChatID != "" }

func (c AlertConfig) kindOn(kind string) bool {
	switch kind {
	case alertKindNode:
		return c.Node
	case alertKindProbe:
		return c.Probe
	case alertKindQuota:
		return c.Quota
	case alertKindDown:
		return c.Down
	}
	return false
}

func (c AlertConfig) threshold(kind string) time.Duration {
	switch kind {
	case alertKindNode:
		return time.Duration(c.NodeMinutes) * time.Minute
	case alertKindQuota:
		return 0
	}
	return time.Duration(c.RuleMinutes) * time.Minute
}

// alertInfo 是消息里要用到的展示信息，每轮按当前数据刷新。
type alertInfo struct {
	Kind     string `json:"kind"`
	Name     string `json:"name"`                // 节点名或规则标签
	NodeID   int64  `json:"node_id,omitempty"`   // 规则所在节点
	NodeName string `json:"node_name,omitempty"` // 规则所在节点名，本机规则为「本机」
	Host     string `json:"host,omitempty"`      // 落地（或隧道出口）的展示名，同时用于合并
	Affected int    `json:"affected,omitempty"`  // 节点掉线影响的规则数
	Quota    int64  `json:"quota,omitempty"`
	Target   string `json:"target,omitempty"` // 测活的一侧和目标地址，改了就是另一件事
	Ref      int64  `json:"ref,omitempty"`    // 配额：对应的 quota_reset，重新开始计数后算新的一次
}

// alertIncident 是一次告警。DownSent/ClosedAt 只在 Telegram 确认收到后才写入。
type alertIncident struct {
	alertInfo
	Since       time.Time `json:"since"`        // 从什么时候开始异常
	OpenedAt    time.Time `json:"opened_at"`    // 达到通知条件的时间
	DownSent    bool      `json:"down_sent"`    // 告警已送达
	RecoveredAt time.Time `json:"recovered_at"` // 已稳定恢复，恢复的时间点
	UpReadyAt   time.Time `json:"up_ready_at"`  // 可以通知恢复的时间
	ClosedAt    time.Time `json:"closed_at"`    // 恢复通知已送达；保留一小时用于识别反复
	Count       int       `json:"count"`        // 短时间内第几次
}

func (i *alertIncident) open() bool { return i != nil && i.ClosedAt.IsZero() }

type alertDB struct {
	Config    AlertConfig               `json:"config"`
	Incidents map[string]*alertIncident `json:"incidents"`
	LastOK    time.Time                 `json:"last_ok"`
	LastError string                    `json:"last_error,omitempty"`
}

// alertObs 是内存里的连续观测，重启后重新累计，因此刚启动时不会立即告警。
type alertObs struct {
	info      alertInfo
	badSince  time.Time
	goodSince time.Time
	bad, good int
	sure      bool
	lastID    string
}

type alertSample struct {
	ok    bool
	id    string    // 与上次相同表示没有新结果；空表示每轮都算
	since time.Time // 异常起点，零值取首次看到的时间
	sure  bool      // 已经确认异常，不用再等设定的分钟数
}

// alertSnapshot：watched 里的对象才可能告警，不在其中的（已删除、停用等）直接丢弃未结束的告警；
// 在 watched 里但没有 sample 表示这一轮看不到状态，frozen 的还要重新累计。
type alertSnapshot struct {
	watched map[string]alertInfo
	samples map[string]alertSample
	frozen  map[string]bool
	nodes   int // 参与监测的节点总数
}

// alertRestarts 用自动重启次数识别反复崩溃：两次崩溃之间实例会显示 active。
type alertRestarts struct {
	count   int
	seen    time.Time   // 上次读到次数的时间
	recent  []time.Time // alertCrashWindow 内的重启
	looping time.Time   // 反复崩溃从什么时候开始，零值表示没有
}

type Alerter struct {
	store       *Store
	path        string
	client      *http.Client
	now         func() time.Time
	localStatus func(tag string) UnitStatus // nil 表示不检查本机实例（演练模式）
	localProbe  func(tag string) *ProbeResult

	mu       sync.Mutex
	db       alertDB
	obs      map[string]*alertObs
	restarts map[string]*alertRestarts // 只在检查协程里访问
	base     time.Time                 // 从这一刻开始观测：启动、启用告警或主控停顿之后
	lastTick time.Time
	nextTry  time.Time
	failures int
	nodes    int
}

func NewAlerter(store *Store, path string) *Alerter {
	al := &Alerter{
		store: store, path: path, now: time.Now, client: newTelegramClient(),
		obs: map[string]*alertObs{}, restarts: map[string]*alertRestarts{},
		db: alertDB{Config: defaultAlertConfig()},
	}
	if data, err := os.ReadFile(path); err == nil {
		db := alertDB{Config: defaultAlertConfig()}
		if err := json.Unmarshal(data, &db); err != nil {
			log.Printf("[alert] 读取 %s 失败，已另存为 .bad 并使用默认设置", path)
			_ = os.Rename(path, path+".bad")
		} else {
			al.db = db
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		log.Printf("[alert] 读取 %s 失败: %v", path, err)
	}
	if al.db.Incidents == nil {
		al.db.Incidents = map[string]*alertIncident{}
	}
	for k, inc := range al.db.Incidents {
		if inc == nil {
			delete(al.db.Incidents, k)
		}
	}
	al.base = al.now()
	return al
}

func (al *Alerter) Run() {
	t := time.NewTicker(alertTick)
	defer t.Stop()
	for range t.C {
		al.Tick()
	}
}

func (al *Alerter) saveLocked() error {
	data, err := json.MarshalIndent(&al.db, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(al.path, data, 0o600)
}

// Tick 检查一轮并在需要时发送一条合并后的消息。只由一个协程调用。
func (al *Alerter) Tick() {
	al.mu.Lock()
	cfg := al.db.Config
	base := al.base
	al.mu.Unlock()
	if !cfg.enabled() {
		return
	}
	snap := al.collect(&cfg, al.now(), base)

	al.mu.Lock()
	if al.db.Config != cfg { // 检查期间改了设置：这一轮作废
		al.mu.Unlock()
		return
	}
	now := al.now()
	before, _ := json.Marshal(al.db.Incidents)
	al.step(snap, now)
	if after, _ := json.Marshal(al.db.Incidents); string(before) != string(after) {
		if err := al.saveLocked(); err != nil {
			log.Printf("[alert] 保存告警状态失败: %v", err)
		}
	}
	batch := al.dueLocked(now)
	text := ""
	if !batch.empty() && !now.Before(al.nextTry) {
		text = batch.render(now, al.nodes)
	}
	al.mu.Unlock()
	if text == "" {
		return
	}

	retryAfter, err := sendTelegram(al.client, cfg, text)

	al.mu.Lock()
	defer al.mu.Unlock()
	if err != nil && al.db.Config != cfg {
		return // 发送途中改了设置：由新设置重发。已送达的则照常记下，避免重复
	}
	now = al.now()
	if err != nil {
		wait := min(alertRetryMin<<min(al.failures, 10), alertRetryMax)
		al.failures++
		al.nextTry = now.Add(max(wait, retryAfter))
		if al.failures == 1 || al.db.LastError != err.Error() {
			log.Printf("[alert] Telegram 通知发送失败，稍后重试: %v", err)
		}
		al.db.LastError = err.Error()
	} else {
		al.failures, al.nextTry = 0, time.Time{}
		al.db.LastError, al.db.LastOK = "", now
		for _, inc := range batch.down {
			inc.DownSent = true
		}
		for _, inc := range batch.up {
			inc.DownSent, inc.ClosedAt = true, now
		}
	}
	if err := al.saveLocked(); err != nil {
		log.Printf("[alert] 保存告警状态失败: %v", err)
	}
}

// collect 读取当前状态。不持有 al.mu；Store 的锁只在取快照时短暂持有。
func (al *Alerter) collect(cfg *AlertConfig, now, base time.Time) *alertSnapshot {
	snap := &alertSnapshot{watched: map[string]alertInfo{}, samples: map[string]alertSample{}, frozen: map[string]bool{}}
	type nodeView struct {
		*Node
		rep   *NodeReport
		stale bool
	}
	nodes := map[int64]*nodeView{}
	for _, n := range al.store.ListNodes() {
		nodes[n.ID] = &nodeView{Node: n, rep: ParseNodeReport(n), stale: now.Sub(n.LastSeen) >= alertNodeStale}
	}
	rules := al.store.ListRules(0, true)
	affected := map[int64]int{}
	for _, r := range rules {
		if r.DesiredState == "stopped" || r.OverQuota {
			continue
		}
		affected[r.NodeID]++
		if r.TunnelExitID != 0 {
			affected[r.TunnelExitID]++
		}
	}
	for _, n := range nodes {
		// 从未连上过的是还没装好的新节点，不算掉线
		if !cfg.Node || n.Deleting || n.LastSeen.IsZero() {
			continue
		}
		key := alertKindNode + ":" + strconv.FormatInt(n.ID, 10)
		snap.nodes++
		snap.watched[key] = alertInfo{Kind: alertKindNode, Name: n.Name, NodeID: n.ID, Affected: affected[n.ID]}
		switch {
		case now.Sub(n.LastSeen) < alertNodeFresh:
			snap.samples[key] = alertSample{ok: true}
		case n.stale:
			since := n.LastSeen
			if since.Before(base) {
				since = base // 主控刚启动：给节点留出重新连上来的时间
			}
			snap.samples[key] = alertSample{since: since}
		}
	}

	seen := map[string]bool{}
	for _, r := range rules {
		if r.DesiredState == "stopped" {
			continue
		}
		info := alertInfo{Name: r.Tag, NodeID: r.NodeID, NodeName: "本机", Host: strings.ToLower(r.RemoteHost)}
		var node *nodeView
		if r.NodeID != 0 {
			if node = nodes[r.NodeID]; node == nil || node.Deleting {
				continue
			}
			info.NodeName = node.Name
		}
		if r.OverQuota {
			if cfg.Quota {
				info.Kind, info.Quota, info.Ref = alertKindQuota, r.TrafficQuotaBytes, r.QuotaReset
				snap.watched[alertKindQuota+":"+r.Tag] = info
				snap.samples[alertKindQuota+":"+r.Tag] = alertSample{}
			}
			continue
		}
		var exit *nodeView
		if r.TunnelExitID != 0 {
			if exit = nodes[r.TunnelExitID]; exit != nil {
				info.Host = "隧道出口 " + exit.Name
			}
		}
		stale := node != nil && node.stale

		if cfg.Down {
			key := alertKindDown + ":" + r.Tag
			i := info
			i.Kind = alertKindDown
			snap.watched[key] = i
			seen[r.Tag] = true
			var st UnitStatus
			switch {
			case stale:
				snap.frozen[key] = true
			case node != nil:
				st = node.rep.Statuses[r.Tag]
			case al.localStatus != nil:
				st = al.localStatus(r.Tag)
			}
			if ok, known := al.instanceOK(r.Tag, st, now); known && !stale {
				// 隧道规则还要看中转端的隧道进程；出口证书未就绪时没有这个进程，不算异常
				if ok && r.TunnelExitID != 0 && node != nil {
					if ts, has := node.rep.Tunnels[tunnelClientName(r.Tag)]; has && unitDown(ts.Active) {
						ok = false
					}
				}
				id := ""
				if node != nil {
					id = node.rep.At.Format(time.RFC3339Nano)
				}
				sample := alertSample{ok: ok, id: id}
				if rs := al.restarts[r.Tag]; !ok && rs != nil {
					sample.since, sample.sure = rs.looping, !rs.looping.IsZero()
				}
				snap.samples[key] = sample
			}
		}

		// UDP-only 的测活只是参考，不告警
		if host, port, soft, ok := ruleProbeTarget(r); cfg.Probe && ok && !soft {
			key := alertKindProbe + ":" + r.Tag
			i := info
			i.Kind = alertKindProbe
			i.Target = fmt.Sprintf("%d>%d>%s:%d", r.NodeID, r.TunnelExitID, strings.ToLower(host), port)
			snap.watched[key] = i
			var p *ProbeResult
			switch {
			// 出口节点掉线已经单独通知过，不再为经过它的规则另发
			case stale, cfg.Node && exit != nil && exit.stale:
				snap.frozen[key] = true
			case node != nil:
				p = node.rep.Probes[r.Tag] // 只认节点侧测活，主控到落地的线路不代表用户流量
			case al.localProbe != nil:
				p = al.localProbe(r.Tag)
			}
			if p != nil && !p.Soft {
				snap.samples[key] = alertSample{ok: p.Ok, id: p.At}
			}
		}
	}
	for tag := range al.restarts {
		if !seen[tag] {
			delete(al.restarts, tag)
		}
	}
	return snap
}

func unitDown(active string) bool {
	return active != "" && active != "unknown" && active != "active"
}

// instanceOK 判断实例是否正常。刚自动重启过、或者一直在反复重启，都算异常，
// 即使这一刻显示 active。
func (al *Alerter) instanceOK(tag string, st UnitStatus, now time.Time) (ok, known bool) {
	if st.Active == "" || st.Active == "unknown" {
		return false, false
	}
	n, err := strconv.Atoi(st.Restarts)
	if err != nil {
		return !unitDown(st.Active), true
	}
	rs := al.restarts[tag]
	// 第一次看到、手动重启后计数归零，或太久没看到（不知道这期间的重启隔了多久）：从现在的次数算起
	if rs == nil || n < rs.count || now.Sub(rs.seen) > alertCrashWindow {
		rs = &alertRestarts{count: n}
		al.restarts[tag] = rs
	}
	rs.seen = now
	restarted := n > rs.count
	if restarted {
		// 两轮之间可能重启了不止一次
		for range min(n-rs.count, alertCrashCount) {
			rs.recent = append(rs.recent, now)
		}
		rs.count = n
	}
	for len(rs.recent) > 0 && now.Sub(rs.recent[0]) > alertCrashWindow {
		rs.recent = rs.recent[1:]
	}
	if len(rs.recent) == 0 {
		rs.looping = time.Time{}
	} else if rs.looping.IsZero() && len(rs.recent) >= alertCrashCount {
		rs.looping = rs.recent[0]
	}
	return !unitDown(st.Active) && !restarted && rs.looping.IsZero(), true
}

// step 用一轮快照推进各对象的观测与告警状态。
func (al *Alerter) step(snap *alertSnapshot, now time.Time) {
	if !al.lastTick.IsZero() && now.Sub(al.lastTick) > alertPauseGap {
		// 主控自己停顿过（例如虚拟机挂起），心跳过期不能说明节点掉线；本轮快照作废
		al.base, al.lastTick, al.obs = now, now, map[string]*alertObs{}
		return
	}
	al.lastTick, al.nodes = now, snap.nodes

	for key, o := range al.obs {
		if info, ok := snap.watched[key]; !ok || snap.frozen[key] {
			delete(al.obs, key)
		} else if o.info.Target != info.Target {
			al.obs[key] = &alertObs{lastID: o.lastID} // 换了目标：重新累计，旧目标的那次结果也不算
		}
	}
	for key, inc := range al.db.Incidents {
		info, ok := snap.watched[key]
		if !ok || inc.Ref != info.Ref || inc.Target != info.Target || (!inc.open() && al.forgetLocked(key, inc, now)) {
			delete(al.db.Incidents, key)
			continue
		}
		if snap.frozen[key] {
			// 恢复还没通知，节点又看不到了：等它回来重新确认
			inc.RecoveredAt, inc.UpReadyAt = time.Time{}, time.Time{}
		}
		if inc.open() {
			affected := inc.Affected
			inc.alertInfo = info
			inc.Affected = max(affected, info.Affected)
		}
	}

	for key, s := range snap.samples {
		o := al.obs[key]
		if o == nil {
			o = &alertObs{}
			al.obs[key] = o
		}
		o.info, o.sure = snap.watched[key], s.sure
		if fresh := s.id == "" || s.id != o.lastID; fresh {
			o.lastID = s.id
			if s.ok {
				if o.good == 0 {
					o.goodSince = now
				}
				o.good, o.bad = o.good+1, 0
			} else {
				if o.bad == 0 {
					o.badSince = now
				}
				o.bad, o.good = o.bad+1, 0
			}
		}
		if !s.since.IsZero() {
			o.badSince = s.since
		}
		al.advance(key, o, now)
	}
}

// forgetLocked 报告已结束的告警是否过了识别反复的时间。窗口内开始、还没到通知条件的异常也算反复。
func (al *Alerter) forgetLocked(key string, inc *alertIncident, now time.Time) bool {
	if now.Sub(inc.ClosedAt) <= alertFlapWindow {
		return false
	}
	o := al.obs[key]
	return o == nil || o.bad == 0 || o.badSince.Sub(inc.ClosedAt) > alertFlapWindow
}

func (al *Alerter) advance(key string, o *alertObs, now time.Time) {
	inc := al.db.Incidents[key]
	kind := o.info.Kind
	if o.bad > 0 {
		if inc.open() {
			// 恢复通知还没发出就又坏了：当作一直没恢复
			inc.RecoveredAt, inc.UpReadyAt = time.Time{}, time.Time{}
			return
		}
		need := alertMinSamples
		if kind == alertKindNode || kind == alertKindQuota {
			need = 1
		}
		if !o.sure && (o.bad < need || now.Sub(o.badSince) < al.db.Config.threshold(kind)) {
			return
		}
		count := 1
		if inc != nil {
			count = inc.Count + 1
		}
		al.db.Incidents[key] = &alertIncident{alertInfo: o.info, Since: o.badSince, OpenedAt: now, Count: count}
		return
	}
	if !inc.open() || !inc.RecoveredAt.IsZero() || kind == alertKindQuota {
		return
	}
	stable := alertStable
	if inc.Count > 1 {
		stable = alertFlapStable
	}
	if o.good >= 2 && now.Sub(o.goodSince) >= stable {
		inc.RecoveredAt, inc.UpReadyAt = o.goodSince, now
	}
}

// dueLocked 挑出现在该发的告警和恢复。同一落地或节点的规则测活时间错开，
// 还有相关规则没定下来时最多等两分钟，尽量合成一条；节点掉线和配额停机不等。
func (al *Alerter) dueLocked(now time.Time) *alertBatch {
	all, urgent := &alertBatch{}, &alertBatch{}
	var ready []*alertIncident // 规则类告警，需要等相关规则一起发的
	waited := false
	for key, inc := range al.db.Incidents {
		if !inc.open() {
			continue
		}
		isUrgent := inc.Kind == alertKindNode || inc.Kind == alertKindQuota
		at := inc.OpenedAt
		if !inc.RecoveredAt.IsZero() {
			all.up = append(all.up, inc) // 告警没发出去就恢复了的，只发这一条
			if isUrgent {
				urgent.up = append(urgent.up, inc)
			}
			at = inc.UpReadyAt
		} else if o := al.obs[key]; !inc.DownSent && o != nil && o.bad > 0 {
			all.down = append(all.down, inc) // 正在恢复的先不发，等结果
			if isUrgent {
				urgent.down = append(urgent.down, inc)
			}
		} else {
			continue
		}
		if !isUrgent {
			ready = append(ready, inc)
			waited = waited || now.Sub(at) >= alertHold
		}
	}
	if waited || !al.unsettledLocked(ready, len(all.up) > len(urgent.up)) {
		return all
	}
	return urgent
}

// unsettledLocked 报告与 ready 同落地或同节点的规则里，是否还有快要告警或尚未恢复的。
func (al *Alerter) unsettledLocked(ready []*alertIncident, recovering bool) bool {
	related := func(i alertInfo) bool {
		for _, r := range ready {
			if r.Kind == i.Kind && (r.Host == i.Host || r.NodeID == i.NodeID) {
				return true
			}
		}
		return false
	}
	for key, o := range al.obs {
		if o.bad > 0 && !al.db.Incidents[key].open() && related(o.info) {
			return true
		}
	}
	if recovering {
		for _, inc := range al.db.Incidents {
			if inc.open() && inc.DownSent && inc.RecoveredAt.IsZero() && related(inc.alertInfo) {
				return true
			}
		}
	}
	return false
}

// ---------- 设置 ----------

var (
	telegramTokenRe = regexp.MustCompile(`^[0-9]{3,20}:[A-Za-z0-9_-]{20,100}$`)
	telegramChatRe  = regexp.MustCompile(`^(-?[0-9]{1,20}|@[A-Za-z][A-Za-z0-9_]{3,63})$`)
)

func (al *Alerter) Config() AlertConfig {
	al.mu.Lock()
	defer al.mu.Unlock()
	return al.db.Config
}

type alertConfigDTO struct {
	Token       string `json:"token"`       // 留空表示不改
	ClearToken  bool   `json:"clear_token"` // 清除 Token 并关闭通知
	ChatID      string `json:"chat_id"`
	APIBase     string `json:"api_base"`
	Node        bool   `json:"node"`
	Probe       bool   `json:"probe"`
	Quota       bool   `json:"quota"`
	Down        bool   `json:"down"`
	NodeMinutes int    `json:"node_minutes"`
	RuleMinutes int    `json:"rule_minutes"`
}

func normalizeAPIBase(s string) (string, bool) {
	s = strings.TrimRight(strings.TrimSpace(s), "/")
	if s == "" {
		return telegramDefaultBase, true
	}
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil ||
		strings.ContainsAny(s, "?# \t\r\n") {
		return "", false
	}
	if u.Scheme == "http" && !privateHost(u.Hostname()) {
		return "", false // Token 在网址里，不能明文经过公网
	}
	return s, true
}

// privateHost：本机、内网地址，或没有点的主机名（如 docker 服务名）。
func privateHost(host string) bool {
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast()
	}
	return !strings.Contains(host, ".")
}

// UpdateConfig 校验并保存设置。返回的错误可以直接给用户看；internal 为 true 表示写盘失败。
func (al *Alerter) UpdateConfig(d alertConfigDTO) (internal bool, err error) {
	next := AlertConfig{ChatID: strings.TrimSpace(d.ChatID), Node: d.Node, Probe: d.Probe, Quota: d.Quota, Down: d.Down,
		NodeMinutes: d.NodeMinutes, RuleMinutes: d.RuleMinutes}
	token := strings.TrimSpace(d.Token)
	if token != "" && !telegramTokenRe.MatchString(token) {
		return false, errors.New("Bot Token 格式不对，应类似 123456789:AAE…（在 @BotFather 里复制）")
	}
	if next.ChatID != "" && !telegramChatRe.MatchString(next.ChatID) {
		return false, errors.New("Chat ID 应为数字（群组以 - 开头）或 @频道名")
	}
	base, ok := normalizeAPIBase(d.APIBase)
	if !ok {
		return false, errors.New("API 地址应以 https:// 开头，不带参数（http:// 只能用于本机或内网）")
	}
	next.APIBase = base
	for _, m := range []int{next.NodeMinutes, next.RuleMinutes} {
		if m < 1 || m > alertMinutesMax {
			return false, fmt.Errorf("分钟数需在 1-%d 之间", alertMinutesMax)
		}
	}

	al.mu.Lock()
	defer al.mu.Unlock()
	old := al.db
	next.Token = old.Config.Token
	if d.ClearToken {
		next.Token = ""
	}
	if token != "" {
		next.Token = token
	} else if next.Token != "" && next.APIBase != old.Config.APIBase {
		// Token 只写不读；若允许只换地址，改成自己的服务器就能把已存的 Token 骗出来
		return false, errors.New("更换 API 地址时需要重新填写 Bot Token")
	}
	al.db.Config = next
	al.db.LastError = ""
	al.db.Incidents = map[string]*alertIncident{}
	for k, inc := range old.Incidents {
		if next.enabled() && next.kindOn(inc.Kind) {
			al.db.Incidents[k] = inc
		}
	}
	if err := al.saveLocked(); err != nil {
		al.db = old
		return true, fmt.Errorf("保存失败: %w", err)
	}
	turnedOn := next.enabled() && !old.Config.enabled()
	for _, k := range []string{alertKindNode, alertKindProbe, alertKindQuota, alertKindDown} {
		turnedOn = turnedOn || next.kindOn(k) && !old.Config.kindOn(k)
	}
	if turnedOn {
		al.base, al.obs, al.lastTick = al.now(), map[string]*alertObs{}, time.Time{}
	}
	al.failures, al.nextTry = 0, time.Time{}
	return false, nil
}

func (al *Alerter) view() map[string]any {
	al.mu.Lock()
	defer al.mu.Unlock()
	c := al.db.Config
	hint := ""
	if id, _, ok := strings.Cut(c.Token, ":"); ok {
		hint = id + ":••••••" // 冒号前是公开的机器人 ID
	}
	return map[string]any{
		"enabled": c.enabled(), "token_set": c.Token != "", "token_hint": hint,
		"chat_id": c.ChatID, "api_base": c.APIBase,
		"node": c.Node, "probe": c.Probe, "quota": c.Quota, "down": c.Down,
		"node_minutes": c.NodeMinutes, "rule_minutes": c.RuleMinutes,
		"last_ok": isoTime(al.db.LastOK), "last_error": al.db.LastError,
	}
}

// ---------- 接口（仅管理员） ----------

func (a *API) requireAlerter(w http.ResponseWriter, r *http.Request) bool {
	if _, _, ok := a.requireAdmin(w, r); !ok {
		return false
	}
	if a.alerter == nil {
		errJSON(w, 503, "通知未启用")
		return false
	}
	return true
}

func (a *API) handleAlertsGet(w http.ResponseWriter, r *http.Request) {
	if a.requireAlerter(w, r) {
		writeJSON(w, 200, a.alerter.view())
	}
}

func (a *API) handleAlertsUpdate(w http.ResponseWriter, r *http.Request) {
	if !a.requireAlerter(w, r) {
		return
	}
	var req alertConfigDTO
	if err := readBody(r, &req); err != nil {
		errJSON(w, 400, "请求格式错误")
		return
	}
	if internal, err := a.alerter.UpdateConfig(req); err != nil {
		code := 400
		if internal {
			code = 500
		}
		errJSON(w, code, err.Error())
		return
	}
	writeJSON(w, 200, a.alerter.view())
}

func (a *API) handleAlertsTest(w http.ResponseWriter, r *http.Request) {
	if !a.requireAlerter(w, r) {
		return
	}
	cfg := a.alerter.Config()
	if !cfg.enabled() {
		errJSON(w, 400, "请先填写并保存 Bot Token 和 Chat ID")
		return
	}
	if _, err := sendTelegram(a.alerter.client, cfg, "转发面板\n测试消息：通知已接通。"); err != nil {
		errJSON(w, 400, "发送失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]string{"ok": "1"})
}
