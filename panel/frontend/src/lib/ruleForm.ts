import type { Rule } from "@/api";

// 规则表单与规则表用到的纯函数，单独放一个文件便于测试（只能 import type，否则测试加载不了）

// 把粘贴进来的 "1.2.3.4:443"、"[2001:db8::1]:443"、"host.example:443" 拆成主机和端口。
// 不带端口、裸 IPv6 或端口非法时返回 null，调用方保持原样。
export function splitHostPort(input: string): { host: string; port: string } | null {
  let s = input.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/.*$/, "");
  const v6 = /^\[([^\]]+)\]:(\d{1,5})$/.exec(s);
  if (v6) return validPort(v6[2]) ? { host: v6[1], port: v6[2] } : null;
  const m = /^([^:\s]+):(\d{1,5})$/.exec(s);
  if (m) return validPort(m[2]) ? { host: m[1], port: m[2] } : null;
  return null;
}

function validPort(p: string) {
  const n = Number(p);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

// 标签留空时自动起名：优先用节点名里的英文数字部分 + 监听端口，避免与已有标签重复。
export function autoTag(nodeName: string, port: string | number, existing: Iterable<string>): string {
  const used = new Set(existing);
  const slug = nodeName.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20);
  const base = `${slug || "r"}-${port}`.slice(0, 32);
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const t = `${base.slice(0, 32 - String(i).length - 1)}-${i}`;
    if (!used.has(t)) return t;
  }
  return `r${Date.now().toString(36)}`.slice(0, 32);
}

// 在同一节点上挑一个没被现有规则占用的监听端口（默认 20000-59999）。
export function pickFreePort(used: Iterable<number>, rand: () => number = Math.random, min = 20000, max = 59999): number {
  const taken = new Set(used);
  for (let i = 0; i < 200; i++) {
    const p = min + Math.floor(rand() * (max - min + 1));
    if (!taken.has(p)) return p;
  }
  for (let p = min; p <= max; p++) if (!taken.has(p)) return p;
  return 0;
}

// 限速单位：后端存 KB/s，界面默认用更直观的 Mbps
export type RateUnit = "mbps" | "mbs" | "kbs";
export const RATE_UNITS: { value: RateUnit; label: string }[] = [
  { value: "mbps", label: "Mbps" },
  { value: "mbs", label: "MB/s" },
  { value: "kbs", label: "KB/s" },
];

export function rateToKBps(value: string, unit: RateUnit): number | null {
  const s = value.trim();
  if (!s) return 0;
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  const kb = unit === "mbps" ? (n * 1024) / 8 : unit === "mbs" ? n * 1024 : n;
  return Math.round(kb);
}

// 正数但换算后取整为 0 时会变成"不限速"，要单独拦下
export function rateError(value: string, unit: RateUnit): string | null {
  const kb = rateToKBps(value, unit);
  if (kb === null) return "请输入非负数字";
  if (kb > 10000000) return "最大 10000000 KB/s";
  if (kb === 0 && Number(value.trim()) > 0) return "最小 1 KB/s，留空不限";
  return null;
}

// 已有限速换算成表单显示：能整除就用 Mbps，否则退回 KB/s，保证编辑时不改变原值
export function rateFromKBps(kbps: number): { value: string; unit: RateUnit } {
  if (!kbps) return { value: "", unit: "mbps" };
  const mbps = (kbps * 8) / 1024;
  if (Number.isInteger(mbps)) return { value: String(mbps), unit: "mbps" };
  if (kbps % 1024 === 0) return { value: String(kbps / 1024), unit: "mbs" };
  return { value: String(kbps), unit: "kbs" };
}

// 规则表排序
export type SortKey = "tag" | "port" | "traffic" | "latency" | "node";
export type SortDir = "asc" | "desc";

interface SortableRule {
  tag: string; listen_port: number; node_name: string;
  stats?: { up: number; down: number } | null;
  probe?: { ok: boolean; ms: number } | null;
}

