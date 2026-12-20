package main

import (
	"fmt"
	"log"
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

type groupPlan struct {
	updates []*Rule // 已有成员，保留 tag/节点
	creates []*Rule // 新增节点上的成员
	deletes []*Rule // 被移出的成员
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
			plan.updates = append(plan.updates, rl)
		} else {
			plan.creates = append(plan.creates, rl)
		}
	}
	return plan, 200, ""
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

// executeGroup 依次执行更新、新增和删除；单步失败继续执行其余步骤，返回第一条错误。
func (a *API) executeGroup(plan *groupPlan, ownerID int64, oldNodes map[string]int64) (saved []*Rule, firstErr error) {
	note := func(err error) {
		if err != nil && firstErr == nil {
			firstErr = err
		}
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
