export interface TLSInfo {
  enabled: boolean;
  fingerprint: string;
  generated: boolean;
  pin_recommended: boolean;
}
export type TLSMode = "auto" | "public" | "pin";

const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";

export type InstallSource = "panel" | "github";
// 主控能直接提供给节点的安装文件；script_sha256 为空或 clients 为空表示暂时提供不了
export interface InstallInfo { script_sha256: string; clients: Record<string, string>; error?: string }

export const panelInstallReady = (info: InstallInfo | null | undefined) =>
  !!info?.script_sha256 && Object.keys(info.clients || {}).length > 0;

// 国内 IP 时把 P 设为镜像前缀，否则留空直连；安装脚本自身会再做同样的检测。
const detectMirror =
  `P=; case "$(curl -fsS -m 4 https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null || curl -fsS -m 4 https://ipinfo.io/country 2>/dev/null)" in ` +
  `*loc=CN*|CN) P=https://gh-proxy.com/;; esac`;
const fromGitHub =
  `curl -fsSL --connect-timeout 15 "$P"https://raw.githubusercontent.com/leoch627/relay-panel/main/panel_install.sh -o panel_install.sh`;

export function nodeInstallCommand(origin: string, key: string, tls: TLSInfo | null, mode: TLSMode, source: InstallSource = "github", info?: InstallInfo | null) {
  const https = new URL(origin).protocol === "https:";
  const pin = https && (mode === "pin" || (mode === "auto" && tls?.pin_recommended));
  if (pin && !tls?.fingerprint) throw new Error("无法获取主控证书指纹，请刷新后重试");
  const tlsEnv = pin ? ` PANEL_TLS_FP=${quote(tls!.fingerprint)}` : "";
  const note = !https ? "当前地址使用 HTTP，节点通信未加密。"
    : pin ? "直连主控，按所选主控证书指纹校验。"
    : "按系统 CA 校验 HTTPS 证书，适用于公共证书或由反向代理终止 TLS。";
  const fromPanel = source === "panel" && !!info && panelInstallReady(info);
  // 自签证书时 curl 跳过证书校验，脚本和客户端都由命令里的 SHA256 保证没被改过
  const sums = fromPanel ? Object.entries(info.clients).map(([arch, sum]) => `${arch}=${sum}`).sort().join(",") : "";
  const fetchScript = fromPanel
    ? `# 脚本和程序由主控提供；主控下载失败时才改用 GitHub（国内 IP 自动走镜像）\n` +
      `{ curl -fsSL${pin ? "k" : ""} --connect-timeout 10 -m 60 ${quote(origin + "/install/panel_install.sh")} -o panel_install.sh && echo '${info.script_sha256}  panel_install.sh' | sha256sum -c - ; } || ` +
      `{ ${detectMirror}; ${fromGitHub}; } && \\\n`
    : `# 从 GitHub 下载，国内 IP 自动走 gh-proxy.com 镜像\n${detectMirror}\n${fromGitHub} && \\\n`;
  return `# 在被控机（root）执行：\n` + fetchScript +
    `PANEL_SLAVE=1 PANEL_MASTER_URL=${quote(origin)} PANEL_NODE_KEY=${quote(key)}${tlsEnv}${sums ? ` PANEL_CLIENT_SHA256=${quote(sums)}` : ""} bash panel_install.sh\n\n` +
    `# ${note}\n# 安装完成后节点上线，在「新建转发」里选择该节点。`;
}