export function sortRules<T extends SortableRule>(rules: T[], key: SortKey | null, dir: SortDir): T[] {
  if (!key) return rules;
  const val = (r: T): number | string => {
    switch (key) {
      case "tag": return r.tag.toLowerCase();
      case "node": return (r.node_name || "").toLowerCase();
      case "port": return r.listen_port;
      case "traffic": return (r.stats?.up || 0) + (r.stats?.down || 0);
      // 没探测或不可达的排在最后，无论升降序
      case "latency": return r.probe?.ok ? r.probe.ms : Number.POSITIVE_INFINITY;
    }
  };
  const sign = dir === "asc" ? 1 : -1;
  return [...rules].sort((a, b) => {
    const x = val(a), y = val(b);
    if (key === "latency" && (x === Infinity || y === Infinity)) {
      if (x === y) return a.tag.localeCompare(b.tag);
      return x === Infinity ? 1 : -1;
    }
    if (x < y) return -sign;
    if (x > y) return sign;
    return a.tag.localeCompare(b.tag);
  });
}

// 用户连接这条转发时用的入口地址：优先用节点上设置的入口地址（NAT 机器的内网监听 IP 对外没用），
// 没设置时退回到具体的监听 IP，监听全部网卡时再退回到 fallbackHost（本机规则用面板域名）
export function entryAddress(listenIP: string, port: number, nodeAddress: string | undefined, fallbackHost?: string): string | null {
  const wildcard = !listenIP || listenIP === "0.0.0.0" || listenIP === "::";
  const host = nodeAddress || (wildcard ? fallbackHost || "" : listenIP);
  if (!host) return null;
  return host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
}

// 与服务端 rulesConflict 保持一致：同节点同端口，且协议有重叠、监听地址有重叠才算冲突
export interface Listener { node_id: number; listen_ip: string; listen_port: number; enable_tcp: boolean; enable_udp: boolean }
const isWildcardIP = (ip: string) => ip === "0.0.0.0" || ip === "::";
const isIPv6 = (ip: string) => ip.includes(":");
export function listenersConflict(a: Listener, b: Listener): boolean {
  if (a.node_id !== b.node_id || a.listen_port !== b.listen_port) return false;
  if (!((a.enable_tcp && b.enable_tcp) || (a.enable_udp && b.enable_udp))) return false;
  const x = a.listen_ip || "0.0.0.0", y = b.listen_ip || "0.0.0.0";
  return x === y || x === "::" || y === "::" || (!isIPv6(x) && !isIPv6(y) && (isWildcardIP(x) || isWildcardIP(y)));
}

// 远端地址粘贴成 host:port 后，端口写进对应协议：开了 TCP 就改 TCP 端口；只开 UDP 就改 UDP 端口。
// 同时开 TCP 和 UDP 且 UDP 单独填了端口时保留 UDP 的设置，返回 keptUdp 提示用户。
export interface RemotePorts { enable_tcp: boolean; enable_udp: boolean; remote_tcp_port: string; remote_udp_port: string }
export function applyPastedPort<T extends RemotePorts>(f: T, port: string): { next: T; keptUdp: boolean } {
  if (f.enable_tcp) {
    // UDP 端口和原 TCP 端口一样时视为"跟随 TCP"，一起改
    // UDP 关着时只改 TCP，保留 UDP 里原来的值，重新打开 UDP 时不会被悄悄改掉
    if (!f.enable_udp) return { next: { ...f, remote_tcp_port: port }, keptUdp: false };
    const follows = !f.remote_udp_port || Number(f.remote_udp_port) === Number(f.remote_tcp_port);
    if (follows) return { next: { ...f, remote_tcp_port: port, remote_udp_port: f.remote_udp_port ? port : "" }, keptUdp: false };
    return { next: { ...f, remote_tcp_port: port }, keptUdp: f.remote_udp_port !== port };
  }
  if (f.enable_udp) return { next: { ...f, remote_udp_port: port }, keptUdp: false };
  return { next: { ...f, remote_tcp_port: port }, keptUdp: false };
}

// ---------- 规则表单 ----------

export type Proto = "both" | "tcp" | "udp";

export interface RuleForm {
  tag: string; remark: string; listen_ip: string; listen_port: string;
  /** host:port；只开 UDP 时端口指 UDP 端口 */
  target: string;
  /** 独立 UDP 端口，留空同 TCP */
  udp_port: string;
  proto: Proto;
  /** 切到只 UDP 前的 TCP 端口，切回来时还原 */
  tcp_port_memo: string;
  /** 开隧道前的协议，切回直连时还原 */
  proto_memo: Proto | "";
  node_ids: string[];
  rate_limit: string; rate_unit: RateUnit; quota_gb: string;
  advanced: Record<string, string>;
  proxy_protocol: string;
  /** "0" 直连，"" 隧道但还没选出口 */
  tunnel_exit_id: string;
}

