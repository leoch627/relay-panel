import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Check, ChevronDown, Columns3, Copy, FileDown, FileUp, Link2, ListPlus, MoreHorizontal, Pause, Pencil, Play, Plus, ScrollText, Search, SlidersHorizontal, Trash2, X,
} from "lucide-react";
import { api, errMsg, type NodeInfo, type Rule } from "@/api";
import { cn, escTime } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { readHashParams, writeHashParams } from "@/lib/route";
import type { SortDir } from "@/lib/ruleForm";
import { isHalted, hasIssue, ruleState } from "@/lib/ruleState";
import { hasToken, matchQuery, parseQuery, toggleToken } from "@/lib/ruleQuery";
import { fmtListen, fmtTarget, groupMembers } from "@/lib/ruleEdit";
import { buildRuleRows, refreshRows, type RuleRow } from "@/lib/ruleGroups";
import { COLUMNS, SORT_KEYS, type ColPrefs, type RuleSortKey } from "@/lib/ruleTable";
import { rulePutBody, type RulePatch } from "@/lib/rulePatch";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ErrorBanner, StatusDot, nodeTone } from "@/components/common";
import { confirm } from "@/components/confirm";
import { copyEntry } from "@/views/rules/entry";
import { BatchEdit } from "@/views/rules/BatchEdit";
import { RulesTable, type Editing } from "@/views/rules/RulesTable";
import { RuleSheet, type SheetMode } from "@/views/rules/RuleSheet";
import { BatchDialog, ImportDialog, LogsDialog } from "@/views/rules/dialogs";

type StatusFilter = "all" | "running" | "stopped" | "issue";
const STATUS_TABS: [StatusFilter, string][] = [["all", "全部"], ["running", "运行"], ["stopped", "停止"], ["issue", "异常"]];
// 筛选 chip 直接往搜索框里写 token，可以和手写条件混用，也跟着 URL 一起保存
const CHIPS: [string, string][] = [
  ["proxy:on", "PROXY"], ["tunnel:on", "隧道"], ["limit:on", "限速"], ["quota:on", "配额"],
];
const COLS_KEY = "relay-rules-columns";
const SYNTAX = "node: port: rport: ip: host: tag: group: remark: owner: state: proto: proxy: tunnel: limit: quota: probe:  前加 - 取反，port 支持 20000-20100";

function readView() {
  const h = readHashParams();
  const st = h.get("status") as StatusFilter, [k, d] = (h.get("sort") || "").split(".");
  const node = h.get("node");
  return {
    q: h.get("q") || "", status: STATUS_TABS.some(([s]) => s === st) ? st : ("all" as StatusFilter),
    nodes: node && node !== "all" ? node.split(",").filter(Boolean) : [],
    sort: { key: SORT_KEYS.includes(k as RuleSortKey) ? (k as RuleSortKey) : null, dir: (d === "desc" ? "desc" : "asc") as SortDir },
  };
}

