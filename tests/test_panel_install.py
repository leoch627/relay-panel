#!/usr/bin/env python3
"""Exercise installer helpers with temporary paths and a fake systemctl."""

import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest


INSTALLER = Path(__file__).resolve().parents[1] / "panel_install.sh"
SOURCE = INSTALLER.read_text()
HELPERS = "\n".join(
    re.search(rf"(?ms)^{name}\(\) \{{\n.*?^\}}\n", SOURCE).group(0)
    for name in (
        "gh_country",
        "gh_routes",
        "gh_clone",
        "gh_asset_sha256",
        "tcp_pool_has_features",
        "install_binary_atomic",
        "snapshot_running_tcp_pool_units",
        "restart_updated_tcp_pool_units",
        "install_tcp_pool",
        "refresh_relay_parser",
    )
)

PRELUDE = r'''
set -euo pipefail
PANEL_SLAVE=0
TCPPOOL_UPDATED=0
TCPPOOL_ACTIVE_UNITS=()
TCPPool_BIN="$TEST_DIR/tcp_pool"
RELAY_PARSER="$TEST_DIR/tcp-pool-parse"
SRC_DIR="$TEST_DIR/source"
ARCH=amd64
mkdir -p "$SRC_DIR/dist"
systemctl() {
    printf '%s\n' "$*" >> "$TEST_DIR/systemctl.log"
    case "$1" in
        list-units)
            [ "${LIST_FAIL:-0}" = 0 ] || return 1
            printf '%s\n' "${RUNNING_UNITS:-}"
            ;;
        try-restart)
            shift
            for unit in "$@"; do
                if [ -e "$TEST_DIR/running.$unit" ]; then
                    printf '%s\n' "$unit" >> "$TEST_DIR/restarted"
                fi
            done
            ;;
        *) return 99 ;;
    esac
}
install_build_deps() { :; }
'''


