import test from "node:test";
import assert from "node:assert/strict";
import { loadTS } from "./load-ts.mjs";
const { rulePutBody, onePerGroup } = await loadTS("../src/lib/rulePatch.ts");

const base = { tag: "a", remark: "x", listen_ip: "10.0.0.5", listen_port: 1, remote_host: "h", remote_tcp_port: 443, remote_udp_port: 9443, enable_tcp: true, enable_udp: true, node_id: 2, rate_limit_kbps: 333, traffic_quota_bytes: 536870924345, proxy_protocol: 1, tunnel_exit_id: 0, advanced: { POOL_SIZE: 32 } };

test("patch 只改指定字段，其余原样带上", () => {
  const { node_ids, ...body } = rulePutBody(base, [base], { listen_port: 5 });
  assert.deepEqual(body, { ...base, listen_port: 5 });
  assert.deepEqual(node_ids, [2]);
});
test("组成员带全组 node_ids，批量时每组只发一次", () => {
  const g = [{ ...base, tag: "g-n2", group: "g" }, { ...base, tag: "g-n3", node_id: 3, group: "g" }];
  assert.deepEqual(rulePutBody(g[1], g).node_ids, [3, 2]);
  assert.deepEqual(onePerGroup([...g, base]).map((r) => r.tag), ["g-n2", "a"]);
});
