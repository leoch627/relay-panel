import type { Rule } from "@/api";

export type RulePatch = Partial<Pick<Rule, "listen_ip" | "listen_port" | "remote_host" | "remote_tcp_port" | "remote_udp_port" | "enable_tcp" | "enable_udp" |
  "remark" | "rate_limit_kbps" | "traffic_quota_bytes" | "proxy_protocol" | "tunnel_exit_id" | "advanced">>;

// PUT 是整条覆盖：行内编辑和批量修改只改 patch 里的字段，其余必须原样带上。
// 组成员要带全组 node_ids，否则后端会把没列出的节点从组里删掉。
export function rulePutBody(r: Rule, rules: Rule[], patch: RulePatch = {}) {
  const members = r.group ? rules.filter((x) => x.group === r.group).map((x) => x.node_id) : [r.node_id];
  return {
    tag: r.tag, remark: r.remark, listen_ip: r.listen_ip, listen_port: r.listen_port, remote_host: r.remote_host,
    remote_tcp_port: r.remote_tcp_port, remote_udp_port: r.remote_udp_port, enable_tcp: r.enable_tcp, enable_udp: r.enable_udp,
    node_id: r.node_id, node_ids: [...new Set([r.node_id, ...members])],
    rate_limit_kbps: r.rate_limit_kbps, traffic_quota_bytes: r.traffic_quota_bytes,
    proxy_protocol: r.proxy_protocol || 0, tunnel_exit_id: r.tunnel_exit_id || 0, advanced: r.advanced || {},
    ...patch,
  };
}

// 批量修改时同组只发一次请求（后端会同步整组），返回每组一个代表
export function onePerGroup(rules: Rule[]): Rule[] {
  const seen = new Set<string>();
  return rules.filter((r) => !r.group || (!seen.has(r.group) && !!seen.add(r.group)));
}
