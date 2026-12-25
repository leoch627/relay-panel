import type { Rule } from "@/api";
import { onePerGroup, type RulePatch } from "./rulePatch";
import { listenersConflict } from "./ruleForm";
import { editImpact, groupMembers } from "./ruleEdit";

export interface BatchSpec {
  rate_limit_kbps?: number; traffic_quota_bytes?: number; proxy_protocol?: number; listen_ip?: string;
  /** from 为空表示替换全部 */
  host?: { from: string; to: string };
}
export interface BatchItem { rule: Rule; members: Rule[]; patch: RulePatch; skip?: string }
export interface BatchPlan { items: BatchItem[]; skipped: BatchItem[]; unchanged: number; instances: number; restarts: number }

// 每组只出一项（PUT 会同步整组）；没有实际变化的不发请求，否则会白白重启实例
export function planBatch(selected: Rule[], rules: Rule[], spec: BatchSpec): BatchPlan {
  const plan: BatchPlan = { items: [], skipped: [], unchanged: 0, instances: 0, restarts: 0 };
  for (const rule of onePerGroup(selected)) {
    const patch: RulePatch = {};
    const members = groupMembers(rule, rules);
    if (spec.rate_limit_kbps !== undefined && spec.rate_limit_kbps !== rule.rate_limit_kbps) patch.rate_limit_kbps = spec.rate_limit_kbps;
    if (spec.traffic_quota_bytes !== undefined && spec.traffic_quota_bytes !== rule.traffic_quota_bytes) patch.traffic_quota_bytes = spec.traffic_quota_bytes;
    if (spec.listen_ip !== undefined && spec.listen_ip !== rule.listen_ip) patch.listen_ip = spec.listen_ip;
    if (spec.host && spec.host.to !== rule.remote_host && (!spec.host.from || spec.host.from.toLowerCase() === rule.remote_host.toLowerCase())) patch.remote_host = spec.host.to;
    if (spec.proxy_protocol !== undefined && spec.proxy_protocol !== (rule.proxy_protocol || 0)) {
      if (spec.proxy_protocol > 0 && !rule.enable_tcp) { plan.skipped.push({ rule, members, patch: {}, skip: "未启用 TCP，不能设置 PROXY" }); continue; }
      patch.proxy_protocol = spec.proxy_protocol;
    }
    if (!Object.keys(patch).length) { plan.unchanged++; continue; }
    plan.items.push({ rule, members, patch });
  }
  if (spec.listen_ip !== undefined) {
    // 用改完之后的监听地址互相比较，同一批里彼此冲突也要拦下
    const next = new Map(rules.map((r) => [r.tag, r]));
    for (const it of plan.items) for (const m of it.members) next.set(m.tag, { ...m, ...it.patch });
    plan.items = plan.items.filter((it) => {
      const own = new Set(it.members.map((m) => m.tag));
      const hit = it.patch.listen_ip === undefined ? undefined
        : [...next.values()].find((x) => !own.has(x.tag) && it.members.some((m) => listenersConflict(next.get(m.tag)!, x)));
      if (hit) plan.skipped.push({ ...it, skip: `监听与 ${hit.tag} 冲突` });
      return !hit;
    });
  }
  for (const it of plan.items) {
    const n = editImpact(it.members, it.patch);
    plan.instances += n.instances;
    plan.restarts += n.restarts;
  }
  return plan;
}

// 串行执行：本机规则会重写同一份 relays.conf 镜像，并发写有覆盖风险
export async function runSerial<T>(items: T[], run: (item: T) => Promise<void>, onProgress?: (done: number) => void, stopped: () => boolean = () => false) {
  const failed: { item: T; error: string }[] = [];
  let done = 0;
  for (const item of items) {
    if (stopped()) break;
    try { await run(item); } catch (e) { failed.push({ item, error: e instanceof Error ? e.message : String(e) }); }
    done++;
    onProgress?.(done);
  }
  return { done, failed };
}
