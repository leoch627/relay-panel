import assert from "node:assert/strict";
import test from "node:test";
import { loadTS } from "./load-ts.mjs";

const { toAlertForm, alertFormError, alertFormDirty, alertPayload, alertSetupErrors, alertSendAdvice } = await loadTS("../src/lib/alertForm.ts");

const saved = {
  enabled: true, token_set: true, token_hint: "123456789:••••••", chat_id: "42", api_base: "https://api.telegram.org",
  node: true, probe: true, quota: true, down: false, node_minutes: 3, rule_minutes: 5, last_ok: "", last_error: "",
};
const token = "123456789:AAEabcdefghijklmnopqrstuvwxyz012345";

test("saved settings load clean, without the token", () => {
  const f = toAlertForm(saved);
  assert.equal(f.token, "");
  assert.equal(alertFormDirty(f, saved), false);
  assert.equal(alertFormError(f, saved), null);
  assert.equal(alertFormDirty({ ...f, down: true }, saved), true);
  assert.equal(alertFormDirty({ ...f, token }, saved), true);
});

test("invalid values are rejected like the backend does", () => {
  const f = toAlertForm(saved);
  assert.match(alertFormError({ ...f, token: "abc" }, saved), /Token/);
  assert.match(alertFormError({ ...f, chat_id: "a b" }, saved), /Chat ID/);
  for (const chat_id of ["-1001234567890", "@my_channel", "", " 42 "]) assert.equal(alertFormError({ ...f, chat_id }, saved), null, chat_id);
  for (const m of ["", "0", "121", "1.5", "-3"]) assert.match(alertFormError({ ...f, rule_minutes: m }, saved), /分钟/, m);
});

test("changing the API base needs the token again", () => {
  const f = { ...toAlertForm(saved), api_base: "https://tg.example" };
  assert.match(alertFormError(f, saved), /重新填写/);
  assert.equal(alertFormError({ ...f, token }, saved), null);
  assert.equal(alertFormError({ ...f, api_base: "https://api.telegram.org/" }, saved), null);
  assert.equal(alertFormError({ ...f, api_base: "" }, saved), null);
});

test("payload is trimmed and numeric", () => {
  const p = alertPayload({ ...toAlertForm(saved), token: ` ${token} `, node_minutes: "10" });
  assert.equal(p.token, token);
  assert.equal(p.node_minutes, 10);
});

test("saving untouched settings sends back exactly what was stored", () => {
  const odd = { ...saved, api_base: "https://tg.example/x", chat_id: "@ops_room", node: false, node_minutes: 17, rule_minutes: 90 };
  const { token: sent, ...rest } = alertPayload(toAlertForm(odd));
  assert.equal(sent, "");
  for (const k of Object.keys(rest)) assert.deepEqual(rest[k], odd[k], k);
});

test("setup asks for whichever of token and chat id is missing", () => {
  const fresh = { ...saved, enabled: false, token_set: false, token_hint: "", chat_id: "" };
  const e = alertSetupErrors(toAlertForm(fresh), fresh);
  assert.match(e.token, /BotFather/);
  assert.match(e.chat_id, /userinfobot/);
  assert.deepEqual(alertSetupErrors({ ...toAlertForm(fresh), token, chat_id: "42" }, fresh), {});
  assert.deepEqual(alertSetupErrors(toAlertForm(saved), saved), {});
});

test("send failures come with a next step", () => {
  assert.match(alertSendAdvice("发送失败：Bot Token 不正确或已失效"), /重新粘贴/);
  assert.match(alertSendAdvice("发送失败：找不到这个 Chat ID，请先在 Telegram 里给机器人发一条 /start"), /核对 Chat ID/);
  assert.match(alertSendAdvice("发送失败：连接 Telegram 超时，请确认主控能访问 API 地址"), /高级/);
  assert.match(alertSendAdvice("发送失败：Telegram 限流，稍后重试"), /几分钟/);
});
