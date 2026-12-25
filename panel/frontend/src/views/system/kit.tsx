import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Copy, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { copyText } from "@/components/common";

// 节点、系统、用户三页共用的高密度小件

export function Toolbar({ title, meta, children }: { title: string; meta?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-3 flex min-h-8 flex-wrap items-center gap-x-3 gap-y-2">
      <h1 className="text-sm font-semibold">{title}</h1>
      {meta && <div className="tabular flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">{meta}</div>}
      {children && <div className="ml-auto flex items-center gap-2">{children}</div>}
    </div>
  );
}

export function Panel({ title, meta, actions, children, className }: { title: string; meta?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("min-w-0 overflow-hidden rounded-md border bg-card", className)}>
      <div className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1 border-b bg-muted/40 px-3 py-1">
        <h2 className="text-xs font-semibold">{title}</h2>
        {meta}
        {actions && <div className="ml-auto flex items-center gap-1.5">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/** 键值行：放在 <dl> 里 */
export function KV({ k, children, className }: { k: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-h-7 min-w-0 items-center gap-3 px-3 py-0.5 text-xs", className)}>
      <dt className="w-[72px] shrink-0 text-muted-foreground">{k}</dt>
      <dd className="tabular min-w-0 flex-1 break-words">{children}</dd>
    </div>
  );
}

export function IconBtn({ icon: Icon, label, danger, className, ...props }: { icon: LucideIcon; label: string; danger?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button" title={label} aria-label={label}
      className={cn("inline-grid h-6 w-6 shrink-0 place-items-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-35 max-sm:h-8 max-sm:w-8", danger && "hover:bg-destructive/10 hover:text-destructive", className)}
      {...props}
    >
      <Icon className="h-3.5 w-3.5" />
    </button>
  );
}

/** 错误原文，点一下复制 */
export function RawError({ text, className }: { text: string; className?: string }) {
  return (
    <button type="button" title="点击复制" onClick={() => void copyText(text)} className={cn("inline-flex max-w-full items-start gap-1.5 text-left font-mono text-[11.5px] text-destructive hover:underline", className)}>
      <span className="min-w-0 break-all">{text}</span><Copy className="mt-0.5 h-3 w-3 shrink-0 opacity-60" />
    </button>
  );
}

export function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string; disabled?: boolean; title?: string }[]; onChange: (v: T) => void }) {
  return (
    <div role="group" aria-label={label} className="inline-flex max-w-full flex-wrap rounded-md border bg-muted/40 p-0.5">
      {options.map((o) => (
        <button
          key={o.value} type="button" aria-pressed={value === o.value} disabled={o.disabled} title={o.title} onClick={() => onChange(o.value)}
          className={cn("h-6 rounded px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-40 max-sm:h-8", value === o.value ? "bg-primary font-medium text-primary-foreground" : "text-muted-foreground hover:text-foreground")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export const th = "h-8 px-1.5 text-[11.5px] 2xl:px-2";
export const td = "h-[34px] px-1.5 py-0 text-xs 2xl:px-2";
