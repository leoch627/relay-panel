import { api, type NodeInfo } from "@/api";
import { splitHostPort } from "@/lib/ruleForm";

// 粘贴了 host:port 或 https://host 时只保留主机部分
export function cleanAddress(input: string): string {
  const address = input.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/.*$/, "");
  return splitHostPort(address)?.host ?? address;
}

export interface NodePatch { name?: string; address?: string; tunnelPort?: string }

/** 三个字段一起提交，没改的保持原值；格式不对直接抛错 */
export async function saveNode(n: NodeInfo, patch: NodePatch) {
  const name = patch.name === undefined ? n.name : patch.name.trim();
  const address = patch.address === undefined || patch.address === (n.address || "") ? n.address || "" : cleanAddress(patch.address);
  const tp = patch.tunnelPort === undefined ? String(n.tunnel_port || "") : patch.tunnelPort.trim();
  if (tp && tp !== "0" && !(/^\d+$/.test(tp) && +tp >= 1 && +tp <= 65535)) throw new Error("隧道端口范围 1-65535，留空关闭");
  const tunnel_port = Number(tp || 0);
  if (tunnel_port && !address) throw new Error("隧道出口必须有入口地址");
  await api(`/api/nodes/${n.id}`, { method: "PUT", body: { name, address, tunnel_port } });
}

/** "tcp_pool 1.3.4 (features: a, b)" → 版本与特性 */
export function parsePool(raw?: string): { version: string; features: string[] } {
  const s = (raw || "").trim();
  return {
    version: s.split("(")[0].replace(/^tcp_pool\s*/, "").trim(),
    features: (/features:\s*([^)]*)/.exec(s)?.[1] || "").split(",").map((f) => f.trim()).filter(Boolean),
  };
}

export const COLUMNS = [
  ["name", "节点"], ["id", "ID"], ["address", "入口地址"], ["rules", "规则"], ["tunnel", "隧道出口"], ["panel", "panel"],
  ["pool", "tcp_pool"], ["load", "CPU / 负载"], ["mem", "内存"], ["os", "OS / 内核"], ["seen", "心跳"],
] as const;
export type SortKey = (typeof COLUMNS)[number][0];

export const memUsed = (n: NodeInfo) => {
  const m = n.report?.machine;
  return m?.mem_total ? m.mem_total - (m.mem_avail || 0) : 0;
};

export function sortValue(n: NodeInfo, k: SortKey): string | number {
  const m = n.report?.machine || {};
  switch (k) {
    case "name": return n.name;
    case "id": return n.id;
    case "address": return n.address || "";
    case "rules": return n.rule_count;
    case "tunnel": return n.tunnel_port || 0;
    case "panel": return n.report?.panel || "";
    case "pool": return parsePool(n.report?.tcp_pool).version;
    case "load": return parseFloat(m.load_avg || "") || 0;
    case "mem": return m.mem_total ? memUsed(n) / m.mem_total : 0;
    case "os": return `${m.os || ""} ${m.kernel || ""}`;
    case "seen": return +new Date(n.last_seen || 0) || 0;
  }
}
