import { useEffect, useState } from "react";
import {
  House, ArrowLeftRight, Server, Settings, Users, KeyRound, LogOut, LineChart, Waypoints,
  Ellipsis, Sun, Moon, Monitor, ChevronsUpDown, WifiOff, type LucideIcon,
} from "lucide-react";
import { cn, initials } from "@/lib/utils";
import { api, getSync, subscribeSync, type SyncState, type User } from "@/api";
import { useHashRoute } from "@/lib/route";
import type { ThemeApi, ThemePref } from "@/lib/theme";
import { BrandMark } from "@/components/brand";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip } from "@/components/ui/tooltip";
import { Dashboard } from "@/views/Dashboard";
import { Traffic } from "@/views/Traffic";
import { Rules } from "@/views/Rules";
import { Topology } from "@/views/Topology";
import { Nodes } from "@/views/Nodes";
import { System } from "@/views/System";
import { UsersView } from "@/views/Users";
import { PasswordDialog } from "@/views/Password";

const VIEWS = ["dashboard", "traffic", "rules", "topology", "nodes", "system", "users"] as const;
type View = (typeof VIEWS)[number];

// 顺序就是常用程度，手机底栏取前 4 个，其余进「更多」
interface NavItem { key: View; label: string; icon: LucideIcon; adminOnly?: boolean }
const NAV: NavItem[] = [
  { key: "dashboard", label: "首页", icon: House },
  { key: "rules", label: "转发", icon: ArrowLeftRight },
  { key: "nodes", label: "中转机", icon: Server, adminOnly: true },
  { key: "traffic", label: "流量", icon: LineChart },
  { key: "topology", label: "线路图", icon: Waypoints },
  { key: "users", label: "用户", icon: Users, adminOnly: true },
  { key: "system", label: "设置", icon: Settings, adminOnly: true },
];

function useSync() {
  const [s, setS] = useState<SyncState>(getSync);
  const [, tick] = useState(0);
  useEffect(() => subscribeSync(setS), []);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 10000); return () => clearInterval(t); }, []);
  const age = s.at ? Math.max(0, Math.round((Date.now() - s.at) / 1000)) : null;
  // 每个页面最慢 30 秒刷新一次，90 秒没有回应说明请求卡住了
  return { ok: s.ok && (age === null || age < 90), age };
}

function SyncDot({ ok, age }: { ok: boolean; age: number | null }) {
  if (!ok) return null;
  return (
    <Tooltip content={age === null ? "正在读取数据" : age < 5 ? "刚刚更新" : `${age} 秒前更新`}>
      <span className="mr-2 hidden items-center gap-1.5 text-xs text-muted-foreground sm:flex"><span className="h-1.5 w-1.5 rounded-full bg-success" />已连接</span>
    </Tooltip>
  );
}

const THEME_ICON: Record<ThemePref, LucideIcon> = { light: Sun, dark: Moon, system: Monitor };

interface AccountProps { user: User; version: string; theme: ThemeApi; onPassword: () => void; onLogout: () => void }

function AccountItems({ version, theme, onPassword, onLogout }: Omit<AccountProps, "user">) {
  return (
    <>
      <DropdownMenuLabel>外观</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={theme.pref} onValueChange={(v) => theme.setTheme(v as ThemePref)}>
        <DropdownMenuRadioItem className="max-lg:py-2.5" value="light"><Sun />浅色</DropdownMenuRadioItem>
        <DropdownMenuRadioItem className="max-lg:py-2.5" value="dark"><Moon />深色</DropdownMenuRadioItem>
        <DropdownMenuRadioItem className="max-lg:py-2.5" value="system"><Monitor />跟随系统</DropdownMenuRadioItem>
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <DropdownMenuItem className="max-lg:py-2.5" onSelect={onPassword}><KeyRound />修改密码</DropdownMenuItem>
      <DropdownMenuItem className="max-lg:py-2.5" destructive onSelect={onLogout}><LogOut />退出登录</DropdownMenuItem>
      {version && <><DropdownMenuSeparator /><div className="px-2 py-1.5 text-xs text-muted-foreground">面板版本 {version.split(" (")[0]}</div></>}
    </>
  );
}

function UserMenu({ user, ...rest }: AccountProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button className="flex w-full items-center gap-3 rounded-lg p-2 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 data-[state=open]:bg-accent">
          <div className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-gradient-to-br from-primary/80 to-violet-500/80 text-[13px] font-semibold text-white">{initials(user.username)}</div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium">{user.username}</div>
            <div className="text-[11px] text-muted-foreground">{user.is_admin ? "管理员" : "普通用户"}</div>
          </div>
          <ChevronsUpDown className="h-4 w-4 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-[--radix-dropdown-menu-trigger-width] min-w-52"><AccountItems {...rest} /></DropdownMenuContent>
    </DropdownMenu>
  );
}

function Sidebar({ items, view, onNavigate, children }: { items: NavItem[]; view: View; onNavigate: (v: View) => void; children: React.ReactNode }) {
  return (
    <aside className="fixed inset-y-0 left-0 z-40 hidden w-56 flex-col border-r bg-sidebar lg:flex">
      <div className="flex h-16 items-center gap-2.5 px-5">
        <BrandMark />
        <div className="text-[15px] font-semibold tracking-tight">Relay Panel</div>
      </div>
      <nav className="flex-1 space-y-1 overflow-y-auto px-3 py-2">
        {items.map((n) => {
          const active = view === n.key;
          return (
            <button key={n.key} onClick={() => onNavigate(n.key)} aria-current={active ? "page" : undefined}
              className={cn(
                "group flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                active ? "bg-primary/10 font-medium text-primary" : "text-muted-foreground hover:bg-accent hover:text-foreground"
              )}>
              <n.icon className="h-[18px] w-[18px]" />{n.label}
            </button>
          );
        })}
      </nav>
      <div className="border-t p-3">{children}</div>
    </aside>
  );
}

