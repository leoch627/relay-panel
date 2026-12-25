import type { NodeInfo } from "@/api";
import { cn } from "@/lib/utils";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StatusDot, nodeOptionLabel, nodeTone } from "@/components/common";
import { Server } from "lucide-react";

export function NodeSelect({ value, onChange, nodes, id }: { value: string; onChange: (v: string) => void; nodes: NodeInfo[]; id?: string }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} className="h-8 px-2 text-[13px]"><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="0">
          <span className="flex items-center gap-2"><Server className="h-3 w-3 text-muted-foreground" />本机</span>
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
  const toggle = (k: string) => onChange(value.includes(k) ? value.filter((x) => x !== k) : [...value, k]);
  const known = new Set(["0", ...nodes.map((n) => String(n.id))]);
  const opts: { key: string; label: string; node?: NodeInfo; title?: string; disabled?: boolean }[] = [
    { key: "0", label: "本机", title: "主控服务器", disabled: disableLocal && !value.includes("0") },
    ...nodes.map((n) => ({
      key: String(n.id), label: n.name, node: n, disabled: !!n.deleting && !value.includes(String(n.id)),
      title: [nodeOptionLabel(n), n.address, `${n.rule_count} 条规则`].filter(Boolean).join(" · "),
    })),
    // 规则引用了列表里没有的节点时也要看得到、去得掉
    ...value.filter((k) => !known.has(k)).map((k) => ({ key: k, label: `#${k}`, title: "节点列表中不存在" })),
  ];
  return (
    <div id={id} role="group" aria-label="节点" className="flex max-h-[104px] flex-wrap gap-1 overflow-y-auto">
      {opts.map((o) => {
        const checked = value.includes(o.key);
        return (
          <button key={o.key} type="button" role="checkbox" aria-checked={checked} disabled={o.disabled} title={o.title} onClick={() => toggle(o.key)}
            className={cn(
              "inline-flex h-7 max-w-full items-center gap-1.5 rounded border px-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-40",
              checked ? "border-primary bg-primary/15 font-medium text-foreground" : "border-input text-muted-foreground hover:bg-muted hover:text-foreground",
            )}>
            {o.node ? <StatusDot tone={nodeTone(o.node)} className="h-1.5 w-1.5 [&>span]:h-1.5 [&>span]:w-1.5" /> : <Server className="h-3 w-3" />}
            <span className="truncate">{o.label}</span>
            {o.node && (o.node.deleting || !o.node.online) && <span className="text-[11px] font-normal text-muted-foreground">{nodeOptionLabel(o.node)}</span>}
          </button>
        );
      })}
    </div>
  );
}
