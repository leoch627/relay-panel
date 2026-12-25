import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import ts from "typescript";

// problems.ts 依赖 ruleState.ts，拼成一个模块再加载
const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
const src = (await read("../src/lib/ruleState.ts")) + (await read("../src/lib/problems.ts")).replace(/^import .*$/gm, "");
const { outputText } = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext } });
const { findProblems } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);

const rule = (tag, x = {}) => ({ tag, node_id: 1, node_name: "HK", remote_host: "192.0.2.1", desired_state: "running", status: { active: "active" }, stats: {}, ...x });
const node = (id, x = {}) => ({ id, name: `N${id}`, online: true, last_seen: "2026-01-01T00:00:00Z", ...x });
const off = { status: { active: "node-offline" } };

test("健康时没有问题，已停止和软探测失败不算问题", () => {
  const rules = [rule("a"), rule("b", { desired_state: "stopped", status: { active: "inactive" }, probe: { ok: false } }), rule("c", { probe: { ok: false, soft: true } })];
  assert.deepEqual(findProblems(rules, [node(1)], true), []);
});

test("中转机离线只报一条，不逐条列转发", () => {
  const rules = [rule("a", off), rule("b", off), rule("t", { node_id: 2, tunnel_exit_id: 1, tunnel: { active: "inactive" } })];
  const got = findProblems(rules, [node(1, { online: false }), node(2)], true);
  assert.deepEqual(got.map((p) => [p.key, p.to]), [["n-1", "nodes"]]);
  assert.match(got[0].fix, /影响 3 条转发/);
  // 节点列表还没更新时也只报一条
  assert.equal(findProblems(rules.slice(0, 2), [node(1), node(2)], true).length, 1);
});

test("普通用户不会被带到中转机页", () => {
  const got = findProblems([rule("a", off), rule("b", off)], [node(1, { online: false }), node(9, { online: false })], false);
  assert.equal(got.length, 1);
  assert.equal(got[0].to, "rules?q=HK");
});

test("同一台落地机合并，转发问题带名称跳转，红色在前", () => {
  const bad = { probe: { ok: false } };
  const got = findProblems([rule("a", bad), rule("b", bad), rule("q", { over_quota: true }), rule("f", { status: { active: "failed" } })], [node(1)], true);
  assert.deepEqual(got.map((p) => [p.key, p.to]), [["q-q", "rules?q=q"], ["s-f", "rules?q=f"], ["p-192.0.2.1", "rules?q=192.0.2.1"]]);
});

test("内存只在快满时提醒", () => {
  assert.equal(findProblems([], [], true, { mem_total: 100, mem_avail: 50 }).length, 0);
  assert.equal(findProblems([], [], true, { mem_total: 100, mem_avail: 3 })[0].to, "system");
});
