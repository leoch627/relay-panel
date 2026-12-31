import { FormEvent, useEffect, useState } from "react";
import { Eye, EyeOff, Loader2, Moon, Sun } from "lucide-react";
import { api, errMsg, type User } from "@/api";
import type { ThemeApi } from "@/lib/theme";
import { BrandMark } from "@/components/brand";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function Login({ onLogin, theme, initialError }: { onLogin: (u: User, version: string) => void; theme: ThemeApi; initialError: string }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(initialError);
  const [oidc, setOidc] = useState(false);

  useEffect(() => {
    api<{ oidc: boolean }>("/api/oidc/status").then((d) => setOidc(d.oidc === true)).catch(() => {});
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError("");
    try {
      const d = await api<{ user: User }>("/api/login", { body: { username, password } });
      const me = await api<{ user: User; version: string }>("/api/me");
      onLogin(d.user, me.version);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="grid min-h-screen place-items-center px-4">
      <form onSubmit={submit} className="w-full max-w-[320px] rounded-lg border bg-card p-5">
        <div className="mb-4 flex items-center gap-2">
          <BrandMark className="h-6 w-6 rounded-md shadow-none" />
          <h1 className="text-sm font-semibold">Relay Panel</h1>
          <Button type="button" variant="ghost" size="icon-sm" className="ml-auto" onClick={() => theme.setTheme(theme.resolved === "dark" ? "light" : "dark")}>
            {theme.resolved === "dark" ? <Sun /> : <Moon />}<span className="sr-only">切换主题</span>
          </Button>
        </div>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="username">用户名</Label>
            <Input id="username" autoFocus autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="password">密码</Label>
            <div className="relative">
              <Input id="password" type={show ? "text" : "password"} autoComplete="current-password" className="pr-9" value={password} onChange={(e) => setPassword(e.target.value)} required aria-invalid={!!error} />
              <button type="button" tabIndex={-1} onClick={() => setShow(!show)} className="absolute inset-y-0 right-0 grid w-8 place-items-center text-muted-foreground hover:text-foreground">
                {show ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                <span className="sr-only">{show ? "隐藏密码" : "显示密码"}</span>
              </button>
            </div>
          </div>
          {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
          <Button type="submit" className="w-full" disabled={loading}>{loading && <Loader2 className="animate-spin" />}登录</Button>
          {oidc && <Button asChild variant="outline" className="w-full"><a href="/api/oidc/login">SSO 登录</a></Button>}
        </div>
        <p className="mt-3 text-[11.5px] leading-4 text-muted-foreground">初始密码见服务端日志或文件 <span className="whitespace-nowrap font-mono">initial-admin-password</span></p>
      </form>
    </div>
  );
}
