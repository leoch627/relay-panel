import { useCallback, useState } from "react";
import { toast } from "sonner";
import { CheckCircle2, Copy, Dices, KeyRound, Loader2, MoreHorizontal, ShieldCheck, ShieldOff, Trash2, UserPlus } from "lucide-react";
import { api } from "@/api";
import { cn, escTime, initials } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/misc";
import { Tooltip } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ErrorBanner, LoadingState, PageHeader, copyText, humanError } from "@/components/common";
import { Field, SwitchRow } from "@/components/form";
import { confirm } from "@/components/confirm";

interface URow { id: number; username: string; is_admin: boolean; disabled: boolean; created_at: string; rule_count: number }
interface Credentials { username: string; password: string; reset?: boolean }

function randomPassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const buf = new Uint32Array(14);
  crypto.getRandomValues(buf);
  return Array.from(buf, (n) => chars[n % chars.length]).join("");
}

function PasswordField({ id, label, hint = "已自动生成，也可以自己填", value, onChange }: { id: string; label: string; hint?: string; value: string; onChange: (v: string) => void }) {
  return (
    <Field label={label} htmlFor={id} error={value && value.length < 6 ? "至少 6 位" : undefined} hint={hint}>
      <div className="flex gap-2">
        <Input id={id} autoComplete="off" autoCapitalize="none" spellCheck={false} className="font-mono" value={value} onChange={(e) => onChange(e.target.value)} required minLength={6} />
        <Tooltip content="换一个"><Button type="button" variant="outline" size="icon" className="shrink-0" onClick={() => onChange(randomPassword())}><Dices /><span className="sr-only">换一个密码</span></Button></Tooltip>
      </div>
    </Field>
  );
}

