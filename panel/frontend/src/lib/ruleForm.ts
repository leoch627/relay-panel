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
  if (kb === null) return "限速要填数字，不限速就留空";
  if (kb === 0 && Number(value.trim()) > 0) return unit === "kbs" ? "限速最小 1 KB/s，不限速就留空" : "限速太小，最小 0.008 Mbps，不限速就留空";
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

// ---------- 新建 / 编辑转发的表单 ----------

export type Proto = "both" | "tcp" | "udp";

export interface RuleForm {
  tag: string; remark: string; listen_ip: string; listen_port: string;
  /** 「地址:端口」；只转 UDP 时端口指 UDP 端口 */
  target: string;
  /** UDP 单独的端口，留空表示和 TCP 一样 */
  udp_port: string;
  proto: Proto;
  /** 切到「只转 UDP」前的 TCP 端口，切回来时还原 */
  tcp_port_memo: string;
  /** 开隧道前的转发类型，关掉隧道时还原 */
  proto_memo: Proto | "";
  node_ids: string[];
  rate_limit: string; rate_unit: RateUnit; quota_gb: string;
  advanced: Record<string, string>;
  proxy_protocol: string;
  /** "0" 不走隧道，"" 已打开但还没选出口 */
  tunnel_exit_id: string;
}

// 表单里显示不全的原值。对应的输入没动过时提交原值，避免只打开再保存就改了数据
export interface RuleOrigin { target: string; host: string; port: string; quota_gb: string; quota_bytes: number }

export const emptyRuleForm: RuleForm = {
  tag: "", remark: "", listen_ip: "0.0.0.0", listen_port: "", target: "", udp_port: "", proto: "both",
  tcp_port_memo: "", proto_memo: "", node_ids: [], rate_limit: "", rate_unit: "mbps", quota_gb: "",
  advanced: {}, proxy_protocol: "0", tunnel_exit_id: "0",
};
export const emptyRuleOrigin: RuleOrigin = { target: "", host: "", port: "", quota_gb: "", quota_bytes: 0 };

export const isPort = (s: string) => /^\d+$/.test(s) && +s >= 1 && +s <= 65535;

export function joinHostPort(host: string, port: string): string {
  const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return port ? `${h}:${port}` : h;
}

export type Target = { host: string; port: string; error?: undefined } | { error: string; host?: undefined; port?: undefined };

export function parseTarget(input: string): Target {
  // 中文输入法容易打出全角冒号和句号
  const s = input.trim().replace(/：/g, ":").replace(/。/g, ".")
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/[/?#].*$/, "").replace(/^.*@/, "");
  if (!s) return { error: "填落地机的地址和端口，例如 1.2.3.4:443" };
  if (/\s/.test(s)) return { error: "地址里有空格，删掉再试" };
  const hp = splitHostPort(s);
  if (hp) {
    const ok = s.startsWith("[") ? /^[0-9a-f:.]+$/i.test(hp.host) && hp.host.includes(":") : /^[a-z0-9._-]+$/i.test(hp.host);
    return ok ? { host: hp.host, port: String(Number(hp.port)) } : { error: "地址不对，要填 IP 或域名，例如 1.2.3.4:443" };
  }
  if (!s.startsWith("[") && s.split(":").length > 2) return { error: "IPv6 地址要加方括号，例如 [2001:db8::1]:443" };
  if (/^(\[[^\]]*\]|[^:[\]]+):.+$/.test(s)) return { error: "端口不对，要填 1 到 65535 的数字" };
  return { error: "还差端口，例如 1.2.3.4:443" };
}

export function resolveTarget(f: RuleForm, origin: RuleOrigin): Target {
  return origin.host && isPort(origin.port) && f.target === origin.target ? { host: origin.host, port: origin.port } : parseTarget(f.target);
}

// 和 utils 的 bytesToGBText 一样，最多 3 位小数
const quotaText = (bytes: number) => (bytes ? String(Number((bytes / 1073741824).toFixed(3))) : "");

export function fromRule(r: Rule, rules: Rule[], duplicate = false): { form: RuleForm; origin: RuleOrigin } {
  const members = r.group ? rules.filter((x) => x.group === r.group) : [r];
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
      node_ids: [...new Set([r, ...members].map((x) => String(x.node_id)))],
      rate_limit: rate.value, rate_unit: rate.unit, quota_gb: quota,
      advanced: Object.fromEntries(Object.entries(r.advanced || {}).map(([k, v]) => [k, String(v)])),
      proxy_protocol: String(r.proxy_protocol || 0),
      tunnel_exit_id: String(r.tunnel_exit_id || 0),
    },
    origin: { target, host: r.remote_host, port, quota_gb: quota, quota_bytes: r.traffic_quota_bytes },
  };
}

// 调用前要先通过校验；tag 单独传，新建时可能是自动生成的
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

// 切换转发类型时，输入框里的端口跟着换成对应协议的端口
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

// 隧道只能转 TCP：打开时切成只转 TCP，关掉时还原
export function withTunnel(f: RuleForm, exit: string): RuleForm {
  if (exit === "0") return { ...(f.proto_memo ? withProto(f, f.proto_memo) : f), tunnel_exit_id: exit, proto_memo: "" };
  return { ...withProto(f, "tcp"), tunnel_exit_id: exit, proto_memo: f.proto_memo || (f.proto === "tcp" ? "" : f.proto) };
}

/** 「更多设置」收起时的一句话，列出所有改过的项；全是默认时返回空串 */
export function describeExtras(f: RuleForm, editing = false): string {
  const adv = Object.values(f.advanced).filter((v) => v !== "").length;
  const tunnel = f.tunnel_exit_id !== "0";
  const ip = f.listen_ip.trim();
  return [
    Number(f.rate_limit) > 0 && `限速 ${f.rate_limit.trim()} ${RATE_UNITS.find((u) => u.value === f.rate_unit)?.label}`,
    Number(f.quota_gb) > 0 && `流量上限 ${f.quota_gb.trim()} GB`,
    f.proxy_protocol !== "0" && f.proto !== "udp" && "落地机能看到用户 IP",
    tunnel && "已开隧道加密",
    !tunnel && f.proto === "tcp" && "只转 TCP",
    f.proto === "udp" && "只转 UDP",
    f.proto === "both" && f.udp_port && `UDP 用 ${f.udp_port} 端口`,
    !editing && f.tag.trim() && `名称 ${f.tag.trim()}`,
    ip && ip !== "0.0.0.0" && `只用 ${ip} 接收`,
    adv > 0 && `改过 ${adv} 项技术参数`,
  ].filter(Boolean).join("，");
}
