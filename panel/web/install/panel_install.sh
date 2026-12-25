#!/bin/bash
# relay-panel 一键安装脚本
# 用法：bash panel_install.sh
# 主控模式环境变量：
#   PANEL_REPO          源码仓库（默认 leoch627/relay-panel）
#   PANEL_PORT          面板端口（默认 8081）
#   PANEL_ADMIN_PASSWORD 初始 admin 密码（默认自动生成）
#   PANEL_SKIP_TUNE=1   跳过 BBR + TCP 调优
#   PANEL_TUNE_PROFILE  调优档位 conservative|standard|aggressive（默认按内存自动选择）
# 被控节点模式环境变量（PANEL_SLAVE=1）：
#   PANEL_MASTER_URL    主控面板地址，如 https://master-ip:8081
#   PANEL_NODE_KEY      节点密钥（主控「节点管理」页生成）
#   PANEL_CLIENT_SHA256 主控提供的单文件客户端校验值（amd64=…,arm64=…），有它就先从主控下载，不连 GitHub
#   PANEL_TLS_FP        主控证书 SHA256 指纹（主控启用 TLS 时由节点管理页附带）
# 通用环境变量：
#   GH_PROXY            GitHub 镜像前缀；默认国内 IP 自动用 https://gh-proxy.com/，none 表示不用镜像
set -euo pipefail

PANEL_REPO="${PANEL_REPO:-leoch627/relay-panel}"
PANEL_PORT="${PANEL_PORT:-8081}"
PANEL_SLAVE="${PANEL_SLAVE:-0}"
PANEL_MASTER_URL="${PANEL_MASTER_URL:-}"
PANEL_NODE_KEY="${PANEL_NODE_KEY:-}"
PANEL_TLS="${PANEL_TLS:-1}"
PANEL_TLS_FP="${PANEL_TLS_FP:-}"
PANEL_BIN=/usr/local/bin/relay-panel
TCPPool_BIN=/root/tcp_pool
RELAY_PARSER=/usr/local/bin/tcp-pool-parse
STATE_DIR=/etc/relay-panel
CONF_DIR=/etc/tcp_pool
TUNE_SYSCTL=/etc/sysctl.d/99-custom-network-tuning.conf
TCPPOOL_UPDATED=0
TCPPOOL_ACTIVE_UNITS=()

if [ "$PANEL_SLAVE" = "1" ]; then
    [ -n "$PANEL_MASTER_URL" ] && [ -n "$PANEL_NODE_KEY" ] || {
        echo "被控模式需要 PANEL_MASTER_URL 和 PANEL_NODE_KEY（在主控「节点管理」页生成）" >&2
        exit 1
    }
    echo "=========================================="
    echo " relay-panel 被控节点安装（主控: $PANEL_MASTER_URL）"
    echo "=========================================="
else
    echo "=========================================="
    echo " relay-panel 一键安装（多用户 TCP/UDP 转发面板 · 主控）"
    echo "=========================================="
fi

[ "$(id -u)" -eq 0 ] || { echo "请使用 root 运行：sudo bash panel_install.sh"; exit 1; }

# systemd 只在需要时强制（被控端支持直跑/OpenRC 模式，可无 systemd）
if [ "$PANEL_SLAVE" != "1" ]; then
    command -v systemctl >/dev/null 2>&1 || { echo "错误：主控需要 systemd；被控节点支持无 systemd 环境（PANEL_SLAVE=1）"; exit 1; }
fi

# ---------- 依赖（编译路径才需要；单文件客户端快路径可跳过） ----------
APT_UPDATED=0
install_build_deps() {
    command -v apt >/dev/null 2>&1 || return 0
    local need=()
    for pkg in gcc make curl ca-certificates; do
        command -v "$pkg" >/dev/null 2>&1 || dpkg -s "$pkg" >/dev/null 2>&1 || need+=("$pkg")
    done
    if [ "${#need[@]}" -gt 0 ]; then
        [ "$APT_UPDATED" -eq 0 ] && { apt update; APT_UPDATED=1; }
        apt install -y "${need[@]}"
    fi
    dpkg -s build-essential >/dev/null 2>&1 || apt install -y build-essential
}

