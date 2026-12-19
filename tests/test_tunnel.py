#!/usr/bin/env python3
"""TLS 隧道端到端：真实 tcp_pool + 隧道客户端 + 出口服务端 + 落地。

链路：用户 → tcp_pool（PROXY_PROTOCOL）→ relay-panel -tunnel 客户端 → TLS → 出口服务端 → 落地。
验证落地收到的第一段字节就是带用户真实地址的 PROXY 头（直连与预连接池两种路径），
预连接在分配前不写任何字节，以及错误密码的隧道不会连到落地。

需要 Linux、C 编译器、Go 和 openssl。用法：python3 tests/test_tunnel.py
"""
import hashlib
import json
import os
from pathlib import Path
import select
import shlex
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time

if sys.platform != "linux":
    print("SKIP: tunnel integration test requires Linux")
    sys.exit(0)
for tool in ("go", "openssl"):
    if not shutil.which(tool):
        print(f"SKIP: {tool} not found")
        sys.exit(0)

ROOT = Path(__file__).resolve().parents[1]
PROXY_V2_SIG = b"\r\n\r\n\x00\r\nQUIT\n"


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_listen(port, proc):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
            return
        except OSError:
            if proc.poll() is not None:
                raise RuntimeError(proc.stderr.read())
            time.sleep(0.05)
    raise TimeoutError(f"port {port} did not listen")


def recv_exact(sock, size):
    data = b""
    while len(data) < size:
        chunk = sock.recv(size - len(data))
        if not chunk:
            break
        data += chunk
    return data


def expected_header(version, client, local):
    if version == 1:
        return f"PROXY TCP4 {client[0]} {local[0]} {client[1]} {local[1]}\r\n".encode()
    body = socket.inet_aton(client[0]) + socket.inet_aton(local[0]) + client[1].to_bytes(2, "big") + local[1].to_bytes(2, "big")
    return PROXY_V2_SIG + b"\x21\x11" + len(body).to_bytes(2, "big") + body