// 表单里显示不全的原值。对应输入没动过时提交原值，避免只打开再保存就改了数据
export interface RuleOrigin { target: string; host: string; port: string; quota_gb: string; quota_bytes: number }

export const emptyRuleForm: RuleForm = {
  tag: "", remark: "", listen_ip: "0.0.0.0", listen_port: "", target: "", udp_port: "", proto: "both",
  tcp_port_memo: "", proto_memo: "", node_ids: [], rate_limit: "", rate_unit: "mbps", quota_gb: "",
  advanced: {}, proxy_protocol: "0", tunnel_exit_id: "0",
};
export const emptyRuleOrigin: RuleOrigin = { target: "", host: "", port: "", quota_gb: "", quota_bytes: 0 };

export const isPort = (s: string) => /^\d+$/.test(s) && +s >= 1 && +s <= 65535;

export function joinHostPort(host: string, port: string | number): string {
  const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return port ? `${h}:${port}` : h;
}

export type Target = { host: string; port: string; error?: undefined } | { error: string; host?: undefined; port?: undefined };

// 接受 host:port、host 空格 port、[v6]:port，以及带 scheme / userinfo / 路径的链接
export function parseTarget(input: string): Target {
  const s = input.trim().replace(/：/g, ":").replace(/。/g, ".")
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/[/?#].*$/, "").replace(/^.*@/, "")
    .replace(/^(\S+)\s+(\d+)$/, (_, h: string, p: string) => joinHostPort(h, p));
  if (!s) return { error: "必填，格式 host:port" };
  if (/\s/.test(s)) return { error: "格式应为 host:port" };
  const hp = splitHostPort(s);
  if (hp) {
    const ok = s.startsWith("[") ? /^[0-9a-f:.]+$/i.test(hp.host) && hp.host.includes(":") : /^[a-z0-9._-]+$/i.test(hp.host);
    return ok ? { host: hp.host, port: String(Number(hp.port)) } : { error: "host 不是合法 IP 或域名" };
  }
  if (!s.startsWith("[") && s.split(":").length > 2) return { error: "IPv6 格式 [addr]:port" };
  if (/^(\[[^\]]*\]|[^:[\]]+):.+$/.test(s)) return { error: "端口需在 1-65535" };
  return { error: "缺少端口" };
}

export function resolveTarget(f: RuleForm, origin: RuleOrigin): Target {
  return origin.host && isPort(origin.port) && f.target === origin.target ? { host: origin.host, port: origin.port } : parseTarget(f.target);
}

// 和 utils 的 bytesToGBText 一样，最多 3 位小数
const quotaText = (bytes: number) => (bytes ? String(Number((bytes / 1073741824).toFixed(3))) : "");

const groupOf = (r: Rule, rules: Rule[]) => (r.group ? rules.filter((x) => x.group === r.group) : [r]);

export function fromRule(r: Rule, rules: Rule[], duplicate = false): { form: RuleForm; origin: RuleOrigin } {
  const rate = rateFromKBps(r.rate_limit_kbps);
  const tcp = r.enable_tcp && r.remote_tcp_port ? String(r.remote_tcp_port) : "";
  const udp = r.enable_udp && r.remote_udp_port ? String(r.remote_udp_port) : "";
  const port = r.enable_tcp ? tcp : udp;
  const target = joinHostPort(r.remote_host, port);
  const quota = quotaText(r.traffic_quota_bytes);
  return {
    form: {
      ...emptyRuleForm,
      tag: duplicate ? "" : r.tag, remark: r.remark, listen_ip: r.listen_ip,
      listen_port: duplicate ? "" : String(r.listen_port),
      target, udp_port: r.enable_tcp && udp !== tcp ? udp : "",
      proto: r.enable_tcp ? (r.enable_udp ? "both" : "tcp") : "udp",
      node_ids: [...new Set([r, ...groupOf(r, rules)].map((x) => String(x.node_id)))],
      rate_limit: rate.value, rate_unit: rate.unit, quota_gb: quota,
      advanced: Object.fromEntries(Object.entries(r.advanced || {}).map(([k, v]) => [k, String(v)])),
      proxy_protocol: String(r.proxy_protocol || 0),
      tunnel_exit_id: String(r.tunnel_exit_id || 0),
    },
    origin: { target, host: r.remote_host, port, quota_gb: quota, quota_bytes: r.traffic_quota_bytes },
  };
}

