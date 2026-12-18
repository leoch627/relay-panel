#!/bin/bash
# 手动部署（CI 不可用时）：把 dist/ 里的预编译文件推到主控和被控节点。
#
# 用法：
#   deploy/manual-deploy.sh hosts.txt            # 部署
#   deploy/manual-deploy.sh hosts.txt rollback   # 回滚到上一次部署前的备份
#
# hosts.txt 每行：<角色> <ssh目标> [ssh端口]，# 开头为注释。角色为 master 或 node。
#   master root@1.2.3.4 22
#   node   root@hk1.example.com
#   node   root@5.6.7.8 2222
#
# 需要以 root（或免密 sudo）SSH 登录。旧文件备份为 *.pre-deploy。
# 规则的 PROXY protocol 默认关闭，部署本身不改变任何现有转发行为；
# 正在运行的 tcp-pool@ 实例继续使用旧内核进程，直到该规则被编辑或重启。
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dist="$repo_dir/dist"
hosts_file="${1:?用法: $0 hosts.txt [rollback]}"
action="${2:-deploy}"

# 远端以 root 执行 stdin 中的脚本，额外参数作为 $1.. 传入。
run() {
    local args="" a
    for a in "$@"; do args+=" $(printf '%q' "$a")"; done
    ssh "${ssh_opts[@]}" "$target" "if [ \"\$(id -u)\" = 0 ]; then exec bash -s --$args; else exec sudo -n bash -s --$args; fi"
}

remote_arch() {
    case "$(ssh "${ssh_opts[@]}" "$target" 'uname -m')" in
        x86_64|amd64) echo amd64 ;;
        aarch64|arm64) echo arm64 ;;
        armv7*) echo armv7 ;;
        *) echo unknown ;;
    esac
}

# 在远端建一个仅 root 可访问的临时目录，并经同一个提权通道（root 或 sudo -n）流式上传，
# 避免可预测的 /tmp 路径被其他账号替换；非 root 登录时 scp 无权写入该目录，所以不用 scp。
stage() { # stage <本地文件>... ；输出远端目录
    local dir f
    dir="$(echo 'umask 077; mktemp -d /root/.relay-deploy.XXXXXX' | run)" || return 1
    [ -n "$dir" ] || return 1
    for f in "$@"; do
        if ! ssh "${ssh_opts[@]}" "$target" "$(remote_root_cmd "umask 077; cat > $(printf '%q' "$dir/$(basename "$f")")")" < "$f"; then
            echo "rm -rf $(printf '%q' "$dir")" | run >/dev/null 2>&1 || true
            return 1
        fi
    done
    echo "$dir"
}

# 生成以 root 执行一条命令的远端命令行。
remote_root_cmd() {
    local q; q="$(printf '%q' "$1")"
    echo "if [ \"\$(id -u)\" = 0 ]; then exec bash -c $q; else exec sudo -n bash -c $q; fi"
}

# 从同一份源码的 install.sh 提取原版 relay CLI 的解析器（与 panel_install.sh 的 refresh_relay_parser 一致）。
extract_parser() {
    local out="$1"
    sed -n "/^cat > \/usr\/local\/bin\/tcp-pool-parse <<'EOF'\$/,/^EOF\$/p" "$repo_dir/install.sh" | sed '1d;$d' > "$out" &&
        grep -q PROXY_PROTOCOL "$out" && bash -n "$out"
}

