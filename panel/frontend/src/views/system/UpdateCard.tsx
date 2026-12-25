import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { ArrowUpCircle, CheckCircle2, ExternalLink, Loader2, RefreshCw, Server, X } from "lucide-react";
import { api, errMsg, type UpdateInfo, type UpdateNode } from "@/api";
import { cn, fmtRelative } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CodeBlock, StatusDot } from "@/components/common";
import { Advanced } from "@/components/form";
import { confirm } from "@/components/confirm";

type Kind = "ok" | "unknown" | "outdated" | "pending" | "failed" | "manual";

function nodeKind(n: UpdateNode, haveLatest: boolean): Kind {
  if (n.upgrade_to) return n.error ? "failed" : "pending";
  if (!n.version || !haveLatest) return "unknown";
  if (!n.outdated) return "ok";
  return n.supported ? "outdated" : "manual";
}

function nodeText(n: UpdateNode, kind: Kind): string {
  switch (kind) {
    case "failed": return `更新到 ${n.upgrade_to} 失败：${n.error}`;
    case "pending": return n.online ? `正在更新到 ${n.upgrade_to}` : `离线，连上后更新到 ${n.upgrade_to}`;
    case "manual": return "版本太旧，不能自动更新";
    case "outdated": return "有新版";
    case "ok": return "已是最新";
    default: return n.version ? "没查到新版信息" : "还不知道版本";
  }
}

const kindClass: Record<Kind, string> = {
  ok: "text-muted-foreground", unknown: "text-muted-foreground", outdated: "text-muted-foreground",
  pending: "text-warning", failed: "text-destructive", manual: "text-warning",
};

function nodesSummary(kinds: Kind[]): string {
  const count = (k: Kind) => kinds.filter((v) => v === k).length;
  if (kinds.every((k) => k === "ok")) return `${kinds.length} 台都是最新`;
  const parts: [Kind, string][] = [["failed", "更新失败"], ["manual", "要手动更新"], ["pending", "正在等更新"], ["outdated", "有新版"], ["unknown", "版本未知"]];
  return parts.filter(([k]) => count(k)).map(([k, text]) => `${count(k)} 台${text}`).join("，");
}

