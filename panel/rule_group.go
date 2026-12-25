package main

import (
	"fmt"
	"log"
	"maps"
	"net/http"
	"slices"
	"strconv"
)

// 规则组：同一份转发配置在多台节点（含本机）上各跑一个实例。每个实例仍是一条独立的
// Rule（独立 tag、systemd 实例、流量和配额），只是 Group 相同；创建和编辑时面板统一下发，
// 删除时可以只删一台或整组删。

// normalizeNodeIDs 去重并保持顺序。
func normalizeNodeIDs(ids []int64) []int64 {
	out := make([]int64, 0, len(ids))
	for _, id := range ids {
		if id >= 0 && !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out
}

// groupMembers 返回与 rl 同组的全部规则（含自身）；未分组时只有自身。
func (a *API) groupMembers(rl *Rule) []*Rule {
	if rl.Group == "" {
		return []*Rule{rl}
	}
	var out []*Rule
	for _, x := range a.store.ListRules(0, true) {
		if x.Group == rl.Group {
			out = append(out, x)
		}
	}
	if len(out) == 0 {
		out = []*Rule{rl}
	}
	return out
}

// memberTag 为组成员生成 tag：<base>-n<节点ID>（本机为 -local），超长时截断 base，
// 与现有或本次已分配的 tag 冲突时追加序号。
func memberTag(base string, nodeID int64, taken func(string) bool) string {
	suffix := "-local"
	if nodeID != 0 {
		suffix = "-n" + strconv.FormatInt(nodeID, 10)
	}
	for i := 0; i < 100; i++ {
		s := suffix
		if i > 0 {
			s += "-" + strconv.Itoa(i)
		}
		b := base
		if len(b)+len(s) > 32 {
			b = b[:32-len(s)]
		}
		if t := b + s; !taken(t) {
			return t
		}
	}
	return ""
}

type relabel struct {
	rule          *Rule
	group, remark string
}

type groupPlan struct {
	updates []*Rule   // 已有成员且转发配置有变化，保留 tag/节点
	relabel []relabel // 转发配置没变，只改组名或备注，不重启实例
	leave   []*Rule   // 组只剩一台时，最后一步清掉幸存成员的组名（删除其他成员成功后）
	creates []*Rule   // 新增节点上的成员
	deletes []*Rule   // 被移出的成员
	group   string    // 结果组名（只剩一台时为空）
}

// planGroup 按 req 的共享配置和目标节点集合规划组成员变化，全部校验通过才返回。
// members 为当前成员（新建时为空），base 用于生成新成员 tag，group 为结果组名。
func (a *API) planGroup(req *ruleDTO, nodeIDs []int64, members []*Rule, base, group string) (*groupPlan, int, string) {
	if len(nodeIDs) == 0 {
		return nil, 400, "至少选择一个运行节点"
	}
	byNode := map[int64]*Rule{}
	plan := &groupPlan{}
	for _, m := range members {
		if _, dup := byNode[m.NodeID]; dup || !slices.Contains(nodeIDs, m.NodeID) {
			plan.deletes = append(plan.deletes, m)
			continue
		}
		byNode[m.NodeID] = m
	}
	assigned := map[string]bool{}
	taken := func(t string) bool { return assigned[t] || a.store.GetRule(t) != nil }
	if len(nodeIDs) == 1 {
		group = ""
	}
	plan.group = group
	for _, nid := range nodeIDs {
		dto := *req
		dto.NodeID = nid
		dto.NodeIDs = nil
		dto.Advanced = cloneAdvanced(req.Advanced)
		existing := ""
		if m := byNode[nid]; m != nil {
			dto.Tag, existing = m.Tag, m.Tag
		} else {
			dto.Tag = memberTag(base, nid, taken)
			if dto.Tag == "" {
				return nil, 400, "无法为节点生成规则标签，请换一个更短的标签"
			}
		}
		assigned[dto.Tag] = true
		rl, code, msg := a.checkRule(&dto, existing)
		if rl == nil {
			return nil, code, a.nodeLabel(nid) + "：" + msg
		}
		rl.Group = group
		if m := byNode[nid]; m != nil {
			rl.OwnerID = m.OwnerID
			rl.DesiredState = m.DesiredState
			rl.OverQuota = m.OverQuota
			if group == "" && m.Group != "" {
				//退出分组放到最后：中途失败时它仍在组里，重试还能走组编辑把其他节点删掉
				rl.Group = m.Group
				plan.leave = append(plan.leave, rl)
			}
			switch {
			case !sameRuleConfig(m, rl) || !a.sd.LocalApplied(m):
				plan.updates = append(plan.updates, rl)
			case m.Group != rl.Group || m.Remark != rl.Remark:
				plan.relabel = append(plan.relabel, relabel{m, rl.Group, rl.Remark})
			}
			// 其余情况什么都没变：不动它，避免无谓重启断开现有连接
		} else {
			plan.creates = append(plan.creates, rl)
		}
	}
	return plan, 200, ""
}

// sameRuleConfig 判断两条规则的转发配置是否一致（不含 tag/节点/归属/备注/运行状态），
// 一致时不需要重启实例。
func sameRuleConfig(a, b *Rule) bool {
	return a.ListenIP == b.ListenIP && a.ListenPort == b.ListenPort && a.RemoteHost == b.RemoteHost &&
		a.EnableTCP == b.EnableTCP && a.EnableUDP == b.EnableUDP &&
		(!a.EnableTCP || a.RemoteTCPPort == b.RemoteTCPPort) && (!a.EnableUDP || a.RemoteUDPPort == b.RemoteUDPPort) && maps.Equal(a.Advanced, b.Advanced) &&
		a.RateLimitKBps == b.RateLimitKBps && a.TrafficQuotaBytes == b.TrafficQuotaBytes &&
		ruleProxyProtocol(a) == ruleProxyProtocol(b) && a.TunnelExitID == b.TunnelExitID
}

func cloneAdvanced(m map[string]int) map[string]int {
	if m == nil {
		return nil
	}
	out := make(map[string]int, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func (a *API) nodeLabel(id int64) string {
	if id == 0 {
		return "本机"
	}
	if n := a.store.GetNode(id); n != nil {
		return n.Name
	}
	return "节点 " + strconv.FormatInt(id, 10)
}

// executeGroup 依次执行更新、新增和删除，返回第一条错误。前面的更新或新增有失败时
// 不再删除被移出的成员，避免保存失败后组里反而少了节点。
func (a *API) executeGroup(plan *groupPlan, ownerID int64, oldNodes map[string]int64) (saved []*Rule, firstErr error) {
	note := func(err error) {
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	for _, x := range plan.relabel {
		rl := x.rule
		if err := a.store.SetRuleMeta(rl.Tag, rl.Group, x.group, x.remark); err != nil {
			note(fmt.Errorf("%s 保存失败: %w", rl.Tag, err))
			continue
		}
		rl.Group, rl.Remark = x.group, x.remark
		saved = append(saved, rl)
	}
	for _, rl := range plan.updates {
		if err := a.store.UpsertRule(rl); err != nil {
			note(fmt.Errorf("%s 保存失败: %w", rl.Tag, err))
			continue
		}
		if err := a.applyRule(rl, oldNodes[rl.Tag]); err != nil {
			note(fmt.Errorf("%s 已保存但应用失败: %w", rl.Tag, err))
		}
		saved = append(saved, rl)
	}
	for _, rl := range plan.creates {
		rl.OwnerID = ownerID
		if err := a.store.CreateRule(rl); err != nil {
			note(fmt.Errorf("%s 保存失败: %w", rl.Tag, err))
			continue
		}
		if err := a.applyRule(rl, rl.NodeID); err != nil {
			note(fmt.Errorf("%s 已保存但启动失败: %w", rl.Tag, err))
		}
		saved = append(saved, rl)
	}
	if firstErr != nil {
		return saved, firstErr
	}
	reload := false
	for _, rl := range plan.deletes {
		deleted, err := a.deleteRule(rl)
		note(err)
		if deleted && rl.NodeID == 0 {
			reload = true
		}
	}
	if reload {
		a.sd.DaemonReload()
	}
	if firstErr != nil {
		return saved, firstErr
	}
	for _, rl := range plan.leave {
		note(a.store.SetRuleMeta(rl.Tag, rl.Group, "", rl.Remark))
	}
	return saved, firstErr
}

// createRuleGroup 处理带多个 node_ids 的新建请求：req.Tag 作为组名，每个节点一个实例。
func (a *API) createRuleGroup(w http.ResponseWriter, u *User, req *ruleDTO, nodeIDs []int64) {
	if !tagRe.MatchString(req.Tag) {
		errJSON(w, 400, "标签只能包含字母数字下划线横杠，长度 1-32")
		return
	}
	if a.groupExists(req.Tag) {
		errJSON(w, 409, "规则组已存在: "+req.Tag)
		return
	}
	plan, code, msg := a.planGroup(req, nodeIDs, nil, req.Tag, req.Tag)
	if plan == nil {
		errJSON(w, code, msg)
		return
	}
	saved, err := a.executeGroup(plan, u.ID, nil)
	if err != nil {
		errJSON(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"rules": saved, "group": req.Tag})
}

// updateRuleGroup 处理带 node_ids 的编辑请求：共享配置同步到全组，按节点集合增删成员。
func (a *API) updateRuleGroup(w http.ResponseWriter, u *User, old *Rule, req *ruleDTO, nodeIDs []int64) {
	members := a.groupMembers(old)
	for _, m := range members {
		if !u.IsAdmin && m.OwnerID != u.ID {
			errJSON(w, 403, "只能修改自己的转发")
			return
		}
	}
	group := old.Group
	if group == "" {
		group = old.Tag
		if a.groupExists(group) {
			group = memberTag(old.Tag, 0, a.groupExists)
		}
	}
	plan, code, msg := a.planGroup(req, nodeIDs, members, group, group)
	if plan == nil {
		errJSON(w, code, msg)
		return
	}
	oldNodes := map[string]int64{}
	for _, m := range members {
		oldNodes[m.Tag] = m.NodeID
	}
	saved, err := a.executeGroup(plan, old.OwnerID, oldNodes)
	if err != nil {
		log.Printf("规则组 %s 更新部分失败: %v", group, err)
		errJSON(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"rules": saved, "group": group})
}

func (a *API) groupExists(name string) bool {
	for _, x := range a.store.ListRules(0, true) {
		if x.Group == name {
			return true
		}
	}
	return false
}

// resolveImportGroups 决定导入规则的组名：
//   - 备份里某组的 tag 在面板上已存在且都属于同一个组（恢复同一个组，哪怕当初导入时改过名）：并入那个组；
//   - 否则组名没被占用就沿用原名，被无关的组占用则改用新名字，避免把两个无关的组合并，
//     之后编辑/整组删除误伤线上规则。
func (a *API) resolveImportGroups(rules []ruleDTO) map[string]string {
	existing := map[string]bool{}
	memberOf := map[string]string{}
	for _, x := range a.store.ListRules(0, true) {
		if x.Group != "" {
			existing[x.Group] = true
			memberOf[x.Tag] = x.Group
		}
	}
	live := map[string]map[string]bool{} // 备份组 -> 其 tag 在面板上所属的组
	for _, d := range rules {
		if d.Group != "" && memberOf[d.Tag] != "" {
			if live[d.Group] == nil {
				live[d.Group] = map[string]bool{}
			}
			live[d.Group][memberOf[d.Tag]] = true
		}
	}
	out := map[string]string{"": ""}
	used := func(n string) bool { return existing[n] || slices.Contains(slices.Collect(maps.Values(out)), n) }
	for _, d := range rules {
		g := d.Group
		if _, done := out[g]; done {
			continue
		}
		if len(live[g]) == 1 {
			for name := range live[g] {
				out[g] = name
			}
			continue
		}
		if !existing[g] {
			out[g] = g
			continue
		}
		name := ""
		for i := 1; i < 100 && name == ""; i++ {
			s := "-imp" + strconv.Itoa(i)
			b := g
			if len(b)+len(s) > 32 {
				b = b[:32-len(s)]
			}
			if !used(b + s) {
				name = b + s
			}
		}
		out[g] = name // 生成失败时为空：作为独立规则导入
	}
	return out
}
