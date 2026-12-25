import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  ArrowDown, ArrowLeftRight, ArrowRight, ArrowUp, ArrowUpDown, ChevronDown, Copy, CopyPlus, FileDown, FileUp, ListPlus, MoreHorizontal, Pause, Pencil, Play, Plus,
  ScrollText, Search, Trash2, X,
} from "lucide-react";
import { api, type NodeInfo, type Rule } from "@/api";
import { cn, escTime, fmtBytes } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { useMedia, WIDE } from "@/lib/useMedia";
import { readHashParams, writeHashParams } from "@/lib/route";
import { sortRules, type SortDir, type SortKey } from "@/lib/ruleForm";
import { ruleDestinations } from "@/lib/ruleDestinations";
import { isHalted, toneText } from "@/lib/ruleState";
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
import { EmptyState, ErrorBanner, PageHeader, StatusLabel, copyText } from "@/components/common";
import { confirm } from "@/components/confirm";
import { RuleSheet, type SheetMode } from "@/views/rules/RuleSheet";
import { BatchDialog, ImportDialog, LogsDialog } from "@/views/rules/dialogs";
import { cutOff, hostPort, isOffline, nodeLabel, plainError, rateLabel, ruleEntry, ruleView, usedBytes } from "@/views/rules/ruleView";

type StatusFilter = "all" | "running" | "stopped" | "issue";
const STATUS_FILTERS: StatusFilter[] = ["all", "running", "stopped", "issue"];
const SORT_LABEL: Record<SortKey, string> = { tag: "名称", node: "中转机", port: "入口端口", latency: "延迟", traffic: "流量" };
const SORT_KEYS = Object.keys(SORT_LABEL) as SortKey[];
type Sort = { key: SortKey | null; dir: SortDir };

const goNodes = () => { location.hash = "#/nodes"; };
const overQuota = (r: Rule) => r.over_quota || !!r.stats?.over_quota;
const entryLabel = (r: Rule) => `${nodeLabel(r)} 的 ${r.listen_port} 端口`;

async function copyEntry(r: Rule, node: NodeInfo | undefined, isAdmin: boolean) {
  const addr = ruleEntry(r, node);
  if (addr) { await copyText(addr); return; }
  toast.warning(`${nodeLabel(r)} 还没填入口地址`, {
    description: isAdmin ? "填上它的公网 IP 或域名，就能复制了。" : "让管理员填上它的公网 IP 或域名，就能复制了。",
    action: isAdmin ? { label: "去填写", onClick: goNodes } : undefined,
  });
}

function SortButton({ k, sort, onSort }: { k: SortKey; sort: Sort; onSort: (k: SortKey) => void }) {
  const active = sort.key === k;
  const Icon = !active ? ArrowUpDown : sort.dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <button type="button" onClick={() => onSort(k)} aria-label={`按${SORT_LABEL[k]}排序`} className={cn("-ml-1 inline-flex items-center gap-1 rounded px-1 py-0.5 hover:text-foreground", active && "text-foreground")}>
      {SORT_LABEL[k]}<Icon className={cn("h-3 w-3", !active && "opacity-40")} />
    </button>
  );
}

function RouteLine({ rule }: { rule: Rule }) {
  const dests = ruleDestinations(rule);
  const only = rule.enable_tcp !== rule.enable_udp ? (rule.enable_tcp ? "仅 TCP" : "仅 UDP") : null;
  const realIP = rule.enable_tcp && (rule.proxy_protocol || 0) > 0;
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex min-w-0 items-start gap-2 text-[13px]">
        <span className="min-w-0 max-w-[55%] break-words"><span className="mr-1.5">{nodeLabel(rule)}</span><span className="font-mono text-xs">{rule.listen_port}</span></span>
        <ArrowRight aria-label="转到" className="mt-[3px] h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1 space-y-0.5 font-mono text-xs leading-5">
          {dests.map((d) => (
            <div key={d.key} className="break-all">{hostPort(d.host, d.port)}{dests.length > 1 && <span className="ml-1.5 font-sans text-muted-foreground">{d.protocols.join("、")}</span>}</div>
          ))}
        </div>
      </div>
      {(only || rule.tunnel || realIP) && (
        <div className="flex flex-wrap gap-1">
          {only && <Badge variant="secondary" className="font-normal">{only}</Badge>}
          {rule.tunnel && <Tooltip content={`加密后经 ${rule.tunnel.exit_name} 出去`}><Badge variant="secondary" className="font-normal">隧道加密</Badge></Tooltip>}
          {realIP && <Tooltip content="落地机能看到用户的真实 IP"><Badge variant="secondary" className="font-normal">真实 IP</Badge></Tooltip>}
        </div>
      )}
    </div>
  );
}

