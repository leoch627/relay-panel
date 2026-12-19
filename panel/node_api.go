package main

import (
	"encoding/json"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// 被控节点轮询配置下发周期（秒）
const nodePullIntervalSec = 5

// ---------- 被控机端点（Bearer 节点密钥认证） ----------

func (a *API) nodeAuth(r *http.Request) *Node {
	h := r.Header.Get("Authorization")
	if !strings.HasPrefix(h, "Bearer ") {
		return nil
	}
	return a.store.GetNodeByKey(strings.TrimPrefix(h, "Bearer "))
}

type nodeRulePayload struct {
	Tag        string `json:"tag"`
	Revision   int64  `json:"revision"`
	Desired    string `json:"desired"`
	Env        string `json:"env"`
	Quota      int64  `json:"quota"` //流量配额字节，0不限；节点本地执行超限停机
	QuotaReset int64  `json:"quota_reset"`
	// TLS 隧道规则：Tunnel 非空时节点先启动本机 gost 再启动 tcp_pool；
	// 出口未就绪时 Tunnel 为空、TunnelPending 给出原因，节点不启动该规则。
	Tunnel        *tunnelPayload `json:"tunnel,omitempty"`
	TunnelPending string         `json:"tunnel_pending,omitempty"`
	Probe         string         `json:"probe,omitempty"` // 节点侧测活目标 host:port，空则取 env 中的远端
}

// Equal 供 slices.Equal 比较两次拉取的规则集（含指针字段的值比较）。
func (p nodeRulePayload) Equal(o nodeRulePayload) bool {
	a, _ := json.Marshal(p)
	b, _ := json.Marshal(o)
	return string(a) == string(b)
}

// nodeRulePayloadFor 生成下发给节点的单条规则。
func (a *API) nodeRulePayloadFor(rl *Rule) nodeRulePayload {
	desired := rl.DesiredState
	if desired == "" {
		desired = "running"
	}
	p := nodeRulePayload{
		Tag:        rl.Tag,
		Revision:   rl.UpdatedAt.UnixMilli(),
		Desired:    desired,
		Env:        a.sd.EnvFileContent(rl),
		Quota:      rl.TrafficQuotaBytes,
		QuotaReset: rl.QuotaReset,
	}
	if ruleUsesTunnel(rl) {
		exit := a.store.GetNode(rl.TunnelExitID)
		p.Tunnel, p.TunnelPending = buildTunnelPayload(rl, exit)
		p.Revision = tunnelRevision(p.Revision, p.Env, p.Tunnel, p.TunnelPending)
		// 隧道规则测的是中转到出口这一段；出口未就绪时也不去测本机隧道端口
		if exit != nil && exit.Address != "" && exit.TunnelPort > 0 {
			p.Probe = net.JoinHostPort(exit.Address, strconv.Itoa(exit.TunnelPort))
		}
	}
	return p
}

// handleNodePull 被控机拉取自己的期望规则集（全量下发，被控端做差量 reconcile）。
func (a *API) handleNodePull(w http.ResponseWriter, r *http.Request) {
	node := a.nodeAuth(r)
	if node == nil {
		errJSON(w, 401, "节点密钥无效")
		return
	}
	rules := a.store.RulesOnNode(node.ID)
	if node.Deleting {
		rules = nil
	}
	payload := make([]nodeRulePayload, 0, len(rules))
	for _, rl := range rules {
		payload = append(payload, a.nodeRulePayloadFor(rl))
	}
	resp := map[string]any{
		"node_id":  node.ID,
		"interval": nodePullIntervalSec,
		"rules":    payload,
		"deleting": node.Deleting,
	}
	if node.TunnelPort > 0 && node.TunnelSecret != "" && !node.Deleting {
		resp["tunnel_server"] = tunnelServerPayload{Port: node.TunnelPort, Password: node.TunnelSecret}
	}
	// 只下发版本标签；节点自行从本机配置的仓库下载并校验，且只升不降
	if node.UpgradeTo != "" && !node.Deleting {
		resp["upgrade_to"] = node.UpgradeTo
	}
	writeJSON(w, 200, resp)
}

// handleNodeReport 被控机上报各实例状态与机器信息。
func (a *API) handleNodeReport(w http.ResponseWriter, r *http.Request) {
	node := a.nodeAuth(r)
	if node == nil {
		errJSON(w, 401, "节点密钥无效")
		return
	}
	var req struct {
		Machine         MachineInfo             `json:"machine"`
		TCPoolVersion   string                  `json:"tcp_pool_version"`
		PanelVersion    string                  `json:"panel_version"`
		Statuses        map[string]UnitStatus   `json:"statuses"`
		Stats           map[string]*RuleStats   `json:"stats"`
		Probes          map[string]*ProbeResult `json:"probes"`
		Error           string                  `json:"error"`
		UpgradeError    string                  `json:"upgrade_error"`
		TunnelCert      string                  `json:"tunnel_cert"`
		TunnelError     string                  `json:"tunnel_error"`
		CleanupComplete bool                    `json:"cleanup_complete"`
	}
	if err := readBody(r, &req); err != nil {
		errJSON(w, 400, "请求格式错误")
		return
	}
	if node.Deleting && req.CleanupComplete && len(req.Statuses) == 0 && req.Error == "" {
		if err := a.store.CompleteNodeDeletion(node.ID); err != nil {
			errJSON(w, 500, "保存清理结果失败: "+err.Error())
			return
		}
		writeJSON(w, 200, map[string]string{"ok": "1"})
		return
	}
	//节点上报的超限信息直接落到规则上（节点已在本地停机）
	for tag, st := range req.Stats {
		if st != nil && st.OverQuota {
			if rule := a.store.GetRule(tag); rule != nil && rule.NodeID == node.ID && rule.QuotaReset == st.QuotaReset {
				a.store.SetRuleOverQuota(tag, true)
			}
		}
	}
	//节点已达到目标版本：升级完成，清除标记
	if node.UpgradeTo != "" {
		target, _ := parseSemver(node.UpgradeTo)
		if got, ok := versionFromBanner(req.PanelVersion); ok && !target.newerThan(got) {
			_ = a.store.SetNodeUpgrade(node.ID, "")
		}
	}
	if msg := []rune(req.UpgradeError); len(msg) > 300 {
		req.UpgradeError = string(msg[:300])
	}
	if msg := []rune(req.TunnelError); len(msg) > 300 {
		req.TunnelError = string(msg[:300])
	}
	if len(req.TunnelCert) > 8192 || !strings.HasPrefix(req.TunnelCert, "-----BEGIN CERTIFICATE-----") {
		req.TunnelCert = ""
	}
	rep := NodeReport{
		At:            time.Now(),
		Machine:       req.Machine,
		TCPoolVersion: req.TCPoolVersion,
		PanelVersion:  req.PanelVersion,
		Statuses:      req.Statuses,
		Stats:         req.Stats,
		Probes:        req.Probes,
		Error:         req.Error,
		UpgradeError:  req.UpgradeError,
		TunnelCert:    req.TunnelCert,
		TunnelError:   req.TunnelError,
	}
	if rep.Statuses == nil {
		rep.Statuses = map[string]UnitStatus{}
	}
	data, _ := json.Marshal(&rep)
	a.store.TouchNode(node.ID, string(data))
	writeJSON(w, 200, map[string]string{"ok": "1"})
}

// ---------- 管理端点 ----------

func (a *API) handleNodesList(w http.ResponseWriter, r *http.Request) {
	u, _, ok := a.requireAuth(w, r)
	if !ok {
		return
	}
	nodes := a.store.ListNodes()
	// 普通用户只能看到自己的规则：节点上报的实例状态与转发数都按归属过滤，
	// 避免泄露其他用户的规则标签。
	ruleCount := map[int64]int{}
	visible := map[string]bool{}
	for _, rl := range a.store.ListRules(u.ID, u.IsAdmin) {
		ruleCount[rl.NodeID]++
		visible[rl.Tag] = true
	}
	out := make([]map[string]any, 0, len(nodes))
	for _, n := range nodes {
		rep := ParseNodeReport(n)
		statuses := rep.Statuses
		if !u.IsAdmin {
			statuses = map[string]UnitStatus{}
			for tag, st := range rep.Statuses {
				if visible[tag] {
					statuses[tag] = st
				}
			}
		}
		row := map[string]any{
			"id":          n.ID,
			"name":        n.Name,
			"online":      NodeOnline(n),
			"last_seen":   isoTime(n.LastSeen),
			"rule_count":  ruleCount[n.ID],
			"deleting":    n.Deleting,
			"address":     n.Address,
			"tunnel_port": n.TunnelPort,
			"report": map[string]any{
				"at":           isoTime(rep.At),
				"machine":      rep.Machine,
				"tcp_pool":     rep.TCPoolVersion,
				"panel":        rep.PanelVersion,
				"statuses":     statuses,
				"tunnel_ready": rep.TunnelCert != "",
				"tunnel_error": rep.TunnelError,
			},
		}
		if u.IsAdmin {
			row["key"] = n.Key // 密钥仅管理员可见
		}
		out = append(out, row)
	}
	writeJSON(w, 200, map[string]any{"nodes": out})
}

func isoTime(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.Format(time.RFC3339)
}

func (a *API) handleNodeCreate(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := a.requireAdmin(w, r); !ok {
		return
	}
	var req struct {
		Name string `json:"name"`
	}
	if err := readBody(r, &req); err != nil {
		errJSON(w, 400, "请求格式错误")
		return
	}
	n, err := a.store.CreateNode(req.Name)
	if err == ErrDuplicate {
		errJSON(w, 409, "节点名已存在")
		return
	}
	if err != nil {
		errJSON(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"node": map[string]any{
		"id": n.ID, "name": n.Name, "key": n.Key,
	}})
}

func (a *API) handleNodeUpdate(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := a.requireAdmin(w, r); !ok {
		return
	}
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		errJSON(w, 400, "节点 ID 不合法")
		return
	}
	var req struct {
		Name       *string `json:"name"`
		Address    *string `json:"address"`
		TunnelPort *int    `json:"tunnel_port"`
	}
	if err := readBody(r, &req); err != nil {
		errJSON(w, 400, "请求格式错误")
		return
	}
	if req.Address != nil && strings.TrimSpace(*req.Address) == "" && req.TunnelPort == nil {
		if cur := a.store.GetNode(id); cur != nil && cur.TunnelPort > 0 {
			errJSON(w, 400, "该节点开启了 TLS 隧道出口，入口地址不能为空")
			return
		}
	}
	if req.TunnelPort != nil && *req.TunnelPort > 0 {
		addr := ""
		if cur := a.store.GetNode(id); cur != nil {
			addr = cur.Address
		}
		if req.Address != nil {
			addr = strings.TrimSpace(*req.Address)
		}
		if addr == "" {
			errJSON(w, 400, "开启 TLS 隧道出口需要先填写入口地址（中转节点连接该地址）")
			return
		}
	}
	n, err := a.store.UpdateNode(id, req.Name, req.Address)
	if err == nil && req.TunnelPort != nil {
		n, err = a.store.SetNodeTunnel(id, *req.TunnelPort)
	}
	switch {
	case err == ErrNotFound:
		errJSON(w, 404, "节点不存在")
	case err == ErrDuplicate:
		errJSON(w, 409, "节点名已存在")
	case err != nil:
		errJSON(w, 400, err.Error())
	default:
		writeJSON(w, 200, map[string]any{"node": map[string]any{"id": n.ID, "name": n.Name, "address": n.Address, "tunnel_port": n.TunnelPort}})
	}
}

func (a *API) handleNodeDelete(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := a.requireAdmin(w, r); !ok {
		return
	}
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		errJSON(w, 400, "节点 ID 不合法")
		return
	}
	if a.store.GetNode(id) == nil {
		errJSON(w, 404, "节点不存在")
		return
	}
	// Keep the node credential so it can pull an empty set and acknowledge cleanup.
	n, err := a.store.BeginDeleteNode(id)
	if err != nil {
		errJSON(w, 500, "删除节点失败: "+err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"ok": "1", "rules_removed": n, "pending": true})
}

func (a *API) handleNodeRegenKey(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := a.requireAdmin(w, r); !ok {
		return
	}
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		errJSON(w, 400, "节点 ID 不合法")
		return
	}
	n, err := a.store.RegenerateNodeKey(id)
	if err == ErrNotFound {
		errJSON(w, 404, "节点不存在")
		return
	}
	if err != nil {
		errJSON(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"key": n.Key})
}
