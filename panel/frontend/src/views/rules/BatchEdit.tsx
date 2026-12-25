import { useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { api, type Rule } from "@/api";
import { cn, fmtBytes } from "@/lib/utils";
import { rulePutBody, type RulePatch } from "@/lib/rulePatch";
import { planBatch, runSerial, type BatchItem, type BatchSpec } from "@/lib/ruleBatch";
import { fmtLimit, parseLimit, parseQuota } from "@/lib/ruleEdit";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Fold } from "@/components/common";
import { Input } from "@/components/ui/input";

type Key = "limit" | "quota" | "proxy" | "host" | "ip";

function Row({ label, on, onToggle, children }: { label: string; on: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <div className="flex min-h-8 items-center gap-2">
      <label className="flex w-24 shrink-0 cursor-pointer items-center gap-2 text-xs"><Checkbox checked={on} onCheckedChange={onToggle} />{label}</label>
      <div className="flex min-w-0 flex-1 items-center gap-1.5">{children}</div>
    </div>
  );
}

function describe(r: Rule, p: RulePatch): string[] {
  const out: string[] = [];
  if (p.rate_limit_kbps !== undefined) out.push(`限速 ${fmtLimit(r.rate_limit_kbps) || "不限"} → ${fmtLimit(p.rate_limit_kbps) || "不限"}`);
  if (p.traffic_quota_bytes !== undefined) out.push(`配额 ${r.traffic_quota_bytes ? fmtBytes(r.traffic_quota_bytes) : "不限"} → ${p.traffic_quota_bytes ? fmtBytes(p.traffic_quota_bytes) : "不限"}`);
  if (p.proxy_protocol !== undefined) out.push(`PROXY ${r.proxy_protocol ? `v${r.proxy_protocol}` : "off"} → ${p.proxy_protocol ? `v${p.proxy_protocol}` : "off"}`);
  if (p.remote_host !== undefined) out.push(`${r.remote_host} → ${p.remote_host}`);
  if (p.listen_ip !== undefined) out.push(`监听 ${r.listen_ip} → ${p.listen_ip}`);
  return out;
}

