import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertCircle, CheckCircle2, FileUp, Loader2, RefreshCw } from "lucide-react";
import { api, type NodeInfo, type Rule } from "@/api";
import { cn } from "@/lib/utils";
import { parseBatchRules } from "@/lib/batchRules";
import { usePolling } from "@/lib/usePolling";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/input";
import { NodeSelect } from "@/components/node-select";
import { CopyButton } from "@/components/common";
import { Advanced, Field } from "@/components/form";
import { hostPort, plainError } from "@/views/rules/ruleView";

type ImportResult = { imported: number; skipped: number; failed: number; error: string };

function showResult(res: ImportResult) {
  const parts = [
    res.imported > 0 && `已添加 ${res.imported} 条`,
    res.skipped > 0 && `${res.skipped} 条已有同名转发，跳过`,
    res.failed > 0 && `${res.failed} 条没成功`,
  ].filter(Boolean);
  const kind = res.failed ? "error" : res.imported ? "success" : "warning";
  toast[kind](parts.join("，") || "没有添加任何转发", { description: res.error ? plainError(res.error) : undefined });
}

const EXAMPLE = "20001 1.2.3.4 443\n20002 us.example.com 8443";

export function BatchDialog({ open, onOpenChange, rules, nodes, onDone }: { open: boolean; onOpenChange: (v: boolean) => void; rules: Rule[]; nodes: NodeInfo[]; onDone: () => void }) {
  const [text, setText] = useState("");
  const [node, setNode] = useState("0");
  const [saving, setSaving] = useState(false);
  const parsed = useMemo(() => parseBatchRules(text, rules.map((r) => r.tag), Number(node)), [text, rules, node]);
  const deleting = nodes.some((n) => n.id === Number(node) && n.deleting);

  const submit = async () => {
    setSaving(true);
    try {
      const res = await api<ImportResult>("/api/rules/import", { body: { rules: parsed.rules, node_id: Number(node) || 0 } });
      showResult(res);
      onDone();
      if (res.imported > 0) { onOpenChange(false); setText(""); }
    } catch (e) { toast.error(plainError(e)); } finally { setSaving(false); }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>批量添加转发</DialogTitle>
          <DialogDescription>一行一条，写 <b className="font-medium text-foreground">入口端口 落地机地址 落地机端口</b>，中间用空格隔开。</DialogDescription>
        </DialogHeader>
        <Field label="放在哪台中转机" htmlFor="batch-node" error={deleting ? "这台中转机正在删除，换一台" : undefined}>
          <NodeSelect id="batch-node" value={node} onChange={setNode} nodes={nodes} />
        </Field>
        <div className="space-y-2">
          <div className="flex h-7 items-center justify-between">
            <label htmlFor="batch-text" className="text-[13px] font-medium">转发列表</label>
            {!text.trim() && <Button variant="outline" size="xs" onClick={() => setText(EXAMPLE)}>填入例子</Button>}
          </div>
          <Textarea id="batch-text" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} placeholder={EXAMPLE} className="h-36 resize-none font-mono text-[13px] leading-relaxed" />
        </div>
        {parsed.errors.length > 0 && (
          <ul role="alert" className="max-h-28 space-y-1 overflow-y-auto rounded-lg bg-destructive/5 px-3 py-2 text-xs text-destructive">
            {parsed.errors.map((m) => <li key={m}>{m}</li>)}
          </ul>
        )}
        {parsed.rules.length > 0 && (
          <ul aria-label="将要添加" className="max-h-44 divide-y overflow-y-auto rounded-lg border text-xs">
            {parsed.rules.map((r) => (
              <li key={r.tag} className="flex items-center gap-2 px-3 py-2">
                <span className="w-16 shrink-0 truncate font-medium" title={r.tag}>{r.tag}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{r.listen_port} → {hostPort(r.remote_host, r.enable_tcp ? r.remote_tcp_port : r.remote_udp_port)}</span>
                {r.enable_tcp !== r.enable_udp && <span className="shrink-0 text-muted-foreground">仅 {r.enable_tcp ? "TCP" : "UDP"}</span>}
              </li>
            ))}
          </ul>
        )}
        <Advanced title="更多写法" summary="自己起名称、只转 TCP 或 UDP">
          <dl className="space-y-2.5 text-xs text-muted-foreground">
            {[
              ["HK1:20001 1.2.3.4 443", "前面加「名称:」，不写会自动起名"],
              ["20001 1.2.3.4 443 tcp", "最后写 tcp 或 udp，不写就两种都转"],
              ["20001 1.2.3.4", "两边端口一样时，后面的可以不写"],
              ["# 香港线路", "# 开头的行会忽略"],
            ].map(([code, desc]) => (
              <div key={code}><dt className="font-mono text-foreground">{code}</dt><dd className="mt-0.5">{desc}</dd></div>
            ))}
          </dl>
        </Advanced>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>取消</Button>
          <Button onClick={submit} disabled={saving || deleting || parsed.errors.length > 0 || parsed.rules.length === 0}>
            {saving && <Loader2 className="animate-spin" />}{parsed.rules.length ? `添加 ${parsed.rules.length} 条` : "添加"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type Parsed = { rules: { tag?: string; node_id?: number }[]; error?: undefined } | { rules?: undefined; error: string } | null;

function parseImport(text: string): Parsed {
  if (!text.trim()) return null;
  const error = "内容读不出来，请用「导出」得到的文件";
  let data: unknown;
  try { data = JSON.parse(text); } catch { return { error }; }
  const list = Array.isArray(data) ? data : (data as { rules?: unknown } | null)?.rules;
  if (!Array.isArray(list) || list.some((x) => !x || typeof x !== "object")) return { error };
  return list.length ? { rules: list } : { error: "里面没有转发，换一个文件" };
}

export function ImportDialog({ open, onOpenChange, rules, nodes, onDone }: { open: boolean; onOpenChange: (v: boolean) => void; rules: Rule[]; nodes: NodeInfo[]; onDone: () => void }) {
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [over, setOver] = useState(false);
  const [saving, setSaving] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (open) { setText(""); setFileName(""); setOver(false); } }, [open]);

  const parsed = useMemo(() => parseImport(text), [text]);
  const notes = useMemo(() => {
    if (!parsed?.rules) return "";
    const tags = new Set(rules.map((r) => r.tag));
    const ids = new Set([0, ...nodes.map((n) => n.id)]);
    const fresh = parsed.rules.filter((r) => !tags.has(r.tag || ""));
    const dup = parsed.rules.length - fresh.length;
    const lost = fresh.filter((r) => !ids.has(r.node_id || 0)).length;
    return [dup && `${dup} 条已有同名转发，会跳过`, lost && `${lost} 条的中转机已不在面板里，加不进来`].filter(Boolean).join("；");
  }, [parsed, rules, nodes]);

  const readFile = async (file?: File) => {
    if (!file) return;
    try { setText(await file.text()); setFileName(file.name); }
    catch { toast.error("文件打不开，重新选一次"); }
  };

  const submit = async () => {
    if (!parsed?.rules) return;
    setSaving(true);
    try {
      const res = await api<ImportResult>("/api/rules/import", { body: { rules: parsed.rules } });
      showResult(res);
      onDone();
      if (!res.failed || res.imported) onOpenChange(false);
    } catch (e) { toast.error(plainError(e)); } finally { setSaving(false); }
  };

  const Icon = parsed?.rules ? CheckCircle2 : parsed ? AlertCircle : FileUp;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>导入转发</DialogTitle>
          <DialogDescription>选择之前「导出」得到的文件，已有的转发不会被改动。</DialogDescription>
        </DialogHeader>
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setOver(true); }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); void readFile(e.dataTransfer.files[0]); }}
          className={cn("flex min-h-44 w-full flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed px-6 py-8 text-center transition-colors hover:border-primary/50 hover:bg-primary/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60", over && "border-primary bg-primary/5")}
        >
          <Icon className={cn("mb-1.5 h-7 w-7", parsed?.rules ? "text-success" : parsed ? "text-destructive" : "text-muted-foreground")} />
          <span role="status" className={cn("text-sm font-medium", parsed?.error && "text-destructive")}>
            {parsed?.rules ? `找到 ${parsed.rules.length} 条转发` : parsed?.error || <><span className="max-sm:hidden">点这里选文件，或把文件拖进来</span><span className="sm:hidden">点这里选文件</span></>}
          </span>
          {notes && <span className="text-xs text-warning">{notes}</span>}
          {parsed && <span className="max-w-full truncate text-xs text-muted-foreground">{fileName ? `${fileName}，点这里换一个` : "也可以点这里选文件"}</span>}
        </button>
        <input ref={fileRef} type="file" accept=".json,application/json" className="hidden" onChange={(e) => { void readFile(e.target.files?.[0]); e.target.value = ""; }} />
        <Advanced title="没有文件，直接粘贴内容" summary={null}>
          <Textarea aria-label="导出文件的内容" value={text} onChange={(e) => { setText(e.target.value); setFileName(""); }} spellCheck={false} placeholder="把导出文件里的全部内容粘贴到这里" className="h-40 resize-none font-mono text-xs" />
        </Advanced>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>取消</Button>
          <Button onClick={submit} disabled={saving || !parsed?.rules}>{saving && <Loader2 className="animate-spin" />}导入</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function LogsDialog({ rule, onClose }: { rule: Rule; onClose: () => void }) {
  const request = useCallback((signal: AbortSignal) =>
    api<{ logs: string }>(`/api/rules/${encodeURIComponent(rule.tag)}/logs?lines=300`, { signal }), [rule.tag]);
  const { data, error, reload } = usePolling(request, null);
  const logs = data?.logs || "";
  const preRef = useRef<HTMLPreElement>(null);
  useEffect(() => { const el = preRef.current; if (el) el.scrollTop = el.scrollHeight; }, [logs]);

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-4xl gap-4">
        <DialogHeader>
          <DialogTitle>运行日志</DialogTitle>
          <DialogDescription>{rule.remark ? `${rule.tag}，${rule.remark}` : rule.tag}，最新的在最下面</DialogDescription>
        </DialogHeader>
        {error ? (
          <div role="alert" className="flex flex-col items-center gap-3 rounded-lg border px-6 py-12 text-center">
            <p className="text-sm font-medium">日志没读出来</p>
            <p className="max-w-md break-words text-xs text-muted-foreground">过一会儿再试。系统返回：{plainError(error).replace(/^读取日志失败: */, "")}</p>
            <Button variant="outline" size="sm" onClick={reload}><RefreshCw />再试一次</Button>
          </div>
        ) : (
          <div className="min-w-0 overflow-hidden rounded-lg border bg-zinc-950 dark:bg-black/50">
            <div className="flex justify-end gap-1 border-b border-white/10 px-2 py-1.5">
              <CopyButton text={logs} label="复制" className="text-zinc-400 hover:bg-white/10 hover:text-white" />
              <Button size="xs" variant="ghost" className="text-zinc-400 hover:bg-white/10 hover:text-white" onClick={reload}><RefreshCw />刷新</Button>
            </div>
            <pre ref={preRef} className="h-[55vh] overflow-auto whitespace-pre-wrap break-all p-4 font-mono text-[11.5px] leading-relaxed text-zinc-300">
              {logs || <span className="text-zinc-500">{data ? "还没有日志" : "加载中…"}</span>}
            </pre>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
