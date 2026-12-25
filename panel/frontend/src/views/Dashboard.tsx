import { useCallback, useMemo, type ReactNode } from "react";
import { api, type NodeInfo, type Overview, type Rule, type TrafficData } from "@/api";
import { cn, escTime, fmtBytes, fmtNumber, fmtRate, fmtRelative } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { ruleState } from "@/lib/ruleState";
import { ruleDestinations } from "@/lib/ruleDestinations";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Skeleton } from "@/components/ui/misc";
import { CopyButton, ErrorBanner, LoadingState, StatusDot, nodeTone } from "@/components/common";
import { ChartLegend, TrafficChart } from "@/components/traffic-chart";

interface Issue { key: string; tone: "destructive" | "warning"; title: string; tag: string; detail: string; to: string }

const num = "tabular whitespace-nowrap text-right font-mono text-xs";
const conns = (s?: { conns: number; udp: number } | null) => (s?.conns || 0) + (s?.udp || 0);

function Metric({ label, children, sub, tone }: { label: string; children: ReactNode; sub?: ReactNode; tone?: string }) {
  return (
    <div className="min-w-0 bg-card px-3 py-1.5">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="tabular flex items-baseline gap-1.5 whitespace-nowrap font-mono">
        <span className={cn("text-[15px] font-semibold leading-5", tone)}>{children}</span>
        {sub && <span className="truncate text-[11px] text-muted-foreground">{sub}</span>}
      </div>
    </div>
  );
}

function PanelHead({ title, count, children }: { title: string; count?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-b px-2.5">
      <h2 className="text-xs font-semibold">{title}</h2>
      {count !== undefined && <span className="tabular font-mono text-[11px] text-muted-foreground">{count}</span>}
      <div className="ml-auto flex items-center gap-3">{children}</div>
    </div>
  );
}

const linkCls = "text-[11.5px] text-muted-foreground hover:text-foreground";

