import { useEffect, useId, useState, type ReactNode } from "react";
import { ChevronDown, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

// 表单统一写法：标签说人话，提示最多一句；技术参数一律放进 <Advanced>

export function Field({ label, htmlFor, hint, error, optional, children, className }: {
  label: ReactNode; htmlFor?: string; hint?: ReactNode; error?: string; optional?: boolean; children: ReactNode; className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <Label htmlFor={htmlFor}>{label}{optional && <span className="ml-1.5 font-normal text-muted-foreground">可不填</span>}</Label>
      {children}
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : hint ? <p className="text-xs leading-relaxed text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

/** 一行一个开关：左边一句话说明作用，右边开关；打开后的附加设置放 children */
export function SwitchRow({ label, hint, checked, onChange, disabled, error, children }: {
  label: ReactNode; hint?: ReactNode; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; error?: string; children?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="py-3.5">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <Label htmlFor={id} className={cn("leading-5", !disabled && "cursor-pointer")}>{label}</Label>
          {hint && <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{hint}</p>}
          {error && <p role="alert" className="mt-1 text-xs text-destructive">{error}</p>}
        </div>
        <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} />
      </div>
      {children && <div className="mt-3">{children}</div>}
    </div>
  );
}

/**
 * 「高级」折叠区。summary 用一句话说清里面当前是什么（如"全部默认"或"改过 2 项"），
 * 不展开也知道有没有特殊设置。forceOpen 变为 true 时自动展开（例如里面有报错）。
 */
export function Advanced({ title = "高级", summary = "一般不用改", icon: Icon, defaultOpen = false, forceOpen, children, className }: {
  title?: string; summary?: ReactNode; icon?: LucideIcon; defaultOpen?: boolean; forceOpen?: boolean; children: ReactNode; className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  useEffect(() => { if (forceOpen) setOpen(true); }, [forceOpen]);
  return (
    <section className={cn("rounded-lg border", className)}>
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-3 rounded-lg px-4 py-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
        {Icon && <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />}
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-medium">{title}</span>
          {summary && <span className="block text-xs text-muted-foreground">{summary}</span>}
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} />
      </button>
      {/* 收起时保留内容在页面里，避免丢掉没保存的输入 */}
      <div id={id} hidden={!open} className="border-t p-4">{children}</div>
    </section>
  );
}
