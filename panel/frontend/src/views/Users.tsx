import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Dices, Eye, EyeOff, KeyRound, Loader2, Plus, ShieldCheck, ShieldOff, Trash2, UserPlus } from "lucide-react";
import { api, errMsg } from "@/api";
import { cn, escTime } from "@/lib/utils";
import { usePolling } from "@/lib/usePolling";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/misc";
import { Tooltip } from "@/components/ui/tooltip";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CopyButton, ErrorBanner } from "@/components/common";
import { confirm } from "@/components/confirm";
import { IconBtn, Toolbar, td, th } from "@/views/system/kit";

const formRow = "grid grid-cols-[72px_minmax(0,1fr)] items-center gap-2";

interface URow { id: number; username: string; is_admin: boolean; disabled: boolean; created_at: string; rule_count: number }

function randomPassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const buf = new Uint32Array(14);
  crypto.getRandomValues(buf);
  return Array.from(buf, (n) => chars[n % chars.length]).join("");
}

function PasswordInput({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  const [show, setShow] = useState(false);
  return (
    <div className="flex gap-2">
      <div className="relative flex-1">
        <Input id={id} type={show ? "text" : "password"} autoComplete="new-password" className="h-8 pr-16 font-mono text-[13px]" value={value} placeholder="至少 6 位" onChange={(e) => onChange(e.target.value)} required minLength={6} />
        <div className="absolute inset-y-0 right-1 flex items-center">
          {value && <CopyButton text={value} className="h-6 w-6" />}
          <button type="button" onClick={() => setShow(!show)} className="grid h-6 w-6 place-items-center rounded text-muted-foreground hover:text-foreground">
            {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}<span className="sr-only">{show ? "隐藏" : "显示"}</span>
          </button>
        </div>
      </div>
      <Tooltip content="生成随机密码">
        <Button type="button" variant="outline" size="icon-sm" onClick={() => { onChange(randomPassword()); setShow(true); }}><Dices /><span className="sr-only">生成随机密码</span></Button>
      </Tooltip>
    </div>
  );
}

export function UsersView({ meId }: { meId: number }) {
  const request = useCallback((signal: AbortSignal) => api<{ users: URow[] }>("/api/users", { signal }).then((d) => d.users || []), []);
  const { data: users, error, reload } = usePolling(request, 30000);
  const [addOpen, setAddOpen] = useState(false);
  const [nf, setNf] = useState({ username: "", password: "", is_admin: false });
  const [pwUser, setPwUser] = useState<URow | null>(null);
  const [newPw, setNewPw] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => { if (addOpen) setNf({ username: "", password: "", is_admin: false }); }, [addOpen]);
  useEffect(() => { if (pwUser) setNewPw(""); }, [pwUser]);

  const update = async (u: URow, body: Record<string, unknown>, ok: string) => {
    try { await api(`/api/users/${u.id}`, { method: "PUT", body }); toast.success(ok); reload(); }
    catch (e) { toast.error(errMsg(e)); }
  };

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api("/api/users", { body: { ...nf, username: nf.username.trim() } });
      toast.success(`已创建用户 ${nf.username.trim()}`); setAddOpen(false); reload();
    } catch (err) { toast.error(errMsg(err)); } finally { setSaving(false); }
  };

  const resetPw = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pwUser) return;
    setSaving(true);
    try {
      await api(`/api/users/${pwUser.id}`, { method: "PUT", body: { password: newPw } });
      toast.success(`已重置 ${pwUser.username} 的密码`, { description: "该用户的所有会话已失效" }); setPwUser(null);
    } catch (err) { toast.error(errMsg(err)); } finally { setSaving(false); }
  };

  const toggleAdmin = async (u: URow) => {
    if (!(await confirm({
      title: u.is_admin ? `取消 ${u.username} 的管理员权限？` : `将 ${u.username} 设为管理员？`,
      description: u.is_admin ? "降为普通用户后只能管理自己的规则。" : "可管理全部规则、节点、用户与系统设置。",
      confirmText: u.is_admin ? "取消管理员" : "设为管理员", destructive: u.is_admin,
    }))) return;
    void update(u, { is_admin: !u.is_admin }, u.is_admin ? `${u.username} 已改为普通用户` : `${u.username} 已设为管理员`);
  };

  const toggleDisabled = async (u: URow) => {
    if (!u.disabled && !(await confirm({ title: `禁用 ${u.username}？`, description: "现有会话立即失效，规则保持运行。", confirmText: "禁用", destructive: true }))) return;
    void update(u, { disabled: !u.disabled }, u.disabled ? `已启用 ${u.username}` : `已禁用 ${u.username}`);
  };

  const del = async (u: URow) => {
    if (!(await confirm({ title: `删除用户 ${u.username}？`, description: `其名下 ${u.rule_count} 条规则移交给当前管理员，不可撤销。`, confirmText: "删除用户", destructive: true }))) return;
    try { await api(`/api/users/${u.id}`, { method: "DELETE" }); toast.success(`已删除 ${u.username}`); reload(); }
    catch (e) { toast.error(errMsg(e)); }
  };

  return (
    <div>
      <Toolbar title="用户" meta={users && <>
        <span>{users.length} 总数</span><span>{users.filter((u) => u.is_admin).length} 管理员</span><span>{users.filter((u) => u.disabled).length} 禁用</span>
      </>}>
        <Button size="sm" className="h-7 max-sm:h-8" onClick={() => setAddOpen(true)}><UserPlus />新建用户</Button>
      </Toolbar>
      <ErrorBanner message={error} />

      <div className="overflow-hidden rounded-md border bg-card">
        <Table>
          <TableHeader><TableRow className="hover:bg-transparent">
            {["用户名", "ID", "角色", "规则", "登录", "创建时间"].map((h, i) => <TableHead key={h} className={cn(th, i === 0 && "pl-3", h === "规则" && "text-right")}>{h}</TableHead>)}
            <TableHead className={cn(th, "pr-3 text-right")}>操作</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {!users && [0, 1].map((i) => <TableRow key={i}><TableCell colSpan={7} className="px-2 py-1.5"><Skeleton className="h-5" /></TableCell></TableRow>)}
            {users?.length === 0 && <TableRow><TableCell colSpan={7} className="h-20 text-center text-xs text-muted-foreground">无用户</TableCell></TableRow>}
            {users?.map((u) => {
              const me = u.id === meId;
              return (
                <TableRow key={u.id} className={cn("whitespace-nowrap", u.disabled && "text-muted-foreground")}>
                  <TableCell className={cn(td, "pl-3 text-[13px] font-medium")}>{u.username}{me && <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">当前</span>}</TableCell>
                  <TableCell className={cn(td, "tabular font-mono text-muted-foreground")}>#{u.id}</TableCell>
                  <TableCell className={td}><Badge variant={u.is_admin ? "default" : "secondary"} className="py-0">{u.is_admin ? "管理员" : "普通用户"}</Badge></TableCell>
                  <TableCell className={cn(td, "tabular text-right font-mono")}>{u.rule_count}</TableCell>
                  <TableCell className={td}>
                    <span className="flex items-center gap-1" title={me ? "不能禁用当前用户" : undefined}>
                      <Switch checked={!u.disabled} disabled={me} onCheckedChange={() => toggleDisabled(u)} aria-label={`允许 ${u.username} 登录`} className="origin-left scale-[.8]" />
                      <span className={u.disabled ? "text-destructive" : "text-muted-foreground"}>{u.disabled ? "禁用" : "允许"}</span>
                    </span>
                  </TableCell>
                  <TableCell className={cn(td, "tabular font-mono text-muted-foreground")}>{escTime(u.created_at)}</TableCell>
                  <TableCell className={cn(td, "pr-2 text-right")}>
                    <div className="inline-flex">
                      <IconBtn icon={KeyRound} label="重置密码" onClick={() => setPwUser(u)} />
                      <IconBtn icon={u.is_admin ? ShieldOff : ShieldCheck} label={u.is_admin ? "取消管理员" : "设为管理员"} disabled={me} onClick={() => toggleAdmin(u)} />
                      <IconBtn icon={Trash2} label="删除用户" danger disabled={me} onClick={() => del(u)} />
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="max-w-md gap-4 rounded-md p-4">
          <DialogHeader><DialogTitle className="text-sm">新建用户</DialogTitle><DialogDescription className="sr-only">用户名、密码、角色</DialogDescription></DialogHeader>
          <form id="user-form" onSubmit={add} className="space-y-2">
            <div className={formRow}><Label htmlFor="u-name" className="text-xs">用户名</Label><Input id="u-name" className="h-8 text-[13px]" autoFocus autoComplete="off" value={nf.username} placeholder="2-32 个字符" onChange={(e) => setNf({ ...nf, username: e.target.value })} required /></div>
            <div className={formRow}><Label htmlFor="u-pw" className="text-xs">初始密码</Label><PasswordInput id="u-pw" value={nf.password} onChange={(v) => setNf({ ...nf, password: v })} /></div>
            <div className={formRow}><Label htmlFor="u-admin" className="text-xs">管理员</Label><Switch id="u-admin" checked={nf.is_admin} onCheckedChange={(v) => setNf({ ...nf, is_admin: v })} /></div>
          </form>
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => setAddOpen(false)}>取消</Button>
            <Button size="sm" type="submit" form="user-form" disabled={saving}>{saving ? <Loader2 className="animate-spin" /> : <Plus />}创建用户</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!pwUser} onOpenChange={(v) => !v && setPwUser(null)}>
        <DialogContent className="max-w-md gap-4 rounded-md p-4">
          <DialogHeader><DialogTitle className="text-sm">重置密码 · {pwUser?.username}</DialogTitle><DialogDescription className="text-xs">该用户的所有会话立即失效</DialogDescription></DialogHeader>
          <form id="reset-form" onSubmit={resetPw} className={formRow}>
            <Label htmlFor="u-newpw" className="text-xs">新密码</Label>
            <PasswordInput id="u-newpw" value={newPw} onChange={setNewPw} />
          </form>
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => setPwUser(null)}>取消</Button>
            <Button size="sm" type="submit" form="reset-form" disabled={saving || newPw.length < 6}>{saving && <Loader2 className="animate-spin" />}重置密码</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
