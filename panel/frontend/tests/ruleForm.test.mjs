import assert from "node:assert/strict";
import test from "node:test";
import { loadTS } from "./load-ts.mjs";

const { splitHostPort, autoTag, pickFreePort, rateToKBps, rateFromKBps, rateError, sortRules, entryAddress, listenersConflict, applyPastedPort } = await loadTS("../src/lib/ruleForm.ts");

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
