#define _GNU_SOURCE
#include <arpa/inet.h>
#include <netdb.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

//配置
static char *LOCAL_IP;
static struct sockaddr_storage local_bind_addr;
static socklen_t local_bind_addrlen;
static struct sockaddr_storage remote_tcp_addr;
static socklen_t remote_tcp_addrlen;
static struct sockaddr_storage remote_udp_addr;
static socklen_t remote_udp_addrlen;
static int LOCAL_PORT; //本地端口，记得ufw或者服务商防火墙放开，我老是忘
static char *REMOTE_IP;
static int REMOTE_TCP_PORT; //目标服务器TCP端口
static int REMOTE_UDP_PORT; //目标服务器UDP端口

#define MAX_POOL_SIZE 256
#define DEFAULT_POOL_SIZE 24 //连接池大小
#define DEFAULT_REFILL_BATCH 8 //预链接池补充最大线程
#define DEFAULT_CONNECT_TIMEOUT 5
#define DEFAULT_IDLE_TIMEOUT 240 //空闲tcp(被使用过后的)回收时长
#define DEFAULT_HALF_CLOSE_TIMEOUT 10 //半关闭态最多保留10秒
#define DEFAULT_PRECONNECT_TTL_MS 50000 //预连接轮换周期

#define DEFAULT_SPLICE_CHUNK (256 * 1024) //单次数据搬运量
#define MIN_SPLICE_CHUNK     (16 * 1024)
#define MAX_SPLICE_CHUNK     (1024 * 1024)

#define UDP_TABLE_SIZE      1024
#define DEFAULT_UDP_IDLE_TIMEOUT 60 //udp单端超时时长
#define DEFAULT_UDP_SOCKET_BUFFER (4 * 1024 * 1024)
#define DEFAULT_LISTEN_BACKLOG 16384
#define EPOLL_EVENTS_MAX 1024

#define TAG_CONN_SIDE   ((uintptr_t)1)   //打tag
#define TAG_UDP_ASSOC   ((uintptr_t)2)   
#define TAG_MASK2       ((uintptr_t)3)   
#define TAG_UDP_LISTEN  ((void*)4)       

static bool LOG_ENABLE = true;     //日志开关，懒，就做了一档
#define DEFAULT_LOG_RATE_PER_SEC 24
#define LOG_QUEUE_MAX 4096

#ifndef TCP_USER_TIMEOUT
#define TCP_USER_TIMEOUT 18
#endif

static int cfg_pool_size = DEFAULT_POOL_SIZE;
static int cfg_refill_batch = DEFAULT_REFILL_BATCH;
static int cfg_connect_timeout = DEFAULT_CONNECT_TIMEOUT;
static int cfg_idle_timeout = DEFAULT_IDLE_TIMEOUT;
static int cfg_half_close_timeout = DEFAULT_HALF_CLOSE_TIMEOUT;
static int cfg_preconnect_ttl_ms = DEFAULT_PRECONNECT_TTL_MS;
static size_t cfg_splice_chunk = DEFAULT_SPLICE_CHUNK;
static int cfg_udp_idle_timeout = DEFAULT_UDP_IDLE_TIMEOUT;
static int cfg_udp_socket_buffer = DEFAULT_UDP_SOCKET_BUFFER;
static int cfg_listen_backlog = DEFAULT_LISTEN_BACKLOG;
static int cfg_log_rate_per_sec = DEFAULT_LOG_RATE_PER_SEC;
static int cfg_tcp_keepidle = 360;
static int cfg_tcp_keepintvl = 15;
static int cfg_tcp_keepcnt = 1;
static int cfg_tcp_user_timeout_ms = 0;
static bool cfg_enable_tcp = true; //面板按规则启用/禁用 TCP 转发
static bool cfg_enable_udp = true; //面板按规则启用/禁用 UDP 转发
static int cfg_stats_interval = 30; //统计文件写入周期（秒），0关闭
static int cfg_rate_limit_kbps = 0; //实例级限速（KB/s，双向各自限制），0不限
static char *cfg_stats_file = NULL; //统计JSON输出文件
static int cfg_proxy_protocol = 0; //PROXY protocol：0关闭，1=v1文本，2=v2二进制（仅TCP）

#define PROXY_HDR_MAX 108 //v1最长107字节（含\r\n），v2 IPv6为52字节
//落地端（xray 使用 go-proxyproto）默认10秒内读不到头就断开，预连接必须在此之前被取用或轮换
#define PROXY_PRECONNECT_TTL_MS 8000

#define TCP_POOL_VERSION "v1.8"

typedef struct LogNode {
    char *msg;
    struct LogNode *next;
} LogNode;

static pthread_mutex_t log_mtx = PTHREAD_MUTEX_INITIALIZER;
static LogNode *log_head = NULL, *log_tail = NULL;
static int log_queue_len = 0;
static int log_dropped = 0;

static void log_enqueue_v(const char *fmt, va_list ap) __attribute__((format(printf, 1, 0)));
static void log_enqueue_v(const char *fmt, va_list ap) {//产生日志
    if (!LOG_ENABLE) return;

    va_list ap2;
    va_copy(ap2, ap);
    int n = vsnprintf(NULL, 0, fmt, ap2);
    va_end(ap2);
    if (n <= 0) return;

    char *buf = (char*)malloc((size_t)n + 1);
    if (!buf) return;
    vsnprintf(buf, (size_t)n + 1, fmt, ap);

    LogNode *node = (LogNode*)malloc(sizeof(LogNode));
    if (!node) { free(buf); return; }
    node->msg = buf;
    node->next = NULL;

    pthread_mutex_lock(&log_mtx);
    if (log_queue_len >= LOG_QUEUE_MAX) {
        log_dropped++;
        pthread_mutex_unlock(&log_mtx);
        free(node->msg);
        free(node);
        return;
    }
    if (!log_tail) log_head = log_tail = node;
    else { log_tail->next = node; log_tail = node; }
    log_queue_len++;
    pthread_mutex_unlock(&log_mtx);
}

