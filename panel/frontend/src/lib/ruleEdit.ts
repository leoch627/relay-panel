import type { Rule } from "@/api";
import type { RulePatch } from "./rulePatch";
import { isHalted } from "./ruleState";
import { applyPastedPort, listenersConflict, rateError, rateFromKBps, rateToKBps, splitHostPort, type RateUnit } from "./ruleForm";
import { bytesToGBText } from "./utils";

export type EditField = "listen" | "target" | "remark" | "limit" | "quota" | "proxy";
export interface ParsedEdit { patch: RulePatch; error?: string; note?: string }

const v6 = (h: string) => (h.includes(":") ? `[${h}]` : h);
export const hostPort = (h: string, port: number) => `${v6(h)}:${port}`;

export function fmtListen(r: Pick<Rule, "listen_ip" | "listen_port">) {
  return r.listen_ip === "0.0.0.0" || !r.listen_ip ? `:${r.listen_port}` : `${v6(r.listen_ip)}:${r.listen_port}`;
}

export function fmtTarget(r: Pick<Rule, "remote_host" | "remote_tcp_port" | "remote_udp_port" | "enable_tcp" | "enable_udp">) {
  const port = r.enable_tcp ? r.remote_tcp_port : r.remote_udp_port;
  const udp = r.enable_tcp && r.enable_udp && r.remote_udp_port !== r.remote_tcp_port ? `/u${r.remote_udp_port}` : "";
  return `${v6(r.remote_host)}:${port}${udp}`;
}

export function fmtLimit(kbps: number) {
  if (!kbps) return "";
  const { value, unit } = rateFromKBps(kbps);
  return `${value} ${{ mbps: "Mbps", mbs: "MB/s", kbs: "KB/s" }[unit]}`;
}

// 只改备注不会重启；其他改动会推进版本号，节点据此重启实例。已停止或超额的实例不会被拉起
export function editImpact(members: Rule[], patch: RulePatch) {
  const hit = Object.keys(patch).some((k) => k !== "remark") ? members.filter((r) => !isHalted(r)) : [];
  return { instances: members.length, restarts: hit.length, conns: hit.reduce((n, r) => n + (r.stats?.conns || 0) + (r.stats?.udp || 0), 0) };
}

export function groupMembers(r: Rule, rules: Rule[]) {
  return r.group ? rules.filter((x) => x.group === r.group) : [r];
}

export function editText(r: Rule, field: EditField): string {
  switch (field) {
    case "listen": return fmtListen(r).replace(/^:/, "");
    case "target": return fmtTarget(r);
    case "remark": return r.remark;
    case "limit": return fmtLimit(r.rate_limit_kbps);
    case "quota": return r.traffic_quota_bytes ? `${bytesToGBText(r.traffic_quota_bytes)} GB` : "";
    case "proxy": return String(r.proxy_protocol || 0);
  }
}

export function parseLimit(text: string): { kbps: number; error?: string } {
  const m = /^(\d+(?:\.\d+)?)?\s*([a-z/]*)$/i.exec(text.trim());
  const u = (m?.[2] || "").toLowerCase();
  const units: Record<string, [RateUnit, number]> = {
    "": ["mbps", 1], m: ["mbps", 1], mbps: ["mbps", 1], g: ["mbps", 1000], gbps: ["mbps", 1000],
    mb: ["mbs", 1], "mb/s": ["mbs", 1], k: ["kbs", 1], kb: ["kbs", 1], "kb/s": ["kbs", 1],
  };
  if (!m || !units[u] || (u && !m[1])) return { kbps: 0, error: "格式 100、100 Mbps、12.5 MB/s、333 KB/s" };
  const [unit, mul] = units[u];
  const value = m[1] ? String(Number(m[1]) * mul) : "";
  const error = rateError(value, unit);
  return error ? { kbps: 0, error } : { kbps: rateToKBps(value, unit) || 0 };
}

