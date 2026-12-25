import type { NodeInfo, Rule } from "@/api";
import { errMsg } from "@/api";
import { entryAddress, rateFromKBps, RATE_UNITS } from "@/lib/ruleForm";
import { isHalted, probeView, ruleState, type RuleState, type Tone } from "@/lib/ruleState";

export interface RuleView extends RuleState {
  /** 附在状态后面的延迟等补充 */
  detail?: string;
  detailTone?: Tone;
  /** 出问题时可以点的下一步 */
  fix?: { label: string; act: "nodes" | "edit" | "start" | "logs" };
}

// 运行状态、隧道和「能不能连上落地机」合成一句话。停着的转发不看探测结果，那是旧数据
export function ruleView(r: Rule): RuleView {
  const st = ruleState(r);
  switch (st.label) {
    case "中转机离线": return { ...st, fix: { label: "查看中转机", act: "nodes" } };
    case "流量用完": return { ...st, fix: { label: "调整流量上限", act: "edit" } };
    case "没在运行": return { ...st, fix: { label: "重新启动", act: "start" } };
    case "启动失败": return { ...st, fix: r.node_id === 0 ? { label: "看运行日志", act: "logs" } : { label: "重新启动", act: "start" } };
  }
  if (!st.live) return /^[a-z-]+$/.test(st.label) ? { ...st, label: "状态未知" } : st;
  const tunnel = r.tunnel?.active;
  if (tunnel === "waiting" || tunnel === "inactive" || tunnel === "failed") {
    return { label: tunnel === "waiting" ? "隧道还没准备好" : "隧道没在运行", tone: "warning", group: "issue", fix: { label: `查看 ${r.tunnel?.exit_name}`, act: "nodes" } };
  }
  const p = probeView(r);
  if (r.probe && !r.probe.ok && !r.probe.soft) {
    return { label: "连不上落地机", tone: "destructive", group: "issue", fix: { label: "检查落地机地址", act: "edit" } };
  }
  if (r.probe?.soft && !r.probe.ok) return { ...st, detail: "UDP 没有回应", detailTone: "warning" };
  return p ? { ...st, detail: p.label, detailTone: p.tone } : st;
}

export const nodeLabel = (r: Pick<Rule, "node_id" | "node_name">) => (r.node_id === 0 ? "面板本机" : r.node_name);
export const isOffline = (r: Rule) => r.status.active === "node-offline";
export const usedBytes = (r: Rule) => (r.stats?.up || 0) + (r.stats?.down || 0);

// 用户连接的地址：中转机填了入口地址就用它，面板本机退回到当前域名
export function ruleEntry(r: Rule, node?: NodeInfo) {
  return r.node_id === 0
    ? entryAddress(r.listen_ip, r.listen_port, undefined, location.hostname)
    : entryAddress(r.listen_ip, r.listen_port, node?.address);
}

export function rateLabel(kbps: number) {
  const { value, unit } = rateFromKBps(kbps);
  return `${value} ${RATE_UNITS.find((u) => u.value === unit)?.label}`;
}

export function hostPort(host: string, port: number) {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
}

/** 停止或删除时会断掉谁 */
export function cutOff(rs: Rule[], who = "正在用的用户"): string {
  const live = rs.filter((r) => !isHalted(r) && !isOffline(r));
  const conns = live.reduce((n, r) => n + (r.stats?.conns || 0) + (r.stats?.udp || 0), 0);
  if (!live.length) return "现在没有用户在用。";
  return conns ? `${who}会立刻断线，现在有 ${conns} 个连接。` : `${who}会立刻断线。`;
}

const WORDS: [RegExp, string][] = [
  [/监听 (IP|\S+:\d+)/g, "入口 $1"], [/监听端口/g, "入口端口"], [/远端 (TCP|UDP) 端口/g, "落地机 $1 端口"], [/远端地址/g, "落地机地址"], [/标签/g, "名称"],
  [/中转节点|被控节点|节点/g, "中转机"], [/(其他)?规则/g, "$1转发"], [/正在清理/g, "正在删除"], [/流量配额/g, "流量上限"], [/TLS 隧道/g, "隧道加密"],
];
/** 后端报错里的术语换成界面用词 */
export function plainError(e: unknown): string {
  const m = errMsg(e);
  if (/failed to fetch|networkerror|load failed/i.test(m)) return "连不上面板，检查网络后再试";
  if (/^HTTP 5\d\d$/.test(m)) return "面板暂时没有响应，过一会儿再试";
  return WORDS.reduce((s, [re, to]) => s.replace(re, to), m);
}
