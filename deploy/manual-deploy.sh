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
# 需要能以 root（或免密 sudo）SSH 登录。每台机器的旧文件备份为 *.pre-deploy。
# 规则的 PROXY protocol 默认关闭，部署本身不改变任何现有转发行为；
# 正在运行的 tcp-pool@ 实例继续使用旧内核进程，直到该规则被编辑或重启。
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dist="$repo_dir/dist"
hosts_file="${1:?用法: $0 hosts.txt [rollback]}"
action="${2:-deploy}"

remote_arch() { # 输出 amd64 / arm64 / armv7
    ssh "${ssh_opts[@]}" "$target" 'uname -m' | awk '{
        if ($1=="x86_64"||$1=="amd64") print "amd64";
        else if ($1=="aarch64"||$1=="arm64") print "arm64";
        else if ($1 ~ /^armv7/) print "armv7";
        else print "unknown" }'
}

run() { ssh "${ssh_opts[@]}" "$target" "sudo -n true 2>/dev/null && exec sudo bash -s || exec bash -s" ; }

deploy_master() {
    local arch="$1"
    local panel="$dist/relay-panel-linux-$arch" core="$dist/tcp_pool-linux-$arch-musl"
    [ -f "$core" ] || core="$dist/tcp_pool-linux-$arch"
    [ -f "$panel" ] && [ -f "$core" ] || { echo "  缺少 $arch 的主控产物" >&2; return 1; }
    scp "${scp_opts[@]}" "$panel" "$target:/tmp/relay-panel.new"
    scp "${scp_opts[@]}" "$core" "$target:/tmp/tcp_pool.new"
    run <<'EOF'
set -e
chmod 755 /tmp/relay-panel.new /tmp/tcp_pool.new
/tmp/tcp_pool.new --version | grep -q proxy_protocol || { echo "新内核无法运行"; exit 1; }
cp -p /usr/local/bin/relay-panel /usr/local/bin/relay-panel.pre-deploy
[ -f /root/tcp_pool ] && cp -p /root/tcp_pool /root/tcp_pool.pre-deploy
# mv 替换 inode，已在运行的实例不受影响
mv -f /tmp/tcp_pool.new /root/tcp_pool
mv -f /tmp/relay-panel.new /usr/local/bin/relay-panel
systemctl restart relay-panel
sleep 2
systemctl is-active relay-panel >/dev/null || { journalctl -u relay-panel -n 30 --no-pager; exit 1; }
echo "  主控已重启，内核: $(/root/tcp_pool --version)"
EOF
}

deploy_node() {
    local arch="$1" client="$dist/relay-panel-client-linux-$1"
    [ -f "$client" ] || { echo "  缺少 $arch 的节点客户端" >&2; return 1; }
    scp "${scp_opts[@]}" "$client" "$target:/tmp/relay-panel-client.new"
    run <<'EOF'
set -e
bin=/usr/local/bin/relay-panel
if [ -f /etc/systemd/system/relay-panel-slave.service ]; then
    exec_bin="$(sed -n 's/^ExecStart="\{0,1\}\([^" ]*\).*/\1/p' /etc/systemd/system/relay-panel-slave.service | head -1)"
    [ -n "$exec_bin" ] && bin="$exec_bin"
fi
[ -f "$bin" ] || { echo "  找不到节点客户端 $bin"; exit 1; }
chmod 755 /tmp/relay-panel-client.new
cp -p "$bin" "$bin.pre-deploy"
[ -f /root/tcp_pool ] && cp -p /root/tcp_pool /root/tcp_pool.pre-deploy
mv -f /tmp/relay-panel-client.new "$bin"
if command -v systemctl >/dev/null 2>&1 && [ -f /etc/systemd/system/relay-panel-slave.service ]; then
    systemctl restart relay-panel-slave
    sleep 3
    systemctl is-active relay-panel-slave >/dev/null || { journalctl -u relay-panel-slave -n 30 --no-pager; exit 1; }
else
    rc-service relay-panel-slave restart
    sleep 3
fi
# 客户端启动时发现内核缺少 proxy_protocol 会自解压内嵌版本
for _ in 1 2 3 4 5; do /root/tcp_pool --version 2>/dev/null | grep -q proxy_protocol && break; sleep 2; done
echo "  节点内核: $(/root/tcp_pool --version)"
/root/tcp_pool --version | grep -q proxy_protocol
EOF
}

rollback() {
    run <<'EOF'
set -e
for f in /usr/local/bin/relay-panel /root/tcp_pool $(sed -n 's/^ExecStart="\{0,1\}\([^" ]*\).*/\1/p' /etc/systemd/system/relay-panel-slave.service 2>/dev/null); do
    [ -f "$f.pre-deploy" ] && mv -f "$f.pre-deploy" "$f" && echo "  已恢复 $f"
done
systemctl restart relay-panel 2>/dev/null || true
systemctl restart relay-panel-slave 2>/dev/null || rc-service relay-panel-slave restart 2>/dev/null || true
EOF
}

failed=0
while read -r role target port _; do
    [ -z "${role:-}" ] || [ "${role:0:1}" = "#" ] && continue
    port="${port:-22}"
    ssh_opts=(-p "$port" -o BatchMode=yes -o ConnectTimeout=10)
    scp_opts=(-P "$port" -o BatchMode=yes -o ConnectTimeout=10 -q)
    echo "==> [$role] $target:$port ($action)"
    if [ "$action" = rollback ]; then
        rollback </dev/null || { echo "  回滚失败" >&2; failed=1; }
        continue
    fi
    arch="$(remote_arch </dev/null)" || { echo "  SSH 失败" >&2; failed=1; continue; }
    case "$role" in
        master) deploy_master "$arch" </dev/null || { echo "  部署失败" >&2; failed=1; } ;;
        node)   deploy_node "$arch" </dev/null || { echo "  部署失败" >&2; failed=1; } ;;
        *) echo "  未知角色 $role" >&2; failed=1 ;;
    esac
done < "$hosts_file"
exit "$failed"