export function UpdateCard() {
  const request = useCallback((signal: AbortSignal) => api<UpdateInfo>("/api/system/update", { signal }), []);
  const { data, error, reload } = usePolling(request, 5000);
  const [busy, setBusy] = useState<string | null>(null);
  // 发起更新时记下旧版本：刷新到版本变化即视为完成
  const [upgradingFrom, setUpgradingFrom] = useState<string | null>(null);

  useEffect(() => {
    if (!upgradingFrom || !data) return;
    if (data.current !== upgradingFrom) {
      toast.success(`面板已更新到 ${data.current}`);
      setUpgradingFrom(null);
    } else if (data.status.phase === "failed") {
      toast.error("更新失败，原因见「版本更新」");
      setUpgradingFrom(null);
    }
  }, [data, upgradingFrom]);

  if (!data) {
    return <Card className="p-5 text-[13px] text-muted-foreground">{error ? `读取版本信息失败：${error}，稍后自动重试` : "正在读取版本信息…"}</Card>;
  }

  const latest = data.latest;
  const working = upgradingFrom !== null || data.status.phase === "downloading" || data.status.phase === "restarting";
  const upgradable = data.nodes.filter((n) => n.outdated && n.supported && !n.upgrade_to);
  const kinds = data.nodes.map((n) => nodeKind(n, !!latest));
  const failed = kinds.includes("failed"), manual = kinds.includes("manual");
  const docker = /Docker/i.test(data.self_update_reason);

  const check = async () => {
    setBusy("check");
    try {
      const next = await api<UpdateInfo>("/api/system/update?refresh=1");
      if (next.check_error) toast.error("没查到新版，原因见「版本更新」");
      else toast.success(next.has_update ? `有新版 ${next.latest?.tag}` : "已是最新");
      reload();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(null); }
  };

  const upgradeMaster = async () => {
    if (!latest) return;
    if (!(await confirm({
      title: `更新到 ${latest.tag}？`,
      description: "面板会重启，这个页面会断一会儿，然后自动恢复。面板这台机器上的转发不会断。\n中转机默认会自动跟着更新，转发也不断；只有没装 systemd 的中转机（如 Alpine）会断几秒。",
      confirmText: "更新",
    }))) return;
    setBusy("master");
    try {
      await api("/api/system/update", { body: { version: latest.tag } });
      setUpgradingFrom(data.current);
      reload();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(null); }
  };

  const upgradeNodes = async (body: { ids?: number[]; all?: boolean; cancel?: boolean }, key: string, title = "") => {
    if (!body.cancel && !(await confirm({
      title,
      description: "转发一般不会断；只有没装 systemd 的中转机（如 Alpine）会断几秒。",
      confirmText: "更新",
    }))) return;
    setBusy(key);
    try {
      const r = await api<{ queued: number; skipped: number }>("/api/nodes/upgrade", { body });
      if (body.cancel) toast.success("已取消", { description: "版本比面板低的中转机，默认还会自动更新。" });
      else if (r.queued) toast.success(`已通知 ${r.queued} 台中转机更新${r.skipped ? `，跳过 ${r.skipped} 台` : ""}`);
      else toast.message("没有需要更新的中转机");
      reload();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(null); }
  };

  const title = working ? `正在更新${data.status.target ? `到 ${data.status.target}` : ""}`
    : data.has_update && latest ? `有新版 ${latest.tag}`
    : latest && !data.check_error ? `已是最新 ${data.current}`
    : `当前版本 ${data.current}`;
  const Icon = working ? Loader2 : data.has_update ? ArrowUpCircle : CheckCircle2;

  return (
    <Card>
      <div className="space-y-4 p-5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <Icon className={cn("hidden h-5 w-5 shrink-0 sm:block", working ? "block animate-spin text-primary" : data.has_update ? "text-primary" : latest && !data.check_error ? "text-success" : "text-muted-foreground")} />
          <div className="min-w-0 flex-1">
            <h2 className="text-[13px] text-muted-foreground">版本更新</h2>
            <p className="mt-0.5 text-[15px] font-semibold">{title}</p>
            {working
              ? <p className="mt-1 text-[13px] text-muted-foreground">{error ? "面板正在重启，页面会自动恢复。" : "下载完会自动重启面板，页面会断一会儿。"}</p>
              : data.has_update && <p className="mt-1 text-[13px] text-muted-foreground">当前 {data.current}</p>}
          </div>
          {!working && <div className="flex items-center gap-2">
            <Button size="sm" variant={data.has_update ? "ghost" : "outline"} disabled={busy !== null} onClick={check}>
              {busy === "check" ? <Loader2 className="animate-spin" /> : <RefreshCw />}检查更新
            </Button>
            {data.has_update && data.self_update && (
              <Button disabled={busy !== null} onClick={upgradeMaster}>
                {busy === "master" && <Loader2 className="animate-spin" />}更新
              </Button>
            )}
          </div>}
        </div>

        {data.check_error && !working && <p role="alert" className="break-words text-[13px] text-warning">没查到新版：{data.check_error}。确认面板这台机器能访问 GitHub，再点「检查更新」。</p>}
        {data.status.phase === "failed" && !working && <p role="alert" className="break-words text-[13px] text-destructive">上次更新失败：{data.status.message}{data.has_update && data.self_update && "。可以再点一次「更新」。"}</p>}
        {data.has_update && !data.self_update && (
          <div className="space-y-2 text-[13px]">
            <p className="text-warning">不能在这里更新：{data.self_update_reason}</p>
            {docker && <CodeBlock code="docker compose pull && docker compose up -d" />}
          </div>
        )}

        {latest && (
          <details className="text-[13px]">
            <summary className="w-fit cursor-pointer select-none text-muted-foreground hover:text-foreground">{latest.tag} 更新内容</summary>
            <div className="mt-2 rounded-lg bg-muted/40 p-4">
              {latest.notes && <pre className="mb-3 max-h-56 overflow-auto whitespace-pre-wrap break-words font-sans leading-relaxed">{latest.notes}</pre>}
              <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <a href={latest.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">在 GitHub 查看<ExternalLink className="h-3 w-3" /></a>
                <span className="break-all">来自 {data.repo}</span>
                {data.checked_at && <span>{fmtRelative(data.checked_at)}检查</span>}
              </p>
            </div>
          </details>
        )}

        {data.nodes.length > 0 && (
          <Advanced title="中转机版本" icon={Server} forceOpen={failed || manual} defaultOpen={failed || manual}
            summary={<span className={failed ? "text-destructive" : manual ? "text-warning" : undefined}>{nodesSummary(kinds)}</span>}>
            {(failed || manual || upgradable.length > 0) && (
              <div className="mb-2 flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 basis-60 space-y-1 text-[13px] text-muted-foreground">
                  {failed && <p>失败的约 10 分钟后自动重试。一直不行，就到<a href="#/nodes" className="text-primary hover:underline">「中转机」</a>复制安装命令，在那台机器上重新运行。</p>}
                  {manual && <p>要手动更新的，到<a href="#/nodes" className="text-primary hover:underline">「中转机」</a>复制安装命令，在那台机器上重新运行一次。</p>}
                  {!failed && !manual && <p>{data.has_update ? "面板更新后，中转机默认会自动跟着更新。" : "中转机默认会自动更新到面板的版本。"}</p>}
                </div>
                {upgradable.length > 0 && (
                  <Button size="sm" variant="outline" disabled={busy !== null || working} onClick={() => upgradeNodes({ all: true }, "all", `更新 ${upgradable.length} 台中转机到 ${latest?.tag}？`)}>
                    {busy === "all" && <Loader2 className="animate-spin" />}全部更新（{upgradable.length}）
                  </Button>
                )}
              </div>
            )}
            <ul className="divide-y">
              {data.nodes.map((n, i) => (
                <li key={n.id} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 py-2 text-[13px]">
                  <div className="flex min-w-0 flex-1 items-center gap-3 sm:max-w-[45%] sm:flex-none">
                    <StatusDot tone={n.online ? "success" : "secondary"} />
                    <span className="min-w-0 truncate font-medium">{n.name}</span>
                    <span className="text-xs text-muted-foreground">{n.version || "-"}{!n.online && "，离线"}</span>
                  </div>
                  {/* 窄屏下状态文字单独占一行，避免被名称和按钮挤成竖排 */}
                  <span className={cn("order-last min-w-0 basis-full break-words pl-5 sm:order-none sm:flex-1 sm:basis-0 sm:pl-0", kindClass[kinds[i]])}>{nodeText(n, kinds[i])}</span>
                  {n.upgrade_to ? (
                    <Button size="xs" variant="ghost" aria-label={`取消更新 ${n.name}`} disabled={busy !== null} onClick={() => upgradeNodes({ ids: [n.id], cancel: true }, `n${n.id}`)}>
                      {busy === `n${n.id}` ? <Loader2 className="animate-spin" /> : <X />}取消
                    </Button>
                  ) : n.outdated && n.supported ? (
                    <Button size="xs" variant="outline" aria-label={`更新 ${n.name}`} disabled={busy !== null || working} onClick={() => upgradeNodes({ ids: [n.id] }, `n${n.id}`, `更新「${n.name}」到 ${latest?.tag}？`)}>
                      {busy === `n${n.id}` && <Loader2 className="animate-spin" />}更新
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </Advanced>
        )}
      </div>
    </Card>
  );
}
