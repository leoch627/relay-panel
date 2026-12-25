import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeftRight, Search, type LucideIcon } from "lucide-react";
import { api, errMsg, type Rule } from "@/api";
import { cn } from "@/lib/utils";
import { ruleState } from "@/lib/ruleState";
import { ruleDestinations } from "@/lib/ruleDestinations";
import { StatusDot } from "@/components/common";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

export interface PaletteCommand { key: string; label: string; icon: LucideIcon; run: () => void }
interface Item { key: string; run: () => void; node: ReactNode }

const RULE_LIMIT = 30;
const listen = (r: Rule) => `${r.listen_ip && r.listen_ip !== "0.0.0.0" && r.listen_ip !== "::" ? r.listen_ip : ""}:${r.listen_port}`;
const target = (r: Rule) => ruleDestinations(r).map((d) => `${d.host}:${d.port}`).join(" ");

// Cmd/Ctrl+K：跳页面，或按标签/端口/目标/节点搜规则
export function CommandPalette({ open, onOpenChange, commands, onNavigate }: {
  open: boolean; onOpenChange: (v: boolean) => void; commands: PaletteCommand[]; onNavigate: (to: string) => void;
}) {
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [error, setError] = useState("");
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQ(""); setIndex(0); setError("");
    const c = new AbortController();
    api<{ rules: Rule[] }>("/api/rules", { signal: c.signal })
      .then((d) => setRules(d.rules || []))
      .catch((e) => { if (!c.signal.aborted) setError(errMsg(e)); });
    return () => c.abort();
  }, [open]);

  const { items, total } = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hit = (s: string) => words.every((w) => s.toLowerCase().includes(w));
    const items: Item[] = commands.filter((c) => hit(`${c.label} ${c.key}`)).map((c) => ({
      key: `c-${c.key}`, run: c.run,
      node: <><c.icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /><span>{c.label}</span></>,
    }));
    const found = words.length
      ? (rules || []).filter((r) => hit([r.tag, r.remark, listen(r), target(r), r.node_name, r.owner].join(" ")))
      : [];
    for (const r of found.slice(0, RULE_LIMIT)) {
      items.push({
        key: `r-${r.node_id}-${r.tag}`, run: () => onNavigate(`rules?q=${encodeURIComponent(r.tag)}`),
        node: <>
          <span className="grid w-3.5 shrink-0 place-items-center"><StatusDot tone={ruleState(r).tone} /></span>
          <span className="min-w-0 max-w-[40%] shrink-0 truncate font-medium">{r.tag}</span>
          <span className="tabular min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{listen(r)} → {target(r)}</span>
          <span className="max-w-24 shrink-0 truncate text-xs text-muted-foreground">{r.node_name}</span>
        </>,
      });
    }
    return { items, total: found.length };
  }, [q, rules, commands, onNavigate]);

  const cur = Math.min(index, Math.max(0, items.length - 1));
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [cur, items]);
  const pick = (it?: Item) => { if (!it) return; onOpenChange(false); it.run(); };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent hideClose className="top-[12vh] max-w-xl translate-y-0 gap-0 overflow-hidden p-0">
        <DialogTitle className="sr-only">命令面板</DialogTitle>
        <DialogDescription className="sr-only">跳转页面或搜索规则</DialogDescription>
        <div className="flex h-10 items-center gap-2 border-b px-3">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            autoFocus role="combobox" aria-expanded aria-controls="palette-list" aria-activedescendant={items[cur] ? `palette-${cur}` : undefined}
            aria-label="搜索页面或规则" placeholder="页面 / 标签 / 端口 / 目标 / 节点" value={q}
            onChange={(e) => { setQ(e.target.value); setIndex(0); }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
              if (step && items.length) { e.preventDefault(); setIndex((cur + step + items.length) % items.length); }
              if (e.key === "Enter") { e.preventDefault(); pick(items[cur]); }
            }}
            className="h-full min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground/70 max-sm:text-base"
          />
          <kbd className="rounded border px-1 font-mono text-[10px] text-muted-foreground">Esc</kbd>
        </div>
        <div ref={list} id="palette-list" role="listbox" className="max-h-[min(420px,60vh)] overflow-y-auto p-1">
          {items.map((it, i) => (
            <div key={it.key} id={`palette-${i}`} role="option" aria-selected={i === cur} onMouseMove={() => { if (i !== cur) setIndex(i); }} onClick={() => pick(it)}
              className={cn("flex h-8 cursor-pointer items-center gap-2 rounded px-2 text-[13px]", i === cur && "bg-accent text-accent-foreground")}>
              {it.node}
            </div>
          ))}
          {!items.length && !error && <div className="px-2 py-3 text-xs text-muted-foreground">{q && !rules ? "加载规则…" : "无匹配"}</div>}
          {error && <div className="px-2 py-2 font-mono text-xs text-destructive">/api/rules: {error}</div>}
        </div>
        {total > 0 && (
          <div className="flex items-center gap-1.5 border-t px-3 py-1.5 text-[11.5px] text-muted-foreground">
            <ArrowLeftRight className="h-3 w-3" />{total} 条规则匹配{total > RULE_LIMIT && `，显示前 ${RULE_LIMIT} 条`}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
