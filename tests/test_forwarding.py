#!/usr/bin/env python3
"""Portable fault injection for the actual C forwarding functions.

Only splice/epoll/close are simulated; this is not a Linux kernel integration
test. Usage: python3 tests/test_forwarding.py [path/to/tcp_pool.c]
"""
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile

source_path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / "tcp_pool.c"
source = source_path.read_text()
section = source[source.index("typedef struct Conn {"):source.index("//UDP转发")]

PREAMBLE = r"""
#include <assert.h>
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#undef assert
#define assert(expr) do { if (!(expr)) { fprintf(stderr, "check failed: %s (line %d)\n", #expr, __LINE__); exit(1); } } while (0)
#define EPOLLIN 1U
#define EPOLLOUT 4U
#define EPOLLRDHUP 8192U
#define EPOLLET (1U << 31)
#define EPOLL_CTL_ADD 1
#define EPOLL_CTL_DEL 2
#define EPOLL_CTL_MOD 3
#define SPLICE_F_MOVE 1
#define SPLICE_F_NONBLOCK 2
#define TAG_CONN_SIDE ((uintptr_t)1)
static size_t cfg_splice_chunk = 256 * 1024;
#ifndef PROXY_HDR_MAX
#define PROXY_HDR_MAX 108
#endif
struct epoll_event { uint32_t events; union { void *ptr; } data; };
static size_t available, in_pipe, delivered, capacity, write_limit;
static bool source_eof, read_intr, write_intr, zero_write;
static int calls, mods, adds, epoll_fail;
static uint32_t masks[32];
static int epoll_ctl(int ep, int op, int fd, struct epoll_event *ev) {
    (void)ep;
    if (op == EPOLL_CTL_DEL) { masks[fd] = 0; return 0; }
    if (epoll_fail) { errno = ENOMEM; return -1; }
    if (op == EPOLL_CTL_MOD) mods++;
    if (op == EPOLL_CTL_ADD) adds++;
    masks[fd] = ev->events;
    return 0;
}
static void safe_close(int *fd) { *fd = -1; }
static ssize_t splice(int in, void *off_in, int out, void *off_out, size_t n, unsigned flags) {
    (void)off_in; (void)off_out; (void)flags;
    assert(++calls < 10000); /* Bound every test even if a loop regresses. */
    if (in == 10 && out == 12) {
        if (read_intr) { read_intr = false; errno = EINTR; return -1; }
        if (in_pipe == capacity) { errno = EAGAIN; return -1; }
        if (!available) { if (source_eof) return 0; errno = EAGAIN; return -1; }
        if (n > available) n = available;
        if (n > capacity - in_pipe) n = capacity - in_pipe;
        available -= n; in_pipe += n;
        return (ssize_t)n;
    }
    assert(in == 13 && out == 11);
    if (write_intr) { write_intr = false; errno = EINTR; return -1; }
    if (zero_write) return 0;
    if (!write_limit) { errno = EAGAIN; return -1; }
    if (n > write_limit) n = write_limit;
    if (n > in_pipe) n = in_pipe;
    write_limit -= n; in_pipe -= n; delivered += n;
    return (ssize_t)n;
}
"""