const TAB = "flex h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50";

function BottomNav({ items, view, onNavigate, ...account }: { items: NavItem[]; view: View; onNavigate: (v: View) => void } & AccountProps) {
  const main = items.slice(0, 4);
  const rest = items.slice(4);
  const inRest = rest.some((n) => n.key === view);
  return (
    <nav aria-label="底部导航" className="fixed inset-x-0 bottom-0 z-40 border-t bg-sidebar pb-[env(safe-area-inset-bottom)] lg:hidden">
      <div className="mx-auto flex max-w-xl">
        {main.map((n) => (
          <button key={n.key} onClick={() => onNavigate(n.key)} aria-current={view === n.key ? "page" : undefined}
            className={cn(TAB, view === n.key ? "font-medium text-primary" : "text-muted-foreground")}>
            <n.icon className="h-5 w-5" />{n.label}
          </button>
        ))}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button className={cn(TAB, "data-[state=open]:text-primary", inRest ? "font-medium text-primary" : "text-muted-foreground")}><Ellipsis className="h-5 w-5" />更多</button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="end" className="mr-2 max-h-[calc(100dvh-6rem)] w-52 overflow-y-auto">
            {rest.map((n) => (
              <DropdownMenuItem key={n.key} className={cn("py-2.5", view === n.key && "font-medium text-primary [&_svg]:text-primary")} onSelect={() => onNavigate(n.key)}><n.icon />{n.label}</DropdownMenuItem>
            ))}
            {rest.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuLabel className="truncate font-normal">当前账号：{account.user.username}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <AccountItems {...account} />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </nav>
  );
}

// 底栏占用的高度，供各页贴底的操作条避让；电脑上没有底栏，为 0px
function useBottomNavHeight() {
  useEffect(() => {
    const root = document.documentElement;
    const wide = window.matchMedia("(min-width: 1024px)");
    const apply = () => root.style.setProperty("--bottom-nav", wide.matches ? "0px" : "calc(3.5rem + 1px + env(safe-area-inset-bottom, 0px))");
    apply();
    wide.addEventListener("change", apply);
    return () => { wide.removeEventListener("change", apply); root.style.removeProperty("--bottom-nav"); };
  }, []);
}

export function Layout({ user, version, theme, onLogout }: { user: User; version: string; theme: ThemeApi; onLogout: () => void }) {
  const admin = user.is_admin;
  const [view, navigate] = useHashRoute(VIEWS, "dashboard");
  const [pwOpen, setPwOpen] = useState(false);
  const sync = useSync();
  useBottomNavHeight();

  const items = NAV.filter((n) => !n.adminOnly || admin);
  const current = items.find((n) => n.key === view) || items[0];

  const logout = async () => { await api("/api/logout", { method: "POST" }).catch(() => {}); onLogout(); };
  // v 可以带筛选参数，如 "rules?q=hk-01"
  const go = (v: string) => {
    const [next, query = ""] = v.split("?");
    navigate(next as View, query);
    window.scrollTo({ top: 0 });
  };
  const account: AccountProps = { user, version, theme, onPassword: () => setPwOpen(true), onLogout: logout };
  const ThemeIcon = THEME_ICON[theme.resolved];

  return (
    <div className="min-h-screen">
      <Sidebar items={items} view={current.key} onNavigate={go}><UserMenu {...account} /></Sidebar>

      <div className="lg:pl-56">
        <header className="sticky top-0 z-30 border-b bg-background/90 backdrop-blur-md">
          <div className="flex h-12 items-center gap-3 px-4 lg:h-14 lg:px-8">
            <BrandMark className="h-7 w-7 lg:hidden" />
            <span className="truncate text-sm font-medium">{current.label}</span>
            <div className="ml-auto flex items-center gap-1.5">
              <SyncDot {...sync} />
              <Tooltip content={theme.resolved === "dark" ? "切换到浅色" : "切换到深色"}>
                <Button variant="ghost" size="icon-sm" onClick={() => theme.setTheme(theme.resolved === "dark" ? "light" : "dark")}>
                  <ThemeIcon /><span className="sr-only">切换深色或浅色</span>
                </Button>
              </Tooltip>
            </div>
          </div>
          {!sync.ok && (
            <div role="alert" className="flex items-center justify-center gap-2 bg-destructive px-4 py-2 text-[13px] font-medium text-destructive-foreground">
              <WifiOff className="h-4 w-4 shrink-0" />连不上面板，正在重试
            </div>
          )}
        </header>

        <main className="mx-auto w-full max-w-[1400px] px-4 pt-5 pb-[calc(var(--bottom-nav,0px)+1.5rem)] sm:px-6 lg:px-8 lg:pt-8">
          {current.key === "dashboard" && <Dashboard isAdmin={admin} onNavigate={go} />}
          {current.key === "traffic" && <Traffic />}
          {current.key === "rules" && <Rules isAdmin={admin} />}
          {current.key === "topology" && <Topology />}
          {current.key === "nodes" && <Nodes />}
          {current.key === "system" && <System />}
          {current.key === "users" && <UsersView meId={user.id} />}
        </main>
      </div>

      <BottomNav items={items} view={current.key} onNavigate={go} {...account} />
      <PasswordDialog open={pwOpen} onOpenChange={setPwOpen} />
    </div>
  );
}
