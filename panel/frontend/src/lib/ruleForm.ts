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
// 没设置时退回到具体的监听 IP
export function entryAddress(listenIP: string, port: number, nodeAddress: string | undefined): string | null {
  const wildcard = !listenIP || listenIP === "0.0.0.0" || listenIP === "::";
  const host = nodeAddress || (wildcard ? "" : listenIP);
  if (!host) return null;
  return host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
}