# ---------- 架构 ----------
ARCH=""
case "$(uname -m)" in
    x86_64|amd64)  ARCH="amd64" ;;
    aarch64|arm64) ARCH="arm64" ;;
    armv7l|armv7*)  ARCH="armv7" ;;
    *) echo "不支持的架构: $(uname -m)"; exit 1 ;;
esac
echo "架构: linux-$ARCH"

# ---------- GitHub 下载（国内 IP 自动走镜像） ----------
# 国内：先镜像后直连；海外：只直连；查不到归属地：先直连后镜像。
# GH_PROXY=https://前缀/ 指定镜像，GH_PROXY=none 关闭镜像。
GH_MIRRORS=(https://gh-proxy.com/ https://ghproxy.net/)   # 依次尝试
GH_ROUTES=()
GH_COUNTRY=""
# 本机出口 IP 的国家代码，查不到时为 unknown
gh_country() {
    if [ -z "$GH_COUNTRY" ]; then
        GH_COUNTRY="$(curl -fsS -m 4 https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | sed -n 's/^loc=\([A-Z][A-Z]\).*/\1/p' || true)"
        [ -n "$GH_COUNTRY" ] || GH_COUNTRY="$(curl -fsS -m 4 https://ipinfo.io/country 2>/dev/null | sed -n 's/^\([A-Z][A-Z]\)[[:space:]]*$/\1/p' || true)"
        [ -n "$GH_COUNTRY" ] || GH_COUNTRY=unknown
    fi
}

# 按尝试顺序设置 GH_ROUTES：direct 或镜像前缀
gh_routes() {
    [ "${#GH_ROUTES[@]}" -eq 0 ] || return 0
    case "${GH_PROXY:-}" in
        none) GH_ROUTES=(direct); return 0 ;;
        ?*)   GH_ROUTES=("${GH_PROXY%/}/" direct); return 0 ;;
    esac
    gh_country
    case "$GH_COUNTRY" in
        CN)      GH_ROUTES=("${GH_MIRRORS[@]}" direct); echo "检测到国内 IP，GitHub 下载走镜像 ${GH_MIRRORS[0]}" >&2 ;;
        unknown) GH_ROUTES=(direct "${GH_MIRRORS[@]}") ;;
        *)       GH_ROUTES=(direct) ;;
    esac
}

# 克隆 GitHub 仓库：gh_clone owner/repo 目录 [git 参数...]
# 镜像拿到的代码用 GitHub API 返回的提交号核对，对不上就丢弃。
gh_clone() {
    local repo="$1" dst="$2" ref=HEAD route url want got
    shift 2
    [ "${1:-}" != "--branch" ] || ref="$2"
    gh_routes
    for route in "${GH_ROUTES[@]}"; do
        url="https://github.com/${repo}.git"
        [ "$route" = direct ] || url="$route$url"
        find "$dst" -mindepth 1 -delete 2>/dev/null || true
        if ! GIT_TERMINAL_PROMPT=0 git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=30 clone --depth 1 "$@" "$url" "$dst" >&2; then
            echo "克隆失败: $url" >&2
            continue
        fi
        [ "$route" != direct ] || return 0
        got="$(git -C "$dst" rev-parse HEAD)"
        want="$(curl -fsS -m 15 -H 'Accept: application/vnd.github.sha' "https://api.github.com/repos/${repo}/commits/${ref}" 2>/dev/null || true)"
        if [[ ! "$want" =~ ^[0-9a-f]{40}$ ]]; then
            echo "警告：连不上 GitHub API，无法核对镜像代码是否被篡改（提交 $got），继续安装。" >&2
            return 0
        fi
        [ "$got" != "$want" ] || return 0
        echo "镜像代码与 GitHub 不一致（镜像 $got，GitHub $want），已丢弃。" >&2
    done
    find "$dst" -mindepth 1 -delete 2>/dev/null || true
    return 1
}

