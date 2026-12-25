import { useCallback, useState } from "react";
import { toast } from "sonner";
import { Loader2, Zap } from "lucide-react";
import { api, errMsg, type MachineInfo, type TuningStatus } from "@/api";
import { fmtBytes } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Meter, Skeleton } from "@/components/ui/misc";
import { ErrorBanner, Fold } from "@/components/common";
import { confirm } from "@/components/confirm";
import { AlertCard } from "@/views/system/AlertCard";
import { UpdateCard } from "@/views/system/UpdateCard";
import { KV, Panel, Toolbar } from "@/views/system/kit";

function HostPanel({ m, kernel }: { m: MachineInfo; kernel: string }) {
  const used = m.mem_total ? m.mem_total - (m.mem_avail || 0) : 0;
  const pct = m.mem_total ? (used / m.mem_total) * 100 : 0;
  return (
    <Panel title="主机" meta={<span className="font-mono text-[11.5px] text-muted-foreground">{m.hostname || "-"}</span>}>
      <dl className="grid py-1 sm:grid-cols-2">
        <KV k="CPU"><span className="font-mono">{m.cpu_cores ? `${m.cpu_cores} 核` : "-"}</span></KV>
        <KV k="负载"><span className="font-mono">{m.load_avg || "-"}</span></KV>
        <KV k="OS">{m.os || "-"}</KV>
        <KV k="内核"><span className="break-all font-mono">{kernel || m.kernel || "-"}</span></KV>
        <KV k="内存" className="sm:col-span-2">
          <span className="flex items-center gap-3 font-mono"><span className="whitespace-nowrap">{fmtBytes(used)} / {fmtBytes(m.mem_total)}</span><Meter value={pct} className="h-1" /><span>{pct.toFixed(0)}%</span></span>
        </KV>
      </dl>
    </Panel>
  );
}

function TuningPanel({ t, reload }: { t: TuningStatus; reload: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const applyBBR = async () => {
    setBusy("bbr");
    try { await api("/api/system/bbr", { method: "POST" }); toast.success("BBR + fq 已应用"); reload(); }
    catch (e) { toast.error(errMsg(e)); } finally { setBusy(null); }
  };
  const applyProfile = async (name: string, label: string) => {
    if (!(await confirm({ title: `应用「${label}」调优档位？`, description: `写入 ${t.config_file} 并通过 sysctl 立即生效，同时启用 BBR + fq。${t.file_exists && !t.file_managed ? "\n当前文件不是面板创建的，会被覆盖。" : ""}`, confirmText: "应用" }))) return;
    setBusy(name);
    try {
      await api("/api/system/tuning", { body: { profile: name, bbr: true } });
      toast.success(`已应用「${label}」调优`); reload();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(null); }
  };
  return (
    <Panel
      title="TCP 调优"
      meta={t.bbr_active ? <Badge variant="success" className="py-0">BBR 已生效</Badge> : t.bbr_supported ? <Badge variant="warning" className="py-0">BBR 未启用</Badge> : <Badge variant="destructive" className="py-0">内核无 bbr 模块</Badge>}
      actions={
        <Button size="xs" className="h-6 shadow-none" disabled={!t.bbr_supported || busy !== null} variant={t.bbr_active ? "outline" : "default"} onClick={applyBBR}>
          {busy === "bbr" ? <Loader2 className="animate-spin" /> : <Zap />}{t.bbr_active ? "重新应用 BBR + fq" : "启用 BBR + fq"}
        </Button>
      }
    >
      <dl className="grid py-1 sm:grid-cols-2">
        <KV k="拥塞算法"><span className="font-mono">{t.congestion_control || "-"}</span></KV>
        <KV k="qdisc"><span className="font-mono">{t.qdisc || "-"}</span></KV>
        <KV k="可用算法"><span className="font-mono">{t.available_cc?.join(" ") || "-"}</span></KV>
        <KV k="内核"><span className="break-all font-mono">{t.kernel || "-"}</span></KV>
        <KV k="配置文件" className="sm:col-span-2"><span className="break-all font-mono">{t.config_file}</span></KV>
        <KV k="托管状态" className="sm:col-span-2">{!t.file_exists ? "文件不存在" : t.file_managed ? <span className="text-success">面板托管</span> : <span className="text-warning">外部文件，应用档位会覆盖</span>}</KV>
      </dl>
      <div className="divide-y border-t">
        {t.profiles?.map((p) => (
          <div key={p.name} className="flex min-h-9 items-center gap-3 px-3 py-1 text-xs hover:bg-muted/40">
            <span className="w-[108px] shrink-0"><span className="font-medium">{p.label}</span> <span className="font-mono text-[11px] text-muted-foreground">{p.name}</span></span>
            <span className="min-w-0 flex-1 text-muted-foreground">{p.desc}{p.name === "standard" && <span className="ml-1.5 text-primary">默认推荐</span>}</span>
            <Button size="xs" variant="outline" className="h-6 shadow-none max-sm:h-8" aria-label={`应用${p.label}档位`} disabled={busy !== null} onClick={() => applyProfile(p.name, p.label)}>
              {busy === p.name && <Loader2 className="animate-spin" />}应用
            </Button>
          </div>
        ))}
      </div>
    </Panel>
  );
}

export function System() {
  const [adv, setAdv] = useState(false);
  const request = useCallback((signal: AbortSignal) => api<{ tuning: TuningStatus; machine: MachineInfo }>("/api/system", { signal }), []);
  const { data, error, reload } = usePolling(request, 15000);
  return (
    <div>
      <Toolbar title="系统调优" />
      <ErrorBanner message={error} />
      <div className="grid items-start gap-3 xl:grid-cols-2">
        <UpdateCard />
        <AlertCard />
      </div>
      <Fold className="mt-2" open={adv} onOpenChange={setAdv} note={!adv && data && !data.tuning.bbr_active ? "BBR 未启用" : undefined}>
        <div className="mt-1 grid items-start gap-3 xl:grid-cols-2">
          {data ? <><TuningPanel t={data.tuning} reload={reload} /><HostPanel m={data.machine} kernel={data.tuning.kernel} /></> : !error && <Skeleton className="h-60" />}
        </div>
      </Fold>
    </div>
  );
}
