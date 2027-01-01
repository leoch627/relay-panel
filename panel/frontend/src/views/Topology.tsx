import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Waypoints } from "lucide-react";
import { api, type Rule } from "@/api";
import { cn, escTime, fmtNumber } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { ruleDestinations } from "@/lib/ruleDestinations";
import { probeView, ruleState, type Tone } from "@/lib/ruleState";
import { boxRows, buildTopology, groupDetail, groupStatus, mergeFailures, ruleKey, ruleStatus, type EdgeKind, type TopoRow } from "@/lib/topology";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CopyButton, EmptyState, ErrorBanner, LoadingState, PageHeader } from "@/components/common";

// 客户端 → 中转节点（本机/被控） → 落地；规则组合并成一行，点击展开各节点；悬停高亮链路，点规则跳到规则页

const MIN_W = 1060, CLIENT_W = 68;
const NODE_HEAD = 26, ROW = 22, NODE_GAP = 10, REMOTE_H = 24, REMOTE_GAP = 6;

// 按容器实际宽度排版，字号不随屏幕缩放
function columns(W: number) {
  const gap = Math.max(90, Math.min(240, W * 0.12));
  const rest = W - CLIENT_W - gap * 1.6 - 8;
  const nodeW = Math.round(rest * 0.6);
  const node = Math.round(4 + CLIENT_W + gap * 0.6);
  return { node, nodeW, remote: Math.round(node + nodeW + gap), remoteW: Math.round(rest * 0.4) };
}

// 等宽字体按字符数截断，汉字算两格
function clip(s: string, px: number, unit = 6.7) {
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    w += s.charCodeAt(i) > 0xff ? unit * 1.8 : unit;
    if (w > px) return `${s.slice(0, Math.max(1, i - 1))}…`;
  }
  return s;
}

const openRule = (tag: string) => { location.hash = `/rules?q=${encodeURIComponent(tag)}`; };

const EDGE: Record<EdgeKind, { color: string; label: string; dash?: string }> = {
  run: { color: "hsl(var(--primary))", label: "运行" },
  stop: { color: "hsl(var(--muted-foreground))", label: "停止", dash: "4 4" },
  fail: { color: "hsl(var(--destructive))", label: "异常 / 探测失败" },
  soft: { color: "hsl(var(--warning))", label: "UDP 无响应" },
};

const toneFill: Record<Tone, string> = {
  success: "fill-success", warning: "fill-warning", destructive: "fill-destructive", secondary: "fill-muted-foreground", info: "fill-info",
};

const flagsOf = (r: Rule) => [r.tunnel_exit_id ? "TLS" : "", r.proxy_protocol ? `PROXY v${r.proxy_protocol}` : ""].filter(Boolean).join(" ");

