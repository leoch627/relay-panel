import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronRight, MoreHorizontal, Pause, Pencil, Play } from "lucide-react";
import type { NodeInfo, Rule } from "@/api";
import { cn, escTime, fmtBytes } from "@/lib/utils";
import type { SortDir } from "@/lib/ruleForm";
import { isHalted, probeReason, probeView, ruleState, toneText } from "@/lib/ruleState";
import { fmtLimit, fmtListen, fmtTarget, type EditField } from "@/lib/ruleEdit";
import { COLUMNS, layoutColumns, ruleUsed, type ColKey, type ColPrefs, type ColWidths, type RuleSortKey } from "@/lib/ruleTable";
import type { RulePatch } from "@/lib/rulePatch";
import { Checkbox } from "@/components/ui/checkbox";
import { StatusDot } from "@/components/common";
import { copyEntry, ruleEntry } from "@/views/rules/entry";
import { InlineEdit } from "@/views/rules/InlineEdit";
import { RuleDetail } from "@/views/rules/RuleDetail";

export interface Editing { tag: string; field: EditField }
export interface TableProps {
  rows: Rule[]; rules: Rule[]; nodeMap: Map<number, NodeInfo>; showOwner: boolean; prefs: ColPrefs;
  sort: { key: RuleSortKey | null; dir: SortDir }; onSort: (k: RuleSortKey) => void;
  selected: Set<string>; onSelect: (tag: string, range: boolean) => void; onSelectAll: () => void; allChecked: boolean | "indeterminate";
  active: string | null; onActive: (tag: string) => void; expanded: Set<string>; onExpand: (tag: string) => void;
  editing: Editing | null; onEdit: (e: Editing | null) => void; onSave: (tag: string, patch: RulePatch) => Promise<void>; dirtyRef: MutableRefObject<boolean>;
  onOpen: (r: Rule) => void; onToggle: (r: Rule) => void; onMenu: (r: Rule, x: number, y: number) => void; busyTags: Set<string>;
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
    const fixed = 46 + tag + 54;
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