function StatusCell({ rule, isAdmin, onFix }: { rule: Rule; isAdmin: boolean; onFix: (act: "nodes" | "edit" | "start" | "logs") => void }) {
  const v = ruleView(rule);
  const started = v.live && rule.status.started_at ? `${escTime(rule.status.started_at)} 启动` : undefined;
  const fix = v.fix && (v.fix.act !== "nodes" || isAdmin) ? v.fix : null;
  return (
    <div>
      <Tooltip content={started}>
        <span>
          <StatusLabel tone={v.tone} live={v.live} className={v.group === "issue" ? cn("font-medium", toneText[v.tone]) : undefined}>
            <span>{v.label}{v.detail && <span className={cn("tabular ml-1.5 text-xs", toneText[v.detailTone || "secondary"])}>{v.detail}</span>}</span>
          </StatusLabel>
        </span>
      </Tooltip>
      {fix && <button type="button" onClick={() => onFix(fix.act)} className="ml-4 mt-0.5 block text-xs text-primary underline-offset-4 hover:underline max-xl:py-1">{fix.label}</button>}
    </div>
  );
}

function Traffic({ rule }: { rule: Rule }) {
  const used = usedBytes(rule);
  const quota = rule.traffic_quota_bytes || 0;
  return (
    <div className="min-w-28 space-y-1.5">
      <div className="tabular whitespace-nowrap text-xs">
        <span className="font-medium">{fmtBytes(used)}</span>
        {quota > 0 && <span className="text-muted-foreground"> / {fmtBytes(quota)}</span>}
      </div>
      {quota > 0 && <Meter value={(used / quota) * 100} />}
      {rule.rate_limit_kbps > 0 && <div className="whitespace-nowrap text-[11px] text-muted-foreground">限速 {rateLabel(rule.rate_limit_kbps)}</div>}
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
  const [sort, setSort] = useState<Sort>(() => {
    const [k, d] = (initial.get("sort") || "").split(".");
    return SORT_KEYS.includes(k as SortKey) ? { key: k as SortKey, dir: d === "desc" ? "desc" : "asc" } : { key: null, dir: "asc" };
  });
  const [busy, setBusy] = useState(false);
  const [openNew, setOpenNew] = useState(initial.get("new") === "1");
  const wide = useMedia(WIDE);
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
    for (const r of rules) c[ruleView(r).group]++;
    return c;
  }, [rules]);

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    return sortRules(rules.filter((r) => {
      if (status !== "all" && ruleView(r).group !== status) return false;
      if (nodeFilter !== "all" && String(r.node_id) !== nodeFilter) return false;
      if (!s) return true;
      return [r.tag, r.group, r.remark, r.remote_host, String(r.listen_port), nodeLabel(r), r.node_name, r.owner].some((x) => x?.toLowerCase().includes(s));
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
    const picked = rules.filter((r) => selected.has(r.tag));
    const names = picked.slice(0, 5).map((r) => r.tag).join("、") + (picked.length > 5 ? ` 等 ${picked.length} 条` : "");
    if (action === "delete" && !(await confirm({ title: `删除 ${picked.length} 条转发？`, description: `${names}\n${cutOff(picked)}删除后不能恢复。`, confirmText: `删除 ${picked.length} 条`, destructive: true }))) return;
    if (action === "stop" && !(await confirm({ title: `停止 ${picked.length} 条转发？`, description: `${names}\n${cutOff(picked)}之后可以随时再启动。`, confirmText: `停止 ${picked.length} 条` }))) return;
    const full = picked.filter(overQuota).length;
    if (action === "start" && full > 0 &&
      !(await confirm({ title: `启动 ${picked.length} 条转发？`, description: `其中 ${full} 条流量用完了，启动后已用流量会清零重新算。`, confirmText: "清零并启动" }))) return;
    setBusy(true);
    try {
      const res = await api<{ done: number; skipped: number; error?: string }>("/api/rules/batch", { body: { tags: [...selected], action } });
      const verb = { start: "启动", stop: "停止", delete: "删除" }[action];
      toast[res.error || res.skipped ? "warning" : "success"](`已${verb} ${res.done} 条${res.skipped ? `，${res.skipped} 条没成功` : ""}`, { description: res.error ? plainError(res.error) : undefined });
      setSelected(new Set()); reload();
    } catch (e) { toast.error(plainError(e)); } finally { setBusy(false); }
  };

  const act = async (r: Rule, action: "start" | "stop") => {
    try {
      await api(`/api/rules/${encodeURIComponent(r.tag)}/${action}`, { method: "POST" });
      const verb = action === "start" ? "启动" : "停止";
      if (isOffline(r)) toast.warning(`${nodeLabel(r)} 现在离线`, { description: `等它重新连上，${r.tag} 就会${verb}。` });
      else toast.success(r.node_id === 0 ? `${r.tag} 已${verb}` : `${r.tag} 几秒后${verb}`);
      reload();
    } catch (e) { toast.error(plainError(e)); }
  };

  const startRule = async (r: Rule) => {
    // 后端启动时总会清零已用流量，设了上限的要先说明
    if ((overQuota(r) || (!isHalted(r) && r.traffic_quota_bytes > 0)) &&
      !(await confirm({ title: `重新启动 ${r.tag}？`, description: `${overQuota(r) ? "流量已经用完。" : ""}启动后已用流量会清零重新算。`, confirmText: "清零并启动" }))) return;
    await act(r, "start");
  };

  const toggleRule = async (r: Rule) => {
    if (isHalted(r)) return startRule(r);
    // 停止会立刻断开正在使用这条转发的用户，和行首勾选框也挨得近，先确认一下
    if (!(await confirm({ title: `停止 ${r.tag}？`, description: `${cutOff([r], `连 ${entryLabel(r)}的用户`)}\n之后可以随时再启动。`, confirmText: "停止" }))) return;
    await act(r, "stop");
  };

  const groupCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const x of rules) if (x.group) m.set(x.group, (m.get(x.group) || 0) + 1);
    return m;
  }, [rules]);
  const groupSize = (r: Rule) => (r.group ? groupCounts.get(r.group) || 1 : 1);

  const delGroup = async (r: Rule) => {
    const members = rules.filter((x) => x.group === r.group);
    if (!(await confirm({ title: `删除整组 ${r.group}？`, description: `${members.map(nodeLabel).join("、")} 上的 ${members.length} 条都会删掉。${cutOff(members)}\n删除后不能恢复。`, confirmText: `删除 ${members.length} 条`, destructive: true }))) return;
    try { await api(`/api/rules/${encodeURIComponent(r.tag)}?group=1`, { method: "DELETE" }); toast.success(`已删除整组 ${r.group}`); reload(); }
    catch (e) { toast.error(plainError(e)); }
  };

  const del = async (r: Rule) => {
    const others = groupSize(r) > 1 ? `\n只删 ${nodeLabel(r)} 这台，同组其他中转机不受影响。` : "";
    if (!(await confirm({ title: `删除 ${r.tag}？`, description: `${cutOff([r], `连 ${entryLabel(r)}的用户`)}${others}\n删除后不能恢复。`, confirmText: "删除", destructive: true }))) return;
    try { await api(`/api/rules/${encodeURIComponent(r.tag)}`, { method: "DELETE" }); toast.success(`已删除 ${r.tag}`); reload(); }
    catch (e) { toast.error(plainError(e)); }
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
      toast.success(`已导出 ${d.rules.length} 条转发`);
    } catch (e) { toast.error(plainError(e)); }
  };

  const openSheet = (mode: SheetMode, rule: Rule | null = null) => setSheet({ open: true, mode, rule });
  // 从「去新建转发」跳过来：等机器和转发都读到了再打开，才能选好机器和空闲端口
  if (openNew && data) { setOpenNew(false); openSheet("create"); }
  const manyOwners = useMemo(() => new Set(rules.map((r) => r.owner)).size > 1, [rules]);
  const clearFilters = () => { setQ(""); setStatus("all"); setNodeFilter("all"); };

  const fix = (r: Rule, how: "nodes" | "edit" | "start" | "logs") => {
    if (how === "nodes") goNodes();
    else if (how === "edit") openSheet("edit", r);
    else if (how === "logs") setLogsRule(r);
    else void startRule(r);
  };

  const nameBlock = (r: Rule) => (
    <button type="button" className="group block min-w-0 max-w-full text-left" onClick={() => openSheet("edit", r)}>
      <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <span className="break-all font-medium group-hover:text-primary">{r.tag}</span>
        {groupSize(r) > 1 && <Badge variant="secondary" className="font-normal">{groupSize(r)} 台一起改</Badge>}
      </span>
      {r.remark && <span className="block truncate text-xs text-muted-foreground">{r.remark}</span>}
      {manyOwners && <span className="block truncate text-xs text-muted-foreground">用户：{r.owner}{r.my_rule && "（我）"}</span>}
    </button>
  );

  const actions = (r: Rule, card = false) => {
    const halted = isHalted(r);
    const label = halted ? "启动" : "停止";
    return (
      <div className={cn("flex items-center gap-1", card ? "gap-2" : "justify-end")}>
        <Button size="sm" variant="outline" className={card ? "h-10 flex-1" : "px-2.5"} onClick={() => copyEntry(r, nodeMap.get(r.node_id), isAdmin)}><Copy />复制入口地址</Button>
        <Tooltip content={card ? undefined : label}>
          <Button size={card ? "sm" : "icon-sm"} variant={card ? "outline" : "ghost"} onClick={() => toggleRule(r)} className={cn(card && "h-10", halted ? "text-success hover:text-success" : "text-muted-foreground hover:text-warning")}>
            {halted ? <Play /> : <Pause />}<span className={card ? undefined : "sr-only"}>{label}</span>
          </Button>
        </Tooltip>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon-sm" variant={card ? "outline" : "ghost"} className={cn("text-muted-foreground", card && "h-10 w-10")}><MoreHorizontal /><span className="sr-only">更多</span></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuItem onSelect={() => openSheet("edit", r)}><Pencil />编辑</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openSheet("duplicate", r)}><CopyPlus />照这条再建一条</DropdownMenuItem>
            {r.node_id === 0 && <DropdownMenuItem onSelect={() => setLogsRule(r)}><ScrollText />运行日志</DropdownMenuItem>}
            <DropdownMenuSeparator />
            <DropdownMenuItem destructive onSelect={() => del(r)}><Trash2 />{groupSize(r) > 1 ? "删除这台" : "删除"}</DropdownMenuItem>
            {groupSize(r) > 1 && <DropdownMenuItem destructive onSelect={() => delGroup(r)}><Trash2 />删除整组</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  };

  let list: ReactNode;
  if (!data) {
    list = <div className="space-y-3 p-4">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-12" />)}</div>;
  } else if (rules.length === 0) {
    list = <EmptyState icon={ArrowLeftRight} title="还没有转发" description="选一台中转机，填上落地机地址就能用。" action={<Button size="sm" onClick={() => openSheet("create")}><Plus />新建转发</Button>} />;
  } else if (filtered.length === 0) {
    const allGood = status === "issue" && !q.trim() && nodeFilter === "all";
    list = <EmptyState icon={allGood ? ArrowLeftRight : Search} title={allGood ? "没有出问题的转发" : "没有找到转发"} action={<Button variant="outline" size="sm" onClick={clearFilters}>看全部转发</Button>} />;
  } else if (wide) {
    list = (
      <Table className="[&_td]:px-3 [&_th]:px-3">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="w-10 pr-0"><Checkbox checked={headerChecked} onCheckedChange={toggleAll} aria-label="全选" /></TableHead>
            <TableHead><SortButton k="tag" sort={sort} onSort={onSort} /></TableHead>
            <TableHead>
              <span className="flex items-center gap-2"><SortButton k="node" sort={sort} onSort={onSort} /><SortButton k="port" sort={sort} onSort={onSort} /><ArrowRight className="h-3 w-3" />落地机</span>
            </TableHead>
            <TableHead><span className="flex items-center gap-2">状态<SortButton k="latency" sort={sort} onSort={onSort} /></span></TableHead>
            <TableHead><SortButton k="traffic" sort={sort} onSort={onSort} /></TableHead>
            <TableHead className="text-right">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {filtered.map((r) => (
            <TableRow key={r.tag} data-state={selected.has(r.tag) ? "selected" : undefined}>
              <TableCell className="pr-0"><Checkbox checked={selected.has(r.tag)} onCheckedChange={() => toggleOne(r.tag)} aria-label={`选择 ${r.tag}`} /></TableCell>
              <TableCell className="min-w-32 max-w-56">{nameBlock(r)}</TableCell>
              <TableCell className="min-w-80"><RouteLine rule={r} /></TableCell>
              <TableCell><StatusCell rule={r} isAdmin={isAdmin} onFix={(how) => fix(r, how)} /></TableCell>
              <TableCell><Traffic rule={r} /></TableCell>
              <TableCell className="pl-0">{actions(r)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    );
  } else {
    list = (
      <>
        <div className="flex h-11 items-center justify-between gap-3 border-b px-4">
          <label className="flex h-full cursor-pointer items-center gap-2.5 text-[13px]"><Checkbox checked={headerChecked} onCheckedChange={toggleAll} />全选</label>
          <div className="flex items-center gap-1">
            <Select value={sort.key || "none"} onValueChange={(v) => setSort(v === "none" ? { key: null, dir: "asc" } : { key: v as SortKey, dir: v === "traffic" ? "desc" : "asc" })}>
              <SelectTrigger aria-label="排序" className="h-8 w-auto gap-1 border-0 bg-transparent px-2 text-[13px] shadow-none"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">默认排序</SelectItem>
                {SORT_KEYS.map((k) => <SelectItem key={k} value={k}>按{SORT_LABEL[k]}</SelectItem>)}
              </SelectContent>
            </Select>
            {sort.key && (
              <Button size="icon-sm" variant="ghost" onClick={() => setSort((p) => ({ ...p, dir: p.dir === "asc" ? "desc" : "asc" }))}>
                {sort.dir === "asc" ? <ArrowUp /> : <ArrowDown />}<span className="sr-only">{sort.dir === "asc" ? "现在从小到大，点击反过来" : "现在从大到小，点击反过来"}</span>
              </Button>
            )}
          </div>
        </div>
        <ul className="divide-y">
          {filtered.map((r) => (
            <li key={r.tag} className={cn("space-y-3 p-4", selected.has(r.tag) && "bg-primary/[0.06]")}>
              <div className="flex items-start gap-3">
                <label className="-m-3 cursor-pointer p-3"><Checkbox checked={selected.has(r.tag)} onCheckedChange={() => toggleOne(r.tag)} aria-label={`选择 ${r.tag}`} className="mt-0.5" /></label>
                <div className="min-w-0 flex-1">{nameBlock(r)}</div>
                <div className="shrink-0"><StatusCell rule={r} isAdmin={isAdmin} onFix={(how) => fix(r, how)} /></div>
              </div>
              <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
                <div className="min-w-0 basis-64 grow"><RouteLine rule={r} /></div>
                <Traffic rule={r} />
              </div>
              {actions(r, true)}
            </li>
          ))}
        </ul>
      </>
    );
  }

  return (
    <div className={cn(selected.size > 0 && "pb-20")}>
      <PageHeader
        title="转发"
        description={!data ? undefined : counts.issue > 0
          ? <>有 {counts.issue} 条出了问题{status !== "issue" && <button type="button" onClick={() => { clearFilters(); setStatus("issue"); }} className="ml-2 text-primary underline-offset-4 hover:underline">去看看</button>}</>
          : counts.running > 0 ? `${counts.running} 条正在运行，没有问题` : undefined}
        actions={<>
          {isAdmin && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm">更多<ChevronDown className="opacity-60" /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuItem onSelect={() => setBatchOpen(true)}><ListPlus />批量添加</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setImportOpen(true)}><FileUp />从文件导入</DropdownMenuItem>
                <DropdownMenuItem onSelect={exportRules}><FileDown />导出全部转发</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <Button size="sm" onClick={() => openSheet("create")}><Plus />新建转发</Button>
        </>}
      />
      <ErrorBanner message={error} />

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-3 border-b p-3">
          <Tabs value={status} onValueChange={(v) => setStatus(v as StatusFilter)} className="max-sm:w-full">
            <TabsList className="max-sm:flex">
              {([["all", "全部"], ["running", "运行中"], ["stopped", "已停止"], ["issue", "有问题"]] as const).map(([k, label]) => (
                <TabsTrigger key={k} value={k} className="max-sm:flex-1 max-sm:gap-1 max-sm:px-1">
                  {label}
                  <span className={cn("tabular rounded px-1 text-[11px]", k === "issue" && counts.issue > 0 ? "bg-destructive/10 text-destructive" : "text-muted-foreground")}>{counts[k]}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <div className="ml-auto flex flex-1 items-center justify-end gap-2 max-sm:basis-full">
            <Select value={nodeFilter} onValueChange={setNodeFilter}>
              <SelectTrigger aria-label="按中转机筛选" className="h-9 w-32 shrink-0 sm:w-40"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部中转机</SelectItem>
                <SelectItem value="0">面板本机</SelectItem>
                {nodes.map((n) => <SelectItem key={n.id} value={String(n.id)}>{n.name}</SelectItem>)}
              </SelectContent>
            </Select>
            <div className="relative min-w-0 flex-1 sm:max-w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input ref={searchRef} aria-label="搜索转发" title="按 / 直接搜索" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { setQ(""); e.currentTarget.blur(); } }} placeholder="搜名称、地址、端口" className="pl-9 pr-8" />
              {q && <button type="button" aria-label="清空搜索" onClick={() => setQ("")} className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"><X className="h-3.5 w-3.5" /></button>}
            </div>
          </div>
        </div>
        {list}
        {data && filtered.length > 0 && filtered.length < rules.length && (
          <div className="border-t px-4 py-2.5 text-xs text-muted-foreground">
            找到 {filtered.length} 条，共 {rules.length} 条<button type="button" onClick={clearFilters} className="ml-2 text-primary underline-offset-4 hover:underline">看全部</button>
          </div>
        )}
      </Card>

      {selected.size > 0 && (
        <div className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--bottom-nav,0px)+1.5rem)] z-40 flex justify-center px-4 lg:pl-56">
          <div className="pointer-events-auto flex items-center gap-0.5 rounded-xl border bg-popover p-1.5 pl-3 max-sm:[&_button]:px-2 sm:gap-1 sm:pl-4 shadow-2xl animate-in fade-in-0 slide-in-from-bottom-4">
            <span className="mr-1 whitespace-nowrap text-[13px] sm:mr-2">选了 <b className="tabular">{selected.size}</b> 条</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => runBatch("start")}><Play className="text-success" />启动</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => runBatch("stop")}><Pause />停止</Button>
            <Button size="sm" variant="ghost" disabled={busy} className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => runBatch("delete")}><Trash2 />删除</Button>
            <div className="mx-1 h-5 w-px bg-border max-sm:hidden" />
            <Tooltip content="取消选择">
              <Button size="icon-sm" variant="ghost" onClick={() => setSelected(new Set())}><X /><span className="sr-only">取消选择</span></Button>
            </Tooltip>
          </div>
        </div>
      )}

      <RuleSheet open={sheet.open} mode={sheet.mode} rule={sheet.rule} nodes={nodes} rules={rules} nodeId={nodeFilter === "all" ? undefined : nodeFilter} onClose={() => setSheet((s) => ({ ...s, open: false }))} onSaved={reload} />
      {logsRule && <LogsDialog rule={logsRule} onClose={() => setLogsRule(null)} />}
      {isAdmin && <>
        <BatchDialog open={batchOpen} onOpenChange={setBatchOpen} rules={rules} nodes={nodes} onDone={reload} />
        <ImportDialog open={importOpen} onOpenChange={setImportOpen} rules={rules} nodes={nodes} onDone={reload} />
      </>}
    </div>
  );
}