export function Dashboard({ isAdmin, onNavigate }: { isAdmin: boolean; onNavigate: (v: string) => void }) {
  const overviewReq = useCallback((signal: AbortSignal) => api<Overview>("/api/overview", { signal }), []);
  const rulesReq = useCallback((signal: AbortSignal) => api<{ rules: Rule[] }>("/api/rules", { signal }).then((d) => d.rules || []), []);
  const trafficReq = useCallback((signal: AbortSignal) => api<TrafficData>("/api/traffic?range=24h", { signal }), []);
  // 普通用户看不到节点页，不拉取节点列表
  const nodesReq = useCallback((signal: AbortSignal) =>
    isAdmin ? api<{ nodes: NodeInfo[] }>("/api/nodes", { signal }).then((d) => d.nodes || []) : Promise.resolve([] as NodeInfo[]), [isAdmin]);
  const { data: d, error } = usePolling(overviewReq);
  const { data: rules, error: rulesError } = usePolling(rulesReq);
  const { data: traffic, error: trafficError } = usePolling(trafficReq, 60000);
  const { data: nodes, error: nodesError } = usePolling(nodesReq, isAdmin ? 5000 : null);

  const issues = useMemo(() => {
    const items: Issue[] = [];
    // 同一节点离线只占一条，带上受影响的规则数
    const offline = new Map<number, { name: string; seen?: string; tags: string[] }>();
    for (const n of nodes || []) if (!n.online && !n.deleting) offline.set(n.id, { name: n.name, seen: n.last_seen, tags: [] });
    for (const r of rules || []) {
      const st = ruleState(r);
      const base = { tag: `${r.node_name} :${r.listen_port}`, to: `rules?q=${encodeURIComponent(r.tag)}` };
      const key = `${r.node_id}-${r.tag}`;
      if (st.label === "节点离线") {
        const o = offline.get(r.node_id) || { name: r.node_name, tags: [] };
        o.tags.push(r.tag);
        offline.set(r.node_id, o);
        continue;
      }
      if (st.label === "超出配额") items.push({ ...base, key: `q-${key}`, tone: "destructive", title: r.tag, detail: `quota exceeded: ${fmtBytes(r.stats.up + r.stats.down)} / ${fmtBytes(r.traffic_quota_bytes)}` });
      else if (st.group === "issue") items.push({ ...base, key: `s-${key}`, tone: st.tone === "destructive" ? "destructive" : "warning", title: r.tag, detail: `unit ${r.status.active}${Number(r.status.restarts) ? `, restarts=${r.status.restarts}` : ""}${r.probe?.err ? `; ${r.probe.err}` : ""}` });
      else if ((r.desired_state || "running") === "running") {
        if (r.tunnel?.active === "inactive") items.push({ ...base, key: `t-${key}`, tone: "destructive", title: r.tag, detail: `TLS 隧道 inactive → ${r.tunnel.exit_name}` });
        if (r.probe && !r.probe.ok && !r.probe.soft) items.push({ ...base, key: `p-${key}`, tone: "warning", title: r.tag, detail: r.probe.err || `probe failed: ${ruleDestinations(r).map((x) => `${x.host}:${x.port}`).join(", ")}` });
      }
    }
    const nodeItems = [...offline].map(([id, o]): Issue => ({
      key: `n-${id}`, tone: "destructive", title: o.name, tag: `影响 ${o.tags.length} 条规则`,
      detail: [`节点离线${isAdmin ? (o.seen ? `，最近心跳 ${escTime(o.seen)}` : "，从未上报") : ""}`, o.tags.join(", ")].filter(Boolean).join("\n"),
      to: isAdmin ? "nodes" : `rules?q=${encodeURIComponent(o.name)}`,
    }));
    return [...nodeItems, ...items.sort((a, b) => Number(a.tone === "warning") - Number(b.tone === "warning"))];
  }, [rules, nodes, isAdmin]);

  // 用实例真实状态计数：期望运行但节点离线、启动失败的不算运行
  const counts = useMemo(() => {
    if (!rules) return null;
    const c = { running: 0, stopped: 0, issue: 0, conns: 0, rate: 0, byNode: new Map<number, number>() };
    for (const r of rules) {
      c[ruleState(r).group]++;
      const n = conns(r.stats);
      c.byNode.set(r.node_id, (c.byNode.get(r.node_id) || 0) + n);
      // 离线节点留着的是最后一次上报，不算当前值
      if (r.status?.active !== "node-offline") { c.conns += n; c.rate += r.stats?.rate_kbps || 0; }
    }
    return c;
  }, [rules]);

  const ruleOf = useMemo(() => new Map((rules || []).map((r) => [`${r.node_id}/${r.tag}`, r])), [rules]);
  const topRules = useMemo(() => [...(traffic?.rows || [])].sort((a, b) => b.up + b.down - (a.up + a.down)).slice(0, 10), [traffic]);

  if (!d) return <LoadingState error={error} />;
  const m = d.machine; // 仅管理员返回
  const memUsed = m?.mem_total ? m.mem_total - (m.mem_avail || 0) : 0;
  const memPct = m?.mem_total ? (memUsed / m.mem_total) * 100 : 0;
  const load = (m?.load_avg || "").split(/\s+/).filter(Boolean);
  const total24 = traffic ? traffic.totals.up + traffic.totals.down : 0;
  const nodesDown = d.nodes_total - d.nodes_online;

  return (
    <div>
      <h1 className="sr-only">仪表盘</h1>
      <div className="space-y-2">
      <ErrorBanner message={error || rulesError || nodesError || trafficError} className="mb-0" />

      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-md border bg-border sm:grid-cols-4 min-[1200px]:flex min-[1200px]:[&>*]:flex-auto">
        <Metric label="规则 运行/总数" sub={counts?.stopped ? `停止 ${counts.stopped}` : undefined}>{counts ? counts.running : d.rules_running}/{d.rules_total}</Metric>
        <Metric label="异常" tone={issues.length ? "text-destructive" : undefined}>{rules ? issues.length : "-"}</Metric>
        <Metric label="节点在线" tone={nodesDown ? "text-destructive" : undefined}>{d.nodes_online}/{d.nodes_total}</Metric>
        <Metric label="conns" sub={counts ? fmtRate(counts.rate) : undefined}>{counts ? fmtNumber(counts.conns) : "-"}</Metric>
        <Metric label="24h ↓">{traffic ? fmtBytes(traffic.totals.down) : "-"}</Metric>
        <Metric label="24h ↑">{traffic ? fmtBytes(traffic.totals.up) : "-"}</Metric>
        <Metric label="累计" sub={d.users_total ? `${d.users_total} 用户` : undefined}>{fmtBytes(d.traffic_total)}</Metric>
        {m && <Metric label={`主控 load${m.cpu_cores ? ` / ${m.cpu_cores}C` : ""}`} tone={m.cpu_cores && Number(load[0]) > m.cpu_cores ? "text-warning" : undefined} sub={load.slice(1, 3).join(" ")}>{load[0] || "-"}</Metric>}
        {m && <Metric label="主控内存" tone={memPct >= 90 ? "text-destructive" : memPct >= 80 ? "text-warning" : undefined} sub={`${fmtBytes(memUsed)}/${fmtBytes(m.mem_total)}`}>{memPct.toFixed(0)}%</Metric>}
        {d.tuning && <Metric label="CC / qdisc" tone={d.tuning.bbr_supported && !d.tuning.bbr_active ? "text-warning" : undefined} sub={d.tuning.qdisc}>{d.tuning.congestion_control || "-"}</Metric>}
      </div>
      {m && (
        <div className="flex flex-wrap gap-x-4 px-1 font-mono text-[11px] text-muted-foreground">
          {[m.hostname, m.os, m.kernel, d.version].filter(Boolean).map((v, i) => <span key={i}>{v}</span>)}
        </div>
      )}

      <div className="grid gap-2 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
        <Card className="min-w-0">
          <PanelHead title="流量" count="24h / 1h">
            <ChartLegend /><button className={linkCls} onClick={() => onNavigate("traffic")}>流量统计</button>
          </PanelHead>
          <div className="p-1.5">{traffic ? <TrafficChart points={traffic.points} range="24h" height={204} /> : <Skeleton className="h-[204px]" />}</div>
        </Card>

        <Card className="flex min-w-0 flex-col">
          <PanelHead title="异常" count={rules ? issues.length : undefined} />
          {!rules ? <Skeleton className="m-2 h-16" />
            : issues.length === 0 ? <div className="px-2.5 py-2 text-xs text-muted-foreground">无</div>
            : (
              <ul className="max-h-[216px] flex-1 divide-y overflow-y-auto">
                {issues.map((a) => (
                  <li key={a.key} className="group flex items-start gap-2 px-2.5 py-1.5 hover:bg-muted/40">
                    <StatusDot tone={a.tone} className="mt-[7px]" />
                    <div className="min-w-0 flex-1">
                      <button onClick={() => onNavigate(a.to)} className="flex w-full items-baseline gap-2 text-left hover:underline">
                        <span className="truncate text-[12.5px] font-medium">{a.title}</span>
                        <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground">{a.tag}</span>
                      </button>
                      <div className={cn("select-text whitespace-pre-wrap break-words font-mono text-[11.5px] leading-4", a.tone === "destructive" ? "text-destructive" : "text-warning")}>{a.detail}</div>
                    </div>
                    <CopyButton text={`${a.title} ${a.tag}\n${a.detail}`} className="h-5 w-5 text-muted-foreground opacity-0 focus-visible:opacity-100 group-hover:opacity-100 max-lg:opacity-100" />
                  </li>
                ))}
              </ul>
            )}
        </Card>
      </div>

      <div className={cn("grid items-start gap-2", isAdmin && "min-[1200px]:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] [&_td]:px-2 [&_th]:px-2")}>
        {isAdmin && (
          <Card className="min-w-0 overflow-hidden">
            <PanelHead title="节点" count={nodes?.length}><button className={linkCls} onClick={() => onNavigate("nodes")}>节点管理</button></PanelHead>
            {!nodes ? <Skeleton className="m-2 h-16" /> : nodes.length === 0 ? <div className="px-2.5 py-2 text-xs text-muted-foreground">无节点</div> : (
              <Table>
                <TableHeader><TableRow className="hover:bg-transparent">
                  <TableHead>节点</TableHead><TableHead className="text-right">规则</TableHead><TableHead className="text-right">conns</TableHead>
                  <TableHead className="text-right">load</TableHead><TableHead className="text-right">内存</TableHead><TableHead>版本</TableHead><TableHead className="text-right">心跳</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {nodes.map((n) => {
                    const nm = n.report?.machine;
                    const pct = nm?.mem_total ? ((nm.mem_total - (nm.mem_avail || 0)) / nm.mem_total) * 100 : null;
                    const [l1, ...rest] = (nm?.load_avg || "").split(/\s+/).filter(Boolean);
                    const stale = !n.online && "text-muted-foreground/60";
                    return (
                      <TableRow key={n.id} className="[&>td]:h-8 [&>td]:py-0">
                        <TableCell className="max-w-48"><span className="flex items-center gap-2"><StatusDot tone={nodeTone(n)} /><span className="truncate font-medium" title={n.address || n.name}>{n.name}</span></span></TableCell>
                        <TableCell className={num}>{n.rule_count}</TableCell>
                        <TableCell className={cn(num, stale)}>{counts ? fmtNumber(counts.byNode.get(n.id)) : "-"}</TableCell>
                        <TableCell className={cn(num, stale, n.online && nm?.cpu_cores && Number(l1) > nm.cpu_cores && "text-warning")} title={[l1, ...rest].join(" ")}>{l1 || "-"}{nm?.cpu_cores ? <span className="text-muted-foreground">/{nm.cpu_cores}C</span> : null}</TableCell>
                        <TableCell className={cn(num, stale, n.online && pct !== null && (pct >= 90 ? "text-destructive" : pct >= 80 && "text-warning"))}>{pct === null ? "-" : `${pct.toFixed(0)}%`}</TableCell>
                        <TableCell className="max-w-28 truncate font-mono text-xs text-muted-foreground" title={n.report?.panel}>{n.report?.panel?.split(" (")[0] || "-"}</TableCell>
                        <TableCell className={cn(num, n.online ? "text-muted-foreground" : "text-destructive")} title={escTime(n.last_seen)}>{fmtRelative(n.last_seen)}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </Card>
        )}

        <Card className="min-w-0 overflow-hidden">
          <PanelHead title="Top 规则" count="24h"><button className={linkCls} onClick={() => onNavigate("traffic")}>全部排行</button></PanelHead>
          {!traffic ? <Skeleton className="m-2 h-16" /> : topRules.length === 0 ? <div className="px-2.5 py-2 text-xs text-muted-foreground">无流量</div> : (
            <Table>
              <TableHeader><TableRow className="hover:bg-transparent">
                <TableHead>规则</TableHead><TableHead>监听</TableHead><TableHead className="text-right">conns</TableHead>
                <TableHead className="text-right">↓</TableHead><TableHead className="text-right">↑</TableHead><TableHead className="text-right">合计</TableHead><TableHead className="text-right">占比</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {topRules.map((t) => {
                  const r = ruleOf.get(`${t.node_id}/${t.tag}`);
                  const v = t.up + t.down;
                  return (
                    <TableRow key={`${t.node_id}/${t.tag}`} className="cursor-pointer [&>td]:h-8 [&>td]:py-0" onClick={() => onNavigate(`rules?q=${encodeURIComponent(t.tag)}`)}>
                      <TableCell className="max-w-36 min-[1400px]:max-w-56"><button className="block max-w-full truncate font-medium hover:underline" title={t.tag}>{t.tag}</button></TableCell>
                      <TableCell className="max-w-40 truncate font-mono text-xs text-muted-foreground">{r ? `${r.node_name} :${r.listen_port}` : "-"}</TableCell>
                      <TableCell className={num}>{r ? fmtNumber(conns(r.stats)) : "-"}</TableCell>
                      <TableCell className={num}>{fmtBytes(t.down)}</TableCell>
                      <TableCell className={num}>{fmtBytes(t.up)}</TableCell>
                      <TableCell className={cn(num, "font-semibold")}>{fmtBytes(v)}</TableCell>
                      <TableCell className={cn(num, "text-muted-foreground")}>{total24 ? ((v / total24) * 100).toFixed(1) : "0.0"}%</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </Card>
      </div>
      </div>
    </div>
  );
}
