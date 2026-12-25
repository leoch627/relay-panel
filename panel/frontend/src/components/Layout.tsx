import { useCallback, useEffect, useMemo, useState } from "react";
import {
  LayoutDashboard, ArrowLeftRight, Server, Gauge, Users, KeyRound, LogOut, LineChart, Waypoints,
  Menu, Sun, Moon, Monitor, ChevronsUpDown, PanelLeftClose, PanelLeftOpen, Search, type LucideIcon,
} from "lucide-react";
import { cn, initials } from "@/lib/utils";
import { api, getSync, subscribeSync, type SyncState, type User } from "@/api";
import { useHashRoute } from "@/lib/route";
import type { ThemeApi, ThemePref } from "@/lib/theme";
import { BrandMark } from "@/components/brand";
import { CommandPalette, type PaletteCommand } from "@/components/command-palette";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle, SheetDescription } from "@/components/ui/sheet";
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

interface NavItem { key: View; label: string; icon: LucideIcon; adminOnly?: boolean }
const NAV: { group: string; items: NavItem[] }[] = [
  { group: "概览", items: [
    { key: "dashboard", label: "仪表盘", icon: LayoutDashboard },
    { key: "traffic", label: "流量统计", icon: LineChart },
  ] },
  { group: "转发", items: [
    { key: "rules", label: "转发规则", icon: ArrowLeftRight },
    { key: "topology", label: "转发拓扑", icon: Waypoints },
  ] },
  { group: "基础设施", items: [
    { key: "nodes", label: "节点", icon: Server, adminOnly: true },
    { key: "system", label: "系统调优", icon: Gauge, adminOnly: true },
  ] },
  { group: "管理", items: [
    { key: "users", label: "用户", icon: Users, adminOnly: true },
  ] },
];

function SyncIndicator() {
  const [s, setS] = useState<SyncState>(getSync);
  const [, tick] = useState(0);
  useEffect(() => subscribeSync(setS), []);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []);
  const age = s.at ? Math.max(0, Math.round((Date.now() - s.at) / 1000)) : null;
  const ok = s.ok && (age === null || age <= 60);
  return (
    <div title={ok ? "距最近一次 API 响应" : undefined} className={cn("tabular flex min-w-0 items-center gap-1.5 font-mono text-[11.5px]", ok ? "text-muted-foreground" : "text-destructive")}>
      <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", ok ? "bg-success" : "bg-destructive")} />
      <span className="truncate">{!s.ok ? s.error || "请求失败" : age === null ? "sync -" : `sync ${age}s`}</span>
    </div>
  );
}

const COLLAPSE_KEY = "relay-sidebar-collapsed";
function useCollapsed() {
  const [collapsed, set] = useState(() => { try { return localStorage.getItem(COLLAPSE_KEY) === "1"; } catch { return false; } });
  const toggle = () => {
    set(!collapsed);
    try { localStorage.setItem(COLLAPSE_KEY, collapsed ? "0" : "1"); } catch { /* 存储不可用时只在本次生效 */ }
  };
  return [collapsed, toggle] as const;
}

const THEME_ICON: Record<ThemePref, LucideIcon> = { light: Sun, dark: Moon, system: Monitor };