// 密码只有这一次能看到，所以创建和重置后都停在这里等复制
function CredentialsDialog({ info, onClose }: { info: Credentials | null; onClose: () => void }) {
  const rows: [string, string][] = info ? [["面板地址", location.origin], ["用户名", info.username], ["密码", info.password]] : [];
  return (
    <Dialog open={!!info} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-md" onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><CheckCircle2 className="h-5 w-5 text-success" />{info?.reset ? "密码已重置" : "用户已创建"}</DialogTitle>
          <DialogDescription>把账号信息发给对方，密码关掉后就看不到了</DialogDescription>
        </DialogHeader>
        <dl className="space-y-3 rounded-lg border bg-muted/40 p-4 text-[13px]">
          {rows.map(([k, v]) => <div key={k} className="flex gap-4"><dt className="w-16 shrink-0 text-muted-foreground">{k}</dt><dd className="min-w-0 select-all break-all font-mono">{v}</dd></div>)}
        </dl>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>关闭</Button>
          <Button onClick={() => copyText(rows.map(([k, v]) => `${k}：${v}`).join("\n"))}><Copy />复制账号信息</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function UsersView({ meId }: { meId: number }) {
  const request = useCallback((signal: AbortSignal) => api<{ users: URow[] }>("/api/users", { signal }).then((d) => d.users || []), []);
  const { data: users, error, reload } = usePolling(request, 30000);
  const [addOpen, setAddOpen] = useState(false);
  const [nf, setNf] = useState({ username: "", password: "", is_admin: false });
  const [pwUser, setPwUser] = useState<URow | null>(null);
  const [newPw, setNewPw] = useState("");
  const [created, setCreated] = useState<Credentials | null>(null);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);

  const openAdd = () => { setNf({ username: "", password: randomPassword(), is_admin: false }); setFormError(""); setAddOpen(true); };
  // 重置自己的密码会立刻退出登录，来不及复制，所以不自动生成
  const openReset = (u: URow) => { setNewPw(u.id === meId ? "" : randomPassword()); setFormError(""); setPwUser(u); };

  const update = async (u: URow, body: Record<string, unknown>, ok: string) => {
    try { await api(`/api/users/${u.id}`, { method: "PUT", body }); toast.success(ok); reload(); }
    catch (e) { toast.error(humanError(e)); }
  };

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const username = nf.username.trim();
    setSaving(true);
    setFormError("");
    try {
      await api("/api/users", { body: { ...nf, username } });
      setAddOpen(false); setCreated({ username, password: nf.password }); reload();
    } catch (err) {
      const m = humanError(err);
      setFormError(m === "用户名已存在" ? "这个用户名已经有了，换一个" : m);
    } finally { setSaving(false); }
  };

  const resetPw = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pwUser) return;
    setSaving(true);
    setFormError("");
    try {
      await api(`/api/users/${pwUser.id}`, { method: "PUT", body: { password: newPw } });
      if (pwUser.id === meId) { toast.success("密码已重置，请用新密码登录"); setTimeout(() => location.reload(), 800); return; }
      setPwUser(null); setCreated({ username: pwUser.username, password: newPw, reset: true });
    } catch (err) { setFormError(humanError(err)); } finally { setSaving(false); }
  };

  const toggleAdmin = async (u: URow) => {
    if (!(await confirm({
      title: u.is_admin ? `取消 ${u.username} 的管理员权限？` : `把 ${u.username} 设为管理员？`,
      description: u.is_admin ? "之后对方只能管理自己的转发。" : "对方将能管理所有转发、中转机、用户和设置。",
      confirmText: u.is_admin ? "取消管理员" : "设为管理员", destructive: u.is_admin,
    }))) return;
    void update(u, { is_admin: !u.is_admin }, u.is_admin ? `${u.username} 已改为普通用户` : `${u.username} 已设为管理员`);
  };

  const toggleDisabled = async (u: URow) => {
    if (!u.disabled && !(await confirm({ title: `不让 ${u.username} 登录？`, description: `对方会马上被退出面板。${u.rule_count ? `名下 ${u.rule_count} 条转发照常运行，不会断线。` : ""}`, confirmText: "禁止登录", destructive: true }))) return;
    void update(u, { disabled: !u.disabled }, u.disabled ? `${u.username} 可以登录了` : `${u.username} 不能登录了`);
  };

  const del = async (u: URow) => {
    if (!(await confirm({ title: `删除用户 ${u.username}？`, description: `${u.rule_count ? `名下 ${u.rule_count} 条转发会转给你，照常运行，不会断线。` : ""}删除后不能恢复。`, confirmText: "删除用户", destructive: true }))) return;
    try { await api(`/api/users/${u.id}`, { method: "DELETE" }); toast.success(`已删除 ${u.username}`); reload(); }
    catch (e) { toast.error(humanError(e)); }
  };

  return (
    <div className="max-w-4xl">
      <PageHeader title="用户" description="普通用户只能看到和管理自己的转发" actions={<Button onClick={openAdd}><UserPlus />新建用户</Button>} />
      <ErrorBanner message={error} />

      {!users && error ? <LoadingState error={error} /> : (
        <Card>
          <ul className="divide-y">
            {!users && [0, 1].map((i) => <li key={i} className="p-4"><Skeleton className="h-10" /></li>)}
            {users?.map((u) => {
              const me = u.id === meId;
              return (
                <li key={u.id} className="flex items-center gap-3 px-4 py-3.5 sm:gap-4 sm:px-5">
                  <div className={cn("grid h-9 w-9 shrink-0 place-items-center rounded-full text-sm font-semibold max-[359px]:hidden", u.is_admin ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground", u.disabled && "opacity-50")}>{initials(u.username)}</div>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className={cn("truncate text-sm font-medium", u.disabled && "text-muted-foreground")}>{u.username}</span>
                      {me && <Badge variant="secondary" className="shrink-0">你</Badge>}
                      {u.is_admin && <Badge className="shrink-0">管理员</Badge>}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      {u.rule_count ? `${u.rule_count} 条转发` : "还没有转发"}<span className="max-sm:hidden">，{escTime(u.created_at).slice(0, 10)} 创建</span>
                    </div>
                  </div>
                  {!me && (
                    <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                      {u.disabled ? "禁止登录" : "可以登录"}
                      <Switch checked={!u.disabled} onCheckedChange={() => toggleDisabled(u)} aria-label={`允许 ${u.username} 登录`} />
                    </label>
                  )}
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="icon" variant="ghost" className="-mr-2 shrink-0 text-muted-foreground"><MoreHorizontal /><span className="sr-only">{u.username} 的更多操作</span></Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-44">
                      <DropdownMenuItem onSelect={() => openReset(u)}><KeyRound />重置密码</DropdownMenuItem>
                      {!me && <>
                        <DropdownMenuItem onSelect={() => toggleAdmin(u)}>{u.is_admin ? <><ShieldOff />取消管理员</> : <><ShieldCheck />设为管理员</>}</DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem destructive onSelect={() => del(u)}><Trash2 />删除用户</DropdownMenuItem>
                      </>}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </li>
              );
            })}
          </ul>
        </Card>
      )}
      {users?.length === 1 && <p className="mt-3 text-[13px] text-muted-foreground">现在只有你一个人，想让别人自己管理转发时再新建</p>}

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>新建用户</DialogTitle><DialogDescription className="sr-only">填写用户名和密码</DialogDescription></DialogHeader>
          <form id="user-form" onSubmit={add} className="space-y-4">
            <Field label="用户名" htmlFor="u-name" error={formError}>
              <Input id="u-name" autoFocus autoComplete="off" autoCapitalize="none" value={nf.username} placeholder="比如 xiaoming" minLength={2} maxLength={32} onChange={(e) => setNf({ ...nf, username: e.target.value })} required />
            </Field>
            <PasswordField id="u-pw" label="密码" value={nf.password} onChange={(password) => setNf({ ...nf, password })} />
            <SwitchRow label="设为管理员" hint="能管理所有转发、中转机、用户和设置" checked={nf.is_admin} onChange={(is_admin) => setNf({ ...nf, is_admin })} />
          </form>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAddOpen(false)}>取消</Button>
            <Button type="submit" form="user-form" disabled={saving}>{saving && <Loader2 className="animate-spin" />}创建</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!pwUser} onOpenChange={(v) => !v && setPwUser(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>重置 {pwUser?.username} 的密码</DialogTitle><DialogDescription>{pwUser?.id === meId ? "重置后你需要用新密码重新登录" : "重置后对方需要用新密码重新登录"}</DialogDescription></DialogHeader>
          <form id="reset-form" onSubmit={resetPw} className="space-y-3">
            <PasswordField id="u-newpw" label="新密码" hint={pwUser?.id === meId ? "请先记好，重置后会马上退出" : undefined} value={newPw} onChange={setNewPw} />
            {formError && <p role="alert" className="text-[13px] text-destructive">{formError}</p>}
          </form>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPwUser(null)}>取消</Button>
            <Button type="submit" form="reset-form" disabled={saving || newPw.length < 6}>{saving && <Loader2 className="animate-spin" />}重置密码</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <CredentialsDialog info={created} onClose={() => setCreated(null)} />
    </div>
  );
}
