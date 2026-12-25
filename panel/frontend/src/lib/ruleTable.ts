import type { Rule } from "@/api";
import type { SortDir } from "./ruleForm";
import { hasIssue, ruleState } from "./ruleState";
import { fmtTarget } from "./ruleEdit";

export type ColKey = "node" | "port" | "target" | "proto" | "proxy" | "tunnel" | "limit" | "traffic" | "conns" | "latency" | "state" | "owner";
// tag/port/node/traffic/latency 这几个键名写在旧链接的 sort 参数里，不能改
export type RuleSortKey = "tag" | ColKey;
export const COLUMNS: { key: ColKey; label: string }[] = [
  { key: "node", label: "节点" }, { key: "port", label: "监听" }, { key: "target", label: "目标" }, { key: "proto", label: "协议" },
  { key: "proxy", label: "PROXY" }, { key: "tunnel", label: "隧道" }, { key: "limit", label: "限速" }, { key: "traffic", label: "流量" },
  { key: "conns", label: "conns" }, { key: "latency", label: "RTT" }, { key: "state", label: "状态" }, { key: "owner", label: "归属" },
];
export const SORT_KEYS: RuleSortKey[] = ["tag", ...COLUMNS.map((c) => c.key)];

export const ruleUsed = (r: Rule) => (r.stats?.up || 0) + (r.stats?.down || 0);
const STATE_ORDER = { issue: 0, running: 1, stopped: 2 };

function sortValue(r: Rule, key: RuleSortKey): string | number {
  switch (key) {
    case "tag": return r.tag;
    case "node": return r.node_name || "";
    case "port": return r.listen_port;
    case "target": return fmtTarget(r);
    case "proto": return (r.enable_tcp ? 2 : 0) + (r.enable_udp ? 1 : 0);
    case "proxy": return r.proxy_protocol || 0;
    case "tunnel": return r.tunnel?.exit_name || "";
    case "limit": return r.rate_limit_kbps || Infinity; // 不限速视为最大
    case "traffic": return ruleUsed(r);
    case "conns": return (r.stats?.conns || 0) + (r.stats?.udp || 0);
    case "latency": return r.probe?.ok ? r.probe.ms : Infinity;
    case "state": return STATE_ORDER[hasIssue(r) ? "issue" : ruleState(r).group];
    case "owner": return r.owner || "";
  }
}

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
export function sortRuleRows(rules: Rule[], key: RuleSortKey | null, dir: SortDir): Rule[] {
  if (!key) return rules;
  const sign = dir === "asc" ? 1 : -1;
  return rules.map((r) => [sortValue(r, key), r] as const).sort(([x, a], [y, b]) => {
    // 没有 RTT、没有限速的始终排在最后
    if (x === Infinity || y === Infinity) return x === y ? collator.compare(a.tag, b.tag) : x === Infinity ? 1 : -1;
    const c = typeof x === "number" && typeof y === "number" ? x - y : collator.compare(String(x), String(y));
    return c ? c * sign : collator.compare(a.tag, b.tag);
  }).map(([, r]) => r);
}

/** true 固定显示，false 隐藏，缺省按宽度自动 */
export type ColPrefs = Partial<Record<ColKey, boolean>>;
export type ColWidths = Record<ColKey, number>;
// 宽度不够时依次收起，收起后信息并入相邻列。roomy 是备注想要的额外宽度，不值得为它收起 PROXY
const AUTO_DROP: ColKey[] = ["owner", "state", "tunnel", "proxy"];

export function layoutColumns(width: number, natural: ColWidths, fixed: number, prefs: ColPrefs, available: ColKey[], roomy = 0) {
  let cols = available.filter((k) => prefs[k] !== false);
  const merged = new Set<ColKey>();
  const total = () => fixed + cols.reduce((s, k) => s + natural[k], 0);
  for (const k of AUTO_DROP) {
    if (total() + (k === "proxy" ? 0 : roomy) <= width) break;
    if (prefs[k] === true || !cols.includes(k)) continue;
    cols = cols.filter((c) => c !== k);
    merged.add(k);
  }
  return { cols, merged, total: total() };
}