class PanelInstallTests(unittest.TestCase):
    def run_helpers(self, script):
        with tempfile.TemporaryDirectory(prefix="relay-installer-test-") as directory:
            result = subprocess.run(
                ["bash", "-c", PRELUDE + HELPERS + script],
                env={**os.environ, "TEST_DIR": directory},
                text=True,
                capture_output=True,
                timeout=10,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_restart_only_originally_running_and_still_running(self):
        self.run_helpers(r'''
RUNNING_UNITS=$'tcp-pool@active.service loaded active running Active\ntcp-pool@stopped-during.service loaded active running Stop during install'
touch "$TEST_DIR/running.tcp-pool@active.service"
touch "$TEST_DIR/running.tcp-pool@stopped-during.service"
snapshot_running_tcp_pool_units
# Simulate a quota/user stop, and an unrelated new rule started during upgrade.
rm "$TEST_DIR/running.tcp-pool@stopped-during.service"
touch "$TEST_DIR/running.tcp-pool@new.service"
TCPPOOL_UPDATED=1
restart_updated_tcp_pool_units
[ "$(cat "$TEST_DIR/restarted")" = 'tcp-pool@active.service' ]
grep -qx 'try-restart tcp-pool@active.service tcp-pool@stopped-during.service' "$TEST_DIR/systemctl.log"
''')

    def test_no_restart_without_replacement_or_running_rules(self):
        self.run_helpers(r'''
RUNNING_UNITS='tcp-pool@active.service loaded active running Active'
snapshot_running_tcp_pool_units
restart_updated_tcp_pool_units
! grep -q '^try-restart' "$TEST_DIR/systemctl.log"
RUNNING_UNITS=''
snapshot_running_tcp_pool_units
TCPPOOL_UPDATED=1
restart_updated_tcp_pool_units
! grep -q '^try-restart' "$TEST_DIR/systemctl.log"
''')

    def test_slave_delegates_restart_to_agent(self):
        self.run_helpers(r'''
PANEL_SLAVE=1
TCPPOOL_UPDATED=1
snapshot_running_tcp_pool_units
restart_updated_tcp_pool_units
[ ! -e "$TEST_DIR/systemctl.log" ]
''')

    def test_failed_snapshot_does_not_replace_kernel(self):
        self.run_helpers(r'''
LIST_FAIL=1
gcc() { touch "$TEST_DIR/compiler-called"; }
set +e
(set -e; install_tcp_pool)
status=$?
set -e
[ "$status" != 0 ]
[ ! -e "$TEST_DIR/compiler-called" ]
[ ! -e "$TCPPool_BIN" ]
''')

    def test_atomic_replacement_preserves_previous_inode(self):
        self.run_helpers(r'''
printf old > "$TCPPool_BIN"
ln "$TCPPool_BIN" "$TEST_DIR/previous-inode"
printf new > "$TEST_DIR/new-binary"
install_binary_atomic "$TEST_DIR/new-binary" "$TCPPool_BIN"
[ "$(cat "$TCPPool_BIN")" = new ]
[ "$(cat "$TEST_DIR/previous-inode")" = old ]
[ -x "$TCPPool_BIN" ]
''')

    def test_failed_atomic_copy_keeps_previous_binary_and_removes_temp(self):
        self.run_helpers(r'''
printf old > "$TCPPool_BIN"
install() { return 1; }
if install_binary_atomic "$TEST_DIR/missing" "$TCPPool_BIN"; then exit 1; fi
[ "$(cat "$TCPPool_BIN")" = old ]
shopt -s nullglob
leftovers=("$TCPPool_BIN".install.*)
[ "${#leftovers[@]}" = 0 ]
''')

    def test_prebuilt_fallback_marks_replacement_and_is_atomic(self):
        self.run_helpers(r'''
printf old > "$TCPPool_BIN"
ln "$TCPPool_BIN" "$TEST_DIR/previous-inode"
printf '#!/bin/sh\necho "tcp_pool v (features: udp_rate_limit, proxy_protocol)"\n' > "$SRC_DIR/dist/tcp_pool-linux-amd64"
chmod +x "$SRC_DIR/dist/tcp_pool-linux-amd64"
gcc() { return 1; }
install_tcp_pool
[ "$TCPPOOL_UPDATED" = 1 ]
[ "$(cat "$TEST_DIR/previous-inode")" = old ]
tcp_pool_has_features "$TCPPool_BIN"
''')

    def test_successful_build_marks_replacement(self):
        self.run_helpers(r'''
gcc() {
    while [ "$1" != -o ]; do shift; done
    printf '#!/bin/sh\necho "tcp_pool v (features: udp_rate_limit, proxy_protocol)"\n' > "$2"
}
install_tcp_pool
[ "$TCPPOOL_UPDATED" = 1 ]
tcp_pool_has_features "$TCPPool_BIN"
''')

    def test_feature_check_requires_proxy_protocol(self):
        # 只有 UDP 限速、没有 PROXY 的旧内核不能被视为新版，否则重装会保留它。
        self.run_helpers(r'''
fake() { printf '#!/bin/sh\necho "tcp_pool v (features: %s)"\n' "$2" > "$1"; chmod +x "$1"; }
fake "$TEST_DIR/old" "enable_tcp, udp_rate_limit"
fake "$TEST_DIR/new" "udp_rate_limit, proxy_protocol"
! tcp_pool_has_features "$TEST_DIR/old"
tcp_pool_has_features "$TEST_DIR/new"
! tcp_pool_has_features "$TEST_DIR/missing"
''')

    def test_compiled_and_prebuilt_without_proxy_protocol_are_rejected(self):
        self.run_helpers(r'''
printf old > "$TCPPool_BIN"
gcc() {
    while [ "$1" != -o ]; do shift; done
    printf '#!/bin/sh\necho "tcp_pool v (features: udp_rate_limit)"\n' > "$2"
}
printf '#!/bin/sh\necho "tcp_pool v (features: udp_rate_limit)"\n' > "$SRC_DIR/dist/tcp_pool-linux-amd64"
chmod +x "$SRC_DIR/dist/tcp_pool-linux-amd64"
set +e
(set -e; install_tcp_pool)
status=$?
set -e
[ "$status" != 0 ]
[ "$(cat "$TCPPool_BIN")" = old ]
[ "$TCPPOOL_UPDATED" = 0 ]
# 编译产物缺特性时回退到具备特性的预编译包。
printf '#!/bin/sh\necho "tcp_pool v (features: udp_rate_limit, proxy_protocol)"\n' > "$SRC_DIR/dist/tcp_pool-linux-amd64"
install_tcp_pool
tcp_pool_has_features "$TCPPool_BIN"
''')

    def test_panel_serves_the_same_installer(self):
        copy = INSTALLER.parent / "panel/frontend/public/install/panel_install.sh"
        self.assertEqual(copy.read_text(), SOURCE, "cp panel_install.sh panel/frontend/public/install/")

    def test_client_from_master(self):
        fn = re.search(r"(?ms)^    install_client_from_master\(\) \{\n.*?^    \}\n", SOURCE).group(0)
        self.run_helpers(fn + r'''
PANEL_BIN="$TEST_DIR/bin"; PANEL_MASTER_URL=https://m.example/; PANEL_TLS_FP=""
printf '#!/bin/sh\necho "relay-panel v9.9.9"\n' > "$TEST_DIR/good"
curl() { echo "$*" >> "$TEST_DIR/args"; [ "${DOWN:-0}" = 0 ] || return 7; while [ "$1" != -o ]; do shift; done; cp "$TEST_DIR/good" "$2"; }
SUM="$(sha256sum "$TEST_DIR/good" | awk '{print $1}')"
! install_client_from_master
[ ! -e "$TEST_DIR/args" ]
PANEL_CLIENT_SHA256="amd64=$SUM,arm64=$(printf '%064d' 0)"
install_client_from_master
[ -x "$PANEL_BIN" ]
grep -q 'https://m.example/install/client/amd64$' "$TEST_DIR/args"
! grep -q -- ' -k ' "$TEST_DIR/args"
rm "$PANEL_BIN"
PANEL_TLS_FP=ab; install_client_from_master; grep -q -- ' -k ' "$TEST_DIR/args"
rm "$PANEL_BIN"
ARCH=arm64; ! install_client_from_master
[ ! -e "$PANEL_BIN" ]
ARCH=amd64; DOWN=1; ! install_client_from_master
[ ! -e "$PANEL_BIN" ]
''')

    def test_refresh_relay_parser_updates_installed_cli_only(self):
        self.run_helpers(rf'''
cp "{INSTALLER.parent / 'install.sh'}" "$SRC_DIR/install.sh"
# 未安装原版 CLI 时不创建解析器。
refresh_relay_parser
[ ! -e "$RELAY_PARSER" ]
printf '#!/bin/bash\nold parser\n' > "$RELAY_PARSER"
ln "$RELAY_PARSER" "$TEST_DIR/previous-inode"
refresh_relay_parser
grep -q 'PROXY_PROTOCOL' "$RELAY_PARSER"
grep -q 'STAGE=' "$RELAY_PARSER"
head -1 "$RELAY_PARSER" | grep -qx '#!/bin/bash'
! grep -qx 'EOF' "$RELAY_PARSER"
[ -x "$RELAY_PARSER" ]
grep -q 'old parser' "$TEST_DIR/previous-inode"
# 源码里提取不到解析器时保留原文件。
printf 'nothing\n' > "$SRC_DIR/install.sh"
cp "$RELAY_PARSER" "$TEST_DIR/before"
! refresh_relay_parser
cmp "$RELAY_PARSER" "$TEST_DIR/before"
shopt -s nullglob
leftovers=("$RELAY_PARSER".install.*)
[ "${{#leftovers[@]}}" = 0 ]
''')


# install_client_prebuilt 定义在 if 分支内（缩进 4 格）
CLIENT = re.search(r"(?ms)^    install_client_prebuilt\(\) \{\n.*?^    \}\n", SOURCE).group(0)
MIRROR_PRELUDE = r"""
GH_MIRRORS=(https://gh-proxy.com/ https://ghproxy.net/)
GH_ROUTES=()
GH_COUNTRY=""
unset GH_PROXY PANEL_CLIENT_URL
PANEL_REPO=owner/repo
PANEL_BIN="$TEST_DIR/relay-panel"
LOC=CN; API=1; DIRECT=0; MIRROR_BODY='echo "relay-panel v9.9.9"'
GOOD="$(printf '#!/bin/sh\necho "relay-panel v9.9.9"\n' | sha256sum | awk '{print $1}')"
SHA_A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
curl() {
    local out="" url="" a
    for a in "$@"; do case "$a" in https://*) url="$a" ;; esac; done
    while [ $# -gt 0 ]; do [ "$1" != -o ] || out="$2"; shift; done
    printf '%s\n' "$url" >> "$TEST_DIR/urls"
    case "$url" in
        */cdn-cgi/trace) [ -n "$LOC" ] || return 28; printf 'ip=1.1.1.1\nloc=%s\n' "$LOC" ;;
        https://ipinfo.io/*) return 28 ;;
        https://api.github.com/*/commits/*) [ "$API" = 1 ] || return 28; printf '%s' "$SHA_A" ;;
        https://api.github.com/*) [ "$API" = 1 ] || return 28
            printf '{\n "assets": [ {\n  "name": "other",\n  "digest": "sha256:%064d",\n },{\n  "name": "relay-panel-client-linux-amd64",\n  "digest": "sha256:%s",\n } ]\n}\n' 0 "$GOOD" ;;
        https://gh*prox*/SHA256SUMS) echo checksum-from-mirror >> "$TEST_DIR/bad" ;;
        https://gh-proxy.com/*|https://ghproxy.net/*) printf '#!/bin/sh\n%s\n' "$MIRROR_BODY" > "$out" ;;
        *) [ "$DIRECT" = 1 ] || return 28
            case "$url" in
                */SHA256SUMS) printf '%s  relay-panel-client-linux-amd64\n' "$GOOD" ;;
                *) printf '#!/bin/sh\necho "relay-panel v9.9.9"\n' > "$out" ;;
            esac ;;
    esac
}
git() {
    local a url=""
    case "$*" in *rev-parse*) cat "$SRC_DIR/head"; return ;; esac
    for a in "$@"; do case "$a" in https://*) url="$a" ;; esac; done
    printf '%s\n' "$url" >> "$TEST_DIR/clones"
    case "$url" in https://gh-proxy.com/*|https://ghproxy.net/*) printf '%s' "$MIRROR_SHA" ;; *) [ "$DIRECT" = 1 ] || return 128; printf '%s' "$SHA_A" ;; esac > "$SRC_DIR/head"
}
"""


class MirrorTests(unittest.TestCase):
    def run_helpers(self, script):
        PanelInstallTests.run_helpers(self, MIRROR_PRELUDE + CLIENT + script)

    def test_routes(self):
        self.run_helpers(r"""
check() { GH_COUNTRY=""; GH_ROUTES=(); gh_routes; [ "${GH_ROUTES[*]}" = "$1" ] || { echo "got ${GH_ROUTES[*]}"; exit 1; }; }
LOC=CN; check 'https://gh-proxy.com/ https://ghproxy.net/ direct'
LOC=HK; check 'direct'
LOC='';  check 'direct https://gh-proxy.com/ https://ghproxy.net/'
LOC=CN; GH_PROXY=none; check 'direct'
LOC=US; GH_PROXY=https://m.example; check 'https://m.example/ direct'
""")

    def test_client_via_mirror_is_checked_against_api(self):
        self.run_helpers(r"""
install_client_prebuilt
[ -x "$PANEL_BIN" ]; [ ! -e "$TEST_DIR/bad" ]
grep -q '^https://gh-proxy.com/.*client-linux-amd64$' "$TEST_DIR/urls"
""")

    def test_overseas_never_touches_mirror(self):
        self.run_helpers(r"""
LOC=US; DIRECT=1; install_client_prebuilt
! grep -qE "gh-?proxy" "$TEST_DIR/urls"
""")

    def test_tampered_or_unverifiable_mirror_client_is_rejected(self):
        self.run_helpers(r"""
MIRROR_BODY='echo "relay-panel v9.9.9 evil"'
! install_client_prebuilt; [ ! -e "$PANEL_BIN" ]
MIRROR_BODY='echo "relay-panel v9.9.9"'; API=0
! install_client_prebuilt; [ ! -e "$PANEL_BIN" ]
MIRROR_BODY='echo "relay-panel v9.9.9 evil"'; API=1; DIRECT=1
install_client_prebuilt; ! grep -q evil "$PANEL_BIN"
""")

    def test_clone_verifies_mirror_commit(self):
        self.run_helpers(r"""
MIRROR_SHA=$SHA_A; gh_clone owner/repo "$SRC_DIR"
[ "$(cat "$TEST_DIR/clones")" = 'https://gh-proxy.com/https://github.com/owner/repo.git' ]
MIRROR_SHA=bbbb; ! gh_clone owner/repo "$SRC_DIR"; [ ! -e "$SRC_DIR/head" ]
DIRECT=1; gh_clone owner/repo "$SRC_DIR"; [ "$(cat "$SRC_DIR/head")" = "$SHA_A" ]
DIRECT=0; API=0; gh_clone owner/repo "$SRC_DIR" 2>&1 | grep -q '无法核对'
""")


if __name__ == "__main__":
    unittest.main()
