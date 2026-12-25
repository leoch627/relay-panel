import type { ReactNode } from "react";
import { ArrowLeftRight, ChevronRight, Copy, Globe, KeyRound, MoreHorizontal, Pencil, RotateCcw, Terminal, Trash2 } from "lucide-react";
import type { NodeInfo } from "@/api";
import { escTime, fmtBytes } from "@/lib/utils";
import { copyText } from "@/components/common";
import { Advanced } from "@/components/form";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { neverConnected, offlineFor, rulesHref } from "./shared";

export interface NodeActions {
  onInstall: () => void; onShowKey: () => void; onRegen: () => void; onDelete: () => void; onEdit: (focusAddress?: boolean) => void;
}

function StatusBadge({ n }: { n: NodeInfo }) {
  if (n.deleting) return <Badge variant="warning">正在删除</Badge>;
  if (n.online) return <Badge variant="success">在线</Badge>;
  if (neverConnected(n)) return <Badge variant="warning">还没装好</Badge>;
  return <Badge variant="destructive">离线 {offlineFor(n.last_seen)}</Badge>;
}

function Notice({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="space-y-3 rounded-lg bg-muted/50 p-3.5 text-[13px] leading-relaxed text-muted-foreground">
      <p>{children}</p>
      {action}
    </div>
  );
}

function Details({ n }: { n: NodeInfo }) {
  const m = n.report?.machine || {};
  const used = m.mem_total ? m.mem_total - (m.mem_avail || 0) : 0;
  const rows: [string, ReactNode][] = [
    ["CPU", m.cpu_cores ? `${m.cpu_cores} 核，负载 ${m.load_avg?.split(" ")[0] || "未知"}` : ""],
    ["内存", m.mem_total ? `${fmtBytes(used)} / ${fmtBytes(m.mem_total)}` : ""],
    ["系统", m.os],
    ["内核", m.kernel],
    ["主机名", m.hostname],
    ["隧道出口端口", n.tunnel_port],
    ["转发程序", n.report?.tcp_pool?.split("(")[0]],
    ["连接面板的程序", n.report?.panel],
    ["上次联系", escTime(n.last_seen)],
    ["编号", n.id],
  ];
  return (
    <Advanced title="机器详情" summary={null}>
      <dl className="space-y-2 text-xs">
        {rows.filter(([, v]) => !!v).map(([k, v]) => (
          <div key={k} className="flex justify-between gap-4"><dt className="shrink-0 text-muted-foreground">{k}</dt><dd className="tabular min-w-0 break-words text-right">{v}</dd></div>
        ))}
      </dl>
    </Advanced>
  );
}

export function NodeCard({ n, tlsReady, onInstall, onShowKey, onRegen, onDelete, onEdit }: { n: NodeInfo; tlsReady: boolean } & NodeActions) {
  const fresh = neverConnected(n);
  const noCommand = !n.key || !tlsReady;
  return (
    <Card className="flex min-w-0 flex-col gap-4 p-5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1 space-y-1.5">
          <h2 className="truncate font-semibold" title={n.name}>{n.name}</h2>
          <div className="flex flex-wrap gap-1.5"><StatusBadge n={n} />{!!n.tunnel_port && <Badge variant="secondary">隧道出口</Badge>}</div>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon" variant="ghost" className="-mr-2 -mt-1.5 text-muted-foreground"><MoreHorizontal /><span className="sr-only">{n.name} 的更多操作</span></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-40">
            <DropdownMenuItem disabled={n.deleting} onSelect={() => onEdit()}><Pencil />编辑</DropdownMenuItem>
            <DropdownMenuItem disabled={noCommand} onSelect={onInstall}><Terminal />安装命令</DropdownMenuItem>
            <DropdownMenuItem disabled={!n.key} onSelect={onShowKey}><KeyRound />查看密钥</DropdownMenuItem>
            <DropdownMenuItem disabled={n.deleting || !tlsReady} onSelect={onRegen}><RotateCcw />重置密钥</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem destructive disabled={n.deleting} onSelect={onDelete}><Trash2 />删除</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {n.deleting ? (
        <Notice action={<Button size="sm" variant="outline" disabled={noCommand} onClick={onInstall}><Terminal />升级以完成清理</Button>}>
          {n.online ? "正在清理，一般几秒后自动消失。一直不消失就升级一下。" : "它现在离线，重新上线并清理完后会自动消失。"}
        </Notice>
      ) : fresh ? (
        <Notice action={<Button className="w-full" disabled={noCommand} onClick={onInstall}><Terminal />查看安装命令</Button>}>在这台机器上运行一次安装命令就能用。</Notice>
      ) : !n.online && (
        <Notice action={<Button size="sm" variant="outline" disabled={noCommand} onClick={onInstall}><Terminal />查看安装命令</Button>}>先确认机器开着、能上网，还不行就重新运行安装命令。</Notice>
      )}

      {!n.deleting && (
        <div className="-mx-2 space-y-0.5 text-[13px]">
          {n.address ? (
            <button type="button" title="复制入口地址" onClick={() => copyText(n.address!)} className="group flex min-h-10 w-full items-center gap-2.5 rounded-md px-2 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
              <Globe className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="sr-only">复制入口地址</span>
              <span className="min-w-0 flex-1 truncate">{n.address}</span>
              <Copy className="h-4 w-4 shrink-0 text-muted-foreground group-hover:text-foreground" />
            </button>
          ) : (
            <div className="flex min-h-10 items-center px-2"><Button size="sm" variant="outline" className="w-full border-dashed border-primary/50 text-primary hover:bg-primary/10 hover:text-primary" onClick={() => onEdit(true)}><Globe />填写入口地址</Button></div>
          )}
          <a href={rulesHref(n.id)} onClick={() => window.scrollTo({ top: 0 })} className="flex min-h-10 items-center gap-2.5 rounded-md px-2 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
            <ArrowLeftRight className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span className="flex-1">{n.rule_count ? `${n.rule_count} 条转发` : "还没有转发"}</span>
            <ChevronRight className="h-4 w-4 text-muted-foreground" />
          </a>
        </div>
      )}

      {!fresh && <Details n={n} />}
    </Card>
  );
}