# 发行包的 SHA256：只信直连的 SHA256SUMS 或 GitHub API，绝不从镜像取
gh_asset_sha256() {
    local repo="$1" asset="$2" sum
    sum="$(curl -fsSL --connect-timeout 10 -m 30 "https://github.com/${repo}/releases/latest/download/SHA256SUMS" 2>/dev/null |
        awk -v f="$asset" '($2 == f || $2 == "*" f) { print $1; exit }' || true)"
    if [[ ! "$sum" =~ ^[0-9a-f]{64}$ ]]; then
        sum="$(curl -fsS -m 30 "https://api.github.com/repos/${repo}/releases/latest" 2>/dev/null | tr ',' '\n' |
            awk -v f="\"$asset\"" -F': *' '/^[[:space:]{]*"name":/ { hit = ($2 == f) }
                hit && /^[[:space:]]*"digest":/ { gsub(/.*sha256:|".*$/, ""); print; exit }' || true)"
    fi
    [[ "$sum" =~ ^[0-9a-f]{64}$ ]] || return 1
    printf '%s' "$sum"
}

# ---------- 源码（按需获取：主控立即克隆；被控端单文件快路径成功则完全不需要源码） ----------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR=""
CLONED=0
cleanup_src() { if [ "$CLONED" -eq 1 ] && [ -n "$SRC_DIR" ]; then rm -rf "$SRC_DIR"; fi; }
trap cleanup_src EXIT

get_source() {
    [ -n "$SRC_DIR" ] && return 0
    if [ -f "$SCRIPT_DIR/panel/main.go" ] && [ -f "$SCRIPT_DIR/tcp_pool.c" ]; then
        SRC_DIR="$SCRIPT_DIR"   # 从仓库目录直接安装，不做清理
        echo "使用本地源码目录: $SRC_DIR"
        return 0
    fi
    command -v git >/dev/null 2>&1 || {
        command -v apt >/dev/null 2>&1 && { apt update; apt install -y git ca-certificates; }
    }
    SRC_DIR="$(mktemp -d /tmp/relay-panel-src.XXXXXX)"
    CLONED=1
    echo "克隆仓库 $PANEL_REPO ..."
    gh_clone "$PANEL_REPO" "$SRC_DIR" || { echo "错误：无法从 GitHub 获取源码" >&2; return 1; }
}

if [ "$PANEL_SLAVE" != "1" ]; then
    get_source   # 主控需要源码编译 tcp_pool
fi

# ---------- 安装底层 tcp_pool ----------
# 面板需要 UDP 双向限速与 PROXY protocol 特性，安装时以 --version 输出确认；
# 已装、新编译和预编译回退的内核都必须同时具备，否则重装后 PROXY 规则仍会被拒绝。
tcp_pool_has_features() {
    local out
    out="$("$1" --version 2>/dev/null || true)"
    grep -q "udp_rate_limit" <<< "$out" && grep -q "proxy_protocol" <<< "$out"
}

install_binary_atomic() {
    local source="$1" destination="$2" tmp
    tmp="$(mktemp "${destination}.install.XXXXXX")" || return 1
    if ! install -m 755 "$source" "$tmp" || ! mv -f "$tmp" "$destination"; then
        rm -f "$tmp"
        return 1
    fi
}

snapshot_running_tcp_pool_units() {
    # 被控端由 agent 持久化内核指纹并按主控最新状态重启，包含单文件安装路径。
    [ "$PANEL_SLAVE" != "1" ] || return 0
    local units unit rest
    units="$(systemctl list-units --type=service --state=running --no-legend --no-pager --plain 'tcp-pool@*.service')" || {
        echo "错误：无法获取正在运行的转发实例，已取消内核升级。" >&2
        return 1
    }
    TCPPOOL_ACTIVE_UNITS=()
    while read -r unit rest; do
        case "$unit" in
            tcp-pool@.service) ;;
            tcp-pool@*.service) TCPPOOL_ACTIVE_UNITS+=("$unit") ;;
        esac
    done <<< "$units"
}

