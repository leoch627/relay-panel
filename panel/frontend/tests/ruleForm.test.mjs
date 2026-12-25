import assert from "node:assert/strict";
import test from "node:test";
import { loadTS } from "./load-ts.mjs";

const { splitHostPort, autoTag, pickFreePort, rateToKBps, rateFromKBps, rateError, sortRules, entryAddress, listenersConflict, applyPastedPort,
  fromRule, toBody, parseTarget, withProto, withTunnel, diffBody, saveImpact, emptyRuleForm, emptyRuleOrigin } = await loadTS("../src/lib/ruleForm.ts");

test("pasted host:port is split, bare hosts are left alone", () => {
  assert.deepEqual(splitHostPort("1.2.3.4:443"), { host: "1.2.3.4", port: "443" });
  assert.deepEqual(splitHostPort(" host.example:8443 "), { host: "host.example", port: "8443" });
  assert.deepEqual(splitHostPort("[2001:db8::1]:53"), { host: "2001:db8::1", port: "53" });
  assert.deepEqual(splitHostPort("https://host.example:443/path"), { host: "host.example", port: "443" });
  for (const s of ["1.2.3.4", "host.example", "2001:db8::1", "host:0", "host:70000", "a b:80"]) assert.equal(splitHostPort(s), null, s);
});

test("automatic tags are valid and unique", () => {
  assert.equal(autoTag("HK-CMI-1", "20001", []), "HK-CMI-1-20001");
  assert.equal(autoTag("香港 CMI", 443, []), "CMI-443");
  assert.equal(autoTag("香港", 443, []), "r-443");
  assert.equal(autoTag("HK", 443, ["HK-443", "HK-443-2"]), "HK-443-3");
  const long = autoTag("a".repeat(40), 65535, []);
  assert.ok(/^[A-Za-z0-9_-]{1,32}$/.test(long), long);
});

test("free port avoids ports in use", () => {
  let i = 0;
  const seq = [0, 0, 0.5];
  const p = pickFreePort([20000], () => seq[i++] ?? 0.5);
  assert.notEqual(p, 20000);
  assert.ok(p >= 20000 && p <= 59999);
  assert.equal(pickFreePort([1, 2], () => 0, 1, 3), 3);
  assert.equal(pickFreePort([1, 2, 3], () => 0, 1, 3), 0);
});

test("rate units convert to KB/s and back without changing stored values", () => {
  assert.equal(rateToKBps("100", "mbps"), 12800);
  assert.equal(rateToKBps("10", "mbs"), 10240);
  assert.equal(rateToKBps("512", "kbs"), 512);
  assert.equal(rateToKBps("", "mbps"), 0);
  assert.equal(rateToKBps("-1", "mbps"), null);
  assert.equal(rateToKBps("abc", "kbs"), null);
  assert.deepEqual(rateFromKBps(12800), { value: "100", unit: "mbps" });
  assert.deepEqual(rateFromKBps(1000), { value: "1000", unit: "kbs" });
  assert.deepEqual(rateFromKBps(0), { value: "", unit: "mbps" });
  for (const kb of [1, 100, 1000, 10240, 12800, 99999]) {
    const { value, unit } = rateFromKBps(kb);
    assert.equal(rateToKBps(value, unit), kb, String(kb));
  }
});

test("sorting by traffic, port and latency", () => {
  const rows = [
    { tag: "a", listen_port: 3, node_name: "x", stats: { up: 1, down: 1 }, probe: { ok: true, ms: 50 } },
    { tag: "b", listen_port: 1, node_name: "y", stats: { up: 10, down: 0 }, probe: null },
    { tag: "c", listen_port: 2, node_name: "z", stats: null, probe: { ok: true, ms: 20 } },
  ];
  assert.deepEqual(sortRules(rows, "port", "asc").map((r) => r.tag), ["b", "c", "a"]);
  assert.deepEqual(sortRules(rows, "traffic", "desc").map((r) => r.tag), ["b", "a", "c"]);
  assert.deepEqual(sortRules(rows, "latency", "asc").map((r) => r.tag), ["c", "a", "b"]);
  assert.deepEqual(sortRules(rows, "latency", "desc").map((r) => r.tag), ["a", "c", "b"]);
  assert.equal(sortRules(rows, null, "asc"), rows);
});

