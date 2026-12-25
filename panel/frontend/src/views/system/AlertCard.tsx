import { useCallback, useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Loader2, Send } from "lucide-react";
import { api, errMsg, type AlertSettings } from "@/api";
import { escTime, fmtRelative } from "@/lib/utils";
import { alertFormDirty, alertFormError, alertPayload, toAlertForm, type AlertForm } from "@/lib/alertForm";
import { usePolling } from "@/lib/usePolling";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Fold } from "@/components/common";
import { confirm } from "@/components/confirm";
import { Panel, RawError } from "@/views/system/kit";

function KindRow({ id, label, title, checked, onChange, children }: { id: string; label: string; title?: string; checked: boolean; onChange: (v: boolean) => void; children?: ReactNode }) {
  return (
    <div className="flex min-h-8 items-center gap-2 px-3 py-0.5 text-xs">
      <Switch id={id} checked={checked} onCheckedChange={onChange} className="origin-left scale-[.8]" />
      <Label htmlFor={id} title={title} className="min-w-0 flex-1 text-xs font-normal">{label}</Label>
      {children}
    </div>
  );
}

function Minutes({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
      ≥<Input aria-label={label} inputMode="numeric" className="tabular h-6 w-11 px-1 text-center font-mono text-xs shadow-none max-sm:h-8" value={value} onChange={(e) => onChange(e.target.value)} />min
    </span>
  );
}

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-9 items-center gap-3 px-3 py-0.5">
      <Label htmlFor={id} className="w-[72px] shrink-0 text-xs font-normal text-muted-foreground">{label}</Label>
      {children}
    </div>
  );
}

const inputClass = "h-7 px-2 font-mono text-xs shadow-none max-sm:h-8";