// 一行里要画的文字；组行和节点行、单条规则共用同一套列
function rowView({ group, rules, kind, child }: TopoRow, siblings?: Rule[]) {
  const r = rules[0];
  if (group) {
    const ports = new Set(rules.map((x) => x.listen_port));
    const proxy = group.mixed.has("proxy") ? "PROXY 多值" : r.proxy_protocol ? `PROXY v${r.proxy_protocol}` : "";
    return {
      name: group.name, port: ports.size > 1 ? "多值" : `:${r.listen_port}`,
      flags: [rules.some((x) => x.tunnel_exit_id) ? "TLS" : "", proxy].filter(Boolean).join(" "),
      conns: group.conns + group.udp, status: groupStatus(group), tone: group.label ? group.tone : group.rttTone,
      title: [`${group.name} ×${rules.length}`, groupDetail(group)].filter(Boolean).join("\n"),
    };
  }
  const st = ruleState(r), pv = probeView(r);
  // 节点行只补充和同组其他节点不一样的字段
  const differs = (f: (x: Rule) => unknown) => !child || !!siblings?.some((x) => f(x) !== f(r));
  return {
    name: child ? r.node_name : r.tag, port: differs((x) => x.listen_port) ? `:${r.listen_port}` : "", flags: differs(flagsOf) ? flagsOf(r) : "",
    conns: (r.stats?.conns || 0) + (r.stats?.udp || 0), status: ruleStatus(r), tone: pv?.tone || st.tone,
    title: [`${r.tag}  ${r.listen_ip || ""}:${r.listen_port} → ${ruleDestinations(r).map((d) => d.key).join(", ")}`, r.tunnel_exit_id && `TLS 隧道 → ${r.tunnel?.exit_name || `#${r.tunnel_exit_id}`}`, kind === "fail" && st.group === "running" ? ruleStatus(r) : st.label, r.probe?.err].filter(Boolean).join("\n"),
  };
}

const curve = (x1: number, y1: number, x2: number, y2: number) => {
  const dx = (x2 - x1) * 0.5;
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
};

export function Topology() {
  const request = useCallback((signal: AbortSignal) => api<{ rules: Rule[] }>("/api/rules", { signal }), []);
  const { data, error } = usePolling(request);
  const rules = data?.rules;
  // id 是悬停的行、框或落地，keys 是它涉及的规则
  const [hover, setHover] = useState<{ id: string; keys: Set<string> } | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const ready = !!rules?.length;
  useEffect(() => {
    if (!box.current) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentRect.width)));
    ro.observe(box.current);
    return () => ro.disconnect();
  }, [ready]);
  const W = Math.max(MIN_W, width);
  const COL = columns(W);

  const topo = useMemo(() => rules && buildTopology(rules), [rules]);
  const layout = useMemo(() => {
    if (!topo) return null;
    const boxes = topo.boxes.map((b) => ({ b, rows: boxRows(b, expanded) }));
    const boxH = (rows: number) => NODE_HEAD + rows * ROW + 3;
    const total = (rows: number[]) => rows.reduce((s, n) => s + boxH(n) + NODE_GAP, -NODE_GAP);
    const totalRemoteH = topo.remotes.length * (REMOTE_H + REMOTE_GAP) - REMOTE_GAP;
    // 居中按全部收起时的高度算，展开只向下撑开，点过的行不会从鼠标下移走
    const closedH = total(topo.boxes.map((b) => b.groups.length + b.rules.length));
    const baseH = Math.max(80, closedH, totalRemoteH) + 16;
    const top = (baseH - closedH) / 2;
    const H = Math.max(baseH, top + total(boxes.map((x) => x.rows.length)) + 8);

    let y = top;
    const boxPos = boxes.map(({ b, rows }) => { const p = { b, rows, y, h: boxH(rows.length) }; y += p.h + NODE_GAP; return p; });
    let ry = (baseH - totalRemoteH) / 2;
    const remotePos = new Map(topo.remotes.map((r) => { const p = { r, y: ry }; ry += REMOTE_H + REMOTE_GAP; return [r.key, p] as const; }));
    return { boxPos, remotePos, H, clientY: baseH / 2 };
  }, [topo, expanded]);

  if (!rules || !topo || !layout) return <LoadingState error={error} />;
  const { boxPos, remotePos, H, clientY } = layout;

  const point = (id: string, own: Rule[]) => setHover({ id, keys: new Set(own.map(ruleKey)) });
  const active = (own: Rule[]) => !hover || own.some((r) => hover.keys.has(ruleKey(r)));
  const reaches = (r: Rule, key: string) => ruleDestinations(r).some((d) => d.key === key);
  const remoteActive = (key: string) => !hover || hover.id === `remote:${key}` || rules.some((r) => hover.keys.has(ruleKey(r)) && reaches(r, key));
  const toggle = (name: string) => setExpanded((old) => {
    const next = new Set(old);
    if (!next.delete(name)) next.add(name);
    return next;
  });

  const failed = rules.filter((r) => r.probe && !r.probe.ok && (r.desired_state || "running") === "running");
  const failures = mergeFailures(failed, rules);

  return (
    <div>
      <PageHeader title="转发拓扑" actions={
        <div className="flex flex-wrap items-center gap-3 text-[11.5px] text-muted-foreground">
          {(Object.keys(EDGE) as EdgeKind[]).map((k) => (
            <span key={k} className="flex items-center gap-1.5">
              <svg width="16" height="4" aria-hidden><line x1="0" y1="2" x2="16" y2="2" stroke={EDGE[k].color} strokeWidth="2" strokeDasharray={EDGE[k].dash} /></svg>
              {EDGE[k].label}
            </span>
          ))}
        </div>
      }>
        <span className="tabular font-mono text-[11.5px] text-muted-foreground">{rules.length} 规则 / {topo.groups > 0 && `${topo.groups} 组 / `}{topo.nodes} 中转 / {remotePos.size} 落地</span>
      </PageHeader>
      <ErrorBanner message={error} />

      {rules.length === 0 ? <Card><EmptyState icon={Waypoints} title="无规则" /></Card> : (
        <Card className="overflow-hidden p-1.5">
          <div ref={box} className="overflow-x-auto">
            <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="block select-none font-mono text-[11px]" onMouseLeave={() => setHover(null)}>
              {boxPos.map(({ b, rows, y }) => (
                <path key={`c-${b.id}`} d={curve(4 + CLIENT_W, clientY, COL.node, y + NODE_HEAD / 2)} fill="none"
                  stroke="hsl(var(--muted-foreground))" strokeWidth={1} strokeOpacity={rows.some((w) => active(w.rules)) ? 0.5 : 0.08} />
              ))}
              {boxPos.flatMap(({ rows, y }) => rows.flatMap((w, i) => w.edges.map((e) => {
                const on = active(e.rules);
                return (
                  <path key={`${w.id}-${e.to}`} d={curve(COL.node + COL.nodeW, y + NODE_HEAD + i * ROW + ROW / 2, COL.remote, remotePos.get(e.to)!.y + REMOTE_H / 2)}
                    fill="none" stroke={EDGE[e.kind].color} strokeWidth={hover && on ? 2 : 1.25} strokeDasharray={EDGE[e.kind].dash} opacity={on ? 0.8 : 0.08} />
                );
              })))}

              <g>
                <rect x={4} y={clientY - 13} width={CLIENT_W} height={26} rx={5} className="fill-muted/50 stroke-border" />
                <text x={4 + CLIENT_W / 2} y={clientY + 4} textAnchor="middle" className="fill-foreground font-sans text-[12px]">客户端</text>
              </g>

              {boxPos.map(({ b, rows, y, h }) => {
                const cluster = b.groups.length > 0;
                const off = b.offline.length, allOff = off === b.nodes.length;
                const right = COL.node + COL.nodeW - 10;
                const own = rows.flatMap((w) => w.rules);
                return (
                  <g key={b.id} opacity={active(own) ? 1 : 0.35} onMouseEnter={() => point(b.id, own)}>
                    <rect x={COL.node} y={y} width={COL.nodeW} height={h} rx={5} className={cn("fill-card", off ? "stroke-destructive/60" : "stroke-border")} />
                    <line x1={COL.node} x2={COL.node + COL.nodeW} y1={y + NODE_HEAD - 1} y2={y + NODE_HEAD - 1} className="stroke-border" />
                    <g>
                      <title>{b.nodes.map((n) => (n.online ? n.name : `${n.name}: 离线`)).join("\n")}</title>
                      <rect x={COL.node} y={y} width={COL.nodeW} height={NODE_HEAD - 1} fill="transparent" />
                      <circle cx={COL.node + 11} cy={y + 13} r={3} className={allOff ? "fill-destructive" : off ? "fill-warning" : "fill-success"} />
                      <text x={COL.node + 20} y={y + 17} className="fill-foreground font-sans text-[12px] font-semibold">{clip(b.label, COL.nodeW - (cluster ? 200 : 120), 7)}</text>
                      <text x={right} y={y + 17} textAnchor="end" className="fill-muted-foreground">
                        {off > 0 && <tspan className="fill-destructive">{cluster ? `${off}/${b.nodes.length} 离线` : "离线"}{"\u00a0\u00a0"}</tspan>}
                        {cluster ? `${b.nodes.length} 节点 · ${b.groups.length} 规则` : `${b.nodes[0].id === 0 ? "主控 " : ""}${b.rules.length}`}
                      </text>
                    </g>
                    {rows.map((w, i) => {
                      const ry = y + NODE_HEAD + i * ROW;
                      const ty = ry + ROW / 2 + 4;
                      const { group, child } = w;
                      const v = rowView(w, child ? b.groups.find((g) => g.name === w.rules[0].group)?.members : undefined);
                      const nameX = COL.node + (child ? 34 : 20);
                      const portX = COL.node + COL.nodeW * 0.38;
                      const open = () => (group ? toggle(group.name) : openRule(w.rules[0].tag));
                      const cx = COL.node + 11, cy = ry + ROW / 2;
                      return (
                        <g key={w.id} role={group ? "button" : "link"} tabIndex={0} aria-expanded={group ? !!w.expanded : undefined}
                          aria-label={group ? `规则组 ${group.name} ${v.status}` : `规则 ${w.rules[0].tag}`} className="group cursor-pointer outline-none"
                          onMouseEnter={() => point(w.id, w.rules)} onMouseLeave={() => point(b.id, own)}
                          onClick={open} onKeyDown={(e) => { if (e.key === "Enter" || (group && e.key === " ")) { e.preventDefault(); if (!e.repeat) open(); } }}>
                          <title>{v.title}</title>
                          <rect x={COL.node + 2} y={ry + 1} width={COL.nodeW - 4} height={ROW - 2} rx={3} className={cn("group-focus-visible:stroke-ring", hover?.id === w.id ? "fill-accent" : "fill-transparent")} />
                          {group && <path d={w.expanded ? `M ${cx - 3} ${cy - 1.5} l 3 3 l 3 -3` : `M ${cx - 1.5} ${cy - 3} l 3 3 l -3 3`} fill="none" strokeWidth={1.5} className="stroke-muted-foreground" />}
                          <text x={nameX} y={ty} className={child ? "fill-muted-foreground" : "fill-foreground"}>{clip(v.name, portX - nameX - 8)}</text>
                          <text x={portX} y={ty} className={v.port === "多值" ? "fill-warning" : "fill-muted-foreground"}>{v.port}</text>
                          <text x={portX + 52} y={ty} className="fill-muted-foreground text-[10.5px]">{clip(v.flags, right - portX - 52 - 150, 6.4)}</text>
                          <text x={right - 84} y={ty} textAnchor="end" className="fill-muted-foreground text-[10.5px]">{fmtNumber(v.conns)} conns</text>
                          {v.status && <text x={right} y={ty} textAnchor="end" fill={w.kind === "run" ? undefined : EDGE[w.kind].color} className={cn(w.kind === "run" && toneFill[v.tone])}>{v.status}</text>}
                          {w.edges.length > 0 && <circle cx={COL.node + COL.nodeW} cy={cy} r={2.5} fill={EDGE[w.kind].color} />}
                        </g>
                      );
                    })}
                  </g>
                );
              })}

              {[...remotePos.values()].map(({ r, y }) => {
                const tail = `:${r.port}`;
                return (
                  <g key={r.key} opacity={remoteActive(r.key) ? 1 : 0.35} onMouseEnter={() => point(`remote:${r.key}`, rules.filter((x) => reaches(x, r.key)))}>
                    <title>{r.key}</title>
                    <rect x={COL.remote} y={y} width={COL.remoteW} height={REMOTE_H} rx={4} className="fill-card stroke-border" />
                    <text x={COL.remote + 10} y={y + 16} className="fill-foreground">{clip(r.host, COL.remoteW - 80 - tail.length * 6.7)}<tspan className="fill-muted-foreground">{tail}</tspan></text>
                    <text x={COL.remote + COL.remoteW - 8} y={y + 16} textAnchor="end" className="fill-muted-foreground text-[10.5px]">{r.protocols.join("+")}</text>
                  </g>
                );
              })}
            </svg>
          </div>
        </Card>
      )}

      {failed.length > 0 && (
        <Card className="mt-2 overflow-hidden">
          <div className="flex h-8 items-center gap-2 border-b px-2.5"><h2 className="text-xs font-semibold">探测失败</h2><span className="tabular font-mono text-[11px] text-muted-foreground">{failed.length}</span></div>
          <Table>
            <TableHeader><TableRow className="hover:bg-transparent"><TableHead>规则</TableHead><TableHead>节点</TableHead><TableHead>目标</TableHead><TableHead className="w-1/2">错误</TableHead><TableHead className="text-right">时间</TableHead></TableRow></TableHeader>
            <TableBody>
              {failures.map(({ id, rules: own, group }) => {
                const probe = own[0].probe!;
                const at = own.reduce((a, r) => (r.probe!.at > a ? r.probe!.at : a), probe.at);
                return (
                  <TableRow key={id} onMouseEnter={() => point(group ? `group:${group}` : id, own)} onMouseLeave={() => setHover(null)}>
                    <TableCell className="whitespace-nowrap font-medium">
                      <a href={`#/rules?q=${group ? `group:${encodeURIComponent(group)}` : encodeURIComponent(own[0].tag)}`} className="hover:underline">{group || own[0].tag}</a>
                      {group && <span className="ml-1 font-mono text-[11px] text-muted-foreground">×{own.length}</span>}
                    </TableCell>
                    <TableCell className={cn("text-xs", !group && "whitespace-nowrap")}>{own.map((r) => r.node_name).join(", ")}</TableCell>
                    <TableCell className="whitespace-nowrap font-mono text-xs">{[...new Set(own.flatMap((r) => ruleDestinations(r).map((d) => d.key)))].join(", ")}</TableCell>
                    <TableCell className={cn("min-w-56 font-mono text-xs", probe.soft ? "text-warning" : "text-destructive")}>
                      <span className="flex items-center gap-1"><span className="break-words">{probe.err || (probe.soft ? "UDP 无响应" : "探测失败，无错误信息")}</span>{probe.err && <CopyButton text={probe.err} />}</span>
                    </TableCell>
                    <TableCell className="tabular whitespace-nowrap text-right font-mono text-xs text-muted-foreground">{escTime(at)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
