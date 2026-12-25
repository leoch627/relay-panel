import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { api, type NodeInfo } from "@/api";
import { Advanced, Field, SwitchRow } from "@/components/form";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { addressError, cleanAddress, friendlyError, neverConnected } from "./shared";

export function EditDialog({ node, focusAddress, onInstall, onSaved, onClose }: {
  node: NodeInfo; focusAddress?: boolean; onInstall: () => void; onSaved: () => void; onClose: () => void;
}) {
  const oldPort = node.tunnel_port || 0;
  const [name, setName] = useState(node.name);
  const [address, setAddress] = useState(node.address || "");
  const [exit, setExit] = useState(!!oldPort);
  const [port, setPort] = useState(String(oldPort || 8443));
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{ address?: string; port?: string; form?: string }>({});
  const canExit = !!node.tunnel_ready;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const addr = cleanAddress(address);
    const p = port.trim();
    const next = {
      address: addressError(addr) || (exit && !addr ? "当隧道出口要先填入口地址" : ""),
      port: exit && !(/^\d+$/.test(p) && +p >= 1 && +p <= 65535) ? "端口填 1 到 65535 之间的数字" : "",
    };
    setErrors(next);
    if (next.address || next.port) return;
    setBusy(true);
    try {
      await api(`/api/nodes/${node.id}`, { method: "PUT", body: { name: name.trim(), address: addr, tunnel_port: exit ? Number(p) : 0 } });
      toast.success("已保存");
      onSaved(); onClose();
    } catch (err) { setErrors({ form: friendlyError(err) }); }
    finally { setBusy(false); }
  };

  return (
    <Dialog open onOpenChange={(v) => !v && !busy && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="break-all leading-snug">编辑 {node.name}</DialogTitle>
          <DialogDescription className="sr-only">修改名字和入口地址</DialogDescription>
        </DialogHeader>
        <form id="node-edit-form" onSubmit={save} className="space-y-4">
          <Field label="名字" htmlFor="node-edit-name">
            <Input id="node-edit-name" autoFocus={!focusAddress} required maxLength={64} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="入口地址" optional={!exit} htmlFor="node-edit-addr" error={errors.address} hint="用户连接这台机器用的 IP 或域名。">
            <Input id="node-edit-addr" autoFocus={focusAddress} value={address} placeholder="203.0.113.1 或 hk.example.com" autoCapitalize="none" spellCheck={false} aria-invalid={!!errors.address}
              onChange={(e) => { setAddress(e.target.value); setErrors({}); }} />
          </Field>
          <Advanced summary={exit ? `当隧道出口，端口 ${port.trim() || "没填"}` : "没开隧道出口"} forceOpen={!!errors.port}>
            <div className="-my-3.5">
              <SwitchRow label="让这台机器当隧道出口" hint="其他中转机可以把流量加密后送到这里，再去落地机。"
                checked={exit} disabled={!canExit && !oldPort && !exit} onChange={(v) => { setExit(v); setErrors({}); }}>
                {!canExit && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-warning/30 bg-warning/5 p-3 text-[13px]">
                    <span className="min-w-40 flex-1">{neverConnected(node) ? "这台机器还没装好，装好后才能用。" : "这台机器上的程序太旧，升级后才能用。"}</span>
                    {node.key && <Button type="button" size="sm" variant="outline" onClick={onInstall}>{neverConnected(node) ? "查看安装命令" : "查看升级命令"}</Button>}
                  </div>
                )}
                {exit && (
                  <Field className={canExit ? "" : "mt-3"} label="隧道端口" htmlFor="node-edit-tunnel" error={errors.port} hint={`记得在这台机器的防火墙放行 TCP ${port.trim() || "这个"} 端口。`}>
                    <Input id="node-edit-tunnel" className="w-32" inputMode="numeric" value={port} aria-invalid={!!errors.port} onChange={(e) => { setPort(e.target.value); setErrors({}); }} />
                  </Field>
                )}
              </SwitchRow>
            </div>
          </Advanced>
          {errors.form && <p role="alert" className="rounded-lg border border-destructive/25 bg-destructive/5 p-3 text-[13px] text-destructive">没保存上：{errors.form}</p>}
        </form>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" form="node-edit-form" disabled={busy || !name.trim()}>{busy && <Loader2 className="animate-spin" />}保存</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
