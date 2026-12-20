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
          <span className="flex items-center gap-2"><Server className="h-3.5 w-3.5 text-primary" />本机（主控服务器）</span>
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

// 多选运行节点：选多台时同一份转发配置在每台上各跑一个实例（规则组）
export function NodeMultiSelect({ value, onChange, nodes, id, disableLocal }: { value: string[]; onChange: (v: string[]) => void; nodes: NodeInfo[]; id?: string; disableLocal?: boolean }) {
  const toggle = (k: string, on: boolean) => onChange(on ? [...value.filter((x) => x !== k), k] : value.filter((x) => x !== k));
  const opts = [{ key: "0", label: "本机（主控服务器）", node: undefined as NodeInfo | undefined, disabled: !!disableLocal && !value.includes("0") }, ...nodes.map((n) => ({ key: String(n.id), label: n.name, node: n, disabled: !!n.deleting && !value.includes(String(n.id)) }))];
  return (
    <div id={id} role="group" className="grid max-h-56 gap-1.5 overflow-y-auto rounded-lg border p-2 sm:grid-cols-2">
      {opts.map((o) => {
        const checked = value.includes(o.key);
        return (
          <label key={o.key} className={cn("flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors", checked ? "bg-primary/[0.06]" : "hover:bg-muted/50", o.disabled && "cursor-not-allowed opacity-50")}>
            <Checkbox checked={checked} disabled={o.disabled} onCheckedChange={(v) => toggle(o.key, v === true)} />
            {o.node ? <StatusDot tone={nodeTone(o.node)} /> : <Server className="h-3.5 w-3.5 text-primary" />}
            <span className="truncate">{o.label}</span>
            {o.node && <span className="truncate text-xs text-muted-foreground">{nodeOptionLabel(o.node)}</span>}
          </label>
        );
      })}
    </div>
  );
}
