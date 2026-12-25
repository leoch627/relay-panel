import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BarChart3 } from "lucide-react";
import { api, type NodeInfo, type TrafficData } from "@/api";
import { cn, fmtBytes, fmtNumber } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Meter, Skeleton } from "@/components/ui/misc";
import { Tooltip } from "@/components/ui/tooltip";
import { EmptyState, ErrorBanner, PageHeader } from "@/components/common";
import { TrafficChart } from "@/components/traffic-chart";

const RANGES = [["24h", "24 小时"], ["7d", "7 天"], ["30d", "30 天"], ["365d", "一年"]] as const;
interface Group { key: string; name: string; sub: string; up: number; down: number; conns: number }

const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const LEVELS = ["bg-muted", "bg-primary/25", "bg-primary/45", "bg-primary/70", "bg-primary"];

// 按分位数分级：个别极端日不会把其它日期都压成最浅色
function level(v: number, q: number[]) {
  if (v <= 0) return 0;
  return v <= q[0] ? 1 : v <= q[1] ? 2 : v <= q[2] ? 3 : 4;
}

function Heatmap({ days }: { days: { date: string; up: number; down: number }[] }) {
  const { weeks, months, quartiles, total, activeDays } = useMemo(() => {
    const map = new Map(days.map((d) => [d.date, d.up + d.down]));
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const end = new Date(today); end.setDate(end.getDate() + (6 - end.getDay()));
    const start = new Date(end); start.setDate(start.getDate() - 53 * 7 + 1);
    const vals = [...map.values()].filter((v) => v > 0).sort((a, b) => a - b);
    const at = (p: number) => vals[Math.min(vals.length - 1, Math.floor(vals.length * p))] || 0;
    const weeks: { key: string; v: number; future: boolean }[][] = [];
    const months: { col: number; label: string }[] = [];
    let lastMonth = -1;
    for (let w = 0; w < 53; w++) {
      const col = [];
      for (let dow = 0; dow < 7; dow++) {
        const day = new Date(start); day.setDate(start.getDate() + w * 7 + dow);
        const key = dayKey(day);
        if (dow === 0 && day.getMonth() !== lastMonth) {
          lastMonth = day.getMonth();
          // 起始列只露出几天的月份不标注，避免与下个月的标签重叠
          if (months.length && w - months[months.length - 1].col < 3) months.pop();
          months.push({ col: w, label: `${day.getMonth() + 1}月` });
        }
        col.push({ key, v: map.get(key) || 0, future: day > today });
      }
      weeks.push(col);
    }
    return { weeks, months, quartiles: [at(0.25), at(0.5), at(0.75)], total: vals.reduce((a, b) => a + b, 0), activeDays: vals.length };
  }, [days]);

  // 手机放不下一整年，先露出最近的日子
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { const el = scroller.current; if (el) el.scrollLeft = el.scrollWidth; }, []);

  return (
    <div>
      <div ref={scroller} className="overflow-x-auto pb-2">
        <div className="inline-grid gap-y-1.5" style={{ gridTemplateColumns: "auto 1fr" }}>
          <div />
          <div className="relative h-4 text-[11px] text-muted-foreground">
            {months.map((m) => <span key={m.col} className="absolute" style={{ left: m.col * 15 }}>{m.label}</span>)}
          </div>
          <div className="grid grid-rows-7 gap-[3px] pr-2 text-[10px] leading-3 text-muted-foreground">
            {["", "一", "", "三", "", "五", ""].map((d, i) => <span key={i} className="h-3">{d}</span>)}
          </div>
          <div className="flex gap-[3px]">
            {weeks.map((col, w) => (
              <div key={w} className="grid grid-rows-7 gap-[3px]">
                {col.map((c) => c.future ? <div key={c.key} className="h-3 w-3" /> : (
                  <Tooltip key={c.key} content={`${c.key} · ${fmtBytes(c.v)}`}>
                    <div className={cn("h-3 w-3 rounded-[3px] ring-1 ring-inset ring-black/[0.04] transition-transform hover:scale-125 dark:ring-white/[0.04]", LEVELS[level(c.v, quartiles)])} />
                  </Tooltip>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
        <span>一共 <b className="tabular font-medium text-foreground">{fmtBytes(total)}</b>，有流量 {activeDays} 天</span>
        <span className="flex items-center gap-1.5">少{LEVELS.map((c) => <i key={c} className={cn("h-3 w-3 rounded-[3px]", c)} />)}多</span>
      </div>
    </div>
  );
}

const TOP = 10;

export function Traffic() {
  const [range, setRange] = useState("24h");
  const [groupMode, setGroupMode] = useState<"rule" | "node">("rule");
  const [showAll, setShowAll] = useState(false);

  const request = useCallback((signal: AbortSignal) => api<TrafficData>(`/api/traffic?range=${range}`, { signal }), [range]);
  const nodesReq = useCallback((signal: AbortSignal) => api<{ nodes: NodeInfo[] }>("/api/nodes", { signal }).then((d) => d.nodes || []), []);
  const { data, error } = usePolling(request, 30000);
  const { data: nodes } = usePolling(nodesReq, 60000);
  const d = data && data.range === range ? data : null;
  const nodeName = useCallback((id: number) => id === 0 ? "面板本机" : nodes?.find((n) => n.id === id)?.name || (nodes ? "已删除的中转机" : "…"), [nodes]);

  const groups = useMemo<Group[]>(() => {
    if (!d) return [];
    const list: Group[] = [];
    if (groupMode === "rule") for (const r of d.rows) list.push({ ...r, key: `${r.tag}/${r.node_id}`, name: r.tag, sub: nodeName(r.node_id) });
    else {
      const m = new Map<number, Group & { count: number }>();
      for (const r of d.rows) {
        const g = m.get(r.node_id) || { key: String(r.node_id), name: nodeName(r.node_id), sub: "", up: 0, down: 0, conns: 0, count: 0 };
        g.up += r.up; g.down += r.down; g.conns += r.conns; g.count++; g.sub = `${g.count} 条转发`;
        m.set(r.node_id, g);
      }
      list.push(...m.values());
    }
    return list.sort((a, b) => b.up + b.down - (a.up + a.down));
  }, [d, groupMode, nodeName]);
  const grand = groups.reduce((s, g) => s + g.up + g.down, 0) || 1;
  const shown = showAll ? groups : groups.slice(0, TOP);
  const num = "tabular whitespace-nowrap text-right text-[13px]";

  return (
    <div>
      <PageHeader
        title="流量"
        actions={
          <Tabs value={range} onValueChange={setRange}>
            <TabsList>{RANGES.map(([k, label]) => <TabsTrigger key={k} value={k}>{label}</TabsTrigger>)}</TabsList>
          </Tabs>
        }
      />
      <ErrorBanner message={error} />

      <div className="space-y-4">
        <Card className="min-w-0">
          <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4 p-5 pb-4">
            <div>
              <div className="text-[13px] text-muted-foreground">一共用了</div>
              {d ? <div className="tabular mt-1 text-3xl font-semibold tracking-tight">{fmtBytes(d.totals.up + d.totals.down)}</div> : <Skeleton className="mt-1 h-9 w-32" />}
            </div>
            <dl className="flex gap-x-8 text-[13px]">
              {([["下载", d && fmtBytes(d.totals.down), "bg-chart-1"], ["上传", d && fmtBytes(d.totals.up), "bg-chart-2"], ["连接次数", d && fmtNumber(d.totals.conns), ""]] as const).map(([label, v, color]) => (
                <div key={label} className={cn(!color && "max-sm:hidden")}>
                  <dt className="flex items-center gap-1.5 text-muted-foreground">{color && <i className={cn("h-2.5 w-2.5 rounded-sm", color)} />}{label}</dt>
                  <dd className="tabular mt-1 text-base font-medium">{v ?? <Skeleton className="h-6 w-16" />}</dd>
                </div>
              ))}
            </dl>
          </div>
          <CardContent className="pl-2">{d ? <TrafficChart points={d.points} range={range} height={280} /> : <Skeleton className="ml-3 h-[280px]" />}</CardContent>
        </Card>

        <Card className="min-w-0 overflow-hidden">
          <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0">
            <CardTitle>谁用得最多</CardTitle>
            <Tabs value={groupMode} onValueChange={(v) => { setGroupMode(v as "rule" | "node"); setShowAll(false); }}>
              <TabsList><TabsTrigger value="rule">按转发</TabsTrigger><TabsTrigger value="node">按中转机</TabsTrigger></TabsList>
            </Tabs>
          </CardHeader>
          {!d ? <CardContent><Skeleton className="h-40" /></CardContent> : !groups.length ? (
            <EmptyState icon={BarChart3} title="这段时间没有流量" description="有人用了以后，约 1 分钟会显示在这里" />
          ) : (
            <>
              <Table>
                <TableHeader><TableRow className="hover:bg-transparent">
                  <TableHead className="px-5">{groupMode === "rule" ? "转发" : "中转机"}</TableHead>
                  <TableHead className="w-56 max-lg:hidden" />
                  <TableHead className="text-right max-md:hidden">下载</TableHead>
                  <TableHead className="text-right max-md:hidden">上传</TableHead>
                  <TableHead className="text-right max-md:hidden">连接次数</TableHead>
                  <TableHead className="px-5 text-right">合计</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {shown.map((g) => {
                    const pct = ((g.up + g.down) / grand) * 100;
                    return (
                      <TableRow key={g.key}>
                        <TableCell className="max-w-0 px-5 max-lg:w-full lg:w-1/3">
                          {groupMode === "rule"
                            ? <a href={`#/rules?q=${encodeURIComponent(g.name)}`} className="block truncate font-medium hover:text-primary hover:underline">{g.name}</a>
                            : <div className="truncate font-medium">{g.name}</div>}
                          <div className="truncate text-xs text-muted-foreground">{g.sub}</div>
                          <Meter value={pct} tone="primary" className="mt-2 lg:hidden" />
                        </TableCell>
                        <TableCell className="max-lg:hidden"><Meter value={pct} tone="primary" /></TableCell>
                        <TableCell className={cn(num, "max-md:hidden")}>{fmtBytes(g.down)}</TableCell>
                        <TableCell className={cn(num, "max-md:hidden")}>{fmtBytes(g.up)}</TableCell>
                        <TableCell className={cn(num, "text-muted-foreground max-md:hidden")}>{fmtNumber(g.conns)}</TableCell>
                        <TableCell className={cn(num, "px-5")}><div className="font-semibold">{fmtBytes(g.up + g.down)}</div><div className="text-xs text-muted-foreground">{pct.toFixed(pct < 10 ? 1 : 0)}%</div></TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
              {groups.length > TOP && <div className="border-t p-2 text-center"><Button variant="ghost" size="sm" onClick={() => setShowAll(!showAll)}>{showAll ? "收起" : `显示全部 ${groups.length} 条`}</Button></div>}
            </>
          )}
        </Card>

        <Card className="min-w-0">
          <CardHeader><CardTitle>过去一年每天的用量</CardTitle></CardHeader>
          <CardContent>{d ? <Heatmap days={d.heatmap} /> : <Skeleton className="h-32" />}</CardContent>
        </Card>
      </div>
    </div>
  );
}
