import { useCallback, useMemo } from "react";
import { AlertTriangle, ArrowLeftRight, ArrowRight, Check, CheckCircle2, ChevronRight, CircleSlash } from "lucide-react";
import { api, type NodeInfo, type Overview, type Rule, type TrafficData } from "@/api";
import { cn, fmtBytes } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { ruleView } from "@/views/rules/ruleView";
import { findProblems, type Problem } from "@/lib/problems";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/misc";
import { ErrorBanner, LoadingState } from "@/components/common";
import { ChartLegend, TrafficChart } from "@/components/traffic-chart";

type Nav = (v: string) => void;

function ProblemList({ items, onNavigate }: { items: Problem[]; onNavigate: Nav }) {
  return (
    <ul className="divide-y border-t">
      {items.map((p) => (
        <li key={p.key}>
          <button type="button" onClick={() => onNavigate(p.to)} className="flex w-full items-center gap-3 px-5 py-3.5 text-left transition-colors hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none">
            <span className={cn("h-2 w-2 shrink-0 rounded-full", p.tone === "destructive" ? "bg-destructive" : "bg-warning")} />
            <span className="min-w-0 flex-1">
              <span className="block break-words text-sm font-medium">{p.title}</span>
              <span className="mt-0.5 block text-[13px] text-muted-foreground">{p.fix}</span>
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
          </button>
        </li>
      ))}
    </ul>
  );
}

