import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Dices, Loader2 } from "lucide-react";
import { api, ADV, errMsg, type NodeInfo, type Rule } from "@/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Fold } from "@/components/common";
import { NodeMultiSelect } from "@/components/node-select";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  RATE_UNITS, autoTag, diffBody, emptyRuleForm, emptyRuleOrigin, fromRule, isPort, joinHostPort, listenersConflict, parseTarget, pickFreePort,
  rateError, rateToKBps, resolveTarget, saveImpact, toBody, withProto, withTunnel, type RateUnit, type RuleForm,
} from "@/lib/ruleForm";

export type SheetMode = "create" | "edit" | "duplicate";

interface Props { open: boolean; mode: SheetMode; rule: Rule | null; nodes: NodeInfo[]; rules: Rule[]; onClose: () => void; onSaved: () => void }

const TAG_RE = /^[A-Za-z0-9_-]{1,32}$/;
const validListenIP = (s: string) => !s || (s.includes(":") ? /^[0-9a-f:.]+$/i.test(s) : /^\d{1,3}(\.\d{1,3}){3}$/.test(s) && s.split(".").every((x) => +x <= 255));

// 节点上报的 tcp_pool --version 带特性列表；没有特性列表（未上报）时不判定
const nodeLacksProxyProtocol = (n: NodeInfo) => {
  const v = n.report?.tcp_pool || "";
  return v.includes("features:") && !v.includes("proxy_protocol");
};
const canBeExit = (n: NodeInfo) => !!n.tunnel_port && !!n.address;

// 自动挑端口时避开：规则监听、隧道回环端口、节点的隧道出口端口
function usedPortsOn(nodeIds: string[], rules: Rule[], nodes: NodeInfo[]): number[] {
  return [
    ...rules.filter((r) => nodeIds.includes(String(r.node_id || 0))).flatMap((r) => [r.listen_port, r.tunnel_local_port || 0]),
    ...nodes.filter((n) => nodeIds.includes(String(n.id))).map((n) => n.tunnel_port || 0),
  ];
}

function initialState(mode: SheetMode, rule: Rule | null, nodes: NodeInfo[], rules: Rule[]) {
  const online = nodes.filter((n) => n.online && !n.deleting);
  const { form, origin } = rule
    ? fromRule(rule, rules, mode === "duplicate")
    : { form: { ...emptyRuleForm, node_ids: !nodes.length ? ["0"] : online.length === 1 ? [String(online[0].id)] : [] }, origin: emptyRuleOrigin };
  if (mode !== "edit") form.listen_port = String(pickFreePort(usedPortsOn(form.node_ids, rules, nodes)) || "");
  return { form, origin };
}

const inputCls = "h-8 px-2 font-mono text-[13px] shadow-none";

function Field({ label, htmlFor, extra, error, hint, children, className }: {
  label: string; htmlFor?: string; extra?: ReactNode; error?: string; hint?: string; children: ReactNode; className?: string;
}) {
  return (
    <div className={cn("col-span-12 min-w-0", className)}>
      <div className="mb-1 flex h-4 items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <label htmlFor={htmlFor} className="shrink-0">{label}</label>
        {extra && <span className="tabular truncate font-mono text-[10.5px]">{extra}</span>}
      </div>
      {children}
      {error ? <p role="alert" className="mt-1 text-[11px] leading-4 text-destructive">{error}</p>
        : hint ? <p className="mt-1 text-[11px] leading-4 text-warning">{hint}</p> : null}
    </div>
  );
}

