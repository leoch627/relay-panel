import { useCallback, useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Search } from "lucide-react";
import { api, type NodeInfo, type TrafficData } from "@/api";
import { cn, fmtBytes, fmtNumber } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Skeleton } from "@/components/ui/misc";
import { Tooltip } from "@/components/ui/tooltip";
import { ErrorBanner, PageHeader } from "@/components/common";
import { ChartLegend, TrafficChart } from "@/components/traffic-chart";

const RANGES: [string, string][] = [["24h", "1h"], ["7d", "1d"], ["30d", "1d"], ["365d", "1w"]];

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

  return (
    <div>
      <div className="overflow-x-auto pb-1">
        <div className="inline-grid gap-y-1" style={{ gridTemplateColumns: "auto 1fr" }}>
          <div />
          <div className="relative h-3.5 text-[10px] text-muted-foreground">
            {months.map((m) => <span key={m.col} className="absolute" style={{ left: m.col * 10 }}>{m.label}</span>)}
          </div>
          <div className="grid grid-rows-7 gap-[2px] pr-2 text-[8px] leading-[8px] text-muted-foreground">
            {["", "一", "", "三", "", "五", ""].map((d, i) => <span key={i} className="h-2">{d}</span>)}
          </div>
          <div className="flex gap-[2px]">
            {weeks.map((col, w) => (
              <div key={w} className="grid grid-rows-7 gap-[2px]">
                {col.map((c) => c.future ? <div key={c.key} className="h-2 w-2" /> : (
                  <Tooltip key={c.key} content={`${c.key} · ${fmtBytes(c.v)}`}>
                    <div className={cn("h-2 w-2 rounded-[2px] ring-1 ring-inset ring-black/[0.04] hover:ring-foreground/50 dark:ring-white/[0.04]", LEVELS[level(c.v, quartiles)])} />
                  </Tooltip>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        <span>365d 合计 <b className="tabular font-mono font-medium text-foreground">{fmtBytes(total)}</b>，有流量 {activeDays} 天</span>
        <span className="flex items-center gap-1.5">少{LEVELS.map((c) => <i key={c} className={cn("h-2 w-2 rounded-[2px]", c)} />)}多</span>
      </div>
    </div>
  );
}

type SortKey = "name" | "sub" | "down" | "up" | "total" | "conns";
interface Row { key: string; name: string; sub: string; href?: string; down: number; up: number; total: number; conns: number }

const num = "tabular whitespace-nowrap text-right font-mono text-xs";

function RankTable({ rows, nameLabel, subLabel, grand, empty }: { rows: Row[]; nameLabel: string; subLabel: string; grand: number; empty: string }) {
  const [sort, setSort] = useState<{ key: SortKey; asc: boolean }>({ key: "total", asc: false });
  const sorted = useMemo(() => {
    const dir = sort.asc ? 1 : -1;
    return [...rows].sort((a, b) => {
      const x = a[sort.key], y = b[sort.key];
      return dir * (typeof x === "string" ? x.localeCompare(String(y), "zh-CN", { numeric: true }) : x - Number(y)) || a.name.localeCompare(b.name);
    });
  }, [rows, sort]);
  const head = (key: SortKey, label: ReactNode, right = true) => {
    const on = sort.key === key;
    const Arrow = sort.asc ? ArrowUp : ArrowDown;
    return (
      <TableHead className={right ? "text-right" : undefined} aria-sort={on ? (sort.asc ? "ascending" : "descending") : "none"}>
        <button onClick={() => setSort({ key, asc: on ? !sort.asc : key === "name" || key === "sub" })} className={cn("inline-flex items-center gap-0.5 hover:text-foreground", on && "text-foreground")}>
          {label}{on && <Arrow className="h-3 w-3" />}
        </button>
      </TableHead>
    );
  };
  return (
    <Table>
      <TableHeader><TableRow className="hover:bg-transparent">
        {head("name", nameLabel, false)}{head("sub", subLabel, false)}{head("down", "下载")}{head("up", "上传")}{head("total", "合计")}
        <TableHead className="text-right">占比</TableHead>{head("conns", "新建连接")}
      </TableRow></TableHeader>
      <TableBody>
        {sorted.map((g) => (
          <TableRow key={g.key} className="[&>td]:h-8 [&>td]:py-0">
            <TableCell className="max-w-56 truncate font-medium" title={g.name}>{g.href ? <a href={g.href} className="hover:underline">{g.name}</a> : g.name}</TableCell>
            <TableCell className="max-w-40 truncate text-xs text-muted-foreground" title={g.sub}>{g.sub}</TableCell>
            <TableCell className={num}>{fmtBytes(g.down)}</TableCell>
            <TableCell className={num}>{fmtBytes(g.up)}</TableCell>
            <TableCell className={cn(num, "font-semibold")}>{fmtBytes(g.total)}</TableCell>
            <TableCell className={cn(num, "text-muted-foreground")}>{((g.total / grand) * 100).toFixed(1)}%</TableCell>
            <TableCell className={num}>{fmtNumber(g.conns)}</TableCell>
          </TableRow>
        ))}
        {!sorted.length && <TableRow><TableCell colSpan={7} className="text-xs text-muted-foreground">{empty}</TableCell></TableRow>}
      </TableBody>
    </Table>
  );
}

export function Traffic() {
  const [range, setRange] = useState("24h");
  const [q, setQ] = useState("");

  const request = useCallback((signal: AbortSignal) => api<TrafficData>(`/api/traffic?range=${range}`, { signal }), [range]);
  const nodesReq = useCallback((signal: AbortSignal) => api<{ nodes: NodeInfo[] }>("/api/nodes", { signal }).then((d) => d.nodes || []), []);
  const { data, error } = usePolling(request, 30000);
  const { data: nodes } = usePolling(nodesReq, 60000);
  const d = data && data.range === range ? data : null;
  const nodeName = useCallback((id: number) => (id === 0 ? "本机" : nodes?.find((n) => n.id === id)?.name || `#${id}`), [nodes]);

  const { byRule, byNode, grand } = useMemo(() => {
    const byRule: Row[] = [];
    const m = new Map<number, Row & { count: number }>();
    for (const r of d?.rows || []) {
      const total = r.up + r.down;
      byRule.push({ key: `${r.node_id}/${r.tag}`, name: r.tag, sub: nodeName(r.node_id), href: `#/rules?q=${encodeURIComponent(r.tag)}`, up: r.up, down: r.down, total, conns: r.conns });
      const g = m.get(r.node_id) || { key: String(r.node_id), name: nodeName(r.node_id), sub: "", up: 0, down: 0, total: 0, conns: 0, count: 0 };
      g.up += r.up; g.down += r.down; g.total += total; g.conns += r.conns; g.count++;
      m.set(r.node_id, g);
    }
    return { byRule, byNode: [...m.values()].map((g) => ({ ...g, sub: String(g.count) })), grand: byRule.reduce((s, g) => s + g.total, 0) || 1 };
  }, [d, nodeName]);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = byRule.filter((r) => words.every((w) => `${r.name} ${r.sub}`.toLowerCase().includes(w)));
  const step = RANGES.find(([k]) => k === range)![1];
  const metrics: [string, string][] = d ? [
    ["下载", fmtBytes(d.totals.down)], ["上传", fmtBytes(d.totals.up)], ["合计", fmtBytes(d.totals.up + d.totals.down)], ["新建连接", fmtNumber(d.totals.conns)],
  ] : [];

  return (
    <div>
      <PageHeader title="流量统计" actions={
        <Tabs value={range} onValueChange={setRange}>
          <TabsList aria-label="时间范围">{RANGES.map(([k]) => <TabsTrigger key={k} value={k} className="font-mono">{k}</TabsTrigger>)}</TabsList>
        </Tabs>
      }>
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 max-sm:order-last max-sm:w-full">
          {metrics.map(([k, v]) => <span key={k} className="whitespace-nowrap text-xs text-muted-foreground">{k} <b className="tabular font-mono text-[13px] font-semibold text-foreground">{v}</b></span>)}
        </div>
      </PageHeader>
      <ErrorBanner message={error} />

      <Card>
        <div className="flex h-8 items-center border-b px-2.5"><h2 className="text-xs font-semibold">趋势</h2><span className="ml-2 font-mono text-[11px] text-muted-foreground">{range} / {step}</span><div className="ml-auto"><ChartLegend /></div></div>
        <div className="p-1.5">{d ? <TrafficChart points={d.points} range={range} height={220} /> : <Skeleton className="h-[220px]" />}</div>
      </Card>

      <div className="mt-2 grid items-start gap-2 min-[1400px]:grid-cols-[minmax(0,1fr)_minmax(0,576px)]">
        <Card className="min-w-0 overflow-hidden">
          <div className="flex h-9 items-center gap-2 border-b px-2.5">
            <h2 className="shrink-0 text-xs font-semibold">按规则</h2>
            <span className="tabular font-mono text-[11px] text-muted-foreground">{words.length ? `${shown.length}/` : ""}{byRule.length}</span>
            <div className="relative ml-auto w-48">
              <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-muted-foreground" />
              <Input aria-label="搜索规则或节点" placeholder="标签 / 节点" className="h-[26px] pl-7 text-xs" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setQ(""); }} />
            </div>
          </div>
          {d ? <RankTable rows={shown} nameLabel="规则" subLabel="节点" grand={grand} empty={words.length ? "无匹配" : "无流量"} /> : <Skeleton className="m-2 h-32" />}
        </Card>

        <div className="grid min-w-0 items-start gap-2 max-[1399px]:order-first lg:max-[1399px]:grid-cols-[minmax(0,1fr)_minmax(0,576px)]">
          <Card className="min-w-0 overflow-hidden">
            <div className="flex h-8 items-center gap-2 border-b px-2.5"><h2 className="text-xs font-semibold">按节点</h2><span className="tabular font-mono text-[11px] text-muted-foreground">{byNode.length}</span></div>
            {d ? <RankTable rows={byNode} nameLabel="节点" subLabel="规则数" grand={grand} empty="无流量" /> : <Skeleton className="m-2 h-16" />}
          </Card>
          <Card className="min-w-0">
            <div className="flex h-8 items-center border-b px-2.5"><h2 className="text-xs font-semibold">每日</h2></div>
            <div className="p-2.5">{d ? <Heatmap days={d.heatmap} /> : <Skeleton className="h-24" />}</div>
          </Card>
        </div>
      </div>
    </div>
  );
}
