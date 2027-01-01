import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import { Check, Loader2, X } from "lucide-react";
import { errMsg, type Rule } from "@/api";
import { cn } from "@/lib/utils";
import { isHalted } from "@/lib/ruleState";
import type { RulePatch } from "@/lib/rulePatch";
import { summarizeGroup } from "@/lib/ruleGroups";
import { editImpact, editText, groupMembers, listenConflict, parseEdit, type EditField } from "@/lib/ruleEdit";

const WIDTH: Record<EditField, string> = { listen: "w-52", target: "w-80", remark: "w-60", limit: "w-44", quota: "w-44", proxy: "w-44" };
const PLACEHOLDER: Partial<Record<EditField, string>> = { listen: "port 或 ip:port", target: "host:port", remark: "备注", limit: "不限，单位 Mbps", quota: "不限，单位 GB" };
export const FIELD_LABEL: Record<EditField, string> = { listen: "监听", target: "目标", remark: "备注", limit: "限速", quota: "配额", proxy: "PROXY" };

// 覆盖在单元格上的编辑框。输入存在本组件里，列表轮询刷新不会动它；
// 失焦时没改过就关闭，改过就留着，只有 Enter 才提交。
export function InlineEdit({ rule, rules, field, onSave, onClose, onTab, dirtyRef }: {
  rule: Rule; rules: Rule[]; field: EditField; onSave: (patch: RulePatch) => Promise<void>; onClose: () => void;
  onTab: (back: boolean) => void; dirtyRef: MutableRefObject<boolean>;
}) {
  const [initial] = useState(() => editText(rule, field));
  const [text, setText] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const busy = useRef(false);

  const dirty = text !== initial;
  const parsed = dirty ? parseEdit(rule, field, text) : { patch: {} as RulePatch };
  const members = groupMembers(rule, rules);
  const conflict = parsed.error ? undefined : listenConflict(members, rules, parsed.patch);
  const problem = parsed.error || (conflict && `监听与 ${conflict.tag} 冲突`);
  const { restarts, conns } = editImpact(members, parsed.patch);
  const quota = parsed.patch.traffic_quota_bytes;
  const lifts = quota !== undefined && (quota === 0 || quota > rule.traffic_quota_bytes) &&
    members.some((m) => isHalted(m) && (m.desired_state || "running") === "running");
  // 整组会统一成代表成员的配置，成员之间本来就不一致时要说明
  const drift = members.length > 1 && summarizeGroup(rule.group!, members).mixed.size > 0;
  const hints = [
    parsed.note,
    drift && `组内配置不一致，保存后统一为 ${rule.tag} 的配置`,
    members.length > 1 && `同步 ${members.length} 节点`,
    lifts && "解除超额并启动",
  ].filter(Boolean);

  useEffect(() => {
    alive.current = true;
    inputRef.current?.focus();
    inputRef.current?.select?.(); // PROXY 分段按钮没有 select
    return () => { alive.current = false; dirtyRef.current = false; };
  }, [dirtyRef]);
  useEffect(() => { dirtyRef.current = dirty; }, [dirty, dirtyRef]);
  useLayoutEffect(() => { boxRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [error]);

  const save = async () => {
    if (busy.current) return;
    if (problem) { setError(problem); return; }
    if (!Object.keys(parsed.patch).length) { onClose(); return; }
    busy.current = true;
    setSaving(true);
    setError(null);
    try { await onSave(parsed.patch); if (alive.current) onClose(); }
    catch (e) { if (alive.current) { setError(errMsg(e)); setSaving(false); inputRef.current?.focus(); } }
    finally { busy.current = false; }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return; // 中文输入法选字的 Enter 不算保存
    if (e.key === "Enter") { e.preventDefault(); void save(); }
    else if (e.key === "Escape") { e.preventDefault(); if (!busy.current) onClose(); }
    else if (e.key === "Tab" && !dirty) { e.preventDefault(); onTab(e.shiftKey); }
    else if (field === "proxy" && !saving) {
      const cur = Number(text);
      const next = /^[012]$/.test(e.key) ? Number(e.key) : e.key === "ArrowRight" ? Math.min(2, cur + 1) : e.key === "ArrowLeft" ? Math.max(0, cur - 1) : null;
      if (next !== null) { e.preventDefault(); setText(String(next)); setError(null); }
    }
  };

  const shown = error || (dirty ? problem : undefined);
  return (
    <div
      ref={boxRef} data-stop data-editor onKeyDown={onKeyDown}
      onBlur={(e) => { if (!dirty && !busy.current && !e.currentTarget.contains(e.relatedTarget)) onClose(); }}
      className={cn("absolute left-0 top-0 z-30 max-w-[calc(100vw-2rem)] cursor-default scroll-mt-9 rounded-md border bg-popover shadow-lg", WIDTH[field], shown ? "border-destructive" : "border-ring")}
    >
      <div className="flex h-[31px] items-center gap-0.5 pr-1">
        {field === "proxy" ? (
          // 复用 inputRef：方向键和 0/1/2 切换，Enter 保存
          <div ref={inputRef as unknown as React.RefObject<HTMLDivElement>} tabIndex={0} role="radiogroup" aria-label="PROXY" className="flex flex-1 gap-0.5 px-1 outline-none">
            {["off", "v1", "v2"].map((l, i) => (
              <button key={l} type="button" role="radio" aria-checked={text === String(i)} tabIndex={-1} disabled={saving} onMouseDown={(e) => e.preventDefault()} onClick={() => { setText(String(i)); setError(null); }}
                className={cn("h-6 flex-1 rounded px-2 font-mono text-xs", text === String(i) ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-accent")}>{l}</button>
            ))}
          </div>
        ) : (
          <input
            ref={inputRef} value={text} readOnly={saving} onChange={(e) => { setText(e.target.value); setError(null); }}
            placeholder={PLACEHOLDER[field]} aria-label={`${FIELD_LABEL[field]} ${rule.tag}`} aria-invalid={!!shown} spellCheck={false} autoComplete="off"
            className={cn("h-full min-w-0 flex-1 bg-transparent px-2 text-xs outline-none placeholder:text-muted-foreground/60", field !== "remark" && "font-mono")}
          />
        )}
        {saving ? <Loader2 className="mx-1 h-3.5 w-3.5 animate-spin text-muted-foreground" /> : <>
          <button type="button" title="保存 Enter" aria-label="保存" onClick={() => void save()} className="grid h-6 w-6 place-items-center rounded text-success hover:bg-accent"><Check className="h-3.5 w-3.5" /></button>
          <button type="button" title="取消 Esc" aria-label="取消" onClick={onClose} className="grid h-6 w-6 place-items-center rounded text-muted-foreground hover:bg-accent"><X className="h-3.5 w-3.5" /></button>
        </>}
      </div>
      {(shown || restarts > 0 || hints.length > 0) && (
        <div className="border-t px-2 py-1 text-[11px] leading-4">
          {shown && <div role="alert" className="select-text whitespace-normal break-words text-destructive">{shown}</div>}
          {!shown && restarts > 0 && <div className="whitespace-normal text-warning">保存将重启{restarts > 1 && ` ${restarts} 个`}实例，断开{conns > 0 ? ` ${conns} 个` : "现有"}连接</div>}
          {hints.length > 0 && <div className="whitespace-normal text-muted-foreground">{hints.join(" · ")}</div>}
        </div>
      )}
    </div>
  );
}