// tag 单独传，新建时可能是自动生成的
export function toBody(f: RuleForm, origin: RuleOrigin, tag: string) {
  const t = resolveTarget(f, origin);
  const port = Number(t.port) || 0;
  const tcp = f.proto !== "udp", udp = f.proto !== "tcp";
  return {
    tag, remark: f.remark.trim(), listen_ip: f.listen_ip.trim(),
    listen_port: Number(f.listen_port), remote_host: t.host || "",
    remote_tcp_port: tcp ? port : 0,
    remote_udp_port: !udp ? 0 : tcp ? Number(f.udp_port) || port : port,
    enable_tcp: tcp, enable_udp: udp,
    node_id: Number(f.node_ids[0]) || 0,
    node_ids: f.node_ids.map((x) => Number(x) || 0),
    rate_limit_kbps: rateToKBps(f.rate_limit, f.rate_unit) || 0,
    traffic_quota_bytes: f.quota_gb === origin.quota_gb ? origin.quota_bytes : Math.round((parseFloat(f.quota_gb) || 0) * 1073741824),
    proxy_protocol: tcp ? Number(f.proxy_protocol) || 0 : 0,
    tunnel_exit_id: Number(f.tunnel_exit_id) || 0,
    advanced: Object.fromEntries(Object.entries(f.advanced).filter(([, v]) => v !== "").map(([k, v]) => [k, parseInt(v, 10)])),
  };
}
export type RuleBody = ReturnType<typeof toBody>;

// 切协议时，目标框里的端口跟着换成对应协议的端口
export function withProto(f: RuleForm, proto: Proto): RuleForm {
  if (proto === f.proto) return f;
  const t = parseTarget(f.target);
  if (t.error === undefined) {
    if (proto === "udp" && isPort(f.udp_port)) {
      return { ...f, proto, target: joinHostPort(t.host, f.udp_port), udp_port: "", tcp_port_memo: t.port };
    }
    if (f.proto === "udp" && f.tcp_port_memo) {
      return { ...f, proto, target: joinHostPort(t.host, f.tcp_port_memo), udp_port: t.port === f.tcp_port_memo ? "" : t.port, tcp_port_memo: "" };
    }
  }
  return { ...f, proto };
}

// 隧道只转 TCP：打开时关掉 UDP，切回直连时还原
export function withTunnel(f: RuleForm, exit: string): RuleForm {
  if (exit === "0") return { ...(f.proto_memo ? withProto(f, f.proto_memo) : f), tunnel_exit_id: exit, proto_memo: "" };
  return { ...withProto(f, "tcp"), tunnel_exit_id: exit, proto_memo: f.proto_memo || (f.proto === "tcp" ? "" : f.proto) };
}

export interface FieldChange { label: string; from: string; to: string }

