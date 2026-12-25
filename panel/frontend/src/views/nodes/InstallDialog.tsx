import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ArrowRight, CheckCircle2, Copy, Loader2 } from "lucide-react";
import { api, errMsg, type NodeInfo } from "@/api";
import { nodeInstallCommand, panelInstallReady, type InstallInfo, type InstallSource, type TLSInfo, type TLSMode } from "@/lib/nodeInstall";
import { Advanced, Field } from "@/components/form";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { rulesHref, type CreatedNode } from "./shared";

export interface InstallTarget {
  node: CreatedNode;
  reason?: "rekey" | "cleanup";
  /** 重置密钥时的最后在线时间；之后有变化才算真的用新密钥连上了。null 表示没取到，不判断 */
  since?: string | null;
}

const TLS_LABEL: Record<TLSMode, string> = {
  auto: "自动（推荐）",
  public: "面板用正规证书，或套了 Cloudflare、反向代理",
  pin: "直接连面板，用面板自带的证书",
};

function ConnectStatus({ target, live }: { target: InstallTarget; live?: NodeInfo }) {
  const { node, reason, since } = target;
  const [wasOnline] = useState(!reason && !!live?.online);
  const box = "flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-4 py-2.5 text-[13px]";
  const waiting = (text: string) => <div role="status" className={`${box} bg-muted/40`}><Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />{text}</div>;
  if (reason === "cleanup") {
    return live ? waiting("正在等它清理完…")
      : <div role="status" className={`${box} border-success/30 bg-success/5`}><CheckCircle2 className="h-4 w-4 shrink-0 text-success" />清理完了，这台机器已从列表移除</div>;
  }
  if (reason === "rekey" && since === null) return null;
  const connected = !!live?.online && (reason !== "rekey" || live.last_seen !== since);
  if (!connected) return waiting("正在等它连上来…");
  return (
    <div role="status" className={`${box} border-success/30 bg-success/5`}>
      <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />
      <span className="flex-1 whitespace-nowrap font-medium">{wasOnline ? "这台机器现在在线" : "已连上"}</span>
      {!wasOnline && <Button asChild size="sm"><a href={reason ? rulesHref(node.id) : `${rulesHref(node.id)}&new=1`}>{reason ? "查看它的转发" : "去新建转发"}<ArrowRight /></a></Button>}
    </div>
  );
}

/** 安装命令正文：安装弹窗和「添加中转机」第 2 步共用 */
export function InstallSteps({ target, tls, live }: { target: InstallTarget; tls: TLSInfo | null; live?: NodeInfo }) {
  const [tlsMode, setTLSMode] = useState<TLSMode>("auto");
  const [source, setSource] = useState<InstallSource>("panel");
  const [info, setInfo] = useState<InstallInfo | null>(null);
  const codeRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    let gone = false;
    api<InstallInfo>("/api/nodes/install")
      .catch((e): InstallInfo => ({ script_sha256: "", clients: {}, error: errMsg(e) }))
      .then((d) => { if (!gone) setInfo(d); });
    return () => { gone = true; };
  }, []);
  const panelFailed = !!info && !panelInstallReady(info);
  const from: InstallSource = panelFailed ? "github" : source;
  const loading = !info && from === "panel";

  let command = "";
  try { command = nodeInstallCommand(location.origin, target.node.key, tls, tlsMode, from, info); } catch { /* 下面显示怎么办 */ }
  const https = location.protocol === "https:";
  const changed = [from === "github" && (panelFailed ? "面板暂时给不了安装文件，已改从 GitHub 下载" : "从 GitHub 下载"), tlsMode !== "auto" && TLS_LABEL[tlsMode]].filter(Boolean).join("，");

  const copy = async () => {
    try { await navigator.clipboard.writeText(command); toast.success("命令已复制"); return; } catch { /* 用 HTTP 打开面板时浏览器不给剪贴板权限 */ }
    const sel = window.getSelection();
    if (codeRef.current && sel) sel.selectAllChildren(codeRef.current);
    if (document.execCommand("copy")) toast.success("命令已复制");
    else toast.error("浏览器不让自动复制，命令已选中，请手动复制");
  };

  return (
    <div className="min-w-0 space-y-4">
      <ol className="space-y-2 text-[13px]">
        {["用 root 登录那台机器", "粘贴下面的命令并运行", target.reason === "cleanup" ? "等它清理完，自动从列表消失" : "等这里变成「已连上」"].map((s, i) => (
          <li key={s} className="flex items-center gap-2.5">
            <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-primary/10 text-[11px] font-semibold text-primary">{i + 1}</span>{s}
          </li>
        ))}
      </ol>
      {loading ? (
        <p role="status" className="flex h-12 items-center justify-center gap-2 text-[13px] text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />正在准备安装命令…</p>
      ) : command ? (
        <div className="space-y-2.5">
          <Button type="button" size="lg" className="w-full" onClick={copy}><Copy />复制命令</Button>
          <pre ref={codeRef} tabIndex={0} aria-label="安装命令" className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg border bg-zinc-950 p-3 font-mono text-[11px] leading-relaxed text-zinc-300 dark:bg-black/40">{command}</pre>
        </div>
      ) : (
        <p role="alert" className="rounded-lg border border-destructive/25 bg-destructive/5 p-3 text-[13px] text-destructive">拿不到面板的证书信息，刷新页面再试一次</p>
      )}
      <ConnectStatus target={target} live={live} />
      {!https && <p className="text-xs text-warning">面板现在用 HTTP 打开，机器和面板之间的通信没有加密。</p>}
      <Advanced summary={changed || "装不上或连不上时再看这里"}>
        <div className="space-y-4">
          <Field label="从哪里下载安装文件" htmlFor="install-source" hint={panelFailed ? `面板暂时给不了：${info?.error || "原因不明"}` : "从面板下载时，那台机器不用能上 GitHub。换了选项要重新复制命令。"}>
            <Select value={from} onValueChange={(v) => setSource(v as InstallSource)}>
              <SelectTrigger id="install-source"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="panel" disabled={panelFailed}>从这个面板（推荐）</SelectItem>
                <SelectItem value="github">从 GitHub，国内自动走镜像</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {https && <Field label="面板的证书是哪种" htmlFor="install-tls" hint="机器靠证书确认连的是你的面板，换了选项要重新复制命令。">
            <Select value={tlsMode} onValueChange={(v) => setTLSMode(v as TLSMode)}>
              <SelectTrigger id="install-tls"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">{TLS_LABEL.auto}</SelectItem>
                <SelectItem value="public">{TLS_LABEL.public}</SelectItem>
                <SelectItem value="pin" disabled={!tls?.fingerprint}>{TLS_LABEL.pin}</SelectItem>
              </SelectContent>
            </Select>
          </Field>}
        </div>
      </Advanced>
    </div>
  );
}

export function InstallDialog({ target, tls, live, onClose }: { target: InstallTarget; tls: TLSInfo | null; live?: NodeInfo; onClose: () => void }) {
  const { node, reason } = target;
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="break-all leading-snug">{reason === "rekey" ? `${node.name} 的密钥已重置` : reason === "cleanup" ? `升级 ${node.name} 以完成清理` : `在 ${node.name} 上安装`}</DialogTitle>
          <DialogDescription>{reason === "rekey" ? "在这台机器上重新运行一次命令，就会换成新密钥。" : reason === "cleanup" ? "命令会把机器上的程序升到最新版。" : "已经装过的机器也可以重新运行。"}</DialogDescription>
        </DialogHeader>
        <InstallSteps target={target} tls={tls} live={live} />
        <DialogFooter><Button variant="outline" onClick={onClose}>关闭</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