test("entry address prefers the node address", () => {
  assert.equal(entryAddress("0.0.0.0", 20001, "hk.example.com"), "hk.example.com:20001");
  assert.equal(entryAddress("10.0.0.5", 20001, "203.0.113.1"), "203.0.113.1:20001");
  assert.equal(entryAddress("203.0.113.7", 20001, ""), "203.0.113.7:20001");
  assert.equal(entryAddress("::", 20001, "2001:db8::1"), "[2001:db8::1]:20001");
  assert.equal(entryAddress("0.0.0.0", 20001, undefined), null);
});

test("tiny positive rate limits are rejected instead of becoming unlimited", () => {
  assert.equal(rateToKBps("0.001", "mbps"), 0);
  assert.match(rateError("0.001", "mbps"), /最小/);
  assert.match(rateError("0.4", "kbs"), /最小/);
  assert.equal(rateError("0.008", "mbps"), null); // rounds to 1 KB/s
  assert.equal(rateError("0", "mbps"), null);
  assert.equal(rateError("", "mbps"), null);
  assert.equal(rateError("abc", "mbps"), "请输入非负数字");
});

test("listener conflicts match the server's rules", () => {
  const base = { node_id: 1, listen_ip: "0.0.0.0", listen_port: 28001, enable_tcp: true, enable_udp: true };
  assert.equal(listenersConflict(base, { ...base }), true);
  // separate protocols can share a port
  assert.equal(listenersConflict({ ...base, enable_udp: false }, { ...base, enable_tcp: false }), false);
  // different nodes / ports never conflict
  assert.equal(listenersConflict(base, { ...base, node_id: 2 }), false);
  assert.equal(listenersConflict(base, { ...base, listen_port: 28002 }), false);
  // two specific IPv4 addresses can share; wildcard IPv4 overlaps any IPv4
  assert.equal(listenersConflict({ ...base, listen_ip: "10.0.0.1" }, { ...base, listen_ip: "10.0.0.2" }), false);
  assert.equal(listenersConflict({ ...base, listen_ip: "10.0.0.1" }, base), true);
  assert.equal(listenersConflict({ ...base, listen_ip: "10.0.0.1" }, { ...base, listen_ip: "" }), true);
  // "::" overlaps everything, 0.0.0.0 does not overlap a specific IPv6
  assert.equal(listenersConflict({ ...base, listen_ip: "::" }, { ...base, listen_ip: "10.0.0.1" }), true);
  assert.equal(listenersConflict(base, { ...base, listen_ip: "2001:db8::1" }), false);
});

test("a pasted host:port updates the port of the active protocol", () => {
  const tcp = { enable_tcp: true, enable_udp: false, remote_tcp_port: "443", remote_udp_port: "" };
  assert.deepEqual(applyPastedPort(tcp, "8443"), { next: { ...tcp, remote_tcp_port: "8443" }, keptUdp: false });
  const udp = { enable_tcp: false, enable_udp: true, remote_tcp_port: "", remote_udp_port: "53" };
  assert.equal(applyPastedPort(udp, "5353").next.remote_udp_port, "5353");
  const both = { enable_tcp: true, enable_udp: true, remote_tcp_port: "443", remote_udp_port: "" };
  assert.deepEqual(applyPastedPort(both, "8443"), { next: { ...both, remote_tcp_port: "8443" }, keptUdp: false });
  const follows = { enable_tcp: true, enable_udp: true, remote_tcp_port: "443", remote_udp_port: "443" };
  assert.deepEqual(applyPastedPort(follows, "8443"), { next: { ...follows, remote_tcp_port: "8443", remote_udp_port: "8443" }, keptUdp: false });
  const zeros = { enable_tcp: true, enable_udp: true, remote_tcp_port: "443", remote_udp_port: "00443" };
  assert.deepEqual(applyPastedPort(zeros, "8443").next.remote_udp_port, "8443");
  // UDP switched off keeps its own port so re-enabling it doesn't silently change it
  const udpOff = { enable_tcp: true, enable_udp: false, remote_tcp_port: "443", remote_udp_port: "5353" };
  assert.deepEqual(applyPastedPort(udpOff, "8443"), { next: { ...udpOff, remote_tcp_port: "8443" }, keptUdp: false });
  const override = { enable_tcp: true, enable_udp: true, remote_tcp_port: "443", remote_udp_port: "4443" };
  const r = applyPastedPort(override, "8443");
  assert.equal(r.next.remote_tcp_port, "8443");
  assert.equal(r.next.remote_udp_port, "4443");
  assert.equal(r.keptUdp, true);
});

