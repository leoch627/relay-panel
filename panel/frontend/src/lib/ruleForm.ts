// 规则表单与规则表用到的纯函数，单独放一个文件便于测试（不要引入 @/ 别名）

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
  if (kb === 0 && Number(value.trim()) > 0) return unit === "kbs" ? "限速最小 1 KB/s，填 0 或留空表示不限速" : "限速太小，最小约 0.008 Mbps（1 KB/s），填 0 或留空表示不限速";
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
