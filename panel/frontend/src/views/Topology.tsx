import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Waypoints } from "lucide-react";
import { api, type Rule } from "@/api";
import { cn, escTime, fmtNumber } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { ruleDestinations } from "@/lib/ruleDestinations";
import { probeView, ruleState } from "@/lib/ruleState";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CopyButton, EmptyState, ErrorBanner, LoadingState, PageHeader } from "@/components/common";

// 客户端 → 中转节点（本机/被控） → 落地；悬停高亮链路，点规则跳到规则页

interface Group { id: number; name: string; online: boolean; rules: Rule[] }
interface Remote { key: string; host: string; port: number; protocols: string[] }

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

const ruleKey = (r: Rule) => `${r.node_id}/${r.tag}`;

type EdgeKind = "run" | "stop" | "fail" | "soft";
const EDGE: Record<EdgeKind, { color: string; label: string; dash?: string }> = {
  run: { color: "hsl(var(--primary))", label: "运行" },
  stop: { color: "hsl(var(--muted-foreground))", label: "停止", dash: "4 4" },
  fail: { color: "hsl(var(--destructive))", label: "异常 / 探测失败" },
  soft: { color: "hsl(var(--warning))", label: "UDP 无响应" },
};

function edgeKind(r: Rule): EdgeKind {
  if ((r.desired_state || "running") === "stopped") return "stop";
  if (ruleState(r).group === "issue") return "fail";
  if (r.probe && !r.probe.ok) return r.probe.soft ? "soft" : "fail";
  return "run";
}

const curve = (x1: number, y1: number, x2: number, y2: number) => {
  const dx = (x2 - x1) * 0.5;
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
};