test("local rules prefer a concrete listen IP over the panel hostname", () => {
  assert.equal(entryAddress("203.0.113.10", 23456, undefined, "panel.example.com"), "203.0.113.10:23456");
  assert.equal(entryAddress("0.0.0.0", 23456, undefined, "panel.example.com"), "panel.example.com:23456");
  assert.equal(entryAddress("0.0.0.0", 23456, "hk1.example.com", "panel.example.com"), "hk1.example.com:23456");
  assert.equal(entryAddress("0.0.0.0", 23456, undefined), null);
});

// ---------- 表单与提交内容 ----------

// 改版前 RuleSheet 打开旧规则后直接保存会提交的内容，作为对照
function legacyBody(r, rules) {
  const members = r.group ? rules.filter((x) => x.group === r.group) : [r];
  const ids = [...new Set([String(r.node_id), ...members.map((x) => String(x.node_id)).filter((x) => x !== String(r.node_id))])];
  const rate = rateFromKBps(r.rate_limit_kbps);
  const tcp = r.enable_tcp && r.remote_tcp_port ? String(r.remote_tcp_port) : "";
  const udp = r.enable_udp && r.remote_udp_port ? String(r.remote_udp_port) : "";
  return {
    tag: r.tag, remark: r.remark.trim(), listen_ip: r.listen_ip.trim(), listen_port: r.listen_port, remote_host: r.remote_host.trim(),
    remote_tcp_port: r.enable_tcp ? Number(tcp) : 0, remote_udp_port: r.enable_udp ? Number(udp || tcp) : 0,
    enable_tcp: r.enable_tcp, enable_udp: r.enable_udp, node_id: Number(ids[0]) || 0, node_ids: ids.map((x) => Number(x) || 0),
    rate_limit_kbps: rateToKBps(rate.value, rate.unit) || 0, traffic_quota_bytes: r.traffic_quota_bytes,
    proxy_protocol: r.enable_tcp ? r.proxy_protocol || 0 : 0, tunnel_exit_id: r.tunnel_exit_id || 0,
    advanced: { ...(r.advanced || {}) },
  };
}
const base = {
  tag: "a", remark: "", listen_ip: "0.0.0.0", listen_port: 20001, remote_host: "203.0.113.10", remote_tcp_port: 443, remote_udp_port: 443,
  enable_tcp: true, enable_udp: true, advanced: {}, node_id: 1, rate_limit_kbps: 0, traffic_quota_bytes: 0, proxy_protocol: 0, tunnel_exit_id: 0,
};
const GB = 1073741824;
const cases = {
  plain: {},
  "proxy v1": { proxy_protocol: 1 },
  "proxy v2": { proxy_protocol: 2 },
  "separate udp port": { remote_udp_port: 9443 },
  "udp only": { enable_tcp: false, remote_tcp_port: 0, remote_udp_port: 53 },
  "tcp only": { enable_udp: false, remote_udp_port: 0 },
  "tcp only with a leftover udp port": { enable_udp: false, remote_udp_port: 9443 },
  "udp port missing in old data": { remote_udp_port: 0 },
  "listen ip": { listen_ip: "10.0.0.5" },
  "listen ipv6": { listen_ip: "::" },
  advanced: { advanced: { POOL_SIZE: 32, LOG_ENABLE: 0 } },
  "unknown advanced key": { advanced: { FUTURE_KEY: 7 } },
  "333 KB/s": { rate_limit_kbps: 333 },
  "100 Mbps": { rate_limit_kbps: 12800 },
  "odd quota bytes": { traffic_quota_bytes: 500 * GB + 12345 },
  "quota too small to show": { traffic_quota_bytes: 1000 },
  tunnel: { enable_udp: false, remote_udp_port: 0, tunnel_exit_id: 3 },
  "panel host": { node_id: 0 },
  "ipv6 target": { remote_host: "2001:db8::1" },
  "bracketed ipv6 target": { remote_host: "[2001:db8::1]" },
  "missing optional fields": { proxy_protocol: undefined, tunnel_exit_id: undefined, advanced: undefined },
  "everything": { remark: "x", listen_ip: "10.0.0.5", proxy_protocol: 1, remote_udp_port: 9443, rate_limit_kbps: 333, traffic_quota_bytes: 5 * GB + 1, advanced: { POOL_SIZE: 0 } },
};
for (const [name, x] of Object.entries(cases)) {
  test(`opening and saving an existing rule changes nothing: ${name}`, () => {
    const r = { ...base, ...x };
    const { form, origin } = fromRule(r, [r]);
    assert.deepEqual(toBody(form, origin, form.tag), legacyBody(r, [r]));
  });
}

