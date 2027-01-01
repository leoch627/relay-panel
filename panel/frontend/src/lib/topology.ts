import type { Rule } from "@/api";
import { ruleDestinations } from "./ruleDestinations";
import { groupIndex, issueReason, summarizeGroup, type GroupSummary } from "./ruleGroups";
import { hasIssue, probeView, ruleState } from "./ruleState";

// 拓扑页的数据整理：规则组合并成一行，成员节点相同的组放进同一个框

export type EdgeKind = "run" | "stop" | "fail" | "soft";

/** 规则标签在不同节点上可能相同，用 节点/标签 作键 */
export const ruleKey = (r: Rule) => `${r.node_id}/${r.tag}`;

export function edgeKind(r: Rule): EdgeKind {
  if (hasIssue(r)) return "fail";
  if (ruleState(r).group === "stopped") return "stop";
  return r.probe && !r.probe.ok ? "soft" : "run";
}

/** 取最差的成员；全部停止才算停止 */
export function worstKind(rules: Rule[]): EdgeKind {
  const kinds = new Set(rules.map(edgeKind));
  return (["fail", "soft", "run"] as const).find((k) => kinds.has(k)) || "stop";
}

export interface TopoNode { id: number; name: string; online: boolean }
export interface TopoBox { id: string; label: string; nodes: TopoNode[]; offline: TopoNode[]; groups: GroupSummary[]; rules: Rule[] }
export interface TopoEdge { to: string; kind: EdgeKind; rules: Rule[] }
export interface TopoRow { id: string; rules: Rule[]; kind: EdgeKind; edges: TopoEdge[]; group?: GroupSummary; child?: boolean; expanded?: boolean }
export interface Remote { key: string; host: string; port: number; protocols: string[] }

const natural = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** 连续编号的节点名缩写：HK-ali-1 … HK-ali-7 → HK-ali-1…7 */
export function shortNames(names: string[]) {
  const out: string[] = [];
  const parts = [...names].sort(natural.compare).map((name) => ({ name, m: /^(.*?)(\d+)$/.exec(name) }));
  for (let i = 0; i < parts.length;) {
    let j = i;
    while (parts[j].m && parts[j + 1]?.m && parts[j + 1].m![1] === parts[j].m![1] && +parts[j + 1].m![2] === +parts[j].m![2] + 1) j++;
    if (j - i >= 2) out.push(`${parts[i].name}…${parts[j].m![2]}`);
    else out.push(...parts.slice(i, j + 1).map((p) => p.name));
    i = j + 1;
  }
  return out.join(", ");
}

const nodesOf = (rules: Rule[]) => {
  const m = new Map<number, TopoNode>();
  // 节点 0 是主控本机，没有离线状态
  for (const r of rules) m.set(r.node_id, { id: r.node_id, name: r.node_name, online: r.node_id === 0 || r.status?.active !== "node-offline" });
  return [...m.values()].sort((a, b) => natural.compare(a.name, b.name) || a.id - b.id);
};

const makeBox = (id: string, all: Rule[], groups: GroupSummary[], rules: Rule[]): TopoBox => {
  const nodes = nodesOf(all);
  return { id, nodes, groups, rules, label: shortNames(nodes.map((n) => n.name)), offline: nodes.filter((n) => !n.online) };
};