export function Topology() {
  const request = useCallback((signal: AbortSignal) => api<{ rules: Rule[] }>("/api/rules", { signal }), []);
  const { data, error } = usePolling(request);
  const rules = data?.rules;
  // 规则标签在不同节点上可能相同，用 节点/标签 作键
  const [hover, setHover] = useState<{ rule?: string; remote?: string; node?: number } | null>(null);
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

  const layout = useMemo(() => {
    if (!rules) return null;
    const groups = new Map<number, Group>();
    for (const r of rules) {
      const g = groups.get(r.node_id) || { id: r.node_id, name: r.node_name, online: r.status.active !== "node-offline", rules: [] };
      g.rules.push(r);
      groups.set(r.node_id, g);
    }
    const nodeList = [...groups.values()].sort((a, b) => a.id - b.id);
    const remotes = new Map<string, Remote>();
    const ruleRemotes = new Map<string, string[]>();
    for (const r of rules) {
      const dests = ruleDestinations(r);
      ruleRemotes.set(ruleKey(r), dests.map((d) => d.key));
      for (const d of dests) {
        const ex = remotes.get(d.key);
        if (ex) ex.protocols = [...new Set([...ex.protocols, ...d.protocols])];
        else remotes.set(d.key, { ...d });
      }
    }
    const remoteList = [...remotes.values()];

    const nodeH = (g: Group) => NODE_HEAD + g.rules.length * ROW + 3;
    const totalNodeH = nodeList.reduce((s, g) => s + nodeH(g) + NODE_GAP, -NODE_GAP);
    const totalRemoteH = remoteList.length * (REMOTE_H + REMOTE_GAP) - REMOTE_GAP;
    const H = Math.max(80, totalNodeH, totalRemoteH) + 16;

    let y = (H - totalNodeH) / 2;
    const nodePos = nodeList.map((g) => { const p = { g, y, h: nodeH(g) }; y += p.h + NODE_GAP; return p; });
    let ry = (H - totalRemoteH) / 2;
    const remotePos = new Map(remoteList.map((r) => { const p = { r, y: ry }; ry += REMOTE_H + REMOTE_GAP; return [r.key, p] as const; }));
    return { nodePos, remotePos, ruleRemotes, H };
  }, [rules]);

  if (!rules || !layout) return <LoadingState error={error} />;
  const { nodePos, remotePos, ruleRemotes, H } = layout;
  const clientY = H / 2;

  // 当前悬停涉及的规则集合
  const active = (r: Rule) => {
    if (!hover) return true;
    if (hover.rule) return hover.rule === ruleKey(r);
    if (hover.remote) return ruleRemotes.get(ruleKey(r))?.includes(hover.remote) ?? false;
    if (hover.node !== undefined) return r.node_id === hover.node;
    return true;
  };
  const remoteActive = (key: string) => !hover || rules.some((r) => active(r) && ruleRemotes.get(ruleKey(r))?.includes(key));

  const failed = rules.filter((r) => r.probe && !r.probe.ok && (r.desired_state || "running") === "running");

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
        <span className="tabular font-mono text-[11.5px] text-muted-foreground">{rules.length} 规则 / {nodePos.length} 中转 / {remotePos.size} 落地</span>
      </PageHeader>
      <ErrorBanner message={error} />

      {rules.length === 0 ? <Card><EmptyState icon={Waypoints} title="无规则" /></Card> : (
        <Card className="overflow-hidden p-1.5">
          <div ref={box} className="overflow-x-auto">
            <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="block select-none font-mono text-[11px]" onMouseLeave={() => setHover(null)}>
              {nodePos.map(({ g, y }) => (
                <path key={`c-${g.id}`} d={curve(4 + CLIENT_W, clientY, COL.node, y + NODE_HEAD / 2)} fill="none"
                  stroke="hsl(var(--muted-foreground))" strokeWidth={1} strokeOpacity={!hover || g.rules.some(active) ? 0.5 : 0.08} />
              ))}
              {nodePos.flatMap(({ g, y }) => g.rules.flatMap((r, i) => {
                const k = edgeKind(r);
                const on = active(r);
                return (ruleRemotes.get(ruleKey(r)) || []).map((key) => (
                  <path key={`${ruleKey(r)}-${key}`} d={curve(COL.node + COL.nodeW, y + NODE_HEAD + i * ROW + ROW / 2, COL.remote, remotePos.get(key)!.y + REMOTE_H / 2)}
                    fill="none" stroke={EDGE[k].color} strokeWidth={hover && on ? 2 : 1.25} strokeDasharray={EDGE[k].dash} opacity={on ? 0.8 : 0.08} />
                ));
              }))}

              <g>
                <rect x={4} y={clientY - 13} width={CLIENT_W} height={26} rx={5} className="fill-muted/50 stroke-border" />
                <text x={4 + CLIENT_W / 2} y={clientY + 4} textAnchor="middle" className="fill-foreground font-sans text-[12px]">客户端</text>
              </g>

              {nodePos.map(({ g, y, h }) => {
                const offline = g.id !== 0 && !g.online;
                const right = COL.node + COL.nodeW - 10;
                return (
                  <g key={g.id} opacity={!hover || g.rules.some(active) ? 1 : 0.35} onMouseEnter={() => setHover({ node: g.id })}>
                    <rect x={COL.node} y={y} width={COL.nodeW} height={h} rx={5} className={cn("fill-card", offline ? "stroke-destructive/60" : "stroke-border")} />
                    <line x1={COL.node} x2={COL.node + COL.nodeW} y1={y + NODE_HEAD - 1} y2={y + NODE_HEAD - 1} className="stroke-border" />
                    <circle cx={COL.node + 11} cy={y + 13} r={3} className={offline ? "fill-destructive" : "fill-success"} />
                    <text x={COL.node + 20} y={y + 17} className="fill-foreground font-sans text-[12px] font-semibold">{clip(g.name, COL.nodeW - 120, 7)}</text>
                    <text x={right} y={y + 17} textAnchor="end" className={offline ? "fill-destructive" : "fill-muted-foreground"}>{g.id === 0 ? "主控 " : offline ? "离线 " : ""}{g.rules.length}</text>
                    {g.rules.map((r, i) => {
                      const ry = y + NODE_HEAD + i * ROW;
                      const ty = ry + ROW / 2 + 4;
                      const pv = probeView(r);
                      const st = ruleState(r);
                      const k = edgeKind(r);
                      const key = ruleKey(r);
                      const portX = COL.node + COL.nodeW * 0.38;
                      const tagW = portX - COL.node - 28;
                      const flags = [r.tunnel_exit_id ? "TLS" : "", r.proxy_protocol ? `PROXY v${r.proxy_protocol}` : ""].filter(Boolean).join(" ");
                      const status = st.group !== "running" ? st.label : pv?.label;
                      return (
                        <g key={key} role="link" tabIndex={0} aria-label={`规则 ${r.tag}`} className="cursor-pointer outline-none focus-visible:underline"
                          onMouseEnter={() => setHover({ rule: key })} onMouseLeave={() => setHover({ node: g.id })}
                          onClick={() => openRule(r.tag)} onKeyDown={(e) => { if (e.key === "Enter") openRule(r.tag); }}>
                          <title>{[`${r.tag}  ${r.listen_ip || ""}:${r.listen_port} → ${(ruleRemotes.get(key) || []).join(", ")}`, r.tunnel_exit_id && `TLS 隧道 → ${r.tunnel?.exit_name || `#${r.tunnel_exit_id}`}`, st.label, r.probe?.err].filter(Boolean).join("\n")}</title>
                          <rect x={COL.node + 2} y={ry + 1} width={COL.nodeW - 4} height={ROW - 2} rx={3} className={hover?.rule === key ? "fill-accent" : "fill-transparent"} />
                          <text x={COL.node + 20} y={ty} className="fill-foreground">{clip(r.tag, tagW)}</text>
                          <text x={portX} y={ty} className="fill-muted-foreground">:{r.listen_port}</text>
                          <text x={portX + 52} y={ty} className="fill-muted-foreground text-[10.5px]">{clip(flags, right - portX - 52 - 150, 6.4)}</text>
                          <text x={right - 64} y={ty} textAnchor="end" className="fill-muted-foreground text-[10.5px]">{fmtNumber((r.stats?.conns || 0) + (r.stats?.udp || 0))} conns</text>
                          {status && <text x={right} y={ty} textAnchor="end" fill={k === "run" ? undefined : EDGE[k].color} className={cn(k === "run" && (pv?.tone === "success" ? "fill-success" : pv?.tone === "warning" ? "fill-warning" : "fill-destructive"))}>{status}</text>}
                          <circle cx={COL.node + COL.nodeW} cy={ry + ROW / 2} r={2.5} fill={EDGE[k].color} />
                        </g>
                      );
                    })}
                  </g>
                );
              })}

              {[...remotePos.values()].map(({ r, y }) => {
                const tail = `:${r.port}`;
                return (
                  <g key={r.key} opacity={remoteActive(r.key) ? 1 : 0.35} onMouseEnter={() => setHover({ remote: r.key })}>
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
              {failed.map((r) => (
                <TableRow key={ruleKey(r)} onMouseEnter={() => setHover({ rule: ruleKey(r) })} onMouseLeave={() => setHover(null)}>
                  <TableCell className="whitespace-nowrap font-medium"><a href={`#/rules?q=${encodeURIComponent(r.tag)}`} className="hover:underline">{r.tag}</a></TableCell>
                  <TableCell className="whitespace-nowrap text-xs">{r.node_name}</TableCell>
                  <TableCell className="whitespace-nowrap font-mono text-xs">{ruleDestinations(r).map((d) => `${d.host}:${d.port}`).join(", ")}</TableCell>
                  <TableCell className={cn("min-w-56 font-mono text-xs", r.probe!.soft ? "text-warning" : "text-destructive")}>
                    <span className="flex items-center gap-1"><span className="break-words">{r.probe!.err || (r.probe!.soft ? "UDP 无响应" : "探测失败，无错误信息")}</span>{r.probe!.err && <CopyButton text={r.probe!.err} />}</span>
                  </TableCell>
                  <TableCell className="tabular whitespace-nowrap text-right font-mono text-xs text-muted-foreground">{escTime(r.probe!.at)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