// 打开时才挂载；selected 是打开那一刻选中的标签
export function BatchEdit({ tags, rulesRef, rules, onClose, onDone }: { tags: string[]; rules: Rule[]; rulesRef: MutableRefObject<Rule[]>; onClose: () => void; onDone: (failed: string[]) => void }) {
  const [on, setOn] = useState<Partial<Record<Key, boolean>>>({});
  const [v, setV] = useState({ limit: "", quota: "", proxy: "2", from: "", to: "", ip: "0.0.0.0" });
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<{ ok: number; left: number; failed: { item: BatchItem; error: string }[] } | null>(null);
  const [advOpen, setAdvOpen] = useState(false);
  const stop = useRef(false);

  const selected = useMemo(() => { const s = new Set(tags); return rules.filter((r) => s.has(r.tag)); }, [tags, rules]);
  const hosts = useMemo(() => [...new Set(selected.map((r) => r.remote_host))], [selected]);
  const set = (k: Key, patch: Partial<typeof v>) => { setV((p) => ({ ...p, ...patch })); setOn((p) => ({ ...p, [k]: true })); };
  const toggle = (k: Key) => setOn((p) => ({ ...p, [k]: !p[k] }));

  const limit = parseLimit(v.limit), quota = parseQuota(v.quota), to = v.to.trim().replace(/^\[|\]$/g, "");
  const error = (on.limit && limit.error) || (on.quota && quota.error) ||
    (on.host && (!to ? "填写新的目标 host" : /[\s/]|^[^:]*:[^:]*$/.test(to) ? "目标只填 host，不带端口" : "")) || (on.ip && !v.ip.trim() ? "填写监听 IP" : "") || "";
  const spec: BatchSpec = {
    ...(on.limit && { rate_limit_kbps: limit.kbps }), ...(on.quota && { traffic_quota_bytes: quota.bytes }), ...(on.proxy && { proxy_protocol: Number(v.proxy) }),
    ...(on.host && { host: { from: v.from.trim(), to } }), ...(on.ip && { listen_ip: v.ip.trim().replace(/^\[|\]$/g, "") }),
  };
  const plan = planBatch(selected, rules, spec);
  const running = !!progress && !result;

  const run = async () => {
    const items = plan.items;
    stop.current = false;
    setResult(null);
    setProgress({ done: 0, total: items.length });
    const res = await runSerial(items, async (it) => {
      // 用最新一次轮询的规则组请求体，避免把期间别处的修改覆盖回去
      const cur = rulesRef.current.find((r) => r.tag === it.rule.tag);
      if (!cur) throw new Error("规则不存在");
      await api(`/api/rules/${encodeURIComponent(cur.tag)}`, { method: "PUT", body: rulePutBody(cur, rulesRef.current, it.patch) });
    }, (done) => setProgress({ done, total: items.length }), () => stop.current);
    setResult({ ok: res.done - res.failed.length, left: items.length - res.done, failed: res.failed });
    onDone(res.failed.flatMap((f) => f.item.members.map((m) => m.tag)));
    if (!res.failed.length && res.done === items.length) onClose(); else setProgress(null);
  };

  const inputCls = "h-7 px-2 font-mono text-xs md:text-xs";
  return (
    <Dialog open onOpenChange={(o) => !o && !running && onClose()}>
      <DialogContent className="max-w-2xl gap-3 p-4">
        <DialogHeader>
          <DialogTitle className="text-sm">批量修改</DialogTitle>
          <DialogDescription className="text-xs">已选 {selected.length} 条，只改勾选的字段。规则组同步全部节点。</DialogDescription>
        </DialogHeader>
        <form id="batch-edit" className="space-y-1" onSubmit={(e) => { e.preventDefault(); if (!running && !error && plan.items.length) void run(); }}>
          <fieldset disabled={running} className="space-y-1">
            <Row label="限速" on={!!on.limit} onToggle={() => toggle("limit")}><Input aria-label="限速" className={inputCls} value={v.limit} onChange={(e) => set("limit", { limit: e.target.value })} placeholder="100 Mbps / 12.5 MB/s / 333 KB/s，留空不限" /></Row>
            <Row label="配额" on={!!on.quota} onToggle={() => toggle("quota")}><Input aria-label="配额" className={inputCls} value={v.quota} onChange={(e) => set("quota", { quota: e.target.value })} placeholder="500 GB / 1.5 TB，留空不限" /></Row>
            <Row label="PROXY" on={!!on.proxy} onToggle={() => toggle("proxy")}>
              {["off", "v1", "v2"].map((l, i) => (
                <button key={l} type="button" aria-pressed={!!on.proxy && v.proxy === String(i)} onClick={() => set("proxy", { proxy: String(i) })}
                  className={cn("h-7 w-14 rounded-md border font-mono text-xs", on.proxy && v.proxy === String(i) ? "border-primary bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-accent")}>{l}</button>
              ))}
            </Row>
            <Row label="目标 host" on={!!on.host} onToggle={() => toggle("host")}>
              <select aria-label="原 host" value={v.from} onChange={(e) => set("host", { from: e.target.value })} className="h-7 min-w-0 flex-1 rounded-md border border-input bg-card px-1.5 font-mono text-xs outline-none focus-visible:border-ring">
                <option value="">全部（{hosts.length} 个）</option>
                {hosts.map((h) => <option key={h} value={h}>{h}</option>)}
              </select>
              <span className="text-muted-foreground">→</span>
              <Input aria-label="新 host" className={cn(inputCls, "flex-1")} value={v.to} onChange={(e) => set("host", { to: e.target.value })} placeholder="新 host" />
            </Row>
            <Fold open={advOpen} onOpenChange={setAdvOpen} note={on.ip && !advOpen ? `监听 ${v.ip.trim()}` : undefined}>
              <Row label="监听 IP" on={!!on.ip} onToggle={() => toggle("ip")}><Input aria-label="监听 IP" className={inputCls} value={v.ip} onChange={(e) => set("ip", { ip: e.target.value })} /></Row>
            </Fold>
          </fieldset>
        </form>

        <div className="overflow-hidden rounded-md border text-xs">
          <div className="flex flex-wrap items-center gap-x-3 border-b bg-muted/40 px-2.5 py-1.5">
            {result ? <>
              <span>成功 {result.ok}</span><span className={result.failed.length ? "text-destructive" : ""}>失败 {result.failed.length}</span>{result.left > 0 && <span>未执行 {result.left}</span>}
            </> : error ? <span className="text-destructive">{error}</span> : <>
              <span>修改 <b className="tabular">{plan.items.length}</b> 项 {plan.instances} 实例</span>
              {plan.restarts > 0 && <span className="text-warning">将重启 {plan.restarts} 个实例，断开现有连接</span>}
              {plan.unchanged > 0 && <span className="text-muted-foreground">无变化 {plan.unchanged}</span>}
              {plan.skipped.length > 0 && <span className="text-destructive">跳过 {plan.skipped.length}</span>}
            </>}
          </div>
          <ul className="max-h-56 divide-y overflow-y-auto font-mono text-[11.5px]">
            {result
              ? result.failed.map((f) => <li key={f.item.rule.tag} className="flex gap-3 px-2.5 py-1"><span className="w-32 shrink-0 truncate">{f.item.rule.tag}</span><span className="select-text break-all text-destructive">{f.error}</span></li>)
              : !error && <>
                {plan.skipped.map((s) => <li key={s.rule.tag} className="flex gap-3 px-2.5 py-1"><span className="w-32 shrink-0 truncate">{s.rule.tag}</span><span className="text-destructive">{s.skip}</span></li>)}
                {plan.items.map((it) => (
                  <li key={it.rule.tag} className="flex gap-3 px-2.5 py-1">
                    <span className="w-32 shrink-0 truncate" title={it.rule.tag}>{it.rule.group || it.rule.tag}{it.members.length > 1 && <span className="text-muted-foreground"> ×{it.members.length}</span>}</span>
                    <span className="min-w-0 break-all">{describe(it.rule, it.patch).join(", ")}</span>
                  </li>
                ))}
                {!plan.items.length && !plan.skipped.length && <li className="px-2.5 py-3 text-center text-muted-foreground">没有要修改的内容</li>}
              </>}
          </ul>
        </div>
        <DialogFooter>
          {running
            ? <Button size="sm" variant="outline" onClick={() => { stop.current = true; }}>停止</Button>
            : <Button size="sm" variant="outline" onClick={onClose}>{result ? "关闭" : "取消"}</Button>}
          {result && result.failed.length + result.left > 0
            ? <Button size="sm" onClick={() => setResult(null)}>返回修改</Button>
            : <Button size="sm" type="submit" form="batch-edit" disabled={running || !!error || !plan.items.length}>
              {running && <Loader2 className="animate-spin" />}{running ? `${progress!.done}/${progress!.total}` : `修改 ${plan.items.length} 项`}
            </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
