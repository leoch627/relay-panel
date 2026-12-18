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


if __name__ == "__main__":
    unittest.main()