deploy_master() {
    local arch="$1" panel core dir
    panel="$dist/relay-panel-linux-$arch"
    core="$dist/tcp_pool-linux-$arch"
    [ -f "$panel" ] && [ -f "$core" ] || { echo "  缺少 $arch 的主控产物" >&2; return 1; }
    local parser="$work/tcp-pool-parse"
    extract_parser "$parser" || { echo "  无法从 install.sh 提取 relay CLI 解析器" >&2; return 1; }
    dir="$(stage "$panel" "$core" "$parser")" || { echo "  上传失败" >&2; return 1; }
    run "$dir" "$(basename "$panel")" "$(basename "$core")" <<'EOF'
set -euo pipefail
dir="$1"; panel="$dir/$2"; core="$dir/$3"; parser="$dir/tcp-pool-parse"
trap 'rm -rf "$dir"' EXIT
chmod 755 "$panel" "$core" "$parser"
"$core" --version | grep -q proxy_protocol || { echo "  新内核无法运行或缺少 proxy_protocol"; exit 1; }
bash -n "$parser" && grep -q PROXY_PROTOCOL "$parser" || { echo "  解析器校验失败"; exit 1; }
cp -p /usr/local/bin/relay-panel /usr/local/bin/relay-panel.pre-deploy
[ -f /root/tcp_pool ] && cp -p /root/tcp_pool /root/tcp_pool.pre-deploy
# 装有原版 relay CLI 时刷新解析器，否则面板会拒绝本机规则开启 PROXY protocol
if [ -f /usr/local/bin/tcp-pool-parse ]; then
    cp -p /usr/local/bin/tcp-pool-parse /usr/local/bin/tcp-pool-parse.pre-deploy
    mv -f "$parser" /usr/local/bin/tcp-pool-parse
    echo "  已刷新 relay CLI 解析器"
fi
# mv 替换 inode，已在运行的实例不受影响
mv -f "$core" /root/tcp_pool
mv -f "$panel" /usr/local/bin/relay-panel
systemctl restart relay-panel
sleep 2
systemctl is-active relay-panel >/dev/null || { journalctl -u relay-panel -n 30 --no-pager; exit 1; }
echo "  主控已重启，内核: $(/root/tcp_pool --version)"
EOF
}

# 节点客户端的真实路径：自安装节点的 unit 指向 slave-launch 脚本，客户端是脚本里 exec 的第一个参数。
# 内核路径取启动参数里的 -tcpool-bin，未指定时为 /root/tcp_pool。
NODE_BIN_DETECT='
node_cmdline() {
    local unit=/etc/systemd/system/relay-panel-slave.service exe="" first=""
    if [ -f "$unit" ]; then
        exe="$(sed -n "s/^ExecStart=//p" "$unit" | head -1)"
    elif [ -f /etc/init.d/relay-panel-slave ]; then
        exe="$(sed -n "s/^command=//p" /etc/init.d/relay-panel-slave | head -1)"
    fi
    first="$(eval "set -- $exe"; printf %s "${1:-}")"
    if [ -n "$first" ] && [ "$(head -c 2 "$first" 2>/dev/null)" = "#!" ]; then
        exe="$(sed -n "s/^exec //p" "$first" | head -1)"
    fi
    printf %s "$exe"
}
node_core() {
    local cmd; cmd="$(node_cmdline)"
    eval "set -- $cmd"
    while [ $# -gt 0 ]; do
        case "$1" in
            -tcpool-bin|--tcpool-bin) printf %s "${2:-}"; return ;;
            -tcpool-bin=*|--tcpool-bin=*) printf %s "${1#*=}"; return ;;
        esac
        shift
    done
    printf %s /root/tcp_pool
}
node_bin() {
    local unit=/etc/systemd/system/relay-panel-slave.service exe=""
    if [ -f "$unit" ]; then
        exe="$(sed -n "s/^ExecStart=//p" "$unit" | head -1)"
    elif [ -f /etc/init.d/relay-panel-slave ]; then
        exe="$(sed -n "s/^command=//p" /etc/init.d/relay-panel-slave | head -1)"
    fi
    exe="$(eval "set -- $exe"; printf %s "${1:-}")"
    if [ -n "$exe" ] && [ "$(head -c 2 "$exe" 2>/dev/null)" = "#!" ]; then
        exe="$(sed -n "s/^exec //p" "$exe" | head -1)"
        exe="$(eval "set -- $exe"; printf %s "${1:-}")"
    fi
    printf %s "$exe"
}'