restart_updated_tcp_pool_units() {
    [ "$PANEL_SLAVE" != "1" ] && [ "$TCPPOOL_UPDATED" = "1" ] || return 0
    [ "${#TCPPOOL_ACTIVE_UNITS[@]}" -gt 0 ] || return 0
    echo "正在刷新 ${#TCPPOOL_ACTIVE_UNITS[@]} 个原有转发实例的内核..."
    # try-restart 不会重新启动升级期间被用户或流量配额停止的实例。
    systemctl try-restart "${TCPPOOL_ACTIVE_UNITS[@]}"
}

install_tcp_pool() {
    snapshot_running_tcp_pool_units
    install_build_deps   #编译路径才装 gcc/build-essential
    echo "编译转发核心 tcp_pool ..."
    local tmp
    tmp="$(mktemp "${TCPPool_BIN}.build.XXXXXX")"
    if gcc -O2 -pthread -o "$tmp" "$SRC_DIR/tcp_pool.c"; then
        chmod +x "$tmp"
        if tcp_pool_has_features "$tmp"; then
            mv -f "$tmp" "$TCPPool_BIN"
            TCPPOOL_UPDATED=1
            echo "tcp_pool 编译完成（含协议开关特性）"
            return 0
        fi
    fi
    rm -f "$tmp"

    # 编译失败或无特性时回退到仓库预编译二进制
    local prebuilt="$SRC_DIR/dist/tcp_pool-linux-$ARCH"
    if [ -f "$prebuilt" ] && tcp_pool_has_features "$prebuilt"; then
        install_binary_atomic "$prebuilt" "$TCPPool_BIN"
        TCPPOOL_UPDATED=1
        echo "tcp_pool 使用预编译二进制: linux-$ARCH"
        return 0
    fi
    echo "错误：tcp_pool 安装失败（编译失败且无可用预编译包）" >&2
    return 1
}

# 刷新已安装的原版 relay CLI 解析器：面板写入的 relays.conf 镜像可能含新配置项（如 PROXY_PROTOCOL），
# 旧解析器会先删除实例配置再因未知键中止。仅在已安装 CLI 时更新，解析器取自同一份源码的 install.sh。
refresh_relay_parser() {
    local src="$SRC_DIR/install.sh" tmp
    [ -f "$RELAY_PARSER" ] && [ -f "$src" ] || return 0
    tmp="$(mktemp "${RELAY_PARSER}.install.XXXXXX")" || return 1
    if sed -n "/^cat > \/usr\/local\/bin\/tcp-pool-parse <<'EOF'\$/,/^EOF\$/p" "$src" | sed '1d;$d' > "$tmp" &&
       grep -q 'PROXY_PROTOCOL' "$tmp" && bash -n "$tmp" &&
       chmod 755 "$tmp" && mv -f "$tmp" "$RELAY_PARSER"; then
        echo "已刷新 relay CLI 配置解析器"
        return 0
    fi
    rm -f "$tmp"
    echo "警告：无法刷新 relay CLI 配置解析器 $RELAY_PARSER" >&2
    return 1
}

# Build from current source when possible; otherwise only accept matching source manifests.
install_panel_bin() {
    if command -v go >/dev/null 2>&1; then
        local tmp
        tmp="$(mktemp "${PANEL_BIN}.build.XXXXXX")"
        if (cd "$SRC_DIR/panel" && go build -trimpath -o "$tmp" .); then
            chmod 755 "$tmp"
            mv -f "$tmp" "$PANEL_BIN"
            return 0
        fi
        rm -f "$tmp"
        echo "源码构建失败，尝试校验预编译面板。" >&2
    fi
    local prebuilt="$SRC_DIR/dist/relay-panel-linux-$ARCH"
    if command -v sha256sum >/dev/null 2>&1 &&
       [ -f "$SRC_DIR/dist/panel-sources.sha256" ] &&
       [ -f "$prebuilt.sha256" ] &&
       (cd "$SRC_DIR" && sha256sum -c dist/panel-sources.sha256 >/dev/null 2>&1 &&
        sha256sum -c "dist/relay-panel-linux-$ARCH.sha256" >/dev/null 2>&1) &&
       "$prebuilt" -version 2>/dev/null | grep -q '^relay-panel v[0-9]'; then
        install_binary_atomic "$prebuilt" "$PANEL_BIN"
        echo "面板二进制已校验，与当前源码一致。"
        return 0
    fi
    echo "错误：预编译面板与源码不匹配；请安装 Go 1.24+ 后重试，或使用与此源码匹配的发行包。" >&2
    return 1
}

