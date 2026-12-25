import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Dices, Loader2, SlidersHorizontal } from "lucide-react";
import { plainError } from "@/views/rules/ruleView";
import { api, ADV, type NodeInfo, type Rule } from "@/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Advanced, Field, SwitchRow } from "@/components/form";
import { NodeMultiSelect } from "@/components/node-select";
import {
  RATE_UNITS, autoTag, describeExtras, emptyRuleForm, emptyRuleOrigin, entryAddress, fromRule, isPort, listenersConflict, pickFreePort,
  rateError, resolveTarget, toBody, withProto, withTunnel, type Proto, type RateUnit, type RuleForm,
} from "@/lib/ruleForm";

export type SheetMode = "create" | "edit" | "duplicate";

interface Props {
  open: boolean; mode: SheetMode; rule: Rule | null; nodes: NodeInfo[]; rules: Rule[]; /** 新建时预先选好的中转机 */ nodeId?: string; onClose: () => void; onSaved: () => void;
}

const TAG_RE = /^[A-Za-z0-9_-]{1,32}$/;

const PROTOS: { value: Proto; label: string }[] = [
  { value: "both", label: "TCP 和 UDP" },
  { value: "tcp", label: "只转 TCP" },
  { value: "udp", label: "只转 UDP" },
];

const ADV_NAMES: Record<string, string> = {
  POOL_SIZE: "提前连好的连接数，0 为关闭",
  REFILL_BATCH: "一次补几条提前连接",
  CONNECT_TIMEOUT: "连落地机最多等几秒",
  IDLE_TIMEOUT: "没数据的连接几秒后断开",
  HALF_CLOSE_TIMEOUT: "一边关闭后再留几秒",
  PRECONNECT_TTL_MS: "提前连接多久换新，毫秒",
  SPLICE_CHUNK: "每次搬运的数据量，字节",
  UDP_IDLE_TIMEOUT: "UDP 没数据几秒后断开",
  UDP_SOCKET_BUFFER: "UDP 缓冲大小，字节",
  LISTEN_BACKLOG: "排队等接入的连接数",
  LOG_ENABLE: "记录日志，1 开 0 关",
  LOG_RATE_PER_SEC: "每秒最多记几条日志",
  TCP_KEEPIDLE: "空闲几秒后检查对方还在不在",
  TCP_KEEPINTVL: "每隔几秒检查一次",
  TCP_KEEPCNT: "几次没回应就断开",
  TCP_USER_TIMEOUT_MS: "发出后没回应最多等多久，毫秒",
};

// 机器上报的程序版本带特性列表；没有列表（还没上报）时不判定
const nodeLacksProxyProtocol = (n: NodeInfo) => {
  const v = n.report?.tcp_pool || "";
  return v.includes("features:") && !v.includes("proxy_protocol");
};

const canBeExit = (n: NodeInfo) => !!n.tunnel_port && !!n.address;

function usedPortsOn(nodeIds: string[], rules: Rule[], nodes: NodeInfo[]): number[] {
  return [
    ...rules.filter((r) => nodeIds.includes(String(r.node_id))).flatMap((r) => [r.listen_port, r.tunnel_local_port || 0]),
    ...nodes.filter((n) => nodeIds.includes(String(n.id))).map((n) => n.tunnel_port || 0),
  ];
}

function initialState(mode: SheetMode, rule: Rule | null, nodes: NodeInfo[], rules: Rule[], nodeId?: string) {
  const online = nodes.filter((n) => n.online && !n.deleting);
  const { form, origin } = rule
    ? fromRule(rule, rules, mode === "duplicate")
    : { form: { ...emptyRuleForm, node_ids: nodeId && nodes.some((n) => String(n.id) === nodeId && !n.deleting) ? [nodeId] : online.length === 1 ? [String(online[0].id)] : [] }, origin: emptyRuleOrigin };
  if (mode !== "edit") form.listen_port = String(pickFreePort(usedPortsOn(form.node_ids, rules, nodes)) || "");
  return { form, origin };
}

