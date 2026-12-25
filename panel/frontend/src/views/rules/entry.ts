import { toast } from "sonner";
import type { NodeInfo, Rule } from "@/api";
import { entryAddress } from "@/lib/ruleForm";
import { copyText } from "@/components/common";

// 入口地址：节点设置了入口地址就用它；否则用具体的监听 IP；本机规则监听全部网卡时退回到面板域名
export function ruleEntry(r: Rule, node?: NodeInfo) {
  return r.node_id === 0
    ? entryAddress(r.listen_ip, r.listen_port, undefined, location.hostname)
    : entryAddress(r.listen_ip, r.listen_port, node?.address);
}

export async function copyEntry(r: Rule, node?: NodeInfo) {
  const addr = ruleEntry(r, node);
  if (!addr) { toast.warning(`节点 ${r.node_name} 未设置入口地址，在节点页编辑`); return; }
  await copyText(addr);
}
