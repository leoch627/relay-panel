import assert from "node:assert/strict";
import test from "node:test";
import { loadTS } from "./load-ts.mjs";

const { toAlertForm, alertFormError, alertFormDirty, alertPayload } = await loadTS("../src/lib/alertForm.ts");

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
