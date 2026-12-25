import type { AlertSettings } from "@/api";

export interface AlertForm {
  token: string; chat_id: string; api_base: string;
  node: boolean; probe: boolean; quota: boolean; down: boolean;
  node_minutes: string; rule_minutes: string;
}

export function toAlertForm(s: AlertSettings): AlertForm {
  return {
    token: "", chat_id: s.chat_id, api_base: s.api_base,
    node: s.node, probe: s.probe, quota: s.quota, down: s.down,
    node_minutes: String(s.node_minutes), rule_minutes: String(s.rule_minutes),
  };
}

export type AlertField = "token" | "chat_id" | "minutes" | "api_base";

const baseOf = (f: AlertForm) => f.api_base.trim().replace(/\/+$/, "") || "https://api.telegram.org";

// 后端不允许只换 API 地址而沿用旧 Token
export function alertNeedsToken(f: AlertForm, s: AlertSettings): boolean {
  return !f.token.trim() && (!s.token_set || baseOf(f) !== s.api_base);
}

// 与后端校验一致；Token 只写不读，留空表示沿用已保存的
export function alertFieldErrors(f: AlertForm, s: AlertSettings): Partial<Record<AlertField, string>> {
  const e: Partial<Record<AlertField, string>> = {};
  const token = f.token.trim(), chat = f.chat_id.trim();
  if (token && !/^\d{3,20}:[A-Za-z0-9_-]{20,100}$/.test(token)) e.token = "Token 格式不对，请从 @BotFather 完整复制，类似 123456789:AAE…";
  else if (s.token_set && alertNeedsToken(f, s)) e.token = "更换 API 地址时需要重新填写 Token";
  if (chat && !/^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,63})$/.test(chat)) e.chat_id = "Chat ID 应为数字，群组以 - 开头，频道填 @频道名";
  if ([f.node_minutes, f.rule_minutes].some((m) => !/^\d{1,3}$/.test(m.trim()) || +m < 1 || +m > 120)) e.minutes = "分钟数需在 1-120 之间";
  return e;
}

export function alertFormError(f: AlertForm, s: AlertSettings): string | null {
  const e = alertFieldErrors(f, s);
  return e.token || e.chat_id || e.minutes || null;
}

// 开启通知时两项都要有，空着的给出下一步
export function alertSetupErrors(f: AlertForm, s: AlertSettings): Partial<Record<AlertField, string>> {
  const e = alertFieldErrors(f, s);
  if (!e.token && alertNeedsToken(f, s)) e.token = "请粘贴 @BotFather 给你的 Token";
  if (!e.chat_id && !f.chat_id.trim()) e.chat_id = "请填写 Chat ID，可以向 @userinfobot 查询";
  return e;
}

/** 把后端的发送错误换成下一步该做什么 */
export function alertSendAdvice(message: string): string {
  if (/Token/.test(message)) return "点「修改」，重新粘贴 @BotFather 给你的 Token。";
  if (/Chat ID|\/start|chat not found/i.test(message)) return "先在 Telegram 里给机器人发 /start，再核对 Chat ID，然后重新测试。";
  if (/限流/.test(message)) return "过几分钟再测试。";
  if (/连不上|超时|API 地址/.test(message)) return "面板这台机器可能访问不了 Telegram，可以在「高级」里换一个 API 地址。";
  return "核对 Token 和 Chat ID，然后重新测试。";
}

export function alertFormDirty(f: AlertForm, s: AlertSettings): boolean {
  const saved = toAlertForm(s);
  return (Object.keys(saved) as (keyof AlertForm)[]).some((k) => f[k] !== saved[k]);
}

export function alertPayload(f: AlertForm) {
  return { ...f, token: f.token.trim(), chat_id: f.chat_id.trim(), api_base: f.api_base.trim(), node_minutes: +f.node_minutes, rule_minutes: +f.rule_minutes };
}