// 编辑时的变更列表，按提交内容比较，和实际写入的一致
export function diffBody(a: RuleBody, b: RuleBody, nodeName: (id: number) => string): FieldChange[] {
  const out: FieldChange[] = [];
  const add = (label: string, from: string, to: string) => { if (from !== to) out.push({ label, from: from || "空", to: to || "空" }); };
  const proto = (x: RuleBody) => [x.enable_tcp && "TCP", x.enable_udp && "UDP"].filter(Boolean).join("+");
  const target = (x: RuleBody) => joinHostPort(x.remote_host, x.enable_tcp ? x.remote_tcp_port : x.remote_udp_port);
  // 跟随 TCP 时不单独列出
  const udp = (x: RuleBody) => (!x.enable_tcp || !x.enable_udp || x.remote_udp_port === x.remote_tcp_port ? "同 TCP" : String(x.remote_udp_port));
  const rate = (n: number) => { const r = rateFromKBps(n); return n ? `${r.value} ${RATE_UNITS.find((u) => u.value === r.unit)?.label}` : "不限"; };
  const quota = (n: number) => (n ? `${quotaText(n)} GB` : "不限");
  const exit = (n: number) => (n ? `TLS 隧道 ${nodeName(n)}` : "直连");
  const nodes = (x: RuleBody) => [...x.node_ids].sort((m, n) => m - n).map(nodeName).join(", ");
  add("节点", nodes(a), nodes(b));
  add("备注", a.remark, b.remark);
  add("监听 IP", a.listen_ip, b.listen_ip);
  add("监听端口", String(a.listen_port), String(b.listen_port));
  add("协议", proto(a), proto(b));
  add("目标", target(a), target(b));
  if (b.enable_udp && b.enable_tcp) add("UDP 端口", udp(a), udp(b));
  add("PROXY", a.proxy_protocol ? `v${a.proxy_protocol}` : "off", b.proxy_protocol ? `v${b.proxy_protocol}` : "off");
  add("转发", exit(a.tunnel_exit_id), exit(b.tunnel_exit_id));
  add("限速", rate(a.rate_limit_kbps), rate(b.rate_limit_kbps));
  if (a.traffic_quota_bytes !== b.traffic_quota_bytes) {
    const [x, y] = [quota(a.traffic_quota_bytes), quota(b.traffic_quota_bytes)];
    if (x !== y) add("配额", x, y); else add("配额", `${a.traffic_quota_bytes} B`, `${b.traffic_quota_bytes} B`);
  }
  for (const k of new Set([...Object.keys(a.advanced), ...Object.keys(b.advanced)])) add(k, String(a.advanced[k] ?? "默认"), String(b.advanced[k] ?? "默认"));
  return out;
}

const sameAdvanced = (a: Record<string, number>, b: Record<string, number>) => {
  const k = Object.keys(a);
  return k.length === Object.keys(b).length && k.every((x) => a[x] === b[x]);
};

// 和服务端 sameRuleConfig 一致：不含标签、节点、备注和运行状态，一致时不重启
function sameConfig(r: Rule, b: RuleBody): boolean {
  return r.listen_ip === b.listen_ip && r.listen_port === b.listen_port && r.remote_host === b.remote_host &&
    r.enable_tcp === b.enable_tcp && r.enable_udp === b.enable_udp &&
    (!b.enable_tcp || r.remote_tcp_port === b.remote_tcp_port) && (!b.enable_udp || r.remote_udp_port === b.remote_udp_port) &&
    r.rate_limit_kbps === b.rate_limit_kbps && r.traffic_quota_bytes === b.traffic_quota_bytes &&
    (r.enable_tcp ? r.proxy_protocol || 0 : 0) === b.proxy_protocol && (r.tunnel_exit_id || 0) === b.tunnel_exit_id &&
    sameAdvanced(r.advanced || {}, b.advanced);
}

export interface SaveImpact { /** 会重新应用的实例，运行中的会重启 */ apply: Rule[]; restart: Rule[]; create: number[]; remove: Rule[] }

// 保存对实例的影响。主控更新 UpdatedAt（或直接 RestartRule）后，节点按 revision 变化重启；只改备注不更新；
// 规则组里配置没变的成员不动，所以只增删节点不会重启留下的实例。
export function saveImpact(rule: Rule, rules: Rule[], b: RuleBody): SaveImpact {
  const runs = (r: Rule) => r.desired_state !== "stopped" && (!r.over_quota || !b.traffic_quota_bytes || b.traffic_quota_bytes > r.traffic_quota_bytes);
  const done = (apply: Rule[], create: number[], remove: Rule[]) => ({ apply, restart: apply.filter(runs), create, remove });
  if (!rule.group && b.node_ids.length === 1) {
    return b.node_ids[0] === rule.node_id ? done(sameConfig(rule, b) && rule.remark !== b.remark ? [] : [rule], [], []) : done([], b.node_ids, [rule]);
  }
  const members = groupOf(rule, rules);
  const kept = members.filter((m, i) => b.node_ids.includes(m.node_id) && members.findIndex((x) => x.node_id === m.node_id) === i);
  return done(kept.filter((m) => !sameConfig(m, b)), b.node_ids.filter((id) => !kept.some((m) => m.node_id === id)), members.filter((m) => !kept.includes(m)));
}
