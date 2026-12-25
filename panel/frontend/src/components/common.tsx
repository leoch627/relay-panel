import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { AlertCircle, Check, ChevronRight, Copy, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { toneBg, type Tone } from "@/lib/ruleState";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { NodeInfo } from "@/api";

export function PageHeader({ title, description, actions, children }: { title: string; description?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-2 flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1.5">
      <h1 className="shrink-0 text-[13px] font-semibold" title={typeof description === "string" ? description : undefined}>{title}</h1>
      {description && typeof description !== "string" && <div className="tabular min-w-0 truncate text-xs text-muted-foreground">{description}</div>}
      {children}
      {actions && <div className="ml-auto flex flex-wrap items-center gap-1.5">{actions}</div>}
    </div>
  );
}

export function StatusDot({ tone, live, className }: { tone: Tone; live?: boolean; className?: string }) {
  return (
    <span className={cn("relative inline-flex h-1.5 w-1.5 shrink-0", className)}>
      {live && <span className={cn("absolute inline-flex h-full w-full animate-ping rounded-full opacity-60", toneBg[tone])} />}
      <span className={cn("relative inline-flex h-1.5 w-1.5 rounded-full", toneBg[tone])} />
    </span>
  );
}

export function StatusLabel({ tone, live, children, className }: { tone: Tone; live?: boolean; children: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap text-[12.5px]", className)}>
      <StatusDot tone={tone} live={live} />
      {children}
    </span>
  );
}

export function ErrorBanner({ message, className }: { message?: string | null; className?: string }) {
  if (!message) return null;
  return (
    <div role="status" className={cn("mb-2 flex items-center gap-2 rounded-md border border-destructive/25 bg-destructive/5 px-2.5 py-1 text-xs text-destructive", className)}>
      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 break-words">刷新失败：<span className="font-mono">{message}</span></span>
    </div>
  );
}

export function EmptyState({ icon: Icon, title, description, action, className }: { icon: LucideIcon; title: string; description?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col items-center justify-center px-4 py-8 text-center", className)}>
      <div className="mb-2 text-muted-foreground/60">
        <Icon className="h-5 w-5" />
      </div>
      <div className="text-[13px] font-medium">{title}</div>
      {description && <p className="mt-1 max-w-md text-xs leading-5 text-muted-foreground">{description}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

export function LoadingState({ label = "加载中…", error }: { label?: string; error?: string | null }) {
  return (
    <div role="status" className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
      {!error && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-primary" />}
      {error ? <span className="text-destructive">{error}</span> : label}
    </div>
  );
}

// 用 http://IP 打开面板时浏览器不给 clipboard 接口，退回老办法；弹窗会抢焦点，临时输入框要放在弹窗里面
function legacyCopy(text: string) {
  const prev = document.activeElement as HTMLElement | null;
  const el = document.createElement("textarea");
  el.value = text;
  el.readOnly = true;
  el.style.cssText = "position:fixed;top:0;left:0;opacity:0;font-size:16px";
  (prev?.closest('[role="dialog"]') || document.body).appendChild(el);
  el.select();
  const ok = document.execCommand("copy");
  el.remove();
  prev?.focus({ preventScroll: true });
  return ok;
}

export async function copyText(text: string) {
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; }
  catch { try { ok = legacyCopy(text); } catch { /* 下面统一提示 */ } }
  if (ok) toast.success("已复制到剪贴板"); else toast.error("复制失败，请手动选择文本");
  return ok;
}

export function CopyButton({ text, className, label }: { text: string; className?: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      type="button"
      size={label ? "xs" : "icon-sm"}
      variant="ghost"
      className={cn(label ? "" : "h-6 w-6", className)}
      onClick={async () => { if (await copyText(text)) { setDone(true); setTimeout(() => setDone(false), 1500); } }}
    >
      {done ? <Check className="text-success" /> : <Copy />}
      {label}
      <span className="sr-only">复制</span>
    </Button>
  );
}

export function CodeBlock({ code, className }: { code: string; className?: string }) {
  return (
    <div className={cn("group relative rounded-md border bg-zinc-950 text-zinc-200 dark:bg-black/40", className)}>
      <div className="absolute right-1.5 top-1.5">
        <CopyButton text={code} className="text-zinc-400 hover:bg-white/10 hover:text-white" />
      </div>
      <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-all p-2.5 pr-10 font-mono text-xs leading-5">{code}</pre>
    </div>
  );
}

export function StatCard({ icon: Icon, label, value, hint, accent = "primary", children, className }: {
  icon: LucideIcon; label: string; value: ReactNode; hint?: ReactNode; accent?: "primary" | "success" | "warning" | "info" | "chart-2" | "destructive";
  children?: ReactNode; className?: string;
}) {
  const accents = {
    primary: "bg-primary/10 text-primary", success: "bg-success/10 text-success", warning: "bg-warning/10 text-warning",
    info: "bg-info/10 text-info", "chart-2": "bg-chart-2/10 text-chart-2", destructive: "bg-destructive/10 text-destructive",
  };
  return (
    <Card className={cn("px-3 py-2", className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs text-muted-foreground">{label}</div>
          <div className="tabular mt-0.5 truncate text-base font-semibold tracking-tight">{value}</div>
        </div>
        <div className={cn("grid h-5 w-5 shrink-0 place-items-center rounded", accents[accent])}><Icon className="h-3 w-3" /></div>
      </div>
      {hint && <div className="mt-0.5 text-[11.5px] text-muted-foreground">{hint}</div>}
      {children}
    </Card>
  );
}

export function nodeOptionLabel(n: NodeInfo) {
  return n.deleting ? "清理中" : n.online ? "在线" : "离线";
}

export function nodeTone(n: Pick<NodeInfo, "online" | "deleting">): Tone {
  return n.deleting ? "warning" : n.online ? "success" : "destructive";
}

/** 默认收起的「高级配置」。note 在收起时也显示，用来标出非默认值 */
export function Fold({ open, onOpenChange, note, title = "高级配置", actions, children, className }: {
  open: boolean; onOpenChange: (v: boolean) => void; note?: ReactNode; title?: string; actions?: ReactNode; children: ReactNode; className?: string;
}) {
  return (
    <div className={className}>
      <div className="flex min-h-8 items-center gap-2">
        <button type="button" aria-expanded={open} onClick={() => onOpenChange(!open)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded py-1 text-left text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 transition-transform", open && "rotate-90")} />
          <span className="shrink-0">{title}</span>
          {note && <span className="min-w-0 truncate font-mono text-[11px] text-primary">{note}</span>}
        </button>
        {actions}
      </div>
      {open && children}
    </div>
  );
}