static void log_enqueue(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void log_enqueue(const char *fmt, ...) {
    if (!LOG_ENABLE) return;
    va_list ap;
    va_start(ap, fmt);
    log_enqueue_v(fmt, ap);
    va_end(ap);
}

static void log_flush_rate_limited(uint64_t now_ms) {//日志限速
    if (!LOG_ENABLE) return;

    static uint64_t cur_sec = 0;
    static int quota = DEFAULT_LOG_RATE_PER_SEC;

    uint64_t sec = now_ms / 1000ULL;
    if (sec != cur_sec) { cur_sec = sec; quota = cfg_log_rate_per_sec; }
    if (quota <= 0) {
        LogNode *nodes = NULL;
        pthread_mutex_lock(&log_mtx);
        nodes = log_head;
        log_head = log_tail = NULL;
        log_dropped += log_queue_len;
        log_queue_len = 0;
        pthread_mutex_unlock(&log_mtx);
        while (nodes) {
            LogNode *next = nodes->next;
            free(nodes->msg);
            free(nodes);
            nodes = next;
        }
        return;
    }

    while (quota > 0) {
        int dropped = 0;

        pthread_mutex_lock(&log_mtx);
        dropped = log_dropped;
        log_dropped = 0;
        pthread_mutex_unlock(&log_mtx);

        if (dropped > 0) {
            char buf[96];
            int n = snprintf(buf, sizeof(buf), "Log dropped: %d", dropped);
            if (n > 0) {
                (void)write(STDOUT_FILENO, buf, (size_t)n);
                (void)write(STDOUT_FILENO, "\n", 1);
                quota--;
                continue;
            }
        }

        LogNode *node = NULL;

        pthread_mutex_lock(&log_mtx);
        if (log_head) {
            node = log_head;
            log_head = log_head->next;
            if (!log_head) log_tail = NULL;
            log_queue_len--;
        }
        pthread_mutex_unlock(&log_mtx);

        if (!node) break;

        (void)write(STDOUT_FILENO, node->msg, strlen(node->msg));
        (void)write(STDOUT_FILENO, "\n", 1);
        free(node->msg);
        free(node);
        quota--;
    }
}

static void log_flush_all_force(void) {
    if (!LOG_ENABLE) return;
    pthread_mutex_lock(&log_mtx);
    int dropped = log_dropped;
    log_dropped = 0;
    pthread_mutex_unlock(&log_mtx);
    if (dropped > 0) {
        char buf[96];
        int n = snprintf(buf, sizeof(buf), "Log dropped: %d", dropped);
        if (n > 0) {
            (void)write(STDOUT_FILENO, buf, (size_t)n);
            (void)write(STDOUT_FILENO, "\n", 1);
        }
    }
    while (1) {
        LogNode *node = NULL;

        pthread_mutex_lock(&log_mtx);
        if (log_head) {
            node = log_head;
            log_head = log_head->next;
            if (!log_head) log_tail = NULL;
            log_queue_len--;
        }
        pthread_mutex_unlock(&log_mtx);

        if (!node) break;

        (void)write(STDOUT_FILENO, node->msg, strlen(node->msg));
        (void)write(STDOUT_FILENO, "\n", 1);
        free(node->msg);
        free(node);
    }
}

//工具函数
static int parse_env_int(const char *name, int def, int min, int max) {
    const char *val = getenv(name);
    if (!val || !*val) return def;

    errno = 0;
    char *end = NULL;
    long n = strtol(val, &end, 10);
    if (errno != 0 || end == val || *end != '\0') {
        fprintf(stderr, "WARN: invalid %s=%s, using %d\n", name, val, def);
        return def;
    }
    if (n < min) n = min;
    if (n > max) n = max;
    return (int)n;
}

static bool parse_env_bool(const char *name, bool def) {
    const char *val = getenv(name);
    if (!val || !*val) return def;
    if (strcmp(val, "0") == 0 || strcasecmp(val, "false") == 0 ||
        strcasecmp(val, "no") == 0 || strcasecmp(val, "off") == 0) {
        return false;
    }
    if (strcmp(val, "1") == 0 || strcasecmp(val, "true") == 0 ||
        strcasecmp(val, "yes") == 0 || strcasecmp(val, "on") == 0) {
        return true;
    }
    fprintf(stderr, "WARN: invalid %s=%s, using %s\n", name, val, def ? "on" : "off");
    return def;
}

static void load_runtime_config(void) {
    cfg_pool_size = parse_env_int("POOL_SIZE", DEFAULT_POOL_SIZE, 0, MAX_POOL_SIZE);
    cfg_refill_batch = parse_env_int("REFILL_BATCH", DEFAULT_REFILL_BATCH, 1, MAX_POOL_SIZE);
    if (cfg_refill_batch > cfg_pool_size && cfg_pool_size > 0) cfg_refill_batch = cfg_pool_size;
    cfg_connect_timeout = parse_env_int("CONNECT_TIMEOUT", DEFAULT_CONNECT_TIMEOUT, 1, 120);
    cfg_idle_timeout = parse_env_int("IDLE_TIMEOUT", DEFAULT_IDLE_TIMEOUT, 30, 86400);
    cfg_half_close_timeout = parse_env_int("HALF_CLOSE_TIMEOUT", DEFAULT_HALF_CLOSE_TIMEOUT, 1, 300);
    cfg_preconnect_ttl_ms = parse_env_int("PRECONNECT_TTL_MS", DEFAULT_PRECONNECT_TTL_MS, 10000, 3600000);
    cfg_splice_chunk = (size_t)parse_env_int("SPLICE_CHUNK", DEFAULT_SPLICE_CHUNK,
                                             MIN_SPLICE_CHUNK, MAX_SPLICE_CHUNK);
    cfg_udp_idle_timeout = parse_env_int("UDP_IDLE_TIMEOUT", DEFAULT_UDP_IDLE_TIMEOUT, 5, 3600);
    cfg_udp_socket_buffer = parse_env_int("UDP_SOCKET_BUFFER", DEFAULT_UDP_SOCKET_BUFFER,
                                          64 * 1024, 64 * 1024 * 1024);
    cfg_listen_backlog = parse_env_int("LISTEN_BACKLOG", DEFAULT_LISTEN_BACKLOG, 128, 65535);
    cfg_log_rate_per_sec = parse_env_int("LOG_RATE_PER_SEC", DEFAULT_LOG_RATE_PER_SEC, 0, 10000);
    cfg_tcp_keepidle = parse_env_int("TCP_KEEPIDLE", 360, 30, 86400);
    cfg_tcp_keepintvl = parse_env_int("TCP_KEEPINTVL", 15, 1, 3600);
    cfg_tcp_keepcnt = parse_env_int("TCP_KEEPCNT", 1, 1, 30);
    cfg_tcp_user_timeout_ms = parse_env_int("TCP_USER_TIMEOUT_MS", 0, 0, 3600000);
    cfg_enable_tcp = parse_env_bool("ENABLE_TCP", true);
    cfg_enable_udp = parse_env_bool("ENABLE_UDP", true);
    cfg_stats_interval = parse_env_int("STATS_INTERVAL", 30, 0, 3600);
    cfg_rate_limit_kbps = parse_env_int("RATE_LIMIT_KBPS", 0, 0, 10000000);
    cfg_stats_file = getenv("STATS_FILE");
    cfg_proxy_protocol = parse_env_int("PROXY_PROTOCOL", 0, 0, 2);
    if (cfg_proxy_protocol > 0 && cfg_preconnect_ttl_ms > PROXY_PRECONNECT_TTL_MS) {
        //开启PROXY protocol后预连接在分配前不写任何字节，落地端会按读头超时关闭空闲连接
        cfg_preconnect_ttl_ms = PROXY_PRECONNECT_TTL_MS;
    }
    LOG_ENABLE = parse_env_bool("LOG_ENABLE", true);
}

static int resolve_addr(const char *host, int port, int socktype,
                        struct sockaddr_storage *out, socklen_t *outlen) {
    struct addrinfo hints, *res = NULL, *rp = NULL;
    char portstr[16];

    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;      // v4 / v6 都行
    hints.ai_socktype = socktype;
    hints.ai_flags = AI_NUMERICSERV | AI_PASSIVE;

    snprintf(portstr, sizeof(portstr), "%d", port);

    int rc = getaddrinfo(host, portstr, &hints, &res);
    if (rc != 0) return -1;

    for (rp = res; rp; rp = rp->ai_next) {
        if ((socklen_t)rp->ai_addrlen > sizeof(*out)) continue;
        memcpy(out, rp->ai_addr, rp->ai_addrlen);
        *outlen = (socklen_t)rp->ai_addrlen;
        freeaddrinfo(res);
        return 0;
    }

    freeaddrinfo(res);
    return -1;
}
static uint64_t mono_ms(void) {//获取单调时间
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)ts.tv_nsec / 1000000ULL;
}

static int set_nonblock(int fd) {//设置非阻塞
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl < 0) return -1;
    return fcntl(fd, F_SETFL, fl | O_NONBLOCK);
}

static inline void safe_close(int *fd) {//安全关闭连接
    if (*fd >= 0) { close(*fd); *fd = -1; }
}

static void set_common_socket_options(int fd) {
    int one = 1;
    (void)setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
}

static void set_tcp_socket_options(int fd) {//TCP优化参数,缓冲区按照内核的来，不另外设置
    int one = 1;
    (void)setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    (void)setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &one, sizeof(one));

    (void)setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &cfg_tcp_keepidle, sizeof(cfg_tcp_keepidle));
    (void)setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &cfg_tcp_keepintvl, sizeof(cfg_tcp_keepintvl));
    (void)setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &cfg_tcp_keepcnt, sizeof(cfg_tcp_keepcnt));
    if (cfg_tcp_user_timeout_ms > 0) {
        (void)setsockopt(fd, IPPROTO_TCP, TCP_USER_TIMEOUT,
                         &cfg_tcp_user_timeout_ms, sizeof(cfg_tcp_user_timeout_ms));
    }

    (void)setsockopt(fd, IPPROTO_TCP, TCP_QUICKACK, &one, sizeof(one));
}

static void set_udp_socket_options(int fd) {
    //UDP缓冲
    int rcv = cfg_udp_socket_buffer;
    int snd = cfg_udp_socket_buffer;
    (void)setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &rcv, sizeof(rcv));
    (void)setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &snd, sizeof(snd));
}

