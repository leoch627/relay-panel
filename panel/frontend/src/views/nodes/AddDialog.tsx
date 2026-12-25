import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { api, type NodeInfo } from "@/api";
import type { TLSInfo } from "@/lib/nodeInstall";
import { Field } from "@/components/form";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { InstallSteps } from "./InstallDialog";
import { addressError, cleanAddress, friendlyError, type CreatedNode } from "./shared";

export function AddDialog({ tls, nodes, onChanged, onClose }: { tls: TLSInfo | null; nodes: NodeInfo[]; onChanged: () => void; onClose: () => void }) {
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [addrError, setAddrError] = useState("");
  const [created, setCreated] = useState<CreatedNode | null>(null);
  const [addressFailed, setAddressFailed] = useState("");

  const saveAddress = async (node: CreatedNode) => {
    setBusy(true);
    try {
      await api(`/api/nodes/${node.id}`, { method: "PUT", body: { name: node.name, address: cleanAddress(address), tunnel_port: 0 } });
      if (addressFailed) toast.success("入口地址已保存");
      setAddressFailed("");
    } catch (e) { setAddressFailed(friendlyError(e)); }
    finally { setBusy(false); onChanged(); }
  };

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const bad = addressError(cleanAddress(address));
    setAddrError(bad); setError("");
    if (bad) return;
    setBusy(true);
    try {
      const { node } = await api<{ node: CreatedNode }>("/api/nodes", { body: { name: name.trim() } });
      setCreated(node);
      if (cleanAddress(address)) await saveAddress(node);
      else onChanged();
    } catch (err) { setError(friendlyError(err)); }
    finally { setBusy(false); }
  };

  return (
    <Dialog open onOpenChange={(v) => !v && !(busy && !created) && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="break-all leading-snug">{created ? `在 ${created.name} 上安装` : "添加中转机"}</DialogTitle>
          <DialogDescription>{created ? "第 2 步，共 2 步" : "第 1 步，共 2 步"}</DialogDescription>
        </DialogHeader>
        {!created ? (
          <form id="node-form" onSubmit={create} className="space-y-4">
            <Field label="名字" htmlFor="node-name" error={error}>
              <Input id="node-name" autoFocus required maxLength={64} value={name} placeholder="例如 香港 1" aria-invalid={!!error} onChange={(e) => { setName(e.target.value); setError(""); }} />
            </Field>
            <Field label="入口地址" optional htmlFor="node-addr" error={addrError} hint="用户连接这台机器用的 IP 或域名。">
              <Input id="node-addr" value={address} placeholder="203.0.113.1 或 hk.example.com" autoCapitalize="none" spellCheck={false} aria-invalid={!!addrError} onChange={(e) => { setAddress(e.target.value); setAddrError(""); }} />
            </Field>
          </form>
        ) : <>
          {addressFailed && (
            <div role="alert" className="flex items-center gap-3 rounded-lg border border-warning/30 bg-warning/5 p-3 text-[13px]">
              <span className="min-w-0 flex-1">机器已添加，但入口地址没保存上：{addressFailed}</span>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => saveAddress(created)}>再试一次</Button>
            </div>
          )}
          <InstallSteps target={{ node: created }} tls={tls} live={nodes.find((n) => n.id === created.id)} />
        </>}
        <DialogFooter>
          {created ? <Button variant="outline" onClick={onClose}>关闭</Button> : <>
            <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
            <Button type="submit" form="node-form" disabled={busy || !name.trim()}>{busy && <Loader2 className="animate-spin" />}下一步</Button>
          </>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
