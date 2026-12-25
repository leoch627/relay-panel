export interface BatchRule {
  tag: string;
  listen_ip: string;
  listen_port: number;
  remote_host: string;
  remote_tcp_port: number;
  remote_udp_port: number;
  enable_tcp: boolean;
  enable_udp: boolean;
  node_id: number;
  advanced: Record<string, number>;
}

const validTag = /^[A-Za-z0-9_-]{1,32}$/;
const protocol = /^(tcp|udp|both)$/i;
const port = (s: string) => /^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= 65535 ? Number(s) : null;

export function parseBatchRules(text: string, existingTags: Iterable<string>, nodeID: number) {
  const rules: BatchRule[] = [];
  const errors: string[] = [];
  const used = new Set(existingTags);
  // Reserve explicit tags before assigning automatic ones, including tags on
  // later lines. This makes the result independent of explicit-tag ordering.
  const reserved = new Set(used);
  const lines = text.split("\n").map((line) => line.trim());
  for (const line of lines) {
    if (!line || line.startsWith("#")) continue;
    const first = line.split(/\s+/, 1)[0];
    if (first.includes(":")) reserved.add(first.split(":", 1)[0]);
  }
  let auto = 1;
  lines.forEach((line, index) => {
    if (!line || line.startsWith("#")) return;
    const fail = (message: string) => errors.push(`第 ${index + 1} 行${message}`);
    const parts = line.split(/\s+/);
    if (parts.length < 2) { fail("没写全，要有入口端口和落地机地址"); return; }
    if (parts.length > 4) { fail("内容太多，一行只写一条"); return; }
    const first = parts[0].split(":");
    let tag = first.length === 2 ? first[0] : "";
    const listenPort = port(first.length === 2 ? first[1] : parts[0]);
    if (first.length > 2 || (first.length === 2 && !validTag.test(tag))) { fail("的名称只能用字母、数字、- 和 _，最多 32 个字"); return; }
    if (listenPort === null) { fail("的入口端口不对，要填 1 到 65535 的数字"); return; }
    if (tag && used.has(tag)) { fail(`的名称 ${tag} 已经用过了，换一个`); return; }
    let remotePort = listenPort;
    let proto = "both";
    if (parts[2]) {
      if (protocol.test(parts[2])) {
        if (parts[3]) { fail("的 tcp、udp 要写在最后"); return; }
        proto = parts[2].toLowerCase();
      } else {
        const parsed = port(parts[2]);
        if (parsed === null) { fail("的落地机端口不对，要填 1 到 65535 的数字"); return; }
        remotePort = parsed;
        if (parts[3]) proto = parts[3].toLowerCase();
      }
    }
    if (!protocol.test(proto)) { fail("最后只能写 tcp、udp 或 both"); return; }
    if (!tag) {
      while (reserved.has(`B${auto}`)) auto++;
      tag = `B${auto++}`;
      reserved.add(tag);
    }
    used.add(tag);
    rules.push({
      tag, listen_ip: "0.0.0.0", listen_port: listenPort, remote_host: parts[1],
      remote_tcp_port: proto === "udp" ? 0 : remotePort,
      remote_udp_port: proto === "tcp" ? 0 : remotePort,
      enable_tcp: proto !== "udp", enable_udp: proto !== "tcp", node_id: nodeID, advanced: {},
    });
  });
  return { rules, errors };
}
