import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../src/", import.meta.url));
const out = await build({
  entryPoints: [`${root}lib/topology.ts`], bundle: true, format: "esm", platform: "node", write: false, alias: { "@": root },
});
const { shortNames, worstKind, buildTopology, boxRows, groupStatus, groupDetail, ruleStatus, mergeFailures } =
  await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);

const R = (tag, node, x = {}) => ({
  tag, listen_ip: "", listen_port: 20001, remote_host: "1.2.3.4", remote_tcp_port: 443, remote_udp_port: 443, enable_tcp: true, enable_udp: true,
  node_id: node, node_name: `HK-ali-${node}`, desired_state: "running", status: { active: "active" }, stats: { conns: 1, udp: 1 }, probe: { ok: true, ms: 10 }, ...x,
});
const G = (group, nodes, x) => nodes.map((n) => R(`${group}-${n}`, n, { group, ...x }));
const bad = { probe: { ok: false, ms: 0, err: "dial: refused" } }, soft = { probe: { ok: false, soft: true, ms: 0 } }, stop = { desired_state: "stopped" };
const off = { status: { active: "node-offline" } };

test("节点名缩写", () => {
  assert.equal(shortNames(["HK-ali-2", "HK-ali-10", "HK-ali-1", "HK-ali-3"]), "HK-ali-1…3, HK-ali-10");
  assert.equal(shortNames(["b", "a1", "a2"]), "a1, a2, b");
});

test("组的连线取最差成员", () => {
  assert.equal(worstKind([R("a", 1), R("b", 2, soft), R("c", 3, bad)]), "fail");
  assert.equal(worstKind([R("a", 1, stop), R("b", 2, soft)]), "soft");
  assert.equal(worstKind([R("a", 1, stop), R("b", 2)]), "run");
  assert.equal(worstKind([R("a", 1, stop), R("b", 2, stop)]), "stop");
  const broken = R("a", 1, { tunnel: { exit_name: "x", active: "inactive" } });
  assert.equal(worstKind([broken]), "fail");
  assert.equal(ruleStatus(broken), "隧道断开");
});

test("节点相同的组共用一个框，单条规则留在节点框", () => {
  const rules = [...G("b", [1, 2, 3]), ...G("a", [3, 2, 1]), ...G("c", [1, 2]), ...G("solo", [4]), R("x", 1)];
  const t = buildTopology(rules);
  assert.deepEqual(t.boxes.map((b) => [b.id, b.groups.map((g) => g.name), b.rules.map((r) => r.tag)]), [
    ["cluster:1,2,3", ["a", "b"], []], ["cluster:1,2", ["c"], []], ["node:1", [], ["x"]], ["node:4", [], ["solo-4"]],
  ]);
  assert.equal(t.boxes[0].label, "HK-ali-1…3");
  assert.deepEqual([t.groups, t.nodes, t.remotes.length], [3, 4, 1]);
});

test("收起一条线，展开后每个节点一条", () => {
  const [box] = buildTopology([...G("a", [10, 2, 1]), ...G("b", [1, 2, 10])]).boxes;
  const closed = boxRows(box, new Set());
  assert.deepEqual(closed.map((r) => [r.id, r.edges.length]), [["group:a", 1], ["group:b", 1]]);
  const open = boxRows(box, new Set(["a"]));
  assert.deepEqual(open.map((r) => [r.id, r.edges.length]), [["group:a", 0], ["1/a-1", 1], ["2/a-2", 1], ["10/a-10", 1], ["group:b", 1]]);
});

test("目标不一致时每个目标一条线，只有走异常成员的线变色", () => {
  const [box] = buildTopology([...G("a", [1, 2]), ...G("a", [3], { ...bad, remote_host: "5.6.7.8" })]).boxes;
  assert.deepEqual(boxRows(box, new Set())[0].edges.map((e) => [e.to, e.kind]), [["1.2.3.4:443", "run"], ["5.6.7.8:443", "fail"]]);
});

test("组状态和离线统计", () => {
  const box = (...r) => buildTopology(r).boxes[0];
  assert.equal(groupStatus(box(...G("a", [1, 2])).groups[0]), "10 ms");
  const s = box(...G("a", [1]), ...G("a", [2], soft)).groups[0];
  assert.equal(groupStatus(s), "1/2 无响应");
  assert.equal(groupDetail(s), "HK-ali-2: UDP 无响应");
  const o = box(...G("a", [1]), ...G("a", [2], off));
  assert.deepEqual(o.offline.map((n) => n.id), [2]);
  assert.equal(groupStatus(o.groups[0]), "1/2 异常");
});

test("探测失败按组和错误合并", () => {
  const rules = [...G("a", [1, 2], bad), ...G("a", [3], { probe: { ok: false, err: "timeout" } }), ...G("a", [4]), R("x", 1, bad), R("y", 1, bad)];
  const f = mergeFailures(rules.filter((r) => !r.probe.ok), rules);
  assert.deepEqual(f.map((x) => [x.group, x.rules.map((r) => r.tag)]), [["a", ["a-1", "a-2"]], [undefined, ["a-3"]], [undefined, ["x"]], [undefined, ["y"]]]);
});
