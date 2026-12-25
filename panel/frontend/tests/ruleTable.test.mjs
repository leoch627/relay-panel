import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// 这些 lib 互相引用，用 vite 自带的 esbuild 打成一个模块再测
const root = fileURLToPath(new URL("../src/", import.meta.url));
const out = await build({
  stdin: { contents: ["ruleQuery", "ruleEdit", "ruleBatch", "ruleTable"].map((f) => `export * from "./lib/${f}";`).join("\n"), resolveDir: root },
  bundle: true, format: "esm", platform: "node", write: false, alias: { "@": root },
});
const { parseQuery, matchQuery, toggleToken, hasToken, parseEdit, editText, fmtTarget, fmtListen, listenConflict, planBatch, runSerial, sortRuleRows, layoutColumns, parseLimit, parseQuota } =
  await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);

const G = 1073741824;
const R = (tag, x = {}) => ({
  tag, listen_ip: "0.0.0.0", listen_port: 20001, remote_host: "1.2.3.4", remote_tcp_port: 443, remote_udp_port: 443, enable_tcp: true, enable_udp: true,
  remark: "", node_id: 1, node_name: "HK-aws", desired_state: "running", rate_limit_kbps: 0, traffic_quota_bytes: 0, over_quota: false, proxy_protocol: 0,
  status: { active: "active" }, stats: { up: 1, down: 2, conns: 1, udp: 0 }, probe: { ok: true, ms: 10 }, owner: "admin", ...x,
});
const hit = (r, q) => matchQuery(r, parseQuery(q));

test("搜索语法", () => {
  const r = R("a", { proxy_protocol: 2, remark: "联通 9929", node_name: "HK aws" });
  assert.ok(hit(r, "node:hk port:20001 proxy:v2 1.2.3"));
  assert.ok(hit(r, "proxy:v1 proxy:v2"));
  assert.ok(!hit(r, "proxy:v1"));
  assert.ok(!hit(r, "-proxy:v2"));
  assert.ok(hit(r, 'node:"hk aws"'));
  assert.ok(hit(r, "1.2.3.4:443"));
  assert.ok(hit(r, ":20001"));
  assert.ok(hit(r, "联通 9929"));
  assert.ok(hit(r, "node:"));
  assert.ok(hit(r, "port:20000-20010") && !hit(r, "port:2000"));
  assert.ok(hit(R("b", { status: { active: "node-offline" } }), "state:issue state:stopped"));
  assert.ok(hit(R("b", { probe: { ok: false, ms: 0 } }), "probe:fail"));
  assert.ok(!hit(R("b"), "limit:on") && hit(R("b"), "limit:off"));
});
test("筛选 chip 就是切换 token，不动其他内容", () => {
  assert.equal(toggleToken("foo", "proxy:v2"), "foo proxy:v2");
  assert.equal(toggleToken("proxy:v2 foo", "proxy:v2"), "foo");
  assert.ok(hasToken("a proxy:v2", "proxy:v2"));
});

test("监听和目标的紧凑写法", () => {
  assert.equal(fmtListen(R("a")), ":20001");
  assert.equal(fmtListen(R("a", { listen_ip: "::1" })), "[::1]:20001");
  assert.equal(fmtTarget(R("a", { remote_udp_port: 9443 })), "1.2.3.4:443/u9443");
  assert.equal(fmtTarget(R("a", { enable_tcp: false, remote_tcp_port: 0, remote_udp_port: 53 })), "1.2.3.4:53");
});
test("目标编辑：端口跟随语义", () => {
  const p = (x, t) => parseEdit(R("a", x), "target", t);
  assert.deepEqual(p({}, "h.example:8443").patch, { remote_host: "h.example", remote_tcp_port: 8443, remote_udp_port: 8443 });
  assert.deepEqual(p({}, "[2001:db8::1]:443").patch, { remote_host: "2001:db8::1" });
  assert.deepEqual(p({}, "2001:db8::1").patch, { remote_host: "2001:db8::1" });
  assert.deepEqual(p({ remote_udp_port: 9443 }, "1.2.3.4:8443").patch, { remote_tcp_port: 8443 });
  assert.deepEqual(p({ remote_udp_port: 9443 }, "1.2.3.4:443/u443").patch, { remote_udp_port: 443 });
  assert.deepEqual(p({ enable_tcp: false, remote_tcp_port: 0, remote_udp_port: 53 }, "1.2.3.4:54").patch, { remote_udp_port: 54 });
  assert.deepEqual(p({ enable_udp: false, remote_udp_port: 0 }, ":80").patch, { remote_tcp_port: 80 });
  assert.ok(p({}, "h:99999").error);
  assert.ok(p({}, "h:").error);
  assert.ok(p({}, "").error);
  assert.ok(p({ enable_udp: false }, "h:1/u2").error);
});
test("监听编辑", () => {
  const p = (t, x) => parseEdit(R("a", x), "listen", t);
  assert.deepEqual(p("20002").patch, { listen_port: 20002 });
  assert.deepEqual(p("20002", { listen_ip: "10.0.0.5" }).patch, { listen_port: 20002 });
  assert.deepEqual(p("10.0.0.5:20001").patch, { listen_ip: "10.0.0.5" });
  assert.ok(p("0").error && p("70000").error && p("abc").error);
});
test("限速、配额解析，未改动不产生 patch", () => {
  assert.equal(parseLimit("100").kbps, 12800);
  assert.equal(parseLimit("333 KB/s").kbps, 333);
  assert.equal(parseLimit("12.5MB/s").kbps, 12800);
  assert.equal(parseLimit("").kbps, 0);
  assert.ok(parseLimit("abc").error && parseLimit("0.0001").error && parseLimit("Mbps").error);
  assert.equal(parseQuota("1.5T").bytes, 1.5 * 1024 * G);
  assert.equal(parseQuota("0").bytes, 0);
  assert.ok(parseQuota("-1").error);
  const r = R("a", { traffic_quota_bytes: 500 * G + 12345, rate_limit_kbps: 333 });
  for (const f of ["listen", "target", "remark", "limit", "quota", "proxy"]) assert.deepEqual(parseEdit(r, f, editText(r, f)).patch, {}, f);
  assert.deepEqual(parseEdit(r, "quota", "").patch, { traffic_quota_bytes: 0 });
});
test("监听冲突按组内每台节点检查", () => {
  const g = [R("g1", { group: "g" }), R("g2", { group: "g", node_id: 2 })];
  const all = [...g, R("x", { node_id: 2, listen_port: 5 })];
  assert.equal(listenConflict(g, all, { listen_port: 5 }).tag, "x");
  assert.equal(listenConflict(g, all, { listen_port: 6 }), undefined);
  assert.equal(listenConflict(g, all, { remark: "y" }), undefined);
});

