import { useCallback, useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { AlertCircle, BellRing, ExternalLink, Loader2, Send } from "lucide-react";
import { api, errMsg, type AlertSettings } from "@/api";
import { cn, fmtRelative } from "@/lib/utils";
import { alertFieldErrors, alertFormDirty, alertNeedsToken, alertPayload, alertSendAdvice, alertSetupErrors, toAlertForm, type AlertForm } from "@/lib/alertForm";
import { usePolling } from "@/lib/usePolling";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Advanced, Field, SwitchRow } from "@/components/form";
import { confirm } from "@/components/confirm";

const DEFAULT_BASE = "https://api.telegram.org";

function TgLink({ name }: { name: string }) {
  return (
    <a href={`https://t.me/${name}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-primary hover:underline">
      @{name}<ExternalLink className="h-3 w-3" />
    </a>
  );
}

function Step({ n, title, children }: { n: number; title: ReactNode; children?: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-primary/10 text-xs font-semibold text-primary">{n}</span>
      <div className="min-w-0 flex-1 space-y-2 pt-0.5 text-[13px]">
        <div className="font-medium leading-5">{title}</div>
        {children}
      </div>
    </li>
  );
}

function FieldError({ id, children }: { id: string; children?: string }) {
  return children ? <p id={id} role="alert" className="text-xs text-destructive">{children}</p> : null;
}

export function AlertCard() {
  const request = useCallback((signal: AbortSignal) => api<AlertSettings>("/api/system/alerts", { signal }), []);
  const { data, error, reload } = usePolling(request, 30000);
  // 保存后立即用返回值显示，不等下一次刷新
  const [fresh, setFresh] = useState<AlertSettings | null>(null);
  // null 表示没有未保存的修改，直接跟随服务端
  const [draft, setDraft] = useState<AlertForm | null>(null);
  const [busy, setBusy] = useState<"save" | "test" | "clear" | null>(null);
  const [editing, setEditing] = useState(false);
  const [tried, setTried] = useState(false);
  const [problem, setProblem] = useState<{ title: string; advice?: string } | null>(null);

  useEffect(() => { setFresh(null); }, [data]);
  const s = fresh ?? data;
  useEffect(() => { if (s && draft && !alertFormDirty(draft, s)) setDraft(null); }, [s, draft]);

  if (!s) {
    return <Card className="p-5 text-[13px] text-muted-foreground">{error ? `读取通知设置失败：${error}，稍后自动重试` : "正在读取通知设置…"}</Card>;
  }

  const form = draft ?? toAlertForm(s);
  const set = (patch: Partial<AlertForm>) => setDraft({ ...form, ...patch });
  const dirty = draft !== null && alertFormDirty(draft, s);
  const errors = tried ? alertSetupErrors(form, s) : dirty ? alertFieldErrors(form, s) : {};
  // 换 API 地址必须重填 Token，这时把输入框直接亮出来
  const showAccount = editing || (s.token_set && alertNeedsToken(form, s)) || !!form.token;
  const advancedError = !!errors.minutes;

  const stopEditing = () => { setDraft(null); setEditing(false); setTried(false); setProblem(null); };

  const sendTest = async () => {
    setBusy("test");
    setProblem(null);
    try {
      await api("/api/system/alerts/test", { method: "POST" });
      toast.success("测试消息已发出，去 Telegram 看看");
    } catch (err) {
      const reason = errMsg(err).replace(/^发送失败：/, "");
      setProblem({ title: `测试消息没发出去：${reason}`, advice: alertSendAdvice(reason) });
    } finally { setBusy(null); }
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setTried(true);
    if (Object.keys(alertSetupErrors(form, s)).length) return;
    // 只改开关时不必打扰；换了机器人或收件人才需要重新验证
    const verify = !s.enabled || !!form.token.trim() || form.chat_id.trim() !== s.chat_id;
    setBusy("save");
    setProblem(null);
    try {
      const next = await api<AlertSettings>("/api/system/alerts", { method: "PUT", body: alertPayload(form) });
      setFresh(next);
      setDraft(null);
      setEditing(false);
      setTried(false);
      reload();
      toast.success("已保存");
      if (verify && next.enabled) await sendTest();
    } catch (err) {
      setProblem({ title: `没有保存：${errMsg(err)}` });
    } finally { setBusy(null); }
  };

  const clear = async () => {
    if (!(await confirm({ title: "关闭通知？", description: "会清除已保存的 Token，之后出问题不再通知你，转发不受影响。\n重新开启时要再填一次 Token，其他设置会保留。", confirmText: "关闭通知" }))) return;
    setBusy("clear");
    setProblem(null);
    try {
      const next = await api<AlertSettings>("/api/system/alerts", { method: "PUT", body: { ...alertPayload(toAlertForm(s)), clear_token: true } });
      setFresh(next);
      stopEditing();
      reload();
      toast.success("通知已关闭");
    } catch (err) { setProblem({ title: `没有关闭：${errMsg(err)}` }); } finally { setBusy(null); }
  };

  const tokenInput = (
    <>
      <Input id="alert-token" aria-label="机器人 Token" type="password" autoComplete="new-password" spellCheck={false} aria-invalid={!!errors.token} aria-describedby="alert-token-error"
        placeholder={s.token_set ? `已保存 ${s.token_hint}，不换就留空` : "123456789:AAE…"} value={form.token} onChange={(e) => set({ token: e.target.value })} />
      <FieldError id="alert-token-error">{errors.token}</FieldError>
    </>
  );
  const chatInput = (
    <>
      <Input id="alert-chat" aria-label="Chat ID" autoComplete="off" aria-invalid={!!errors.chat_id} aria-describedby="alert-chat-error" placeholder="123456789" value={form.chat_id} onChange={(e) => set({ chat_id: e.target.value })} />
      <FieldError id="alert-chat-error">{errors.chat_id}</FieldError>
    </>
  );
  const baseField = (
    <Field label="Telegram API 地址" htmlFor="alert-base" hint="面板连不上 Telegram 时换成中转地址，对方能看到 Token，只填信得过的。">
      <Input id="alert-base" autoComplete="off" spellCheck={false} placeholder={DEFAULT_BASE} value={form.api_base} onChange={(e) => set({ api_base: e.target.value })} />
    </Field>
  );
  const minutes = (id: string, label: string, key: "node_minutes" | "rule_minutes") => (
    <Field label={label} htmlFor={id}>
      <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
        <Input id={id} inputMode="numeric" className="w-20 text-center" aria-invalid={advancedError} value={form[key]} onChange={(e) => set({ [key]: e.target.value })} />分钟后通知
      </div>
    </Field>
  );
  const customBase = s.api_base !== DEFAULT_BASE;
  const problemBox = problem && (
    <div role="alert" className="flex items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/5 px-3 py-2.5 text-[13px]">
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
      <div className="min-w-0 break-words"><p className="text-destructive">{problem.title}</p>{problem.advice && <p className="mt-0.5 text-muted-foreground">{problem.advice}</p>}</div>
    </div>
  );

  if (!s.enabled) {
    return (
      <Card>
        <form onSubmit={save} className="space-y-5 p-5">
          <div>
            <h2 className="text-[15px] font-semibold">出问题时用 Telegram 通知我</h2>
            <p className="mt-1 text-[13px] text-muted-foreground">未开启。三步就好，出问题和恢复时各发一条。</p>
          </div>
          <ol className="max-w-xl space-y-5">
            <Step n={1} title={<>打开 <TgLink name="BotFather" />，发送 /newbot 创建机器人，把 Token 粘贴到这里</>}>{tokenInput}</Step>
            <Step n={2} title="在 Telegram 里打开你的机器人，给它发一句 /start" />
            <Step n={3} title={<>向 <TgLink name="userinfobot" /> 查询你的数字 ID，填到这里</>}>{chatInput}</Step>
          </ol>
          <Advanced className="max-w-xl" summary={customBase ? "改过 API 地址" : "面板连不上 Telegram 时才用改"}>{baseField}</Advanced>
          {problemBox}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" className="w-full sm:w-auto" disabled={busy !== null}>
              {busy === "save" || busy === "test" ? <Loader2 className="animate-spin" /> : <Send />}保存并发测试消息
            </Button>
            {s.token_set && <Button type="button" variant="ghost" disabled={busy !== null} onClick={clear}>清除已保存的 Token</Button>}
          </div>
        </form>
      </Card>
    );
  }

  const customMinutes = s.node_minutes !== 3 || s.rule_minutes !== 5;
  const kindsOff = [form.node, form.probe, form.down, form.quota].filter((v) => !v).length;
  return (
    <Card>
      <form onSubmit={save}>
        <div className="space-y-4 p-5">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
            <BellRing className={cn("hidden h-5 w-5 shrink-0 sm:block", s.last_error ? "text-destructive" : "text-success")} />
            <div className="min-w-0 basis-full sm:flex-1 sm:basis-0">
              <h2 className="text-[15px] font-semibold">出问题时用 Telegram 通知我</h2>
              <p className="mt-1 break-words text-[13px] text-muted-foreground">
                <span className={s.last_error ? "text-destructive" : "text-success"}>{s.last_error ? "发送失败" : "已开启"}</span>，发给 {s.chat_id}
                {s.last_ok && !s.last_error && `，上次通知 ${fmtRelative(s.last_ok)}`}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" disabled={dirty || busy !== null} title={dirty ? "先保存改动" : undefined} onClick={sendTest}>
                {busy === "test" ? <Loader2 className="animate-spin" /> : <Send />}发测试消息
              </Button>
              <Button type="button" size="sm" variant="outline" aria-expanded={showAccount} disabled={busy !== null} onClick={() => (showAccount ? stopEditing() : setEditing(true))}>{showAccount ? "取消修改" : "修改"}</Button>
              <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={clear}>关闭通知</Button>
            </div>
          </div>
          {problemBox}
          {s.last_error && !problem && <p role="alert" className="break-words text-[13px] text-destructive">{s.last_error}，会自动重试。{alertSendAdvice(s.last_error)}</p>}
          {showAccount && (
            <div className="grid gap-4 rounded-lg bg-muted/40 p-4 sm:grid-cols-2">
              <Field label="机器人 Token" htmlFor="alert-token" hint={<>在 <TgLink name="BotFather" /> 里查看</>}>{tokenInput}</Field>
              <Field label="发给谁（Chat ID）" htmlFor="alert-chat" hint={<>向 <TgLink name="userinfobot" /> 查询，新收件人要先给机器人发 /start</>}>{chatInput}</Field>
            </div>
          )}
        </div>

        <div className="border-t px-5 pb-5 pt-4">
          <h3 className="text-[13px] font-medium">通知哪些事{kindsOff === 4 && <span className="ml-2 font-normal text-warning">全关了，不会收到任何通知</span>}</h3>
          <div className="mt-1 grid sm:grid-cols-2 sm:gap-x-10">
            <SwitchRow label="中转机掉线" checked={form.node} onChange={(v) => set({ node: v })} />
            <SwitchRow label="落地机连不上" checked={form.probe} onChange={(v) => set({ probe: v })} />
            <SwitchRow label="转发自己停了" checked={form.down} onChange={(v) => set({ down: v })} />
            <SwitchRow label="流量用完" checked={form.quota} onChange={(v) => set({ quota: v })} />
          </div>
          <Advanced className="mt-2" forceOpen={advancedError} summary={[customMinutes && "改过通知时间", customBase && "改过 API 地址"].filter(Boolean).join("，") || "全部默认"}>
            <div className="grid gap-4 sm:grid-cols-2">
              {minutes("alert-node-min", "中转机掉线", "node_minutes")}
              {minutes("alert-rule-min", "落地机连不上、转发停了", "rule_minutes")}
              {errors.minutes && <p role="alert" className="text-xs text-destructive sm:col-span-2">{errors.minutes}</p>}
              <div className="sm:col-span-2">{baseField}</div>
              <p className="text-xs text-muted-foreground sm:col-span-2">只走 UDP 的转发不检查落地机能不能连上。</p>
            </div>
          </Advanced>
        </div>

        {(dirty || editing) && (
          <div className="sticky bottom-[var(--bottom-nav,0px)] z-10 flex flex-wrap items-center justify-end gap-2 rounded-b-xl border-t bg-card px-5 py-3">
            {dirty && <p role="status" className="mr-auto text-[13px] font-medium text-warning">有改动没保存</p>}
            <Button type="button" variant="ghost" disabled={busy !== null} onClick={stopEditing}>放弃</Button>
            <Button type="submit" disabled={!dirty || busy !== null}>{busy === "save" && <Loader2 className="animate-spin" />}保存</Button>
          </div>
        )}
      </form>
    </Card>
  );
}
