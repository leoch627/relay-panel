import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { ChevronDown, Dices, Loader2, SlidersHorizontal } from "lucide-react";
import { api, ADV, errMsg, type NodeInfo, type Rule } from "@/api";
import { bytesToGBText, cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { NodeSelect } from "@/components/node-select";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { RATE_UNITS, applyPastedPort, autoTag, listenersConflict, pickFreePort, rateError, rateFromKBps, rateToKBps, splitHostPort, type RateUnit } from "@/lib/ruleForm";

export type SheetMode = "create" | "edit" | "duplicate";

interface RuleForm {
  tag: string; remark: string; listen_ip: string; listen_port: string;
  remote_host: string; remote_tcp_port: string; remote_udp_port: string;
  enable_tcp: boolean; enable_udp: boolean; node_id: string;
  rate_limit: string; rate_unit: RateUnit; traffic_quota_gb: string; advanced: Record<string, string>;
  proxy_protocol: string;
  tunnel: string; tunnel_exit_id: string;
}

const emptyForm: RuleForm = {
  tag: "", remark: "", listen_ip: "0.0.0.0", listen_port: "", remote_host: "",
  remote_tcp_port: "", remote_udp_port: "", enable_tcp: true, enable_udp: true,
  node_id: "0", rate_limit: "", rate_unit: "mbps", traffic_quota_gb: "", advanced: {}, proxy_protocol: "0",
  tunnel: "", tunnel_exit_id: "",
};

// 节点上报的 tcp_pool --version 带特性列表；没有特性列表（未上报）时不判定
const nodeLacksProxyProtocol = (n?: NodeInfo) => {
  const v = n?.report?.tcp_pool || "";
  return v.includes("features:") && !v.includes("proxy_protocol");
};

function fromRule(r: Rule): RuleForm {
  const rate = rateFromKBps(r.rate_limit_kbps);
  return {
    tag: r.tag, remark: r.remark, listen_ip: r.listen_ip, listen_port: String(r.listen_port), remote_host: r.remote_host,
    remote_tcp_port: r.enable_tcp && r.remote_tcp_port ? String(r.remote_tcp_port) : "",
    remote_udp_port: r.enable_udp && r.remote_udp_port ? String(r.remote_udp_port) : "",
    enable_tcp: r.enable_tcp, enable_udp: r.enable_udp, node_id: String(r.node_id),
    rate_limit: rate.value, rate_unit: rate.unit,
    traffic_quota_gb: bytesToGBText(r.traffic_quota_bytes),
    advanced: Object.fromEntries(Object.entries(r.advanced || {}).map(([k, v]) => [k, String(v)])),
    proxy_protocol: String(r.proxy_protocol || 0),
    tunnel: r.tunnel || "", tunnel_exit_id: r.tunnel_exit_id ? String(r.tunnel_exit_id) : "",
  };
}

const TAG_RE = /^[A-Za-z0-9_-]{1,32}$/;
const isPort = (s: string) => /^\d+$/.test(s) && +s >= 1 && +s <= 65535;

function Field({ label, htmlFor, hint, error, children, className }: { label: string; htmlFor?: string; hint?: React.ReactNode; error?: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("space-y-2", className)}>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {error ? <p className="text-xs text-destructive">{error}</p> : hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function Section({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-4">
      <div>
        <h3 className="text-[13px] font-semibold">{title}</h3>
        {description && <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>}
      </div>
      {children}
    </section>
  );
}

function ProtoCard({ checked, onChange, title, desc }: { checked: boolean; onChange: (v: boolean) => void; title: string; desc: string }) {
  return (
    <label className={cn("flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors", checked ? "border-primary/50 bg-primary/[0.04] ring-1 ring-primary/20" : "hover:bg-muted/50")}>
      <Checkbox checked={checked} onCheckedChange={(v) => onChange(v === true)} className="mt-0.5" />
      <span>
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-xs text-muted-foreground">{desc}</span>
      </span>
    </label>
  );
}

export function RuleSheet({ open, mode, rule, nodes, rules, onClose, onSaved }: {
  open: boolean; mode: SheetMode; rule: Rule | null; nodes: NodeInfo[]; rules: Rule[]; onClose: () => void; onSaved: () => void;
}) {
  const [f, setF] = useState<RuleForm>(emptyForm);
  const [origQuota, setOrigQuota] = useState({ text: "", bytes: 0 });
  const [advOpen, setAdvOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const editing = mode === "edit";

  useEffect(() => {
    if (!open) return;
    setSubmitted(false);
    if (rule) {
      const form = fromRule(rule);
      if (mode === "duplicate") { form.tag = ""; form.listen_port = ""; }
      setF(form);
      setOrigQuota({ text: form.traffic_quota_gb, bytes: rule.traffic_quota_bytes });
      setAdvOpen(Object.keys(rule.advanced || {}).length > 0);
    } else {
      setF({ ...emptyForm });
      setOrigQuota({ text: "", bytes: 0 });
      setAdvOpen(false);
    }
  }, [open, rule, mode]);

  const set = <K extends keyof RuleForm>(k: K, v: RuleForm[K]) => setF((p) => ({ ...p, [k]: v }));

  // 同一节点上已占用的监听端口（编辑时排除自己），只用于随机挑空闲端口
  const usedPorts = useMemo(() => rules.filter((r) => String(r.node_id) === f.node_id && (!editing || r.tag !== rule?.tag)).map((r) => r.listen_port), [rules, f.node_id, editing, rule]);
  const nodeName = f.node_id === "0" ? "local" : nodes.find((n) => String(n.id) === f.node_id)?.name || "";
  const suggestedTag = isPort(f.listen_port) ? autoTag(nodeName, f.listen_port, rules.map((r) => r.tag)) : "";
  const tagValue = editing ? f.tag.trim() : f.tag.trim() || suggestedTag;
  const rateKB = rateToKBps(f.rate_limit, f.rate_unit);
  const rateErr = rateError(f.rate_limit, f.rate_unit);
  // 和服务端同样的冲突规则：协议和监听地址都重叠才算占用
  const conflictWith = useMemo(() => {
    if (!isPort(f.listen_port)) return undefined;
    const me = { node_id: Number(f.node_id) || 0, listen_ip: f.listen_ip.trim(), listen_port: Number(f.listen_port), enable_tcp: f.enable_tcp, enable_udp: f.enable_udp };
    return rules.find((r) => (!editing || r.tag !== rule?.tag) && listenersConflict(me, { ...r, node_id: r.node_id || 0 }));
  }, [rules, f.node_id, f.listen_ip, f.listen_port, f.enable_tcp, f.enable_udp, editing, rule]);

  // 远端地址粘贴成 1.2.3.4:443 时自动拆出端口
  const onHostBlur = () => {
    const hp = splitHostPort(f.remote_host);
    if (!hp) return;
    const { next, keptUdp } = applyPastedPort({ ...f, remote_host: hp.host }, hp.port);
    setF(next);
    if (keptUdp) toast.info(`远端 TCP 端口已改为 ${hp.port}`, { description: `UDP 端口仍是单独设置的 ${f.remote_udp_port}，需要的话一起改。` });
  };

  const errors = useMemo(() => {
    const e: Partial<Record<keyof RuleForm, string>> = {};
    if (f.tag.trim() && !TAG_RE.test(f.tag.trim())) e.tag = "字母、数字、下划线或横杠，1-32 位";
    else if (!editing && f.tag.trim() && rules.some((r) => r.tag === f.tag.trim())) e.tag = "这个标签已被使用";
    if (!isPort(f.listen_port)) e.listen_port = "端口需在 1-65535";
    else if (conflictWith) e.listen_port = `和转发 ${conflictWith.tag} 的监听冲突`;
    if (!f.remote_host.trim()) e.remote_host = "请填写落地机 IP 或域名";
    else if (/\s/.test(f.remote_host.trim()) || (splitHostPort(f.remote_host) && !f.remote_host.trim().startsWith("["))) e.remote_host = "地址里不要带端口，端口填在下面";
    if (!f.enable_tcp && !f.enable_udp) e.enable_tcp = "TCP / UDP 至少启用一个";
    if (f.enable_tcp && !isPort(f.remote_tcp_port)) e.remote_tcp_port = "端口需在 1-65535";
    if (f.enable_udp && (f.remote_udp_port || !f.enable_tcp) && !isPort(f.remote_udp_port)) e.remote_udp_port = "端口需在 1-65535";
    if (rateErr) e.rate_limit = rateErr;
    if (f.traffic_quota_gb && !(Number(f.traffic_quota_gb) >= 0)) e.traffic_quota_gb = "请输入非负数";
    if (nodes.some((n) => String(n.id) === f.node_id && n.deleting)) e.node_id = "该节点正在清理，请选择其他节点";
    if (f.proxy_protocol !== "0" && f.enable_tcp && nodeLacksProxyProtocol(nodes.find((n) => String(n.id) === f.node_id))) {
      e.proxy_protocol = "该节点的 tcp_pool 内核不支持 PROXY protocol，请先升级节点";
    }
    if (f.tunnel) {
      const exit = nodes.find((n) => String(n.id) === f.tunnel_exit_id);
      if (f.node_id === "0") e.tunnel = "TLS 隧道只能用于被控节点，请先选择中转节点";
      else if (!exit) e.tunnel = "请选择出口节点";
      else if (exit.id === Number(f.node_id)) e.tunnel = "出口节点不能与中转节点相同";
      else if (!exit.tunnel_port || !exit.address) e.tunnel = `出口节点 ${exit.name} 未开启 TLS 隧道或未填写入口地址（节点管理 → 编辑）`;
    }
    const badAdv = Object.entries(f.advanced).find(([, v]) => v !== "" && !/^\d+$/.test(v));
    if (badAdv) e.advanced = `${badAdv[0]} 需为非负整数`;
    return e;
  }, [f, nodes, rules, editing, conflictWith, rateErr]);
  const err = (k: keyof RuleForm) => (submitted ? errors[k] : undefined);
  const advCount = Object.values(f.advanced).filter((v) => v !== "").length;

  const save = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setSubmitted(true);
    const first = Object.values(errors)[0];
    if (first) { toast.error(first); return; }
    const quotaBytes = f.traffic_quota_gb === origQuota.text ? origQuota.bytes : Math.round((parseFloat(f.traffic_quota_gb) || 0) * 1073741824);
    const body = {
      tag: tagValue, remark: f.remark.trim(), listen_ip: f.listen_ip.trim(),
      listen_port: Number(f.listen_port), remote_host: f.remote_host.trim(),
      remote_tcp_port: f.enable_tcp ? Number(f.remote_tcp_port) : 0,
      remote_udp_port: f.enable_udp ? Number(f.remote_udp_port || f.remote_tcp_port) : 0,
      enable_tcp: f.enable_tcp, enable_udp: f.enable_udp,
      node_id: Number(f.node_id) || 0,
      rate_limit_kbps: rateKB || 0,
      traffic_quota_bytes: quotaBytes,
      proxy_protocol: f.enable_tcp ? Number(f.proxy_protocol) || 0 : 0,
      tunnel: f.tunnel, tunnel_exit_id: f.tunnel ? Number(f.tunnel_exit_id) || 0 : 0,
      advanced: Object.fromEntries(Object.entries(f.advanced).filter(([, v]) => v !== "").map(([k, v]) => [k, parseInt(v, 10)])),
    };
    setSaving(true);
    try {
      await api(editing ? `/api/rules/${encodeURIComponent(body.tag)}` : "/api/rules", { method: editing ? "PUT" : "POST", body });
      toast.success(editing ? `已保存 ${body.tag}` : `已创建 ${body.tag}`, { description: body.node_id ? "节点将在约 5 秒内拉取生效" : undefined });
      onSaved(); onClose();
    } catch (e) { toast.error(errMsg(e)); } finally { setSaving(false); }
  };

  const rate = rateKB || 0;
  const exitCandidates = nodes.filter((n) => !n.deleting && String(n.id) !== f.node_id);
  const selectedExit = nodes.find((n) => String(n.id) === f.tunnel_exit_id);

  return (
    <Sheet open={open} onOpenChange={(v) => !v && onClose()}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{editing ? `编辑转发 · ${rule?.tag}` : mode === "duplicate" ? "复制为新转发" : "新建转发"}</SheetTitle>
          <SheetDescription>实例名为 tcp-pool@标签；远端节点的规则约 5 秒内经轮询生效</SheetDescription>
        </SheetHeader>
        <form id="rule-form" onSubmit={save} className="contents">
          <SheetBody className="space-y-8">
            <Section title="基本信息">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="标签" htmlFor="r-tag" error={err("tag")} hint={editing ? "标签创建后不可修改" : f.tag.trim() ? "唯一标识，字母数字横杠" : suggestedTag ? `留空将使用 ${suggestedTag}` : "可留空，按节点和端口自动生成"}>
                  <Input id="r-tag" value={f.tag} disabled={editing} placeholder={suggestedTag || "可留空自动生成"} aria-invalid={!!err("tag")} onChange={(e) => set("tag", e.target.value)} />
                </Field>
                <Field label="备注" htmlFor="r-remark" hint="可选">
                  <Input id="r-remark" value={f.remark} placeholder="如 电信优化线路" onChange={(e) => set("remark", e.target.value)} />
                </Field>
                <Field label="运行节点" htmlFor="r-node" error={err("node_id")} className="sm:col-span-2">
                  <NodeSelect id="r-node" value={f.node_id} onChange={(v) => set("node_id", v)} nodes={nodes} />
                </Field>
              </div>
            </Section>

            <Section title="入口" description="用户连接的中转节点地址">
              <div className="grid gap-4 sm:grid-cols-[1fr_140px]">
                <Field label="监听 IP" htmlFor="r-lip" hint="所选节点上的网卡地址，0.0.0.0 / :: 表示全部">
                  <Input id="r-lip" className="font-mono" value={f.listen_ip} placeholder="0.0.0.0" onChange={(e) => set("listen_ip", e.target.value)} />
                </Field>
                <Field label="监听端口" htmlFor="r-lport" error={err("listen_port")}>
                  <div className="flex gap-1.5">
                    <Input id="r-lport" className="font-mono" inputMode="numeric" value={f.listen_port} placeholder="20000" aria-invalid={!!err("listen_port")} onChange={(e) => set("listen_port", e.target.value)} autoFocus={!editing} />
                    <Button type="button" variant="outline" size="icon" title="随机一个空闲端口" onClick={() => { const p = pickFreePort(usedPorts); if (p) set("listen_port", String(p)); }}>
                      <Dices /><span className="sr-only">随机空闲端口</span>
                    </Button>
                  </div>
                </Field>
              </div>
            </Section>

            <Section title="转发方式" description="中转节点到落地机之间的链路">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="方式" htmlFor="r-tunnel" error={err("tunnel")} className={f.tunnel ? undefined : "sm:col-span-2"}
                  hint={f.tunnel ? undefined : "直连：中转节点直接连接落地机"}>
                  <Select value={f.tunnel || "direct"} onValueChange={(v) => set("tunnel", v === "direct" ? "" : v)}>
                    <SelectTrigger id="r-tunnel" aria-invalid={!!err("tunnel")}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="direct">直连（默认）</SelectItem>
                      <SelectItem value="gost_tls">TLS 隧道（gost relay+tls）</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                {f.tunnel && (
                  <Field label="出口节点" htmlFor="r-exit">
                    <Select value={f.tunnel_exit_id} onValueChange={(v) => set("tunnel_exit_id", v)}>
                      <SelectTrigger id="r-exit"><SelectValue placeholder="选择出口节点" /></SelectTrigger>
                      <SelectContent>
                        {exitCandidates.map((n) => (
                          <SelectItem key={n.id} value={String(n.id)}>
                            {n.name}{n.tunnel_port && n.address ? ` · ${n.address}:${n.tunnel_port}` : " · 未开启隧道"}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                )}
              </div>
              {f.tunnel && (
                <p className="text-xs text-muted-foreground">
                  中转节点把流量加密送到出口节点，再由出口连接下面的落地地址（出口可以就是落地机本身，此时落地地址可填 127.0.0.1）。
                  限速、配额和 PROXY 头仍在中转节点生效，PROXY 头经隧道原样到达落地机。出口节点需在「节点管理」里开启 TLS 隧道端口。
                  {selectedExit && selectedExit.tunnel_port && !selectedExit.report?.tunnel_ready && <span className="block text-warning">出口节点还没上报隧道证书（需在线并升级到新版），就绪前规则不会启动。</span>}
                </p>
              )}
            </Section>

            <Section title="落地" description="流量最终转发到的目标">
              <Field label="远端地址" htmlFor="r-host" error={err("remote_host")} hint={f.tunnel ? "由出口节点连接；可以直接粘贴 1.2.3.4:443" : "可以直接粘贴 1.2.3.4:443，端口会自动拆到下面"}>
                <Input id="r-host" className="font-mono" value={f.remote_host} placeholder="1.2.3.4 或 example.com" aria-invalid={!!err("remote_host")} onChange={(e) => set("remote_host", e.target.value)} onBlur={onHostBlur} />
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <ProtoCard checked={f.enable_tcp} onChange={(v) => set("enable_tcp", v)} title="TCP" desc="预连接池加速，支持 splice 零拷贝" />
                <ProtoCard checked={f.enable_udp} onChange={(v) => set("enable_udp", v)} title="UDP" desc="会话级转发，适合游戏 / DNS / QUIC" />
              </div>
              {err("enable_tcp") && <p className="-mt-2 text-xs text-destructive">{err("enable_tcp")}</p>}
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="远端 TCP 端口" htmlFor="r-tport" error={err("remote_tcp_port")}>
                  <Input id="r-tport" className="font-mono" inputMode="numeric" disabled={!f.enable_tcp} value={f.remote_tcp_port} placeholder={f.enable_tcp ? "443" : "未启用"} aria-invalid={!!err("remote_tcp_port")} onChange={(e) => set("remote_tcp_port", e.target.value)} />
                </Field>
                <Field label="远端 UDP 端口" htmlFor="r-uport" error={err("remote_udp_port")} hint={f.enable_udp && f.enable_tcp ? "留空则与 TCP 端口相同" : undefined}>
                  <Input id="r-uport" className="font-mono" inputMode="numeric" disabled={!f.enable_udp} value={f.remote_udp_port} placeholder={!f.enable_udp ? "未启用" : f.enable_tcp ? "同 TCP" : "53"} aria-invalid={!!err("remote_udp_port")} onChange={(e) => set("remote_udp_port", e.target.value)} />
                </Field>
              </div>
              <Field
                label="PROXY protocol（传递用户真实 IP）"
                htmlFor="r-proxy"
                error={err("proxy_protocol")}
                hint={
                  !f.enable_tcp ? "仅适用于 TCP 转发，UDP 不发送 PROXY 头" : (
                    <span className="block space-y-1">
                      <span className="block">在每条 TCP 连接开头写入 PROXY 头，落地机（如 v2node / Xray 入站开启 acceptProxyProtocol）据此看到用户真实 IP，而不是中转机 IP。UDP 不发送。</span>
                      {f.proxy_protocol !== "0" && (
                        <span className="block text-warning">
                          落地端开启 acceptProxyProtocol 后，不带 PROXY 头的直连会被拒绝：同一个落地入站要么全部经中转、要么都不开启。落地端未开启时请勿启用，否则连接会失败。开启后预连接最长保留 8 秒（落地端读头超时约 10 秒）。
                        </span>
                      )}
                    </span>
                  )
                }
              >
                <Select value={f.enable_tcp ? f.proxy_protocol : "0"} onValueChange={(v) => set("proxy_protocol", v)} disabled={!f.enable_tcp}>
                  <SelectTrigger id="r-proxy" aria-invalid={!!err("proxy_protocol")}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="0">关闭（默认）</SelectItem>
                    <SelectItem value="1">v1（文本格式）</SelectItem>
                    <SelectItem value="2">v2（二进制格式，推荐）</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </Section>

            <Section title="限制" description="0 或留空表示不限">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="限速（上下行各自）" htmlFor="r-rate" error={err("rate_limit")} hint={rate ? `= ${rate} KB/s ≈ ${((rate * 8) / 1024).toFixed(rate < 128 ? 2 : 0)} Mbps` : "不限速"}>
                  <div className="flex gap-1.5">
                    <Input id="r-rate" inputMode="decimal" value={f.rate_limit} placeholder={f.rate_unit === "mbps" ? "100" : f.rate_unit === "mbs" ? "10" : "10240"} aria-invalid={!!err("rate_limit")} onChange={(e) => set("rate_limit", e.target.value)} />
                    <Select value={f.rate_unit} onValueChange={(v) => set("rate_unit", v as RateUnit)}>
                      <SelectTrigger className="w-24 shrink-0" aria-label="限速单位"><SelectValue /></SelectTrigger>
                      <SelectContent>{RATE_UNITS.map((u) => <SelectItem key={u.value} value={u.value}>{u.label}</SelectItem>)}</SelectContent>
                    </Select>
                  </div>
                </Field>
                <Field label="流量配额（GB）" htmlFor="r-quota" error={err("traffic_quota_gb")} hint="达到后自动停机，重新启动会清零用量">
                  <Input id="r-quota" inputMode="decimal" value={f.traffic_quota_gb} placeholder="100" aria-invalid={!!err("traffic_quota_gb")} onChange={(e) => set("traffic_quota_gb", e.target.value)} />
                </Field>
              </div>
            </Section>

            <section className="rounded-lg border">
              <button type="button" onClick={() => setAdvOpen(!advOpen)} className="flex w-full items-center gap-3 px-4 py-3 text-left">
                <SlidersHorizontal className="h-4 w-4 text-muted-foreground" />
                <span className="flex-1">
                  <span className="block text-[13px] font-semibold">高级参数</span>
                  <span className="block text-xs text-muted-foreground">{advCount ? `已自定义 ${advCount} 项` : "默认使用程序内置值"}</span>
                </span>
                <ChevronDown className={cn("h-4 w-4 text-muted-foreground transition-transform", advOpen && "rotate-180")} />
              </button>
              {err("advanced") && <p className="px-4 pb-3 text-xs text-destructive">{err("advanced")}</p>}
              {advOpen && (
                <div className="divide-y border-t">
                  {ADV.map(([k, desc, def, range]) => (
                    <div key={k} className="flex items-center gap-3 px-4 py-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-xs font-medium">{k}</div>
                        <div className="truncate text-[11.5px] text-muted-foreground">{desc} · {range}</div>
                      </div>
                      <Input
                        className="h-8 w-28 font-mono text-xs"
                        inputMode="numeric"
                        placeholder={String(def)}
                        value={f.advanced[k] ?? ""}
                        onChange={(e) => set("advanced", { ...f.advanced, [k]: e.target.value })}
                      />
                    </div>
                  ))}
                </div>
              )}
            </section>
          </SheetBody>
          <SheetFooter>
            <Button type="button" variant="outline" onClick={onClose}>取消</Button>
            <Button type="submit" disabled={saving}>{saving && <Loader2 className="animate-spin" />}{editing ? "保存更改" : "创建并启动"}</Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}
