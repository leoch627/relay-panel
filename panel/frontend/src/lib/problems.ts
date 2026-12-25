import type { MachineInfo, NodeInfo, Rule } from "@/api";
import { ruleState } from "./ruleState";

export interface Problem { key: string; tone: "destructive" | "warning"; title: string; fix: string; to: string }

const wantsRunning = (r: Rule) => (r.desired_state || "running") === "running" && !r.over_quota && !r.stats?.over_quota;
const rulesLink = (q: string) => `rules?q=${encodeURIComponent(q)}`;
const names = (rs: Rule[]) => rs.length <= 2 ? rs.map((r) => r.tag).join("、") : `${rs[0].tag} 等 ${rs.length} 条转发`;

function groupBy<T>(list: T[], key: (x: T) => string) {
  const m = new Map<string, T[]>();
  for (const x of list) m.set(key(x), [...(m.get(key(x)) || []), x]);
  return m;
}

// 首页的问题列表：一个原因只报一条。中转机离线就不再逐条报它名下的转发，同一台落地机连不上也合并。
export function findProblems(rules: Rule[], nodes: NodeInfo[], isAdmin: boolean, machine?: MachineInfo): Problem[] {
  const out: Problem[] = [];
  const live = rules.filter(wantsRunning);
  const offline = live.filter((r) => ruleState(r).label === "中转机离线");

  if (isAdmin) {
    const known = new Set<number>();
    for (const n of nodes) {
      if (n.online || n.deleting) continue;
      known.add(n.id);
      if (!n.last_seen) {
        out.push({ key: `n-${n.id}`, tone: "warning", title: `中转机 ${n.name} 还没装好`, fix: "去复制安装命令，到那台机器上运行一次", to: "nodes" });
        continue;
      }
      const hit = live.filter((r) => r.node_id === n.id || (r.tunnel_exit_id || 0) === n.id).length;
      out.push({
        key: `n-${n.id}`, tone: hit ? "destructive" : "warning", title: `中转机 ${n.name} 离线了`,
        fix: `${hit ? `影响 ${hit} 条转发，` : ""}检查那台机器是否开机、能否上网`, to: "nodes",
      });
    }
    // 两个接口刷新有先后，节点列表还没跟上时也不能漏报
    for (const [id, rs] of groupBy(offline.filter((r) => !known.has(r.node_id)), (r) => String(r.node_id)))
      out.push({ key: `n-${id}`, tone: "destructive", title: `中转机 ${rs[0].node_name} 离线了`, fix: `影响 ${rs.length} 条转发，检查那台机器是否开机、能否上网`, to: "nodes" });
  } else {
    for (const [id, rs] of groupBy(offline, (r) => String(r.node_id)))
      out.push({ key: `n-${id}`, tone: "destructive", title: `中转机 ${rs[0].node_name} 离线了`, fix: `影响你的 ${rs.length} 条转发，请联系管理员`, to: rulesLink(rs[0].node_name) });
  }

  const offlineIds = new Set(nodes.filter((n) => !n.online).map((n) => n.id));
  const unreachable: Rule[] = [];
  for (const r of rules) {
    const st = ruleState(r);
    if (st.label === "流量用完") out.push({ key: `q-${r.tag}`, tone: "destructive", title: `${r.tag} 流量用完了`, fix: "已自动停下，调高流量上限后再启动", to: rulesLink(r.tag) });
    else if (st.label === "中转机离线") continue;
    else if (st.group === "issue") out.push({
      key: `s-${r.tag}`, tone: st.tone === "destructive" ? "destructive" : "warning",
      title: st.label === "启动失败" ? `${r.tag} 启动失败` : `${r.tag} 没在运行`,
      fix: st.label === "启动失败" ? "多半是入口端口被别的程序占用，看日志或换个端口" : "点进去重启一下",
      to: rulesLink(r.tag),
    });
    else if (!wantsRunning(r)) continue;
    else if (r.tunnel_exit_id && offlineIds.has(r.tunnel_exit_id)) {
      if (!isAdmin) out.push({ key: `t-${r.tag}`, tone: "destructive", title: `${r.tag} 的出口中转机离线了`, fix: "请联系管理员", to: rulesLink(r.tag) });
    }
    else if (r.tunnel && ["inactive", "failed"].includes(r.tunnel.active)) out.push({ key: `t-${r.tag}`, tone: "destructive", title: `${r.tag} 的隧道加密没连上`, fix: "点进去重启一下，还不行就先关掉隧道加密", to: rulesLink(r.tag) });
    else if (r.probe && !r.probe.ok && !r.probe.soft) unreachable.push(r);
  }
  for (const [host, rs] of groupBy(unreachable, (r) => r.remote_host))
    out.push({ key: `p-${host}`, tone: "warning", title: `连不上落地机 ${host}`, fix: `影响 ${names(rs)}，检查落地机是否开机、端口是否放行`, to: rulesLink(rs.length === 1 ? rs[0].tag : host) });

  if (machine?.mem_total && machine.mem_avail != null && machine.mem_avail / machine.mem_total < 0.08)
    out.push({ key: "mem", tone: "warning", title: "面板本机内存快满了", fix: "关掉不用的程序，或换一台内存大些的机器", to: "system" });

  return out.sort((a, b) => Number(a.tone === "warning") - Number(b.tone === "warning"));
}
