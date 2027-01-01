import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadTS } from "./load-ts.mjs";

const { ssoErrorMessage, stripSsoError } = await loadTS("../src/lib/sso.ts");

test("every backend error code has its own message", async () => {
  const go = await readFile(new URL("../../oidc.go", import.meta.url), "utf8");
  const codes = [...go.matchAll(/^\toidcErr\w+\s*= "(\w+)"/gm)].map((m) => m[1]);
  assert.equal(codes.length, 7);
  for (const code of codes) assert.notEqual(ssoErrorMessage(`?sso_error=${code}`), "SSO 登录失败", code);
});

test("unknown codes are never echoed", () => {
  assert.equal(ssoErrorMessage(""), "");
  assert.equal(ssoErrorMessage("?sso_error=<b>x</b>"), "SSO 登录失败");
  assert.equal(ssoErrorMessage("?sso_error=constructor"), "SSO 登录失败");
});

test("strip only removes sso_error", () => {
  assert.equal(stripSsoError("?sso_error=state"), "");
  assert.equal(stripSsoError("?a=1&sso_error=state"), "?a=1");
});
