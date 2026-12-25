import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { ArrowUpCircle, ExternalLink, Loader2, RefreshCw, X } from "lucide-react";
import { api, errMsg, type UpdateInfo, type UpdateNode } from "@/api";
import { escTime, fmtRelative } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/common";
import { confirm } from "@/components/confirm";
import { KV, Panel, RawError } from "@/views/system/kit";

function nodeState(n: UpdateNode): { text: string; tone: "muted" | "warning" | "success" | "destructive" } {
  if (n.upgrade_to) return n.error ? { text: `升级 ${n.upgrade_to} 失败，自动重试`, tone: "destructive" } : { text: `升级中 ${n.upgrade_to}`, tone: "warning" };
  if (!n.version) return { text: "未上报", tone: "muted" };
  if (!n.outdated) return { text: "最新", tone: "success" };
  if (!n.supported) return { text: "不支持远程升级，需重跑安装命令", tone: "warning" };
  return { text: "可升级", tone: "warning" };
}

const stateClass = { muted: "text-muted-foreground", warning: "text-warning", success: "text-success", destructive: "text-destructive" };

export function UpdateCard() {
  const request = useCallback((signal: AbortSignal) => api<UpdateInfo>("/api/system/update", { signal }), []);
  const { data, error, reload } = usePolling(request, 5000);
  const [busy, setBusy] = useState<string | null>(null);
  // 发起主控升级时记下旧版本：轮询到版本变化即视为升级完成
  const [upgradingFrom, setUpgradingFrom] = useState<string | null>(null);

  useEffect(() => {
    if (!upgradingFrom || !data) return;
    if (data.current !== upgradingFrom) {
      toast.success(`主控已升级到 ${data.current}`);
      setUpgradingFrom(null);
    } else if (data.status.phase === "failed") {
      toast.error(`升级失败：${data.status.message}`);
      setUpgradingFrom(null);
    }
  }, [data, upgradingFrom]);

  if (!data) {
    return <Panel title="版本"><div className="px-3 py-2 text-xs">{error ? <RawError text={error} /> : <span className="text-muted-foreground">加载中</span>}</div></Panel>;
  }

  const latest = data.latest;
  const working = upgradingFrom !== null || data.status.phase === "downloading" || data.status.phase === "restarting";
  const upgradable = data.nodes.filter((n) => n.outdated && n.supported && !n.upgrade_to);

  const check = async () => {
    setBusy("check");
    try {
      const next = await api<UpdateInfo>("/api/system/update?refresh=1");
      if (next.check_error) toast.error(`检查更新失败：${next.check_error}`);
      else toast.success(next.has_update ? `发现新版本 ${next.latest?.tag}` : "当前已是最新版本");
      reload();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(null); }
  };

  const upgradeMaster = async () => {
    if (!latest) return;
    if (!(await confirm({
      title: `升级主控到 ${latest.tag}？`,
      description: "从 GitHub Release 下载并校验 SHA256，替换后重启面板服务，页面短暂不可用。\n本机转发实例不中断。",
      confirmText: "升级并重启",
    }))) return;
    setBusy("master");
    try {
      await api("/api/system/update", { body: { version: latest.tag } });
      setUpgradingFrom(data.current);
      reload();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(null); }
  };

  const upgradeNodes = async (body: { ids?: number[]; all?: boolean; cancel?: boolean }, key: string) => {
    if (!body.cancel && body.all && !(await confirm({
      title: `升级 ${upgradable.length} 个节点到 ${latest?.tag}？`,
      description: "节点下次轮询时下载、校验并重启代理。systemd 节点转发不中断；非 systemd 节点会重启实例，连接断开。",
      confirmText: "升级节点",
    }))) return;
    setBusy(key);
    try {
      const r = await api<{ queued: number; skipped: number }>("/api/nodes/upgrade", { body });
      if (body.cancel) toast.success("已取消");
      else if (r.queued) toast.success(`已通知 ${r.queued} 个节点升级${r.skipped ? `，跳过 ${r.skipped} 个` : ""}`);
      else toast.message("没有需要升级的节点");
      reload();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(null); }
  };

  return (
    <Panel
      title="版本"
      meta={data.has_update && latest ? <Badge className="py-0">可更新 {latest.tag}</Badge> : latest ? <Badge variant="success" className="py-0">最新</Badge> : <Badge variant="warning" className="py-0">未获取到 Release</Badge>}
      actions={<>
        <Button size="xs" variant="outline" className="h-6 shadow-none" disabled={busy !== null || working} onClick={check}>
          {busy === "check" ? <Loader2 className="animate-spin" /> : <RefreshCw />}检查更新
        </Button>
        {data.has_update && (
          <Button size="xs" className="h-6 shadow-none" disabled={!data.self_update || busy !== null || working} onClick={upgradeMaster}>
            {working || busy === "master" ? <Loader2 className="animate-spin" /> : <ArrowUpCircle />}升级主控
          </Button>
        )}
      </>}
    >
      <dl className="grid py-1 sm:grid-cols-2">
        <KV k="当前"><span className="break-all font-mono">{data.current}</span></KV>
        <KV k="最新">
          {latest ? <span className="flex flex-wrap items-center gap-x-2"><span className="font-mono">{latest.tag}</span>
            <a href={latest.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">发布说明<ExternalLink className="h-3 w-3" /></a></span> : "-"}
        </KV>
        <KV k="检查时间"><span title={data.checked_at ? escTime(data.checked_at) : undefined}>{data.checked_at ? fmtRelative(data.checked_at) : "从未"}</span></KV>
        <KV k="发布时间">{latest?.published_at ? escTime(latest.published_at) : "-"}</KV>
        <KV k="仓库" className="sm:col-span-2"><span className="break-all font-mono">{data.repo}</span></KV>
        {working && <KV k="升级状态" className="sm:col-span-2"><span className="text-warning">{error ? "主控重启中" : data.status.message || data.status.phase}</span></KV>}
        {data.check_error && <KV k="检查失败" className="sm:col-span-2"><RawError text={data.check_error} /></KV>}
        {data.has_update && !data.self_update && <KV k="在线升级" className="sm:col-span-2"><span className="text-warning">不可用：{data.self_update_reason}</span></KV>}
        {data.status.phase === "failed" && !working && <KV k="升级失败" className="sm:col-span-2"><RawError text={data.status.message} /></KV>}
        {data.has_update && latest?.notes && <KV k="更新内容" className="items-start sm:col-span-2"><pre className="max-h-24 overflow-auto whitespace-pre-wrap break-words font-sans leading-[18px]">{latest.notes}</pre></KV>}
      </dl>

      {data.nodes.length > 0 && (
        <div className="overflow-x-auto border-t">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b bg-muted/40 text-left text-[11.5px] text-muted-foreground [&>th]:h-7 [&>th]:whitespace-nowrap [&>th]:px-2 [&>th]:font-medium">
                <th className="!pl-3">节点</th><th>panel</th><th className="w-full">状态</th>
                <th className="!pr-3 text-right">
                  {upgradable.length > 0 && (
                    <Button size="xs" variant="outline" className="h-5 px-1.5 shadow-none max-sm:h-7" disabled={busy !== null} onClick={() => upgradeNodes({ all: true }, "all")}>
                      {busy === "all" ? <Loader2 className="animate-spin" /> : <ArrowUpCircle />}全部升级 {upgradable.length}
                    </Button>
                  )}
                </th>
              </tr>
            </thead>
            <tbody>
              {data.nodes.map((n) => {
                const st = nodeState(n);
                return (
                  <tr key={n.id} className="border-b last:border-0 hover:bg-muted/40 [&>td]:h-8 [&>td]:px-2 [&>td]:py-0.5">
                    <td className="whitespace-nowrap !pl-3"><span className="flex items-center gap-1.5"><StatusDot tone={n.online ? "success" : "secondary"} /><span className="max-w-40 truncate font-medium max-sm:max-w-24" title={n.name}>{n.name}</span></span></td>
                    <td className="whitespace-nowrap font-mono">{n.version?.split(" (")[0] || "-"}</td>
                    <td className={stateClass[st.tone]}><span className="flex flex-wrap items-center gap-x-2">{st.text}{n.error && <RawError text={n.error} />}</span></td>
                    <td className="whitespace-nowrap !pr-3 text-right">
                      {n.upgrade_to ? (
                        <Button size="xs" variant="ghost" className="h-6 max-sm:h-8" disabled={busy !== null} onClick={() => upgradeNodes({ ids: [n.id], cancel: true }, `n${n.id}`)}>
                          {busy === `n${n.id}` ? <Loader2 className="animate-spin" /> : <X />}取消
                        </Button>
                      ) : n.outdated && n.supported ? (
                        <Button size="xs" variant="outline" className="h-6 shadow-none max-sm:h-8" disabled={busy !== null} onClick={() => upgradeNodes({ ids: [n.id] }, `n${n.id}`)}>
                          {busy === `n${n.id}` ? <Loader2 className="animate-spin" /> : <ArrowUpCircle />}升级
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
