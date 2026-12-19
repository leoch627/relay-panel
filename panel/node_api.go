package main

import (
	"encoding/hex"
	"encoding/json"
	"net/http"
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
	Probe      string `json:"probe,omitempty"` //测活地址 host:port，留空按 Env 里的远端探测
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
		desired := rl.DesiredState
		if desired == "" {
			desired = "running"
		}
		payload = append(payload, nodeRulePayload{
			Tag:        rl.Tag,
			Revision:   rl.UpdatedAt.UnixMilli(),
			Desired:    desired,
			Env:        a.sd.EnvFileContent(rl),
			Quota:      rl.TrafficQuotaBytes,
			QuotaReset: rl.QuotaReset,
			Probe:      a.store.tunnelProbeAddr(rl),
		})
	}
	resp := map[string]any{
		"node_id":  node.ID,
		"interval": nodePullIntervalSec,
		"rules":    payload,
		"deleting": node.Deleting,
	}
	if !node.Deleting {
		if t := a.store.TunnelPayloadForNode(node.ID); t != nil {
			resp["tunnel"] = t
		}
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
		CleanupComplete bool                    `json:"cleanup_complete"`
		Features        []string                `json:"features"`
		TunnelFP        string                  `json:"tunnel_fingerprint"`
		Tunnels         map[string]UnitStatus   `json:"tunnels"`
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
	a.autoUpgradeNode(node, req.PanelVersion)
	if msg := []rune(req.UpgradeError); len(msg) > 300 {
		req.UpgradeError = string(msg[:300])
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
		Features:      req.Features,
		Tunnels:       req.Tunnels,
	}
	if len(req.TunnelFP) == 64 {
		if _, err := hex.DecodeString(req.TunnelFP); err == nil {
			rep.TunnelFP = strings.ToLower(req.TunnelFP)
		}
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
			"id":           n.ID,
			"name":         n.Name,
			"online":       NodeOnline(n),
			"last_seen":    isoTime(n.LastSeen),
			"rule_count":   ruleCount[n.ID],
			"deleting":     n.Deleting,
			"address":      n.Address,
			"tunnel_port":  n.TunnelPort,
			"tunnel_ready": rep.TunnelFP != "" && nodeHasFeature(n, nodeFeatureTLSTunnel),
			"report": map[string]any{
				"at":       isoTime(rep.At),
				"machine":  rep.Machine,
				"tcp_pool": rep.TCPoolVersion,
				"panel":    rep.PanelVersion,
				"statuses": statuses,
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
	if req.TunnelPort != nil && *req.TunnelPort != 0 {
		if n := a.store.GetNode(id); n != nil && n.TunnelPort != *req.TunnelPort && !nodeHasFeature(n, nodeFeatureTLSTunnel) {
			errJSON(w, 400, "该节点的客户端版本不支持 TLS 隧道，请先升级节点")
			return
		}
	}
	n, err := a.store.UpdateNode(id, req.Name, req.Address, req.TunnelPort)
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
		code := 500
		if strings.Contains(err.Error(), "隧道出口") {
			code = 409
		}
		errJSON(w, code, "删除节点失败: "+err.Error())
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
