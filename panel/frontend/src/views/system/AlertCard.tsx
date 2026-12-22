import { useCallback, useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { BellRing, Loader2, Send } from "lucide-react";
import { api, errMsg, type AlertSettings } from "@/api";
import { cn, fmtRelative } from "@/lib/utils";
import { alertFormDirty, alertFormError, alertPayload, toAlertForm, type AlertForm } from "@/lib/alertForm";
import { usePolling } from "@/lib/usePolling";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { confirm } from "@/components/confirm";

function KindRow({ id, label, hint, checked, onChange, children }: { id: string; label: string; hint: string; checked: boolean; onChange: (v: boolean) => void; children?: ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-3">
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
      <div className="min-w-0 flex-1">
        <Label htmlFor={id} className="leading-5">{label}</Label>
        <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>
      </div>
      {children}
    </div>
  );
}

function Minutes({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <div className="flex shrink-0 items-center gap-1.5 text-[13px] text-muted-foreground">
      <Input aria-label={label} inputMode="numeric" className="h-8 w-14 text-center" value={value} onChange={(e) => onChange(e.target.value)} />分钟
    </div>
  );
}

export function AlertCard() {
  const request = useCallback((signal: AbortSignal) => api<AlertSettings>("/api/system/alerts", { signal }), []);
  const { data, error, reload } = usePolling(request, 30000);
  // null 表示没有未保存的修改，直接跟随服务端
  const [draft, setDraft] = useState<AlertForm | null>(null);
  const [busy, setBusy] = useState<"save" | "test" | "clear" | null>(null);

  useEffect(() => { if (data && draft && !alertFormDirty(draft, data)) setDraft(null); }, [data, draft]);

  if (!data) {
    return <Card className="mb-4 p-5 text-[13px] text-muted-foreground">{error ? `读取通知设置失败：${error}` : "正在读取通知设置…"}</Card>;
  }

  const form = draft ?? toAlertForm(data);
  const set = (patch: Partial<AlertForm>) => setDraft({ ...form, ...patch });
  const dirty = draft !== null && alertFormDirty(draft, data);
  const problem = dirty ? alertFormError(form, data) : null;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (problem) return;
    setBusy("save");
    try {
      const next = await api<AlertSettings>("/api/system/alerts", { method: "PUT", body: alertPayload(form) });
      setDraft(null);
      reload();
      toast.success(next.enabled ? "已保存，通知已开启" : "已保存，填好 Token 和 Chat ID 后才会发通知");
    } catch (err) { toast.error(errMsg(err)); } finally { setBusy(null); }
  };

  const test = async () => {
    setBusy("test");
    try { await api("/api/system/alerts/test", { method: "POST" }); toast.success("测试消息已发送，请到 Telegram 查看"); }
    catch (err) { toast.error(errMsg(err)); } finally { setBusy(null); }
  };

  const clear = async () => {
    if (!(await confirm({ title: "清除 Bot Token？", description: "清除后不再发送任何通知，其他设置保留。", confirmText: "清除" }))) return;
    setBusy("clear");
    try {
      await api("/api/system/alerts", { method: "PUT", body: { ...alertPayload(toAlertForm(data)), clear_token: true } });
      setDraft(null);
      reload();
      toast.success("已清除，通知已关闭");
    } catch (err) { toast.error(errMsg(err)); } finally { setBusy(null); }
  };

  return (
    <Card className="relative mb-4 overflow-hidden">
      <div className={cn("absolute inset-y-0 left-0 w-1", data.last_error ? "bg-destructive" : data.enabled ? "bg-success" : "bg-muted-foreground/40")} />
      <form onSubmit={save}>
        <div className="flex flex-wrap items-center gap-5 p-5 pl-6">
          <div className={cn("grid h-12 w-12 shrink-0 place-items-center rounded-xl", data.enabled ? "bg-success/10 text-success" : "bg-muted text-muted-foreground")}>
            <BellRing className="h-6 w-6" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-base font-semibold">Telegram 通知</span>
              {data.last_error ? <Badge variant="destructive">发送失败</Badge> : data.enabled ? <Badge variant="success">已开启</Badge> : <Badge variant="secondary">未开启</Badge>}
            </div>
            <p className="mt-1 text-[13px] text-muted-foreground">
              出问题发一条，恢复再发一条。
              {data.enabled && data.last_ok && !data.last_error && `最近一次通知：${fmtRelative(data.last_ok)}。`}
            </p>
            {data.last_error && <p className="mt-1 break-words text-[13px] text-destructive">{data.last_error}（会自动重试）</p>}
          </div>
        </div>

        <div className="grid gap-x-8 gap-y-5 border-t px-6 py-5 lg:grid-cols-2">
          <div className="space-y-4">
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label htmlFor="alert-token">Bot Token</Label>
                {data.token_set && <Button type="button" size="xs" variant="ghost" disabled={busy !== null} onClick={clear}>清除</Button>}
              </div>
              <Input id="alert-token" type="password" autoComplete="new-password" spellCheck={false} placeholder={data.token_set ? `已保存 ${data.token_hint}，留空不修改` : "123456789:AAE…"} value={form.token} onChange={(e) => set({ token: e.target.value })} />
              <p className="text-xs text-muted-foreground">在 @BotFather 创建机器人得到。只用来发消息，和其他软件共用同一个机器人也没关系。</p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="alert-chat">Chat ID</Label>
              <Input id="alert-chat" autoComplete="off" placeholder="123456789" value={form.chat_id} onChange={(e) => set({ chat_id: e.target.value })} />
              <p className="text-xs text-muted-foreground">你自己的数字 ID，可向 @userinfobot 查询。先给机器人发一条 /start，它才能给你发消息。</p>
            </div>
            <details className="text-[13px]">
              <summary className="cursor-pointer select-none text-muted-foreground">主控连不上 Telegram？</summary>
              <div className="mt-3 space-y-2">
                <Label htmlFor="alert-base">API 地址</Label>
                <Input id="alert-base" autoComplete="off" spellCheck={false} placeholder="https://api.telegram.org" value={form.api_base} onChange={(e) => set({ api_base: e.target.value })} />
                <p className="text-xs text-muted-foreground">可换成自己的反代地址；对方能看到 Token，只填自己信得过的。</p>
              </div>
            </details>
          </div>
          <div className="divide-y lg:-mt-3">
            <KindRow id="alert-node" label="中转节点掉线" hint="节点超过设定时间没有连上主控" checked={form.node} onChange={(v) => set({ node: v })}>
              <Minutes label="节点掉线多少分钟后通知" value={form.node_minutes} onChange={(v) => set({ node_minutes: v })} />
            </KindRow>
            <KindRow id="alert-probe" label="落地不通" hint="从中转测落地 TCP 端口，连续至少 3 次失败；仅 UDP 的规则不检查" checked={form.probe} onChange={(v) => set({ probe: v })}>
              <Minutes label="规则异常多少分钟后通知" value={form.rule_minutes} onChange={(v) => set({ rule_minutes: v })} />
            </KindRow>
            <KindRow id="alert-down" label="规则没在运行" hint="该运行的转发进程停了或反复崩溃，时间同「落地不通」" checked={form.down} onChange={(v) => set({ down: v })} />
            <KindRow id="alert-quota" label="流量配额用完" hint="规则因配额用完被自动停机" checked={form.quota} onChange={(v) => set({ quota: v })} />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t px-6 py-4">
          {problem && <p role="alert" className="mr-auto text-[13px] text-destructive">{problem}</p>}
          <Button type="button" variant="outline" disabled={!data.enabled || dirty || busy !== null} title={dirty || !data.enabled ? "先填好并保存" : undefined} onClick={test}>
            {busy === "test" ? <Loader2 className="animate-spin" /> : <Send />}发送测试消息
          </Button>
          <Button type="submit" disabled={!dirty || !!problem || busy !== null}>
            {busy === "save" && <Loader2 className="animate-spin" />}保存
          </Button>
        </div>
      </form>
    </Card>
  );
}
