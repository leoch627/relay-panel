import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ArrowDown, ArrowRight, ArrowUp, ArrowUpDown, ChevronDown, Copy, FileDown, FileUp, Link2, ListPlus, MoreHorizontal, Pause, Pencil, Play, Plus,
  ScrollText, Search, Server, Trash2, X, ArrowLeftRight,
} from "lucide-react";
import { api, errMsg, type NodeInfo, type Rule } from "@/api";
import { cn, escTime, fmtBytes, fmtRate } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { readHashParams, writeHashParams } from "@/lib/route";
import { entryAddress, sortRules, type SortDir, type SortKey } from "@/lib/ruleForm";
import { ruleDestinations } from "@/lib/ruleDestinations";
import { isHalted, probeView, ruleState, toneText } from "@/lib/ruleState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Meter, Skeleton } from "@/components/ui/misc";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip } from "@/components/ui/tooltip";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState, ErrorBanner, PageHeader, StatusDot, StatusLabel, copyText, nodeTone } from "@/components/common";
import { confirm } from "@/components/confirm";
import { RuleSheet, type SheetMode } from "@/views/rules/RuleSheet";
import { BatchDialog, ImportDialog, LogsDialog } from "@/views/rules/dialogs";

type StatusFilter = "all" | "running" | "stopped" | "issue";
const STATUS_FILTERS: StatusFilter[] = ["all", "running", "stopped", "issue"];
const SORT_KEYS: SortKey[] = ["tag", "port", "traffic", "latency", "node"];

// 入口地址：节点设置了入口地址就用它；否则用具体的监听 IP；本机规则监听全部网卡时退回到面板域名
function ruleEntry(r: Rule, node?: NodeInfo) {
  return r.node_id === 0
    ? entryAddress(r.listen_ip, r.listen_port, undefined, location.hostname)
    : entryAddress(r.listen_ip, r.listen_port, node?.address);
}

async function copyEntry(r: Rule, node?: NodeInfo) {
  const addr = ruleEntry(r, node);
  if (!addr) {
    toast.warning(`节点 ${r.node_name} 还没有设置入口地址`, { description: "到「节点」页点节点右上角的 ··· →「编辑节点」填上公网 IP 或域名，之后就能一键复制。" });
    return;
  }
  await copyText(addr);
}

function SortHead({ label, k, sort, onSort, className }: { label: string; k: SortKey; sort: { key: SortKey | null; dir: SortDir }; onSort: (k: SortKey) => void; className?: string }) {
  const active = sort.key === k;
  const Icon = !active ? ArrowUpDown : sort.dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <TableHead className={className} aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}>
      <button type="button" onClick={() => onSort(k)} className={cn("-ml-1 inline-flex items-center gap-1 rounded px-1 py-0.5 hover:text-foreground", active && "text-foreground")}>
        {label}<Icon className={cn("h-3 w-3", !active && "opacity-40")} />
      </button>
    </TableHead>
  );
}

const overQuota = (r: Rule) => r.over_quota || !!r.stats?.over_quota;

function NodeCell({ rule, node }: { rule: Rule; node?: NodeInfo }) {
  if (rule.node_id === 0) {
    return <span className="inline-flex items-center gap-1.5 text-[13px]"><Server className="h-3.5 w-3.5 text-primary" />本机</span>;
  }
  return (
    <span className="inline-flex max-w-40 items-center gap-2 text-[13px]">
      {node ? <StatusDot tone={nodeTone(node)} /> : <StatusDot tone="secondary" />}
      <span className="truncate">{rule.node_name}</span>
    </span>
  );
}