/** 组框在前，单条规则按节点排在后面；落地按连线出现的顺序排，减少交叉 */
export function buildTopology(rules: Rule[]) {
  const index = groupIndex(rules);
  const clusters = new Map<string, GroupSummary[]>();
  for (const [name, members] of index) {
    const id = `cluster:${[...new Set(members.map((r) => r.node_id))].sort((a, b) => a - b).join(",")}`;
    clusters.set(id, [...(clusters.get(id) || []), summarizeGroup(name, members)]);
  }
  const single = new Map<number, Rule[]>();
  for (const r of rules) if (!r.group || !index.has(r.group)) single.set(r.node_id, [...(single.get(r.node_id) || []), r]);
  const boxes = [
    ...[...clusters].map(([id, groups]) => makeBox(id, groups.flatMap((g) => g.members), groups.sort((a, b) => natural.compare(a.name, b.name)), [])),
    ...[...single].sort(([a], [b]) => a - b).map(([id, own]) => makeBox(`node:${id}`, own, [], own)),
  ];
  const remotes = new Map<string, Remote>();
  for (const r of boxes.flatMap((b) => [...b.groups.flatMap((g) => g.members), ...b.rules])) {
    for (const d of ruleDestinations(r)) {
      const ex = remotes.get(d.key);
      if (ex) ex.protocols = [...new Set([...ex.protocols, ...d.protocols])];
      else remotes.set(d.key, { ...d });
    }
  }
  return { boxes, remotes: [...remotes.values()], groups: index.size, nodes: new Set(rules.map((r) => r.node_id)).size };
}

/** 每个目标一条线，颜色只看走这条线的成员 */
function edgesOf(rules: Rule[]): TopoEdge[] {
  const m = new Map<string, Rule[]>();
  for (const r of rules) for (const d of ruleDestinations(r)) m.set(d.key, [...(m.get(d.key) || []), r]);
  return [...m].map(([to, via]) => ({ to, rules: via, kind: worstKind(via) }));
}

/** 展开的组自己不连线，由下面的节点行各连各的 */
export function boxRows(box: TopoBox, expanded: Set<string>): TopoRow[] {
  const one = (r: Rule, child?: boolean): TopoRow => ({ id: ruleKey(r), rules: [r], kind: edgeKind(r), edges: edgesOf([r]), child });
  const order = new Map(box.nodes.map((n, i) => [n.id, i]));
  return [
    ...box.groups.flatMap((group) => {
      const open = expanded.has(group.name);
      const row: TopoRow = { id: `group:${group.name}`, rules: group.members, kind: worstKind(group.members), edges: open ? [] : edgesOf(group.members), group, expanded: open };
      return open ? [row, ...[...group.members].sort((a, b) => order.get(a.node_id)! - order.get(b.node_id)!).map((r) => one(r, true))] : [row];
    }),
    ...box.rules.map((r) => one(r)),
  ];
}

const softs = (g: GroupSummary) => g.members.filter((r) => edgeKind(r) === "soft");

/** 组行右侧的状态；UDP 无响应不算异常，但要标出来 */
export const groupStatus = (g: GroupSummary) => g.label || (softs(g).length ? `${softs(g).length}/${g.members.length} 无响应` : g.rtt);

export const groupDetail = (g: GroupSummary) =>
  [g.detail, ...softs(g).filter((r) => ruleState(r).tone === "success").map((r) => `${r.node_name}: UDP ${probeView(r)!.label}`)].filter(Boolean).join("\n");

/** 单条规则的异常文字；隧道断开时探测可能仍然正常，不能只看延迟 */
export function ruleStatus(r: Rule) {
  const st = ruleState(r), pv = probeView(r);
  if (st.group !== "running") return st.label;
  return hasIssue(r) && (!pv || r.probe!.ok) ? issueReason(r) : pv?.label || "";
}

export interface Failure { id: string; rules: Rule[]; group?: string }

/** 同组同一个错误合并成一行；组里只有一条是这个错误时仍按单条显示 */
export function mergeFailures(failed: Rule[], rules: Rule[]): Failure[] {
  const index = groupIndex(rules), m = new Map<string, Rule[]>();
  for (const r of failed) {
    const id = r.group && index.has(r.group) ? JSON.stringify([r.group, !!r.probe?.soft, r.probe?.err || ""]) : ruleKey(r);
    m.set(id, [...(m.get(id) || []), r]);
  }
  return [...m].map(([id, own]) => ({ id, rules: own, group: own.length > 1 ? own[0].group : undefined }));
}
