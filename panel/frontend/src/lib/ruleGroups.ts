import type { Rule } from "@/api";
import type { SortDir } from "./ruleForm";
import { hasIssue, isHalted, probeReason, probeView, ruleState, type Tone } from "./ruleState";
import { fmtListen, fmtTarget } from "./ruleEdit";
import { sortRuleRows, type RuleSortKey } from "./ruleTable";

// 规则组在列表和拓扑里合并成一行；组内每个节点仍是一条独立的规则

/** 组内各节点的汇总。members 是全组，不受筛选影响 */
export interface GroupSummary {
  name: string; members: Rule[]; issues: Rule[]; stopped: number;
  tone: Tone;
  /** 需要提醒的状态，如 "2/7 异常"；全部正常时为空 */
  label: string;
  /** 逐个列出异常节点和原因，用作悬停提示 */
  detail: string;
  /** 正常节点的延迟范围，如 "12-38 ms" */
  rtt: string;
  rttTone: Tone;
  up: number; down: number; conns: number; udp: number;
  /** 组内配置不一致的字段（导入或中途保存失败才会出现） */
  mixed: Set<"listen" | "target" | "proto" | "proxy" | "limit" | "quota">;
}

/** 列表里的一行：单条规则，或一个规则组。组行的 rule 是代表成员，编辑它会同步整组 */
export interface RuleRow { id: string; rule: Rule; tags: string[]; group?: GroupSummary; child?: boolean }

// 标签只允许字母、数字、下划线和横杠，带冒号的 id 不会和标签撞上
export const groupRowId = (name: string) => `group:${name}`;

const byTag = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const sum = (rules: Rule[], f: (r: Rule) => number | undefined) => rules.reduce((n, r) => n + (f(r) || 0), 0);

/** 异常原因：状态异常取状态名，探测失败取错误最后一段，否则是隧道断开 */
export function issueReason(r: Rule) {
  const st = ruleState(r);
  if (st.group !== "running") return st.label;
  if (r.probe && !r.probe.ok && !r.probe.soft) return probeReason(r.probe.err) || probeView(r)!.label;
  return r.tunnel?.active === "inactive" ? "隧道断开" : st.label;
}

export function summarizeGroup(name: string, all: Rule[]): GroupSummary {
  const members = [...all].sort((a, b) => byTag.compare(a.tag, b.tag)), n = members.length;
  const issues = members.filter(hasIssue);
  const stopped = members.filter((r) => ruleState(r).group === "stopped").length;
  const waiting = members.filter((r) => ruleState(r).group === "running" && ruleState(r).tone !== "success").length;
  const ms = members.filter((r) => r.probe?.ok && !isHalted(r)).map((r) => r.probe!.ms);
  const lo = Math.min(...ms), hi = Math.max(...ms);
  const differs = (f: (r: Rule) => unknown) => new Set(members.map(f)).size > 1;
  const mixed: GroupSummary["mixed"] = new Set();
  if (differs(fmtListen)) mixed.add("listen");
  if (differs(fmtTarget)) mixed.add("target");
  if (differs((r) => `${r.enable_tcp}/${r.enable_udp}`)) mixed.add("proto");
  if (differs((r) => r.proxy_protocol || 0)) mixed.add("proxy");
  if (differs((r) => r.rate_limit_kbps)) mixed.add("limit");
  if (differs((r) => r.traffic_quota_bytes)) mixed.add("quota");
  const label = issues.length ? `${issues.length}/${n} 异常` : stopped === n ? "已停止" : stopped ? `${stopped}/${n} 停止` : waiting ? `${waiting}/${n} 等待` : "";
  return {
    name, members, issues, stopped, label, mixed,
    tone: issues.length ? "destructive" : stopped === n ? "secondary" : stopped || waiting ? "warning" : "success",
    detail: members.filter((r) => hasIssue(r) || ruleState(r).tone !== "success").map((r) => `${r.node_name}: ${issueReason(r)}`).join("\n"),
    rtt: ms.length ? (lo === hi ? `${lo} ms` : `${lo}-${hi} ms`) : "",
    rttTone: !ms.length ? "secondary" : hi <= 150 ? "success" : hi <= 300 ? "warning" : "destructive",
    up: sum(members, (r) => r.stats?.up), down: sum(members, (r) => r.stats?.down),
    conns: sum(members, (r) => r.stats?.conns), udp: sum(members, (r) => r.stats?.udp),
  };
}

/** 两个及以上成员的组 → 成员 */
export function groupIndex(rules: Rule[]): Map<string, Rule[]> {
  const m = new Map<string, Rule[]>();
  for (const r of rules) if (r.group) m.set(r.group, [...(m.get(r.group) || []), r]);
  for (const [k, v] of m) if (v.length < 2) m.delete(k);
  return m;
}

// 组行参与排序时用的合成规则：流量和连接数取合计，有异常时按异常成员排
function sortProxy(s: GroupSummary): Rule {
  const r = s.issues[0] || s.members.find((m) => !isHalted(m)) || s.members[0];
  return { ...r, tag: s.name, stats: { ...r.stats, up: s.up, down: s.down, conns: s.conns, udp: s.udp } };
}

/**
 * 把筛选后的规则合并成行。matched 里同组只剩一条时直接显示那条规则（按标签或节点搜索时不用再点开）；
 * 展开的组后面跟着符合筛选的成员。
 */
export function buildRuleRows(matched: Rule[], rules: Rule[], expanded: Set<string>, key: RuleSortKey | null, dir: SortDir): RuleRow[] {
  const groups = groupIndex(rules), hits = groupIndex(matched);
  const tops = new Map<Rule, RuleRow>();
  const seen = new Set<string>();
  for (const r of matched) {
    const own = r.group ? hits.get(r.group) : undefined;
    if (!own) { tops.set(r, { id: r.tag, rule: r, tags: [r.tag] }); continue; }
    if (seen.has(r.group!)) continue;
    seen.add(r.group!);
    const group = summarizeGroup(r.group!, groups.get(r.group!)!);
    tops.set(sortProxy(group), { id: groupRowId(group.name), rule: group.members[0], tags: own.map((x) => x.tag), group });
  }
  return sortRuleRows([...tops.keys()], key, dir).flatMap((k) => {
    const row = tops.get(k)!;
    if (!row.group || !expanded.has(row.id)) return [row];
    const own = [...hits.get(row.group.name)!].sort((a, b) => byTag.compare(a.tag, b.tag));
    return [row, ...sortRuleRows(own, key, dir).map((rule) => ({ id: rule.tag, rule, tags: [rule.tag], child: true }))];
  });
}

/** 行内编辑期间保持行的顺序和范围不变，只换成最新数据 */
export function refreshRows(frozen: RuleRow[], rules: Rule[]): RuleRow[] {
  const m = new Map(rules.map((r) => [r.tag, r])), groups = groupIndex(rules);
  return frozen.flatMap((row) => {
    const rule = m.get(row.rule.tag);
    if (!rule) return [];
    const all = row.group && groups.get(row.group.name);
    return [{ ...row, rule, group: all ? summarizeGroup(row.group!.name, all) : undefined }];
  });
}
