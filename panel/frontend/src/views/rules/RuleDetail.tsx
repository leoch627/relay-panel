import type { ReactNode } from "react";
import { ADV, type NodeInfo, type Rule } from "@/api";
import { cn, escTime, fmtBytes, fmtNumber } from "@/lib/utils";
import { probeView, ruleState, toneText } from "@/lib/ruleState";
import { fmtLimit, hostPort } from "@/lib/ruleEdit";
import { ruleUsed } from "@/lib/ruleTable";
import { CopyButton } from "@/components/common";
import { ruleEntry } from "@/views/rules/entry";

function Item({ k, children, className, copy }: { k: string; children: ReactNode; className?: string; copy?: string }) {
  return (
    <div className={cn("flex min-w-0 items-baseline gap-2", className)}>
      <dt className="w-16 shrink-0 text-muted-foreground">{k}</dt>
      <dd className="min-w-0 select-text break-all font-mono">{children}{copy && <CopyButton text={copy} className="ml-1 inline-flex h-4 w-4 align-text-bottom [&_svg]:size-3" />}</dd>
    </div>
  );
}

export function RuleDetail({ rule: r, node, members }: { rule: Rule; node?: NodeInfo; members: Rule[] }) {
  const st = ruleState(r), pv = probeView(r), entry = ruleEntry(r, node), s = r.stats;
  const used = ruleUsed(r), adv = Object.entries(r.advanced || {});
  return (
    <dl className="grid gap-x-8 gap-y-1 px-3 py-2.5 text-xs sm:grid-cols-2 xl:grid-cols-3">
      <Item k="实例">tcp-pool@{r.tag}</Item>
      <Item k="状态"><span className={toneText[st.tone]}>{st.label}</span> <span className="text-muted-foreground">{r.status.active}/{r.status.enabled || "-"} desired={r.desired_state || "running"}</span></Item>
      <Item k="启动">{escTime(r.status.started_at)}</Item>
      <Item k="重启">{r.status.restarts || "0"} 次{r.status.main_pid && r.status.main_pid !== "0" ? ` pid=${r.status.main_pid}` : ""}</Item>
      <Item k="入口" copy={entry || undefined}>{entry || "节点未设置入口地址"}</Item>
      <Item k="监听">{hostPort(r.listen_ip || "0.0.0.0", r.listen_port)}</Item>
      {r.enable_tcp && <Item k="TCP 目标">{hostPort(r.remote_host, r.remote_tcp_port)}</Item>}
      {r.enable_udp && <Item k="UDP 目标">{hostPort(r.remote_host, r.remote_udp_port)}</Item>}
      <Item k="PROXY">{r.proxy_protocol ? `v${r.proxy_protocol}` : "off"}</Item>
      {!!r.tunnel_exit_id && <Item k="隧道">TLS → {r.tunnel?.exit_name || `#${r.tunnel_exit_id}`} {r.tunnel?.active}{r.tunnel_local_port ? ` 127.0.0.1:${r.tunnel_local_port}` : ""}</Item>}
      <Item k="限速">{r.rate_limit_kbps ? `${fmtLimit(r.rate_limit_kbps)}, ${r.rate_limit_kbps} KB/s` : "不限"}</Item>
      <Item k="流量">↑ {fmtBytes(s.up)} ↓ {fmtBytes(s.down)} 合计 {fmtBytes(used)}</Item>
      <Item k="配额">{r.traffic_quota_bytes ? `${fmtBytes(r.traffic_quota_bytes)}, 已用 ${((used / r.traffic_quota_bytes) * 100).toFixed(1)}%` : "不限"}</Item>
      <Item k="TCP 连接">{fmtNumber(s.conns)} 当前, {fmtNumber(s.conns_total)} 累计</Item>
      <Item k="UDP 会话">{fmtNumber(s.udp)} 当前, {fmtNumber(s.udp_total)} 累计</Item>
      <Item k="统计时间">{s.t ? escTime(new Date(s.t * 1000).toISOString()) : "-"}</Item>
      <Item k="归属">{r.owner || "-"}</Item>
      {r.group && <Item k="组" className="sm:col-span-2">{r.group}: {members.map((m) => `${m.node_name}/${m.tag}`).join(", ")}</Item>}
      <Item k="探测" className="sm:col-span-2 xl:col-span-3" copy={r.probe?.err}>
        {pv ? <><span className={toneText[pv.tone]}>{r.probe?.err || pv.label}</span> <span className="text-muted-foreground">{escTime(r.probe?.at)}</span></> : "未探测"}
      </Item>
      <Item k="高级参数" className="sm:col-span-2 xl:col-span-3">
        {adv.length ? adv.map(([k, v]) => <span key={k} className="mr-3 inline-block" title={ADV.find((a) => a[0] === k)?.[1]}>{k}={v}</span>) : "默认"}
      </Item>
      {r.remark && <Item k="备注" className="sm:col-span-2 xl:col-span-3">{r.remark}</Item>}
    </dl>
  );
}
