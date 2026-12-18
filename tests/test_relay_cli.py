#!/usr/bin/env python3
"""Exercise the standalone relay CLI scripts embedded in install.sh in temporary directories."""

import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest


INSTALLER = Path(__file__).resolve().parents[1] / "install.sh"
SOURCE = INSTALLER.read_text()


def heredoc(target):
    match = re.search(
        rf"(?ms)^cat > {re.escape(target)} <<'EOF'\n(.*?)^EOF\n", SOURCE
    )
    return match.group(1)


PARSER = heredoc("/usr/local/bin/tcp-pool-parse")
# 去掉末尾的入口分发，只保留函数和数组定义。
RELAY = heredoc("/usr/local/bin/relay").rsplit("\nneed_root\n", 1)[0]

GOOD = """
[a]
LOCAL_IP=0.0.0.0
LOCAL_PORT=10001
REMOTE_IP=1.2.3.4
REMOTE_TCP_PORT=443
PROXY_PROTOCOL=2

[b]
LOCAL_IP=0.0.0.0
LOCAL_PORT=10002
REMOTE_IP=1.2.3.4
REMOTE_TCP_PORT=443
"""


class RelayCLITests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="relay-cli-test-")
        self.dir = Path(self.tmp.name)
        self.conf = self.dir / "relays.conf"
        self.parser = self.dir / "tcp-pool-parse"
        self.parser.write_text(
            PARSER.replace('SRC="/etc/tcp_pool/relays.conf"', f'SRC="{self.conf}"')
            .replace('DST="/etc/tcp_pool"', f'DST="{self.dir}"')
        )
        self.parser.chmod(0o755)

    def tearDown(self):
        self.tmp.cleanup()

    def parse(self):
        return subprocess.run(
            ["bash", str(self.parser)], text=True, capture_output=True, timeout=10
        )

    def test_parse_writes_proxy_protocol_and_prunes_stale(self):
        (self.dir / "stale.conf").write_text("LOCAL_PORT=1\n")
        self.conf.write_text(GOOD)
        result = self.parse()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("PROXY_PROTOCOL=2\n", (self.dir / "a.conf").read_text())
        self.assertNotIn("PROXY_PROTOCOL", (self.dir / "b.conf").read_text())
        self.assertFalse((self.dir / "stale.conf").exists())
        self.assertTrue(self.conf.exists())
        self.assertEqual([p.name for p in self.dir.iterdir() if p.name.startswith(".parse.")], [])

    def test_invalid_later_section_keeps_existing_instance_configs(self):
        self.conf.write_text(GOOD)
        self.assertEqual(self.parse().returncode, 0)
        before = {p.name: p.read_text() for p in self.dir.glob("*.conf") if p != self.conf}
        # 将来格式新增的键或错误值出现在后面的分节时，不能先删掉前面已生成的实例配置。
        self.conf.write_text(
            GOOD.replace("PROXY_PROTOCOL=2", "PROXY_PROTOCOL=1")
            + "\n[c]\nLOCAL_IP=0.0.0.0\nLOCAL_PORT=10003\nREMOTE_IP=h\nREMOTE_TCP_PORT=1\nFUTURE_KEY=1\n"
        )
        result = self.parse()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("FUTURE_KEY", result.stderr)
        after = {p.name: p.read_text() for p in self.dir.glob("*.conf") if p != self.conf}
        self.assertEqual(before, after)
        self.assertEqual([p.name for p in self.dir.iterdir() if p.name.startswith(".parse.")], [])

    def run_relay(self, script, stdin):
        prelude = RELAY.replace(
            'CONF="/etc/tcp_pool/relays.conf"', f'CONF="{self.conf}"'
        ).replace('CONF_DIR="/etc/tcp_pool"', f'CONF_DIR="{self.dir}"')
        stubs = f"""
need_root() {{ :; }}
show_instances() {{ :; }}
systemctl() {{ :; }}
tcp-pool-parse() {{ bash "{self.parser}"; }}
"""
        result = subprocess.run(
            ["bash", "-c", prelude + stubs + script],
            input=stdin,
            text=True,
            capture_output=True,
            timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def test_modify_unrelated_field_preserves_proxy_protocol(self):
        self.conf.write_text(GOOD)
        # 标签 a，仅把本地端口改为 10011，其余回车保留，不修改高级参数，不重启。
        self.run_relay("modify_relay\n", "a\n\n10011\n\n\n\nn\nn\n")
        text = self.conf.read_text()
        section = text[text.index("[a]"):]
        self.assertIn("LOCAL_PORT=10011\n", section)
        self.assertIn("PROXY_PROTOCOL=2\n", section)
        env = (self.dir / "a.conf").read_text()
        self.assertIn("LOCAL_PORT=10011\n", env)
        self.assertIn("PROXY_PROTOCOL=2\n", env)

    def test_advanced_prompt_offers_proxy_protocol_with_range(self):
        self.conf.write_text(GOOD)
        keys = self.run_relay(
            'printf "%s\\n" "${#ADVANCED_KEYS[@]} ${#ADVANCED_DEFAULTS[@]} ${#ADVANCED_RANGES[@]} ${#ADVANCED_LABELS[@]}"\n'
            'for i in "${!ADVANCED_KEYS[@]}"; do [ "${ADVANCED_KEYS[$i]}" = PROXY_PROTOCOL ] && echo "${ADVANCED_DEFAULTS[$i]}|${ADVANCED_RANGES[$i]}"; done; true\n',
            "",
        ).stdout.split("\n")
        counts = set(keys[0].split())
        self.assertEqual(len(counts), 1, keys[0])
        self.assertEqual(keys[1], "0|0 2")
        # 编辑时选择修改高级参数：PROXY_PROTOCOL 以原值为默认，越界输入被拒绝后可改为 1。
        n_other = int(keys[0].split()[0]) - 1
        stdin = "a\n\n\n\n\n\ny\n3\n1\n" + "\n" * n_other + "n\n"
        self.run_relay("modify_relay\n", stdin)
        self.assertIn("PROXY_PROTOCOL=1\n", (self.dir / "a.conf").read_text())


if __name__ == "__main__":
    unittest.main()