TESTS = r"""
/* Allow baseline comparison even before PUMP_MORE existed. */
#define PUMP_MORE 3
static Conn fresh(void) {
    available = in_pipe = delivered = 0;
    capacity = 4096; write_limit = SIZE_MAX;
    source_eof = read_intr = write_intr = zero_write = false;
    calls = mods = adds = epoll_fail = 0;
    memset(masks, 0, sizeof(masks));
    g_rate_kbps = g_tokens_up = g_tokens_down = 0;
    g_bytes_up = g_bytes_down = g_udp_bytes_up = g_udp_bytes_down = 0;
    rate_init(0);
    Conn c = {0};
    c.fd_l = 10; c.fd_r = 11;
    c.pipe_l2r[0] = 13; c.pipe_l2r[1] = 12;
    c.pipe_r2l[0] = c.pipe_r2l[1] = -1;
    return c;
}
static pump_status_t transfer(Conn *c) {
    // Mirror main's assignment even when RATE_LIMIT_KBPS=0.
    g_pump_tokens = &g_tokens_up;
    g_pump_bytes = &g_bytes_up;
    return pump(10, 11, 12, 13, &c->len_l2r, 123, &c->last_l2r);
}
static void small_pipe(void) {
    Conn c = fresh();
    available = 50000; source_eof = true;
    assert(transfer(&c) == PUMP_EOF);
    assert(delivered == 50000 && !available && !in_pipe && !c.len_l2r);
    assert(c.last_l2r == 123);
}
static void backpressure(void) {
    Conn c = fresh();
    available = 50000; write_limit = 0;
    assert(transfer(&c) == PUMP_OK);
    assert(c.len_l2r == capacity && delivered == 0);
    conn_watch(&c);
    assert(!(masks[10] & (EPOLLIN | EPOLLRDHUP)));
    assert(masks[11] & EPOLLOUT);
    int old_mods = mods;
    for (int i = 0; i < 100; i++) {
        assert(transfer(&c) == PUMP_OK);
        conn_watch(&c);
    }
    assert(mods == old_mods && delivered == 0);
    write_limit = SIZE_MAX; source_eof = true;
    assert(transfer(&c) == PUMP_EOF);
    assert(delivered == 50000 && !c.len_l2r);
}
static void stable_watch(void) {
    Conn c = fresh();
    c.eof_l2r = true; /* A socket may keep reporting HUP after EOF. */
    conn_watch(&c);
    int old_mods = mods;
    for (int i = 0; i < 100; i++) conn_watch(&c);
    assert(mods == old_mods);
    assert(!(masks[10] & (EPOLLIN | EPOLLRDHUP)));
    assert(masks[11] & EPOLLIN);
}
static void budget(void) {
    Conn c = fresh();
    available = 3 * cfg_splice_chunk + 17; source_eof = true;
    for (int i = 1; i <= 3; i++) {
        assert(transfer(&c) == PUMP_MORE);
        assert(delivered == (size_t)i * cfg_splice_chunk);
        assert(!in_pipe && !c.len_l2r);
    }
    assert(transfer(&c) == PUMP_EOF);
    assert(delivered == 3 * cfg_splice_chunk + 17);
}
static void interrupted(void) {
    Conn c = fresh();
    available = 100; source_eof = read_intr = write_intr = true;
    assert(transfer(&c) == PUMP_EOF);
    assert(delivered == 100);
}
static void partial_write(void) {
    Conn c = fresh();
    available = 20000; write_limit = 123; source_eof = true;
    assert(transfer(&c) == PUMP_OK);
    assert(delivered == 123 && c.len_l2r == capacity - 123);
    write_limit = SIZE_MAX;
    assert(transfer(&c) == PUMP_EOF);
    assert(delivered == 20000 && !c.len_l2r);
}
static void zero_drain(void) {
    Conn c = fresh();
    in_pipe = c.len_l2r = 10; zero_write = true; errno = EAGAIN;
    assert(transfer(&c) == PUMP_ERR); /* errno is meaningless on success. */
}
static void idle(void) {
    Conn c = fresh();
    assert(transfer(&c) == PUMP_OK);
    assert(calls == 1 && !c.last_l2r);
}
static void connecting(void) {
    Conn c = fresh(); c.connecting = true;
    conn_watch(&c);
    assert(!(masks[10] & EPOLLIN) && (masks[11] & EPOLLOUT));
    c.connecting = false;
    conn_watch(&c);
    assert((masks[10] & EPOLLIN) && (masks[11] & EPOLLIN));
    assert(!(masks[11] & EPOLLOUT));
}
static void proxy_header_pending(void) {
    Conn c = fresh();
    c.pp_len = 16; c.pp_off = 4; /* Header partially written to the remote. */
    conn_watch(&c);
    assert(!(masks[10] & (EPOLLIN | EPOLLRDHUP))); /* No client bytes before the header. */
    assert(masks[11] & EPOLLOUT);
    int old_mods = mods;
    conn_watch(&c);
    assert(mods == old_mods);
    c.pp_off = c.pp_len;
    conn_watch(&c);
    assert((masks[10] & EPOLLIN) && (masks[11] & EPOLLIN));
    assert(!(masks[11] & EPOLLOUT));
}
static void watch_failure(void) {
    Conn c = fresh(); epoll_fail = 1;
    conn_watch(&c);
    assert(c.closed && c.fd_l == -1 && c.fd_r == -1);
}
static void tcp_rate_pause_resume(void) {
    Conn c = fresh();
    g_rate_kbps = 1; rate_init(1000);
    available = 4096;
    assert(transfer(&c) == PUMP_OK);
    assert(delivered == 1024 && g_tokens_up == 0 && g_bytes_up == 1024);
    conn_watch(&c);
    assert(!(masks[10] & EPOLLIN));
    int old_calls = calls, old_mods = mods;
    assert(transfer(&c) == PUMP_OK);
    conn_watch(&c);
    assert(calls == old_calls && mods == old_mods);
    assert(rate_refill(1500));
    conn_watch(&c);
    assert(masks[10] & EPOLLIN);
    assert(transfer(&c) == PUMP_OK);
    assert(delivered == 1536 && g_tokens_up == 0);
    assert(!rate_refill(1500)); // A repeated timestamp cannot mint tokens.
}
static void udp_rate_and_stats(void) {
    (void)fresh();
    g_rate_kbps = 1; rate_init(0);
    assert(udp_rate_allowed(g_tokens_up));
    udp_record_sent(&g_tokens_up, &g_udp_bytes_up, 1500);
    assert(g_tokens_up == -476 && g_udp_bytes_up == 1500);
    assert(!udp_rate_allowed(g_tokens_up));
    assert(udp_rate_allowed(g_tokens_down)); // Independent reverse budget.
    udp_record_sent(&g_tokens_down, &g_udp_bytes_down, -1);
    assert(g_tokens_down == 1024 && !g_udp_bytes_down);
    assert(!rate_refill(400));
    assert(!udp_rate_allowed(g_tokens_up));
    assert(rate_refill(500));
    assert(udp_rate_allowed(g_tokens_up));
    // A datagram larger than one second of rate is whole and eventually repaid.
    udp_record_sent(&g_tokens_up, &g_udp_bytes_up, 60000);
    assert(!udp_rate_allowed(g_tokens_up));
    assert(rate_refill(60500));
    assert(g_tokens_up == 1024 && g_tokens_down == 1024);
    assert(g_udp_bytes_up == 61500);
    g_rate_kbps = 0;
    g_tokens_up = 0;
    assert(udp_rate_allowed(g_tokens_up));
    udp_record_sent(&g_tokens_up, &g_udp_bytes_up, 60000);
    assert(g_tokens_up == 0 && g_udp_bytes_up == 121500);
}
static void shared_tcp_udp_budget(void) {
    Conn c = fresh();
    g_rate_kbps = 2; rate_init(0);
    udp_record_sent(&g_tokens_up, &g_udp_bytes_up, 512);
    available = 4096;
    assert(transfer(&c) == PUMP_OK);
    assert(delivered == 1536 && g_tokens_up == 0);
    assert(g_bytes_up + g_udp_bytes_up == 2048);
    assert(!udp_rate_allowed(g_tokens_up));
    assert(g_tokens_down == 2048);
}
static void forwarded_stats(void) {
    Conn c = fresh();
    available = 20000; write_limit = 123;
    assert(transfer(&c) == PUMP_OK);
    assert(g_bytes_up == 123); // Queued bytes have not yet reached the target.
    write_limit = SIZE_MAX;
    assert(transfer(&c) == PUMP_OK);
    assert(g_bytes_up == 20000);
}
int main(int argc, char **argv) {
    (void)conn_list;
    assert(argc == 2);
    struct { const char *name; void (*fn)(void); } cases[] = {
        {"small_pipe", small_pipe}, {"backpressure", backpressure},
        {"stable_watch", stable_watch}, {"budget", budget},
        {"interrupted", interrupted}, {"partial_write", partial_write},
        {"zero_drain", zero_drain}, {"idle", idle},
        {"connecting", connecting}, {"watch_failure", watch_failure},
        {"proxy_header_pending", proxy_header_pending},
        {"tcp_rate_pause_resume", tcp_rate_pause_resume},
        {"udp_rate_and_stats", udp_rate_and_stats},
        {"shared_tcp_udp_budget", shared_tcp_udp_budget},
        {"forwarded_stats", forwarded_stats},
    };
    for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
        if (!strcmp(argv[1], cases[i].name)) { cases[i].fn(); return 0; }
    }
    return 2;
}
"""