function RouteCell({ rule, node }: { rule: Rule; node?: NodeInfo }) {
  const wildcard = rule.listen_ip === "0.0.0.0" || rule.listen_ip === "::";
  const entry = ruleEntry(rule, node);
  return (
    <div className="flex items-center gap-2.5 font-mono text-xs">
      <Tooltip content={entry ? `点击复制入口 ${entry}` : "点击复制入口地址"}>
        <button type="button" onClick={() => copyEntry(rule, node)} className="whitespace-nowrap rounded-md bg-muted px-1.5 py-0.5 text-foreground transition-colors hover:bg-primary/10 hover:text-primary">{wildcard ? "" : rule.listen_ip}:{rule.listen_port}</button>
      </Tooltip>
      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 space-y-1">
        {ruleDestinations(rule).map((d) => (
          <div key={d.key} className="flex items-center gap-1.5">
            <span className="max-w-[14rem] truncate">{d.host}:{d.port}</span>
            {d.protocols.map((p) => <Badge key={p} variant={p === "TCP" ? "info" : "warning"} className="px-1 py-0 font-sans text-[10px]">{p}</Badge>)}
            {rule.tunnel && (
              <Tooltip content={rule.tunnel.active === "waiting" ? `等待出口节点 ${rule.tunnel.exit_name} 上报隧道证书` : rule.tunnel.active === "active" ? `经 TLS 隧道由 ${rule.tunnel.exit_name} 出口` : `TLS 隧道客户端未运行（${rule.tunnel.active}），出口 ${rule.tunnel.exit_name}`}>
                <Badge variant={rule.tunnel.active === "active" ? "secondary" : "warning"} className="px-1 py-0 font-sans text-[10px]">TLS → {rule.tunnel.exit_name}</Badge>
              </Tooltip>
            )}
            {rule.enable_tcp && (rule.proxy_protocol || 0) > 0 && d.protocols.includes("TCP") && (
              <Tooltip content="TCP 连接向落地机发送 PROXY 头以传递用户真实 IP"><Badge variant="secondary" className="px-1 py-0 font-sans text-[10px]">PROXY v{rule.proxy_protocol}</Badge></Tooltip>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function TrafficCell({ rule }: { rule: Rule }) {
  const used = (rule.stats?.up || 0) + (rule.stats?.down || 0);
  const quota = rule.traffic_quota_bytes || 0;
  return (
    <div className="w-32 space-y-1.5">
      <div className="tabular flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium">{fmtBytes(used)}</span>
        {quota > 0 && <span className="text-muted-foreground">/ {fmtBytes(quota)}</span>}
      </div>
      {quota > 0 && <Meter value={(used / quota) * 100} />}
      {rule.rate_limit_kbps > 0 && <div className="text-[11px] text-muted-foreground">限速 {fmtRate(rule.rate_limit_kbps)}</div>}
    </div>
  );
}

export function Rules({ isAdmin }: { isAdmin: boolean }) {
  const [sheet, setSheet] = useState<{ open: boolean; mode: SheetMode; rule: Rule | null }>({ open: false, mode: "create", rule: null });
  const [logsRule, setLogsRule] = useState<Rule | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchOpen, setBatchOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  // 筛选、搜索和排序写进地址栏，刷新页面或从仪表盘跳过来时保持
  const initial = useMemo(() => readHashParams(), []);
  const [q, setQ] = useState(initial.get("q") || "");
  const [status, setStatus] = useState<StatusFilter>(STATUS_FILTERS.includes(initial.get("status") as StatusFilter) ? initial.get("status") as StatusFilter : "all");
  const [nodeFilter, setNodeFilter] = useState(initial.get("node") || "all");
  const [sort, setSort] = useState<{ key: SortKey | null; dir: SortDir }>(() => {
    const [k, d] = (initial.get("sort") || "").split(".");
    return SORT_KEYS.includes(k as SortKey) ? { key: k as SortKey, dir: d === "desc" ? "desc" : "asc" } : { key: null, dir: "asc" };
  });
  const [busy, setBusy] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    writeHashParams({ q: q.trim(), status: status === "all" ? null : status, node: nodeFilter === "all" ? null : nodeFilter, sort: sort.key ? `${sort.key}.${sort.dir}` : null });
  }, [q, status, nodeFilter, sort]);

  // 按 / 直接聚焦搜索框
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName) || t.closest("[role=dialog]"))) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 第一次点升序（流量默认降序），再点反向，第三次取消排序
  const onSort = (k: SortKey) => setSort((p) => {
    const first: SortDir = k === "traffic" ? "desc" : "asc";
    if (p.key !== k) return { key: k, dir: first };
    if (p.dir === first) return { key: k, dir: first === "asc" ? "desc" : "asc" };
    return { key: null, dir: "asc" };
  });

  const request = useCallback(async (signal: AbortSignal) => {
    const [ruleData, nodeData] = await Promise.all([
      api<{ rules: Rule[] }>("/api/rules", { signal }),
      api<{ nodes: NodeInfo[] }>("/api/nodes", { signal }),
    ]);
    return { rules: ruleData.rules || [], nodes: nodeData.nodes || [] };
  }, []);
  const { data, error, reload } = usePolling(request);
  const rules = useMemo(() => data?.rules || [], [data]);
  const nodes = useMemo(() => data?.nodes || [], [data]);
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  // 列表刷新后剔除已不存在的选中项
  useEffect(() => {
    setSelected((prev) => {
      const tags = new Set(rules.map((r) => r.tag));
      const next = new Set([...prev].filter((t) => tags.has(t)));
      return next.size === prev.size ? prev : next;
    });
  }, [rules]);

  const counts = useMemo(() => {
    const c = { all: rules.length, running: 0, stopped: 0, issue: 0 };
    for (const r of rules) c[ruleState(r).group]++;
    return c;
  }, [rules]);

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    return sortRules(rules.filter((r) => {
      if (status !== "all" && ruleState(r).group !== status) return false;
      if (nodeFilter !== "all" && String(r.node_id) !== nodeFilter) return false;
      if (!s) return true;
      return [r.tag, r.group, r.remark, r.remote_host, String(r.listen_port), r.node_name, r.owner].some((x) => x?.toLowerCase().includes(s));
    }), sort.key, sort.dir);
  }, [rules, q, status, nodeFilter, sort]);

  const visibleSelected = filtered.filter((r) => selected.has(r.tag)).length;
  const headerChecked = filtered.length > 0 && visibleSelected === filtered.length ? true : visibleSelected > 0 ? "indeterminate" : false;
  const toggleAll = () => setSelected((prev) => {
    const next = new Set(prev);
    if (headerChecked === true) filtered.forEach((r) => next.delete(r.tag));
    else filtered.forEach((r) => next.add(r.tag));
    return next;
  });
  const toggleOne = (tag: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(tag)) next.delete(tag); else next.add(tag);
    return next;
  });

  const runBatch = async (action: "start" | "stop" | "delete") => {
    if (!selected.size) return;
    if (action === "delete" && !(await confirm({ title: `删除 ${selected.size} 条转发？`, description: "本机实例会立即停止；远端规则在节点下次轮询时清理。此操作不可撤销。", confirmText: "删除", destructive: true }))) return;
    if (action === "stop" && !(await confirm({ title: `停止 ${selected.size} 条转发？`, description: "这些端口上的连接会被断开，之后可以随时再启动。", confirmText: "停止" }))) return;
    if (action === "start" && rules.some((r) => selected.has(r.tag) && overQuota(r)) &&
      !(await confirm({ title: "包含已超配额的转发", description: "重新启动会清零这些实例的用量并重新计算配额，确认继续？", confirmText: "继续启动" }))) return;
    setBusy(true);
    try {
      const res = await api<{ done: number; skipped: number; error?: string }>("/api/rules/batch", { body: { tags: [...selected], action } });
      toast[res.error ? "warning" : "success"](`批量操作完成：${res.done} 成功${res.skipped ? `，${res.skipped} 跳过` : ""}`, { description: res.error || undefined });
      setSelected(new Set()); reload();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };

  const toggleRule = async (r: Rule) => {
    const action = isHalted(r) ? "start" : "stop";
    // 停止会立刻断开正在使用这条转发的用户，和行首勾选框也挨得近，先确认一下
    if (action === "stop" &&
      !(await confirm({ title: `停止转发 ${r.tag}？`, description: `监听 :${r.listen_port} 上的连接会被断开，之后可以随时再启动。`, confirmText: "停止" }))) return;
    if (action === "start" && overQuota(r) &&
      !(await confirm({ title: `重新启动 ${r.tag}？`, description: "该转发已达流量配额。重新启动会清零实例用量并重新计算配额。", confirmText: "重新启动" }))) return;
    try {
      await api(`/api/rules/${encodeURIComponent(r.tag)}/${action}`, { method: "POST" });
      toast.success(action === "start" ? `已下发启动：${r.tag}` : `已下发停止：${r.tag}`);
      reload();
    } catch (e) { toast.error(errMsg(e)); }
  };

  const groupCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const x of rules) if (x.group) m.set(x.group, (m.get(x.group) || 0) + 1);
    return m;
  }, [rules]);
  const groupSize = (r: Rule) => (r.group ? groupCounts.get(r.group) || 1 : 1);

  const delGroup = async (r: Rule) => {
    const n = groupSize(r);
    if (!(await confirm({ title: `删除整组 ${r.group}？`, description: `会删除这组在 ${n} 台节点上的全部转发（${r.remote_host} 的同一份配置）。此操作不可撤销。`, confirmText: `删除 ${n} 条`, destructive: true }))) return;
    try { await api(`/api/rules/${encodeURIComponent(r.tag)}?group=1`, { method: "DELETE" }); toast.success(`已删除规则组 ${r.group}`); reload(); }
    catch (e) { toast.error(errMsg(e)); }
  };

  const del = async (r: Rule) => {
    const where = (r.node_id === 0 ? "本机实例会立即停止并清理。" : "远端规则会在节点下次轮询时自动清理实例。") + (groupSize(r) > 1 ? `\n只删除这台节点上的实例，规则组 ${r.group} 的其他节点不受影响。` : "");
    if (!(await confirm({ title: `删除转发 ${r.tag}？`, description: `监听 ${r.listen_ip}:${r.listen_port} → ${r.remote_host}\n${where}`, confirmText: "删除", destructive: true }))) return;
    try { await api(`/api/rules/${encodeURIComponent(r.tag)}`, { method: "DELETE" }); toast.success(`已删除 ${r.tag}`); reload(); }
    catch (e) { toast.error(errMsg(e)); }
  };

  const exportRules = async () => {
    try {
      const d = await api<{ rules: unknown[] }>("/api/rules/export");
      const blob = new Blob([JSON.stringify(d.rules, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      const stamp = escTime(new Date().toISOString()).slice(0, 16).replace(/\D/g, "");
      a.href = URL.createObjectURL(blob);
      a.download = `relay-rules-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      toast.success(`已导出 ${d.rules.length} 条规则`);
    } catch (e) { toast.error(errMsg(e)); }
  };

  const openSheet = (mode: SheetMode, rule: Rule | null = null) => setSheet({ open: true, mode, rule });
  const colSpan = isAdmin ? 9 : 8;

  return (
    <div>
      <PageHeader
        title="转发规则"
        description="管理所有 TCP / UDP 转发实例。远端节点上的变更会在其下次轮询（约 5 秒）时生效。"
        actions={<>
          {isAdmin && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm">更多操作<ChevronDown className="opacity-60" /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuItem onSelect={() => setBatchOpen(true)}><ListPlus />批量添加</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setImportOpen(true)}><FileUp />导入 JSON</DropdownMenuItem>
                <DropdownMenuItem onSelect={exportRules}><FileDown />导出 JSON</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <Button size="sm" onClick={() => openSheet("create")}><Plus />新建转发</Button>
        </>}
      />
      <ErrorBanner message={error} />

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-3 border-b p-3">
          <Tabs value={status} onValueChange={(v) => setStatus(v as StatusFilter)}>
            <TabsList>
              {([["all", "全部"], ["running", "运行"], ["stopped", "停止"], ["issue", "异常"]] as const).map(([k, label]) => (
                <TabsTrigger key={k} value={k}>
                  {label}
                  <span className={cn("tabular rounded px-1 text-[11px]", k === "issue" && counts.issue > 0 ? "bg-destructive/10 text-destructive" : "text-muted-foreground")}>{counts[k]}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <div className="ml-auto flex flex-1 flex-wrap items-center justify-end gap-2">
            <Select value={nodeFilter} onValueChange={setNodeFilter}>
              <SelectTrigger className="h-9 w-full sm:w-40"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部节点</SelectItem>
                <SelectItem value="0">本机</SelectItem>
                {nodes.map((n) => <SelectItem key={n.id} value={String(n.id)}>{n.name}</SelectItem>)}
              </SelectContent>
            </Select>
            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input ref={searchRef} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { setQ(""); e.currentTarget.blur(); } }} placeholder="搜索标签、备注、地址、端口（按 / 聚焦）" className="pl-9 pr-8" />
              {q && <button onClick={() => setQ("")} className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"><X className="h-3.5 w-3.5" /></button>}
            </div>
          </div>
        </div>

        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-10 pr-0"><Checkbox checked={headerChecked} onCheckedChange={toggleAll} aria-label="全选" /></TableHead>
              <SortHead label="规则" k="tag" sort={sort} onSort={onSort} />
              <SortHead label="节点" k="node" sort={sort} onSort={onSort} />
              <SortHead label="链路" k="port" sort={sort} onSort={onSort} />
              <TableHead>状态</TableHead>
              <SortHead label="延迟" k="latency" sort={sort} onSort={onSort} />
              <SortHead label="流量" k="traffic" sort={sort} onSort={onSort} />
              {isAdmin && <TableHead>归属</TableHead>}
              <TableHead className="w-20 text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {!data && Array.from({ length: 4 }).map((_, i) => (
              <TableRow key={i}><TableCell colSpan={colSpan}><Skeleton className="h-9" /></TableCell></TableRow>
            ))}
            {data && filtered.length === 0 && (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={colSpan}>
                  {rules.length === 0 ? (
                    <EmptyState icon={ArrowLeftRight} title="还没有转发规则" description="创建第一条转发，把中转节点的端口映射到落地机。" action={<Button size="sm" onClick={() => openSheet("create")}><Plus />新建转发</Button>} />
                  ) : (
                    <EmptyState icon={Search} title="没有匹配的转发" description="换个关键词或筛选条件试试" action={<Button variant="outline" size="sm" onClick={() => { setQ(""); setStatus("all"); setNodeFilter("all"); }}>清除筛选</Button>} />
                  )}
                </TableCell>
              </TableRow>
            )}
            {filtered.map((r) => {
              const st = ruleState(r);
              const pv = probeView(r);
              const halted = isHalted(r);
              const sel = selected.has(r.tag);
              return (
                <TableRow key={r.tag} data-state={sel ? "selected" : undefined}>
                  <TableCell className="pr-0"><Checkbox checked={sel} onCheckedChange={() => toggleOne(r.tag)} aria-label={`选择 ${r.tag}`} /></TableCell>
                  <TableCell>
                    <button className="text-left" onClick={() => openSheet("edit", r)}>
                      <div className="flex items-center gap-1.5 font-medium hover:text-primary">
                        {r.tag}
                        {groupSize(r) > 1 && (
                          <Tooltip content={`规则组 ${r.group}：同一份配置跑在 ${groupSize(r)} 台节点上，编辑会同步全组`}>
                            <Badge variant="secondary" className="px-1 py-0 text-[10px] font-normal">组 ×{groupSize(r)}</Badge>
                          </Tooltip>
                        )}
                      </div>
                      {r.remark && <div className="max-w-44 truncate text-xs text-muted-foreground">{r.remark}</div>}
                    </button>
                  </TableCell>
                  <TableCell><NodeCell rule={r} node={nodeMap.get(r.node_id)} /></TableCell>
                  <TableCell><RouteCell rule={r} node={nodeMap.get(r.node_id)} /></TableCell>
                  <TableCell>
                    <Tooltip content={r.status.started_at ? `启动于 ${escTime(r.status.started_at)}${r.status.restarts && r.status.restarts !== "0" ? ` · 重启 ${r.status.restarts} 次` : ""}` : undefined}>
                      <span><StatusLabel tone={st.tone} live={st.live}>{st.label}</StatusLabel></span>
                    </Tooltip>
                  </TableCell>
                  <TableCell>
                    {pv ? (
                      <Tooltip content={`${r.probe?.err ? r.probe.err + " · " : ""}探测于 ${escTime(r.probe?.at)}`}>
                        <span className={cn("tabular inline-flex items-center gap-1.5 whitespace-nowrap font-mono text-xs", toneText[pv.tone])}>{pv.label}</span>
                      </Tooltip>
                    ) : <span className="text-xs text-muted-foreground">—</span>}
                  </TableCell>
                  <TableCell><TrafficCell rule={r} /></TableCell>
                  {isAdmin && (
                    <TableCell className="whitespace-nowrap text-[13px] text-muted-foreground">
                      {r.owner}{r.my_rule && <Badge variant="secondary" className="ml-1.5 px-1 py-0 text-[10px]">我</Badge>}
                    </TableCell>
                  )}
                  <TableCell>
                    <div className="flex items-center justify-end gap-1">
                      <Tooltip content={halted ? "启动" : "停止"}>
                        <Button size="icon-sm" variant="ghost" onClick={() => toggleRule(r)} className={halted ? "text-success hover:text-success" : "text-muted-foreground hover:text-warning"}>
                          {halted ? <Play /> : <Pause />}<span className="sr-only">{halted ? "启动" : "停止"}</span>
                        </Button>
                      </Tooltip>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button size="icon-sm" variant="ghost" className="text-muted-foreground"><MoreHorizontal /><span className="sr-only">更多</span></Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-40">
                          <DropdownMenuItem onSelect={() => openSheet("edit", r)}><Pencil />编辑</DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => copyEntry(r, nodeMap.get(r.node_id))}><Link2 />复制入口地址</DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => openSheet("duplicate", r)}><Copy />复制为新规则</DropdownMenuItem>
                          {r.node_id === 0 && <DropdownMenuItem onSelect={() => setLogsRule(r)}><ScrollText />查看日志</DropdownMenuItem>}
                          <DropdownMenuSeparator />
                          <DropdownMenuItem destructive onSelect={() => del(r)}><Trash2 />{groupSize(r) > 1 ? "删除这台" : "删除"}</DropdownMenuItem>
                          {groupSize(r) > 1 && <DropdownMenuItem destructive onSelect={() => delGroup(r)}><Trash2 />删除整组</DropdownMenuItem>}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
        {data && filtered.length > 0 && (
          <div className="border-t px-4 py-2.5 text-xs text-muted-foreground">
            显示 {filtered.length} / {rules.length} 条
          </div>
        )}
      </Card>

      {selected.size > 0 && (
        <div className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center px-4 lg:pl-60">
          <div className="pointer-events-auto flex items-center gap-1 rounded-xl border bg-popover p-1.5 pl-4 shadow-2xl animate-in fade-in-0 slide-in-from-bottom-4">
            <span className="mr-2 text-[13px]"><b className="tabular">{selected.size}</b> 条已选</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => runBatch("start")}><Play className="text-success" />启动</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => runBatch("stop")}><Pause />停止</Button>
            <Button size="sm" variant="ghost" disabled={busy} className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => runBatch("delete")}><Trash2 />删除</Button>
            <div className="mx-1 h-5 w-px bg-border" />
            <Tooltip content="取消选择">
              <Button size="icon-sm" variant="ghost" onClick={() => setSelected(new Set())}><X /><span className="sr-only">取消选择</span></Button>
            </Tooltip>
          </div>
        </div>
      )}

      <RuleSheet open={sheet.open} mode={sheet.mode} rule={sheet.rule} nodes={nodes} rules={rules} onClose={() => setSheet((s) => ({ ...s, open: false }))} onSaved={reload} />
      {logsRule && <LogsDialog rule={logsRule} onClose={() => setLogsRule(null)} />}
      {isAdmin && <>
        <BatchDialog open={batchOpen} onOpenChange={setBatchOpen} rules={rules} nodes={nodes} onDone={reload} />
        <ImportDialog open={importOpen} onOpenChange={setImportOpen} onDone={reload} />
      </>}
    </div>
  );
}
