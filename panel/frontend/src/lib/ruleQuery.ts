import type { Rule } from "@/api";
import { hasIssue, ruleState } from "./ruleState";

// 搜索语法：空格分隔，不同键之间是「与」，同一个键多次出现是「或」，键前加 - 取反。
// 不认识的键（如 1.2.3.4:443）按普通关键字处理，兼容旧链接里的 q。
export const QUERY_KEYS = ["node", "port", "rport", "ip", "host", "tag", "group", "remark", "owner", "state", "proto", "proxy", "tunnel", "limit", "quota", "probe"] as const;
export type QueryKey = (typeof QUERY_KEYS)[number];
export interface Token { raw: string; key: QueryKey | null; value: string; not: boolean }

export function parseQuery(q: string): Token[] {
  return (q.match(/(?:[^\s"]|"[^"]*"?)+/g) || []).map((raw) => {
    const m = /^(-?)([a-z]+):(.*)$/i.exec(raw);
    const key = m && (QUERY_KEYS as readonly string[]).includes(m[2].toLowerCase()) ? (m[2].toLowerCase() as QueryKey) : null;
    const value = (key ? m![3] : raw).replace(/"/g, "").toLowerCase();
    return { raw, key, value, not: !!key && m![1] === "-" };
  }).filter((t) => t.value !== "");
}

const ON = new Set(["on", "yes", "1", "any", "true"]), OFF = new Set(["off", "no", "0", "none", "false", "-"]);
const STATES: Record<string, (r: Rule) => boolean> = {
  issue: hasIssue,
  failed: (r) => r.status?.active === "failed",
  offline: (r) => r.status?.active === "node-offline",
  over: (r) => r.over_quota || !!r.stats?.over_quota,
  pending: (r) => r.status?.active === "pending" || r.status?.active === "activating",
};

function portMatch(v: string, ports: number[]) {
  const m = /^(\d+)-(\d+)$/.exec(v);
  return m ? ports.some((p) => p >= +m[1] && p <= +m[2]) : ports.some((p) => String(p) === v);
}

const remotePorts = (r: Rule) => [r.enable_tcp && r.remote_tcp_port, r.enable_udp && r.remote_udp_port].filter(Boolean) as number[];
const has = (s: string | undefined | null, v: string) => !!s && s.toLowerCase().includes(v);
const flag = (v: string, on: boolean) => (ON.has(v) ? on : OFF.has(v) ? !on : false);

function matchToken(r: Rule, key: QueryKey, v: string): boolean {
  switch (key) {
    case "node": return has(r.node_name, v);
    case "port": return portMatch(v, [r.listen_port]);
    case "rport": return portMatch(v, remotePorts(r));
    case "ip": return has(r.listen_ip, v);
    case "host": return has(r.remote_host, v);
    case "tag": return has(r.tag, v);
    case "group": return has(r.group, v);
    case "remark": return has(r.remark, v);
    case "owner": return has(r.owner, v);
    case "state": return STATES[v] ? STATES[v](r) : ruleState(r).group === v || ruleState(r).label === v;
    case "proto": return v === "tcp" ? r.enable_tcp : v === "udp" ? r.enable_udp : v === "both" && r.enable_tcp && r.enable_udp;
    case "proxy": return /^v?[12]$/.test(v) ? r.proxy_protocol === Number(v.slice(-1)) : flag(v, !!r.proxy_protocol);
    case "tunnel": return ON.has(v) || OFF.has(v) ? flag(v, !!r.tunnel_exit_id) : has(r.tunnel?.exit_name, v);
    case "limit": return flag(v, r.rate_limit_kbps > 0);
    case "quota": return v === "over" ? STATES.over(r) : flag(v, r.traffic_quota_bytes > 0);
    case "probe": return v === "fail" ? !!r.probe && !r.probe.ok : v === "ok" && !!r.probe?.ok;
  }
}

export function matchQuery(r: Rule, tokens: Token[]): boolean {
  const any = new Map<QueryKey, boolean>();
  for (const t of tokens) {
    if (!t.key) {
      const hay = [r.tag, r.group, r.remark, r.node_name, r.owner, `${r.listen_ip}:${r.listen_port}`, r.remote_host, ...remotePorts(r).map((p) => `${r.remote_host}:${p}`)];
      if (!hay.some((x) => has(x, t.value))) return false;
    } else if (t.not) {
      if (matchToken(r, t.key, t.value)) return false;
    } else {
      any.set(t.key, any.get(t.key) || matchToken(r, t.key, t.value));
    }
  }
  return [...any.values()].every(Boolean);
}

export function hasToken(q: string, token: string) {
  return parseQuery(q).some((t) => t.raw.toLowerCase() === token);
}

export function toggleToken(q: string, token: string) {
  const parts = parseQuery(q).map((t) => t.raw);
  const left = parts.filter((p) => p.toLowerCase() !== token);
  return (left.length === parts.length ? [...parts, token] : left).join(" ");
}