static void grow_pipe_capacity(int pipefd[2]) {
#ifdef F_SETPIPE_SZ
    int target = (cfg_splice_chunk > (size_t)INT_MAX) ? INT_MAX : (int)cfg_splice_chunk;
    (void)fcntl(pipefd[0], F_SETPIPE_SZ, target);
    (void)fcntl(pipefd[1], F_SETPIPE_SZ, target);
#else
    (void)pipefd;
#endif
}

//连接池僵尸连接探测
static bool tcp_socket_dead_fast(int fd) {
    struct pollfd pfd;
    memset(&pfd, 0, sizeof(pfd));
    pfd.fd = fd;
    pfd.events = POLLIN;

    int r = poll(&pfd, 1, 0);
    if (r <= 0) return false;

    if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) return true;

    if (pfd.revents & POLLIN) {
        char c;
        ssize_t n = recv(fd, &c, 1, MSG_PEEK | MSG_DONTWAIT);
        if (n == 0) return true;
        if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK) return true;
    }

    int err = 0;
    socklen_t len = sizeof(err);
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) == 0 && err != 0) return true;

    return false;
}

//PROXY protocol 头。src=客户端地址，dst=中转机本地接入地址（accept 后 getsockname）。
//IPv4-mapped IPv6 地址（双栈监听 :: 时的 IPv4 客户端）按 IPv4 输出。
//地址族无法表达时 v1 输出 UNKNOWN、v2 输出 LOCAL，落地端按 TCP 对端地址处理。
//返回头长度，失败返回 0。
static void proxy_unmap_v4(const struct sockaddr_storage *in, struct sockaddr_storage *out) {
    memcpy(out, in, sizeof(*out));
    if (in->ss_family != AF_INET6) return;
    const struct sockaddr_in6 *v6 = (const struct sockaddr_in6*)in;
    if (!IN6_IS_ADDR_V4MAPPED(&v6->sin6_addr)) return;
    struct sockaddr_in v4;
    memset(&v4, 0, sizeof(v4));
    v4.sin_family = AF_INET;
    v4.sin_port = v6->sin6_port;
    memcpy(&v4.sin_addr, &v6->sin6_addr.s6_addr[12], 4);
    memset(out, 0, sizeof(*out));
    memcpy(out, &v4, sizeof(v4));
}

static size_t proxy_build_header(int version,
                                 const struct sockaddr_storage *src_in,
                                 const struct sockaddr_storage *dst_in,
                                 uint8_t *out, size_t cap) {
    static const uint8_t v2sig[12] = {0x0D, 0x0A, 0x0D, 0x0A, 0x00, 0x0D,
                                      0x0A, 0x51, 0x55, 0x49, 0x54, 0x0A};
    struct sockaddr_storage src, dst;
    proxy_unmap_v4(src_in, &src);
    proxy_unmap_v4(dst_in, &dst);
    int fam = src.ss_family;
    bool known = (fam == AF_INET || fam == AF_INET6) && dst.ss_family == fam;

    if (version == 1) {
        if (!known) {
            int n = snprintf((char*)out, cap, "PROXY UNKNOWN\r\n");
            return (n > 0 && (size_t)n < cap) ? (size_t)n : 0;
        }
        char sip[INET6_ADDRSTRLEN], dip[INET6_ADDRSTRLEN];
        unsigned sport, dport;
        if (fam == AF_INET) {
            const struct sockaddr_in *s4 = (const struct sockaddr_in*)&src;
            const struct sockaddr_in *d4 = (const struct sockaddr_in*)&dst;
            if (!inet_ntop(AF_INET, &s4->sin_addr, sip, sizeof(sip)) ||
                !inet_ntop(AF_INET, &d4->sin_addr, dip, sizeof(dip))) return 0;
            sport = ntohs(s4->sin_port);
            dport = ntohs(d4->sin_port);
        } else {
            const struct sockaddr_in6 *s6 = (const struct sockaddr_in6*)&src;
            const struct sockaddr_in6 *d6 = (const struct sockaddr_in6*)&dst;
            if (!inet_ntop(AF_INET6, &s6->sin6_addr, sip, sizeof(sip)) ||
                !inet_ntop(AF_INET6, &d6->sin6_addr, dip, sizeof(dip))) return 0;
            sport = ntohs(s6->sin6_port);
            dport = ntohs(d6->sin6_port);
        }
        int n = snprintf((char*)out, cap, "PROXY %s %s %s %u %u\r\n",
                         fam == AF_INET ? "TCP4" : "TCP6", sip, dip, sport, dport);
        return (n > 0 && (size_t)n < cap) ? (size_t)n : 0;
    }

    if (version != 2 || cap < 16 + 36) return 0;
    memcpy(out, v2sig, sizeof(v2sig));
    size_t alen = 0;
    if (!known) {
        out[12] = 0x20; //v2 LOCAL
        out[13] = 0x00; //UNSPEC
    } else if (fam == AF_INET) {
        const struct sockaddr_in *s4 = (const struct sockaddr_in*)&src;
        const struct sockaddr_in *d4 = (const struct sockaddr_in*)&dst;
        out[12] = 0x21; //v2 PROXY
        out[13] = 0x11; //TCP over IPv4
        memcpy(out + 16, &s4->sin_addr, 4);
        memcpy(out + 20, &d4->sin_addr, 4);
        memcpy(out + 24, &s4->sin_port, 2); //sin_port 已是网络字节序
        memcpy(out + 26, &d4->sin_port, 2);
        alen = 12;
    } else {
        const struct sockaddr_in6 *s6 = (const struct sockaddr_in6*)&src;
        const struct sockaddr_in6 *d6 = (const struct sockaddr_in6*)&dst;
        out[12] = 0x21;
        out[13] = 0x21; //TCP over IPv6
        memcpy(out + 16, &s6->sin6_addr, 16);
        memcpy(out + 32, &d6->sin6_addr, 16);
        memcpy(out + 48, &s6->sin6_port, 2);
        memcpy(out + 50, &d6->sin6_port, 2);
        alen = 36;
    }
    out[14] = (uint8_t)(alen >> 8);
    out[15] = (uint8_t)(alen & 0xff);
    return 16 + alen;
}

//预链接池
typedef struct { int fd; uint64_t birth_ms; } pool_item_t;
static pool_item_t pool[256];
static int pool_count = 0;
static int pending_cnt = 0;
static int refill_fail_streak = 0;
static uint64_t refill_pause_until = 0;
static pthread_mutex_t pool_mtx = PTHREAD_MUTEX_INITIALIZER;

static bool pool_put_locked(int fd, uint64_t now_ms) {//建立好的连接放在连接池里备用
    if (pool_count < cfg_pool_size) {
        pool[pool_count].fd = fd;
        pool[pool_count].birth_ms = now_ms;
        pool_count++;
        return true;
    }
    close(fd);
    return false;
}

static int pool_get_locked(void) {//取连接
    if (pool_count > 0) return pool[--pool_count].fd;
    return -1;
}

static void *thread_refill(void *arg) {//连接线程补充
    (void)arg;

    int s = socket(((struct sockaddr*)&remote_tcp_addr)->sa_family, SOCK_STREAM, 0);
    if (s < 0) goto fin;

    set_tcp_socket_options(s);
    if (set_nonblock(s) != 0) { close(s); goto fin; }

    int rc = connect(s, (struct sockaddr*)&remote_tcp_addr, remote_tcp_addrlen);
    if (rc == 0) goto success;
    if (errno != EINPROGRESS) { close(s); goto fin; }

    struct pollfd pfd = { .fd = s, .events = POLLOUT };
    if (poll(&pfd, 1, cfg_connect_timeout * 1000) > 0) {
        int err = 0;
        socklen_t len = sizeof(err);
        getsockopt(s, SOL_SOCKET, SO_ERROR, &err, &len);
        if (err == 0) goto success;
    }

    close(s);
    goto fin;

success: {
    uint64_t now = mono_ms();
    pthread_mutex_lock(&pool_mtx);

    pending_cnt--;
    refill_fail_streak = 0;
    refill_pause_until = 0;
    bool ok = pool_put_locked(s, now);
    if (ok) log_enqueue("Preconnect +1，Current: %d/%d (Pending: %d)", pool_count, cfg_pool_size, pending_cnt);
    else log_enqueue("Preconnected Too Much, Clearing ...");

    pthread_mutex_unlock(&pool_mtx);
    return NULL;
}

fin:
    pthread_mutex_lock(&pool_mtx);
    pending_cnt--;
    refill_fail_streak++;
    if (refill_fail_streak >= cfg_refill_batch) {
        int backoff_ms = 200 * refill_fail_streak;
        if (backoff_ms > 5000) backoff_ms = 5000;
        refill_pause_until = mono_ms() + (uint64_t)backoff_ms;
    }
    pthread_mutex_unlock(&pool_mtx);
    return NULL;
}

