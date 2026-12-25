import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ArrowDown, ArrowUp, Loader2, Plus } from "lucide-react";
import { api, errMsg, type NodeInfo } from "@/api";
import { cn } from "@/lib/utils";
import { readHashParams, writeHashParams } from "@/lib/route";
import { usePolling } from "@/lib/usePolling";
import type { TLSInfo } from "@/lib/nodeInstall";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/misc";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CopyButton, ErrorBanner, Fold } from "@/components/common";
import { confirm } from "@/components/confirm";
import { Toolbar, th } from "@/views/system/kit";
import { InstallDialog, type InstallTarget } from "@/views/nodes/InstallDialog";
import { NodeRow } from "@/views/nodes/NodeRow";
import { COLUMNS, saveNode, sortValue, type SortKey } from "@/views/nodes/shared";

const dialogClass = "max-w-md gap-4 rounded-md p-4";

function EditDialog({ node, onClose, onSaved }: { node: NodeInfo; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ name: node.name, address: node.address || "", tunnelPort: node.tunnel_port ? String(node.tunnel_port) : "" });
  const [adv, setAdv] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const set = (patch: Partial<typeof f>) => { setF({ ...f, ...patch }); setError(""); };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true); setError("");
    try { await saveNode(node, f); toast.success(`${f.name.trim()} 已保存`); onSaved(); } catch (err) { setError(errMsg(err)); setSaving(false); }
  };
  const row = "grid grid-cols-[88px_minmax(0,1fr)] items-center gap-2";
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className={dialogClass}>
        <DialogHeader><DialogTitle className="text-sm">编辑节点 · {node.name} <span className="font-mono text-xs font-normal text-muted-foreground">#{node.id}</span></DialogTitle><DialogDescription className="sr-only">名称、入口地址、隧道出口端口</DialogDescription></DialogHeader>
        <form id="node-edit-form" onSubmit={submit} className="space-y-2">
          <div className={row}><Label htmlFor="ne-name" className="text-xs">名称</Label><Input id="ne-name" className="h-8 text-[13px]" autoFocus value={f.name} maxLength={64} required onChange={(e) => set({ name: e.target.value })} /></div>
          <div className={row}><Label htmlFor="ne-addr" className="text-xs">入口地址</Label><Input id="ne-addr" className="h-8 font-mono text-[13px]" value={f.address} placeholder="203.0.113.1 / hk.example.com" onChange={(e) => set({ address: e.target.value })} /></div>
          <Fold open={adv} onOpenChange={setAdv} note={!adv && f.tunnelPort ? `隧道出口 :${f.tunnelPort}` : undefined}>
          <div className={row}><Label htmlFor="ne-tunnel" className="text-xs">隧道出口端口</Label><Input id="ne-tunnel" className="h-8 font-mono text-[13px]" inputMode="numeric" value={f.tunnelPort} placeholder="空=关闭，如 8443" onChange={(e) => set({ tunnelPort: e.target.value })} /></div>
          {!node.tunnel_ready && <p className="text-xs text-warning">TLS 隧道未就绪：未上报证书，或客户端版本不支持</p>}
          {!!node.tunnel_port && <p className="text-xs text-muted-foreground">改地址或端口后，引用此出口的隧道会重连</p>}
          </Fold>
          {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
        </form>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={onClose}>取消</Button>
          <Button size="sm" type="submit" form="node-edit-form" disabled={saving || !f.name.trim()}>{saving && <Loader2 className="animate-spin" />}保存</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function Nodes() {
  const [initial] = useState(readHashParams);
  const [q, setQ] = useState(initial.get("q") || "");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>(() => {
    const [k, d] = (initial.get("sort") || "").split(".");
    return { key: COLUMNS.find(([c]) => c === k)?.[0] ?? "name", desc: d === "desc" };
  });
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState("");
  const [adding, setAdding] = useState(false);
  const [install, setInstall] = useState<InstallTarget | null>(null);
  const [keyNode, setKeyNode] = useState<NodeInfo | null>(null);
  const [edit, setEdit] = useState<NodeInfo | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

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

  useEffect(() => { writeHashParams({ q: q.trim(), sort: sort.key === "name" && !sort.desc ? null : `${sort.key}.${sort.desc ? "desc" : "asc"}` }); }, [q, sort]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).closest("input,textarea,select,[contenteditable],[role=dialog]")) return;
      e.preventDefault(); searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const rows = useMemo(() => {
    const key = q.trim().toLowerCase();
    return (nodes || [])
      .filter((n) => !key || [n.name, `#${n.id}`, n.address, n.report?.machine?.hostname, n.report?.machine?.os, n.report?.panel, n.report?.tcp_pool].some((v) => v?.toLowerCase().includes(key)))
      .sort((a, b) => {
        const x = sortValue(a, sort.key), y = sortValue(b, sort.key);
        const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "zh-CN", { numeric: true });
        return (sort.desc ? -c : c) || a.id - b.id;
      });
  }, [nodes, q, sort]);

  const toggle = (id: number) => setExpanded((prev) => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next; });

  const addNode = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdding(true);
    try {
      const d = await api<{ node: { id: number; key: string; name: string } }>("/api/nodes", { body: { name: name.trim() } });
      setAddOpen(false); setName(""); reload();
      setInstall({ node: d.node, reason: "new" });
    } catch (err) { toast.error(errMsg(err)); } finally { setAdding(false); }
  };

  const regen = async (n: NodeInfo) => {
    if (!(await confirm({ title: `重置 ${n.name} 的密钥？`, description: "旧密钥立即失效，现有转发保持运行。节点换上新密钥并重启服务前无法同步。", confirmText: "重置密钥", destructive: true }))) return;
    try {
      const d = await api<{ key: string }>(`/api/nodes/${n.id}/key`, { method: "POST" });
      // 重置之后再取一次心跳时间做基线，避免把旧密钥的最后一次心跳当成已重连
      const since = await api<{ nodes: NodeInfo[] }>("/api/nodes").then((r) => r.nodes.find((x) => x.id === n.id)?.last_seen ?? null, () => null);
      setInstall({ node: { id: n.id, name: n.name, key: d.key }, reason: "rekey", since });
      reload();
    } catch (e) { toast.error(errMsg(e)); }
  };

  const del = async (n: NodeInfo) => {
    if (!(await confirm({
      title: `删除节点 ${n.name}？`,
      description: `同时删除其 ${n.rule_count} 条规则。节点确认清理后才移除；离线节点等上线，低于 v1.1.0 需先升级。`,
      confirmText: "删除节点", destructive: true,
    }))) return;
    try {
      const result = await api<{ pending?: boolean }>(`/api/nodes/${n.id}`, { method: "DELETE" });
      toast.success(result.pending ? `${n.name} 清理中，等待节点确认` : `${n.name} 已删除`);
      reload();
    } catch (e) { toast.error(errMsg(e)); }
  };

  const online = nodes?.filter((n) => n.online).length ?? 0;
  const deleting = nodes?.filter((n) => n.deleting).length ?? 0;
  const addButton = <Button size="sm" className="h-7 max-sm:h-8" disabled={!tls} onClick={() => setAddOpen(true)}><Plus />添加节点</Button>;

  return (
    <div>
      <Toolbar title="节点" meta={nodes && <>
        <span><b className="font-medium text-success">{online}</b> 在线</span>
        <span><b className={cn("font-medium", nodes.length > online && "text-destructive")}>{nodes.length - online}</b> 离线</span>
        {deleting > 0 && <span className="text-warning">{deleting} 清理中</span>}
        <span>{nodes.reduce((s, n) => s + n.rule_count, 0)} 规则</span>
      </>}>
        <Input ref={searchRef} aria-label="搜索节点" placeholder="搜索  /" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { setQ(""); e.currentTarget.blur(); } }} className="h-7 w-44 px-2 text-xs shadow-none max-sm:h-8" />
        {addButton}
      </Toolbar>
      <ErrorBanner message={error} />

      <div className="overflow-hidden rounded-md border bg-card">
        <Table>
          <TableHeader className="bg-muted">
            <TableRow className="hover:bg-transparent">
              {COLUMNS.map(([k, label]) => {
                const active = sort.key === k;
                const Icon = sort.desc ? ArrowDown : ArrowUp;
                return (
                  <TableHead key={k} aria-sort={active ? (sort.desc ? "descending" : "ascending") : undefined} className={cn(th, k === "name" && "sticky left-0 z-10 bg-muted pl-7", k === "rules" && "text-right")}>
                    <button type="button" onClick={() => setSort({ key: k, desc: active && !sort.desc })} className={cn("inline-flex items-center gap-0.5 rounded hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60", active && "text-foreground")}>
                      {label}{active && <Icon className="h-3 w-3" />}
                    </button>
                  </TableHead>
                );
              })}
              <TableHead className={cn(th, "pr-3 text-right")}>操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {!nodes && [0, 1, 2, 3].map((i) => <TableRow key={i}><TableCell colSpan={COLUMNS.length + 1} className="px-2 py-1.5"><Skeleton className="h-5" /></TableCell></TableRow>)}
            {nodes && rows.length === 0 && <TableRow className="hover:bg-transparent"><TableCell colSpan={COLUMNS.length + 1} className="h-24 text-center text-xs text-muted-foreground">{nodes.length ? "无匹配节点" : <span className="inline-flex items-center gap-3">无节点{addButton}</span>}</TableCell></TableRow>}
            {rows.map((n) => (
              <NodeRow
                key={n.id} n={n} open={expanded.has(n.id)} onToggle={() => toggle(n.id)}
                onInstall={() => setInstall({ node: { id: n.id, name: n.name, key: n.key! }, reason: n.deleting ? "cleanup" : undefined })}
                onEdit={() => setEdit(n)} onKey={() => setKeyNode(n)} onRegen={() => regen(n)} onDelete={() => del(n)}
                onSaved={(what) => { toast.success(`${n.name} ${what}已保存`); reload(); }}
              />
            ))}
          </TableBody>
        </Table>
      </div>

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className={dialogClass}>
          <DialogHeader><DialogTitle className="text-sm">添加节点</DialogTitle><DialogDescription className="sr-only">创建后生成密钥与安装命令</DialogDescription></DialogHeader>
          <form id="node-form" onSubmit={addNode} className="grid grid-cols-[88px_minmax(0,1fr)] items-center gap-2">
            <Label htmlFor="node-name" className="text-xs">名称</Label>
            <Input id="node-name" className="h-8 text-[13px]" autoFocus value={name} placeholder="HK-line1" maxLength={64} onChange={(e) => setName(e.target.value)} required />
          </form>
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => setAddOpen(false)}>取消</Button>
            <Button size="sm" type="submit" form="node-form" disabled={adding || !name.trim()}>{adding && <Loader2 className="animate-spin" />}创建</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {edit && <EditDialog key={edit.id} node={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); reload(); }} />}
      {install && <InstallDialog key={`${install.node.id}-${install.node.key}`} target={install} tls={tls} live={nodes?.find((n) => n.id === install.node.id)} onClose={() => setInstall(null)} />}

      <Dialog open={!!keyNode} onOpenChange={(v) => !v && setKeyNode(null)}>
        <DialogContent className={dialogClass}>
          <DialogHeader><DialogTitle className="text-sm">节点密钥 · {keyNode?.name}</DialogTitle><DialogDescription className="sr-only">节点同步凭据</DialogDescription></DialogHeader>
          <div className="flex items-center gap-1 rounded-md border bg-muted/40 p-1 pl-2.5">
            <code className="min-w-0 flex-1 break-all font-mono text-xs">{keyNode?.key}</code>
            {keyNode?.key && <CopyButton text={keyNode.key} />}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