interface SegItem { label: string; on: boolean; onClick: () => void; disabled?: boolean; title?: string }
function Segments({ items, label, multi, invalid }: { items: SegItem[]; label: string; multi?: boolean; invalid?: boolean }) {
  return (
    <div role={multi ? "group" : "radiogroup"} aria-label={label} className={cn("flex h-8 overflow-hidden rounded-md border border-input bg-card", invalid && "border-destructive")}>
      {items.map((x) => (
        <button key={x.label} type="button" role={multi ? "checkbox" : "radio"} aria-checked={x.on} disabled={x.disabled} title={x.title} onClick={x.onClick}
          className={cn(
            "flex-1 whitespace-nowrap border-l border-input px-2 font-mono text-xs transition-colors first:border-l-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-40",
            x.on ? "bg-primary/15 font-semibold text-foreground shadow-[inset_0_-2px_0_hsl(var(--primary))]" : "text-muted-foreground hover:bg-muted hover:text-foreground",
          )}>
          {x.label}
        </button>
      ))}
    </div>
  );
}

export function RuleSheet(props: Props) {
  const { open, mode, rule, onClose } = props;
  // 每次打开换一个 key，表单从头初始化；打开期间列表轮询不会重置输入
  const [session, setSession] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) { setWasOpen(open); if (open) setSession(session + 1); }
  return (
    <Sheet open={open} onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="sm:max-w-[720px]" onOpenAutoFocus={(e) => {
        e.preventDefault();
        const el = e.currentTarget as HTMLElement;
        const target = matchMedia("(pointer: fine)").matches ? el.querySelector<HTMLElement>("#r-target") : null;
        (target || el).focus({ preventScroll: true });
      }}>
        <div className="flex h-11 shrink-0 items-center gap-2 border-b pl-4 pr-12">
          <SheetTitle className="shrink-0 text-[13px]">{mode === "edit" ? "编辑转发" : mode === "duplicate" ? "复制转发" : "新建转发"}</SheetTitle>
          <SheetDescription className="truncate font-mono text-xs">{mode === "edit" ? (rule?.group && props.rules.filter((r) => r.group === rule.group).length > 1 ? `组 ${rule.group}` : `tcp-pool@${rule?.tag}`) : mode === "duplicate" ? `来源 ${rule?.tag}` : ""}</SheetDescription>
        </div>
        <RuleFormView key={session} {...props} />
      </SheetContent>
    </Sheet>
  );
}