function UserMenu({ user, theme, collapsed, onPassword, onLogout }: { user: User; collapsed?: boolean; theme: ThemeApi; onPassword: () => void; onLogout: () => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button title={collapsed ? user.username : undefined} className={cn("flex h-8 w-full items-center gap-2 rounded-md px-1.5 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 data-[state=open]:bg-accent", collapsed && "justify-center px-0")}>
          <span className="grid h-5 w-5 shrink-0 place-items-center rounded bg-primary/15 text-[11px] font-semibold text-primary">{initials(user.username)}</span>
          {collapsed ? <span className="sr-only">{user.username}</span> : <>
            <span className="min-w-0 flex-1 truncate text-[12.5px]">{user.username}</span>
            <span className="text-[11px] text-muted-foreground">{user.is_admin ? "admin" : "user"}</span>
            <ChevronsUpDown className="h-3 w-3 text-muted-foreground" />
          </>}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="min-w-40">
        <DropdownMenuLabel>外观</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={theme.pref} onValueChange={(v) => theme.setTheme(v as ThemePref)}>
          <DropdownMenuRadioItem value="light"><Sun />浅色</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="dark"><Moon />深色</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="system"><Monitor />跟随系统</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onPassword}><KeyRound />修改密码</DropdownMenuItem>
        <DropdownMenuItem destructive onSelect={onLogout}><LogOut />退出登录</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SidebarContent({ view, onNavigate, admin, collapsed, onToggle, footer }: { view: View; onNavigate: (v: View) => void; admin: boolean; collapsed?: boolean; onToggle?: () => void; footer: React.ReactNode }) {
  return (
    <div className="flex h-full flex-col">
      <div className={cn("flex h-10 shrink-0 items-center gap-2 border-b px-3", collapsed && "justify-center px-0")}>
        <BrandMark className="h-6 w-6 rounded-md shadow-none" />
        {!collapsed && <span className="truncate text-[13px] font-semibold">Relay Panel</span>}
      </div>
      <nav className="flex-1 overflow-y-auto overflow-x-hidden p-1.5">
        {NAV.map(({ group, items }, gi) => {
          const visible = items.filter((n) => !n.adminOnly || admin);
          if (!visible.length) return null;
          return (
            <div key={group} role="group" aria-label={group} className={cn("space-y-px", gi > 0 && "mt-1.5 border-t pt-1.5")}>
              {visible.map((n) => {
                const active = view === n.key;
                return (
                  <button
                    key={n.key}
                    onClick={() => onNavigate(n.key)}
                    title={collapsed ? n.label : undefined}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "flex h-[30px] w-full items-center gap-2 rounded-md px-2 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
                      collapsed && "justify-center px-0",
                      active ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                    )}
                  >
                    <n.icon className={cn("h-[15px] w-[15px] shrink-0", active && "text-primary")} />
                    <span className={collapsed ? "sr-only" : "truncate"}>{n.label}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </nav>
      <div className="space-y-px border-t p-1.5">
        {footer}
        {onToggle && (
          <button onClick={onToggle} title={collapsed ? "展开侧栏" : undefined} className={cn("flex h-7 w-full items-center gap-2 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50", collapsed && "justify-center px-0")}>
            {collapsed ? <PanelLeftOpen className="h-3.5 w-3.5" /> : <PanelLeftClose className="h-3.5 w-3.5" />}
            <span className={collapsed ? "sr-only" : undefined}>{collapsed ? "展开侧栏" : "收起"}</span>
          </button>
        )}
      </div>
    </div>
  );
}

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);

export function Layout({ user, version, theme, onLogout }: { user: User; version: string; theme: ThemeApi; onLogout: () => void }) {
  const admin = user.is_admin;
  const [view, navigate] = useHashRoute(VIEWS, "dashboard");
  const [mobileOpen, setMobileOpen] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [collapsed, toggleCollapsed] = useCollapsed();
  const [visit, setVisit] = useState(0);

  const allowed = NAV.flatMap((g) => g.items).find((n) => n.key === view);
  const current: View = allowed && (!allowed.adminOnly || admin) ? view : "dashboard";
  const currentLabel = NAV.flatMap((g) => g.items).find((n) => n.key === current)?.label;

  const logout = async () => { await api("/api/logout", { method: "POST" }).catch(() => {}); onLogout(); };
  // v 可以带筛选参数，如 "rules?q=hk-01"
  const go = useCallback((v: string) => {
    const [view, query = ""] = v.split("?");
    navigate(view as View, query);
    // 人已经在规则页时，重挂一次让它读到新的 ?q=
    if (query) setVisit((n) => n + 1);
    setMobileOpen(false);
    window.scrollTo({ top: 0 });
  }, [navigate]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "k") return;
      e.preventDefault();
      // 已有弹窗时不叠加，避免丢掉正在编辑的内容
      setPaletteOpen((open) => open ? false : !document.querySelector('[role="dialog"],[role="alertdialog"]'));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const { resolved, setTheme } = theme;
  const flipTheme = useCallback(() => setTheme(resolved === "dark" ? "light" : "dark"), [resolved, setTheme]);
  const ThemeIcon = THEME_ICON[resolved];
  const commands = useMemo<PaletteCommand[]>(() => [
    ...NAV.flatMap((g) => g.items).filter((n) => !n.adminOnly || admin).map((n) => ({ key: n.key, label: n.label, icon: n.icon, run: () => go(n.key) })),
    { key: "theme", label: resolved === "dark" ? "切换到浅色" : "切换到深色", icon: resolved === "dark" ? Sun : Moon, run: flipTheme },
    { key: "password", label: "修改密码", icon: KeyRound, run: () => setPwOpen(true) },
  ], [admin, go, resolved, flipTheme]);

  const footer = (c?: boolean) => <UserMenu user={user} theme={theme} collapsed={c} onPassword={() => { setMobileOpen(false); setPwOpen(true); }} onLogout={logout} />;

  return (
    <div className="min-h-screen">
      <aside className={cn("fixed inset-y-0 left-0 z-40 hidden border-r bg-sidebar lg:block", collapsed ? "w-12" : "w-44")}>
        <SidebarContent view={current} onNavigate={go} admin={admin} collapsed={collapsed} onToggle={toggleCollapsed} footer={footer(collapsed)} />
      </aside>

      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side="left" className="w-56 bg-sidebar p-0">
          <SheetTitle className="sr-only">导航</SheetTitle>
          <SheetDescription className="sr-only">切换页面</SheetDescription>
          <SidebarContent view={current} onNavigate={go} admin={admin} footer={footer()} />
        </SheetContent>
      </Sheet>

      <div className={collapsed ? "lg:pl-12" : "lg:pl-44"}>
        <header className="sticky top-0 z-30 flex h-10 items-center gap-2 border-b bg-background px-3">
          <Button variant="ghost" size="icon-sm" className="lg:hidden" onClick={() => setMobileOpen(true)}>
            <Menu /><span className="sr-only">打开导航</span>
          </Button>
          <span className="shrink-0 text-[13px] font-medium lg:hidden">{currentLabel}</span>
          <button onClick={() => setPaletteOpen(true)} className="flex h-7 items-center gap-2 rounded-md border bg-card px-2 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 max-lg:order-last max-lg:border-0 max-lg:bg-transparent lg:w-64">
            <Search className="h-3.5 w-3.5" /><span className="max-lg:sr-only">跳转 / 搜规则</span>
            <kbd className="ml-auto font-mono text-[10.5px] max-lg:hidden">{IS_MAC ? "⌘K" : "Ctrl K"}</kbd>
          </button>
          <div className="ml-auto flex min-w-0 items-center gap-3">
            <SyncIndicator />
            {version && <span title={version} className="shrink-0 font-mono text-[11.5px] text-muted-foreground max-sm:hidden">{version.split(" (")[0]}</span>}
          </div>
          <Tooltip content={resolved === "dark" ? "切换到浅色" : "切换到深色"}>
            <Button variant="ghost" size="icon-sm" onClick={flipTheme}><ThemeIcon /><span className="sr-only">切换主题</span></Button>
          </Tooltip>
        </header>

        <main className="w-full p-2 sm:p-3">
          {current === "dashboard" && <Dashboard isAdmin={admin} onNavigate={go} />}
          {current === "traffic" && <Traffic />}
          {current === "rules" && <Rules key={visit} isAdmin={admin} />}
          {current === "topology" && <Topology />}
          {current === "nodes" && <Nodes />}
          {current === "system" && <System />}
          {current === "users" && <UsersView meId={user.id} />}
        </main>
      </div>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} commands={commands} onNavigate={go} />
      <PasswordDialog open={pwOpen} onOpenChange={setPwOpen} />
    </div>
  );
}