function readPrefs(): ColPrefs {
  try { const v = JSON.parse(localStorage.getItem(COLS_KEY) || "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}

const overQuota = (r: Rule) => r.over_quota || !!r.stats?.over_quota;
const chipCls = (on: boolean) => cn("inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded border px-1.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
  on ? "border-primary/60 bg-primary/15 text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground");

export function Rules({ isAdmin }: { isAdmin: boolean }) {
  const [sheet, setSheet] = useState<{ open: boolean; mode: SheetMode; rule: Rule | null }>({ open: false, mode: "create", rule: null });
  const [logsRule, setLogsRule] = useState<Rule | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchOpen, setBatchOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [bulkTags, setBulkTags] = useState<string[] | null>(null);
  // 筛选、搜索和排序写进地址栏，刷新页面或从别的页面跳过来时保持
  const [view, setView] = useState(readView);
  const { q, status, nodes: nodeFilter, sort } = view;
  const patchView = useCallback((p: Partial<ReturnType<typeof readView>>) => setView((v) => ({ ...v, ...p })), []);
  const [prefs, setPrefs] = useState(readPrefs);
  const [busy, setBusy] = useState(false);
  const [busyTags, setBusyTags] = useState<Set<string>>(new Set());
  const [active, setActive] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<Editing | null>(null);
  const [menu, setMenu] = useState<{ row: RuleRow; x: number; y: number } | null>(null);
  const [overlay, setOverlay] = useState<Map<string, RulePatch>>(new Map());
  const searchRef = useRef<HTMLInputElement>(null);
  const dirtyRef = useRef(false);

  useEffect(() => {
    writeHashParams({ q: q.trim(), status: status === "all" ? null : status, node: nodeFilter.join(","), sort: sort.key ? `${sort.key}.${sort.dir}` : null });
  }, [q, status, nodeFilter, sort]);
  useEffect(() => {
    const onHash = () => { if (location.hash.startsWith("#/rules")) setView(readView()); };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => { try { localStorage.setItem(COLS_KEY, JSON.stringify(prefs)); } catch { /* 无痕模式下不保存 */ } }, [prefs]);

  // 第一次点升序（流量、连接数默认降序），再点反向，第三次取消排序
  const onSort = (k: RuleSortKey) => setView((v) => {
    const first: SortDir = k === "traffic" || k === "conns" ? "desc" : "asc", p = v.sort;
    return { ...v, sort: p.key !== k ? { key: k, dir: first } : p.dir === first ? { key: k, dir: first === "asc" ? "desc" : "asc" } : { key: null, dir: "asc" } };
  });

  const request = useCallback(async (signal: AbortSignal) => {
    const [ruleData, nodeData] = await Promise.all([
      api<{ rules: Rule[] }>("/api/rules", { signal }),
      api<{ nodes: NodeInfo[] }>("/api/nodes", { signal }),
    ]);
    return { rules: ruleData.rules || [], nodes: nodeData.nodes || [] };
  }, []);
  const { data, error, reload } = usePolling(request);
  // 保存成功到下一次刷新之间先显示新值，避免闪回旧值
  useEffect(() => setOverlay((p) => (p.size ? new Map() : p)), [data]);
  const rules = useMemo(() => (data?.rules || []).map((r) => (overlay.has(r.tag) ? { ...r, ...overlay.get(r.tag) } : r)), [data, overlay]);
  const nodes = useMemo(() => data?.nodes || [], [data]);
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const rulesRef = useRef(rules);
  rulesRef.current = rules;

  // 列表刷新后剔除已不存在的选中项
  useEffect(() => {
    setSelected((prev) => {
      const tags = new Set(rules.map((r) => r.tag));
      const next = new Set([...prev].filter((t) => tags.has(t)));
      return next.size === prev.size ? prev : next;
    });
  }, [rules]);

  const dq = useDeferredValue(q);
  const matched = useMemo(() => {
    const tokens = parseQuery(dq), ids = new Set(nodeFilter);
    return rules.filter((r) => (!ids.size || ids.has(String(r.node_id))) && matchQuery(r, tokens));
  }, [rules, dq, nodeFilter]);
  // 状态计数跟随其他筛选条件
  const counts = useMemo(() => {
    const c = { all: matched.length, running: 0, stopped: 0, issue: 0 };
    for (const r of matched) {
      const { group } = ruleState(r);
      if (group !== "issue") c[group]++;
      if (hasIssue(r)) c.issue++;
    }
    return c;
  }, [matched]);
  const shown = useMemo(() => (status === "all" ? matched : matched.filter((r) => (status === "issue" ? hasIssue(r) : ruleState(r).group === status))), [matched, status]);
  // 同组规则合并成一行，点开才列出各节点
  const built = useMemo(() => buildRuleRows(shown, rules, expanded, sort.key, sort.dir), [shown, rules, expanded, sort]);

  // 编辑期间冻结行的顺序和范围：移动 DOM 会让输入框失焦，被筛掉则会丢掉输入
  const frozen = useRef<RuleRow[]>([]);
  if (!editing) frozen.current = built;
  const rows = useMemo(() => (editing ? refreshRows(frozen.current, rules) : built), [editing, built, rules]);

  const nodeCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rules) m.set(String(r.node_id), (m.get(String(r.node_id)) || 0) + 1);
    return m;
  }, [rules]);

  const visibleSelected = shown.filter((r) => selected.has(r.tag)).length;
  const allChecked = shown.length > 0 && visibleSelected === shown.length ? true : visibleSelected > 0 ? "indeterminate" as const : false;
  const toggleAll = () => setSelected((prev) => {
    const next = new Set(prev);
    shown.forEach((r) => (allChecked === true ? next.delete(r.tag) : next.add(r.tag)));
    return next;
  });
  const anchor = useRef<string | null>(null);
  // 勾选组行等于勾选组内符合筛选的全部成员
  const selectOne = (row: RuleRow, range: boolean) => {
    const from = rows.findIndex((r) => r.id === anchor.current), to = rows.findIndex((r) => r.id === row.id);
    const on = !row.tags.every((t) => selected.has(t));
    const tags = range && from >= 0 ? rows.slice(Math.min(from, to), Math.max(from, to) + 1).flatMap((r) => r.tags) : row.tags;
    setSelected((prev) => { const next = new Set(prev); tags.forEach((t) => (on ? next.add(t) : next.delete(t))); return next; });
    anchor.current = row.id;
    setActive(row.id);
  };
  const toggleExpand = (id: string) => setExpanded((p) => { const n = new Set(p); if (!n.delete(id)) n.add(id); return n; });

  const saveField = async (tag: string, patch: RulePatch) => {
    const cur = rulesRef.current.find((r) => r.tag === tag);
    if (!cur) throw new Error("规则不存在");
    await api(`/api/rules/${encodeURIComponent(tag)}`, { method: "PUT", body: rulePutBody(cur, rulesRef.current, patch) });
    setOverlay((p) => { const n = new Map(p); groupMembers(cur, rulesRef.current).forEach((m) => n.set(m.tag, { ...n.get(m.tag), ...patch })); return n; });
    toast.success(`${cur.group || tag} 已保存`);
    reload();
  };

  const runBatch = async (action: "start" | "stop" | "delete") => {
    if (!selected.size) return;
    if (action === "delete" && !(await confirm({ title: `删除 ${selected.size} 条规则？`, description: "实例停止并清理，不可撤销。", confirmText: "删除", destructive: true }))) return;
    if (action === "stop" && !(await confirm({ title: `停止 ${selected.size} 条规则？`, description: "现有连接会断开。", confirmText: "停止" }))) return;
    if (action === "start" && rules.some((r) => selected.has(r.tag) && overQuota(r)) &&
      !(await confirm({ title: "包含已超配额的规则", description: "启动会清零用量并重新计算配额。", confirmText: "启动" }))) return;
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
      !(await confirm({ title: `停止 ${r.tag}？`, description: `${fmtListen(r)} 上的现有连接会断开。`, confirmText: "停止" }))) return;
    if (action === "start" && overQuota(r) &&
      !(await confirm({ title: `重新启动 ${r.tag}？`, description: "已超配额，启动会清零用量并重新计算。", confirmText: "重新启动" }))) return;
    setBusyTags((p) => new Set(p).add(r.tag));
    try {
      await api(`/api/rules/${encodeURIComponent(r.tag)}/${action}`, { method: "POST" });
      toast.success(action === "start" ? `已下发启动：${r.tag}` : `已下发停止：${r.tag}`);
      reload();
    } catch (e) { toast.error(errMsg(e)); }
    finally { setBusyTags((p) => { const n = new Set(p); n.delete(r.tag); return n; }); }
  };

  // 整组启停走批量接口；混合状态时 action 由菜单指定
  const toggleGroup = async ({ id, group }: RuleRow, action?: "start" | "stop") => {
    const g = group!, act = action || (g.members.every(isHalted) ? "start" : "stop");
    const hit = g.members.filter((m) => isHalted(m) === (act === "start"));
    if (act === "stop" && !(await confirm({ title: `停止整组 ${g.name}？`, description: `${hit.length} 个节点上的现有连接会断开。`, confirmText: `停止 ${hit.length} 条` }))) return;
    if (act === "start" && hit.some(overQuota) && !(await confirm({ title: "包含已超配额的规则", description: "启动会清零用量并重新计算配额。", confirmText: "启动" }))) return;
    setBusyTags((p) => new Set(p).add(id));
    try {
      const res = await api<{ done: number; skipped: number; error?: string }>("/api/rules/batch", { body: { tags: hit.map((m) => m.tag), action: act } });
      toast[res.error ? "warning" : "success"](`已下发${act === "start" ? "启动" : "停止"}：${g.name}，${res.done}/${hit.length}`, { description: res.error || undefined });
      reload();
    } catch (e) { toast.error(errMsg(e)); }
    finally { setBusyTags((p) => { const n = new Set(p); n.delete(id); return n; }); }
  };

  const groupSize = (r: Rule) => groupMembers(r, rules).length;

  const delGroup = async (r: Rule) => {
    const n = groupSize(r);
    if (!(await confirm({ title: `删除整组 ${r.group}？`, description: `${n} 个节点上的实例全部删除，不可撤销。`, confirmText: `删除 ${n} 条`, destructive: true }))) return;
    try { await api(`/api/rules/${encodeURIComponent(r.tag)}?group=1`, { method: "DELETE" }); toast.success(`已删除规则组 ${r.group}`); reload(); }
    catch (e) { toast.error(errMsg(e)); }
  };

  const del = async (r: Rule) => {
    const where = groupSize(r) > 1 ? `只删 ${r.node_name}，组 ${r.group} 其他节点保留。` : "实例停止并清理，不可撤销。";
    if (!(await confirm({ title: `删除 ${r.tag}？`, description: `${r.node_name} ${fmtListen(r)} → ${fmtTarget(r)}\n${where}`, confirmText: "删除", destructive: true }))) return;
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
  const clearFilters = () => patchView({ q: "", status: "all", nodes: [] });

  // 全局快捷键：/ 搜索，j/k 或方向键移动，Enter 编辑，F2 行内编辑，空格勾选，→/← 展开收起，c 复制入口，n 新建
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyRef.current = (e) => {
    const t = e.target as HTMLElement | null;
    if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
    if (document.querySelector("[role=dialog],[role=alertdialog],[role=menu]")) return;
    if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return;
    if (e.key === "/") { e.preventDefault(); searchRef.current?.focus(); searchRef.current?.select(); return; }
    if (editing) return;
    if (e.key === "n") { e.preventDefault(); openSheet("create"); return; }
    if (e.key === "Escape") { if (selected.size) setSelected(new Set()); else setActive(null); return; }
    const i = rows.findIndex((r) => r.id === active), cur = rows[i];
    const move = (d: number) => { e.preventDefault(); const next = rows[Math.min(rows.length - 1, Math.max(0, i < 0 ? 0 : i + d))]; if (next) setActive(next.id); };
    if (e.key === "j" || (cur && e.key === "ArrowDown")) return move(1);
    if (e.key === "k" || (cur && e.key === "ArrowUp")) return move(-1);
    if (!cur || (t?.closest("button,a") && (e.key === "Enter" || e.key === " "))) return;
    if (e.key === "Enter") { e.preventDefault(); openSheet("edit", cur.rule); }
    else if (e.key === "F2") { e.preventDefault(); setEditing({ id: cur.id, field: "listen" }); }
    else if (e.key === " ") { e.preventDefault(); selectOne(cur, e.shiftKey); }
    else if (e.key === "ArrowRight" || e.key === "ArrowLeft") { if (expanded.has(cur.id) !== (e.key === "ArrowRight")) toggleExpand(cur.id); }
    else if (e.key === "c") void copyEntry(cur.group ? cur.group.members : [cur.rule], nodeMap);
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keyRef.current(e);
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  // 没有规则用到的筛选项不显示
  const usedChips = useMemo(() => new Set(CHIPS.filter(([t]) => rules.some((r) => matchQuery(r, parseQuery(t)))).map(([t]) => t)), [rules]);
  const filtering = !!q.trim() || status !== "all" || nodeFilter.length > 0;
  const toggleNode = (id: string) => patchView({ nodes: nodeFilter.includes(id) ? nodeFilter.filter((x) => x !== id) : [...nodeFilter, id] });
  const nodeLabel = nodeFilter.map((id) => (id === "0" ? "本机" : nodeMap.get(Number(id))?.name || `#${id}`)).join(", ");
  const mr = menu?.row.rule, mg = menu?.row.group;
  const kbd = (k: string) => <span className="ml-auto pl-4 font-mono text-[10px] text-muted-foreground max-sm:hidden">{k}</span>;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 [@media(min-width:1400px)]:flex-nowrap">
        <h1 className="whitespace-nowrap text-[13px] font-semibold">转发规则</h1>
        <div role="group" aria-label="状态" className="flex h-7 items-center rounded-md border bg-card p-0.5">
          {STATUS_TABS.map(([k, label]) => (
            <button key={k} type="button" aria-pressed={status === k} onClick={() => patchView({ status: k })}
              className={cn("flex h-full items-center gap-1 rounded px-2 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50", status === k && "bg-accent text-foreground")}>
              {label}<span className={cn("tabular font-mono text-[11px]", k === "issue" && counts.issue > 0 && "text-destructive")}>{counts[k]}</span>
            </button>
          ))}
        </div>
        <div className="relative order-last w-full min-w-0 sm:order-none sm:w-auto sm:flex-1">
          <Search className="pointer-events-none absolute left-2 top-1.5 h-4 w-4 text-muted-foreground" />
          <input
            ref={searchRef} value={q} onChange={(e) => patchView({ q: e.target.value })} aria-label="搜索规则" title={SYNTAX} spellCheck={false} autoComplete="off"
            onKeyDown={(e) => {
              if (e.key === "Escape") { if (q) patchView({ q: "" }); else e.currentTarget.blur(); }
              else if ((e.key === "Enter" || e.key === "ArrowDown") && !e.nativeEvent.isComposing && rows[0]) { e.preventDefault(); e.currentTarget.blur(); setActive(rows[0].id); }
            }}
            placeholder="node:HK port:20001 proxy:v2  /"
            className="h-7 w-full rounded-md border border-input bg-card pl-7 pr-7 font-mono text-xs outline-none placeholder:text-muted-foreground/60 focus-visible:border-ring"
          />
          {q && <button type="button" aria-label="清空搜索" onClick={() => patchView({ q: "" })} className="absolute right-1.5 top-1.5 rounded p-0.5 text-muted-foreground hover:text-foreground"><X className="h-3 w-3" /></button>}
        </div>
      <div className="order-last flex w-full items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [@media(min-width:1400px)]:order-none [@media(min-width:1400px)]:w-auto">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className={chipCls(nodeFilter.length > 0)}>节点{nodeLabel && <span className="max-w-52 truncate font-mono">{nodeLabel}</span>}<ChevronDown className="h-3 w-3" /></button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 w-52 overflow-y-auto">
            {[{ id: 0, name: "本机" } as NodeInfo, ...nodes].map((n) => (
              <DropdownMenuItem key={n.id} onSelect={(e) => { e.preventDefault(); toggleNode(String(n.id)); }}>
                <Check className={cn(!nodeFilter.includes(String(n.id)) && "invisible")} /><StatusDot tone={n.id === 0 ? "success" : nodeTone(n)} />
                <span className="truncate">{n.name}</span><span className="ml-auto font-mono text-[11px] text-muted-foreground">{nodeCounts.get(String(n.id)) || 0}</span>
              </DropdownMenuItem>
            ))}
            {nodeFilter.length > 0 && <><DropdownMenuSeparator /><DropdownMenuItem onSelect={() => patchView({ nodes: [] })}>全部节点</DropdownMenuItem></>}
          </DropdownMenuContent>
        </DropdownMenu>
        {CHIPS.map(([token, label]) => { const on = hasToken(q, token); if (!on && !usedChips.has(token)) return null; return <button key={token} type="button" aria-pressed={on} title={token} onClick={() => patchView({ q: toggleToken(q, token) })} className={chipCls(on)}>{label}</button>; })}
        {filtering && <button type="button" onClick={clearFilters} className="h-6 shrink-0 px-1.5 text-[11px] text-muted-foreground hover:text-foreground">清除</button>}
      </div>
        <div className="ml-auto flex items-center gap-1.5">
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button size="icon-sm" variant="outline" className="h-7 w-7" title="列"><Columns3 /><span className="sr-only">列</span></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              {COLUMNS.filter((c) => c.key !== "owner" || isAdmin).map((c) => {
                const v = prefs[c.key];
                return (
                  <DropdownMenuItem key={c.key} onSelect={(e) => { e.preventDefault(); setPrefs((p) => { const n = { ...p }; if (v === undefined) n[c.key] = false; else if (v === false) n[c.key] = true; else delete n[c.key]; return n; }); }}>
                    <Check className={cn(v === false && "invisible")} />{c.label}<span className="ml-auto text-[11px] text-muted-foreground">{v === undefined ? "自动" : v ? "固定" : "隐藏"}</span>
                  </DropdownMenuItem>
                );
              })}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setPrefs({})}>恢复默认</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {isAdmin && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button size="icon-sm" variant="outline" className="h-7 w-7" title="批量添加、导入、导出"><MoreHorizontal /><span className="sr-only">更多操作</span></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-40">
                <DropdownMenuItem onSelect={() => setBatchOpen(true)}><ListPlus />批量添加</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setImportOpen(true)}><FileUp />导入 JSON</DropdownMenuItem>
                <DropdownMenuItem onSelect={exportRules}><FileDown />导出 JSON</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <Button size="xs" onClick={() => openSheet("create")} title="新建 n"><Plus />新建</Button>
        </div>
      </div>
      <ErrorBanner message={error} className="mb-0 rounded-md py-1 text-xs" />

      <div className="overflow-hidden rounded-md border bg-card">
        <RulesTable
          rows={rows} rules={rules} nodeMap={nodeMap} showOwner={isAdmin && new Set(rules.map((r) => r.owner)).size > 1} prefs={prefs}
          sort={sort} onSort={onSort} selected={selected} onSelect={selectOne} onSelectAll={toggleAll} allChecked={allChecked}
          active={active} onActive={setActive} expanded={expanded} onExpand={toggleExpand} editing={editing} onEdit={setEditing} onSave={saveField} dirtyRef={dirtyRef}
          onOpen={(r) => openSheet("edit", r)} onToggle={(row) => void (row.group ? toggleGroup(row) : toggleRule(row.rule))} onMenu={(row, x, y) => setMenu({ row, x, y })} busyTags={busyTags}
          empty={
            <div className="flex h-24 items-center justify-center gap-3 text-xs text-muted-foreground">
              {!data ? (error ? "加载失败" : "加载中") : rules.length ? <>无匹配<Button size="xs" variant="outline" onClick={clearFilters}>清除筛选</Button></> : <>没有规则<Button size="xs" onClick={() => openSheet("create")}><Plus />新建</Button></>}
            </div>
          }
        />
        <div className={cn("flex h-9 items-center gap-1 overflow-x-auto whitespace-nowrap border-t px-2 text-xs", selected.size ? "bg-primary/10" : "text-muted-foreground")}>
          {selected.size > 0 ? <>
            <span className="tabular mr-1">已选 {selected.size}{visibleSelected < selected.size && <span className="text-warning">，{selected.size - visibleSelected} 条不在当前筛选内</span>}</span>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => setBulkTags([...selected])}><SlidersHorizontal />批量修改</Button>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => runBatch("start")}><Play className="text-success" />启动</Button>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => runBatch("stop")}><Pause />停止</Button>
            <Button size="xs" variant="ghost" disabled={busy} className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => runBatch("delete")}><Trash2 />删除</Button>
            <Button size="xs" variant="ghost" className="ml-auto" title="Esc" onClick={() => setSelected(new Set())}><X />取消</Button>
          </> : <>
            <span className="tabular">{rows.filter((r) => !r.child).length} 行，{shown.length}/{rules.length} 条</span>
            <span className="ml-auto text-[11px] max-md:hidden" title="j/k 移动，Enter 编辑，F2 改监听，空格 勾选，→/← 展开收起，c 复制入口，n 新建">双击单元格直接改</span>
          </>}
        </div>
      </div>

      <DropdownMenu open={!!menu} onOpenChange={(o) => !o && setMenu(null)}>
        <DropdownMenuTrigger asChild><span aria-hidden className="pointer-events-none fixed h-0 w-0" style={{ left: menu?.x ?? 0, top: menu?.y ?? 0 }} /></DropdownMenuTrigger>
        <DropdownMenuContent align="start" sideOffset={2} className="w-48" onCloseAutoFocus={(e) => e.preventDefault()}>
          {mr && <>
            <DropdownMenuItem onSelect={() => openSheet("edit", mr)}><Pencil />{mg ? "编辑整组" : "编辑"}{kbd("Enter")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openSheet("duplicate", mr)}><Copy />复制规则</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void copyEntry(mg ? mg.members : [mr], nodeMap)}><Link2 />复制入口{kbd("c")}</DropdownMenuItem>
            {mg ? <>
              {mg.members.some(isHalted) && <DropdownMenuItem onSelect={() => void toggleGroup(menu!.row, "start")}><Play />启动整组</DropdownMenuItem>}
              {!mg.members.every(isHalted) && <DropdownMenuItem onSelect={() => void toggleGroup(menu!.row, "stop")}><Pause />停止整组</DropdownMenuItem>}
            </> : <DropdownMenuItem onSelect={() => void toggleRule(mr)}>{isHalted(mr) ? <Play /> : <Pause />}{isHalted(mr) ? "启动" : "停止"}</DropdownMenuItem>}
            {!mg && mr.node_id === 0 && <DropdownMenuItem onSelect={() => setLogsRule(mr)}><ScrollText />日志</DropdownMenuItem>}
            <DropdownMenuSeparator />
            {!mg && <DropdownMenuItem destructive onSelect={() => void del(mr)}><Trash2 />删除{groupSize(mr) > 1 && `（仅 ${mr.node_name}）`}</DropdownMenuItem>}
            {groupSize(mr) > 1 && <DropdownMenuItem destructive onSelect={() => void delGroup(mr)}><Trash2 />删除整组 ×{groupSize(mr)}</DropdownMenuItem>}
          </>}
        </DropdownMenuContent>
      </DropdownMenu>

      {bulkTags && <BatchEdit tags={bulkTags} rules={rules} rulesRef={rulesRef} onClose={() => setBulkTags(null)} onDone={(failed) => { reload(); setSelected(new Set(failed)); if (!failed.length) toast.success("批量修改完成"); }} />}
      <RuleSheet open={sheet.open} mode={sheet.mode} rule={sheet.rule} nodes={nodes} rules={rules} onClose={() => setSheet((s) => ({ ...s, open: false }))} onSaved={reload} />
      {logsRule && <LogsDialog rule={logsRule} onClose={() => setLogsRule(null)} />}
      {isAdmin && <>
        <BatchDialog open={batchOpen} onOpenChange={setBatchOpen} rules={rules} nodes={nodes} onDone={reload} />
        <ImportDialog open={importOpen} onOpenChange={setImportOpen} onDone={reload} />
      </>}
    </div>
  );
}
