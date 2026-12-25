import type { NodeInfo } from "@/api";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StatusDot, nodeOptionLabel, nodeTone } from "@/components/common";
import { Server } from "lucide-react";

export function NodeSelect({ value, onChange, nodes, id }: { value: string; onChange: (v: string) => void; nodes: NodeInfo[]; id?: string }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id}><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="0">
          <span className="flex items-center gap-2"><Server className="h-3.5 w-3.5 text-primary" />面板本机</span>
        </SelectItem>
        {nodes.map((n) => (
          <SelectItem key={n.id} value={String(n.id)} disabled={n.deleting}>
            <span className="flex items-center gap-2">
              <StatusDot tone={nodeTone(n)} />
              {n.name}
              <span className="text-xs text-muted-foreground">{nodeOptionLabel(n)}</span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

// 多选中转机，面板本机放最后：选多台时每台各开一份同样的转发
export function NodeMultiSelect({ value, onChange, nodes, id, disableLocal }: { value: string[]; onChange: (v: string[]) => void; nodes: NodeInfo[]; id?: string; disableLocal?: boolean }) {
  const toggle = (k: string, on: boolean) => onChange(on ? [...value.filter((x) => x !== k), k] : value.filter((x) => x !== k));
  const opts = [
    ...nodes.map((n) => ({ key: String(n.id), label: n.name, node: n as NodeInfo | undefined, blocked: !!n.deleting })),
    { key: "0", label: "面板本机", node: undefined, blocked: !!disableLocal },
  ];
  return (
    <div id={id} role="group" aria-label="中转机" className="-m-0.5 grid max-h-52 grid-cols-2 gap-2 overflow-y-auto p-0.5">
      {opts.map((o) => {
        const checked = value.includes(o.key);
        const disabled = o.blocked && !checked;
        return (
          <label key={o.key} className={cn(
            "flex min-w-0 cursor-pointer items-center gap-2 rounded-lg border px-3 py-2.5 text-sm transition-colors",
            checked ? "border-primary/50 bg-primary/[0.06] ring-1 ring-primary/20" : "hover:bg-muted/50",
            disabled && "cursor-not-allowed opacity-50",
          )}>
            <Checkbox checked={checked} disabled={disabled} onCheckedChange={(v) => toggle(o.key, v === true)} />
            <span className="min-w-0 flex-1 truncate" title={o.label}>{o.label}</span>
            {!o.node ? <Server className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              : o.node.online && !o.node.deleting ? <><StatusDot tone="success" /><span className="sr-only">在线</span></>
              : <span className={cn("shrink-0 text-xs", o.node.deleting ? "text-warning" : "text-destructive")}>{nodeOptionLabel(o.node)}</span>}
          </label>
        );
      })}
    </div>
  );
}