test("a rule group keeps every machine, starting with the opened one", () => {
  const rules = [1, 2, 3].map((n) => ({ ...base, tag: `g-n${n}`, node_id: n, group: "g" }));
  const { form, origin } = fromRule(rules[1], [...rules, { ...base, tag: "other", node_id: 4 }]);
  const body = toBody(form, origin, form.tag);
  assert.deepEqual(body, legacyBody(rules[1], rules));
  assert.deepEqual(body.node_ids, [2, 1, 3]);
  assert.equal(body.node_id, 2);
});

test("duplicating keeps the settings but clears name and entry port", () => {
  const r = { ...base, ...cases.everything };
  const { form, origin } = fromRule(r, [r], true);
  assert.equal(form.tag, "");
  assert.equal(form.listen_port, "");
  assert.deepEqual(toBody({ ...form, listen_port: "30000" }, origin, "copy"), { ...legacyBody(r, [r]), tag: "copy", listen_port: 30000 });
});

test("editing one field only changes that field", () => {
  const r = { ...base, ...cases.everything };
  const { form, origin } = fromRule(r, [r]);
  const old = legacyBody(r, [r]);
  assert.deepEqual(toBody({ ...form, target: "example.com:8443" }, origin, "a"), { ...old, remote_host: "example.com", remote_tcp_port: 8443 });
  assert.deepEqual(toBody({ ...form, quota_gb: "" }, origin, "a"), { ...old, traffic_quota_bytes: 0 });
  assert.deepEqual(toBody({ ...form, udp_port: "" }, origin, "a"), { ...old, remote_udp_port: 443 });
});

test("a new rule needs only a node and a target", () => {
  const body = toBody({ ...emptyRuleForm, node_ids: ["1"], listen_port: "20005", target: "1.2.3.4:443" }, emptyRuleOrigin, "x");
  assert.deepEqual(body, { ...legacyBody({ ...base, tag: "x", listen_port: 20005, remote_host: "1.2.3.4" }, []) });
});

test("target accepts common forms and never guesses a port", () => {
  for (const [s, host, port] of [
    ["1.2.3.4:443", "1.2.3.4", "443"], [" us.example.com:8443 ", "us.example.com", "8443"], ["[2001:db8::1]:53", "2001:db8::1", "53"],
    ["https://us.example.com:443/path?q=1", "us.example.com", "443"], ["vless://id@us.example.com:443?type=tcp#a", "us.example.com", "443"],
    ["1.2.3.4：443", "1.2.3.4", "443"], ["1.2.3.4 443", "1.2.3.4", "443"], ["1.2.3.4\t443", "1.2.3.4", "443"], ["2001:db8::1 443", "2001:db8::1", "443"],
  ]) assert.deepEqual(parseTarget(s), { host, port }, s);
  for (const s of ["1.2.3.4", "https://us.example.com/", "[2001:db8::1]"]) assert.equal(parseTarget(s).error, "缺少端口", s);
  for (const s of ["1.2.3.4:0", "1.2.3.4:70000", "1.2.3.4:abc", "[2001:db8::1]:99999"]) assert.match(parseTarget(s).error, /1-65535/, s);
  for (const s of ["2001:db8::1", "", "a b:80", "香港:80"]) assert.ok(parseTarget(s).error, s);
});

test("switching protocol carries the matching port and switching back restores it", () => {
  const f = { ...emptyRuleForm, target: "1.2.3.4:443", udp_port: "9443" };
  const udp = withProto(f, "udp");
  assert.equal(udp.target, "1.2.3.4:9443");
  assert.deepEqual(withProto(udp, "both"), f);
  assert.deepEqual(withProto(withProto(f, "tcp"), "both"), f);
});