deploy_node() {
    local arch="$1" client core="" dir
    client="$dist/relay-panel-client-linux-$arch"
    if [ ! -f "$client" ]; then
        # 无内嵌内核的架构（armv7）：普通面板程序以 -slave 运行 + 独立静态内核
        client="$dist/relay-panel-linux-$arch"
        core="$dist/tcp_pool-linux-$arch"
        [ -f "$client" ] && [ -f "$core" ] || { echo "  缺少 $arch 的节点产物" >&2; return 1; }
        dir="$(stage "$client" "$core")" || { echo "  上传失败" >&2; return 1; }
    else
        dir="$(stage "$client")" || { echo "  上传失败" >&2; return 1; }
    fi
    { echo "$NODE_BIN_DETECT"; cat <<'EOF'
set -euo pipefail
dir="$1"; client="$dir/$2"; core="${3:+$dir/$3}"
trap 'rm -rf "$dir"' EXIT
bin="$(node_bin)"
[ -n "$bin" ] && [ -f "$bin" ] || { echo "  找不到节点客户端（$bin）"; exit 1; }
[ "$(head -c 4 "$bin" | od -An -c | tr -d ' ')" = '177ELF' ] || { echo "  $bin 不是可执行程序，拒绝覆盖"; exit 1; }
chmod 755 "$client"
if [ -n "$core" ]; then
    chmod 755 "$core"
    "$core" --version | grep -q proxy_protocol || { echo "  新内核无法运行或缺少 proxy_protocol"; exit 1; }
fi
cp -p "$bin" "$bin.pre-deploy"
core_path="$(node_core)"
[ -f "$core_path" ] && cp -p "$core_path" "$core_path.pre-deploy"
mv -f "$client" "$bin"
if [ -n "$core" ]; then mv -f "$core" "$core_path"; fi
if [ -f /etc/systemd/system/relay-panel-slave.service ]; then
    systemctl restart relay-panel-slave
    sleep 3
    systemctl is-active relay-panel-slave >/dev/null || { journalctl -u relay-panel-slave -n 30 --no-pager; exit 1; }
else
    rc-service relay-panel-slave restart
    sleep 3
fi
# 带内嵌内核的客户端启动时发现内核缺少 proxy_protocol 会自解压新版
for _ in 1 2 3 4 5; do "$core_path" --version 2>/dev/null | grep -q proxy_protocol && break; sleep 2; done
echo "  节点内核（$core_path）: $("$core_path" --version)"
"$core_path" --version | grep -q proxy_protocol
EOF
    } | run "$dir" "$(basename "$client")" "${core:+$(basename "$core")}"
}

rollback() {
    { echo "$NODE_BIN_DETECT"; cat <<'EOF'
set -u
for f in /usr/local/bin/relay-panel /usr/local/bin/tcp-pool-parse /root/tcp_pool "$(node_core)" "$(node_bin)"; do
    if [ -n "$f" ] && [ -f "$f.pre-deploy" ]; then mv -f "$f.pre-deploy" "$f" && echo "  已恢复 $f"; fi
done
if [ -f /etc/systemd/system/relay-panel.service ]; then systemctl restart relay-panel; fi
if [ -f /etc/systemd/system/relay-panel-slave.service ]; then systemctl restart relay-panel-slave
elif [ -f /etc/init.d/relay-panel-slave ]; then rc-service relay-panel-slave restart; fi
EOF
    } | run
}

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failed=0
while read -r role target port _ || [ -n "${role:-}" ]; do
    if [ -z "${role:-}" ] || [ "${role:0:1}" = "#" ]; then role=""; continue; fi
    port="${port:-22}"
    ssh_opts=(-p "$port" -o BatchMode=yes -o ConnectTimeout=10)
    echo "==> [$role] $target:$port ($action)"
    if [ "$action" = rollback ]; then
        rollback </dev/null || { echo "  回滚失败" >&2; failed=1; }
    else
        arch="$(remote_arch </dev/null)" || arch=""
        case "$arch" in
            ""|unknown) echo "  SSH 失败或不支持的架构" >&2; failed=1 ;;
            *)
                case "$role" in
                    master) deploy_master "$arch" </dev/null || { echo "  部署失败" >&2; failed=1; } ;;
                    node)   deploy_node "$arch" </dev/null || { echo "  部署失败" >&2; failed=1; } ;;
                    *) echo "  未知角色 $role" >&2; failed=1 ;;
                esac ;;
        esac
    fi
    role=""
done < "$hosts_file"
exit "$failed"