if [ "$PANEL_SLAVE" = "1" ]; then
    # ---------- 被控端快路径：优先单文件客户端（免 gcc / 免编译） ----------
    # 单文件客户端：GitHub Releases 预编译（Go 静态 + 内嵌 musl tcp_pool，Alpine 可用）
    # 主控直接提供客户端：校验值随安装命令给出，命令来自已登录的面板，因此自签证书时可以跳过证书校验
    install_client_from_master() {
        local sum tmp opts=()
        sum="$(printf '%s' "${PANEL_CLIENT_SHA256:-}" | tr ',' '\n' | sed -n "s/^${ARCH}=//p")"
        [[ "$sum" =~ ^[0-9a-f]{64}$ ]] && command -v curl >/dev/null 2>&1 || return 1
        [ -z "$PANEL_TLS_FP" ] || opts=(-k)
        echo "从主控下载单文件客户端: ${PANEL_MASTER_URL%/}/install/client/$ARCH"
        tmp="$(mktemp "${PANEL_BIN}.download.XXXXXX")"
        if ! curl -fsSL ${opts[@]+"${opts[@]}"} --connect-timeout 10 --speed-limit 1000 --speed-time 30 -o "$tmp" "${PANEL_MASTER_URL%/}/install/client/$ARCH"; then
            echo "从主控下载失败，改用 GitHub。"
        elif [ "$(sha256sum "$tmp" | awk '{print $1}')" != "$sum" ]; then
            echo "主控下载的客户端 SHA256 校验失败，已丢弃，改用 GitHub。"
        elif chmod +x "$tmp" && "$tmp" -version 2>/dev/null | grep -q '^relay-panel v[0-9]'; then
            mv -f "$tmp" "$PANEL_BIN"
            echo "单文件客户端就绪（由主控提供，未使用 GitHub）。"
            return 0
        fi
        rm -f "$tmp"
        return 1
    }

    install_client_prebuilt() {
        local asset="relay-panel-client-linux-${ARCH}" route url tmp sum="" routes
        command -v curl >/dev/null 2>&1 || return 1
        if [ -n "${PANEL_CLIENT_URL:-}" ]; then
            routes=(custom)
        else
            gh_routes
            routes=("${GH_ROUTES[@]}")
            sum="$(gh_asset_sha256 "$PANEL_REPO" "$asset" || true)"
        fi
        for route in "${routes[@]}"; do
            url="https://github.com/${PANEL_REPO}/releases/latest/download/${asset}"
            case "$route" in
                custom) url="$PANEL_CLIENT_URL" ;;
                direct) ;;
                *)  [ -n "$sum" ] || { echo "拿不到 GitHub 的校验值，不使用镜像下载的程序。"; continue; }
                    url="$route$url" ;;
            esac
            echo "尝试下载单文件客户端: $url"
            tmp="$(mktemp "${PANEL_BIN}.download.XXXXXX")"
            if ! curl -fsSL --connect-timeout 10 --speed-limit 1000 --speed-time 30 -o "$tmp" "$url"; then
                echo "下载失败。"
            elif [ -n "$sum" ] && [ "$(sha256sum "$tmp" | awk '{print $1}')" != "$sum" ]; then
                echo "SHA256 校验失败，已丢弃: $url"
            elif chmod +x "$tmp" && "$tmp" -version 2>/dev/null | grep -q '^relay-panel v[0-9]'; then
                mv -f "$tmp" "$PANEL_BIN"
                echo "单文件客户端就绪（内嵌 musl tcp_pool，免编译）。"
                return 0
            else
                echo "客户端无法运行。"
            fi
            rm -f "$tmp"
        done
        echo "没有可用的单文件客户端，回退源码安装。"
        return 1
    }

    if install_client_from_master || install_client_prebuilt; then
        CLIENT_SINGLE_FILE=1
    else
        CLIENT_SINGLE_FILE=0
        get_source   #快路径失败，回退源码安装
        if [ -x "$TCPPool_BIN" ] && tcp_pool_has_features "$TCPPool_BIN"; then
            echo "tcp_pool 已是新版，跳过编译"
        else
            install_tcp_pool
        fi

        install_panel_bin
        refresh_relay_parser || true   # 失败时面板会在镜像中省略旧解析器不认识的键
    fi
