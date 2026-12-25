import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Plus, Server } from "lucide-react";
import { api, type NodeInfo } from "@/api";
import { readHashParams, writeHashParams } from "@/lib/route";
import { usePolling } from "@/lib/usePolling";
import type { TLSInfo } from "@/lib/nodeInstall";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/misc";
import { CopyButton, EmptyState, ErrorBanner, PageHeader } from "@/components/common";
import { confirm } from "@/components/confirm";
import { AddDialog } from "./nodes/AddDialog";
import { EditDialog } from "./nodes/EditDialog";
import { InstallDialog, type InstallTarget } from "./nodes/InstallDialog";
import { NodeCard } from "./nodes/NodeCard";
import { friendlyError, neverConnected } from "./nodes/shared";

type Panel =
  | { kind: "add" }
  | { kind: "install"; target: InstallTarget }
  | { kind: "edit"; node: NodeInfo; focusAddress?: boolean }
  | { kind: "key"; node: NodeInfo };

function summary(nodes: NodeInfo[]) {
  const active = nodes.filter((n) => !n.deleting);
  const online = active.filter((n) => n.online).length;
  const fresh = active.filter((n) => !n.online && neverConnected(n)).length;
  const offline = active.length - online - fresh;
  const deleting = nodes.length - active.length;
  if (online && online === nodes.length) return `${online} 台都在线`;
  return [[online, "在线"], [offline, "离线"], [fresh, "还没装好"], [deleting, "正在删除"]].filter(([c]) => c).map(([c, t]) => `${c} 台${t}`).join("，");
}

function deleteText(n: NodeInfo) {
  const rules = n.rule_count ? `会一起删掉它的 ${n.rule_count} 条转发，正在用的用户会断线。` : "它没有转发，不会影响用户。";
  if (n.online) return rules;
  return `${rules}\n${neverConnected(n) ? "它还没连上过，要连上来一次才会从列表消失。" : "它现在离线，机器上的转发可能还在跑，等它重新上线才会清理干净并从列表消失。"}`;
}

export function Nodes() {
  const [panel, setPanel] = useState<Panel | null>(() => (readHashParams().get("new") === "1" ? { kind: "add" } : null));
  const request = useCallback(async (signal: AbortSignal) => {
    const [nodeData, tls] = await Promise.all([
      api<{ nodes: NodeInfo[] }>("/api/nodes", { signal }),
      api<TLSInfo>("/api/tls", { signal }),
    ]);
    return { nodes: nodeData.nodes || [], tls };
  }, []);
  const { data, error, reload } = usePolling(request);
  const nodes = data?.nodes ?? null;
  const tls = data?.tls ?? null;
  const close = () => setPanel(null);
  // 打开过就从地址里去掉，刷新页面不会再弹
  useEffect(() => { if (readHashParams().has("new")) writeHashParams({}); }, []);

  const showInstall = (n: NodeInfo) => setPanel({ kind: "install", target: { node: { id: n.id, name: n.name, key: n.key! }, reason: n.deleting ? "cleanup" : undefined } });

  const regen = async (n: NodeInfo) => {
    if (!(await confirm({
      title: `重置 ${n.name} 的密钥？`,
      description: "旧密钥马上作废，现有转发照常跑。\n接着要在这台机器上重新运行一次安装命令，之后的改动才会生效。",
      confirmText: "重置密钥", destructive: true,
    }))) return;
    try {
      const { key } = await api<{ key: string }>(`/api/nodes/${n.id}/key`, { method: "POST" });
      // 旧密钥的在线状态还会残留十几秒，记下此刻的时间，才分得清是不是用新密钥连上的
      const since = await api<{ nodes: NodeInfo[] }>("/api/nodes").then((d) => d.nodes.find((x) => x.id === n.id)?.last_seen ?? null).catch(() => null);
      setPanel({ kind: "install", target: { node: { id: n.id, name: n.name, key }, reason: "rekey", since } });
      reload();
    } catch (e) { toast.error(`密钥没重置成功：${friendlyError(e)}`); }
  };

  const del = async (n: NodeInfo) => {
    if (!(await confirm({ title: `删除 ${n.name}？`, description: deleteText(n), confirmText: "删除", destructive: true }))) return;
    try {
      const result = await api<{ pending?: boolean }>(`/api/nodes/${n.id}`, { method: "DELETE" });
      toast.success(!result.pending ? `已删除 ${n.name}` : n.online ? `正在清理 ${n.name}，完成后自动消失` : `${n.name} 上线清理后会自动消失`);
      reload();
    } catch (e) {
      const msg = friendlyError(e);
      toast.error(`没删掉：${msg}`, msg.includes("隧道出口") ? { action: { label: "去看转发", onClick: () => { location.hash = "/rules"; } } } : undefined);
    }
  };

  const addButton = <Button disabled={!tls} onClick={() => setPanel({ kind: "add" })}><Plus />添加中转机</Button>;

  return (
    <div>
      <PageHeader title="中转机" description={nodes?.length ? summary(nodes) : undefined} actions={nodes?.length ? addButton : undefined} />
      <ErrorBanner message={error} />

      {nodes === null ? (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-56 rounded-xl" />)}</div>
      ) : nodes.length === 0 ? (
        <Card><EmptyState icon={Server} title="还没有中转机" description="加一台机器，运行一条命令就能用。" action={addButton} /></Card>
      ) : (
        <div className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
          {nodes.map((n) => (
            <NodeCard
              key={n.id} n={n} tlsReady={!!tls}
              onInstall={() => showInstall(n)}
              onShowKey={() => setPanel({ kind: "key", node: n })}
              onRegen={() => regen(n)}
              onDelete={() => del(n)}
              onEdit={(focusAddress) => setPanel({ kind: "edit", node: n, focusAddress })}
            />
          ))}
        </div>
      )}

      {panel?.kind === "add" && <AddDialog tls={tls} nodes={nodes || []} onChanged={reload} onClose={close} />}
      {panel?.kind === "install" && <InstallDialog target={panel.target} tls={tls} live={nodes?.find((n) => n.id === panel.target.node.id)} onClose={close} />}
      {panel?.kind === "edit" && <EditDialog node={panel.node} focusAddress={panel.focusAddress} onInstall={() => showInstall(panel.node)} onSaved={reload} onClose={close} />}
      {panel?.kind === "key" && (
        <Dialog open onOpenChange={(v) => !v && close()}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle className="break-all leading-snug">{panel.node.name} 的密钥</DialogTitle>
              <DialogDescription>这台机器靠它连接面板，别发给别人。</DialogDescription>
            </DialogHeader>
            <div className="flex items-center gap-2 rounded-lg border bg-muted/40 p-1 pl-3">
              <code className="min-w-0 flex-1 break-all py-1 font-mono text-[13px]">{panel.node.key}</code>
              <CopyButton text={panel.node.key || ""} />
            </div>
            <DialogFooter><Button variant="outline" onClick={close}>关闭</Button></DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