test("tunnel keeps the chosen protocols (UDP goes through the tunnel too)", () => {
  const f = { ...emptyRuleForm, target: "1.2.3.4:443", udp_port: "9443" };
  const on = withTunnel(withTunnel(f, ""), "3");
  assert.equal(on.proto, f.proto);
  assert.equal(on.udp_port, "9443");
  assert.equal(on.tunnel_exit_id, "3");
  assert.deepEqual(withTunnel(on, "0"), f);
});

const name = (id) => `n${id}`;
const open1 = (r, rules = [r]) => { const { form, origin } = fromRule(r, rules); return { form, origin, body: toBody(form, origin, r.tag) }; };

test("the diff lists exactly what changed, formatted like the form", () => {
  const { form, origin, body } = open1({ ...base, traffic_quota_bytes: 500 * GB + 12345, advanced: { POOL_SIZE: 32 } });
  assert.deepEqual(diffBody(body, toBody({ ...form }, origin, "a"), name), []);
  const next = toBody({ ...form, listen_port: "20005", target: "1.1.1.1:53", udp_port: "54", rate_limit: "100", quota_gb: "", proxy_protocol: "2", node_ids: ["1", "2"], advanced: { LOG_ENABLE: "0" } }, origin, "a");
  assert.deepEqual(diffBody(body, next, name).map((d) => `${d.label} ${d.from} ${d.to}`), [
    "节点 n1 n1, n2", "监听端口 20001 20005", "目标 203.0.113.10:443 1.1.1.1:53", "UDP 端口 同 TCP 54", "PROXY off v2", "限速 不限 100 Mbps",
    "配额 500 GB 不限", "POOL_SIZE 32 默认", "LOG_ENABLE 默认 0",
  ]);
  // 显示相同但字节数不同也要列出
  assert.equal(diffBody(body, { ...body, traffic_quota_bytes: 500 * GB }, name)[0].from, `${500 * GB + 12345} B`);
});

test("save impact follows the server: config changes restart, remark-only edits and unchanged group members do not", () => {
  const r = { ...base, desired_state: "running", over_quota: false };
  const { form, origin } = open1(r);
  const brief = (x) => ({ restart: x.restart.map((m) => m.node_id), create: x.create, remove: x.remove.map((m) => m.node_id) });
  assert.deepEqual(brief(saveImpact(r, [r], toBody({ ...form, remark: "x" }, origin, "a"))), { restart: [], create: [], remove: [] });
  assert.deepEqual(brief(saveImpact(r, [r], toBody({ ...form, listen_port: "9" }, origin, "a"))), { restart: [1], create: [], remove: [] });
  assert.deepEqual(brief(saveImpact(r, [r], toBody({ ...form, node_ids: ["2"] }, origin, "a"))), { restart: [], create: [2], remove: [1] });
  assert.deepEqual(brief(saveImpact(r, [r], toBody({ ...form, node_ids: ["1", "2"] }, origin, "a"))), { restart: [], create: [2], remove: [] });
  const stopped = { ...r, desired_state: "stopped" };
  assert.deepEqual(brief(saveImpact(stopped, [stopped], toBody({ ...form, remark: "x" }, origin, "a"))).restart, []);
  const over = { ...r, over_quota: true, traffic_quota_bytes: GB };
  const o = open1(over);
  assert.equal(saveImpact(over, [over], toBody({ ...o.form, remark: "x" }, o.origin, "a")).restart.length, 0);
  assert.equal(saveImpact(over, [over], toBody({ ...o.form, quota_gb: "2" }, o.origin, "a")).restart.length, 1);

  const group = [1, 2, 3].map((n) => ({ ...r, tag: `g-n${n}`, node_id: n, group: "g" }));
  const g = open1(group[0], group);
  assert.deepEqual(brief(saveImpact(group[0], group, g.body)), { restart: [], create: [], remove: [] });
  assert.deepEqual(brief(saveImpact(group[0], group, toBody({ ...g.form, node_ids: ["1", "2", "4"] }, g.origin, "g-n1"))), { restart: [], create: [4], remove: [3] });
  assert.deepEqual(brief(saveImpact(group[0], group, toBody({ ...g.form, listen_port: "9" }, g.origin, "g-n1"))).restart, [1, 2, 3]);
  // 组内配置不一致时，不改字段也会同步
  const drift = [group[0], { ...group[1], listen_port: 9 }, group[2]];
  assert.deepEqual(brief(saveImpact(drift[0], drift, open1(drift[0], drift).body)).restart, [2]);
});
