import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronRight, MoreHorizontal, Pause, Pencil, Play } from "lucide-react";
import type { NodeInfo, Rule } from "@/api";
import { cn, escTime, fmtBytes } from "@/lib/utils";
import type { SortDir } from "@/lib/ruleForm";
import { isHalted, probeReason, probeView, ruleState, toneText } from "@/lib/ruleState";
import { fmtLimit, fmtListen, fmtTarget, type EditField } from "@/lib/ruleEdit";
import { COLUMNS, layoutColumns, ruleUsed, type ColKey, type ColPrefs, type ColWidths, type RuleSortKey } from "@/lib/ruleTable";
import type { RulePatch } from "@/lib/rulePatch";
import { issueReason, type GroupSummary, type RuleRow } from "@/lib/ruleGroups";
import { Checkbox } from "@/components/ui/checkbox";
import { StatusDot } from "@/components/common";
import { copyEntry, ruleEntry } from "@/views/rules/entry";
import { InlineEdit } from "@/views/rules/InlineEdit";
import { RuleDetail } from "@/views/rules/RuleDetail";

// id 是行 id：单条规则为标签，规则组见 groupRowId
export interface Editing { id: string; field: EditField }
export interface TableProps {
  rows: RuleRow[]; rules: Rule[]; nodeMap: Map<number, NodeInfo>; showOwner: boolean; prefs: ColPrefs;
  sort: { key: RuleSortKey | null; dir: SortDir }; onSort: (k: RuleSortKey) => void;
  selected: Set<string>; onSelect: (row: RuleRow, range: boolean) => void; onSelectAll: () => void; allChecked: boolean | "indeterminate";
  active: string | null; onActive: (id: string) => void; expanded: Set<string>; onExpand: (id: string) => void;
  editing: Editing | null; onEdit: (e: Editing | null) => void; onSave: (tag: string, patch: RulePatch) => Promise<void>; dirtyRef: MutableRefObject<boolean>;
  onOpen: (r: Rule) => void; onToggle: (row: RuleRow) => void; onMenu: (row: RuleRow, x: number, y: number) => void; busyTags: Set<string>;
  empty: ReactNode;
}

const CH = 7.3, PAD = 14; // 12px 等宽字一格，加左右内边距
const EDIT_ORDER: EditField[] = ["remark", "listen", "target", "proxy", "limit", "quota"];

const short = (b: number) => fmtBytes(b).replace(/ (\w)B$/, "$1").replace(" B", "B");
const trafficText = (r: Rule) => r.traffic_quota_bytes
  ? `${short(ruleUsed(r))}/${short(r.traffic_quota_bytes)} ${Math.round((ruleUsed(r) / r.traffic_quota_bytes) * 100)}%`
  : `↑${short(r.stats?.up || 0)} ↓${short(r.stats?.down || 0)}`;
const tunnelTone = (r: Rule) => (r.tunnel?.active === "active" ? "" : r.tunnel?.active === "inactive" || r.tunnel?.active === "failed" ? "text-destructive" : "text-warning");

function useBox() {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ width: 0, max: 600 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const main = el.closest("main");
      const pad = main ? parseFloat(getComputedStyle(main).paddingBottom) : 0;
      const top = el.getBoundingClientRect().top + window.scrollY;
      const next = { width: el.clientWidth, max: Math.max(320, Math.floor(window.innerHeight - top - pad - 38)) };
      setBox((p) => (p.width === next.width && p.max === next.max ? p : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // 上方错误条出现或筛选行换行时，表格位置会变
    if (el.parentElement?.parentElement) ro.observe(el.parentElement.parentElement);
    window.addEventListener("resize", measure);
    return () => { ro.disconnect(); window.removeEventListener("resize", measure); };
  }, []);
  return [ref, box] as const;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.ceil(n)));
const longest = (rules: Rule[], f: (r: Rule) => string) => rules.reduce((m, r) => Math.max(m, f(r).length), 0) * CH + PAD;