static void *thread_maintain(void *arg) {//自动补充连接，以及连接每50s自动清扫一次（避免有些运营商tcp长连接持续降权）
    (void)arg;
    while (1) {
        uint64_t now = mono_ms();

        pthread_mutex_lock(&pool_mtx);

        for (int i = pool_count - 1; i >= 0; i--) {
            if (tcp_socket_dead_fast(pool[i].fd)) {
                close(pool[i].fd);
                pool[i] = pool[--pool_count];
                log_enqueue("Checking: Clear Zombies");
            }
        }

        for (int i = pool_count - 1; i >= 0; i--) {
            if ((now - pool[i].birth_ms) > (uint64_t)cfg_preconnect_ttl_ms) {
                close(pool[i].fd);
                pool[i] = pool[--pool_count];
                log_enqueue("Checking: preconnect rotating");
            }
        }//预连接到期后主动断掉重新开

        int deficit = cfg_pool_size - (pool_count + pending_cnt);
        if (deficit > 0 && now >= refill_pause_until) {
            int want = (deficit > cfg_refill_batch) ? cfg_refill_batch : deficit;
            for (int k = 0; k < want; k++) {
                pthread_t t;
                int prc = pthread_create(&t, NULL, thread_refill, NULL);
                if (prc == 0) {
                    pthread_detach(t);
                    pending_cnt++; //连接会有过程，所以连接中的也计入总连接中，防止补充补超了
                }
            }
        }

        pthread_mutex_unlock(&pool_mtx);
        usleep(50000);
    }
    return NULL;
}

//TCP转发结构
typedef struct Conn {
    int fd_l, fd_r; //客户端，远端
    int pipe_l2r[2], pipe_r2l[2];
    size_t len_l2r, len_r2l;//pipe中数据量
    uint64_t last_l2r, last_r2l;
    bool closed;
    struct Conn *next;
    bool connecting;          //是否处于connect 中
    uint64_t connect_start;   //connect开始时间
    bool eof_l2r;             //local->remote方向收到EOF
    bool eof_r2l;             //remote->local方向收到EOF
    bool shut_wr_r;           //已对fd_r调用shutdown(SHUT_WR)
    bool shut_wr_l;           //已对fd_l调用shutdown(SHUT_WR)
    uint64_t half_close_since;//进入半关闭态的时间
    uint32_t events_l, events_r; //已注册的epoll事件，避免无条件MOD重新触发
    bool repoll_l, repoll_r;     //本轮达到搬运预算，需要继续处理可读数据
    uint8_t pp_buf[PROXY_HDR_MAX]; //待写入远端的PROXY头
    uint8_t pp_len, pp_off;        //头长度/已写入长度；pp_off<pp_len 时不读取客户端数据
} Conn;

static int epfd;
static Conn *conn_list = NULL;

//流量统计与实例级限速。仅主循环线程访问；g_rate_kbps==0 时行为与原版一致。
//定义需位于 conn_watch/pump 之前，且与它们同处一段（tests/test_forwarding.py 按段提取编译，
//部分计数器只在提取段之外引用，用 unused 属性避免 -Werror -Wunused-variable）。
#if defined(__GNUC__)
#define COUNTER_VAR __attribute__((unused))
#else
#define COUNTER_VAR
#endif
static COUNTER_VAR uint64_t g_bytes_up;        //客户端->远端累计（TCP，成功写入目标时计数）
static COUNTER_VAR uint64_t g_bytes_down;      //远端->客户端累计（TCP）
static COUNTER_VAR uint64_t g_udp_bytes_up;    //客户端->远端累计（UDP）
static COUNTER_VAR uint64_t g_udp_bytes_down;  //远端->客户端累计（UDP）
static COUNTER_VAR uint64_t g_conn_total;      //历史接入TCP连接数
static int      g_conns_active;    //当前活跃TCP连接（conn_close 引用）
static COUNTER_VAR int      g_udp_sessions;    //当前UDP会话数
static COUNTER_VAR uint64_t g_udp_total;       //历史UDP会话数
static int64_t  g_rate_kbps;       //限速KB/s，main按配置填充，0=不限
static int64_t  g_tokens_up;       //当前周期可搬运字节（l2r）
static int64_t  g_tokens_down;     //当前周期可搬运字节（r2l）
static uint64_t g_rate_updated_ms;
static uint64_t g_rate_remainder;
static int64_t *g_pump_tokens;     //本次pump方向的令牌桶
static uint64_t *g_pump_bytes;     //本次pump方向的字节计数

// TCP 和 UDP 共用每方向的字节预算。UDP 不拆包：有额度时可发送一个完整
// 数据报并记入债务，其后丢弃超额数据报，直到额度补足，最大超发一个数据报。
static bool udp_rate_allowed(int64_t tokens) {
    return g_rate_kbps == 0 || tokens > 0;
}

static void udp_record_sent(int64_t *tokens, uint64_t *bytes, ssize_t sent) {
    if (sent < 0) return;
    if (g_rate_kbps > 0) *tokens -= sent;
    *bytes += (uint64_t)sent;
}

static void rate_init(uint64_t now_ms) {
    g_tokens_up = g_tokens_down = g_rate_kbps * 1024;
    g_rate_updated_ms = now_ms;
    g_rate_remainder = 0;
}

// 按真实经过时间补充，不因事件循环忙碌或初次清理而凭空多给一秒额度。
// 返回是否需要重新触发 TCP 读事件。
static bool rate_refill(uint64_t now_ms) {
    if (g_rate_kbps <= 0 || now_ms <= g_rate_updated_ms) return false;
    uint64_t elapsed = now_ms - g_rate_updated_ms;
    g_rate_updated_ms = now_ms;
    // 一天足以清偿最大 UDP 债务并填满桶，同时限制乘法范围。
    if (elapsed > 86400000ULL) elapsed = 86400000ULL;
    int64_t capacity = g_rate_kbps * 1024;
    uint64_t credit = (uint64_t)capacity * elapsed + g_rate_remainder;
    int64_t refill = (int64_t)(credit / 1000);
    g_rate_remainder = credit % 1000;
    bool paused_up = g_tokens_up <= 0, paused_down = g_tokens_down <= 0;
    g_tokens_up = g_tokens_up + refill > capacity ? capacity : g_tokens_up + refill;
    g_tokens_down = g_tokens_down + refill > capacity ? capacity : g_tokens_down + refill;
    return (paused_up && g_tokens_up > 0) || (paused_down && g_tokens_down > 0);
}

static void conn_close(Conn *c) {//关闭连接
    if (!c || c->closed) return;
    c->closed = true;
    if (g_conns_active > 0) g_conns_active--;

    if (c->fd_l >= 0) { epoll_ctl(epfd, EPOLL_CTL_DEL, c->fd_l, NULL); safe_close(&c->fd_l); }
    if (c->fd_r >= 0) { epoll_ctl(epfd, EPOLL_CTL_DEL, c->fd_r, NULL); safe_close(&c->fd_r); }

    safe_close(&c->pipe_l2r[0]); safe_close(&c->pipe_l2r[1]);
    safe_close(&c->pipe_r2l[0]); safe_close(&c->pipe_r2l[1]);
}