test("批量计划：同组一次、无变化跳过、统计重启", () => {
  const all = [R("g1", { group: "g" }), R("g2", { group: "g", node_id: 2 }), R("s", { listen_port: 3, desired_state: "stopped" }), R("u", { listen_port: 4, enable_tcp: false }), R("p", { listen_port: 5, proxy_protocol: 2 })];
  const p = planBatch(all, all, { proxy_protocol: 2 });
  assert.deepEqual(p.items.map((i) => [i.rule.tag, i.patch]), [["g1", { proxy_protocol: 2 }], ["s", { proxy_protocol: 2 }]]);
  assert.deepEqual([p.instances, p.restarts, p.unchanged, p.skipped[0].rule.tag], [3, 2, 1, "u"]);
  assert.equal(planBatch(all, all, { host: { from: "9.9.9.9", to: "8.8.8.8" } }).unchanged, 4);
  assert.deepEqual(planBatch([all[2]], all, { host: { from: "", to: "8.8.8.8" } }).items[0].patch, { remote_host: "8.8.8.8" });
});
test("批量改监听 IP 时同批互相冲突会拦下", () => {
  const all = [R("a", { listen_ip: "10.0.0.1" }), R("b", { listen_ip: "10.0.0.2" })];
  const p = planBatch(all, all, { listen_ip: "0.0.0.0" });
  assert.equal(p.items.length, 0);
  assert.equal(p.skipped.length, 2);
});
test("串行执行汇总失败原文", async () => {
  const seen = [];
  const r = await runSerial([1, 2, 3], async (n) => { seen.push(n); if (n === 2) throw new Error("boom"); });
  assert.deepEqual(seen, [1, 2, 3]);
  assert.deepEqual(r, { done: 3, failed: [{ item: 2, error: "boom" }] });
});

test("排序：缺失值恒在最后，数字自然序", () => {
  const rs = [R("us-10"), R("us-2", { probe: null }), R("us-1", { probe: { ok: true, ms: 5 } })];
  assert.deepEqual(sortRuleRows(rs, "tag", "asc").map((r) => r.tag), ["us-1", "us-2", "us-10"]);
  assert.deepEqual(sortRuleRows(rs, "latency", "desc").map((r) => r.tag), ["us-10", "us-1", "us-2"]);
  assert.equal(sortRuleRows(rs, null, "asc"), rs);
});
test("列宽不够时按次序收起，用户固定的不收", () => {
  const w = Object.fromEntries(["node", "port", "target", "proto", "proxy", "tunnel", "limit", "traffic", "conns", "latency", "state", "owner"].map((k) => [k, 50]));
  const all = Object.keys(w);
  assert.deepEqual([...layoutColumns(700, w, 100, {}, all).merged], []);
  assert.deepEqual([...layoutColumns(600, w, 100, {}, all).merged], ["owner", "state"]);
  assert.deepEqual([...layoutColumns(600, w, 100, { owner: true }, all).merged], ["state", "tunnel"]);
  assert.deepEqual([...layoutColumns(700, w, 100, {}, all, 500).merged], ["owner", "state", "tunnel"]);
  assert.ok(!layoutColumns(700, w, 100, { node: false }, all).cols.includes("node"));
});
