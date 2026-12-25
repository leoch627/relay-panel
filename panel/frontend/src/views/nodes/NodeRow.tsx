import { ChevronRight, KeyRound, Pencil, RotateCcw, Terminal, Trash2 } from "lucide-react";
import { type NodeInfo } from "@/api";
import { cn, escTime, fmtBytes, fmtRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Meter } from "@/components/ui/misc";
import { TableCell, TableRow } from "@/components/ui/table";
import { CopyButton, StatusDot, nodeTone } from "@/components/common";
import { IconBtn, KV, td } from "@/views/system/kit";
import { InlineEdit } from "./InlineEdit";
import { COLUMNS, memUsed, parsePool, saveNode, type NodePatch } from "./shared";

export interface NodeActions { onInstall: () => void; onEdit: () => void; onKey: () => void; onRegen: () => void; onDelete: () => void; onSaved: (what: string) => void }

const dash = <span className="text-muted-foreground/60">-</span>;

export function NodeRow({ n, open, onToggle, ...a }: { n: NodeInfo; open: boolean; onToggle: () => void } & NodeActions) {
  const m = n.report?.machine || {};
  const pool = parsePool(n.report?.tcp_pool);
  const used = memUsed(n);
  const units = Object.entries(n.report?.statuses || {});
  const badUnits = units.filter(([, s]) => s.active !== "active");
  const save = (patch: NodePatch, what: string) => saveNode(n, patch).then(() => a.onSaved(what));
  const actions = [
    { icon: Terminal, label: n.deleting ? "升级以完成清理" : "安装命令", disabled: !n.key, onClick: a.onInstall },
    { icon: Pencil, label: "编辑", disabled: n.deleting, onClick: a.onEdit },
    { icon: KeyRound, label: "密钥", disabled: !n.key, onClick: a.onKey },
    { icon: RotateCcw, label: "重置密钥", disabled: n.deleting, onClick: a.onRegen },
    { icon: Trash2, label: "删除", disabled: n.deleting, onClick: a.onDelete, danger: true },
  ];

  return (
    <>
      <TableRow className={cn("group whitespace-nowrap", open && "bg-muted/40")}>
        <TableCell className={cn(td, "sticky left-0 z-10 bg-card pl-1 group-hover:bg-muted", open && "bg-muted")}>
          <button type="button" aria-expanded={open} aria-label={`${n.name} 详情`} onClick={onToggle} className="flex h-[33px] w-full items-center gap-1.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
            <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
            <StatusDot tone={nodeTone(n)} />
            <span className="max-w-32 truncate text-[13px] font-medium 2xl:max-w-60" title={n.name}>{n.name}</span>
            {n.deleting ? <Badge variant="warning" className="py-0">清理中</Badge> : !n.online && <span className="text-[11px] text-destructive">离线</span>}
          </button>
        </TableCell>
        <TableCell className={cn(td, "tabular font-mono text-muted-foreground")}>#{n.id}</TableCell>
        <TableCell className={td}>
          <div className="flex items-center">
            <InlineEdit value={n.address || ""} label="入口地址" placeholder="IP 或域名" width="w-40" disabled={n.deleting} hint={n.tunnel_port ? "引用此出口的隧道会重连" : undefined} onSave={(address) => save({ address }, "入口地址")}>
              {n.address ? <span className="block max-w-40 truncate 2xl:max-w-64" title={n.address}>{n.address}</span> : <span className="font-sans text-warning">未设置</span>}
            </InlineEdit>
            {n.address && <CopyButton text={n.address} className="h-6 w-6 text-muted-foreground [&_svg]:size-3" />}
          </div>
        </TableCell>
        <TableCell className={cn(td, "text-right")}>
          <a href={`#/rules?node=${n.id}`} title="查看该节点的规则" className="tabular font-mono text-primary hover:underline">{n.rule_count}</a>
        </TableCell>
        <TableCell className={td}>
          <div className="flex items-center gap-1">
            <InlineEdit value={n.tunnel_port ? String(n.tunnel_port) : ""} label="隧道出口端口" placeholder="空=关闭" numeric width="w-14" disabled={n.deleting} hint={n.tunnel_port ? "引用此出口的隧道会重连" : undefined} onSave={(tunnelPort) => save({ tunnelPort }, "隧道出口端口")}>
              {n.tunnel_port ? <span className="tabular">:{n.tunnel_port}</span> : <span className="text-muted-foreground">关闭</span>}
            </InlineEdit>
            {!n.tunnel_ready && <span title="节点未上报隧道证书，或客户端版本不支持 TLS 隧道" className="text-[11px] text-warning">未就绪</span>}
          </div>
        </TableCell>
        <TableCell className={cn(td, "font-mono")}><span className="block max-w-24 truncate" title={n.report?.panel}>{n.report?.panel?.split(" (")[0] || dash}</span></TableCell>
        <TableCell className={cn(td, "font-mono")}><span className="block max-w-24 truncate" title={n.report?.tcp_pool}>{pool.version || dash}</span></TableCell>
        <TableCell className={cn(td, "tabular font-mono")} title={m.load_avg}>{m.cpu_cores ? <>{m.cpu_cores}C <span className="text-muted-foreground">/</span> {m.load_avg?.split(" ")[0] || "-"}</> : dash}</TableCell>
        <TableCell className={cn(td, "tabular font-mono")}>
          {m.mem_total ? <div className="w-[90px]"><div className="text-[10.5px] leading-4 tracking-tight">{fmtBytes(used).replace(" ", "")}/{fmtBytes(m.mem_total).replace(" ", "")}</div><Meter value={(used / m.mem_total) * 100} className="h-1" /></div> : dash}
        </TableCell>
        <TableCell className={td}>
          {m.os || m.kernel ? <div className="max-w-20 leading-[15px] min-[1400px]:max-w-32 2xl:max-w-64" title={`${m.os || "-"}\n${m.kernel || "-"}`}><div className="truncate">{m.os || "-"}</div><div className="truncate font-mono text-[11px] text-muted-foreground">{m.kernel || "-"}</div></div> : dash}
        </TableCell>
        <TableCell className={cn(td, "tabular", !n.online && "text-destructive")} title={n.last_seen ? escTime(n.last_seen) : undefined}>{fmtRelative(n.last_seen)}</TableCell>
        <TableCell className={cn(td, "pr-1 text-right")}><div className="inline-flex">{actions.map((x) => <IconBtn key={x.label} {...x} className="sm:w-[22px]" />)}</div></TableCell>
      </TableRow>
      {open && (
        <TableRow className="bg-muted/20 hover:bg-muted/20">
          <TableCell colSpan={COLUMNS.length + 1} className="p-0">
            <div className="sticky left-0 max-w-[calc(100vw-2rem)] py-1.5 sm:max-w-none">
              <dl className="grid gap-x-4 sm:grid-cols-2 xl:grid-cols-3">
                <KV k="主机名"><span className="font-mono">{m.hostname || "-"}</span></KV>
                <KV k="OS">{m.os || "-"}</KV>
                <KV k="内核"><span className="break-all font-mono">{m.kernel || "-"}</span></KV>
                <KV k="CPU"><span className="font-mono">{m.cpu_cores ? `${m.cpu_cores} 核` : "-"}</span></KV>
                <KV k="负载"><span className="font-mono">{m.load_avg || "-"}</span></KV>
                <KV k="内存"><span className="font-mono">{m.mem_total ? `${fmtBytes(used)} / ${fmtBytes(m.mem_total)}，可用 ${fmtBytes(m.mem_avail)}` : "-"}</span></KV>
                <KV k="panel"><span className="break-all font-mono">{n.report?.panel || "-"}</span></KV>
                <KV k="tcp_pool"><span className="break-all font-mono">{pool.version || "-"}</span></KV>
                <KV k="TLS 隧道">{n.tunnel_ready ? "就绪" : "未就绪（无证书或版本不支持）"}{!!n.tunnel_port && <span className="font-mono"> · {n.address?.includes(":") ? `[${n.address}]` : n.address}:{n.tunnel_port}</span>}</KV>
                <KV k="最近心跳">{n.last_seen ? escTime(n.last_seen) : "从未"}</KV>
                <KV k="上报时间">{n.report?.at ? escTime(n.report.at) : "从未"}</KV>
                <KV k="实例">{units.length ? <>{units.length - badUnits.length} active{badUnits.length > 0 && <span className="text-warning"> · {badUnits.map(([tag, s]) => `${tag} ${s.active}`).join("，")}</span>}</> : "-"}</KV>
                <KV k="特性" className="sm:col-span-2 xl:col-span-3">
                  {pool.features.length ? <span className="flex flex-wrap gap-1">{pool.features.map((f) => <Badge key={f} variant="secondary" className="py-0 font-mono">{f}</Badge>)}</span> : "-"}
                </KV>
              </dl>
              <div className="flex flex-wrap gap-1 px-2 pt-1 sm:hidden">
                {actions.map(({ icon: Icon, label, disabled, onClick, danger }) => (
                  <button key={label} type="button" disabled={disabled} onClick={onClick} className={cn("inline-flex h-8 items-center gap-1 rounded border px-2 text-xs disabled:opacity-40", danger && "text-destructive")}><Icon className="h-3.5 w-3.5" />{label}</button>
                ))}
              </div>
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}