else
    # ---------- 主控 ----------
    if [ -x "$TCPPool_BIN" ] && tcp_pool_has_features "$TCPPool_BIN"; then
        echo "tcp_pool 已是新版，跳过编译"
    else
        install_tcp_pool
    fi

    install_panel_bin
    refresh_relay_parser || true   # 失败时面板会在镜像中省略旧解析器不认识的键
fi

# ---------- 配置目录 ----------
mkdir -p "$STATE_DIR" "$CONF_DIR"
chmod 700 "$STATE_DIR"

# ---------- systemd ----------
if command -v systemctl >/dev/null 2>&1; then
cat > /etc/systemd/system/tcp-pool@.service <<'EOF'
[Unit]
Description=High Performance TCP Connection Pool (C Version)
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=/root/tcp_pool
EnvironmentFile=/etc/tcp_pool/%i.conf

Nice=-10
LimitNOFILE=1048576

Restart=always
RestartSec=3
User=root
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF
fi

if [ "$PANEL_SLAVE" = "1" ]; then
    FP_ARG=""
    [ -n "$PANEL_TLS_FP" ] && FP_ARG="-tls-fingerprint $PANEL_TLS_FP"

    if ! command -v systemctl >/dev/null 2>&1; then
        # 无 systemd（Alpine/OpenRC 等）：让单文件客户端自安装（自动检测 init 系统）
        echo "未检测到 systemd，使用客户端自安装（OpenRC/直跑）..."
        "$PANEL_BIN" -slave -master "$PANEL_MASTER_URL" -node-key "$PANEL_NODE_KEY" $FP_ARG -self-install
        echo "被控节点安装完成（非 systemd 模式）。"
        echo "日志：tail -f /var/log/relay-panel/*.log"
        exit 0
    fi

    cat > /etc/systemd/system/relay-panel-slave.service <<EOF
[Unit]
Description=Relay Panel Slave Node Agent
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=$PANEL_BIN -slave -master $PANEL_MASTER_URL -node-key $PANEL_NODE_KEY $FP_ARG
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable relay-panel-slave
    systemctl restart relay-panel-slave
    sleep 1
    systemctl is-active relay-panel-slave >/dev/null || { journalctl -u relay-panel-slave -n 30 --no-pager; exit 1; }
else
    if [ ! -f "$STATE_DIR/panel.env" ]; then
        cat > "$STATE_DIR/panel.env" <<EOF
# relay-panel 环境变量（仅首次创建管理员时读取密码）
PANEL_ADDR=:${PANEL_PORT}
PANEL_ADMIN_PASSWORD=${PANEL_ADMIN_PASSWORD:-}
# TLS：1=自动自签并启用（节点管理页会展示指纹）；0=明文 HTTP
PANEL_TLS=${PANEL_TLS}
EOF
        chmod 600 "$STATE_DIR/panel.env"
    else
        sed -i "s/^PANEL_ADDR=.*/PANEL_ADDR=:${PANEL_PORT}/" "$STATE_DIR/panel.env"
        sed -i "s/^PANEL_TLS=.*/PANEL_TLS=${PANEL_TLS}/" "$STATE_DIR/panel.env"
    fi

    cat > /etc/systemd/system/relay-panel.service <<EOF