def stop(proc):
    proc.terminate()
    try:
        proc.communicate(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate(timeout=5)


def spawn(cmd, env=None):
    return subprocess.Popen(cmd, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)


def run_case(tcp_pool, panel, tmp, pin, cert, key, version, pool):
    with socket.socket() as landing:
        landing.bind(("127.0.0.1", 0))
        landing.listen()
        landing.settimeout(10)
        target = "127.0.0.1:%d" % landing.getsockname()[1]
        srv_port, cli_port, pool_port = free_port(), free_port(), free_port()
        srv_conf, cli_conf = tmp / "server.json", tmp / "client.json"
        srv_conf.write_text(json.dumps({"role": "server", "port": srv_port, "cert": str(cert), "key": str(key),
                                        "users": [{"user": "demo", "pass": "secret", "target": target}]}))
        cli_conf.write_text(json.dumps({"role": "client", "listen": "127.0.0.1:%d" % cli_port, "server": "127.0.0.1:%d" % srv_port,
                                        "pin": pin, "user": "demo", "pass": "secret", "target": target}))
        server = spawn([str(panel), "-tunnel", str(srv_conf)])
        client = relay = None
        pooled, conn = [], None
        try:
            wait_listen(srv_port, server)
            client = spawn([str(panel), "-tunnel", str(cli_conf)])
            # 探测客户端端口会建立一条隧道，落地上接住并丢掉
            wait_listen(cli_port, client)
            landing.accept()[0].close()
            env = os.environ.copy()
            env.update(LOCAL_IP="127.0.0.1", LOCAL_PORT=str(pool_port), REMOTE_IP="127.0.0.1",
                       REMOTE_TCP_PORT=str(cli_port), ENABLE_TCP="1", ENABLE_UDP="0", POOL_SIZE=str(pool),
                       REFILL_BATCH="1", LOG_ENABLE="0", STATS_INTERVAL="0", PROXY_PROTOCOL=str(version))
            relay = spawn([str(tcp_pool)], env)
            if pool:
                # 预连接经隧道到达落地，分配给用户之前一个字节都不能写
                pooled = [landing.accept()[0] for _ in range(pool)]
                time.sleep(0.5)
                for p in pooled:
                    p.setblocking(False)
                    try:
                        raise AssertionError("pre-connection sent bytes before assignment: %r" % p.recv(1, socket.MSG_PEEK))
                    except BlockingIOError:
                        pass
                    p.setblocking(True)
                    p.settimeout(5)
            deadline = time.monotonic() + 5
            while True:
                try:
                    conn = socket.create_connection(("127.0.0.1", pool_port), timeout=0.2)
                    break
                except ConnectionRefusedError:
                    if time.monotonic() > deadline:
                        raise
                    time.sleep(0.05)
            conn.settimeout(5)
            header = expected_header(version, conn.getsockname()[:2], conn.getpeername()[:2])
            if pool:
                ready, _, _ = select.select(pooled, [], [], 5)
                assert len(ready) == 1, "expected one assigned pre-connection, got %d" % len(ready)
                remote = ready[0]
            else:
                remote = landing.accept()[0]
                remote.settimeout(5)
            got = recv_exact(remote, len(header))
            assert got == header, "wrong PROXY header through tunnel: %r" % got
            conn.sendall(b"hello")
            assert recv_exact(remote, 5) == b"hello"
            remote.sendall(b"world")
            assert recv_exact(conn, 5) == b"world"
            remote.close()
            print("PASS tunnel proxy_protocol v%d pool=%d" % (version, pool), flush=True)
        finally:
            if conn:
                conn.close()
            for p in pooled:
                p.close()
            for p in (relay, client, server):
                if p:
                    stop(p)


def wrong_password(panel, tmp, pin, cert, key):
    with socket.socket() as landing:
        landing.bind(("127.0.0.1", 0))
        landing.listen()
        landing.settimeout(1)
        target = "127.0.0.1:%d" % landing.getsockname()[1]
        srv_port, cli_port = free_port(), free_port()
        srv_conf, cli_conf = tmp / "server2.json", tmp / "client2.json"
        srv_conf.write_text(json.dumps({"role": "server", "port": srv_port, "cert": str(cert), "key": str(key),
                                        "users": [{"user": "demo", "pass": "secret", "target": target}]}))
        cli_conf.write_text(json.dumps({"role": "client", "listen": "127.0.0.1:%d" % cli_port, "server": "127.0.0.1:%d" % srv_port,
                                        "pin": pin, "user": "demo", "pass": "guess", "target": target}))
        server = spawn([str(panel), "-tunnel", str(srv_conf)])
        client = None
        try:
            wait_listen(srv_port, server)
            client = spawn([str(panel), "-tunnel", str(cli_conf)])
            wait_listen(cli_port, client)
            with socket.create_connection(("127.0.0.1", cli_port), timeout=5) as c:
                c.sendall(b"x")
                assert c.recv(1) == b"", "rejected tunnel returned data"
            try:
                landing.accept()
                raise AssertionError("rejected tunnel reached the landing")
            except socket.timeout:
                pass
            print("PASS tunnel rejects wrong password", flush=True)
        finally:
            for p in (client, server):
                if p:
                    stop(p)


with tempfile.TemporaryDirectory(prefix="tcp-pool-tunnel-") as tmpdir:
    tmp = Path(tmpdir)
    tcp_pool, panel = tmp / "tcp_pool", tmp / "relay-panel"
    subprocess.run(shlex.split(os.environ.get("CC", "cc")) + ["-O2", "-pthread", "-o", str(tcp_pool), str(ROOT / "tcp_pool.c")], check=True)
    subprocess.run(["go", "build", "-o", str(panel), "."], cwd=ROOT / "panel", check=True)
    cert, key = tmp / "server.crt", tmp / "server.key"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
                    "-keyout", str(key), "-out", str(cert), "-days", "1", "-subj", "/CN=tunnel-test"],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    pin = hashlib.sha256(ssl.PEM_cert_to_DER_cert(cert.read_text())).hexdigest()
    for v in (1, 2):
        run_case(tcp_pool, panel, tmp, pin, cert, key, v, pool=0)
        run_case(tcp_pool, panel, tmp, pin, cert, key, v, pool=2)
    wrong_password(panel, tmp, pin, cert, key)
