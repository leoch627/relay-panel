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

// 与后端校验一致；Token 只写不读，留空表示沿用已保存的
export function alertFormError(f: AlertForm, s: AlertSettings): string | null {
  const token = f.token.trim();
  if (token && !/^\d{3,20}:[A-Za-z0-9_-]{20,100}$/.test(token)) return "Bot Token 格式不对，应类似 123456789:AAE…";
  if (f.chat_id.trim() && !/^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,63})$/.test(f.chat_id.trim())) return "Chat ID 应为数字（群组以 - 开头）或 @频道名";
  for (const m of [f.node_minutes, f.rule_minutes]) {
    if (!/^\d{1,3}$/.test(m.trim()) || +m < 1 || +m > 120) return "分钟数需在 1-120 之间";
  }
  const base = f.api_base.trim().replace(/\/+$/, "") || "https://api.telegram.org";
  if (s.token_set && !token && base !== s.api_base) return "更换 API 地址时需要重新填写 Bot Token";
  return null;
}

export function alertFormDirty(f: AlertForm, s: AlertSettings): boolean {
  const saved = toAlertForm(s);
  return (Object.keys(saved) as (keyof AlertForm)[]).some((k) => f[k] !== saved[k]);
}

export function alertPayload(f: AlertForm) {
  return { ...f, token: f.token.trim(), chat_id: f.chat_id.trim(), api_base: f.api_base.trim(), node_minutes: +f.node_minutes, rule_minutes: +f.rule_minutes };
}