function RuleFormView({ mode, rule, nodes, rules, onClose, onSaved }: Props) {
  const editing = mode === "edit" && !!rule;
  const [init] = useState(() => initialState(mode, rule, nodes, rules));
  const { origin } = init;
  const [f, setF] = useState<RuleForm>(init.form);
  const [portTouched, setPortTouched] = useState(false);
  const [targetBlurred, setTargetBlurred] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState<"" | "close" | "continue">("");
  const [advOpen, setAdvOpen] = useState(false);
  const [serverErr, setServerErr] = useState("");
  const formRef = useRef<HTMLFormElement>(null);

  const update = (fn: (p: RuleForm) => RuleForm) => { setServerErr(""); setF(fn); };
  const set = <K extends keyof RuleForm>(k: K, v: RuleForm[K]) => update((p) => ({ ...p, [k]: v }));
  const multi = f.node_ids.length > 1;
  const tunnel = f.tunnel_exit_id !== "0";
  const hasTcp = f.proto !== "udp", hasUdp = f.proto !== "tcp";
  const nameOf = (id: string | number) => (Number(id) === 0 ? "本机" : nodes.find((n) => n.id === Number(id))?.name || rules.find((r) => r.node_id === Number(id))?.node_name || `#${id}`);

  // 编辑时排除自己所在的整组，组成员会一起改
  const others = useMemo(() => rules.filter((r) => !(editing && (r.tag === rule.tag || (!!rule.group && r.group === rule.group)))), [rules, editing, rule]);
  const usedPorts = useMemo(() => usedPortsOn(f.node_ids, others, nodes), [f.node_ids, others, nodes]);
  const freePort = () => String(pickFreePort([...usedPorts, Number(f.listen_port)]) || "");
  // 自动填的端口在换节点后被占用时重新挑，手填的只报冲突
  useEffect(() => {
    if (!editing && !portTouched && usedPorts.includes(Number(f.listen_port))) setF((p) => ({ ...p, listen_port: freePort() }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在占用情况变化时检查
  }, [usedPorts]);

  const names = useMemo(() => new Set(rules.flatMap((r) => (r.group ? [r.tag, r.group] : [r.tag]))), [rules]);
  const slug = multi ? "grp" : !f.node_ids.length || f.node_ids[0] === "0" ? "local" : nameOf(f.node_ids[0]);
  const suggestedTag = isPort(f.listen_port) && f.node_ids.length ? autoTag(slug, f.listen_port, names) : "";
  const tag = editing ? rule.tag : f.tag.trim() || suggestedTag;

  // 和服务端同样的冲突规则：协议和监听地址都重叠才算占用，另外 TCP 不能占隧道端口
  const portConflict = useMemo(() => {
    if (!isPort(f.listen_port)) return "";
    const port = Number(f.listen_port);
    for (const id of f.node_ids) {
      const node_id = Number(id) || 0;
      const me = { node_id, listen_ip: f.listen_ip.trim(), listen_port: port, enable_tcp: f.proto !== "udp", enable_udp: f.proto !== "tcp" };
      const hit = others.find((r) => listenersConflict(me, { ...r, node_id: r.node_id || 0 }));
      if (hit) return `已被 ${hit.tag}（${hit.node_name}）占用`;
      if (!me.enable_tcp || !node_id) continue;
      const via = others.find((r) => r.node_id === node_id && r.tunnel_local_port === port);
      if (via) return `已被 ${via.tag} 的隧道占用`;
      const node = nodes.find((n) => n.id === node_id);
      if (node?.tunnel_port === port) return `是 ${node.name} 的隧道出口端口`;
    }
    return "";
  }, [others, nodes, f.node_ids, f.listen_ip, f.listen_port, f.proto]);

  const exits = nodes.filter((n) => !f.node_ids.includes(String(n.id)) && !n.deleting);
  const usableExits = exits.filter(canBeExit);

  const errors = useMemo(() => {
    const e: Partial<Record<keyof RuleForm, string>> = {};
    const picked = nodes.filter((n) => f.node_ids.includes(String(n.id)));
    const deleting = picked.find((n) => n.deleting);
    if (!f.node_ids.length) e.node_ids = "至少选择一个节点";
    else if (deleting) e.node_ids = `${deleting.name} 正在清理，请取消选择`;
    if (!editing && f.tag.trim()) {
      if (!TAG_RE.test(f.tag.trim())) e.tag = "仅限 A-Z a-z 0-9 _ -，1-32 位";
      else if (names.has(f.tag.trim())) e.tag = "标签已存在";
    }
    if (!validListenIP(f.listen_ip.trim())) e.listen_ip = "IP 不合法";
    if (!isPort(f.listen_port)) e.listen_port = "端口需在 1-65535";
    else if (portConflict) e.listen_port = portConflict;
    const target = resolveTarget(f, origin);
    if (target.error) e.target = target.error;
    if (f.proto === "both" && f.udp_port && !isPort(f.udp_port)) e.udp_port = "端口需在 1-65535";
    if (f.tunnel_exit_id !== "0") {
      const exit = nodes.find((n) => String(n.id) === f.tunnel_exit_id);
      if (f.node_ids.includes("0")) e.tunnel_exit_id = "本机不能作为隧道入口";
      else if (!f.tunnel_exit_id) e.tunnel_exit_id = "请选择出口节点";
      else if (!exit || exit.deleting) e.tunnel_exit_id = "出口节点不存在或正在清理";
      else if (f.node_ids.includes(f.tunnel_exit_id)) e.tunnel_exit_id = `出口 ${exit.name} 不能同时是入口节点`;
      else if (!canBeExit(exit)) e.tunnel_exit_id = `${exit.name} 未设置入口地址或隧道端口`;
      else if (!exit.tunnel_ready) e.tunnel_exit_id = `${exit.name} 未上报隧道证书，需升级并在线`;
    }
    const old = f.proto !== "udp" && f.proxy_protocol !== "0" ? picked.find(nodeLacksProxyProtocol) : undefined;
    if (old) e.proxy_protocol = `${old.name} 的 tcp_pool 不支持 PROXY protocol，需升级`;
    const rateErr = rateError(f.rate_limit, f.rate_unit);
    if (rateErr) e.rate_limit = rateErr;
    if (f.quota_gb && !/^\d+(\.\d+)?$/.test(f.quota_gb)) e.quota_gb = "请输入非负数字";
    return e;
  }, [f, origin, nodes, names, editing, portConflict]);
  const advErrors = useMemo(() => {
    const e: Record<string, string> = {};
    for (const [k, v] of Object.entries(f.advanced)) {
      if (v === "") continue;
      const [min, max] = (ADV.find((a) => a[0] === k)?.[3] || "0-").split("-").map(Number);
      if (!/^\d+$/.test(v) || +v < min || (max && +v > max)) e[k] = max ? `${min}-${max}` : "非负整数";
    }
    return e;
  }, [f.advanced]);
  const invalid = Object.keys(errors).length > 0 || Object.keys(advErrors).length > 0;
  // 必填项没填时等提交再报，其余即时显示
  const err = (k: keyof RuleForm) => {
    if (!submitted && (k === "target" ? !targetBlurred || !f.target.trim() : k === "node_ids" && !f.node_ids.length)) return undefined;
    return errors[k];
  };

  const body = toBody(f, origin, tag);
  const changes = editing ? diffBody(toBody(init.form, origin, tag), body, nameOf) : [];
  const impact = editing ? saveImpact(rule, rules, body) : null;
  // 组内配置不一致时允许直接保存来同步
  const drift = !changes.length && !!rule?.group && !!impact?.apply.length;
  const dirty = !editing || changes.length > 0 || drift;
  const impactText = !impact || !dirty ? "" : [
    impact.restart.length > 0 ? `保存将重启${impact.restart.length > 1 ? ` ${impact.restart.length} 个` : ""}实例，现有连接断开`
      : impact.apply.length > 0 ? "实例已停止，保存后不启动" : "",
    impact.create.length > 0 && `新建实例 ${impact.create.map(nameOf).join(", ")}`,
    impact.remove.length > 0 && `删除实例 ${impact.remove.map((r) => r.node_name || nameOf(r.node_id)).join(", ")}，连接断开`,
  ].filter(Boolean).join("；");

  const save = async (then: "close" | "continue") => {
    if (saving || !dirty) return;
    setSubmitted(true);
    setServerErr("");
    if (invalid) {
      if (errors.listen_ip || errors.udp_port || Object.keys(advErrors).length) setAdvOpen(true);
      setTimeout(() => {
        const el = formRef.current?.querySelector<HTMLElement>("[role=alert], [data-invalid]");
        el?.scrollIntoView({ block: "nearest" });
      });
      return;
    }
    setSaving(then);
    try {
      await api(editing ? `/api/rules/${encodeURIComponent(tag)}` : "/api/rules", { method: editing ? "PUT" : "POST", body });
      toast.success(`${editing ? "已保存" : "已创建"} ${tag}${multi ? `，${body.node_ids.length} 节点` : ""}`);
      onSaved();
      if (then === "close") { onClose(); return; }
      setF((p) => ({ ...p, tag: "", listen_port: freePort() }));
      setPortTouched(false);
      setSubmitted(false);
      const el = formRef.current?.querySelector<HTMLInputElement>("#r-target");
      el?.focus(); el?.select();
    } catch (e) { setServerErr(errMsg(e)); } finally { setSaving(""); }
  };

  // 失焦后统一成 host:port；没动过的原值不碰
  const onTargetBlur = () => {
    setTargetBlurred(true);
    const t = parseTarget(f.target);
    if (t.error === undefined && f.target !== origin.target) {
      const s = joinHostPort(t.host, t.port);
      if (s !== f.target) set("target", s);
    }
  };

  const setNodes = (v: string[]) => update((p) => ({ ...p, node_ids: v }));
  const toggleProto = (k: "tcp" | "udp") => update((p) => {
    const other = k === "tcp" ? "udp" : "tcp";
    return withProto(p, p.proto === "both" ? other : p.proto === k ? p.proto : "both");
  });
  const kbps = rateToKBps(f.rate_limit, f.rate_unit);
  const advKeys: [string, string, string, string][] = [
    ...ADV.map(([k, desc, def, range]): [string, string, string, string] => [k, desc, String(def), range]),
    ...Object.keys(init.form.advanced).filter((k) => !ADV.some((a) => a[0] === k)).map((k): [string, string, string, string] => [k, "未知参数", "", ""]),
  ];
  const advCount = Object.values(f.advanced).filter((v) => v !== "").length;
  const listenIP = f.listen_ip.trim();
  const advNote = [
    listenIP && listenIP !== "0.0.0.0" && `监听 ${listenIP}`, f.proto === "both" && f.udp_port && `UDP ${f.udp_port}`,
    ...Object.entries(f.advanced).filter(([, v]) => v !== "").map(([k, v]) => `${k}=${v}`),
  ].filter(Boolean).join("  ");
  const groupSize = rule?.group ? rules.filter((r) => r.group === rule.group).length : 0;

  return (
    <form ref={formRef} noValidate className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => { e.preventDefault(); void save("close"); }}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return;
        e.preventDefault();
        void save(e.shiftKey && !editing ? "continue" : "close");
      }}>
      <div className="flex-1 overflow-y-auto px-4 py-3">
        <div className="grid grid-cols-12 gap-x-3 gap-y-2.5">
          <Field label="节点" error={err("node_ids")}
            extra={editing && rule.group ? `组 ${rule.group}，同步 ${groupSize} 个实例` : multi ? `规则组，${f.node_ids.length} 个实例` : undefined}>
            <NodeMultiSelect value={f.node_ids} onChange={setNodes} nodes={nodes} disableLocal={tunnel} />
          </Field>

          <Field label="标签" htmlFor="r-tag" className="sm:col-span-6" error={err("tag")}
            extra={!editing && multi && tag ? `${tag}-n${f.node_ids.find((x) => x !== "0")} …` : undefined}>
            <Input id="r-tag" className={inputCls} value={f.tag} disabled={editing} autoComplete="off" spellCheck={false} placeholder={suggestedTag || "自动生成"}
              aria-invalid={!!err("tag")} onChange={(e) => set("tag", e.target.value)} />
          </Field>
          <Field label="备注" htmlFor="r-remark" className="sm:col-span-6">
            <Input id="r-remark" className={cn(inputCls, "font-sans")} value={f.remark} autoComplete="off" onChange={(e) => set("remark", e.target.value)} />
          </Field>

          <Field label="目标" htmlFor="r-target" className="col-span-12 sm:col-span-8" error={err("target")}>
            <Input id="r-target" className={inputCls} value={f.target} placeholder="host:port" autoComplete="off" autoCapitalize="none" spellCheck={false}
              aria-invalid={!!err("target")} onChange={(e) => set("target", e.target.value)} onBlur={onTargetBlur} />
          </Field>
          <Field label="监听端口" htmlFor="r-lport" className="col-span-12 sm:col-span-4" error={err("listen_port")}>
            <div className="flex gap-1">
              <Input id="r-lport" className={inputCls} inputMode="numeric" autoComplete="off" value={f.listen_port} aria-invalid={!!err("listen_port")}
                onChange={(e) => { setPortTouched(true); set("listen_port", e.target.value.trim()); }} />
              <Button type="button" variant="outline" className="h-8 w-8 shrink-0 p-0 shadow-none" title="随机空闲端口" aria-label="随机空闲端口"
                onClick={() => { const p = freePort(); if (p) { setPortTouched(false); set("listen_port", p); } }}><Dices /></Button>
            </div>
          </Field>


          <Field label="协议" className="sm:col-span-4">
            <Segments multi label="协议" items={(["tcp", "udp"] as const).map((k) => {
              const on = k === "tcp" ? hasTcp : hasUdp;
              return {
                label: k.toUpperCase(), on, onClick: () => toggleProto(k), disabled: tunnel && k === "udp",
                title: tunnel ? "TLS 隧道仅支持 TCP" : on && f.proto !== "both" ? "至少启用一个" : undefined,
              };
            })} />
          </Field>
          <Field label="PROXY protocol" className="sm:col-span-4" error={err("proxy_protocol")}
            hint={hasTcp && f.proxy_protocol !== "0" ? "落地需 acceptProxyProtocol" : undefined}>
            <Segments label="PROXY protocol" invalid={!!err("proxy_protocol")} items={["0", "1", "2"].map((v) => ({
              label: v === "0" ? "off" : `v${v}`, on: (hasTcp ? f.proxy_protocol : "0") === v, disabled: !hasTcp,
              title: hasTcp ? undefined : "仅 TCP", onClick: () => set("proxy_protocol", v),
            }))} />
          </Field>
          <Field label="转发方式" className="sm:col-span-4">
            <Segments label="转发方式" items={[
              { label: "直连", on: !tunnel, onClick: () => update((p) => withTunnel(p, "0")) },
              { label: "TLS 隧道", on: tunnel, onClick: () => { if (!tunnel) update((p) => withTunnel(p, usableExits.length === 1 ? String(usableExits[0].id) : "")); } },
            ]} />
          </Field>
          {tunnel && (
          <Field label="隧道出口" htmlFor="r-exit" error={err("tunnel_exit_id")}>
            <Select value={f.tunnel_exit_id} onValueChange={(v) => v && update((p) => withTunnel(p, v))}>
              <SelectTrigger id="r-exit" className={inputCls} aria-invalid={!!err("tunnel_exit_id")}><SelectValue placeholder="选择出口节点" /></SelectTrigger>
              <SelectContent>
                {exits.map((n) => (
                  <SelectItem key={n.id} value={String(n.id)} disabled={!canBeExit(n)}>
                    {n.name} <span className="font-mono text-xs text-muted-foreground">{canBeExit(n) ? joinHostPort(n.address!, n.tunnel_port!) : "未设隧道端口"}{n.online ? "" : " 离线"}</span>
                  </SelectItem>
                ))}
                {tunnel && f.tunnel_exit_id && !exits.some((n) => String(n.id) === f.tunnel_exit_id) && (
                  <SelectItem value={f.tunnel_exit_id} disabled>{nameOf(f.tunnel_exit_id)} 不可用</SelectItem>
                )}
              </SelectContent>
            </Select>
          </Field>
          )}
          <Field label="限速（单向）" htmlFor="r-rate" className="col-span-7 sm:col-span-6" error={err("rate_limit")} extra={kbps && f.rate_unit !== "kbs" ? `${kbps} KB/s` : undefined}>
            <div className="flex gap-1">
              <Input id="r-rate" className={inputCls} inputMode="decimal" autoComplete="off" value={f.rate_limit} placeholder="不限" aria-invalid={!!err("rate_limit")}
                onChange={(e) => set("rate_limit", e.target.value.trim())} />
              <Select value={f.rate_unit} onValueChange={(v) => set("rate_unit", v as RateUnit)}>
                <SelectTrigger className={cn(inputCls, "w-[84px] shrink-0 text-xs")} aria-label="限速单位"><SelectValue /></SelectTrigger>
                <SelectContent>{RATE_UNITS.map((u) => <SelectItem key={u.value} value={u.value}>{u.label}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </Field>
          <Field label="配额 GB" htmlFor="r-quota" className="col-span-5 sm:col-span-6" error={err("quota_gb")}>
            <Input id="r-quota" className={inputCls} inputMode="decimal" autoComplete="off" value={f.quota_gb} placeholder="不限" title="用尽后停止实例" aria-invalid={!!err("quota_gb")}
              onChange={(e) => set("quota_gb", e.target.value.trim())} />
          </Field>
        </div>

        <Fold className="mt-3 border-t pt-1" open={advOpen} onOpenChange={setAdvOpen} note={!advOpen && advNote}
          actions={advOpen && advCount > 0 && <button type="button" className="shrink-0 rounded px-1 text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50" onClick={() => set("advanced", {})}>tcp_pool 恢复默认</button>}>
        <div className="mb-2.5 grid grid-cols-12 gap-x-3 gap-y-2.5">
          <Field label="监听 IP" htmlFor="r-lip" className="col-span-6" error={err("listen_ip")}>
            <Input id="r-lip" className={inputCls} value={f.listen_ip} placeholder="0.0.0.0" autoComplete="off" spellCheck={false}
              aria-invalid={!!err("listen_ip")} onChange={(e) => set("listen_ip", e.target.value)} />
          </Field>
          <Field label="UDP 端口" htmlFor="r-uport" className="col-span-6" error={err("udp_port")}>
            <Input id="r-uport" className={inputCls} inputMode="numeric" autoComplete="off" disabled={f.proto !== "both"} value={f.proto === "both" ? f.udp_port : ""}
              placeholder={!hasUdp ? "off" : hasTcp ? "同 TCP" : "同目标"} aria-invalid={!!err("udp_port")} onChange={(e) => set("udp_port", e.target.value.trim())} />
          </Field>
        </div>
        <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1.5 sm:grid-cols-4">
          {advKeys.map(([k, desc, def, range]) => {
            const v = f.advanced[k] ?? "", bad = advErrors[k];
            return (
              <div key={k} className="min-w-0" title={[desc, range && `范围 ${range}`, def && `默认 ${def}`].filter(Boolean).join("，")}>
                <label htmlFor={`adv-${k}`} className={cn("block truncate font-mono text-[10.5px] leading-4", bad ? "text-destructive" : v !== "" ? "font-semibold text-primary" : "text-muted-foreground")}>{k}</label>
                <Input id={`adv-${k}`} inputMode="numeric" autoComplete="off" placeholder={def} value={v} aria-invalid={!!bad} data-invalid={bad ? "" : undefined}
                  className={cn(inputCls, "h-7 text-xs", v !== "" && !bad && "border-primary/60 bg-primary/10")}
                  onChange={(e) => set("advanced", { ...f.advanced, [k]: e.target.value.trim() })} />
                {bad && <p className="text-[10.5px] leading-4 text-destructive">范围 {bad}</p>}
              </div>
            );
          })}
        </div>
        </Fold>
      </div>

      <div className="shrink-0 border-t bg-muted/30 px-4 py-2.5">
        {serverErr && <p role="alert" className="mb-2 select-text break-words text-xs text-destructive">{serverErr}</p>}
        {(changes.length > 0 || drift) && (
          <ul aria-label="变更" className="mb-2 flex max-h-24 flex-wrap gap-x-4 gap-y-0.5 overflow-y-auto font-mono text-[11px] leading-[18px]">
            {drift && <li className="text-muted-foreground">组内配置不一致：{impact?.apply.map((r) => r.node_name).join(", ")}</li>}
            {changes.map((c) => (
              <li key={c.label} className="min-w-0 break-all">
                <span className="font-sans text-muted-foreground">{c.label}</span> <span className="text-muted-foreground line-through decoration-muted-foreground/50">{c.from}</span>
                <span className="text-muted-foreground"> → </span><span className="font-medium">{c.to}</span>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="mr-auto min-w-0 text-[11px] text-warning">{impactText}</span>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>取消</Button>
          {!editing && (
            <Button type="button" variant="outline" size="sm" className="shadow-none" disabled={!!saving} title="Ctrl/⌘ Shift Enter" onClick={() => save("continue")}>
              {saving === "continue" && <Loader2 className="animate-spin" />}创建并继续
            </Button>
          )}
          <Button type="submit" size="sm" disabled={!!saving || !dirty} title="Ctrl/⌘ Enter">
            {saving === "close" && <Loader2 className="animate-spin" />}{editing ? "保存" : "创建"}
          </Button>
        </div>
      </div>
    </form>
  );
}
