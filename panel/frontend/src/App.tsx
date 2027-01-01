import { useEffect, useState } from "react";
import { Toaster } from "sonner";
import { api, setOnUnauthorized, type User } from "@/api";
import { useTheme } from "@/lib/theme";
import { ssoErrorMessage, stripSsoError } from "@/lib/sso";
import { Login } from "@/views/Login";
import { Layout } from "@/components/Layout";
import { ConfirmHost } from "@/components/confirm";
import { TooltipProvider } from "@/components/ui/tooltip";
import { LoadingState } from "@/components/common";

export default function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined); // undefined = 加载中
  const [version, setVersion] = useState("");
  const [ssoError, setSsoError] = useState(() => ssoErrorMessage(location.search));
  const theme = useTheme();

  useEffect(() => {
    // 错误只提示一次，刷新后不再出现
    if (ssoError) history.replaceState(history.state, "", `${location.pathname}${stripSsoError(location.search)}${location.hash}`);
    setOnUnauthorized(() => setUser(null));
    api<{ user: User; version: string }>("/api/me")
      .then((d) => { setUser(d.user); setVersion(d.version); setSsoError(""); })
      .catch(() => setUser(null));
  }, []);

  return (
    <TooltipProvider delayDuration={200}>
      {user === undefined ? <LoadingState /> : !user
        ? <Login theme={theme} initialError={ssoError} onLogin={(u, v) => { setUser(u); setVersion(v); setSsoError(""); }} />
        : <Layout user={user} version={version} theme={theme} onLogout={() => setUser(null)} />}
      <ConfirmHost />
      <Toaster
        theme={theme.resolved}
        position="bottom-right"
        toastOptions={{ classNames: { toast: "!rounded-lg !border-border !bg-popover !text-popover-foreground !shadow-lg", description: "!text-muted-foreground" } }}
      />
    </TooltipProvider>
  );
}