PROXY_HEADER_TESTS = r"""
static struct sockaddr_storage v4(const char *ip, unsigned port) {
    struct sockaddr_storage ss; memset(&ss, 0, sizeof(ss));
    struct sockaddr_in *a = (struct sockaddr_in*)&ss;
    a->sin_family = AF_INET; a->sin_port = htons((uint16_t)port);
    assert(inet_pton(AF_INET, ip, &a->sin_addr) == 1);
    return ss;
}
static struct sockaddr_storage v6(const char *ip, unsigned port) {
    struct sockaddr_storage ss; memset(&ss, 0, sizeof(ss));
    struct sockaddr_in6 *a = (struct sockaddr_in6*)&ss;
    a->sin6_family = AF_INET6; a->sin6_port = htons((uint16_t)port);
    assert(inet_pton(AF_INET6, ip, &a->sin6_addr) == 1);
    return ss;
}
static void expect_text(int version, struct sockaddr_storage s, struct sockaddr_storage d, const char *want) {
    uint8_t buf[PROXY_HDR_MAX];
    size_t n = proxy_build_header(version, &s, &d, buf, sizeof(buf));
    assert(n == strlen(want) && memcmp(buf, want, n) == 0);
}
static const uint8_t SIG[12] = {0x0D,0x0A,0x0D,0x0A,0x00,0x0D,0x0A,0x51,0x55,0x49,0x54,0x0A};
int main(void) {
    uint8_t buf[PROXY_HDR_MAX];
    expect_text(1, v4("203.0.113.7", 51234), v4("10.0.0.2", 443),
                "PROXY TCP4 203.0.113.7 10.0.0.2 51234 443\r\n");
    expect_text(1, v6("2001:db8::1", 40000), v6("2001:db8:0:0:0:0:0:2", 8443),
                "PROXY TCP6 2001:db8::1 2001:db8::2 40000 8443\r\n");
    /* Dual-stack listener: IPv4-mapped addresses are reported as TCP4. */
    expect_text(1, v6("::ffff:198.51.100.9", 1), v6("::ffff:10.0.0.2", 65535),
                "PROXY TCP4 198.51.100.9 10.0.0.2 1 65535\r\n");
    expect_text(1, v4("1.2.3.4", 1), v6("::1", 2), "PROXY UNKNOWN\r\n");
    /* Longest possible v1 header must fit. */
    expect_text(1, v6("ffff:ffff:ffff:ffff:ffff:ffff:ffff:fffe", 65535),
                v6("ffff:ffff:ffff:ffff:ffff:ffff:ffff:fffd", 65535),
                "PROXY TCP6 ffff:ffff:ffff:ffff:ffff:ffff:ffff:fffe ffff:ffff:ffff:ffff:ffff:ffff:ffff:fffd 65535 65535\r\n");

    struct sockaddr_storage s = v4("203.0.113.7", 0x1234), d = v4("10.0.0.2", 443);
    size_t n = proxy_build_header(2, &s, &d, buf, sizeof(buf));
    const uint8_t want4[] = {0x21, 0x11, 0x00, 0x0C, 203, 0, 113, 7, 10, 0, 0, 2, 0x12, 0x34, 0x01, 0xBB};
    assert(n == 28 && !memcmp(buf, SIG, 12) && !memcmp(buf + 12, want4, sizeof(want4)));

    s = v6("2001:db8::1", 40000); d = v6("2001:db8::2", 8443);
    n = proxy_build_header(2, &s, &d, buf, sizeof(buf));
    assert(n == 52 && !memcmp(buf, SIG, 12));
    assert(buf[12] == 0x21 && buf[13] == 0x21 && buf[14] == 0 && buf[15] == 36);
    assert(buf[16] == 0x20 && buf[17] == 0x01 && buf[31] == 1 && buf[47] == 2);
    assert(buf[48] == (40000 >> 8) && buf[49] == (40000 & 0xff));
    assert(buf[50] == (8443 >> 8) && buf[51] == (8443 & 0xff));

    s = v6("::ffff:198.51.100.9", 7); d = v6("::ffff:10.0.0.2", 8);
    n = proxy_build_header(2, &s, &d, buf, sizeof(buf));
    assert(n == 28 && buf[13] == 0x11 && buf[16] == 198 && buf[19] == 9);

    s = v4("1.2.3.4", 1); d = v6("::1", 2);
    n = proxy_build_header(2, &s, &d, buf, sizeof(buf));
    assert(n == 16 && buf[12] == 0x20 && buf[13] == 0 && buf[14] == 0 && buf[15] == 0);

    assert(proxy_build_header(3, &s, &d, buf, sizeof(buf)) == 0);
    assert(proxy_build_header(2, &s, &d, buf, 20) == 0);
    return 0;
}
"""