function Step({ n, done, active, title, desc, action }: { n: number; done?: boolean; active?: boolean; title: string; desc: string; action?: React.ReactNode }) {
  return (
    <li className="flex items-start gap-4 px-5 py-4">
      <span className={cn("grid h-7 w-7 shrink-0 place-items-center rounded-full text-[13px] font-semibold",
        done ? "bg-success/15 text-success" : active ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground")}>
        {done ? <><Check className="h-4 w-4" /><span className="sr-only">已完成</span></> : n}
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <div className={cn("text-sm font-medium leading-7", !done && !active && "text-muted-foreground")}>{title}</div>
          <p className="text-[13px] text-muted-foreground">{desc}</p>
        </div>
        {action}
      </div>
    </li>
  );
}

// 一条转发都没有时代替整个首页
function Onboarding({ isAdmin, nodes, onNavigate }: { isAdmin: boolean; nodes: NodeInfo[]; onNavigate: Nav }) {
  const ready = nodes.some((n) => n.online);
  const pending = nodes.find((n) => !n.online && !n.deleting);
  const first = isAdmin ? 1 : 0;
  const canCreate = !isAdmin || ready;
  return (
    <div className="mx-auto max-w-2xl">
      <h1 className="text-2xl font-semibold tracking-tight">{isAdmin ? "三步开始用" : "两步开始用"}</h1>
      <Card className="mt-5">
        <ol className="divide-y">
          {isAdmin && <Step n={1} done={ready} active={!ready} title="加一台中转机"
            desc={ready ? "已经接上了" : pending ? `${pending.name} 还没接上，去看看安装命令` : "复制一条命令，到那台机器上运行。想直接用面板本机可以跳过"}
            action={!ready && <Button size="sm" onClick={() => onNavigate(pending ? "nodes" : "nodes?new=1")}>{pending ? "去看看" : "加中转机"}</Button>} />}
          <Step n={first + 1} active={canCreate} title="新建转发" desc="填上落地机的地址和端口就行"
            action={<Button size="sm" variant={canCreate ? "default" : "outline"} onClick={() => onNavigate("rules?new=1")}>去新建</Button>} />
          <Step n={first + 2} title="把入口地址给用户" desc="建好后点一下就能复制，用户连这个地址" />
        </ol>
      </Card>
    </div>
  );
}

export function Dashboard({ isAdmin, onNavigate }: { isAdmin: boolean; onNavigate: Nav }) {
  const overviewReq = useCallback((signal: AbortSignal) => api<Overview>("/api/overview", { signal }), []);
  const rulesReq = useCallback((signal: AbortSignal) => api<{ rules: Rule[] }>("/api/rules", { signal }).then((d) => d.rules || []), []);
  const trafficReq = useCallback((signal: AbortSignal) => api<TrafficData>("/api/traffic?range=24h", { signal }), []);
  const nodesReq = useCallback((signal: AbortSignal) => api<{ nodes: NodeInfo[] }>("/api/nodes", { signal }).then((d) => d.nodes || []), []);
  const { data: overview } = usePolling(overviewReq, 30000);
  const { data: rules, error } = usePolling(rulesReq);
  const { data: nodes, error: nodesError } = usePolling(nodesReq);
  const { data: traffic, error: trafficError } = usePolling(trafficReq, 60000);

  const problems = useMemo(() => (rules && nodes ? findProblems(rules, nodes, isAdmin, overview?.machine) : []), [rules, nodes, isAdmin, overview]);
  const today = useMemo(() => {
    const midnight = new Date().setHours(0, 0, 0, 0) / 1000;
    return (traffic?.points || []).filter((p) => p.t >= midnight).reduce((s, p) => s + p.up + p.down, 0);
  }, [traffic]);
  const top = useMemo(() => [...(traffic?.rows || [])].filter((r) => r.up + r.down > 0).sort((a, b) => b.up + b.down - (a.up + a.down)).slice(0, 5), [traffic]);

  if (!rules || !nodes) return <LoadingState error={error || nodesError} />;
  if (!rules.length) return <><ErrorBanner message={error} /><Onboarding isAdmin={isAdmin} nodes={nodes} onNavigate={onNavigate} /></>;

  const running = rules.filter((r) => ruleView(r).group === "running").length;
  const stopped = rules.filter((r) => ruleView(r).group === "stopped").length;
  const online = nodes.filter((n) => n.online).length;
  const idle = !problems.length && !running;
  const headline = problems.length ? `有 ${problems.length} 个问题要处理` : idle ? "所有转发都已停止" : `一切正常，${running} 条转发在跑`;
  const facts = [
    problems.length > 0 && `${running} 条转发在跑`,
    stopped > 0 && !idle && `${stopped} 条已停止`,
    isAdmin && nodes.length > 0 && (online === nodes.length ? `${online} 台中转机都在线` : `中转机 ${online}/${nodes.length} 在线`),
  ].filter(Boolean).join("，");
  const Icon = problems.length ? AlertTriangle : idle ? CircleSlash : CheckCircle2;
  const topMax = top.length ? top[0].up + top[0].down : 1;

  return (
    <div className="space-y-4">
      <ErrorBanner message={error || nodesError} className="mb-0" />

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-4 p-5">
          <span className={cn("grid h-11 w-11 shrink-0 place-items-center rounded-full", problems.length ? "bg-warning/10 text-warning" : idle ? "bg-muted text-muted-foreground" : "bg-success/10 text-success")}>
            <Icon className="h-6 w-6" />
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">{headline}</h1>
            {facts && <p className="mt-0.5 text-[13px] text-muted-foreground">{facts}</p>}
          </div>
          <Button className={problems.length ? "max-sm:hidden" : "max-sm:w-full"} onClick={() => onNavigate("rules")}><ArrowLeftRight />管理转发</Button>
        </div>
        {problems.length > 0 && <ProblemList items={problems} onNavigate={onNavigate} />}
      </Card>

      <div className="grid gap-4 xl:grid-cols-3">
        <Card className="min-w-0 xl:col-span-2">
          <div className="flex flex-wrap items-end justify-between gap-4 p-5 pb-4">
            <div className="flex gap-10">
              {([["今天流量", today], ["近 24 小时", traffic ? traffic.totals.up + traffic.totals.down : 0]] as const).map(([label, v]) => (
                <div key={label}>
                  <div className="text-[13px] text-muted-foreground">{label}</div>
                  {traffic ? <div className="tabular mt-1 text-2xl font-semibold tracking-tight">{fmtBytes(v)}</div> : <Skeleton className="mt-1 h-8 w-24" />}
                </div>
              ))}
            </div>
            <ChartLegend />
          </div>
          <CardContent className="pl-2">
            {traffic ? <TrafficChart points={traffic.points} range="24h" height={240} />
              : trafficError ? <p className="py-16 text-center text-[13px] text-muted-foreground">流量暂时读不到，正在重试</p> : <Skeleton className="ml-3 h-[240px]" />}
          </CardContent>
        </Card>

        <Card className="min-w-0">
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-4">
            <CardTitle>流量最多的转发</CardTitle>
            <Button variant="ghost" size="xs" onClick={() => onNavigate("traffic")}>看全部<ArrowRight /></Button>
          </CardHeader>
          <CardContent>
            {!traffic ? <div className="space-y-3"><Skeleton className="h-8" /><Skeleton className="h-8" /><Skeleton className="h-8" /></div>
              : !top.length ? <p className="py-10 text-center text-[13px] text-muted-foreground">近 24 小时没有流量</p>
              : (
                <ol className="space-y-4">
                  {top.map((r) => (
                    <li key={r.tag}>
                      <div className="mb-1.5 flex items-center justify-between gap-3 text-[13px]">
                        <button type="button" onClick={() => onNavigate(`rules?q=${encodeURIComponent(r.tag)}`)} className="min-w-0 truncate font-medium hover:text-primary hover:underline">{r.tag}</button>
                        <span className="tabular shrink-0 text-muted-foreground">{fmtBytes(r.up + r.down)}</span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                        <div className="h-full rounded-full bg-chart-1" style={{ width: `${((r.up + r.down) / topMax) * 100}%` }} />
                      </div>
                    </li>
                  ))}
                </ol>
              )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
