# 转发回归测试

需要 Python 3 和 C 编译器。测试不修改已安装的转发服务。

```bash
python3 tests/test_forwarding.py
python3 tests/test_udp.py
python3 tests/test_linux.py
```

`test_forwarding.py` 提取实际的 C 转发函数，模拟 splice/epoll 系统调用，
并使用 AddressSanitizer 和 UndefinedBehaviorSanitizer 检查小管道、背压、
重复事件注册、搬运预算、信号中断、部分写入、EOF 和连接建立等行为。
这部分测试可在 macOS 或 Linux 运行。

`test_linux.py` 需要 Linux，使用真实 TCP、epoll、splice 和 `/proc` CPU 计数。
它只在测试进程内把管道容量限制为 4 KiB，分别检查双向接收端堵塞时的 CPU、
解除堵塞后的 8 MiB 数据完整性，以及半关闭后的反向响应。
测试监听回环地址的随机端口；请在负载较低的机器运行，避免 CPU 断言受干扰。

两个脚本都可接收另一份 `tcp_pool.c` 的路径，用于比较原版：

```bash
python3 tests/test_forwarding.py /path/to/original/tcp_pool.c
python3 tests/test_linux.py /path/to/original/tcp_pool.c
```

故障注入测试的部分断言约束修复后的调度行为，不能把原版的失败数量等同于独立故障数量。
GitHub Actions 会构建程序并运行上述两组测试。测试源码修复时应自行编译，
仓库 `dist/` 中的既有二进制不包含尚未重新构建的源码修改。

`test_forwarding.py` 还单独编译 PROXY 头生成函数，核对 v1/v2、IPv4/IPv6 及 IPv4-mapped 地址的字节；`test_linux.py` 用真实进程验证直连与预连接池两种路径都先写 PROXY 头再转发数据，且预连接在分配前不写任何字节（无 `::1` 时跳过 IPv6 用例）。

`test_udp.py` 在 macOS/Linux 上使用生产 UDP 处理代码和真实回环套接字，验证空数据报、大数据报、多客户端隔离、双向限速及统计；epoll 注册在此测试中被替代。`test_linux.py` 另外验证完整进程的 TCP-only、UDP-only、双协议和双向限速。

后端回归测试使用临时状态目录及 systemctl 替身，不触碰已安装服务：

```bash
go test -C panel -race ./...
```

安装器回归测试提取脚本中的安装函数，在临时目录运行并模拟 systemctl，验证原子替换、失败清理，以及升级时仅刷新仍在运行的原有实例：

```bash
python3 tests/test_panel_install.py
```

独立 relay CLI 回归测试提取 `install.sh` 内嵌的 `tcp-pool-parse` 与 `relay` 脚本，在临时目录验证：
解析器先校验全部分节再替换实例配置（后面分节出错时保留原有配置），以及 `relay modify` 只改无关字段时保留 `PROXY_PROTOCOL`：

```bash
python3 tests/test_relay_cli.py
```

`test_tunnel.py` 编译 tcp_pool 和面板，用真实进程搭出「tcp_pool → 隧道客户端 → TLS → 出口服务端 → 落地」，
验证落地收到的第一段字节就是带用户真实地址的 PROXY 头（v1/v2，直连与预连接池两种路径）、
预连接在分配前不写任何字节，以及密码错误的隧道不会连到落地。需要 Linux、C 编译器、Go 和 openssl：

```bash
python3 tests/test_tunnel.py
```