export function AlertCard() {
  const request = useCallback((signal: AbortSignal) => api<AlertSettings>("/api/system/alerts", { signal }), []);
  const { data, error, reload } = usePolling(request, 30000);
  // null 表示没有未保存的修改，直接跟随服务端
  const [adv, setAdv] = useState(false);
  const [draft, setDraft] = useState<AlertForm | null>(null);
  const [busy, setBusy] = useState<"save" | "test" | "clear" | null>(null);

  useEffect(() => { if (data && draft && !alertFormDirty(draft, data)) setDraft(null); }, [data, draft]);

  if (!data) {
    return <Panel title="Telegram 告警"><div className="px-3 py-2 text-xs">{error ? <RawError text={error} /> : <span className="text-muted-foreground">加载中</span>}</div></Panel>;
  }

  const form = draft ?? toAlertForm(data);
  const set = (patch: Partial<AlertForm>) => setDraft({ ...form, ...patch });
  const customBase = !!form.api_base && form.api_base.replace(/\/+$/, "") !== "https://api.telegram.org";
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
      toast.success(next.enabled ? "已保存，告警已启用" : "已保存，缺 Token 或 Chat ID，告警未启用");
    } catch (err) { toast.error(errMsg(err)); } finally { setBusy(null); }
  };

  const test = async () => {
    setBusy("test");
    try { await api("/api/system/alerts/test", { method: "POST" }); toast.success("测试消息已发送"); }
    catch (err) { toast.error(errMsg(err)); } finally { setBusy(null); }
  };

  const clear = async () => {
    if (!(await confirm({ title: "清除 Bot Token？", description: "停止发送告警，其他设置保留。", confirmText: "清除" }))) return;
    setBusy("clear");
    try {
      await api("/api/system/alerts", { method: "PUT", body: { ...alertPayload(toAlertForm(data)), clear_token: true } });
      setDraft(null);
      reload();
      toast.success("Token 已清除，告警已停用");
    } catch (err) { toast.error(errMsg(err)); } finally { setBusy(null); }
  };

  return (
    <form onSubmit={save} onKeyDown={(e) => { if (e.key === "Escape" && dirty) setDraft(null); }}>
      <Panel
        title="Telegram 告警"
        meta={<>
          {data.last_error ? <Badge variant="destructive" className="py-0">发送失败</Badge> : data.enabled ? <Badge variant="success" className="py-0">已启用</Badge> : <Badge variant="secondary" className="py-0">未启用</Badge>}
          {data.last_ok && <span className="tabular text-[11.5px] text-muted-foreground" title={escTime(data.last_ok)}>最近发送 {fmtRelative(data.last_ok)}</span>}
        </>}
        actions={<>
          {dirty && <Button type="button" size="xs" variant="ghost" className="h-6" disabled={busy !== null} onClick={() => setDraft(null)}>还原</Button>}
          <Button type="button" size="xs" variant="outline" className="h-6 shadow-none" disabled={!data.enabled || dirty || busy !== null} title={dirty || !data.enabled ? "需先保存 Token 和 Chat ID" : undefined} onClick={test}>
            {busy === "test" ? <Loader2 className="animate-spin" /> : <Send />}测试
          </Button>
          <Button type="submit" size="xs" className="h-6 shadow-none" disabled={!dirty || !!problem || busy !== null}>
            {busy === "save" && <Loader2 className="animate-spin" />}保存
          </Button>
        </>}
      >
        {data.last_error && <div className="border-b px-3 py-1.5"><RawError text={data.last_error} /></div>}
        {problem && <p role="alert" className="border-b px-3 py-1.5 text-xs text-destructive">{problem}</p>}
        <div className="grid divide-y sm:grid-cols-2 sm:divide-x sm:divide-y-0">
          <div className="py-1">
            <Field id="alert-token" label="Bot Token">
              <Input id="alert-token" type="password" autoComplete="new-password" spellCheck={false} className={inputClass} placeholder={data.token_set ? `${data.token_hint} 已保存` : "123456789:AAE…"} value={form.token} onChange={(e) => set({ token: e.target.value })} />
              {data.token_set && <Button type="button" size="xs" variant="outline" className="-ml-1 h-7 shadow-none" disabled={busy !== null} onClick={clear}>清除</Button>}
            </Field>
            <Field id="alert-chat" label="Chat ID">
              <Input id="alert-chat" autoComplete="off" className={inputClass} placeholder="123456789 / @channel" value={form.chat_id} onChange={(e) => set({ chat_id: e.target.value })} />
            </Field>
            <Fold className="px-3" open={adv} onOpenChange={setAdv} note={!adv && customBase ? form.api_base : undefined}>
              <div className="-mx-3">
            <Field id="alert-base" label="API base">
              <Input id="alert-base" autoComplete="off" spellCheck={false} className={inputClass} placeholder="https://api.telegram.org" value={form.api_base} onChange={(e) => set({ api_base: e.target.value })} />
            </Field>
              </div>
            </Fold>
          </div>
          <div className="py-1">
            <KindRow id="alert-node" label="节点离线" checked={form.node} onChange={(v) => set({ node: v })}>
              <Minutes label="节点离线阈值（分钟）" value={form.node_minutes} onChange={(v) => set({ node_minutes: v })} />
            </KindRow>
            <KindRow id="alert-probe" label="目标 TCP 探测失败" title="连续至少 3 次失败；仅 UDP 的规则不探测" checked={form.probe} onChange={(v) => set({ probe: v })}>
              <Minutes label="规则异常阈值（分钟）" value={form.rule_minutes} onChange={(v) => set({ rule_minutes: v })} />
            </KindRow>
            <KindRow id="alert-down" label="实例异常退出" title="实例停止或反复重启，阈值与探测失败共用" checked={form.down} onChange={(v) => set({ down: v })}>
              <span className="tabular pr-0.5 text-muted-foreground">≥ {form.rule_minutes || "-"} min</span>
            </KindRow>
            <KindRow id="alert-quota" label="配额耗尽停机" checked={form.quota} onChange={(v) => set({ quota: v })} />
          </div>
        </div>
      </Panel>
    </form>
  );
}
