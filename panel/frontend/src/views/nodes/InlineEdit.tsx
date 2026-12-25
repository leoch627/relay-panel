import { useState, type ReactNode } from "react";
import { Check, Loader2, X } from "lucide-react";
import { errMsg } from "@/api";
import { cn } from "@/lib/utils";
import { IconBtn } from "@/views/system/kit";

/** 点击变输入框；Enter 保存，Esc 取消，没改动时失焦自动收起。失败时错误原文留在输入框下面 */
export function InlineEdit({ value, label, placeholder, numeric, width, disabled, hint, onSave, children }: {
  value: string; label: string; placeholder?: string; numeric?: boolean; width: string; disabled?: boolean; hint?: string;
  onSave: (v: string) => Promise<void>; children: ReactNode;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const close = () => { setDraft(null); setError(""); };

  if (draft === null) {
    return (
      <button type="button" disabled={disabled} title={`编辑${label}`} aria-label={`编辑${label}`} onClick={() => setDraft(value)}
        className="min-w-0 rounded px-1 py-0.5 text-left font-mono underline decoration-muted-foreground/40 decoration-dotted underline-offset-4 hover:bg-accent hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:no-underline">
        {children}
      </button>
    );
  }
  const save = async () => {
    if (saving) return;
    if (draft.trim() === value) { close(); return; }
    setSaving(true); setError("");
    try { await onSave(draft); close(); } catch (e) { setError(errMsg(e)); } finally { setSaving(false); }
  };
  const note = error || hint;
  return (
    <form className="py-1" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div className="flex items-center">
        <input
          autoFocus aria-label={label} aria-invalid={!!error} value={draft} placeholder={placeholder} inputMode={numeric ? "numeric" : undefined} autoComplete="off" spellCheck={false} readOnly={saving}
          onFocus={(e) => e.target.select()}
          onChange={(e) => { setDraft(e.target.value); setError(""); }}
          onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } }}
          onBlur={(e) => { if (!saving && draft.trim() === value && !e.currentTarget.form?.contains(e.relatedTarget)) close(); }}
          className={cn("h-6 rounded border border-ring bg-background px-1.5 font-mono text-xs outline-none ring-2 ring-ring/20 aria-[invalid=true]:border-destructive aria-[invalid=true]:ring-destructive/20 max-sm:h-8 max-sm:text-base", width)}
        />
        <IconBtn type="submit" icon={saving ? Loader2 : Check} label="保存" className={cn("ml-0.5", saving && "animate-spin")} />
        <IconBtn icon={X} label="取消" onClick={close} />
      </div>
      {note && <p role={error ? "alert" : undefined} className={cn("mt-0.5 max-w-32 whitespace-normal text-[11px] leading-4", error ? "text-destructive" : "text-muted-foreground")}>{note}</p>}
    </form>
  );
}