export function RuleSheet(props: Props) {
  const { open, mode, rule, onClose } = props;
  // 每次打开都换一个 key，表单从头初始化；打开期间列表自动刷新不会重置输入
  const [session, setSession] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) { setWasOpen(open); if (open) setSession(session + 1); }
  return (
    <Sheet open={open} onOpenChange={(v) => !v && onClose()}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle className="break-all">{mode === "edit" ? `编辑转发 ${rule?.tag}` : mode === "duplicate" ? "照这条再建一条" : "新建转发"}</SheetTitle>
          <SheetDescription className={mode === "duplicate" ? undefined : "sr-only"}>
            {mode === "duplicate" ? `设置和 ${rule?.tag} 一样，入口端口已换成新的` : "用户连中转机，中转机把流量转到落地机"}
          </SheetDescription>
        </SheetHeader>
        <RuleFormView key={session} {...props} />
      </SheetContent>
    </Sheet>
  );
}

function RuleFormView({ mode, rule, nodes, rules, nodeId, onClose, onSaved }: Props) {
  const editing = mode === "edit";
  const [init] = useState(() => initialState(mode, rule, nodes, rules, nodeId));
  const { origin } = init;
  const [f, setF] = useState<RuleForm>(init.form);
  const [portTouched, setPortTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [proxyVersion] = useState(init.form.proxy_protocol === "0" ? "2" : init.form.proxy_protocol);
  const formRef = useRef<HTMLFormElement>(null);

  const set = <K extends keyof RuleForm>(k: K, v: RuleForm[K]) => setF((p) => ({ ...p, [k]: v }));
  const multi = f.node_ids.length > 1;
  const tunnel = f.tunnel_exit_id !== "0";
  const hasTcp = f.proto !== "udp";
  const nameOf = (id: string) => (id === "0" ? "面板本机" : nodes.find((n) => String(n.id) === id)?.name || "已删除的机器");

  // 编辑时排除自己所在的整组，组成员会一起改
  const others = useMemo(() => rules.filter((r) => !(editing && rule && (r.tag === rule.tag || (!!rule.group && r.group === rule.group)))), [rules, editing, rule]);
  const usedPorts = useMemo(() => usedPortsOn(f.node_ids, others, nodes), [f.node_ids, others, nodes]);
  const newPort = () => { const p = pickFreePort([...usedPorts, Number(f.listen_port)]); if (p) set("listen_port", String(p)); };
  useEffect(() => {
    if (!editing && !portTouched && usedPorts.includes(Number(f.listen_port))) newPort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在占用情况变化时检查
  }, [usedPorts]);

  const firstNode = f.node_ids[0] || "0";
  const slugName = multi ? "grp" : firstNode === "0" ? "local" : nodes.find((n) => String(n.id) === firstNode)?.name || "";
  const suggestedTag = isPort(f.listen_port) ? autoTag(slugName, f.listen_port, rules.map((r) => r.tag)) : "";
  const tag = editing ? f.tag.trim() : f.tag.trim() || suggestedTag;

  // 和服务端同样的冲突规则：协议和监听地址都重叠才算占用
  const conflict = useMemo(() => {
    if (!isPort(f.listen_port)) return undefined;
    return others.find((r) => f.node_ids.some((id) => listenersConflict(
      { node_id: Number(id) || 0, listen_ip: f.listen_ip.trim(), listen_port: Number(f.listen_port), enable_tcp: f.proto !== "udp", enable_udp: f.proto !== "tcp" },
      { ...r, node_id: r.node_id || 0 },
    )));
  }, [others, f.node_ids, f.listen_ip, f.listen_port, f.proto]);

  const exits = nodes.filter((n) => !f.node_ids.includes(String(n.id)) && !n.deleting);
  const usableExits = exits.filter(canBeExit);

  type ErrorKey = keyof RuleForm;
  const errors = useMemo(() => {
    const e: Partial<Record<ErrorKey, string>> = {};
    const picked = nodes.filter((n) => f.node_ids.includes(String(n.id)));
    const deleting = picked.find((n) => n.deleting);
    if (!f.node_ids.length) e.node_ids = "先选一台中转机";
    else if (deleting) e.node_ids = `${deleting.name} 正在删除，取消勾选它再保存`;
    const target = resolveTarget(f, origin);
    if (target.error) e.target = target.error;
    if (!isPort(f.listen_port)) e.listen_port = "端口不对，填 1 到 65535，或点右边换一个";
    else if (conflict) e.listen_port = `端口 ${f.listen_port} 已被转发 ${conflict.tag} 占用，点右边换一个`;
    const rateErr = rateError(f.rate_limit, f.rate_unit);
    if (rateErr) e.rate_limit = rateErr;
    if (f.quota_gb && !(Number(f.quota_gb) >= 0)) e.quota_gb = "流量上限要填数字，不限就留空";
    const old = hasTcp && f.proxy_protocol !== "0" ? picked.find(nodeLacksProxyProtocol) : undefined;
    if (old) e.proxy_protocol = `${old.name} 的程序太旧，不支持这个功能，先升级它或关掉这个开关`;
    if (tunnel) {
      const exit = nodes.find((n) => String(n.id) === f.tunnel_exit_id);
      if (f.node_ids.includes("0")) e.tunnel_exit_id = "面板本机不能用隧道加密，上面换一台中转机，或关掉这个开关";
      else if (!f.tunnel_exit_id) e.tunnel_exit_id = "选一台出口机器";
      else if (!exit || exit.deleting) e.tunnel_exit_id = "原来的出口机器不能用了，换一台";
      else if (f.node_ids.includes(f.tunnel_exit_id)) e.tunnel_exit_id = `${exit.name} 已经是中转机，出口要选另一台`;
      else if (!canBeExit(exit)) e.tunnel_exit_id = `${exit.name} 还不能当出口，去中转机页给它填入口地址和隧道端口`;
      else if (!exit.tunnel_ready) e.tunnel_exit_id = `${exit.name} 还没准备好，确认它在线并已升级到新版`;
    }
    if (f.proto === "both" && f.udp_port && !isPort(f.udp_port)) e.udp_port = "端口不对，填 1 到 65535，或留空";
    if (!editing && f.tag.trim()) {
      if (!TAG_RE.test(f.tag.trim())) e.tag = "名称只能用字母、数字、横杠和下划线，最多 32 个";
      else if (rules.some((r) => r.tag === f.tag.trim())) e.tag = "这个名称已经有了，换一个或留空";
    }
    for (const [k, , , range] of ADV) {
      const v = f.advanced[k];
      const [min, max] = range.split("-").map(Number);
      if (v && !(/^\d+$/.test(v) && +v >= min && +v <= max)) { e.advanced = `「${ADV_NAMES[k] || k}」要填 ${min} 到 ${max} 的整数`; break; }
    }
    return e;
  }, [f, origin, nodes, rules, editing, conflict, hasTcp, tunnel]);
  const err = (k: ErrorKey) => (submitted ? errors[k] : undefined);
  // 端口冲突和目标写错马上能看出来，不必等到保存
  const portErr = errors.listen_port && (submitted || conflict) ? errors.listen_port : undefined;
  const [targetBlurred, setTargetBlurred] = useState(false);
  const targetErr = submitted || (targetBlurred && f.target.trim()) ? errors.target : undefined;

  const save = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (saving) return;
    setSubmitted(true);
    const first = Object.values(errors)[0];
    if (first) {
      toast.error(first);
      // 先收回再打开，用户手动收起过也能重新展开
      setReveal(false);
      setTimeout(() => {
        setReveal(true);
        setTimeout(() => formRef.current?.querySelector("[role=alert]")?.scrollIntoView({ block: "center", behavior: "smooth" }), 60);
      });
      return;
    }
    const body = toBody(f, origin, tag);
    setSaving(true);
    try {
      await api(editing ? `/api/rules/${encodeURIComponent(tag)}` : "/api/rules", { method: editing ? "PUT" : "POST", body });
      const many = multi || (editing && !!rule?.group);
      toast.success(`${editing ? "已保存" : "已创建"} ${tag}${many ? (editing ? "，同组的机器一起改了" : `，共 ${body.node_ids.length} 台`) : ""}`, {
        description: body.node_ids.some(Boolean) ? "几秒后在中转机上生效" : undefined,
      });
      onSaved(); onClose();
    } catch (e) { toast.error(plainError(e)); } finally { setSaving(false); }
  };

  const removed = editing ? init.form.node_ids.filter((id) => !f.node_ids.includes(id)) : [];
  const nodeHint = removed.length && f.node_ids.length ? <span className="text-warning">保存后会删掉 {removed.map(nameOf).join("、")} 上的这条转发，正在用的连接会断。</span>
    : multi ? "每台都会开同样的转发，以后改一处全部一起改。"
    : !nodes.length ? "还没有中转机，可以去中转机页添加，或先用面板本机。"
    : !f.node_ids.length ? "点一台来用，也可以选多台。" : undefined;

  const entries = f.node_ids.map((id) => ({
    id, text: entryAddress(f.listen_ip.trim(), Number(f.listen_port), id === "0" ? undefined : nodes.find((n) => String(n.id) === id)?.address, id === "0" ? location.hostname : undefined),
  }));
  const shown = entries.flatMap((x) => (x.text ? [x.text] : []));
  const noAddress = entries.filter((x) => !x.text).map((x) => nameOf(x.id));
  const portChanged = editing && isPort(f.listen_port) && f.listen_port !== init.form.listen_port;
  const portHint = !isPort(f.listen_port) || !f.node_ids.length ? undefined : (
    <>
      {shown.length > 0 && <>用户连 <b className="break-all font-mono font-medium text-foreground">{shown.slice(0, 2).join("、")}</b>{shown.length > 2 && ` 等 ${shown.length} 个`}</>}
      {portChanged ? <span className="text-warning">{shown.length > 0 && "，"}端口改了，用户那边也要改</span>
        : shown.length > 0 ? noAddress.length > 0 && `，${noAddress.join("、")} 没填入口地址` : `${noAddress.join("、")} 没填入口地址，去中转机页填上就能看到用户该连哪里`}
    </>
  );

  const extras = describeExtras(f, editing);
  const [startExpanded] = useState(!!extras);
  const extraErr = submitted && !!(errors.rate_limit || errors.quota_gb || errors.proxy_protocol || errors.tunnel_exit_id || errors.udp_port || errors.tag || errors.advanced);
  const advCount = Object.values(f.advanced).filter((v) => v !== "").length;

  return (
    <form ref={formRef} onSubmit={save} noValidate className="flex min-h-0 flex-1 flex-col">
      <SheetBody className="space-y-6">
        <Field label="用哪台中转机" error={err("node_ids")} hint={nodeHint}>
          <NodeMultiSelect value={f.node_ids} onChange={(v) => set("node_ids", v)} nodes={nodes} />
        </Field>

        <Field label="转到哪台落地机" htmlFor="r-target" error={targetErr}
          hint={f.proto === "both" && isPort(f.udp_port) ? `UDP 转到它的 ${f.udp_port} 端口，在更多设置里改。` : undefined}>
          <Input id="r-target" className="font-mono" value={f.target} placeholder="1.2.3.4:443" autoComplete="off" autoCapitalize="none" spellCheck={false}
            autoFocus={mode === "create" && f.node_ids.length > 0 && matchMedia("(pointer: fine)").matches}
            aria-invalid={!!targetErr} onChange={(e) => set("target", e.target.value)} onBlur={() => setTargetBlurred(true)} />
        </Field>

        <Field label="入口端口" htmlFor="r-port" error={portErr} hint={portHint}>
          <div className="flex gap-2">
            <Input id="r-port" className="w-32 font-mono" inputMode="numeric" value={f.listen_port} aria-invalid={!!portErr}
              onChange={(e) => { setPortTouched(true); set("listen_port", e.target.value.trim()); }} />
            <Button type="button" variant="outline" onClick={newPort}><Dices />换一个</Button>
          </div>
        </Field>

        <Field label="备注" htmlFor="r-remark" optional>
          <Input id="r-remark" value={f.remark} placeholder="例如 香港主线" onChange={(e) => set("remark", e.target.value)} />
        </Field>

        <Advanced title="更多设置" icon={SlidersHorizontal} summary={extras || "限速、流量上限、真实 IP 等，不改也能用"} defaultOpen={startExpanded} forceOpen={reveal && extraErr}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="限速" htmlFor="r-rate" error={err("rate_limit")} hint="上传和下载各自算">
              <div className="flex gap-1.5">
                <Input id="r-rate" inputMode="decimal" value={f.rate_limit} placeholder="不限" aria-invalid={!!err("rate_limit")} onChange={(e) => set("rate_limit", e.target.value)} />
                <Select value={f.rate_unit} onValueChange={(v) => set("rate_unit", v as RateUnit)}>
                  <SelectTrigger className="w-24 shrink-0" aria-label="限速单位"><SelectValue /></SelectTrigger>
                  <SelectContent>{RATE_UNITS.map((u) => <SelectItem key={u.value} value={u.value}>{u.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            </Field>
            <Field label="流量上限（GB）" htmlFor="r-quota" error={err("quota_gb")} hint="用完自动停，重新启动后从 0 算">
              <Input id="r-quota" inputMode="decimal" value={f.quota_gb} placeholder="不限" aria-invalid={!!err("quota_gb")} onChange={(e) => set("quota_gb", e.target.value.trim())} />
            </Field>
          </div>

          <div className="mt-3 divide-y border-b">
            <SwitchRow label="让落地机看到用户真实 IP" checked={hasTcp && f.proxy_protocol !== "0"} disabled={!hasTcp} error={err("proxy_protocol")}
              hint={!hasTcp ? "只转 UDP 时用不了。" : f.proxy_protocol !== "0" ? <span className="text-warning">落地机也要打开接收（acceptProxyProtocol），否则连不上。</span> : "不开时，落地机看到的都是中转机的 IP。"}
              onChange={(on) => set("proxy_protocol", on ? proxyVersion : "0")}>
              {hasTcp && f.proxy_protocol !== "0" && (
                <Select value={f.proxy_protocol} onValueChange={(v) => set("proxy_protocol", v)}>
                  <SelectTrigger aria-label="真实 IP 的格式"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="2">v2 格式，一般用这个</SelectItem>
                    <SelectItem value="1">v1 格式，落地机只认旧格式时用</SelectItem>
                  </SelectContent>
                </Select>
              )}
            </SwitchRow>
            <SwitchRow label="隧道加密" checked={tunnel} disabled={!tunnel && !usableExits.length} error={err("tunnel_exit_id")}
              hint={!tunnel && !usableExits.length ? "需要另一台机器当出口，先去中转机页给它填入口地址和隧道端口。" : "先加密传到另一台出口机器，再转到落地机。只能转 TCP。"}
              onChange={(on) => setF((p) => withTunnel(p, !on ? "0" : usableExits.length === 1 ? String(usableExits[0].id) : ""))}>
              {tunnel && (
                <Select value={f.tunnel_exit_id} onValueChange={(v) => setF((p) => withTunnel(p, v))}>
                  <SelectTrigger aria-label="出口机器" aria-invalid={!!err("tunnel_exit_id")}><SelectValue placeholder="选出口机器" /></SelectTrigger>
                  <SelectContent>
                    {exits.map((n) => (
                      <SelectItem key={n.id} value={String(n.id)} disabled={!canBeExit(n)}>
                        出口 {n.name}{!canBeExit(n) ? "（没设隧道端口）" : !n.online ? "（离线）" : ""}
                      </SelectItem>
                    ))}
                    {f.tunnel_exit_id && !exits.some((n) => String(n.id) === f.tunnel_exit_id) && (
                      <SelectItem value={f.tunnel_exit_id} disabled>{nameOf(f.tunnel_exit_id)}（不能当出口）</SelectItem>
                    )}
                  </SelectContent>
                </Select>
              )}
            </SwitchRow>
          </div>

          <div className="mt-4 space-y-4">
            <Field label="转发类型" hint={tunnel ? "开了隧道加密，只能转 TCP。" : undefined}>
              <div role="radiogroup" aria-label="转发类型" className="grid grid-cols-3 gap-0.5 rounded-lg border bg-muted/60 p-[3px]">
                {PROTOS.map((p) => (
                  <button key={p.value} type="button" role="radio" aria-checked={f.proto === p.value} disabled={tunnel && p.value !== "tcp"} onClick={() => setF((x) => withProto(x, p.value))}
                    className={cn("h-7 rounded-md text-[13px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50",
                      f.proto === p.value && "bg-card text-foreground shadow-sm")}>
                    {p.label}
                  </button>
                ))}
              </div>
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              {f.proto === "both" && (
                <Field label="UDP 用另一个端口" htmlFor="r-udp" error={err("udp_port")}>
                  <Input id="r-udp" className="font-mono" inputMode="numeric" value={f.udp_port} placeholder="和 TCP 一样" aria-invalid={!!err("udp_port")} onChange={(e) => set("udp_port", e.target.value.trim())} />
                </Field>
              )}
              {!editing && (
                <Field label="名称" htmlFor="r-tag" error={err("tag")} hint={multi && tag ? `每台后面会加编号，例如 ${tag}-n${f.node_ids.find((x) => x !== "0")}` : undefined}>
                  <Input id="r-tag" value={f.tag} placeholder={suggestedTag || "自动生成"} aria-invalid={!!err("tag")} onChange={(e) => set("tag", e.target.value)} />
                </Field>
              )}
              <Field label="监听 IP" htmlFor="r-lip" hint="中转机有多个 IP 时，只用其中一个接收">
                <Input id="r-lip" className="font-mono" value={f.listen_ip} placeholder="0.0.0.0" onChange={(e) => set("listen_ip", e.target.value)} />
              </Field>
            </div>
            <Advanced title="技术参数" summary={advCount ? `改过 ${advCount} 项` : "全部默认，一般不用改"} forceOpen={reveal && !!err("advanced")}>
              {err("advanced") && <p role="alert" className="mb-2 text-xs text-destructive">{err("advanced")}</p>}
              <div className="-my-2 divide-y">
                {ADV.map(([k, , def, range]) => (
                  <div key={k} className="flex items-center gap-3 py-2">
                    <label htmlFor={`adv-${k}`} className="min-w-0 flex-1">
                      <span className="block text-[13px]">{ADV_NAMES[k] || k}</span>
                      <span className="block break-all font-mono text-[11px] text-muted-foreground">{k} {range}</span>
                    </label>
                    <Input id={`adv-${k}`} className="h-8 w-24 shrink-0 font-mono text-xs" inputMode="numeric" placeholder={String(def)} value={f.advanced[k] ?? ""}
                      onChange={(e) => set("advanced", { ...f.advanced, [k]: e.target.value.trim() })} />
                  </div>
                ))}
              </div>
            </Advanced>
          </div>
        </Advanced>
      </SheetBody>
      <SheetFooter>
        <Button type="button" variant="outline" onClick={onClose}>取消</Button>
        <Button type="submit" disabled={saving}>{saving && <Loader2 className="animate-spin" />}{editing ? "保存" : "创建转发"}</Button>
      </SheetFooter>
    </form>
  );
}
