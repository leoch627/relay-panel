import { useCallback, useMemo, useState } from "react";
import { ArrowRight, Waypoints } from "lucide-react";
import { api, type Rule } from "@/api";
import { cn } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { useMedia, WIDE } from "@/lib/useMedia";
import { ruleDestinations } from "@/lib/ruleDestinations";
import { toneText, type Tone } from "@/lib/ruleState";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState, ErrorBanner, LoadingState, PageHeader, StatusDot } from "@/components/common";
import { hostPort, isOffline, nodeLabel, ruleView } from "@/views/rules/ruleView";

// 用户 → 中转机 → 落地机；悬停转发或落地机高亮对应线路，窄屏换成按中转机分组的列表

interface Group { id: number; name: string; online: boolean; rules: Rule[] }
interface Remote { key: string; host: string; port: number; protocols: string[] }

const COL = { client: 0, clientW: 132, node: 220, nodeW: 280, remote: 610, remoteW: 250 };
const W = COL.remote + COL.remoteW + 2;
const NODE_HEAD = 50, ROW = 30, NODE_GAP = 18, REMOTE_H = 52, REMOTE_GAP = 12;

type EdgeKind = "run" | "stop" | "fail" | "soft";
const EDGE: Record<EdgeKind, { color: string; label: string; dash?: string }> = {
  run: { color: "hsl(var(--primary))", label: "正常" },
  stop: { color: "hsl(var(--muted-foreground))", label: "已停止", dash: "5 5" },
  fail: { color: "hsl(var(--destructive))", label: "连不上" },
  soft: { color: "hsl(var(--warning))", label: "UDP 没有回应" },
};

function edgeKind(r: Rule): EdgeKind {
  const v = ruleView(r);
  if (v.group === "stopped" || v.label === "流量用完") return "stop";
  if (v.group === "issue") return "fail";
  return v.detailTone === "warning" && r.probe?.soft && !r.probe.ok ? "soft" : "run";
}

// 正常的只写延迟，其他情况写原因
function brief(r: Rule): { text: string; tone: Tone } {
  const v = ruleView(r);
  return { text: v.detail || v.label, tone: v.detailTone || v.tone };
}

const cutText = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const openRule = (r: Rule) => { location.hash = `#/rules?q=${encodeURIComponent(r.tag)}`; };
const fillTone: Record<Tone, string> = { success: "fill-success", warning: "fill-warning", destructive: "fill-destructive", secondary: "fill-muted-foreground", info: "fill-info" };

function Legend() {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
      {(Object.keys(EDGE) as EdgeKind[]).map((k) => (
        <span key={k} className="flex items-center gap-1.5">
          <svg aria-hidden width="18" height="6"><line x1="0" y1="3" x2="18" y2="3" stroke={EDGE[k].color} strokeWidth="2" strokeDasharray={EDGE[k].dash} /></svg>
          {EDGE[k].label}
        </span>
      ))}
    </div>
  );
}

