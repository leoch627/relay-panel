import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { api, errMsg, type NodeInfo } from "@/api";
import { fmtRelative } from "@/lib/utils";
import { nodeInstallCommand, panelInstallReady, type InstallInfo, type InstallSource, type TLSInfo, type TLSMode } from "@/lib/nodeInstall";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/misc";
import { CopyButton, StatusDot } from "@/components/common";
import { RawError, Segmented } from "@/views/system/kit";

export interface InstallTarget {
  node: { id: number; name: string; key: string };
  reason?: "new" | "rekey" | "cleanup";
  /** 重置密钥后的 last_seen；之后有变化才算用新密钥连上。null 表示没取到，不判断 */
  since?: string | null;
}

function NodeState({ target: { reason, since }, live }: { target: InstallTarget; live?: NodeInfo }) {
  const wait = (text: string) => <><Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />{text}</>;
  const ok = (text: string) => <><StatusDot tone="success" />{text}</>;
  let body;
  if (reason === "cleanup") body = live ? wait("等待节点确认清理") : ok("清理完成，节点已移除");
  else if (reason === "rekey" && since === null) body = <span className="text-muted-foreground">未取到心跳基线，请在列表里确认</span>;
  else if (live?.online && (reason !== "rekey" || live.last_seen !== since)) body = ok(`在线${live.report?.panel ? ` · panel ${live.report.panel}` : ""} · 心跳 ${fmtRelative(live.last_seen)}`);
  else body = wait(reason === "rekey" ? "等待新密钥心跳" : live?.last_seen ? `离线，上次心跳 ${fmtRelative(live.last_seen)}` : "等待首次心跳");
  return <div role="status" className="tabular flex min-h-6 items-center gap-2 text-xs">{body}</div>;
}

export function InstallDialog({ target, tls, live, onClose }: { target: InstallTarget; tls: TLSInfo | null; live?: NodeInfo; onClose: () => void }) {
  const { node, reason } = target;
  const [tlsMode, setTLSMode] = useState<TLSMode>("auto");
  const [source, setSource] = useState<InstallSource>("panel");
  const [info, setInfo] = useState<InstallInfo | null>(null);

  useEffect(() => {
    let gone = false;
    api<InstallInfo>("/api/nodes/install")
      .catch((e): InstallInfo => ({ script_sha256: "", clients: {}, error: errMsg(e) }))
      .then((d) => { if (!gone) setInfo(d); });
    return () => { gone = true; };
  }, []);

  const panelFailed = !!info && !panelInstallReady(info);
  const from: InstallSource = panelFailed ? "github" : source;
  let command = "", commandError = "";
  try { command = nodeInstallCommand(location.origin, node.key, tls, tlsMode, from, info); } catch (e) { commandError = errMsg(e); }

  const row = "flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3";
  const label = "w-16 shrink-0 text-xs text-muted-foreground";
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-3xl grid-cols-[minmax(0,1fr)] gap-3 rounded-md p-4">
        <DialogHeader>
          <DialogTitle className="text-sm">{reason === "rekey" ? "密钥已重置" : reason === "cleanup" ? "升级并完成清理" : reason === "new" ? "节点已创建" : "安装命令"} · {node.name} <span className="font-mono text-xs font-normal text-muted-foreground">#{node.id}</span></DialogTitle>
          <DialogDescription className={reason === "rekey" ? "text-xs text-warning" : "sr-only"}>{reason === "rekey" ? "旧密钥已失效，现有转发保持运行。用新密钥重装或改配置并重启服务后恢复同步。" : "以 root 在被控机执行"}</DialogDescription>
        </DialogHeader>
        <div className={row}>
          <span className={label}>下载源</span>
          <Segmented label="下载源" value={from} onChange={setSource} options={[
            { value: "panel", label: "面板", disabled: panelFailed, title: "面板下载失败时回退 GitHub" },
            { value: "github", label: "GitHub", title: "国内 IP 自动走 gh-proxy.com" },
          ]} />
          {panelFailed && <RawError text={`面板源不可用：${info?.error || "未知原因"}`} />}
        </div>
        {location.protocol === "https:" ? (
          <div className={row}>
            <span className={label}>TLS 校验</span>
            <Segmented label="TLS 校验" value={tlsMode} onChange={setTLSMode} options={[
              { value: "auto", label: `自动（${tls?.pin_recommended ? "指纹" : "CA"}）` },
              { value: "public", label: "公共 CA / 反代", title: "公共证书、Cloudflare 或 HTTPS 反代" },
              { value: "pin", label: "固定指纹", disabled: !tls?.fingerprint, title: "直连主控自签证书" },
            ]} />
          </div>
        ) : (
          <div className={row}><span className={label}>TLS 校验</span><span className="text-xs text-warning">HTTP，节点通信未加密</span></div>
        )}
        {reason === "rekey" && (
          <div className={row}>
            <span className={label}>新密钥</span>
            <span className="flex min-w-0 items-center gap-1"><code className="min-w-0 break-all font-mono text-xs">{node.key}</code><CopyButton text={node.key} /></span>
          </div>
        )}
        {commandError ? <RawError text={commandError} />
          : !info && from === "panel" ? <Skeleton className="h-48 rounded-md" />
          : (
            <div className="overflow-hidden rounded-md border bg-zinc-950 text-zinc-200 dark:bg-black/40">
              <div className="flex h-8 items-center justify-between border-b border-white/10 pl-3 pr-1 text-[11px] text-zinc-400">
                <span>root shell</span>
                <CopyButton text={command} label="复制命令" className="text-zinc-200 hover:bg-white/10 hover:text-white" />
              </div>
              <pre aria-label="安装命令" tabIndex={0} className="max-h-[45vh] overflow-auto whitespace-pre-wrap break-all p-3 font-mono text-[11.5px] leading-[1.55]">{command}</pre>
            </div>
          )}
        <DialogFooter className="flex-row items-center justify-between sm:justify-between">
          <NodeState target={target} live={live} />
          <Button size="sm" variant="outline" onClick={onClose}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