HEADER_PREAMBLE = r"""
#include <arpa/inet.h>
#include <netinet/in.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#undef assert
#define assert(expr) do { if (!(expr)) { fprintf(stderr, "check failed: %s (line %d)\n", #expr, __LINE__); exit(1); } } while (0)
#ifndef PROXY_HDR_MAX
#define PROXY_HDR_MAX 108
#endif
"""

with tempfile.TemporaryDirectory(prefix="tcp-pool-test-") as tmp:
    src = Path(tmp) / "forwarding.c"
    binary = Path(tmp) / "forwarding"
    src.write_text(PREAMBLE + section + TESTS)
    subprocess.run(shlex.split(os.environ.get("CC", "cc")) + [
        "-std=c11", "-Wall", "-Wextra", "-Werror", "-O1",
        "-fsanitize=address,undefined", str(src), "-o", str(binary),
    ], check=True)
    failures = 0
    for case in ["small_pipe", "backpressure", "stable_watch", "budget", "interrupted",
                 "partial_write", "zero_drain", "idle", "connecting", "watch_failure",
                 "proxy_header_pending",
                 "tcp_rate_pause_resume", "udp_rate_and_stats", "shared_tcp_udp_budget",
                 "forwarded_stats"]:
        result = subprocess.run([str(binary), case], capture_output=True, text=True, timeout=5)
        print(f"{'PASS' if result.returncode == 0 else 'FAIL'} {case}")
        if result.returncode:
            failures += 1
            print(result.stderr.strip())
    if "proxy_build_header" in source:
        header_section = source[source.index("//PROXY protocol 头"):source.index("\n//预链接池\n")]
        header_src = Path(tmp) / "proxy_header.c"
        header_bin = Path(tmp) / "proxy_header"
        header_src.write_text(HEADER_PREAMBLE + header_section + PROXY_HEADER_TESTS)
        subprocess.run(shlex.split(os.environ.get("CC", "cc")) + [
            "-std=c11", "-D_DEFAULT_SOURCE", "-Wall", "-Wextra", "-Werror", "-O1",
            "-fsanitize=address,undefined", str(header_src), "-o", str(header_bin),
        ], check=True)
        result = subprocess.run([str(header_bin)], capture_output=True, text=True, timeout=5)
        print(f"{'PASS' if result.returncode == 0 else 'FAIL'} proxy_build_header")
        if result.returncode:
            failures += 1
            print(result.stderr.strip())
    sys.exit(bool(failures))
