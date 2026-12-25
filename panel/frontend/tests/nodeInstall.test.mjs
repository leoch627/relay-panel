import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import { loadTS } from "./load-ts.mjs";

const { nodeInstallCommand } = await loadTS("../src/lib/nodeInstall.ts");
// Docker 构建用的 Alpine 镜像没有 bash
const shells = ["sh", "bash"].filter((s) => !spawnSync(s, ["-c", "true"]).error);
const direct = { enabled: true, generated: true, fingerprint: "abc123", pin_recommended: true };

test("direct self-signed HTTPS installs with the recommended fingerprint", () => {
  assert.match(nodeInstallCommand("https://panel.example", "secret", direct, "auto"), /PANEL_TLS_FP='abc123'/);
});

test("HTTPS proxy does not pin the origin certificate", () => {
  const command = nodeInstallCommand("https://panel.example", "secret", { ...direct, pin_recommended: false }, "auto");
  assert.doesNotMatch(command, /PANEL_TLS_FP=/);
});

test("explicit public certificate mode overrides a guessed pin recommendation", () => {
  assert.doesNotMatch(nodeInstallCommand("https://panel.example", "secret", direct, "public"), /PANEL_TLS_FP=/);
});

test("manual pin is possible when proxy detection is ambiguous", () => {
  assert.match(nodeInstallCommand("https://panel.example", "secret", { ...direct, pin_recommended: false }, "pin"), /PANEL_TLS_FP='abc123'/);
  assert.throws(() => nodeInstallCommand("https://panel.example", "secret", null, "pin"), /指纹/);
});

test("HTTP connections are not falsely described as HTTPS or pinned", () => {
  const command = nodeInstallCommand("http://127.0.0.1:8081", "secret", direct, "auto");
  assert.doesNotMatch(command, /PANEL_TLS_FP=/);
});

test("command has no comments or blank lines", () => {
  const info = { script_sha256: "a".repeat(64), clients: { amd64: "b".repeat(64) } };
  for (const source of ["panel", "github"]) for (const mode of ["public", "pin"]) {
    const lines = nodeInstallCommand("https://panel.example", "secret", direct, mode, source, info).split("\n");
    assert.ok(lines.every((l) => l.trim() && !l.trim().startsWith("#")), lines.join("\n"));
  }
});

test("generated shell assignments quote values", () => {
  assert.match(nodeInstallCommand("https://panel.example", "a'b", direct, "public"), /PANEL_NODE_KEY='a'\\''b'/);
});

test("script download uses the mirror only for mainland China IPs", () => {
  const command = nodeInstallCommand("https://panel.example", "secret", direct, "auto");
  const run = (shell, trace, info) => execFileSync(shell, ["-c", `
curl() { case "$*" in *cdn-cgi*) ${trace} ;; *ipinfo*) ${info} ;; *) for a; do case "$a" in *panel_install.sh) case "$a" in *://*) echo "$a";; esac;; esac; done ;; esac; }
bash() { :; }
${command}`], { encoding: "utf8" }).trim();
  const raw = "https://raw.githubusercontent.com/leoch627/relay-panel/main/panel_install.sh";
  for (const shell of shells) {
    assert.equal(run(shell, "printf 'ip=1\\nloc=CN\\ntls=x\\n'", "return 1"), `https://gh-proxy.com/${raw}`);
    assert.equal(run(shell, "return 1", "echo CN"), `https://gh-proxy.com/${raw}`);
    assert.equal(run(shell, "printf 'loc=HK\\n'", "echo CN"), raw);
    assert.equal(run(shell, "return 1", "return 1"), raw);
  }
});

test("panel source verifies the script and only falls back to GitHub on failure", () => {
  const sha = "a".repeat(64);
  const info = { script_sha256: sha, clients: { arm64: "c".repeat(64), amd64: "b".repeat(64) } };
  const command = nodeInstallCommand("https://panel.example", "secret", direct, "auto", "panel", info);
  assert.match(command, /curl -fsSLk .*'https:\/\/panel\.example\/install\/panel_install\.sh'/);
  assert.match(command, new RegExp(`PANEL_CLIENT_SHA256='amd64=${"b".repeat(64)},arm64=${"c".repeat(64)}'`));
  assert.doesNotMatch(nodeInstallCommand("https://panel.example", "s", direct, "public", "panel", info), /-fsSLk/);
  const run = (shell, panelOk, sumOk, githubOk) => execFileSync(shell, ["-c", `
curl() { case "$*" in *panel.example*) echo panel; return ${panelOk ? 0 : 7} ;; *cdn-cgi*) echo loc=CN ;; *) echo "github"; return ${githubOk ? 0 : 7} ;; esac; }
sha256sum() { cat >/dev/null; return ${sumOk ? 0 : 1}; }
bash() { echo run; }
${command}
true`], { encoding: "utf8" }).trim().split("\n").join(" ");
  for (const shell of shells) {
    assert.equal(run(shell, true, true, true), "panel run");
    assert.equal(run(shell, false, true, true), "panel github run");
    assert.equal(run(shell, true, false, true), "panel github run");
    assert.equal(run(shell, false, false, false), "panel github");
  }
  assert.doesNotMatch(nodeInstallCommand("https://panel.example", "s", direct, "public", "panel", { script_sha256: sha, clients: {} }), /install\/panel_install/);
});