[Unit]
Description=Relay Panel Web UI
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=$PANEL_BIN
EnvironmentFile=-$STATE_DIR/panel.env
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

    systemctl daemon-reload
    systemctl enable relay-panel
    systemctl restart relay-panel
    sleep 1
    systemctl is-active relay-panel >/dev/null || { journalctl -u relay-panel -n 30 --no-pager; exit 1; }
fi

restart_updated_tcp_pool_units

# ---------- BBR + TCP 自动调优 ----------
if [ "${PANEL_SKIP_TUNE:-0}" != "1" ]; then
    PROFILE="${PANEL_TUNE_PROFILE:-}"
    if [ -z "$PROFILE" ]; then
        MEM_KB="$(awk '/MemTotal/{print $2}' /proc/meminfo 2>/dev/null || echo 0)"
        if [ "$MEM_KB" -lt 900000 ]; then
            PROFILE="conservative"
        else
            PROFILE="standard"
        fi
    fi

    echo "应用 TCP 调优（$PROFILE）并开启 BBR ..."

    # BBR
    if ! grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control 2>/dev/null; then
        modprobe tcp_bbr 2>/dev/null || true
    fi
    mkdir -p /etc/modules-load.d
    echo "tcp_bbr" > /etc/modules-load.d/tcp-bbr.conf

    CC="cubic"
    if grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control 2>/dev/null; then
        CC="bbr"
        echo "BBR 可用，已选择 bbr。"
    else
        echo "警告：当前内核不支持 BBR，回退 cubic（内核 >= 4.9 才内置 BBR）。"
    fi

    if [ "$PROFILE" = "conservative" ]; then
        cat > "$TUNE_SYSCTL" <<EOF
# relay-panel TCP 调优 (conservative / 保守)
net.ipv4.tcp_congestion_control = $CC
net.core.default_qdisc = fq
net.core.somaxconn = 16384
net.ipv4.tcp_max_syn_backlog = 16384
net.core.netdev_max_backlog = 16384
net.core.rmem_max = 33554432
net.core.wmem_max = 33554432
net.core.rmem_default = 262144
net.core.wmem_default = 262144
net.ipv4.tcp_rmem = 4096 262144 33554432
net.ipv4.tcp_wmem = 4096 262144 33554432
net.ipv4.tcp_fastopen = 3
net.ipv4.tcp_fin_timeout = 15
net.ipv4.tcp_mtu_probing = 1
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_no_metrics_save = 1
net.ipv4.tcp_retries2 = 8
net.ipv4.tcp_syncookies = 1
net.ipv4.ip_local_port_range = 1024 65535
EOF
    elif [ "$PROFILE" = "aggressive" ]; then
        cat > "$TUNE_SYSCTL" <<EOF
# relay-panel TCP 调优 (aggressive / 激进)
net.ipv4.tcp_congestion_control = $CC
net.core.default_qdisc = fq
net.core.somaxconn = 262144
net.ipv4.tcp_max_syn_backlog = 262144
net.core.netdev_max_backlog = 500000
net.core.rmem_max = 268435456
net.core.wmem_max = 268435456
net.core.rmem_default = 4194304
net.core.wmem_default = 4194304
net.ipv4.tcp_rmem = 4096 4194304 268435456
net.ipv4.tcp_wmem = 4096 4194304 268435456
net.ipv4.udp_rmem_min = 16384
net.ipv4.udp_wmem_min = 16384
net.ipv4.tcp_fastopen = 3
net.ipv4.tcp_fin_timeout = 10
net.ipv4.tcp_mtu_probing = 2
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_no_metrics_save = 1
net.ipv4.tcp_retries2 = 8
net.ipv4.tcp_timestamps = 1
net.ipv4.tcp_sack = 1
net.ipv4.tcp_syncookies = 1
net.ipv4.ip_local_port_range = 1024 65535
net.ipv4.tcp_keepalive_time = 300
net.ipv4.tcp_keepalive_intvl = 15
net.ipv4.tcp_keepalive_probes = 2
net.ipv4.tcp_notsent_lowat = 131072
EOF
    else
        cat > "$TUNE_SYSCTL" <<EOF