static void conn_watch(Conn *c) {
    if (!c || c->closed) return;

    uint32_t ev_l = EPOLLET;
    uint32_t ev_r = EPOLLET;

    if (c->connecting) {
        ev_r |= EPOLLOUT | EPOLLRDHUP;
    } else if (c->pp_off < c->pp_len) {
        //PROXY头尚未完整写出：只等远端可写，客户端数据留在内核缓冲区，保证头先于任何数据
        ev_r |= EPOLLOUT | EPOLLRDHUP;
    } else {
        //限速令牌耗尽的方向不注册读事件，主循环补充令牌后会重新触发
        bool can_read_l = (g_rate_kbps == 0 || g_tokens_up > 0);
        bool can_read_r = (g_rate_kbps == 0 || g_tokens_down > 0);
        //有积压时只等待目标可写。实际pipe容量可能远小于cfg_splice_chunk，
        //而且splice可能耗尽pipe buffer槽位，不能用字节数推断剩余容量。
        if (can_read_l && !c->eof_l2r && c->len_l2r == 0) ev_l |= EPOLLIN | EPOLLRDHUP;
        if (can_read_r && !c->eof_r2l && c->len_r2l == 0) ev_r |= EPOLLIN | EPOLLRDHUP;
        if (c->len_l2r > 0) ev_r |= EPOLLOUT;
        if (c->len_r2l > 0) ev_l |= EPOLLOUT;
    }

    struct epoll_event ev;
    //MOD会重新检查就绪状态，即使使用EPOLLET也不能每轮无条件调用。
    //只有事件集合变化，或本轮确实搬运到预算上限时，才重新注册。
    if (ev_l != c->events_l || c->repoll_l) {
        ev.events = ev_l;
        ev.data.ptr = (void*)((uintptr_t)c | (uintptr_t)0);
        int op = c->events_l ? EPOLL_CTL_MOD : EPOLL_CTL_ADD;
        if (epoll_ctl(epfd, op, c->fd_l, &ev) != 0) { conn_close(c); return; }
        c->events_l = ev_l;
    }
    if (ev_r != c->events_r || c->repoll_r) {
        ev.events = ev_r;
        ev.data.ptr = (void*)((uintptr_t)c | TAG_CONN_SIDE);
        int op = c->events_r ? EPOLL_CTL_MOD : EPOLL_CTL_ADD;
        if (epoll_ctl(epfd, op, c->fd_r, &ev) != 0) { conn_close(c); return; }
        c->events_r = ev_r;
    }
    c->repoll_l = c->repoll_r = false;
}

typedef enum { PUMP_OK = 0, PUMP_EOF = 1, PUMP_ERR = 2, PUMP_MORE = 3 } pump_status_t;

static pump_status_t pump(int src_fd, int dst_fd, int pipe_in, int pipe_out,
                          size_t *pipe_len, uint64_t now_ms, uint64_t *last_ts) {
    size_t moved = 0;

    for (;;) {
        //先排空pipe，再读取源端。遇到下游背压立即等待EPOLLOUT。
        while (*pipe_len > 0) {
            ssize_t n = splice(pipe_out, NULL, dst_fd, NULL, *pipe_len,
                               SPLICE_F_MOVE | SPLICE_F_NONBLOCK);
            if (n > 0) {
                *pipe_len -= (size_t)n;
                if (g_pump_bytes) *g_pump_bytes += (uint64_t)n;
                *last_ts = now_ms;
                continue;
            }
            if (n < 0 && errno == EINTR) continue;
            if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return PUMP_OK;
            return PUMP_ERR;
        }

        //限制单次处理量，避免高速连接独占事件线程；显式重新触发可读端，
        //不能依赖无条件MOD，否则修复空转后可能遗漏尚未读完的ET事件。
        if (moved >= cfg_splice_chunk) return PUMP_MORE;

        //限速：本方向令牌耗尽时停止读取（不返回PUMP_MORE避免事件风暴），
        //由主循环补充令牌后重新注册读事件。
        if (g_rate_kbps > 0 && g_pump_tokens && *g_pump_tokens <= 0) return PUMP_OK;

        size_t want = cfg_splice_chunk - moved;
        if (g_rate_kbps > 0 && g_pump_tokens && (int64_t)want > *g_pump_tokens) want = (size_t)*g_pump_tokens;

        ssize_t n = splice(src_fd, NULL, pipe_in, NULL, want,
                           SPLICE_F_MOVE | SPLICE_F_NONBLOCK);
        if (n > 0) {
            *pipe_len += (size_t)n;
            moved += (size_t)n;
            if (g_rate_kbps > 0 && g_pump_tokens) *g_pump_tokens -= (int64_t)n;
            *last_ts = now_ms;
            continue;
        }
        if (n == 0) return PUMP_EOF;
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) return PUMP_OK;
        return PUMP_ERR;
    }
}

//UDP转发，每客户端一个socket
typedef struct UdpAssoc {
    struct sockaddr_storage cli;
    socklen_t cli_len;
    int up_fd;
    uint64_t last_act;
    struct UdpAssoc *next;
} UdpAssoc;

static UdpAssoc *udp_tab[UDP_TABLE_SIZE];
static int udp_listen_fd = -1;

static inline uint32_t udp_hash_addr(const struct sockaddr_storage *a) {
    if (a->ss_family == AF_INET) {
        const struct sockaddr_in *v4 = (const struct sockaddr_in*)a;
        uint32_t ip = ntohl(v4->sin_addr.s_addr);
        uint32_t port = ntohs(v4->sin_port);
        uint32_t x = ip ^ (ip >> 16) ^ (port * 2654435761u);
        return x & (UDP_TABLE_SIZE - 1);
    }

    if (a->ss_family == AF_INET6) {
        const struct sockaddr_in6 *v6 = (const struct sockaddr_in6*)a;
        const uint32_t *p = (const uint32_t*)&v6->sin6_addr;
        uint32_t x = p[0] ^ p[1] ^ p[2] ^ p[3] ^ ntohs(v6->sin6_port);
        return x & (UDP_TABLE_SIZE - 1);
    }

    return 0;
}

static inline bool udp_addr_eq(const struct sockaddr_storage *a,
                               const struct sockaddr_storage *b) {
    if (a->ss_family != b->ss_family) return false;

    if (a->ss_family == AF_INET) {
        const struct sockaddr_in *x = (const struct sockaddr_in*)a;
        const struct sockaddr_in *y = (const struct sockaddr_in*)b;
        return x->sin_port == y->sin_port &&
               x->sin_addr.s_addr == y->sin_addr.s_addr;
    }

    if (a->ss_family == AF_INET6) {
        const struct sockaddr_in6 *x = (const struct sockaddr_in6*)a;
        const struct sockaddr_in6 *y = (const struct sockaddr_in6*)b;
        return x->sin6_port == y->sin6_port &&
               x->sin6_scope_id == y->sin6_scope_id &&
               memcmp(&x->sin6_addr, &y->sin6_addr, sizeof(x->sin6_addr)) == 0;
    }

    return false;
}

static UdpAssoc* udp_get_or_create(const struct sockaddr_storage *cli,
                                   socklen_t cli_len,
                                   uint64_t now_ms,
                                   int epfd_) {
    uint32_t idx = udp_hash_addr(cli);

    UdpAssoc *p = udp_tab[idx];
    while (p) {
        if (udp_addr_eq(&p->cli, cli)) { p->last_act = now_ms; return p; }
        p = p->next;
    }

    int fd = socket(((struct sockaddr*)&remote_udp_addr)->sa_family, SOCK_DGRAM, 0);
    if (fd < 0) return NULL;
    set_udp_socket_options(fd);
    if (set_nonblock(fd) != 0) { close(fd); return NULL; }
    if (connect(fd, (struct sockaddr*)&remote_udp_addr, remote_udp_addrlen) != 0) { close(fd); return NULL; }

    UdpAssoc *n = (UdpAssoc*)calloc(1, sizeof(UdpAssoc));
    if (!n) { close(fd); return NULL; }
    memcpy(&n->cli, cli, cli_len);
    n->cli_len = cli_len;
    n->up_fd = fd;
    n->last_act = now_ms;

    struct epoll_event ev;
    ev.events = EPOLLIN; //UDP采用水平触发，允许每轮只处理有限个报文
    ev.data.ptr = (void*)((uintptr_t)n | TAG_UDP_ASSOC);
    if (epoll_ctl(epfd_, EPOLL_CTL_ADD, fd, &ev) != 0) { close(fd); free(n); return NULL; }

    n->next = udp_tab[idx];
    udp_tab[idx] = n;
    g_udp_sessions++;
    g_udp_total++;
    return n;
}

