import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../src/", import.meta.url));
const out = await build({
  stdin: { contents: `export * from "./lib/ruleGroups";`, resolveDir: root },
  bundle: true, format: "esm", platform: "node", write: false, alias: { "@": root },
});
const { buildRuleRows, refreshRows, summarizeGroup, groupRowId } =
  await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);

const R = (tag, x = {}) => ({
  tag, listen_ip: "0.0.0.0", listen_port: 20001, remote_host: "1.2.3.4", remote_tcp_port: 443, remote_udp_port: 443, enable_tcp: true, enable_udp: true,
  remark: "", node_id: 1, node_name: "HK", desired_state: "running", rate_limit_kbps: 0, traffic_quota_bytes: 0, over_quota: false, proxy_protocol: 0,
  status: { active: "active" }, stats: { up: 1, down: 2, conns: 1, udp: 0 }, probe: { ok: true, ms: 10 }, owner: "admin", ...x,
});
const G = (name, nodes, x = {}) => nodes.map((n) => R(`${name}-n${n}`, { group: name, node_id: n, node_name: `HK-${n}`, ...x }));
const ids = (rows) => rows.map((r) => r.id);

test("同组合并成一行，展开后按节点顺序列出成员", () => {
  const rules = [...G("a", [10, 7, 8]), R("solo"), R("a", { node_id: 9 })];
  assert.deepEqual(ids(buildRuleRows(rules, rules, new Set(), null, "asc")), ["group:a", "solo", "a"]);
  const rows = buildRuleRows(rules, rules, new Set([groupRowId("a")]), null, "asc");
  assert.deepEqual(ids(rows), ["group:a", "a-n7", "a-n8", "a-n10", "solo", "a"]);
  assert.deepEqual(rows[0].tags, ["a-n10", "a-n7", "a-n8"]);
  assert.ok(rows[1].child && !rows[4].child);
});

test("筛选后只剩一条时直接显示该规则，多条时组行只带符合的标签", () => {
  const g = G("a", [7, 8, 9]);
  assert.deepEqual(ids(buildRuleRows([g[1]], g, new Set(), null, "asc")), ["a-n8"]);
  const [row] = buildRuleRows(g.slice(0, 2), g, new Set(), null, "asc");
  assert.deepEqual(row.tags, ["a-n7", "a-n8"]);
  assert.equal(row.group.members.length, 3);
});

test("组内只剩一个节点时按单条规则显示", () => {
  const g = G("a", [7]);
  assert.equal(buildRuleRows(g, g, new Set(), null, "asc")[0].group, undefined);
});

test("组行按合计流量排序", () => {
  const rules = [R("big", { stats: { up: 2, down: 3, conns: 0, udp: 0 } }), ...G("a", [7, 8, 9])];
  assert.deepEqual(ids(buildRuleRows(rules, rules, new Set(), "traffic", "desc")), ["group:a", "big"]);
  assert.deepEqual(ids(buildRuleRows(rules, rules, new Set(), "traffic", "asc")), ["big", "group:a"]);
});

test("汇总状态：异常优先于停止，配置不一致标出来", () => {
  const g = G("a", [7, 8, 9]);
  assert.equal(summarizeGroup("a", g).label, "");
  g[1] = { ...g[1], desired_state: "stopped", status: { active: "inactive" } };
  assert.equal(summarizeGroup("a", g).label, "1/3 停止");
  g[2] = { ...g[2], probe: { ok: false, ms: 0, err: "dial tcp 1.2.3.4:443: connect: connection refused" }, listen_port: 20002 };
  const s = summarizeGroup("a", g);
  assert.equal(s.label, "1/3 异常");
  assert.equal(s.tone, "destructive");
  assert.match(s.detail, /HK-9: connection refused/);
  assert.deepEqual([...s.mixed], ["listen"]);
  assert.equal(s.up, 3);
});

test("编辑期间行序不变，数据用最新的", () => {
  const g = G("a", [7, 8]), rows = buildRuleRows(g, g, new Set(), null, "asc");
  const next = refreshRows(rows, g.map((r) => ({ ...r, listen_port: 30000 })));
  assert.deepEqual(ids(next), ["group:a"]);
  assert.equal(next[0].rule.listen_port, 30000);
});
