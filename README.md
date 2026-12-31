# Relay Panel

多用户 TCP/UDP 转发面板（主从架构）。转发内核使用 [Xeloan/TCP-preconnection-relay](https://github.com/Xeloan/TCP-preconnection-relay)（TCP 预连接池 + splice 零拷贝，在此之上扩展了协议开关 / 流量统计 / 实例限速）。

## 特性

- **多用户**：管理员/普通用户两级权限，普通用户只能看到和操作自己的转发；bcrypt 密码、会话、登录防爆破锁定
- **主从架构**：主控统一下发配置，多台被控节点执行转发；节点出站轮询（正常网络下约 5 秒生效），穿透 NAT，无需开放入站管理端口
- **TLS 加密**：主控自动自签证书启用 HTTPS，节点安装命令自动携带证书 SHA256 指纹固定，防中间人
- **流量体系**：内核计数 → 规则级配额超限自动停机（本地/节点双侧执行）→ 流量统计页（趋势图 / 年度热力图 / 按转发与节点分组占比）
- **实例限速**：内核令牌桶限速（KB/s，上下行分别限制；同方向 TCP 与 UDP 共享额度）
- **TCP + UDP 独立开关**：每条转发可任选 TCP / UDP / 两者
- **一键 BBR + TCP 调优**：安装时按内存自动选档（保守/标准/激进），面板内可切换
- **被控端单文件客户端**：Go 静态二进制内嵌 musl 静态 tcp_pool，免编译；无 systemd 环境（Alpine/OpenRC）自动直跑子进程模式，崩溃自愈
- **批量添加与定期测活**：文本行批量建规则（`[标签:]端口 远端 [远端端口] [tcp|udp]`）；主控与节点双侧 TCP 探测（60s 周期），规则表与拓扑图实时显示时延/超时
- **转发拓扑**：cc-switch 风格流程图（客户端 → 中转节点 → 落地机），连线按运行/停止/探测状态着色并标注时延
- **Telegram 通知**：中转节点掉线、落地不通、规则异常停止、流量配额用完时发消息，恢复时再发一条
- **Docker**：单端口复用（页面/API/节点通信），Cloudflare/反代友好
- **前端**：React + shadcn/ui（`panel/frontend`，Node 构建，产物输出 `panel/web` 由后端 embed）

## 安装

主控（root，需 systemd）：

```bash
P=; case "$(curl -fsS -m 4 https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null || curl -fsS -m 4 https://ipinfo.io/country 2>/dev/null)" in *loc=CN*|CN) P=https://gh-proxy.com/;; esac
curl -fsSL "$P"https://raw.githubusercontent.com/leoch627/relay-panel/main/panel_install.sh -o panel_install.sh && bash panel_install.sh
```

第一行检测出口 IP，国内机器自动经 `gh-proxy.com` 镜像下载；安装脚本里的源码克隆和程序下载也一样。海外机器只直连 GitHub。`GH_PROXY=https://前缀/` 可换镜像，`GH_PROXY=none` 关闭镜像。镜像下载的程序按 GitHub 直连或 GitHub API 给出的 SHA256 校验，拿不到校验值就不用。

被控节点：主控「节点管理」页添加节点，复制给出的命令在被控机执行即可。默认从主控下载安装脚本和单文件客户端，被控机不需要连 GitHub；主控下载失败时才改用 GitHub（国内自动走镜像），再不行回退源码编译。安装窗口里可以改选「GitHub」。主控会提前从 GitHub Releases 下载同版本客户端，校验后缓存在状态目录的 `clients/`。

> 面板安装（panel_install.sh）只安装 `tcp_pool` 内核、面板二进制和两个 systemd 单元，**不安装任何 `relay` 命令**。仓库根目录的 `install.sh` 是上游内核项目的原始 CLI 安装器，仅供直接使用内核（不要面板）的场景，与面板无关。

## 升级

管理员在「系统调优」页的「版本」面板里操作：

- **检查更新**：读取本仓库 GitHub Releases 的最新发布。只在打开该页或点击按钮时访问 GitHub，没有后台定时检查。
- **升级主控**：下载与架构匹配的发行包，按同一发布里的 `SHA256SUMS` 校验，并确认其自报版本与标签一致，然后替换面板程序并原地重启（旧版本保留为 `relay-panel.bak`）。Docker 部署不支持，请拉取新镜像重建容器。
- **节点自动升级**：节点上报的版本低于主控时，主控自动下发升级到主控当前版本（不访问 GitHub、不会超过主控版本），所以升级完主控后节点会跟着自动升级。设置 `PANEL_NODE_AUTO_UPGRADE=0`（写入 `/etc/relay-panel/panel.env`）可关闭，改为手动。
- **升级节点**：主控只向节点下发版本标签，节点自行从 GitHub 下载并做同样的校验后重启代理。节点只升不降，也不接受主控给出的下载地址。systemd 节点的转发不中断；直跑模式的节点会短暂重启转发实例。

注意事项：

- 节点从 v1.2.0 起支持远程升级；更早的节点需在节点上重新执行一次安装命令。
- 主控检查更新需要能访问 `api.github.com`。国内 IP 的机器自动经 `gh-proxy.com` 下载发行包，校验值仍只从 `github.com` 或 `api.github.com` 获取；`GH_PROXY` 可指定镜像前缀，`none` 关闭。可在服务环境里设置 `HTTPS_PROXY`。`PANEL_UPDATE_REPO=owner/name` 可改用自己的仓库，`PANEL_SELF_UPDATE=0` 关闭在线升级。
- 校验清单与发行包来自同一个发布，能发现下载损坏，但不等同于签名：发布的可信度取决于仓库的发布权限。
- 主控本机的 `tcp_pool` 内核不随面板升级，仍由安装脚本更新。
- 发布方式：把 `panel/api.go` 的 `panelSemver` 改为新版本号，推送同名标签 `vX.Y.Z`，CI 会构建并上传发行包与 `SHA256SUMS`（标签与版本号不一致时构建失败），同时发布同版本的 Docker 镜像。

## Docker

```bash
docker compose up -d           # 拉取预构建镜像，http://服务器IP:8081
docker compose up -d --build   # 或者用本地源码构建
```

- **镜像**：CI 发布多架构镜像（amd64 / arm64 / armv7）到 `ghcr.io/leoch627/relay-panel`。`latest` 与 `X.Y.Z` 对应 `vX.Y.Z` 标签的发布，`edge` 跟随主分支。
- **升级**：`docker compose pull && docker compose up -d`。容器内不提供「升级主控」，但系统页仍可检查更新并升级被控节点。

- **单端口复用**：页面、面板 API、节点轮询 API 全部走同一个端口（默认 8081），不额外监听
- **反代 / Cloudflare**：镜像默认 `PANEL_TLS=0`，由反代终止 TLS；面板按 `X-Forwarded-Proto` 自动适配 Secure Cookie，访问地址（节点安装命令里的 master URL）自动跟随浏览器当前域名/协议。套 CF 时被控机安装命令**不带** `PANEL_TLS_FP`（CF 边缘证书非固定自签证书，节点用系统 CA 校验即可），CF 回源模式选 Full（接受自签源站证书）——或干脆主控保持 `PANEL_TLS=0` 走 HTTP 回源
- 裸跑直连（无反代）把 compose 里 `PANEL_TLS` 改为 `1`，面板自动生成自签证书并启用 HTTPS
- 容器内无 systemd：本机转发规则建议放到被控节点上；状态/证书在 `panel-data` 卷持久化

## 开发

```bash
# 后端（Go，内嵌前端产物）
cd panel && go build .
PANEL_TLS=0 ./relay-panel -addr :8081 -dry-run -state /tmp/relay-panel-dev/panel.json -conf-dir /tmp/relay-panel-dev/conf -admin-password dev123

# 前端（React + shadcn/ui，Vite）
cd panel/frontend && npm ci && npm run dev   # 开发模式代理 /api 到 127.0.0.1:8081
npm run build                                      # 产物输出 panel/web/
```

转发内核、systemd 模板与原版 `relay` CLI 保持兼容（`/etc/tcp_pool/relays.conf` 双向同步）。

面板第一次启动、还没有任何规则时，会导入已有的 `relays.conf`。导入前原文件会原样备份为 `relays.conf.pre-panel.bak`（已存在则追加时间戳）；备份失败时面板不导入也不启动。因监听冲突、同名、标签不合法或缺字段没能导入的规则会在启动日志里逐条列出，并写入 `relays.conf.unimported.json`，按清单里的原因改好端口、标签或地址后，可整份粘贴到规则页的“导入 JSON”。演练模式（-dry-run）同样会写备份和清单。

## UDP 转发与限额

创建规则时可选择仅 TCP、仅 UDP，或同时启用两者。UDP-only 只需填写 UDP 远端端口；TCP 和 UDP 可以使用同一监听端口，也可以分别转发到不同的远端端口。批量添加例如：

```text
dns:20053 1.1.1.1 53 udp
20054 1.1.1.1 udp
web:20443 example.com 443 both
```

第二行省略远端端口，使用监听端口 20054；没有标签时自动生成未占用的标签。导出后重新导入会保留各规则的目标节点，显式选择批量目标节点时才覆盖它。

限速 0 表示不限速。启用限速后，上下行各有独立额度，同方向 TCP 和 UDP 共用额度。UDP 保持数据报完整，超出额度的数据报直接丢弃，不等待发送；允许最多一个完整数据报的额外突发，之后等待额度补足。这适用于接受 UDP 丢包的业务。流量统计包含成功转发的 TCP 与 UDP 字节。

配额超限会停止规则，并在节点重启后保持停机。提高配额到已用量以上或取消配额可解除限制；手动“启动”会重新开始计数。普通配置编辑不会清除超限状态。配额按周期检查，允许一个检查周期内的超量。

UDP-only 的测活使用同端口 TCP 连接作为参考，不能据此证明 UDP 服务是否可用；失败会显示弱提示。实际 UDP 可用性需要使用目标协议客户端验证。

删除节点后会显示“清理中”，主控保留节点身份，等待该节点停止实例并确认清理后再移除。离线节点需重新上线完成清理；旧版节点需升级到 v1.1.0 才能确认。通过 HTTPS 代理访问时，在安装命令中选择公共证书校验；直连自签主控时选择固定源站指纹。

## 多台中转机共用一份转发配置（规则组）

新建或编辑规则时「节点」可以多选。选了多台时，面板在每台节点上各建一个实例，组成一个规则组：

- 标签按节点生成：`<标签>-n<节点ID>`（本机为 `<标签>-local`），每个实例的状态、流量和配额仍按节点分别统计。
- 编辑组里任意一条，目标地址、端口、协议、限速、配额、PROXY protocol、隧道出口、高级参数和备注会同步到全组；勾选新节点会在那台上新建实例，取消勾选会删除那台上的实例。保存前会先校验所有节点（端口冲突、内核能力等），任一台不通过则整组都不改。只改备注或分组不会重启实例；其他改动会重启运行中的实例并断开现有连接，保存前有提示。
- 启停仍按单个实例操作；删除时可以只删当前节点，也可以「删除整组」（API：`DELETE /api/rules/<tag>?group=1`）。
- API 层面：`POST /api/rules` 或 `PUT /api/rules/<tag>` 带 `node_ids` 数组即按规则组处理；不带 `node_ids` 的旧调用行为不变。只改主控，节点无需升级。

## PROXY protocol（传递用户真实 IP）

经中转后落地机看到的来源地址是中转机。规则的「PROXY protocol」选项（关闭 / v1 / v2，默认关闭）让 tcp_pool 在每条 TCP 连接开始转发前，先向落地机写入 PROXY 头：源地址为用户的 IP 和端口，目的地址为中转机接入的本地地址和端口，支持 IPv4 与 IPv6（双栈监听下的 IPv4 用户按 IPv4 发送）。预连接池里的连接在分配给用户之前不写任何字节，分配后立即写头。

- 仅 TCP：UDP 转发不发送 PROXY 头。
- 落地端需要同时开启接收，例如 v2board 节点配置 `acceptProxyProtocol`（v2node / Xray）。开启后不带头的直连会被拒绝，同一个落地入站要么全部经中转，要么都不开启；落地端未开启时启用此选项，连接会失败。
- Xray 读取 PROXY 头的超时约 10 秒，开启后预连接最长保留 8 秒（`PRECONNECT_TTL_MS` 超过 8000 时按 8000 处理）。
- 内核参数为 `PROXY_PROTOCOL=1|2`，面板写入实例配置并下发到节点，实例重启后生效。被控节点需要使用支持该特性的内核（`tcp_pool --version` 含 `proxy_protocol`）；本机或节点为旧内核时面板拒绝开启；单文件客户端会自动换用内嵌的新内核，主控本机内核需重新执行安装脚本更新（在线升级主控不更新内核）。

## TLS 隧道（gost relay+tls 兼容）

规则的「转发方式」可以选「TLS 隧道」，并指定一个出口节点（也是面板管理的被控节点，可以就是落地机本身）。链路为：

```text
用户 → 中转节点 tcp_pool → 本机隧道客户端（127.0.0.1） → TLS 加密隧道 → 出口节点 → 落地
```

- **限速、配额、统计照旧**：都由中转节点的 tcp_pool 负责，隧道只负责加密搬运。
- **真实 IP**：PROXY 头仍由中转节点的 tcp_pool 写出，在隧道里原样传到落地机，落地端 `acceptProxyProtocol` 照常拿到用户真实 IP（v1 / v2，直连和预连接池两种路径都覆盖测试）。
- **安全**：出口证书由出口节点自己生成，私钥不离开该节点，中转端固定校验证书指纹（防中间人）。每条规则有独立的随机凭据（用户名为规则标签，密码由主控派生，不出现在规则接口里），出口只允许这条凭据连到该规则的落地地址，不能被当开放代理用。
- **UDP**：隧道同时支持 UDP（gost relay 协议的 UDP over TCP：FUDP 请求，数据报加 2 字节长度前缀在 TLS 流上传输）。tcp_pool 的每个 UDP 会话对应一条隧道连接，双向空闲 3 分钟回收。出口只放行该规则的 UDP 落地端口。需要中转和出口都是 1.4.0 及以上（上报 `tls_tunnel_udp`），否则开 UDP 的隧道规则会被拒绝。UDP 经隧道走的是 TCP，丢包时会有队头阻塞，对延迟敏感的游戏流量直连通常更合适。
- **协议**：隧道里跑的是 gost v3 的 relay 协议（CONNECT + 用户名密码），所以两端都能和官方 gost 的 `relay+tls` 互通。编码格式取自 [go-gost/relay](https://github.com/go-gost/relay)（MIT），见 `panel/relayproto.go`。不需要在节点上另外下载 gost。
- **进程**：隧道是被控端二进制的 `-tunnel <配置>` 运行方式，systemd 节点上是 `relay-tunnel@c-<标签>`（中转）和 `relay-tunnel@server`（出口）单元，代理重启或升级不打断已有连接；无 systemd 时作为代理的子进程运行。出口增减规则时热加载，已有连接不断开。

使用步骤：

1. 中转和出口节点都升级到支持 TLS 隧道的版本（节点上报能力后才可选）。
2. 「节点」页编辑出口节点：填入口地址（中转节点连它用的 IP 或域名），再在「高级配置」里填「隧道出口端口」，并在出口机防火墙放行该 TCP 端口。
3. 新建或编辑规则：节点选中转节点，「转发方式」选「TLS 隧道」，再选「隧道出口」。

限制：中转必须是被控节点，不能是主控本机；出口不能是中转节点自己。规则表里的测活测的是中转到出口隧道端口这一跳。

## Telegram 通知

管理员在「系统调优」页的「Telegram 告警」面板里填 Bot Token（@BotFather 创建）和自己的 Chat ID，保存后点「测试」确认。两项都填好才会开始通知；事先要在 Telegram 里给机器人发一条 `/start`。

| 通知 | 条件 | 恢复通知 |
| --- | --- | --- |
| 中转节点掉线 | 节点 3 分钟没有连上主控（可改） | 有 |
| 落地不通 | 从承载流量的一侧测落地 TCP 端口，连续失败 5 分钟且至少 3 次（可改） | 有 |
| 规则没在运行 | 应运行的实例停了，时间同上；或 10 分钟内自动重启 3 次 | 有 |
| 流量配额用完 | 规则被自动停机 | 无（由你手动重置） |

- 每次故障只发一条，恢复时再发一条并写明中断了多久。同一台落地或同一台中转的多条规则合并成一条消息；为此规则类通知最多会多等 2 分钟。
- 一小时内反复出问题的，再通知一次后要稳定 30 分钟才通知恢复，中间不再打扰。
- 仅 UDP 的规则测活不可靠，不检查；已停止的规则、掉线节点上的规则、从未连上过的新节点都不通知。走 TLS 隧道的规则测的是到出口节点这一跳，出口节点掉线时只报节点。
- 主控重启或升级后从头计时，给节点留出连回来的时间；已经通知过的不重复，恢复通知也不会漏。发送失败会自动重试，原因显示在卡片上。主控自己整机断网时发不出消息。
- 只调用 `sendMessage`，不读取消息、不设 webhook，可以和其他软件（如 v2board）共用同一个机器人。
- 主控连不上 `api.telegram.org` 时，可在服务环境里设置 `HTTPS_PROXY`，或把 API 地址换成自己的反代（公网上的必须是 https）。
- 设置与告警状态存在 `/etc/relay-panel/alerts.json`（权限 600，Token 为明文，备份时注意）。旧版本会忽略这个文件，可以放心降级。只改主控，节点无需升级。

## SSO 登录（OIDC）

可选，与密码登录并存。在 `/etc/relay-panel/panel.env` 里设置以下变量并重启面板，登录页就会出现「SSO 登录」：

| 变量 | 说明 |
| --- | --- |
| `OIDC_ISSUER` | 身份提供方地址，必须是 https，且与其发现文档里的 `issuer` 完全一致（包括结尾有没有 `/`） |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | 客户端 ID 与密钥（`client_secret_basic`） |
| `OIDC_REDIRECT_URL` | 完整回调地址，如 `https://面板域名/api/oidc/callback`；要从同一个域名打开面板 |
| `OIDC_ALLOWED_USERS` | 允许登录的 `preferred_username`，逗号分隔，区分大小写 |
| `OIDC_LOCAL_USER` | 可选，SSO 登录后使用的面板用户；默认是唯一的管理员，有多个管理员时必须设置 |

- 前五项缺任何一项都不启用，日志会写明缺哪个。身份提供方不可用时密码登录不受影响。
- 身份提供方一侧：授权码流程，PKCE `S256`，scope 为 `openid profile`。
- 退出面板只结束面板会话，不会退出身份提供方。只改主控，节点无需升级。

## 构建与验证

```bash
python3 tests/test_forwarding.py
python3 tests/test_udp.py             # macOS/Linux：真实 UDP 数据报处理
python3 tests/test_linux.py           # Linux：真实 TCP/UDP、限速、背压及半关闭
python3 tests/test_tunnel.py          # Linux：tcp_pool 经 TLS 隧道到落地，校验 PROXY 头（需要 Go 与 openssl）
cd panel && go test -race ./... && go vet ./...
cd frontend && npm ci && npm test && npm run typecheck && npm run build
```

`build-release.sh` 构建当前前端和三种架构的面板，并生成源码及二进制校验清单。安装器优先源码构建；没有 Go 时只接受清单与当前源码一致的预编译面板。已有旧内核不会仅凭协议开关标记被跳过，必须支持新的 `udp_rate_limit` 能力。