  const startEdit = (tag: string, field: EditField) => {
    if (p.dirtyRef.current) { ref.current?.querySelector<HTMLElement>("[data-editor] input, [data-editor] [tabindex='0']")?.focus(); return; }
    p.onEdit({ tag, field });
  };
  const rowHandlers = (r: Rule) => ({
    onClick: (e: React.MouseEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("[data-stop]") || e.detail > 1) return;
      if (window.getSelection()?.toString()) return; // 正在选文字
      p.onActive(r.tag);
      const field = t.closest<HTMLElement>("[data-edit]")?.dataset.edit;
      const act = () => (field === "listen" && t.closest("[data-copy]") ? void copyEntry(r, p.nodeMap.get(r.node_id)) : p.onOpen(r));
      clearTimeout(timer.current);
      if (p.dirtyRef.current) return;
      if (field && !compact) timer.current = setTimeout(act, 230); else act();
    },
    onDoubleClick: (e: React.MouseEvent) => {
      const t = e.target as HTMLElement;
      const field = t.closest<HTMLElement>("[data-edit]")?.dataset.edit as EditField | undefined;
      if (t.closest("[data-stop]") || !field) return;
      clearTimeout(timer.current);
      window.getSelection()?.removeAllRanges();
      startEdit(r.tag, field);
    },
    onContextMenu: (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).closest("[data-editor]") || window.getSelection()?.toString()) return;
      e.preventDefault();
      clearTimeout(timer.current);
      p.onActive(r.tag);
      p.onMenu(r, e.clientX, e.clientY);
    },
  });

  const check = (r: Rule) => (
    <Checkbox
      checked={p.selected.has(r.tag)} aria-label={`选择 ${r.tag}`} className="h-3.5 w-3.5 rounded-[4px]"
      onClick={(e) => { lastShift.current = e.shiftKey; }} onCheckedChange={() => p.onSelect(r.tag, lastShift.current)}
    />
  );
  const actions = (r: Rule) => {
    const halted = isHalted(r);
    return <>
      <button type="button" disabled={p.busyTags.has(r.tag)} onClick={() => p.onToggle(r)} title={halted ? "启动" : "停止"} aria-label={`${halted ? "启动" : "停止"} ${r.tag}`}
        className={cn("grid h-6 w-6 place-items-center rounded hover:bg-accent disabled:opacity-40", halted ? "text-success" : "text-muted-foreground hover:text-warning")}>
        {halted ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
      </button>
      <button type="button" title="更多" aria-label={`更多 ${r.tag}`} aria-haspopup="menu" onClick={(e) => { const b = e.currentTarget.getBoundingClientRect(); p.onMenu(r, b.right, b.bottom); }}
        className="grid h-6 w-6 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"><MoreHorizontal className="h-3.5 w-3.5" /></button>
    </>;
  };
  const groupSize = (r: Rule) => (r.group ? rules.filter((x) => x.group === r.group).length : 1);

  const editor = (r: Rule, field: EditField) => p.editing?.tag === r.tag && p.editing.field === field && (
    <InlineEdit
      key={`${r.tag}.${field}`} rule={r} rules={rules} field={field} dirtyRef={p.dirtyRef} onSave={(patch) => p.onSave(r.tag, patch)} onClose={() => p.onEdit(null)}
      onTab={(back) => {
        const order = EDIT_ORDER.filter((f) => f === "remark" || layout.cols.includes(({ listen: "port", target: "target", proxy: "proxy", limit: "limit", quota: "traffic" } as const)[f]) || (f === "proxy" && layout.cols.includes("proto")));
        p.onEdit({ tag: r.tag, field: order[(order.indexOf(field) + (back ? -1 : 1) + order.length) % order.length] });
      }}
    />
  );

  const cell = (r: Rule, key: ColKey): ReactNode => {
    const node = p.nodeMap.get(r.node_id), st = ruleState(r), pv = probeView(r), merged = layout.merged;
    const dash = <span className="text-muted-foreground/40">-</span>;
    // 悬停出现铅笔；内容裁剪放在内层，编辑框才能溢出单元格
    const editable = (field: EditField, content: ReactNode, title?: string) => (
      <div data-edit={field} className="group/cell relative flex h-[31px] items-center">
        <div className="min-w-0 flex-1 truncate px-1.5" title={title}>{content}</div>
        <button type="button" data-stop tabIndex={-1} aria-label={`编辑 ${r.tag} ${field}`} onClick={() => startEdit(r.tag, field)}
          className="absolute right-0 top-1.5 hidden h-5 w-5 place-items-center rounded border bg-popover text-muted-foreground hover:text-foreground group-hover/cell:grid"><Pencil className="h-3 w-3" /></button>
        {editor(r, field)}
      </div>
    );
    const plain = (content: ReactNode, title?: string, className?: string) => <div className={cn("truncate px-1.5", className)} title={title}>{content}</div>;
    const proxy = r.proxy_protocol ? `v${r.proxy_protocol}` : "";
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

  const tagCell = (r: Rule) => {
    const st = ruleState(r), n = groupSize(r);
    return (
      <div data-edit="remark" className="group/cell relative flex h-[31px] min-w-0 items-center gap-1.5 px-1.5">
        <span title={st.label} className="flex"><StatusDot tone={r.probe && !r.probe.ok && !r.probe.soft && st.group === "running" ? "warning" : st.tone} className="[&>span]:h-1.5 [&>span]:w-1.5 h-1.5 w-1.5" /></span>
        <span className="max-w-full shrink-0 truncate font-medium" title={r.tag}>{r.tag}</span>
        {n > 1 && <span className="shrink-0 rounded border px-1 text-[10px] leading-4 text-muted-foreground" title={`组 ${r.group}`}>组×{n}</span>}
        <span className="min-w-0 truncate text-[11px] text-muted-foreground" title={r.remark}>{r.remark}</span>
        <button type="button" data-stop tabIndex={-1} aria-label={`编辑 ${r.tag} remark`} title="备注" onClick={() => startEdit(r.tag, "remark")}
          className="absolute right-0 top-1.5 hidden h-5 w-5 place-items-center rounded border bg-popover text-muted-foreground hover:text-foreground group-hover/cell:grid"><Pencil className="h-3 w-3" /></button>
        {editor(r, "remark")}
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
          {rows.map((r) => {
            const st = ruleState(r);
            return (
              <li key={r.tag} data-row={r.tag} className={cn(p.selected.has(r.tag) && "bg-primary/10")} {...rowHandlers(r)}>
                <div className="flex items-center gap-1 py-1 pl-2 pr-1">
                  <span data-stop className="-my-1 grid h-11 w-7 shrink-0 place-items-center">{check(r)}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <StatusDot tone={st.tone} />
                      <span className="truncate font-medium">{r.tag}</span>
                      {groupSize(r) > 1 && <span className="shrink-0 text-[10px] text-muted-foreground">组×{groupSize(r)}</span>}
                      <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">{r.remark}</span>
                      <span className={cn("max-w-[45%] shrink-0 truncate font-mono text-[11px]", toneText[st.group === "running" ? probeView(r)?.tone || "secondary" : st.tone])}>
                        {st.group !== "running" ? st.label : r.probe ? (r.probe.ok ? `${r.probe.ms} ms` : probeReason(r.probe.err) || probeView(r)?.label) : ""}
                      </span>
                    </div>
                    <div className="mt-0.5 flex gap-1.5 font-mono text-[11px] text-muted-foreground">
                      <span className="shrink-0">{r.node_name}</span><span className="shrink-0 text-foreground">{fmtListen(r)}</span><span>→</span>
                      <span className="min-w-0 truncate text-foreground">{fmtTarget(r)}</span>{!!r.proxy_protocol && <span className="shrink-0 text-info">v{r.proxy_protocol}</span>}
                    </div>
                  </div>
                  <span data-stop className="flex shrink-0 [&_button]:h-8 [&_button]:w-8">{actions(r)}</span>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <table className="table-fixed border-separate border-spacing-0 text-xs" style={{ width: layout.total || "100%" }}>
          <colgroup><col style={{ width: 46 }} /><col style={{ width: layout.width.tag }} />{layout.cols.map((k) => <col key={k} style={{ width: layout.width[k] }} />)}<col style={{ width: 54 }} /></colgroup>
          <thead className="sticky top-0 z-40 text-[11px] text-muted-foreground [&_th]:border-b [&_th]:bg-muted">
            <tr>
              <th className="p-0 pl-2 text-left"><Checkbox checked={p.allChecked} onCheckedChange={p.onSelectAll} aria-label="全选" className="h-3.5 w-3.5 rounded-[4px]" /></th>
              {head("tag", "标签")}
              {layout.cols.map((k) => head(k, label(k)))}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const open = p.expanded.has(r.tag);
              return (
                <Fragment key={r.tag}>
                  <tr
                    data-row={r.tag} aria-selected={p.selected.has(r.tag)} {...rowHandlers(r)}
                    className={cn("group/row h-[31px] cursor-default scroll-mt-7 hover:bg-muted/50 [&>td]:border-b [&>td]:p-0", p.selected.has(r.tag) && "bg-primary/10 hover:bg-primary/15",
                      p.active === r.tag && "[&>td:first-child]:shadow-[inset_2px_0_0_hsl(var(--primary))] bg-muted/40", r.desired_state === "stopped" && "text-muted-foreground")}
                  >
                    <td data-stop>
                      <div className="flex items-center gap-0.5 pl-2">
                        {check(r)}
                        <button type="button" aria-expanded={open} aria-label={`详情 ${r.tag}`} onClick={() => p.onExpand(r.tag)} className="grid h-6 w-5 place-items-center rounded text-muted-foreground hover:text-foreground"><ChevronRight className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")} /></button>
                      </div>
                    </td>
                    <td>{tagCell(r)}</td>
                    {layout.cols.map((k) => <td key={k} className={k === "traffic" ? "relative" : undefined}>{cell(r, k)}</td>)}
                    <td data-stop><div className="flex justify-end pr-1">{actions(r)}</div></td>
                  </tr>
                  {open && <tr><td colSpan={layout.cols.length + 3} className="border-b bg-muted/30 p-0 pl-10"><RuleDetail rule={r} node={p.nodeMap.get(r.node_id)} members={members(r)} /></td></tr>}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
