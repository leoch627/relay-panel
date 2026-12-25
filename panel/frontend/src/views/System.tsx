import { useCallback, useState } from "react";
import { toast } from "sonner";
import { AlertCircle, Loader2, Zap } from "lucide-react";
import { api, errMsg, type MachineInfo, type TuningStatus } from "@/api";
import { cn, fmtBytes } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/common";
import { Advanced } from "@/components/form";
import { confirm } from "@/components/confirm";
import { AlertCard } from "@/views/system/AlertCard";
import { UpdateCard } from "@/views/system/UpdateCard";

// 后端的说明是写给懂内核参数的人看的，这里换成白话；认不出的档位仍显示后端原文
const PROFILE_TEXT: Record<string, { label: string; desc: string }> = {
  conservative: { label: "省内存", desc: "内存不到 1 GB 的小机器用这个" },
  standard: { label: "标准（推荐）", desc: "大多数机器用这个" },
  aggressive: { label: "大带宽", desc: "内存和带宽都很充足时再用，更占内存" },
};
const profileText = (p: { name: string; label: string; desc: string }) => PROFILE_TEXT[p.name] ?? p;

function AccelCard({ tuning: t, reload }: { tuning: TuningStatus; reload: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const foreign = t.file_exists && !t.file_managed;

  const run = async (key: string, request: () => Promise<unknown>) => {
    setBusy(key);
    setFailure(null);
    try { await request(); toast.success("网络加速已开启"); reload(); }
    catch (e) { setFailure(errMsg(e)); } finally { setBusy(null); }
  };
  const applyProfile = async (name: string, label: string) => {
    if (!(await confirm({
      title: name === "standard" && !t.bbr_active ? "开启网络加速？" : `换成「${label}」？`,
      description: `马上生效，重启机器后也保留，转发不会断。${foreign ? `\n注意：${t.config_file} 不是面板创建的，里面原有的设置会被覆盖。` : ""}`,
      confirmText: foreign ? "覆盖并开启" : t.bbr_active ? "应用" : "开启",
      destructive: foreign,
    }))) return;
    await run(name, () => api("/api/system/tuning", { body: { profile: name, bbr: true } }));
  };

  return (
    <Card className="space-y-4 p-5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <Zap className={cn("hidden h-5 w-5 shrink-0 sm:block", t.bbr_active ? "text-success" : "text-muted-foreground")} />
        <div className="min-w-0 basis-full sm:flex-1 sm:basis-0">
          <h2 className="text-[15px] font-semibold">网络加速</h2>
          <p className="mt-1 text-[13px] text-muted-foreground">
            <span className={t.bbr_active ? "text-success" : "text-foreground"}>{t.bbr_active ? "已开启" : "未开启"}</span>。只对面板这台机器生效，中转机要在各自机器上开，用安装命令装的一般已自动开启。
          </p>
        </div>
        {!t.bbr_active && (
          <Button className="w-full sm:w-auto" disabled={busy !== null} onClick={() => applyProfile("standard", profileText({ name: "standard", label: "", desc: "" }).label)}>
            {busy === "standard" ? <Loader2 className="animate-spin" /> : <Zap />}一键开启（推荐）
          </Button>
        )}
      </div>

      {failure && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/5 px-3 py-2.5 text-[13px]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
          <div className="min-w-0 break-words">
            <p className="text-destructive">没有成功：{failure}</p>
            <p className="mt-0.5 text-muted-foreground">{/BBR/.test(failure) ? "这台机器的系统内核不支持，换 4.9 以上内核才能用；不开也不影响转发。" : "设置可能只生效了一部分，到「高级」看当前参数，再试一次。"}</p>
          </div>
        </div>
      )}

      <Advanced summary={foreign ? <span className="text-warning">有一份不是面板创建的加速设置，应用档位会覆盖它</span> : "换档位、看当前参数，一般不用改"}>
        <div className="space-y-5 text-[13px]">
          <div>
            <h3 className="font-medium">换一个档位</h3>
            <p className="mt-0.5 text-xs text-muted-foreground">面板看不出现在用的是哪一档，重新应用一次就行。</p>
            <ul className="mt-2 divide-y">
              {t.profiles?.map((p) => {
                const text = profileText(p);
                return (
                  <li key={p.name} className="flex items-center gap-3 py-2.5">
                    <div className="min-w-0 flex-1"><div className="font-medium">{text.label}</div><div className="text-xs text-muted-foreground">{text.desc}</div></div>
                    <Button size="sm" variant="outline" aria-label={`应用${text.label}`} disabled={busy !== null} onClick={() => applyProfile(p.name, text.label)}>
                      {busy === p.name && <Loader2 className="animate-spin" />}应用
                    </Button>
                  </li>
                );
              })}
              <li className="flex items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1"><div className="font-medium">只开 BBR</div><div className="text-xs text-muted-foreground">BBR 是一种让跨境线路更快的算法。只临时打开，不改其他参数，重启机器后可能失效</div></div>
                <Button size="sm" variant="outline" aria-label="只开 BBR" disabled={busy !== null} onClick={() => run("bbr", () => api("/api/system/bbr", { method: "POST" }))}>
                  {busy === "bbr" && <Loader2 className="animate-spin" />}{t.bbr_active ? "重新应用" : "打开"}
                </Button>
              </li>
            </ul>
          </div>
          <div>
            <h3 className="font-medium">当前参数</h3>
            <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs [&_dd]:break-all [&_dd]:font-mono [&_dt]:text-muted-foreground">
              <dt>加速算法</dt><dd>{t.congestion_control || "-"}</dd>
              <dt>可用算法</dt><dd>{t.available_cc?.join("、") || "-"}</dd>
              <dt>发包队列</dt><dd>{t.qdisc || "-"}</dd>
              <dt>系统内核</dt><dd>{t.kernel || "-"}</dd>
              <dt>设置文件</dt><dd>{t.config_file}<span className="ml-2 font-sans text-muted-foreground">{foreign ? "不是面板创建的" : t.file_exists ? "由面板管理" : "还没创建"}</span></dd>
            </dl>
          </div>
        </div>
      </Advanced>
    </Card>
  );
}

function machineLine(m: MachineInfo): string {
  const used = m.mem_total ? m.mem_total - (m.mem_avail || 0) : 0;
  return [m.hostname, m.os, m.cpu_cores && `${m.cpu_cores} 核`, m.load_avg && `负载 ${m.load_avg}`, m.mem_total && `内存 ${fmtBytes(used)} / ${fmtBytes(m.mem_total)}`].filter(Boolean).join(" · ");
}

export function System() {
  const request = useCallback((signal: AbortSignal) => api<{ tuning: TuningStatus; machine: MachineInfo }>("/api/system", { signal }), []);
  const { data, error, reload } = usePolling(request, 15000);
  return (
    <div>
      <PageHeader title="设置" />
      <div className="space-y-4">
        <UpdateCard />
        <AlertCard />
        {data ? <AccelCard tuning={data.tuning} reload={reload} />
          : <Card className="p-5 text-[13px] text-muted-foreground">{error ? `读取网络加速状态失败：${error}，稍后自动重试` : "正在读取网络加速状态…"}</Card>}
      </div>
      {data && <p className="mt-4 break-words px-1 text-xs text-muted-foreground">面板这台机器：{machineLine(data.machine)}</p>}
    </div>
  );
}
