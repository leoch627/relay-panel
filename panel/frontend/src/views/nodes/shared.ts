import { errMsg, type NodeInfo } from "@/api";
import { splitHostPort } from "@/lib/ruleForm";

export type CreatedNode = { id: number; name: string; key: string };

export const neverConnected = (n: NodeInfo) => !n.last_seen;
export const rulesHref = (id: number) => `#/rules?node=${id}`;

/** 粘贴了 host:port 或 https://host/path 时只留主机部分 */
export function cleanAddress(input: string) {
  const s = input.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/.*$/, "");
  return splitHostPort(s)?.host ?? s;
}

// 与后端 validNodeAddress 一致；先在这里拦下，免得机器建好了地址却没存上
export function addressError(address: string) {
  if (!address) return "";
  const v6 = /^\[?[0-9a-f:.]+\]?$/i.test(address) && address.split(":").length > 2;
  const host = address.length <= 253 && address.split(".").every((l) => /^[a-z0-9-]{1,63}$/i.test(l));
  return v6 || host ? "" : "只填 IP 或域名，例如 203.0.113.1";
}

export function offlineFor(lastSeen: string, now = Date.now()) {
  const s = Math.max(0, Math.floor((now - +new Date(lastSeen)) / 1000));
  if (!Number.isFinite(s)) return "";
  if (s < 60) return "不到 1 分钟";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时`;
  return `${Math.floor(s / 86400)} 天`;
}

/** 后端报错改成「怎么了 + 怎么办」，认不出的原样显示 */
export function friendlyError(e: unknown) {
  const msg = errMsg(e);
  if (/failed to fetch|networkerror|load failed/i.test(msg)) return "连不上面板，检查网络后再试一次";
  if (msg.includes("节点名已存在")) return "已经有一台叫这个名字的中转机，换个名字";
  if (msg.includes("节点名长度")) return "名字太长，改短一点";
  if (msg.includes("版本不支持")) return "这台机器上的程序太旧，先升级它再打开隧道出口";
  const used = /端口 (\d+) 已被该节点上的规则 (\S+) 占用/.exec(msg);
  if (used) return `端口 ${used[1]} 已经被转发 ${used[2]} 用了，换一个端口`;
  const exit = /(\d+) 条规则/.exec(msg);
  if (exit && msg.includes("隧道出口")) return `还有 ${exit[1]} 条转发用它当隧道出口，先把这些转发改成直连或换个出口`;
  return msg;
}