export function parseQuota(text: string): { bytes: number; error?: string } {
  const m = /^(\d+(?:\.\d+)?)?\s*(m|mb|g|gb|t|tb)?$/i.exec(text.trim());
  if (!m || (m[2] && !m[1])) return { bytes: 0, error: "格式 500、500 GB、1.5 TB" };
  const mul = { m: 1048576, g: 1073741824, t: 1099511627776 }[(m[2] || "g")[0].toLowerCase() as "m" | "g" | "t"];
  const bytes = Math.round(Number(m[1] || 0) * mul);
  if (!bytes && Number(m[1] || 0) > 0) return { bytes: 0, error: "配额过小" };
  if (!Number.isSafeInteger(bytes)) return { bytes: 0, error: "配额过大" };
  return { bytes };
}

function diff(r: Rule, next: RulePatch): RulePatch {
  return Object.fromEntries(Object.entries(next).filter(([k, v]) => (r[k as keyof Rule] ?? 0) !== v)) as RulePatch;
}

const portOK = (s: string) => /^\d{1,5}$/.test(s) && +s >= 1 && +s <= 65535;

export function parseEdit(r: Rule, field: EditField, text: string): ParsedEdit {
  // 文本没动就不算修改：配额等显示值有舍入，不能反过来写回去
  if (text.trim() === editText(r, field).trim()) return { patch: {} };
  const s = text.trim();
  const fail = (error: string): ParsedEdit => ({ patch: {}, error });
  switch (field) {
    case "remark": return { patch: diff(r, { remark: s }) };
    case "proxy": return { patch: diff(r, { proxy_protocol: Number(s) }) };
    case "limit": { const p = parseLimit(s); return p.error ? fail(p.error) : { patch: diff(r, { rate_limit_kbps: p.kbps }), note: p.kbps ? `${p.kbps} KB/s` : "不限速" }; }
    case "quota": { const p = parseQuota(s); return p.error ? fail(p.error) : { patch: diff(r, { traffic_quota_bytes: p.bytes }), note: p.bytes ? undefined : "不限量" }; }
    case "listen": {
      const only = s.replace(/^:/, "");
      if (/^\d+$/.test(only)) return portOK(only) ? { patch: diff(r, { listen_port: +only }) } : fail("端口范围 1-65535");
      const hp = splitHostPort(s);
      return hp ? { patch: diff(r, { listen_ip: hp.host, listen_port: +hp.port }) } : fail("格式 port 或 ip:port");
    }
    case "target": return parseTarget(r, s);
  }
}

function parseTarget(r: Rule, input: string): ParsedEdit {
  const fail = (error: string): ParsedEdit => ({ patch: {}, error });
  const u = /^(.*)\/u(\d+)$/i.exec(input);
  const base = (u ? u[1] : input).trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/.*$/, "");
  if (!base) return fail("格式 host:port");
  let host = r.remote_host, port = "";
  const only = /^:?(\d+)$/.exec(base);
  if (only) port = only[1];
  else {
    const hp = splitHostPort(base);
    if (hp) { host = hp.host; port = hp.port; }
    else if (/^[^:]*:[^:]*$/.test(base) || /\]:/.test(base)) return fail("端口范围 1-65535");
    else host = base.replace(/^\[|\]$/g, "");
  }
  if (port && !portOK(port)) return fail("端口范围 1-65535");
  const ports = { enable_tcp: r.enable_tcp, enable_udp: r.enable_udp, remote_tcp_port: String(r.remote_tcp_port), remote_udp_port: String(r.remote_udp_port) };
  const next = port ? applyPastedPort(ports, port).next : { ...ports };
  if (u) {
    if (!r.enable_udp) return fail("未启用 UDP");
    if (!portOK(u[2])) return fail("端口范围 1-65535");
    next.remote_udp_port = u[2];
  }
  const tcp = Number(next.remote_tcp_port), udp = Number(next.remote_udp_port);
  return {
    patch: diff(r, { remote_host: host, remote_tcp_port: tcp, remote_udp_port: udp }),
    note: r.enable_tcp && r.enable_udp && tcp !== udp ? `TCP ${tcp}, UDP ${udp}` : undefined,
  };
}

// 改监听前在本地先查一遍冲突，规则组要查每个成员所在的节点
export function listenConflict(members: Rule[], rules: Rule[], patch: RulePatch): Rule | undefined {
  if (patch.listen_ip === undefined && patch.listen_port === undefined) return undefined;
  const own = new Set(members.map((m) => m.tag));
  return rules.find((x) => !own.has(x.tag) && members.some((m) => listenersConflict({ ...m, ...patch }, x)));
}