export function RulesTable(p: TableProps) {
  const [ref, box] = useBox();
  const { rows, rules, prefs } = p;
  const compact = box.width > 0 && box.width < 600;

  const layout = useMemo(() => {
    const natural: ColWidths = {
      node: clamp(longest(rules, (r) => r.node_name) + 14, 70, 120), port: clamp(longest(rules, fmtListen), 66, 160),
      target: clamp(longest(rules, (r) => fmtTarget(r)), 130, 250), proto: 40, proxy: 52,
      tunnel: clamp(longest(rules, (r) => r.tunnel ? `TLS→${r.tunnel.exit_name}` : ""), 60, 120), limit: clamp(longest(rules, (r) => fmtLimit(r.rate_limit_kbps)), 60, 90),
      traffic: clamp(longest(rules, trafficText), 96, 146), conns: 56, latency: clamp(longest(rules, (r) => (r.probe && !r.probe.ok ? probeReason(r.probe.err) : "")), 86, box.width < 1100 ? 100 : 146), state: 70, owner: clamp(longest(rules, (r) => r.owner), 52, 90),
    };
    const available = COLUMNS.map((c) => c.key).filter((k) => (k === "owner" ? p.showOwner : k === "tunnel" ? prefs.tunnel || rules.some((r) => r.tunnel_exit_id) : true));
    const tag = clamp(longest(rules, (r) => r.tag) + 50, 130, 200);
    const fixed = 46 + tag + 78;
    // 先让备注显示全，剩下的给没显示全的目标和 RTT 错误原文
    const px = (t: string) => [...t].reduce((n, c) => n + (c.charCodeAt(0) > 255 ? 11.5 : 6.8), 0);
    const want = rules.reduce((m, r) => Math.max(m, px(r.tag) + (r.group ? 44 : 0) + (r.remark ? px(r.remark) + 6 : 0) + 30), 0);
    const extra = Math.max(0, Math.min(want, 240) - tag);
    const l = layoutColumns(box.width, natural, fixed, prefs, available, extra);
    const pv = l.merged.has("proxy") ? 22 : 0; // PROXY 版本并到协议列，要多留位置
    const spare = Math.max(0, box.width - l.total - pv);
    const first = Math.min(spare, extra);
    const cut = l.cols.includes("target") && natural.target >= 250;
    const share = (spare - first) / ((cut ? 2 : 0) + (l.cols.includes("latency") ? 2 : 0) + 2);
    const width: Record<string, number> = { ...natural, proto: natural.proto + pv, tag: tag + first + share * 2, target: natural.target + (cut ? share * 2 : 0), latency: natural.latency + share * 2 };
    return { ...l, width, total: Math.max(l.total + pv, box.width) };
  }, [rules, prefs, box.width, p.showOwner]);

  // 键盘移动时把当前行滚进视野
  useEffect(() => {
    if (p.active) ref.current?.querySelector(`[data-row="${CSS.escape(p.active)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [p.active, ref]);

  // 单击可编辑单元格要等一下，双击时不能先弹出抽屉
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const lastShift = useRef(false);

  const startEdit = (id: string, field: EditField) => {
    if (p.dirtyRef.current) { ref.current?.querySelector<HTMLElement>("[data-editor] input, [data-editor] [tabindex='0']")?.focus(); return; }
    p.onEdit({ id, field });
  };
  const rowHandlers = (row: RuleRow) => { const { id, rule: r, group } = row; return {
    onClick: (e: React.MouseEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("[data-stop]") || e.detail > 1) return;
      if (window.getSelection()?.toString()) return; // 正在选文字
      p.onActive(id);
      const field = t.closest<HTMLElement>("[data-edit]")?.dataset.edit;
      // 组行点开看成员；入口复制全组去重后的地址
      const act = () => (field === "listen" && t.closest("[data-copy]") ? void copyEntry(group ? group.members : [r], p.nodeMap) : group ? p.onExpand(id) : p.onOpen(r));
      clearTimeout(timer.current);
      if (p.dirtyRef.current) return;
      // 组名上立刻展开，不等双击
      if (field && !compact && !(group && field === "remark")) timer.current = setTimeout(act, 230); else act();
    },
    onDoubleClick: (e: React.MouseEvent) => {
      const t = e.target as HTMLElement;
      const field = t.closest<HTMLElement>("[data-edit]")?.dataset.edit as EditField | undefined;
      if (t.closest("[data-stop]") || !field || (group && field === "remark")) return;
      clearTimeout(timer.current);
      window.getSelection()?.removeAllRanges();
      startEdit(id, field);
    },
    onContextMenu: (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).closest("[data-editor]") || window.getSelection()?.toString()) return;
      e.preventDefault();
      clearTimeout(timer.current);
      p.onActive(id);
      p.onMenu(row, e.clientX, e.clientY);
    },
  }; };

  const picked = (row: RuleRow) => { const n = row.tags.filter((t) => p.selected.has(t)).length; return n === 0 ? false : n === row.tags.length ? true : "indeterminate" as const; };
  const nameOf = (row: RuleRow) => (row.group ? `组 ${row.group.name}` : row.rule.tag);
  const check = (row: RuleRow) => (
    <Checkbox
      checked={picked(row)} aria-label={`选择 ${nameOf(row)}`} className="h-3.5 w-3.5 rounded-[4px]"
      onClick={(e) => { lastShift.current = e.shiftKey; }} onCheckedChange={() => p.onSelect(row, lastShift.current)}
    />
  );
  const actions = (row: RuleRow) => {
    const { rule: r, group } = row;
    const halted = group ? group.members.every(isHalted) : isHalted(r);
    return <>
      {group && <button type="button" title="编辑整组" aria-label={`编辑 ${nameOf(row)}`} onClick={() => p.onOpen(r)}
        className="grid h-6 w-6 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"><Pencil className="h-3.5 w-3.5" /></button>}
      <button type="button" disabled={p.busyTags.has(row.id)} onClick={() => p.onToggle(row)} title={`${halted ? "启动" : "停止"}${group ? "整组" : ""}`} aria-label={`${halted ? "启动" : "停止"} ${nameOf(row)}`}
        className={cn("grid h-6 w-6 place-items-center rounded hover:bg-accent disabled:opacity-40", halted ? "text-success" : "text-muted-foreground hover:text-warning")}>
        {halted ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
      </button>
      <button type="button" title="更多" aria-label={`更多 ${nameOf(row)}`} aria-haspopup="menu" onClick={(e) => { const b = e.currentTarget.getBoundingClientRect(); p.onMenu(row, b.right, b.bottom); }}
        className="grid h-6 w-6 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"><MoreHorizontal className="h-3.5 w-3.5" /></button>
    </>;
  };
  const groupSize = (r: Rule) => (r.group ? rules.filter((x) => x.group === r.group).length : 1);

  const editor = ({ id, rule: r }: RuleRow, field: EditField) => p.editing?.id === id && p.editing.field === field && (
    <InlineEdit
      key={`${id}.${field}`} rule={r} rules={rules} field={field} dirtyRef={p.dirtyRef} onSave={(patch) => p.onSave(r.tag, patch)} onClose={() => p.onEdit(null)}
      onTab={(back) => {
        const order = EDIT_ORDER.filter((f) => f === "remark" || layout.cols.includes(({ listen: "port", target: "target", proxy: "proxy", limit: "limit", quota: "traffic" } as const)[f]) || (f === "proxy" && layout.cols.includes("proto")));
        p.onEdit({ id, field: order[(order.indexOf(field) + (back ? -1 : 1) + order.length) % order.length] });
      }}
    />
  );

  const cell = (row: RuleRow, key: ColKey): ReactNode => {
    const { id, rule: r, group: g } = row;
    const node = p.nodeMap.get(r.node_id), st = ruleState(r), pv = probeView(r), merged = layout.merged;
    const dash = <span className="text-muted-foreground/40">-</span>;
    // 悬停出现铅笔；内容裁剪放在内层，编辑框才能溢出单元格
    const editable = (field: EditField, content: ReactNode, title?: string) => (
      <div data-edit={field} className="group/cell relative flex h-[31px] items-center">
        <div className="min-w-0 flex-1 truncate px-1.5" title={title}>{content}</div>
        <button type="button" data-stop tabIndex={-1} aria-label={`编辑 ${nameOf(row)} ${field}`} onClick={() => startEdit(id, field)}
          className="absolute right-0 top-1.5 hidden h-5 w-5 place-items-center rounded border bg-popover text-muted-foreground hover:text-foreground group-hover/cell:grid"><Pencil className="h-3 w-3" /></button>
        {editor(row, field)}
      </div>
    );
    const plain = (content: ReactNode, title?: string, className?: string) => <div className={cn("truncate px-1.5", className)} title={title}>{content}</div>;
    const proxy = r.proxy_protocol ? `v${r.proxy_protocol}` : "";
    if (g) {
      const own = groupCell(g, key, editable, plain);
      if (own !== undefined) return own;
    }
    switch (key) {
      case "node": {
        const bad = r.node_id !== 0 && (!node || !node.online);
        return plain(r.node_name, bad ? `${r.node_name} ${node ? "离线" : "已删除"}${node?.last_seen ? `，最后上报 ${escTime(node.last_seen)}` : ""}` : r.node_name, bad ? "text-destructive" : "");
      }
      case "port": return editable("listen", <span data-copy className="cursor-copy font-mono hover:text-primary">{fmtListen(r)}</span>, `复制 ${ruleEntry(r, node) || "（节点未设置入口地址）"}`);
      case "target": return editable("target", <span className="font-mono">{fmtTarget(r)}{merged.has("tunnel") && r.tunnel && <span className={cn("ml-1.5 text-info", tunnelTone(r))}>⇢{r.tunnel.exit_name}</span>}</span>,
        `${fmtTarget(r)}${r.tunnel ? ` 经 TLS 隧道 ${r.tunnel.exit_name} (${r.tunnel.active})` : ""}`);
      case "proto": {
        const t = <span className="font-mono">{r.enable_tcp && "T"}{r.enable_tcp && r.enable_udp && <span className="text-muted-foreground/50">/</span>}{r.enable_udp && "U"}{merged.has("proxy") && proxy && <span className="ml-1 text-info">{proxy}</span>}</span>;
        const title = `${[r.enable_tcp && "TCP", r.enable_udp && "UDP"].filter(Boolean).join("+")}${proxy ? `, PROXY ${proxy}` : ""}`;
        return merged.has("proxy") ? editable("proxy", t, title) : plain(t, title);
      }
      case "proxy": return editable("proxy", proxy ? <span className="font-mono text-info">{proxy}</span> : dash);
      case "tunnel": return plain(r.tunnel || r.tunnel_exit_id ? <span className={cn("font-mono", tunnelTone(r))}>TLS→{r.tunnel?.exit_name || r.tunnel_exit_id}</span> : dash, r.tunnel ? `${r.tunnel.exit_name}: ${r.tunnel.active}` : undefined);
      case "limit": return editable("limit", r.rate_limit_kbps ? <span className="font-mono">{fmtLimit(r.rate_limit_kbps)}</span> : dash, r.rate_limit_kbps ? `${r.rate_limit_kbps} KB/s` : undefined);
      case "traffic": {
        const quota = r.traffic_quota_bytes, pct = quota ? (ruleUsed(r) / quota) * 100 : 0;
        return <>
          {editable("quota", <span className="font-mono">{trafficText(r)}</span>, `↑ ${fmtBytes(r.stats?.up)} ↓ ${fmtBytes(r.stats?.down)} 合计 ${fmtBytes(ruleUsed(r))}${quota ? `，配额 ${fmtBytes(quota)}` : "，无配额"}`)}
          {quota > 0 && <div className="pointer-events-none absolute inset-x-1.5 bottom-[3px] h-[2px] bg-muted"><div className={cn("h-full", pct >= 100 ? "bg-destructive" : pct >= 80 ? "bg-warning" : "bg-primary")} style={{ width: `${Math.min(100, pct)}%` }} /></div>}
        </>;
      }
      case "conns": return plain(<span className="font-mono">{r.stats?.conns || 0}<span className="text-muted-foreground">/{r.stats?.udp || 0}</span></span>, `TCP ${r.stats?.conns || 0}, UDP ${r.stats?.udp || 0}`);
      case "latency": {
        const showState = merged.has("state") && st.group !== "running";
        const probe = pv && (r.probe?.ok ? pv.label : r.probe?.err || pv.label);
        const title = [showState && st.label, probe && `${probe}  ${escTime(r.probe?.at)}`].filter(Boolean).join("，");
        if (showState) return plain(<span className={toneText[st.tone]}>{st.label}</span>, title);
        return plain(pv ? <span className={cn("font-mono", pv.tone !== "success" && toneText[pv.tone])}>{r.probe?.ok ? pv.label : probeReason(r.probe?.err) || pv.label}</span> : dash, title);
      }
      case "state": return plain(st.group === "running" && st.tone === "success" ? null : <span className={toneText[st.tone]}>{st.label}</span>, r.status.started_at ? `启动 ${escTime(r.status.started_at)}，重启 ${r.status.restarts || 0} 次` : undefined);
      case "owner": return plain(r.owner, r.owner, r.my_rule ? "" : "text-muted-foreground");
    }
  };

  // 组行里和单条规则不一样的列；返回 undefined 的列沿用代表成员的显示
  const groupCell = (g: GroupSummary, key: ColKey, editable: (f: EditField, c: ReactNode, title?: string) => ReactNode, plain: (c: ReactNode, title?: string, cls?: string) => ReactNode): ReactNode => {
    const n = g.members.length;
    const each = (f: (r: Rule) => string) => g.members.map((m) => `${m.node_name}: ${f(m)}`).join("\n");
    const mixed = <span className="text-warning">多值</span>;
    switch (key) {
      case "node": {
        const off = g.members.filter((m) => m.node_id !== 0 && !p.nodeMap.get(m.node_id)?.online).length;
        return plain(off ? <span className="text-destructive">{off}/{n} 离线</span> : `${n} 节点`, g.members.map((m) => m.node_name).join("\n"));
      }
      case "port": return g.mixed.has("listen") ? editable("listen", mixed, each(fmtListen)) : undefined;
      case "target": return g.mixed.has("target") ? editable("target", mixed, each(fmtTarget)) : undefined;
      case "proto": return g.mixed.has("proto") || (layout.merged.has("proxy") && g.mixed.has("proxy"))
        ? plain(mixed, each((r) => [r.enable_tcp && "TCP", r.enable_udp && "UDP", r.proxy_protocol && `PROXY v${r.proxy_protocol}`].filter(Boolean).join("+"))) : undefined;
      case "proxy": return g.mixed.has("proxy") ? editable("proxy", mixed, each((r) => (r.proxy_protocol ? `v${r.proxy_protocol}` : "off"))) : undefined;
      case "limit": return g.mixed.has("limit") ? editable("limit", mixed, each((r) => fmtLimit(r.rate_limit_kbps) || "不限")) : undefined;
      // 配额按节点各算各的，组行只显示合计流量，悬停看各节点
      case "traffic": return editable("quota", <span className="font-mono">↑{short(g.up)} ↓{short(g.down)}</span>, each(trafficText));
      case "conns": return plain(<span className="font-mono">{g.conns}<span className="text-muted-foreground">/{g.udp}</span></span>, each((r) => `TCP ${r.stats?.conns || 0}, UDP ${r.stats?.udp || 0}`));
      case "latency": {
        const rtts = each((r) => (r.probe?.ok ? `${r.probe.ms} ms` : issueReason(r)));
        if (g.label && (layout.merged.has("state") || g.issues.length)) return plain(<span className={toneText[g.tone]}>{g.label}</span>, g.detail || rtts);
        return plain(g.rtt ? <span className={cn("font-mono", g.rttTone !== "success" && toneText[g.rttTone])}>{g.rtt}</span> : <span className="text-muted-foreground/40">-</span>, rtts);
      }
      case "state": return plain(g.label && <span className={toneText[g.tone]}>{g.label}</span>, g.detail || undefined);
    }
    return undefined;
  };

  const tagCell = (row: RuleRow) => {
    const { id, rule: r, group: g, child } = row;
    const st = ruleState(r), n = g || child ? 0 : groupSize(r);
    if (g) return (
      <div data-edit="remark" className="group/cell relative flex h-[31px] min-w-0 items-center gap-1.5 px-1.5">
        <span title={g.label || "运行中"} className="flex"><StatusDot tone={g.tone} className="[&>span]:h-1.5 [&>span]:w-1.5 h-1.5 w-1.5" /></span>
        <span className="max-w-full shrink-0 truncate font-medium" title={g.name}>{g.name}</span>
        <span className="shrink-0 rounded border px-1 text-[10px] leading-4 text-muted-foreground" title={row.tags.length < g.members.length ? `${row.tags.length} 条符合筛选` : undefined}>{row.tags.length < g.members.length ? `${row.tags.length}/${g.members.length}` : `×${g.members.length}`}</span>
        <span className="min-w-0 truncate text-[11px] text-muted-foreground" title={r.remark}>{r.remark}</span>
        <button type="button" data-stop tabIndex={-1} aria-label={`编辑 ${nameOf(row)} remark`} title="备注" onClick={() => startEdit(id, "remark")}
          className="absolute right-0 top-1.5 hidden h-5 w-5 place-items-center rounded border bg-popover text-muted-foreground hover:text-foreground group-hover/cell:grid"><Pencil className="h-3 w-3" /></button>
        {editor(row, "remark")}
      </div>
    );
    return (
      <div data-edit="remark" className={cn("group/cell relative flex h-[31px] min-w-0 items-center gap-1.5 px-1.5", child && "pl-5")}>
        <span title={st.label} className="flex"><StatusDot tone={r.probe && !r.probe.ok && !r.probe.soft && st.group === "running" ? "warning" : st.tone} className="[&>span]:h-1.5 [&>span]:w-1.5 h-1.5 w-1.5" /></span>
        <span className="max-w-full shrink-0 truncate font-medium" title={r.tag}>{r.tag}</span>
        {n > 1 && <span className="shrink-0 rounded border px-1 text-[10px] leading-4 text-muted-foreground" title={`组 ${r.group}`}>组×{n}</span>}
        <span className="min-w-0 truncate text-[11px] text-muted-foreground" title={r.remark}>{!child && r.remark}</span>
        <button type="button" data-stop tabIndex={-1} aria-label={`编辑 ${r.tag} remark`} title="备注" onClick={() => startEdit(id, "remark")}
          className="absolute right-0 top-1.5 hidden h-5 w-5 place-items-center rounded border bg-popover text-muted-foreground hover:text-foreground group-hover/cell:grid"><Pencil className="h-3 w-3" /></button>
        {editor(row, "remark")}
      </div>
    );
  };

  const head = (key: RuleSortKey, label: string) => {
    const on = p.sort.key === key, Icon = p.sort.dir === "asc" ? ArrowUp : ArrowDown;
    return (
      <th key={key} aria-sort={on ? (p.sort.dir === "asc" ? "ascending" : "descending") : undefined} className="p-0 text-left font-medium">
        <button type="button" onClick={() => p.onSort(key)} className={cn("flex h-7 w-full items-center gap-0.5 whitespace-nowrap px-1.5 hover:text-foreground", on && "text-foreground")}>{label}{on && <Icon className="h-3 w-3" />}</button>
      </th>
    );
  };
  const label = (k: ColKey) => (k === "latency" && layout.merged.has("state") ? "RTT/状态" : COLUMNS.find((c) => c.key === k)!.label);
  const members = (r: Rule) => (r.group ? rules.filter((x) => x.group === r.group) : [r]);

  return (
    <div ref={ref} className="overflow-auto overscroll-contain" style={{ maxHeight: box.max }}>
      {rows.length === 0 ? p.empty : compact ? (
        <ul className="divide-y text-xs">
          {rows.map((row) => {
            const { id, rule: r, group: g } = row, st = ruleState(r), open = !!g && p.expanded.has(id);
            return (
              <li key={id} data-row={id} aria-expanded={g ? open : undefined} className={cn(picked(row) && "bg-primary/10", row.child && "bg-muted/30")} {...rowHandlers(row)}>
                <div className={cn("flex items-center gap-1 py-1 pl-2 pr-1", row.child && "pl-5")}>
                  <span data-stop className="-my-1 grid h-11 w-7 shrink-0 place-items-center">{check(row)}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {g && <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />}
                      <StatusDot tone={g ? g.tone : st.tone} />
                      <span className="truncate font-medium">{g ? g.name : r.tag}</span>
                      {g ? <span className="shrink-0 text-[10px] text-muted-foreground">{row.tags.length < g.members.length ? `${row.tags.length}/${g.members.length}` : `×${g.members.length}`}</span> : !row.child && groupSize(r) > 1 && <span className="shrink-0 text-[10px] text-muted-foreground">组×{groupSize(r)}</span>}
                      <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">{!row.child && r.remark}</span>
                      <span className={cn("max-w-[45%] shrink-0 truncate font-mono text-[11px]", toneText[g ? (g.label ? g.tone : g.rttTone) : st.group === "running" ? probeView(r)?.tone || "secondary" : st.tone])}>
                        {g ? g.label || g.rtt : st.group !== "running" ? st.label : r.probe ? (r.probe.ok ? `${r.probe.ms} ms` : probeReason(r.probe.err) || probeView(r)?.label) : ""}
                      </span>
                    </div>
                    <div className="mt-0.5 flex gap-1.5 font-mono text-[11px] text-muted-foreground">
                      <span className="shrink-0">{g ? `${g.members.length} 节点` : r.node_name}</span><span className="shrink-0 text-foreground">{g?.mixed.has("listen") ? "多值" : fmtListen(r)}</span><span>→</span>
                      <span className="min-w-0 truncate text-foreground">{g?.mixed.has("target") ? "多值" : fmtTarget(r)}</span>{!!r.proxy_protocol && <span className="shrink-0 text-info">v{r.proxy_protocol}</span>}
                    </div>
                  </div>
                  <span data-stop className="flex shrink-0 [&_button]:h-8 [&_button]:w-8">{actions(row)}</span>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <table className="table-fixed border-separate border-spacing-0 text-xs" style={{ width: layout.total || "100%" }}>
          <colgroup><col style={{ width: 46 }} /><col style={{ width: layout.width.tag }} />{layout.cols.map((k) => <col key={k} style={{ width: layout.width[k] }} />)}<col style={{ width: 78 }} /></colgroup>
          <thead className="sticky top-0 z-40 text-[11px] text-muted-foreground [&_th]:border-b [&_th]:bg-muted">
            <tr>
              <th className="p-0 pl-2 text-left"><Checkbox checked={p.allChecked} onCheckedChange={p.onSelectAll} aria-label="全选" className="h-3.5 w-3.5 rounded-[4px]" /></th>
              {head("tag", "标签")}
              {layout.cols.map((k) => head(k, label(k)))}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const { id, rule: r, group: g, child } = row, open = p.expanded.has(id), sel = picked(row);
              return (
                <Fragment key={id}>
                  <tr
                    data-row={id} aria-selected={sel === true} {...rowHandlers(row)}
                    className={cn("group/row h-[31px] cursor-default scroll-mt-7 hover:bg-muted/50 [&>td]:border-b [&>td]:p-0", child && "bg-muted/20", sel && "bg-primary/10 hover:bg-primary/15",
                      p.active === id && "[&>td:first-child]:shadow-[inset_2px_0_0_hsl(var(--primary))] bg-muted/40", (g ? g.stopped === g.members.length : r.desired_state === "stopped") && "text-muted-foreground")}
                  >
                    <td data-stop>
                      <div className="flex items-center gap-0.5 pl-2">
                        {check(row)}
                        <button type="button" aria-expanded={open} aria-label={g ? `展开 ${nameOf(row)}` : `详情 ${r.tag}`} onClick={() => p.onExpand(id)} className="grid h-6 w-5 place-items-center rounded text-muted-foreground hover:text-foreground"><ChevronRight className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")} /></button>
                      </div>
                    </td>
                    <td>{tagCell(row)}</td>
                    {layout.cols.map((k) => <td key={k} className={k === "traffic" ? "relative" : undefined}>{cell(row, k)}</td>)}
                    <td data-stop><div className="flex justify-end pr-1">{actions(row)}</div></td>
                  </tr>
                  {open && !g && <tr><td colSpan={layout.cols.length + 3} className="border-b bg-muted/30 p-0 pl-10"><RuleDetail rule={r} node={p.nodeMap.get(r.node_id)} members={members(r)} /></td></tr>}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