function NodeList({ groups }: { groups: Group[] }) {
  return (
    <div className="grid items-start gap-3 md:grid-cols-2">
      {groups.map((g) => (
        <Card key={g.id} className="overflow-hidden">
          <div className="flex items-center gap-2 border-b bg-muted/40 px-4 py-3 text-sm">
            <StatusDot tone={g.online ? "success" : "destructive"} />
            <span className="min-w-0 truncate font-medium">{g.name}</span>
            {!g.online && <span className="shrink-0 text-xs text-destructive">离线</span>}
            <span className="ml-auto shrink-0 text-xs text-muted-foreground">{g.rules.length} 条转发</span>
          </div>
          <ul className="divide-y">
            {g.rules.map((r) => {
              const b = brief(r);
              const dests = ruleDestinations(r);
              return (
                <li key={r.tag}>
                  <button type="button" onClick={() => openRule(r)} className="block w-full px-4 py-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50">
                    <span className="flex items-baseline justify-between gap-3">
                      <span className="min-w-0 truncate text-[13px] font-medium">{r.tag}</span>
                      <span className={cn("tabular shrink-0 text-xs", toneText[b.tone])}>{b.text}</span>
                    </span>
                    <span className="mt-1 flex items-start gap-2 font-mono text-xs text-muted-foreground">
                      <span>{r.listen_port}</span>
                      <ArrowRight aria-label="转到" className="mt-0.5 h-3 w-3 shrink-0" />
                      <span className="min-w-0 break-all">
                        {dests.map((d) => <span key={d.key} className="block">{hostPort(d.host, d.port)}{dests.length > 1 && ` ${d.protocols.join("、")}`}</span>)}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </Card>
      ))}
    </div>
  );
}

const curve = (x1: number, y1: number, x2: number, y2: number) => {
  const dx = (x2 - x1) * 0.5;
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
};

export function Topology() {
  const request = useCallback((signal: AbortSignal) => api<{ rules: Rule[] }>("/api/rules", { signal }), []);
  const { data, error } = usePolling(request);
  const rules = data?.rules;
  const wide = useMedia(WIDE);
  const [hover, setHover] = useState<{ tag?: string; remote?: string; node?: number } | null>(null);

  const layout = useMemo(() => {
    if (!rules) return null;
    const groups = new Map<number, Group>();
    for (const r of rules) {
      const g = groups.get(r.node_id) || { id: r.node_id, name: nodeLabel(r), online: !isOffline(r), rules: [] };
      g.rules.push(r);
      groups.set(r.node_id, g);
    }
    const nodeList = [...groups.values()].sort((a, b) => a.id - b.id);
    const remotes = new Map<string, Remote>();
    const ruleRemotes = new Map<string, string[]>();
    for (const r of rules) {
      const dests = ruleDestinations(r);
      ruleRemotes.set(r.tag, dests.map((d) => d.key));
      for (const d of dests) {
        const ex = remotes.get(d.key);
        if (ex) ex.protocols = [...new Set([...ex.protocols, ...d.protocols])];
        else remotes.set(d.key, { ...d });
      }
    }
    const remoteList = [...remotes.values()];

    const nodeH = (g: Group) => NODE_HEAD + g.rules.length * ROW + 8;
    const totalNodeH = nodeList.reduce((s, g) => s + nodeH(g) + NODE_GAP, -NODE_GAP);
    const totalRemoteH = remoteList.length * (REMOTE_H + REMOTE_GAP) - REMOTE_GAP;
    const H = Math.max(260, totalNodeH, totalRemoteH) + 24;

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
    if (hover.tag) return hover.tag === r.tag;
    if (hover.remote) return ruleRemotes.get(r.tag)?.includes(hover.remote) ?? false;
    if (hover.node !== undefined) return r.node_id === hover.node;
    return true;
  };
  const remoteActive = (key: string) => !hover || rules.some((r) => active(r) && ruleRemotes.get(r.tag)?.includes(key));

  return (
    <div>
      <PageHeader title="线路图" description="用户从哪台中转机进来，最后到哪台落地机。" />
      <ErrorBanner message={error} />

      {rules.length === 0 ? (
        <Card><EmptyState icon={Waypoints} title="还没有转发" description="建好转发后，线路会自动画在这里。" action={<Button size="sm" onClick={() => { location.hash = "#/rules"; }}>去新建转发</Button>} /></Card>
      ) : !wide ? (
        <NodeList groups={nodePos.map((p) => p.g)} />
      ) : (
        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3">
            <Legend />
            <span className="text-xs text-muted-foreground">{rules.length} 条转发 · {nodePos.length} 台中转机 · {remotePos.size} 个落地地址</span>
          </div>
          <div className="bg-grid bg-muted/20 p-6 [background-size:24px_24px]">
            <svg viewBox={`-4 0 ${W + 8} ${H}`} className="mx-auto w-full max-w-[1100px] select-none" style={{ height: "auto" }} onMouseLeave={() => setHover(null)}>
              {/* 边：用户 → 中转机 */}
              {nodePos.map(({ g, y }) => (
                <path key={`c-${g.id}`} d={curve(COL.clientW, clientY, COL.node, y + NODE_HEAD / 2)} fill="none"
                  stroke="hsl(var(--muted-foreground))" strokeWidth={1.5} strokeOpacity={!hover || g.rules.some(active) ? 0.45 : 0.08} className="transition-[stroke-opacity]" />
              ))}
              {/* 边：转发 → 落地机 */}
              {nodePos.flatMap(({ g, y }) => g.rules.flatMap((r, i) => {
                const sy = y + NODE_HEAD + i * ROW + ROW / 2;
                const k = edgeKind(r);
                const on = active(r);
                return (ruleRemotes.get(r.tag) || []).map((key) => {
                  const rp = remotePos.get(key)!;
                  const d = curve(COL.node + COL.nodeW, sy, COL.remote, rp.y + REMOTE_H / 2);
                  return (
                    <g key={`${r.tag}-${key}`} className="transition-opacity" opacity={on ? 1 : 0.08}>
                      <path d={d} fill="none" stroke={EDGE[k].color} strokeWidth={hover && on ? 2.4 : 1.6} strokeDasharray={EDGE[k].dash} strokeOpacity={0.85} />
                      {k === "run" && on && <path d={d} fill="none" stroke={EDGE[k].color} strokeWidth={2} strokeDasharray="2 18" strokeLinecap="round" className="animate-flow" />}
                    </g>
                  );
                });
              }))}

              {/* 用户 */}
              <g>
                <rect x={COL.client} y={clientY - 30} width={COL.clientW} height={60} rx={14} className="fill-card stroke-border" strokeWidth={1} />
                <circle cx={COL.client + 26} cy={clientY} r={11} className="fill-primary/10" />
                <circle cx={COL.client + 26} cy={clientY} r={4} className="fill-primary" />
                <text x={COL.client + 46} y={clientY - 3} className="fill-foreground text-[13px] font-semibold">用户</text>
                <text x={COL.client + 46} y={clientY + 14} className="fill-muted-foreground text-[11px]">从这里连进来</text>
                <circle cx={COL.clientW} cy={clientY} r={3.5} className="fill-card stroke-muted-foreground" strokeWidth={1.5} />
              </g>

              {/* 中转机 */}
              {nodePos.map(({ g, y, h }) => {
                const on = !hover || g.rules.some(active);
                const offline = g.id !== 0 && !g.online;
                return (
                  <g key={g.id} opacity={on ? 1 : 0.35} className="transition-opacity" onMouseEnter={() => setHover({ node: g.id })}>
                    <rect x={COL.node} y={y} width={COL.nodeW} height={h} rx={14} className={cn("fill-card", offline ? "stroke-destructive/60" : "stroke-border")} strokeWidth={1} />
                    <rect x={COL.node} y={y} width={COL.nodeW} height={NODE_HEAD - 6} rx={14} className="fill-muted/50" />
                    <circle cx={COL.node + 18} cy={y + 22} r={4} className={g.id === 0 ? "fill-primary" : offline ? "fill-destructive" : "fill-success"} />
                    <text x={COL.node + 30} y={y + 26} className="fill-foreground text-[13px] font-semibold">{cutText(g.name, 20)}</text>
                    <text x={COL.node + COL.nodeW - 14} y={y + 26} textAnchor="end" className="fill-muted-foreground text-[11px]">
                      {offline ? "离线 · " : ""}{g.rules.length} 条
                    </text>
                    <circle cx={COL.node} cy={y + NODE_HEAD / 2} r={3.5} className="fill-card stroke-muted-foreground" strokeWidth={1.5} />
                    {g.rules.map((r, i) => {
                      const ry = y + NODE_HEAD + i * ROW;
                      const b = brief(r);
                      const k = edgeKind(r);
                      const isHover = hover?.tag === r.tag;
                      return (
                        <g key={r.tag} onMouseEnter={(e) => { e.stopPropagation(); setHover({ tag: r.tag }); }} onMouseLeave={() => setHover({ node: g.id })} onClick={() => openRule(r)} className="cursor-pointer">
                          <title>{`${r.tag}，点击查看`}</title>
                          <rect x={COL.node + 6} y={ry + 2} width={COL.nodeW - 12} height={ROW - 4} rx={7} className={isHover ? "fill-accent" : "fill-transparent"} />
                          <text x={COL.node + 18} y={ry + ROW / 2 + 4} className="fill-foreground font-mono text-[11.5px] font-medium">{cutText(r.tag, 15)}</text>
                          <text x={COL.node + 132} y={ry + ROW / 2 + 4} className="fill-muted-foreground font-mono text-[11px]">{r.listen_port}</text>
                          <text x={COL.node + COL.nodeW - 18} y={ry + ROW / 2 + 4} textAnchor="end" className={cn("text-[10.5px]", fillTone[b.tone])}>{b.text}</text>
                          <circle cx={COL.node + COL.nodeW} cy={ry + ROW / 2} r={3.5} fill={EDGE[k].color} className="stroke-card" strokeWidth={1.5} />
                        </g>
                      );
                    })}
                  </g>
                );
              })}

              {/* 落地机 */}
              {[...remotePos.values()].map(({ r, y }) => {
                const on = remoteActive(r.key);
                return (
                  <g key={r.key} opacity={on ? 1 : 0.35} className="transition-opacity" onMouseEnter={() => setHover({ remote: r.key })}>
                    <rect x={COL.remote} y={y} width={COL.remoteW} height={REMOTE_H} rx={12} className="fill-card stroke-border" strokeWidth={1} />
                    <text x={COL.remote + 16} y={y + 22} className="fill-foreground font-mono text-[12px] font-medium">{cutText(r.host, 28)}</text>
                    <text x={COL.remote + 16} y={y + 39} className="fill-muted-foreground text-[11px]">端口 {r.port}{r.protocols.length === 1 && ` · 仅 ${r.protocols[0]}`}</text>
                    <circle cx={COL.remote} cy={y + REMOTE_H / 2} r={3.5} className="fill-card stroke-muted-foreground" strokeWidth={1.5} />
                  </g>
                );
              })}
            </svg>
          </div>
        </Card>
      )}
    </div>
  );
}