# relay-panel TCP 调优 (standard / 标准)
net.ipv4.tcp_congestion_control = $CC
net.core.default_qdisc = fq
net.ipv4.tcp_fastopen = 3
net.core.somaxconn = 65535
net.ipv4.tcp_max_syn_backlog = 65535
net.core.netdev_max_backlog = 250000
net.core.rmem_max = 134217728
net.core.wmem_max = 134217728
net.core.rmem_default = 1048576
net.core.wmem_default = 1048576
net.ipv4.tcp_rmem = 4096 1048576 134217728
net.ipv4.tcp_wmem = 4096 1048576 134217728
net.ipv4.udp_rmem_min = 8192
net.ipv4.udp_wmem_min = 8192
net.ipv4.tcp_fin_timeout = 10
net.ipv4.tcp_mtu_probing = 1
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_no_metrics_save = 1
net.ipv4.tcp_retries2 = 8
net.ipv4.tcp_timestamps = 1
net.ipv4.tcp_sack = 1
net.ipv4.tcp_syncookies = 1
net.ipv4.ip_local_port_range = 1024 65535
net.ipv4.tcp_keepalive_time = 300
net.ipv4.tcp_keepalive_intvl = 15
net.ipv4.tcp_keepalive_probes = 2
EOF
    fi

    sysctl --system >/dev/null 2>&1 || echo "警告：sysctl --system 有报错，可手动检查 $TUNE_SYSCTL"
    echo "调优完成：$(sysctl -n net.ipv4.tcp_congestion_control) / $(sysctl -n net.core.default_qdisc)"
else
    echo "已跳过 BBR + TCP 调优（PANEL_SKIP_TUNE=1）"
fi

# ---------- 输出 ----------
if [ "$PANEL_SLAVE" = "1" ]; then
    echo ""
    echo "=========================================="
    echo " 被控节点安装完成！"
    echo "=========================================="
    echo "主控地址 : $PANEL_MASTER_URL"
    echo "服务状态 : $(systemctl is-active relay-panel-slave)"
    echo "节点会在数秒内上线（主控「节点管理」页可见）。"
    echo "日志     : journalctl -u relay-panel-slave -f"
    echo "防火墙放行各转发监听端口即可（节点无需额外入站管理端口）。"
    echo "=========================================="
    exit 0
fi

PANEL_HOST="$(curl -s4 -m 3 ifconfig.me 2>/dev/null || curl -s -m 3 ifconfig.me 2>/dev/null || echo 服务器IP)"
SCHEME="http"
FP=""
if [ "$PANEL_TLS" != "0" ] && [ -f "$STATE_DIR/tls/fingerprint" ]; then
    SCHEME="https"
    FP="$(cat "$STATE_DIR/tls/fingerprint")"
fi

echo ""
echo "=========================================="
echo " 安装完成！"
echo "=========================================="
echo "面板地址 : ${SCHEME}://${PANEL_HOST}:${PANEL_PORT}"
if [ -n "$FP" ]; then
    echo "TLS      : 已启用（自签证书）"
    echo "证书指纹 : $FP"
    echo "            被控机安装命令会自动携带该指纹（节点管理页复制）"
fi
echo "初始账号 : admin"
if [ -f "$STATE_DIR/initial-admin-password" ]; then
    echo "初始密码 : $(cat "$STATE_DIR/initial-admin-password" | awk '{print $NF}')"
    echo "          （来源 $STATE_DIR/initial-admin-password，登录后请修改密码并删除该文件）"
elif [ -n "${PANEL_ADMIN_PASSWORD:-}" ]; then
    echo "初始密码 : 你设置的 PANEL_ADMIN_PASSWORD"
else
    echo "初始密码 : 见 journalctl -u relay-panel | grep 初始密码"
fi
echo ""
echo "已有转发会在面板首次启动时自动从 /etc/tcp_pool/relays.conf 导入。"
echo "防火墙放行（如有 ufw）：ufw allow ${PANEL_PORT}/tcp 以及各转发监听端口"
echo "=========================================="