static void udp_remove(UdpAssoc *u, uint32_t idx, int epfd_) {
    if (!u) return;
    epoll_ctl(epfd_, EPOLL_CTL_DEL, u->up_fd, NULL);
    close(u->up_fd);

    UdpAssoc **pp = &udp_tab[idx];
    while (*pp) {
        if (*pp == u) { *pp = u->next; break; }
        pp = &(*pp)->next;
    }
    free(u);
    if (g_udp_sessions > 0) g_udp_sessions--;
}

// 每个就绪事件最多处理64个数据报；水平触发会继续调度剩余数据，避免UDP
// 洪流独占线程而阻塞其他连接、令牌补充和统计写入。
static void udp_receive_clients(uint64_t now) {
    for (unsigned batch = 0; batch < 64; batch++) {
        uint8_t buf[65535];
        struct sockaddr_storage cli;
        socklen_t clen = sizeof(cli);

        ssize_t n = recvfrom(udp_listen_fd, buf, sizeof(buf), 0, (struct sockaddr*)&cli, &clen);
        if (n < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            break;
        }

        if (!udp_rate_allowed(g_tokens_up)) continue;
        UdpAssoc *u = udp_get_or_create(&cli, clen, now, epfd);
        if (!u) continue;

        ssize_t s = send(u->up_fd, buf, (size_t)n, MSG_DONTWAIT);
        udp_record_sent(&g_tokens_up, &g_udp_bytes_up, s);
        // UDP发送失败直接丢包，避免阻塞；失败或限速丢包不计入已转发流量。
        u->last_act = now;
    }
}

static void udp_receive_remote(UdpAssoc *u, uint64_t now) {
    for (unsigned batch = 0; batch < 64; batch++) {
        uint8_t buf[65535];
        ssize_t n = recv(u->up_fd, buf, sizeof(buf), 0);
        if (n < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            break;
        }

        if (!udp_rate_allowed(g_tokens_down)) continue;
        ssize_t s = sendto(udp_listen_fd, buf, (size_t)n, MSG_DONTWAIT,
                           (struct sockaddr*)&u->cli, u->cli_len);
        udp_record_sent(&g_tokens_down, &g_udp_bytes_down, s);
        u->last_act = now;
    }
}

//把统计快照写到 STATS_FILE（临时文件+rename，读者永远看到完整JSON）
static void write_stats_file(void) {
    if (!cfg_stats_file || !*cfg_stats_file || cfg_stats_interval <= 0) return;

    char tmp[512];
    snprintf(tmp, sizeof(tmp), "%s.tmp", cfg_stats_file);
    FILE *f = fopen(tmp, "w");
    if (!f) return;
    fprintf(f,
        "{\"up\":%llu,\"down\":%llu,\"conns\":%d,\"conns_total\":%llu,"
        "\"udp\":%d,\"udp_total\":%llu,\"rate_kbps\":%lld,\"t\":%llu}\n",
        (unsigned long long)(g_bytes_up + g_udp_bytes_up),
        (unsigned long long)(g_bytes_down + g_udp_bytes_down),
        g_conns_active,
        (unsigned long long)g_conn_total,
        g_udp_sessions,
        (unsigned long long)g_udp_total,
        (long long)g_rate_kbps,
        (unsigned long long)time(NULL));
    fclose(f);
    if (rename(tmp, cfg_stats_file) != 0) remove(tmp);
}

//确保 STATS_FILE 的父目录存在（只创建一层，如 /run/tcp-pool）
static void ensure_stats_dir(void) {
    if (!cfg_stats_file || !*cfg_stats_file) return;
    char *dir = strdup(cfg_stats_file);
    if (!dir) return;
    char *slash = strrchr(dir, '/');
    if (slash && slash != dir) {
        *slash = '\0';
        mkdir(dir, 0755); //已存在时失败可以忽略
    }
    free(dir);
}

//把PROXY头写到远端。返回1已写完，0等待可写，-1出错。头不计入转发流量统计与限速。
static int proxy_flush(Conn *c) {
    while (c->pp_off < c->pp_len) {
        ssize_t n = send(c->fd_r, c->pp_buf + c->pp_off, (size_t)(c->pp_len - c->pp_off),
                         MSG_DONTWAIT | MSG_NOSIGNAL);
        if (n > 0) { c->pp_off = (uint8_t)(c->pp_off + n); continue; }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return 0;
        return -1;
    }
    return 1;
}

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "--version") == 0) {
        printf("tcp_pool %s (features: enable_tcp, enable_udp, stats, rate_limit, udp_rate_limit, proxy_protocol)\n", TCP_POOL_VERSION);
        return 0;
    }

    char *env;
    load_runtime_config();
    g_rate_kbps = (int64_t)cfg_rate_limit_kbps;
    rate_init(mono_ms());

    if (!cfg_enable_tcp && !cfg_enable_udp) {
        fprintf(stderr, "ERROR: ENABLE_TCP and ENABLE_UDP are both off\n");
        exit(1);
    }

    LOCAL_IP = getenv("LOCAL_IP");
    if (!LOCAL_IP) {
        fprintf(stderr, "ERROR: LOCAL_IP not set\n");
        exit(1);
    }
    env = getenv("LOCAL_PORT");
    if (!env) {
        fprintf(stderr, "ERROR: LOCAL_PORT not set\n");
        exit(1);
    }
    LOCAL_PORT = atoi(env);
    REMOTE_IP = getenv("REMOTE_IP");
    if (!REMOTE_IP) {
        fprintf(stderr, "ERROR: REMOTE_IP not set\n");
        exit(1);
    }
    env = getenv("REMOTE_TCP_PORT");
    if (env && *env) REMOTE_TCP_PORT = atoi(env);
    if (cfg_enable_tcp && REMOTE_TCP_PORT <= 0) {
        fprintf(stderr, "ERROR: REMOTE_TCP_PORT not set\n");
        exit(1);
    }
    env = getenv("REMOTE_UDP_PORT");
    if (env && *env) REMOTE_UDP_PORT = atoi(env);
    if (cfg_enable_udp && REMOTE_UDP_PORT <= 0) REMOTE_UDP_PORT = REMOTE_TCP_PORT; //UDP端口缺省跟随TCP端口
    if (cfg_enable_udp && REMOTE_UDP_PORT <= 0) {
        fprintf(stderr, "ERROR: REMOTE_UDP_PORT not set\n");
        exit(1);
    }
    printf("Using config: %s:%d -> %s [%s] %d/%d\n",
       REMOTE_IP, LOCAL_PORT, LOCAL_IP,
       cfg_enable_tcp && cfg_enable_udp ? "tcp+udp" : (cfg_enable_tcp ? "tcp" : "udp"),
       REMOTE_TCP_PORT, REMOTE_UDP_PORT);
    printf("Runtime: pool=%d refill=%d splice=%zu backlog=%d udp_buf=%d rate=%dKB/s stats=%ds log=%s\n",
           cfg_pool_size, cfg_refill_batch, cfg_splice_chunk, cfg_listen_backlog,
           cfg_udp_socket_buffer, cfg_rate_limit_kbps, cfg_stats_interval, LOG_ENABLE ? "on" : "off");
    if (cfg_proxy_protocol > 0) {
        printf("PROXY protocol: v%d (TCP only, preconnect ttl=%dms)\n",
               cfg_proxy_protocol, cfg_preconnect_ttl_ms);
    }
    if (resolve_addr(LOCAL_IP, LOCAL_PORT,
                     cfg_enable_tcp ? SOCK_STREAM : SOCK_DGRAM,
                     &local_bind_addr, &local_bind_addrlen) != 0) {
        fprintf(stderr, "ERROR: resolve LOCAL_IP failed: %s:%d\n", LOCAL_IP, LOCAL_PORT);
        exit(1);
    }

    if (cfg_enable_tcp &&
        resolve_addr(REMOTE_IP, REMOTE_TCP_PORT, SOCK_STREAM, &remote_tcp_addr, &remote_tcp_addrlen) != 0) {
        fprintf(stderr, "ERROR: resolve REMOTE_TCP failed: %s:%d\n", REMOTE_IP, REMOTE_TCP_PORT);
        exit(1);
    }

    if (cfg_enable_udp &&
        resolve_addr(REMOTE_IP, REMOTE_UDP_PORT, SOCK_DGRAM, &remote_udp_addr, &remote_udp_addrlen) != 0) {
        fprintf(stderr, "ERROR: resolve REMOTE_UDP failed: %s:%d\n", REMOTE_IP, REMOTE_UDP_PORT);
        exit(1);
    }
    struct rlimit r = {65535, 65535};
    (void)setrlimit(RLIMIT_NOFILE, &r);
    signal(SIGPIPE, SIG_IGN);

    if (cfg_enable_tcp && cfg_pool_size > 0) {
        pthread_t t_m;
        pthread_create(&t_m, NULL, thread_maintain, NULL);
        pthread_detach(t_m);
    }

    epfd = epoll_create1(0);
    if (epfd < 0) { log_enqueue("socket listen failed"); log_flush_all_force(); return 1; }

    int listen_fd = -1;
    if (cfg_enable_tcp) {//tcp监听
        listen_fd = socket(((struct sockaddr*)&local_bind_addr)->sa_family, SOCK_STREAM, 0);
        if (listen_fd < 0) { log_enqueue("socket listen failed"); log_flush_all_force(); return 1; }

        set_common_socket_options(listen_fd);
        if (set_nonblock(listen_fd) != 0) { log_enqueue("socket listen failed"); log_flush_all_force(); return 1; }

        if (bind(listen_fd, (struct sockaddr*)&local_bind_addr, local_bind_addrlen) < 0 || listen(listen_fd, cfg_listen_backlog) < 0) {
            log_enqueue("socket listen failed");
            log_flush_all_force();
            return 1;
        }

        struct epoll_event ev;
        ev.events = EPOLLIN | EPOLLET;
        ev.data.ptr = NULL;
        if (epoll_ctl(epfd, EPOLL_CTL_ADD, listen_fd, &ev) != 0) {
            log_enqueue("socket listen failed");
            log_flush_all_force();
            return 1;
        }
    }

    if (cfg_enable_udp) {
        udp_listen_fd = socket(((struct sockaddr*)&local_bind_addr)->sa_family, SOCK_DGRAM, 0);
        if (udp_listen_fd < 0) { log_enqueue("socket listen failed"); log_flush_all_force(); return 1; }
        set_udp_socket_options(udp_listen_fd);
        set_common_socket_options(udp_listen_fd);
        if (set_nonblock(udp_listen_fd) != 0) { log_enqueue("socket listen failed"); log_flush_all_force(); return 1; }
        if (bind(udp_listen_fd, (struct sockaddr*)&local_bind_addr, local_bind_addrlen) < 0) {
            log_enqueue("socket listen failed");
            log_flush_all_force();
            return 1;
        }

        struct epoll_event ev;
        ev.events = EPOLLIN; //与UDP会话一样，每轮有处理上限
        ev.data.ptr = TAG_UDP_LISTEN;
        if (epoll_ctl(epfd, EPOLL_CTL_ADD, udp_listen_fd, &ev) != 0) {
            log_enqueue("socket listen failed");
            log_flush_all_force();
            return 1;
        }
    }

    struct epoll_event events[EPOLL_EVENTS_MAX];

    ensure_stats_dir();
    write_stats_file(); //启动即写一份，面板无需等首个周期

    while (1) {
        int nfds = epoll_wait(epfd, events, EPOLL_EVENTS_MAX, 100);
        if (nfds < 0) {
            if (errno == EINTR) continue;
            perror("epoll_wait");
            return 1;
        }
        uint64_t now = mono_ms();
        log_flush_rate_limited(now);
        if (rate_refill(now)) {
            // UDP 也可能耗尽某个方向；重新检查所有 TCP 等待者。
            for (Conn *rc = conn_list; rc; rc = rc->next) {
                rc->repoll_l = rc->repoll_r = true;
                conn_watch(rc);
            }
        }

        for (int i = 0; i < nfds; i++) {
            void *tagp = events[i].data.ptr;

            //TCP连接接入，然后递给它一个已经创建好的预链接
            if (tagp == NULL) {
                while (1) {
                    struct sockaddr_storage peer_addr;
                    socklen_t peer_len = sizeof(peer_addr);
                    int cli = accept4(listen_fd, (struct sockaddr*)&peer_addr, &peer_len, SOCK_NONBLOCK);
                    if (cli < 0) {
                        if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                        break;
                    }
                    set_tcp_socket_options(cli);

                    //先生成PROXY头，失败时不占用预连接
                    uint8_t pp_hdr[PROXY_HDR_MAX];
                    size_t pp_hdr_len = 0;
                    if (cfg_proxy_protocol > 0) {
                        struct sockaddr_storage local_addr;
                        socklen_t local_len = sizeof(local_addr);
                        memset(&local_addr, 0, sizeof(local_addr));
                        if (getsockname(cli, (struct sockaddr*)&local_addr, &local_len) != 0) {
                            close(cli);
                            continue;
                        }
                        pp_hdr_len = proxy_build_header(cfg_proxy_protocol, &peer_addr, &local_addr,
                                                        pp_hdr, sizeof(pp_hdr));
                        if (pp_hdr_len == 0) {
                            log_enqueue("PROXY header build failed");
                            close(cli);
                            continue;
                        }
                    }

                    int rem = -1;
                    if (cfg_pool_size > 0) {
                        pthread_mutex_lock(&pool_mtx);
                        rem = pool_get_locked();
                        pthread_mutex_unlock(&pool_mtx);
                    }
                    bool connecting = false;
                    if (rem < 0) {//如果并发太高了，那么直接按照传统方式转发连接
                        log_enqueue("Exceeded Connections Pool, Direct Out...");

                        rem = socket(((struct sockaddr*)&remote_tcp_addr)->sa_family, SOCK_STREAM, 0);
                        if (rem < 0) { close(cli); continue; }
                        set_tcp_socket_options(rem);
                        if (set_nonblock(rem) != 0) { close(rem); close(cli); continue; }
                        int rc = connect(rem, (struct sockaddr*)&remote_tcp_addr, remote_tcp_addrlen);
                        if (rc != 0) {
                            if (errno != EINPROGRESS) {
                                close(rem);
                                close(cli);
                                continue;
                            }
                            connecting = true;
                        }
                    }

                    Conn *c = (Conn*)calloc(1, sizeof(Conn));
                    if (!c) { close(cli); close(rem); continue; }
                    c->connecting = connecting;
                    c->connect_start = now;
                    c->fd_l = cli;
                    c->fd_r = rem;
                    c->pipe_l2r[0] = c->pipe_l2r[1] = -1;
                    c->pipe_r2l[0] = c->pipe_r2l[1] = -1;
                    c->last_l2r = c->last_r2l = now;
                    c->half_close_since = 0;
                    if (pp_hdr_len > 0) {
                        memcpy(c->pp_buf, pp_hdr, pp_hdr_len);
                        c->pp_len = (uint8_t)pp_hdr_len;
                    }
                    g_conn_total++;
                    g_conns_active++;

                    if (pipe2(c->pipe_l2r, O_NONBLOCK) != 0 || pipe2(c->pipe_r2l, O_NONBLOCK) != 0) {
                        conn_close(c);
                        free(c);
                        continue;
                    }
                    grow_pipe_capacity(c->pipe_l2r);
                    grow_pipe_capacity(c->pipe_r2l);

                    //预连接已建立：立即写PROXY头（此前该连接上未写过任何字节）；
                    //直连的连接在 connect 完成后再写
                    if (!c->connecting && proxy_flush(c) < 0) {
                        log_enqueue("PROXY header write failed");
                        conn_close(c);
                        free(c);
                        continue;
                    }

                    conn_watch(c);
                    if (c->closed) {
                        free(c);
                        continue;
                    }

                    c->next = conn_list;
                    conn_list = c;
                }
                continue;
            }

            //UDP listener
            if (tagp == TAG_UDP_LISTEN) {
                udp_receive_clients(now);
                continue;
            }

            uintptr_t pv = (uintptr_t)tagp;

            //UDP assoc
            if ((pv & TAG_MASK2) == TAG_UDP_ASSOC) {
                UdpAssoc *u = (UdpAssoc*)(pv & ~TAG_MASK2);
                if (!u) continue;

                udp_receive_remote(u, now);
                continue;
            }

            //TCP conn
            Conn *c = (Conn*)(pv & ~TAG_CONN_SIDE);
            if (!c || c->closed) continue;
            bool is_remote_fd = (pv & TAG_CONN_SIDE);
            if (is_remote_fd && c->connecting) {
                if (events[i].events & (EPOLLOUT | EPOLLERR | EPOLLHUP | EPOLLRDHUP)) {//这里保险还是判断完整一点
                    int err = 0;
                    socklen_t len = sizeof(err);
                    int rc = getsockopt(c->fd_r, SOL_SOCKET, SO_ERROR, &err, &len);

                    if (rc != 0 || err != 0) {
                        log_enqueue("Connect failed");
                        conn_close(c);
                        continue;
                    }

                    // connect 成功
                    c->connecting = false;
                    if (proxy_flush(c) < 0) {
                        log_enqueue("PROXY header write failed");
                        conn_close(c);
                        continue;
                    }

                    conn_watch(c); // 切换为正常读写监听
                }
                continue;
            }

            if (events[i].events & EPOLLERR) {
                log_enqueue("Connection Error: %s",
                            is_remote_fd ? "Remote" : "Local");
                conn_close(c);
                continue;
            }
            if (c->connecting) continue; //连接成功之前不向远端搬运数据
            if (c->pp_off < c->pp_len) {//PROXY头写完之前不搬运任何数据
                int pr = proxy_flush(c);
                if (pr < 0) {
                    log_enqueue("PROXY header write failed");
                    conn_close(c);
                    continue;
                }
                if (pr == 0) {
                    conn_watch(c);
                    continue;
                }
            }
            //EPOLLRDHUP/EPOLLHUP不再立即关闭，留给pump处理EOF和半关闭

            pump_status_t st1 = PUMP_OK, st2 = PUMP_OK;

            if (!c->eof_l2r) {
                g_pump_tokens = &g_tokens_up;
                g_pump_bytes = &g_bytes_up;
                st1 = pump(c->fd_l, c->fd_r, c->pipe_l2r[1], c->pipe_l2r[0],
                           &c->len_l2r, now, &c->last_l2r);
                if (st1 == PUMP_ERR) {
                    log_enqueue("Connection Error: Local->Remote");
                    conn_close(c);
                    continue;
                }
                if (st1 == PUMP_EOF) {
                    c->eof_l2r = true;
                    if (!c->eof_r2l && c->half_close_since == 0) c->half_close_since = now;
                    else if (c->eof_r2l) c->half_close_since = 0;
                    log_enqueue("EOF: Local->Remote");
                }
            } else if (c->len_l2r > 0) {
                //方向已EOF但pipe中仍有残留数据，继续刷到目标
                bool drain_err = false;
                while (c->len_l2r > 0) {
                    ssize_t n = splice(c->pipe_l2r[0], NULL, c->fd_r, NULL,
                                       c->len_l2r,
                                       SPLICE_F_MOVE | SPLICE_F_NONBLOCK);
                    if (n > 0) { c->len_l2r -= (size_t)n; c->last_l2r = now; }
                    else {
                        if (n < 0 && errno != EAGAIN) drain_err = true;
                        break;
                    }
                }
                if (drain_err) { conn_close(c); continue; }
            }

            if (c->eof_l2r && c->len_l2r == 0 && !c->shut_wr_r && c->fd_r >= 0) {
                shutdown(c->fd_r, SHUT_WR);
                c->shut_wr_r = true;
            }

            if (!c->eof_r2l) {
                g_pump_tokens = &g_tokens_down;
                g_pump_bytes = &g_bytes_down;
                st2 = pump(c->fd_r, c->fd_l, c->pipe_r2l[1], c->pipe_r2l[0],
                           &c->len_r2l, now, &c->last_r2l);
                if (st2 == PUMP_ERR) {
                    log_enqueue("Connection Error: Remote->Local");
                    conn_close(c);
                    continue;
                }
                if (st2 == PUMP_EOF) {
                    c->eof_r2l = true;
                    if (!c->eof_l2r && c->half_close_since == 0) c->half_close_since = now;
                    else if (c->eof_l2r) c->half_close_since = 0;
                    log_enqueue("EOF: Remote->Local");
                }
            } else if (c->len_r2l > 0) {
                bool drain_err = false;
                while (c->len_r2l > 0) {
                    ssize_t n = splice(c->pipe_r2l[0], NULL, c->fd_l, NULL,
                                       c->len_r2l,
                                       SPLICE_F_MOVE | SPLICE_F_NONBLOCK);
                    if (n > 0) { c->len_r2l -= (size_t)n; c->last_r2l = now; }
                    else {
                        if (n < 0 && errno != EAGAIN) drain_err = true;
                        break;
                    }
                }
                if (drain_err) { conn_close(c); continue; }
            }

            if (c->eof_r2l && c->len_r2l == 0 && !c->shut_wr_l && c->fd_l >= 0) {
                shutdown(c->fd_l, SHUT_WR);
                c->shut_wr_l = true;
            }

            //双向都EOF且pipe已清空，完全关闭连接
            if (c->eof_l2r && c->eof_r2l && c->len_l2r == 0 && c->len_r2l == 0) {
                log_enqueue("Connection Fully Closed");
                conn_close(c);
                continue;
            }

            c->repoll_l = (st1 == PUMP_MORE);
            c->repoll_r = (st2 == PUMP_MORE);
            conn_watch(c);
        }

        //每秒清理僵尸连接和半连接
        static uint64_t last_clean = 0;
        if (now - last_clean > 1000) {
            last_clean = now;

            Conn *prev = NULL, *cur = conn_list;
            while (cur) {
                Conn *next = cur->next;

                uint64_t last_any = (cur->last_l2r > cur->last_r2l) ? cur->last_l2r : cur->last_r2l;
                bool timeout = (!cur->connecting) &&
                            (now - last_any > (uint64_t)cfg_idle_timeout * 1000ULL);
                bool half_close_timeout = (cur->eof_l2r != cur->eof_r2l) &&
                            cur->half_close_since > 0 &&
                            (now - cur->half_close_since > (uint64_t)cfg_half_close_timeout * 1000ULL);
                if (cur->connecting &&
                    now - cur->connect_start > (uint64_t)cfg_connect_timeout * 1000ULL) {
                    log_enqueue("Connect timeout");
                    conn_close(cur);
                }
                if (cur->closed || timeout || half_close_timeout) {
                    if (half_close_timeout && !cur->closed) {
                        log_enqueue("Half-close timeout(%ds)", cfg_half_close_timeout);
                        conn_close(cur);
                    } else if (timeout && !cur->closed) {
                        log_enqueue("Timeout(%ds): Local->Remote", cfg_idle_timeout);
                        log_enqueue("Timeout(%ds): Remote->Local", cfg_idle_timeout);
                        conn_close(cur);
                    } else if (!cur->closed) {
                        conn_close(cur);
                    }

                    if (prev) prev->next = next;
                    else conn_list = next;

                    free(cur);
                    cur = next;
                    continue;
                }

                prev = cur;
                cur = next;
            }

            for (uint32_t i = 0; i < UDP_TABLE_SIZE; i++) {
                UdpAssoc *p = udp_tab[i];
                while (p) {
                    UdpAssoc *nxt = p->next;
                    if (now - p->last_act > (uint64_t)cfg_udp_idle_timeout * 1000ULL) {
                        udp_remove(p, i, epfd);
                    }
                    p = nxt;
                }
            }
        }

        //按配置周期写统计快照
        if (cfg_stats_interval > 0) {
            static uint64_t last_stats = 0;
            if (now - last_stats > (uint64_t)cfg_stats_interval * 1000ULL) {
                last_stats = now;
                write_stats_file();
            }
        }
    }

    return 0;
}
