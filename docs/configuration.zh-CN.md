# 配置

本文档介绍 Radar 的命令行参数与集群连接行为。文档站点上的 [CLI 参考](https://radarhq.io/docs/configuration/cli)涵盖各子命令。

> 本文是 [configuration.md](configuration.md) 的中文翻译。代码块、参数名、环境变量与外部链接保持原样；文内锚点沿用英文原文的锚点 ID。文末附录《环境变量速查表》为基于源码的翻译补充，不属于英文原文。

## CLI 参数

<a id="cli-flags"></a>

`radar` 与 `kubectl radar` 的常用启动参数。`radar --help` 会列出当前安装版本的全部参数。部分参数还可以从 `~/.radar/config.json` 读取持久化默认值；参见[持久化配置](#persistent-configuration)。

| 参数 | 默认值 | 说明 |
|------|---------|-------------|
| `--kubeconfig` | `~/.kube/config` | 主 kubeconfig 文件路径 |
| `--kubeconfig-dir` | | 包含额外 kubeconfig 文件的目录，逗号分隔 |
| `--namespace` | （context 的 namespace） | 初始 namespace 过滤（UI 中支持多选；也用作 namespace 受限用户的 RBAC 回退）。未设置时，Radar 依次使用你保存的选择、kubeconfig context 的 namespace、全部 namespace（[Namespace 选择器](#namespace-picker)） |
| `--namespaces` | （context 的 namespace） | 初始 namespace 过滤列表，逗号分隔，如 `--namespaces ns1,ns2,ns3`。当你的身份能在特定 namespace 中 list 资源、但无法在集群范围 list namespace 时使用 |
| `--namespace-scope` | `false` | 将带 namespace 的 informer 缓存固定到**单个** namespace，用于大集群（暂不支持固定到多个 namespace）。需要 `--namespace`、kubeconfig context 的 namespace，或本地保存的单 namespace 选择。本地模式可在切换 namespace 时重建缓存；auth/cloud 模式将共享缓存锁定在启动时的 namespace |
| `--port` | `9280` | 服务端口 |
| `--listen-address` | `127.0.0.1` | HTTP 监听 IP（IPv4 或 IPv6），或 `localhost`。可绑定特定本机 IP，或用 `0.0.0.0` 监听所有网卡。非回环访问需要认证与网络管控 |
| `--base-path` | | 在 URL 前缀（如 `/radar`）下提供服务。当 ingress 转发子路径且不剥离前缀时使用——包括 `/api/health` 在内的所有路径都会移到前缀下。不支持与 `--cloud-url` 同用 |
| `--allowed-hosts` | | 除 `localhost`、IP 地址和 Kubernetes Service 名之外，未认证的非回环监听器还应答的主机名列表（逗号分隔），如 `radar.internal`。其他主机名会被拒绝，防止 DNS rebinding 触达 Radar。支持精确名称，或 `*.example.com` 匹配该域下的名称（不含域本身）；`*` 关闭该检查。环境变量：`RADAR_ALLOWED_HOSTS`。参见 [HTTP 监听器](#http-listener) |
| `--trusted-origins` | | 除 Radar 被打开时所用的地址之外，允许调用 Radar API（包括变更与终端）的 Origin 列表（逗号分隔），如 `http://radar.internal`。当前置代理改写 `Host` 头、变更操作报 "Radar refused this request" 时设置。仅精确 Origin，不支持通配符。不适用于 `/mcp`（见 `RADAR_MCP_TRUSTED_ORIGINS`）。环境变量：`RADAR_TRUSTED_ORIGINS` |
| `--no-browser` | `false` | 不自动打开浏览器 |
| `--browser` | | 打开 UI 时使用的浏览器，如 `firefox`、`google-chrome`，macOS 上可用 `Google Chrome` |
| `--timeline-storage` | `memory` | Timeline 存储后端：`memory`、`sqlite` 或 `postgres` |
| `--timeline-db` | `~/.radar/timeline.db` | SQLite 数据库路径（使用 sqlite 存储时） |
| `--timeline-max-size` | `1Gi` | 修剪最旧事件前 SQLite DB + WAL 的最大体积（如 `800Mi`、`8Gi`；`0` 禁用） |
| `--history-limit` | `10000` | Timeline 保留的最大事件数（仅 memory） |
| `--disable-exec` | `false` | 禁用 Pod 终端、调试 shell、Pod 文件浏览、CloudNativePG 会话及 MCP `exec_pod` |
| `--disable-helm-write` | `false` | 禁用 release 写入、按 release 的源更新、values 预览及 `manage_helm`；无认证时还禁用全局仓库/OCI 变更。已登录用户的全局源管理与 Cloud 安装/升级不受影响 |
| `--disable-self-upgrade` | `false` | 禁止从 Radar Cloud 升级 Radar，即使 Radar 的 ServiceAccount 可以 patch 自己的 Deployment。Radar Cloud 不再提供一键升级；请用 Helm 升级。由 chart 的 `disableSelfUpgrade` 设置 |
| `--secret-access` | `auto` | `manual` 与 `auto` 一样在 Radar 的 RBAC 允许处读取 Secret，但会告知客户端这是集群管理员选定的范围，视图会列出 Radar 未收集 Secret 的 namespace。`none` 让 Radar 不再以自身身份读取 Secret：无 Secret 缓存、不读证书或流量源所用的 TLS Secret、后台调用方不做 Helm release 检查。无认证时，Helm release 与仓库变更也随之关闭（同 `--disable-helm-write`）。已登录用户本人的读取仍然可用：其 Secret 列表与 Secret 页面每次请求都以用户身份直接从 Kubernetes 读取，且不留存任何读取内容。由 chart 的 `rbac.secretAccess` 设置；参见[收紧 Radar 的权限](security-hardening.md) |
| `--disable-local-terminal` | `false` | 禁用宿主机本地终端 |
| `--disable-auto-port-forward` | `false` | 禁止 Radar 主动发起 port-forward（指标、流量、成本、Argo CD 与 Agent Substrate）。你手动发起的 port-forward 仍可用。参见[自动 port-forward](#automatic-port-forwarding) |
| `--debug-image` | `busybox:latest` | 临时调试容器与节点调试 Pod 的默认镜像。在运行中的 Pod 上点 **Debug** 会打开目标容器与镜像选择器，选择器显示此默认值。保持不变或清空该字段即使用服务端设置。若内置的 restricted PodSecurity 拒绝默认的 Pod 调试容器，Radar 会用兼容 restricted 的 Linux 安全上下文重试（使用目标/Pod 的非 root UID，默认 `65532`）；离线/私有仓库集群请指向兼容的镜像源 |
| `--list-page-size` | `0`（关闭） | 以该分页大小对高基数类型（Pods、ReplicaSets）的初始 LIST 分页。帮助无法同步的超大集群；仅在 WatchList 流式不可用时使用。可尝试 `2000` |
| `--context-switch-timeout` | 见说明 | 覆盖目标连通性检查（通常 5s，使用 kubeconfig exec 凭据插件时 11s）。同步切换与集群内恢复默认使用 30s 初始化期限，设置此项也会覆盖该期限。高延迟控制面请调大——参见[慢集群调优](#tuning-for-slow-or-high-latency-clusters)。环境变量：`RADAR_CONTEXT_SWITCH_TIMEOUT` |
| `--first-paint-backstop` | `5m` | 初始关键缓存同步等待的硬上限，超时后 Radar 转入部分数据渲染。环境变量：`RADAR_FIRST_PAINT_BACKSTOP` |
| `--namespace-list-timeout` | `5s` | 用于判断用户是否受 RBAC namespace 限制的集群范围 namespace LIST 的超时。慢控制面上的超时会在 UI 中被误报为 "Limited list — RBAC"。环境变量：`RADAR_NAMESPACE_LIST_TIMEOUT` |
| `--max-scope-candidates` | `20` | namespace 回退探测扇出的上限（用于能在集群范围 list namespace、但不能在集群范围 list 某类型的账号）。namespace 超过 20 个的集群请调高。环境变量：`RADAR_MAX_SCOPE_CANDIDATES` |
| `--prometheus-url` | （自动发现） | 手动指定 PromQL 兼容查询 URL，支持 Prometheus、VictoriaMetrics、Thanos、Mimir（跳过自动发现）。本地 CLI/Desktop 模式下仅作用于本次启动的初始 context，且从不继承已保存的 header |
| `--prometheus-single-cluster` | `false` | 声明该后端专属于本集群，用于 rightsizing 及其他支持的指标视图，取代自动身份匹配。[作用范围与生命周期](workload-metrics.md#optional-operator-override) |
| `--prometheus-cluster-label` | （自动匹配） | 可选的集群标签，用于共享后端上的 rightsizing 及其他支持的指标视图，也用于你配置的指标存储上的 Caretta/Beyla/Istio 流量图，如 `cluster=production`（可重复，AND 关系）。是 `--prometheus-single-cluster` 的替代方案；两者都不设置则自动匹配。不持久化 |
| `--prometheus-header` | | 随每个 Prometheus 请求发送的 HTTP header，格式 `Key=Value`（可重复）。认证保护的后端必需。本地 CLI/Desktop 模式下要求同次启动带 `--prometheus-url`，且仅作用于本次启动的初始 context |
| `--prometheus-header-from-env` | | 随每个 Prometheus 请求发送的 HTTP header，值取自环境变量，格式 `Key=ENV_VAR`（可重复）。本地 CLI/Desktop 模式下要求同次启动带 `--prometheus-url`，且仅作用于本次启动的初始 context |
| `--beyla-job-selector` | （空） | Beyla Live Traffic 匹配片段（为空时匹配其中的 Beyla/Alloy job）。Workload 图表仅在显式指定作用范围覆盖时使用它，且只接受一个 `job` 等值或正则匹配器。自动 workload 匹配无需它即可发现自定义 job。[详情](workload-metrics.md#request-sources) |
| `--opencost-currency` | （自动检测，然后 USD） | 覆盖 OpenCost 数值的 ISO 4217 货币标签。Radar 只标注货币，不做换算 |
| `--auth-mode` | `none` | 认证模式：`none`、`proxy` 或 `oidc`（[详情](authentication.md)） |
| `--no-mcp` | `false` | 禁用所有 MCP 端点 |
| `--mcp-read-only` | `false` | 仅暴露只读 MCP 工具；禁用 `/mcp`（环境变量：`RADAR_MCP_READ_ONLY`） |
| `--mcp-oauth` | `false` | 允许远程 MCP 客户端通过 Radar 的 OIDC 登录以 OAuth 方式登录（Helm：`mcp.oauth.enabled`）。要求独立 `--auth-mode=oidc`（非 Radar Cloud）、MCP 启用且单副本（[认证](authentication.md)、[MCP](mcp.md)） |
| `--mcp-catalog-stdio` | `false` | 仅通过 stdio 启动 MCP catalog，用于注册表 introspection |
| `--version` | | 显示版本并退出 |

### 慢集群 / 高延迟集群调优

<a id="tuning-for-slow-or-high-latency-clusters"></a>

在本地集群选择器中，Radar 会先检查目标集群，再关闭已连接集群上的会话。检查期间你可以取消。一旦切换开始替换缓存，关闭进度显示或刷新标签页都会让切换继续进行。选择器会报告进度。本地重连期间选择集群会停止该重试；若重试已关闭其连接，取消新的选择后选择器仍可用。

在本地选择器中切换集群或重试 kubeconfig 连接时，Radar 会先等待核心资源缓存就绪。若 Kubernetes API discovery 仍在进行，Radar 默认最多再等五分钟（由 `--first-paint-backstop` 设置）。等待超时后，集群显示为已连接，你可以浏览 Pods、Deployments 等内置资源。Radar 会在后台继续发现自定义资源，只要你仍停留在该连接上就会加载它们。

默认值（连通性检查 5s、exec 凭据 11s、first-paint 兜底 5m、namespace LIST 5s、20 个 scope 候选）是为通过快速低延迟连接访问的健康集群调校的。对于经 SSH 隧道访问、控制面地理位置遥远、或账号受 API server 限流的集群，这些默认值过于紧张，会表现为以下三种症状之一：

- 检查目标连通性时超时
- 账号明明有集群范围 list 权限，却显示 "Limited list — RBAC doesn't allow listing all namespaces"（是 LIST 超时，不是 RBAC）
- 某些类型被静默标记为拒绝，因为它们所在的 namespace 超出了 20 个候选的上限

通过 CLI 或对应的环境变量（`RADAR_CONTEXT_SWITCH_TIMEOUT`、`RADAR_FIRST_PAINT_BACKSTOP`、`RADAR_NAMESPACE_LIST_TIMEOUT`、`RADAR_MAX_SCOPE_CANDIDATES`）调大这四个参数——环境变量能避免秘密出现在 `ps` 中，也便于集群内部署从 ConfigMap 取值：

```bash
# CLI
kubectl radar \
  --context-switch-timeout=120s \
  --first-paint-backstop=10m \
  --namespace-list-timeout=30s \
  --max-scope-candidates=200

# 环境变量（例如在 Deployment manifest 中）
RADAR_CONTEXT_SWITCH_TIMEOUT=120s \
RADAR_FIRST_PAINT_BACKSTOP=10m \
RADAR_NAMESPACE_LIST_TIMEOUT=30s \
RADAR_MAX_SCOPE_CANDIDATES=200 \
  kubectl radar
```

参数与环境变量都未设置时保留默认值，现有部署不受影响。

## MCP 暴露

`--mcp-exec-tools`（CLI 与 Desktop），或 `~/.radar/config.json` 中的 `"mcpExecTools": true`，用于启用 `exec_pod`。默认 false，且在 `--disable-exec`、`--mcp-read-only` 或 MCP 禁用时被忽略。CLI 参数覆盖配置项，包括 `--mcp-exec-tools=false`。Helm 运维者使用 `mcp.execTools: true`。参见 [exec_pod](mcp.md#exec_pod)。

`--mcp-http-tools`、`"mcpHttpTools": true` 或 Helm `mcp.httpTools: true` 用于启用 [curl_service](mcp.md#curl_service)，与 `exec_pod` 相互独立。默认 false，需要集群内 Radar 且 MCP 可写，不受 `--disable-exec` 影响。每次调用都需要对目标 Service 的 `get services/proxy` 权限——以调用者身份，无认证时以 Radar 的 ServiceAccount 身份。CLI 参数覆盖配置项，包括 `--mcp-http-tools=false`。catalog-only 模式不提供该工具，除非设置了 `--fake-in-cluster`。`/api/capabilities.mcpHttpTools` 与 `/api/config.effective.mcpHttpTools` 报告生效状态（旧版 Radar 不返回这两个字段：缺失视为关闭），启动日志会解释被抑制的启用请求。

MCP 默认启用，含读写工具。`--no-mcp` 禁用所有 MCP 端点。`--mcp-read-only` 保留 `/mcp-readonly` 与内部 `/mcp-investigation` 端点，`/mcp` 返回 404。CLI 与 Desktop 都支持这些参数。这只控制 MCP 暴露；UI 与 REST 写入不受影响。

持久化部署可用 `RADAR_MCP_READ_ONLY=1` 或 `~/.radar/config.json` 中的 `"mcpReadOnly": true`。CLI 覆盖环境变量，环境变量覆盖文件设置。显式选择禁用或只读模式会覆盖低优先级来源中与之冲突的模式；显式 false 只清除其自身的设置。互相矛盾的参数、或配置文件内部互相矛盾的设置都会报错。示例、布尔解析与替代入口参见 [MCP 配置](mcp.md#enabling--disabling)。

## Pod 文件上传

Pod 文件浏览器可以向其展示的目录上传文件。上传通过 `pods/exec` 执行，因此遵循 exec 权限而非单独的开关：能 exec 进 Pod 的人本来就能通过终端写文件。`--disable-exec` 会连同终端一起关闭上传。

- **谁能写。** exec 以请求用户身份运行，因此开启认证时由用户自己的 RBAC 决定。容器内文件以容器的 OS 用户身份写入。
- **如何写。** 请求体流式写入同目录的临时文件，全部字节到达后才重命名到位。取消、中断或失败的上传不会触碰目标文件，并会删除临时文件。被替换的文件保留其属主与权限，不带 setuid、setgid、sticky；当容器用户无法保留属主时，上传会被拒绝。
- **需要什么。** 容器需要 `/bin/sh` 和 `/proc`，以及 `mktemp`、`cat`、`wc`、`ln`、`mv`、`chmod`、`ls`、`rm`。替换其他用户拥有的文件还需要 `chown`。Distroless 与 scratch 镜像会被拒绝并给出解释，缺失的命令会被点名。对于无法接收上传的镜像，只要镜像里有 `tar`，`kubectl cp` 仍可用。
- **拒绝什么。** 符号链接、目录和特殊文件作为目标；经符号链接到达的目录（错误会指出其真实位置）；未经用户确认替换已有文件；单独挂载的文件（`subPath` 的 ConfigMap 或 Secret）；超过 100 MiB 的文件（413）。每个 Radar 进程最多同时运行四个上传；数据停止到达两分钟的上传会被终止（408）。Radar 前面的代理可能有更小的请求体限制；请调大以允许上传。

变更只作用于运行中的容器，容器重建后即丢失，除非落在比容器更长命的卷上。

## HTTP 监听器

<a id="http-listener"></a>

Radar 默认监听 `127.0.0.1:9280`，未认证的本地实例只能从同一网络命名空间访问。`localhost` 是等价写法。对这个仅回环、未认证的监听器的请求还必须使用回环 `Host`；Radar 会拒绝其他主机名，防止 DNS rebinding 把不可信站点变成本地客户端。保留的 `*.localhost` 族被接受；任意本地 DNS 与 `/etc/hosts` 别名不被接受。
要在非回环主机名或反向代理后面使用 Radar，请启用 Radar 认证；不要仅为绕过该检查而切到 `0.0.0.0`。

要通过 VM、dev container、跳板机或另一台机器访问 Radar，需显式启用共享监听：

```bash
radar --listen-address=0.0.0.0
```

只绑定特定本机 IP 可用 `--listen-address=192.168.1.5` 或 `--listen-address=::1`。IPv6 地址不带方括号传入；URL 中带方括号，如 `http://[::1]:9280`。地址必须已分配在本机上。除 `localhost` 外的主机名、网卡名、CIDR、IPv6 zone ID 都不被接受。现有的 `0.0.0.0` 通配在操作系统支持时保留双栈行为；`::` 选择 IPv6 通配。

浏览器启动与内置 AI 调查使用所选地址。`radar diagnose` 通过 `~/.radar/mcp-port` 发现地址。用 `--server http://<address>:<port>` 显式选择实例（IPv6 地址带方括号）。外部 MCP 客户端在其配置 URL 中也应使用该地址。此参数影响 Radar 的 HTTP 服务器；port-forward 地址选项仍是 `127.0.0.1`/`localhost` 与 `0.0.0.0`。

非回环监听器可被非浏览器客户端访问；CORS 不是认证边界。绑定非回环地址时请启用 Radar 认证并限制网络访问。未认证的共享监听应被视为任何能触达该网络的主体都可访问，不要在完全可信网络之外暴露它。

无认证时，共享监听仍会检查请求 `Host`，因此网页无法通过把自身主机名 rebind 到 Radar 地址来触达 Radar（仅靠 Origin 检查挡不住这一点）。它应答：

- `localhost`、`*.localhost` 与 IP 地址，如 `http://192.168.1.5:9280` 或发布到 Docker 端口的 `http://localhost:9280`；
- 单标签名称（`http://radar:9280`）与以 `.svc` 或 `.svc.cluster.local` 结尾的 Kubernetes Service 名。两段式 `<service>.<namespace>` 无法与公网域名区分，需自行列出（Helm chart 会加上自己的）；
- `--trusted-origins` 中的主机；
- `--allowed-hosts`（环境变量 `RADAR_ALLOWED_HOSTS`）列出的主机名，如 `--allowed-hosts=radar.internal,radar.example.com`。名称不带 scheme 或端口；`*.example.com` 覆盖 `example.com` 下的所有名称但不含 `example.com` 本身。自定义集群域（`radar.radar.svc.example`）必须列出。

其他主机名得到 `403`，并指出需要添加的 host。`--allowed-hosts='*'` 关闭检查并记录警告。该列表不适用于仅回环监听器（保留上述更严格的规则），也不适用于启用认证的情况。

检查看到的是 Radar 收到的 `Host`。Radar 前面无认证的代理必须透传浏览器原始 `Host`，或自身只接受你用于服务 Radar 的主机名：把每个请求都改写为 `Host: radar` 或 IP 的兜底代理会向 Radar 隐藏被 rebind 的主机名。共享监听上宿主机本地终端不可用，即使客户端发送回环 `Host` 值。

Docker 镜像与 Helm chart 显式设置 `0.0.0.0`，因为其 HTTP 监听器必须能通过发布的容器端口或 Kubernetes Service 访问。Desktop Radar 与临时 `radar diagnose` 服务器仍仅回环。

## 性能剖析（Profiling）

Radar 默认在仅回环监听器及启用 Radar 认证时保留 `/debug/pprof/*`，便于在不重启的情况下从出问题的进程收集内存、goroutine 与 CPU profile。启用认证的安装访问这些进程级诊断需要登录，并拒绝 `/debug/pprof/cmdline`，因为命令行参数可能包含共享用户不应看到的凭据。

未认证的共享监听（包括默认 Docker 与未启用认证的 Helm 部署）上 profiling 默认关闭，`--dev` 模式同样如此。CLI 与 Desktop 都接受 `RADAR_PPROF=true` / `false`（或 `1` / `0`）覆盖默认值以便排障。未设置或为空的环境值保留自动默认。自动策略覆盖常规使用；环境覆盖让偶发的 profiling 调整不必进入 CLI 参数面。

Cloud 模式即使显式启用也不提供这些路由。Profiling 暴露进程信息（包括命令行参数与 goroutine 栈），且主动收集有开销。Heap profile 描述分配点与大小，不是缓存资源内容的原始转储。诊断浮层与生成的 bug 报告使用 `/api/diagnostics`，它独立于 profiling 始终可用。

`/metrics` 与 `/debug/pprof/*` 拒绝 `Sec-Fetch-Site` 头为 `cross-site` 或 `same-site` 的浏览器请求，包括另一个 localhost 端口上的页面。请直接打开诊断 URL 或使用命令行客户端。不带该头的请求仍被此守卫允许；浏览器对非 localhost 地址的纯 HTTP 通常省略该头。此守卫不是认证。

## Desktop 窗口行为

在 macOS 上，关闭 Radar 窗口是隐藏应用而非退出。Dock 图标保留；点击 Dock、Cmd+Tab 或 Radar → Show All 都会带着完整会话恢复窗口。File → Close Window（Cmd+W）与关闭按钮一样是隐藏。要退出请用 Radar → Quit Radar（Cmd+Q）。

隐藏期间 Radar 继续运行。这正是目的——窗口关闭后 MCP 客户端保持连接——但也意味着隐藏的 Radar 仍然：

- 以你的 kubeconfig 身份提供回环 HTTP 与 MCP 端点；
- 对每个缓存的资源类型保持到 API server 的 watch；
- 持有支撑这些缓存的内存。

这些在你退出之前都不会停止。如果你关窗口是期望 Radar 释放集群访问，请显式退出。

在 Linux 与 Windows 上，关闭窗口总是退出。两者都没有可供重新打开的入口——没有 Dock，Wails v2 也不带托盘图标——在那里隐藏会留下一个无法触达的运行进程。

## Linux 桌面渲染

<a id="linux-desktop-rendering"></a>

在某些 NVIDIA 系统上，桌面应用切换视图时可能闪黑或显示黑色图标。修复方法：退出应用并用以下设置启动：

```bash
WEBKIT_DMABUF_RENDERER_FORCE_SHM=0 radar-desktop
```

AppImage：

```bash
WEBKIT_DMABUF_RENDERER_FORCE_SHM=0 ./radar-desktop_*_linux_amd64.AppImage
```

该设置仅作用于那次启动。若窗口打开后全黑或应用关闭，正常启动即可回到默认。

对于另一个[上游 NVIDIA 崩溃](https://bugs.webkit.org/show_bug.cgi?id=327542)，请运行 `kubectl radar` 并在浏览器中打开打印出的 URL。

## Java4Shell CLI

`radar check java4shell` 运行与 **Checks → Vulnerabilities** 相同的声明 Java 版本检查。它使用 `KUBECONFIG` 或标准 Kubernetes 配置直接连接 Kubernetes，默认使用所选 context 的 namespace。传 `--kubeconfig`、`--context`、`--namespace` 选择其他目标。`--all-namespaces`（`-A`）需要集群范围 list Pod 的权限。

```bash
radar check java4shell -n payments
kubectl radar check java4shell --context staging -n payments -o json --fail-on-match
```

当镜像声明了受影响的 Java 版本且其节点报告 AVX-512 VBMI 时，**PATCH FIRST** 以红色显示。每个条目点名 workload 与容器，给出声明版本与上游公告的修复。请确认实际安装的 JVM 并部署其供应商的修复构建。**Check node CPU** 列出节点能力未知的其余匹配。看起来缺少 VBMI 的节点上的匹配优先级较低。存在更紧急条目时，默认报告会汇总这些低优先级匹配。用 `--details` 逐条查看。混合放置的 workload 按每个容器镜像出现一次，归在其最高优先级下，并附各副本的 CPU 计数。覆盖度区分缺少 Java 声明与检查失败。

表格模式扫描会自动把完整 JSON 报告保存到系统临时目录的私有文件。表格会打印路径及离线重开报告的命令。要保存到你选择的位置，传 `--save-report` 加新文件名。

```bash
radar check java4shell -A --save-report java4shell.json
radar check java4shell --from-report java4shell.json --details
```

用 `--details` 打印全部发现与评估缺口行，包括镜像引用与节点证据。默认报告每个可见优先级最多预览 20 条、缺口行 10 条。用 `-o json` 把完整报告输出到 stdout。JSON 模式只有传 `--save-report` 才写文件。进度输出到 stderr。终端输出启用颜色并遵循 `NO_COLOR`。

为节省共享配额，Radar 将每次扫描的匿名 Docker Hub 查询限制在 24 个未缓存镜像组。要不受该单次上限地检查整个集群，请在运行 Radar 的机器上 `docker login`，然后加 `--docker-hub-auth`。Radar 会优先用该登录访问 Docker Hub，消耗账号的拉取配额，同时仍限制请求速率。Docker Hub 可能因其六小时拉取配额或单独的流量限制而拒绝请求。登录可提高拉取配额；放慢速度有助于应对突发。收到 HTTP 429 时报告会点名仓库。[Docker Hub 拉取限制](https://docs.docker.com/docker-hub/usage/pulls/) · [Docker Hub 排障](https://docs.docker.com/docker-hub/troubleshoot/) · [Amazon ECR Public 配额](https://docs.aws.amazon.com/AmazonECR/latest/public/public-service-quotas.html)

该命令使用调用者的 Kubernetes 访问与仓库凭据，包括 Pod 引用的可读 pull secret 及[可选的 Amazon ECR 访问](authentication.md#java4shell-registry-access)。Node 事实不可用时 CPU 放置仍为未知。若 Pod 报告多平台镜像 index digest，Radar 需要 Node 的平台才能评估其 Java 版本。

对私有 Amazon ECR 镜像，认证提示会包含 Radar 尝试的仓库主机名。选择对该仓库有拉取权限的本地 AWS profile。若 profile 使用 AWS IAM Identity Center，先运行 `aws sso login --profile your-profile`。把下面示例中的仓库主机替换为你报告里显示的那个。

```bash
AWS_PROFILE=your-profile \
  RADAR_ECR_REGISTRIES=123456789012.dkr.ecr.us-east-1.amazonaws.com \
  radar check java4shell -A
```

多个仓库主机用逗号分隔。AWS profile 提供仓库身份；Kubernetes 管理员访问覆盖 Kubernetes 读取。对使用 Docker 凭据的仓库，在运行 CLI 的机器上 `docker login REGISTRY` 后重跑检查。

检查完成时命令以 `0` 退出，无法运行时以 `1` 退出。带 `--fail-on-match` 时，写出至少含一个受影响版本声明的结果后以 `2` 退出。该策略基于声明的 Java 版本，包括 CPU 能力未知的情况。判断结果是否覆盖 CI 策略期望的容器时，请查看未评估计数。对 Radar 找不到版本声明的镜像，`java_home_declared` 统计镜像设置了 `JAVA_HOME` 的容器，`no_java_declaration` 统计其余。

## AI 调查 Agent CLI

内置 AI 调查运行安装在 Radar 所在机器上的 agent CLI：Claude Code（`claude`）、Codex（`codex`）、Cursor（`cursor-agent`）或 OpenCode（`opencode`）。Radar 先在启动时的 `PATH` 中查找，再查这些安装目录：

| 操作系统 | 目录 |
|----|-------------|
| macOS、Linux | `~/.local/bin`、`~/.claude/local`、`~/.opencode/bin`、`~/.volta/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、`/home/linuxbrew/.linuxbrew/bin`、`/usr/bin` |
| Windows | `%LOCALAPPDATA%\Microsoft\WinGet\Links`、`%LOCALAPPDATA%\cursor-agent`、`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`、`%USERPROFILE%\.local\bin` |

Radar 会自动发现新安装的 CLI，或在 AI 调查中点 **Check again** 时发现。启动输出有一行 `AI investigations`，说明 Radar 将使用哪个 agent，或调查为何关闭。

首次调查前、征求你同意时，Radar 会运行 agent 自己的登录状态命令：Claude Code（`claude auth status`）与 Codex（`codex login status`）。若 agent 报告未登录，同意卡片会显示登录命令与 **Check again** 按钮；你仍可继续，因为状态命令可能看不到它不知道的凭据。Radar 最多等 2 秒并记住结果一分钟；没有明确答案时卡片不显示任何内容。若你在答案到达前就批准，Radar 会先等答案。在 **Your agent setup** 下，设置了 `CODEX_API_KEY` 或 `OPENAI_API_KEY`、或其 `config.toml` 指定了 `model_provider` 时，Radar 不检查 Codex，因为 `codex login status` 看不到这些；Radar 的防护两者都不用，所以那里只认 Codex 登录。Cursor 与 OpenCode 不检查：`cursor-agent status` 会联系 Cursor 的服务器，OpenCode 按模型供应商分别登录。

若 CLI 在别处（例如 nvm 下的 npm 全局安装），请从 CLI 可用的终端启动 Radar，或把 `RADAR_AI_CLI_BIN` 设为其完整路径：

```bash
RADAR_AI_CLI_BIN="$(command -v claude)" radar
```

```powershell
$env:RADAR_AI_CLI_BIN = "C:\path\to\claude.exe"; radar
```

设置该变量后，Radar 只用那个 CLI，不再寻找其他。它按文件名选择驱动：名字含 `cursor` 按 Cursor 运行，`codex` 按 Codex，`opencode` 按 OpenCode，其余按 Claude Code。若路径不是 Radar 能运行的可执行文件，调查保持关闭，直到该路径有可用 CLI，或修改变量并重启 Radar。启动行会点名该路径。

## 持久化配置

<a id="persistent-configuration"></a>

本地 CLI 与 Desktop Radar 把机器默认值（`config.json`）、个人偏好（`settings.json`）、按 context 的集成连接（`clusters.json`）与 Agent Substrate 连接（`substrate.json`，见[下文](#agent-substrate-connection)）存放在 `~/.radar/` 下。共享 OSS 安装（集群内或启用认证）以只读方式暴露这些安装设置；请通过 Helm values 或启动配置来配置它们。参见[安装设置](in-cluster.md#installation-settings)了解预置、升级、个人偏好及 Cloud 的独立行为。下面的本地文件不能替代 Helm 配置。

非 Helm 的共享 OSS 仍把 `config.json` 作为启动默认值读取（包括之前保存的集成端点）；参数覆盖它们。它不再采纳 `settings.json` 中 UI 保存的审计策略或 OCI 源：升级前请把它们移入 `RADAR_OPERATOR_SETTINGS_FILE`。忽略这些已保存设置时 Radar 会记录警告。此过渡期间 Radar 不会改写 `config.json` 或 `settings.json`。

### 配置文件（`~/.radar/config.json`）

<a id="config-file"></a>

CLI 参数的持久化默认值。CLI 参数覆盖这些值。通过 UI 的 Settings 对话框或 `PUT /api/config` 管理。

对本地 CLI/Desktop，下面的 `prometheus*`、`argoCd*`、`costSource`、`kubecost*` 字段是**遗留导入源**，不是生效的集成默认值。请改在[本地集成连接](#local-integration-connections)中配置。`opencostCurrency` 仍是机器偏好。共享 OSS 与 Cloud 保留安装级配置；下面的集成字段描述的是那种安装级行为。

```json
{
  "kubeconfig": "",
  "kubeconfigDirs": [],
  "namespace": "",
  "namespaces": [],
  "port": 9280,
  "noBrowser": false,
  "noVersionCheck": false,
  "disableAutoPortForward": false,
  "browser": "",
  "timelineStorage": "memory",
  "timelineDbPath": "~/.radar/timeline.db",
  "timelineMaxSize": "0",
  "historyLimit": 10000,
  "prometheusUrl": "",
  "opencostCurrency": "",
  "costSource": "auto",
  "kubecostUrl": "",
  "kubecostClusterId": "",
  "kubecostApiKey": "",
  "prometheusHeaders": {},
  "mcp": true,
  "debugImage": ""
}
```

所有字段均可选——省略的字段使用内置默认值。

| 字段 | 说明 |
|-------|-------------|
| `kubeconfig` | 主 kubeconfig 文件（同 `--kubeconfig`） |
| `kubeconfigDirs` | 包含额外 kubeconfig 文件的目录（同 `--kubeconfig-dir`） |
| `restoreLastDesktopContext` | 仅 Desktop：重新打开上次使用的集群（默认启用）。`false` 总是打开 kubeconfig 的 `current-context`——参见[启动 Context](#startup-context) |
| `namespace` | 初始 namespace 过滤 |
| `namespaces` | 初始 namespace 过滤列表（同 `--namespaces ns1,ns2,ns3`） |
| `maxScopeCandidates` | 仅 Desktop：`--max-scope-candidates` 的 Desktop 等价项（默认 20）。Radar 检查自身访问权限的 namespace 数量，含 kubeconfig context 的 namespace；`namespaces` 列得更多时请调高。下次启动生效。CLI 只读 `--max-scope-candidates` 与 `RADAR_MAX_SCOPE_CANDIDATES` |
| `port` | 服务端口（默认 9280） |
| `noBrowser` | 不自动打开浏览器 |
| `noVersionCheck` | 禁用自动版本检查；Desktop 的手动 Check for Updates 仍可用 |
| `disableAutoPortForward` | 禁止 Radar 主动发起 port-forward（同 `--disable-auto-port-forward`） |
| `browser` | 自动启动用的浏览器（同 `--browser`；macOS 支持 `Google Chrome` 等应用名） |
| `timelineStorage` | `memory`、`sqlite` 或 `postgres` |
| `timelineDbPath` | SQLite 数据库路径（仅 sqlite） |
| `timelineMaxSize` | 修剪最旧事件前 SQLite DB + WAL 的最大体积（`0` 禁用；仅 sqlite） |
| `historyLimit` | Timeline 保留的最大事件数（仅 memory） |
| `prometheusUrl` | 手动 PromQL 兼容查询 URL——支持 Prometheus、VictoriaMetrics、Thanos、Mimir 等后端。跳过自动发现；后端不在同一集群或使用非标准 Service 名时有用。留空则 Radar 在启动及每次 context 切换后寻找类 Prometheus 的 Service。寻找期间 Metrics 状态显示 "discovering"。若找到但无法访问的后端，且能看到阻断连接的 NetworkPolicy，状态会点名该 policy |
| `opencostCurrency` | 可选的 ISO 4217 覆盖，用于 OpenCost 或 Kubecost 产出的数值。为空时，若所选成本源绑定到已连接集群，读取活跃 OpenCost/Kubecost workload 引用的定价 ConfigMap 中的 `currencyCode`，或活跃 Kubecost Deployment/StatefulSet 中的字面 `DISPLAY_CURRENCY`；否则回退 `USD`。在本地 Settings → Cost 中，该偏好独立于源测试自动保存、对所有本地集群生效，源不可用时也能修改。Radar 只标注货币，不做换算。等价 CLI：`--opencost-currency`；显式 CLI 值在运行期间及重启后保持权威 |
| `costSource` | `auto`（默认）、`prometheus` 或 `kubecost`，在 Settings 中显示为 **Automatic**、**OpenCost metrics**、**Kubecost**。Automatic 优先使用可用的 OpenCost 指标，然后尝试 Kubecost 3。本地 Settings 按 context 保存选择。参见[回退与重试行为](integrations.md#opencost-and-kubecost)及下文的连接检查 |
| `kubecostUrl` | 可选的 Kubecost 3 Aggregator 基础 URL。为空时发现活跃的本地 Aggregator Service 并尝试其命名端口 `tcp-api`（9004）。当该端口要求 SAML/OIDC 且未配置 API key 时，Radar 可回退到同一 Service 的精确 `tcp-api-rbac` 端口（9008）。联邦 agent-only 集群需要中心 URL；接受根 API URL 及以 `/model` 结尾的 URL |
| `kubecostClusterId` | 用于过滤中心 Aggregator 的集群 ID。为空时从活跃 FinOps Agent 或 Aggregator 检测唯一的字面 `CLUSTER_ID`；间接或冲突的值需要覆盖。本地 Settings 把覆盖与该 context 的 Cost 设置一起保存；复制其他集群的后端绝不复制其集群 ID |
| `kubecostApiKey` | 可选的 Kubecost 服务账号 key，以 `X-API-KEY` 发送。值在设置响应中脱敏。显式 key 绝不通过自动发现的未认证端口绕过：认证失败保持可见。本地 CLI/Desktop 把新 key 存入 `clusters.json`，其显式复用与来源变更保护见下文；此 `config.json` 字段在本地只是导入源。Helm 中用 `cost.kubecost.existingSecret` 预置 Kubernetes Secret；Settings 只读 |
| `prometheusHeaders` | 随每个 Prometheus 请求发送的 HTTP header。认证保护的后端必需——如 `{"X-Scope-OrgID": "my-org"}`。等价 CLI：`--prometheus-header Key=Value`（可重复）。以明文存于 `config.json`——请相应保护该文件。**需要 `prometheusUrl`**：header 携带凭据，而自动发现会探测每个看起来像 Prometheus 的 Service，因此配置了 header 却没有 URL 时 Radar 拒绝发现（Metrics 状态会点名该规则），而不是把凭据发给你从未指名的端点。Settings 拒绝保存该组合 |
| `argoCdUrl` | Argo CD API 集成的手动 argocd-server URL——跳过自动发现 |
| `argoCdToken` | Argo CD API token（建议 get-only 账号）。明文存储——文件以 `0600` 写入；token 在 `GET /api/config` 中脱敏 |
| `argoCdInsecureTls` | 跳过 argocd-server 的 TLS 验证（自签名默认安装）。仅作用于 Argo CD 客户端 |
| `prometheusHeadersFromEnv` | 启动时从环境变量读取的 header 值——如 `{"Authorization": "PROMETHEUS_TOKEN"}`。等价 CLI：`--prometheus-header-from-env Key=ENV_VAR`（可重复）。在 Helm 部署中配合 Kubernetes Secret 支撑的环境变量使用。与 `prometheusHeaders` 同规则：需要 `prometheusUrl` |
| `mcpExecTools` | 启用 `exec_pod`（`--mcp-exec-tools`，默认 false） |
| `mcpHttpTools` | 启用集群内 `curl_service`（`--mcp-http-tools`，默认 false） |
| `mcp` | 启用/禁用供 AI 工具使用的 MCP 服务器（默认启用） |
| `debugImage` | 临时调试容器与节点调试 Pod 的镜像（同 `--debug-image`）。为空 = `busybox:latest`；离线/私有仓库集群请指向镜像源 |

PostgreSQL DSN 是**仅运行时**的——通过 `RADAR_TIMELINE_POSTGRES_DSN` 环境变量设置。它刻意绝不写入 `config.json`，避免凭据持久化到设置文件。

声明式部署可用 `RADAR_COST_SOURCE`、`RADAR_KUBECOST_URL`、`RADAR_KUBECOST_CLUSTER_ID`、`RADAR_KUBECOST_API_KEY` 覆盖这些成本源字段。任一设置后，Settings 中的源控件只读；请修改部署并重启 Radar。`RADAR_KUBECOST_URL` 不会从配置文件带入 API key；环境管理的端点需要 key 时请显式设置 `RADAR_KUBECOST_API_KEY`。货币覆盖保持独立。

Workload 图表参见 [Workload 指标](workload-metrics.md)：各图表的数据要求、自动端点发现与归因、可选作用范围覆盖及覆盖限制。找到 Prometheus 端点不意味着它包含应用 HTTP 指标。

### 设置文件（`~/.radar/settings.json`）

UI 的用户偏好。通过 Settings 对话框或 `PUT /api/settings` 管理。

```json
{
  "theme": "system",
  "pinnedKinds": [
    { "name": "Deployments", "kind": "Deployment", "group": "" }
  ]
}
```

| 字段 | 取值 | 说明 |
|-------|--------|-------------|
| `theme` | `light`、`dark`、`system` | UI 主题偏好 |
| `pinnedKinds` | `{name, kind, group}` 数组 | 固定到侧边栏的资源类型 |
| `lastDesktopContext` | `{name, sourceFile, inFileName}` | Desktop 应用为自己写入：其窗口上次使用的集群，下次启动重新打开。从 `/api/settings` 中剥离，`kubectl radar` 与 `radar` CLI 绝不读取——参见[启动 Context](#startup-context) |

## 集群连接优先级

<a id="cluster-connection-precedence"></a>

Radar 先解析已配置的源，再按与 `kubectl` 相同的顺序回退到环境、集群内与默认文件源：

| 优先级 | 来源 | 说明 |
|----------|--------|-------------|
| 1 | 已配置的 kubeconfig 文件与目录 | 主文件先加载，随后是配置的目录中找到的有效文件 |
| 2 | `KUBECONFIG` 环境变量 | 仅当既无配置的主文件也无目录时使用 |
| 3 | 集群内配置 | 无配置源也无 `KUBECONFIG` 时尝试 |
| 4 | `~/.kube/config` | 集群内尝试不可用时使用 |

Settings 值与其对应参数构成一个源对。无显式参数时，Radar 使用两个已保存值。只传 `--kubeconfig` 会替换已保存的目录；只传 `--kubeconfig-dir` 会替换已保存的主文件。两个参数都显式传入则合并两个源。

为兼容现有的目录模式安装，配置了目录而无主文件时会抑制环境 `KUBECONFIG`。Radar 在启动日志与诊断中报告该抑制。

## KUBECONFIG 与集群内检测

Radar 运行在 Kubernetes Pod 内时，Kubernetes 自动设置 `KUBERNETES_SERVICE_HOST` 环境变量，通常触发使用 Pod ServiceAccount 凭据的集群内配置。

但**显式 kubeconfig 优先**。设置了 `KUBECONFIG` 或传入 `--kubeconfig`，Radar 就用它而非集群内配置。配置的目录同样阻止集群内检测。这让你可以：

- 在 Pod 内运行 Radar 但连接另一个集群
- 使用特定凭据而非 Pod 的 ServiceAccount
- 在集群内开发时用自定义 kubeconfig 测试

**示例：覆盖集群内配置**
```bash
# 在 Pod 内连接另一个集群
export KUBECONFIG=/path/to/other-cluster.yaml
kubectl radar
```

该行为与 `kubectl` 一致，遵循 [Kubernetes client-go 优先级规则](https://github.com/kubernetes/kubernetes/issues/4366)。

## 多个 kubeconfig 文件

`KUBECONFIG` 可包含多个文件路径（Linux/macOS 冒号分隔，Windows 分号分隔）：

```bash
export KUBECONFIG=~/.kube/config:~/.kube/staging-config:~/.kube/prod-config
kubectl radar
```

也可以用 `--kubeconfig-dir` 从一个或多个目录加载有效的 kubeconfig 文件。发现不递归：

```bash
kubectl radar --kubeconfig-dir ~/.kube/configs/
```

主文件与目录可以组合：

```bash
kubectl radar --kubeconfig ~/.kube/config --kubeconfig-dir ~/.kube/configs/
```

Radar 保持每个文件相互隔离，而不是合并它们的 cluster 与 user 映射。这防止不同文件中相同的 user 或 cluster 名选错凭据。context 名保持不变，除非两个文件用了同名；后发生的冲突在 context 切换器中获得来源后缀。已保存的 namespace 选择以该可见 context 名为键。集成设置则改以 kubeconfig 源文件与文件内 context 名为键（参见[集群身份与恢复](#cluster-identity-and-recovery)）。若新增靠前的源导致出现冲突后缀，被改名的 context 不继承其旧名下存储的偏好；Radar 在启动日志与诊断中报告改名，以便重新配置。

文件按主路径优先、随后目录顺序、再文件名顺序排列。主文件声明了 `current-context` 时它获胜；否则 Radar 使用顺序中第一个声明了 current context 的源。开头的 `~/` 路径会展开；指向同一底层文件的引用即使使用不同的绝对、相对或符号链接路径也只加载一次。目录成员在启动时扫描。已发现文件内部的变化（包括增删 context）在 Radar 运行期间即反映；删除该文件也会移除其 context。向已配置目录新增的全新文件在 Radar 重启后才被发现。目录条目必须解析为普通文件：指向普通 kubeconfig 的符号链接被接受，目录、socket、管道与设备文件被忽略。

不可用的附加目录不妨碍有效主文件加载。配置的主动源组若不含任何可用 context，初始化会失败，而不是静默连到目录中的集群。Desktop Radar 保持窗口打开，以便在 Settings 中修复源。

## Context 切换

Radar 支持运行时通过 UI 切换 Kubernetes context。点击头部的 context 选择器在可用 context 间切换。

共享 OSS 安装（集群内或启用认证）中 context 切换被禁用。由运维者在启动时选定连接。这包括 Helm 安装以及在非回环监听器上使用显式 kubeconfig 的 Pod；开发 Pod 里的个人回环 CLI 仍是本地模式。

在 UI 中切换 context 绝不改写你的 kubeconfig——`kubectl` 仍指向原来的位置。

连接期间，Radar 先检查新集群是否应答并接受你的凭据。若否，Radar 显示原因与修复方法，当前集群保持连接：**Back to** 立即返回。若切换在 Radar 已离开原集群后失败，同一按钮可切回去。

本地 Radar 中，Radar 检查目标期间 **Cancel switch** 保持当前集群。Radar 开始关闭旧集群会话后，会随新集群资源加载显示进度。**Stop switch** 停止加载目标并让你选择要重连的集群。原集群上的会话已关闭；打开的 Logs 标签页保留其日志行，**Stream** 跟随新集群。仍显示原集群的其他标签页发起的变更会被拒绝，两个集群都不发生任何变化。**Hide progress** 让切换继续。点切换指示器可重开进度，刷新标签页可跟随同一次切换。连通性超时与初始 workload 同步上限作用于不同阶段。

### 凭据过期

活跃 context 的凭据过期或被拒绝时，Radar 断开集群支撑的工作并自动重试。重新认证后，基于 exec 的凭据会被重新探测，静态凭据从磁盘 kubeconfig 重新加载，因此 Radar 无需重启即可重连。重试从 30 秒开始，退避到 5 分钟；停止响应的凭据插件重试频率更低。

### API server 停止应答时

Radar 连接期间集群 API server 停止应答（VPN 掉线、笔记本从睡眠唤醒、故障）时，Radar 显示横幅并继续展示最后收到的状态。服务器再次应答前 UI 中的变更被拒绝。横幅约 30 秒内出现并自行消失。替宕机 API server 应答的认证或 mTLS 代理会掩盖故障。

### 切换集群时的集成设置

| 设置 | 本地 CLI / Desktop 作用范围 |
|---|---|
| Metrics URL、认证与租户 header | 直接为此 kubeconfig context 存储 |
| Argo CD URL、token 与 TLS 验证 | 直接为此 context 存储，包括发现凭据 |
| 成本源（Automatic / OpenCost metrics / Kubecost） | 按 context |
| Kubecost URL 与 API key | 直接为此 context 存储，包括发现凭据 |
| Kubecost 集群 ID | 按 context，**绝不**从其他集群的设置继承 |
| 基于 Prometheus 的成本 | 使用此 context 的 metrics 连接 |
| Workload 指标作用范围证据 / 断言 | 重新检查；进程级断言不存入连接 |
| Namespace 选择 | 在 `settings.json` 中按可见 kubeconfig context 记忆 |
| 货币、UI 偏好、OCI 源 | 现有机器/个人范围；不是按集群的连接 |

### 本地集成连接

<a id="local-integration-connections"></a>

在 **Settings → Metrics / Argo CD / Cost** 中配置所选 context 并选 **Save changes**。**Discard** 重置表单而不改动已保存设置。切换 A → B → A 会恢复 A 的设置。无已保存设置的 context 使用发现。本地 CLI 与 Desktop 共享 `~/.radar/clusters.json`。

保存会替换当前连接上受影响的集成，并取消其进行中的请求与自动 port-forward。打开的视图取消受影响的抓取并重新抓取。Metrics 保存还会刷新使用该 metrics 后端的成本、流量与图表，包括 Settings 报告已保存后端不可达时。

本地 Prometheus 发现可回退到 port-forward。访问被拒时，错误在可能时点名缺失的权限，如 `list pods` 或 `create pods/portforward`。请在 Prometheus Service 所在 namespace 授予，或配置可达的 URL。集群内 Radar 改用 Service 地址。

后端 URL 下方的 **Use auto-discovery** 暂存一个空连接，并点名保存将从此 context 移除的内容：端点与凭据。Cost 上同一动作是 **Reset to Automatic**：它还把成本源重置为 Automatic 并移除 Kubecost 集群映射。**Save changes** 应用；**Discard** 恢复已保存设置。已是自动且无覆盖时该动作禁用。

**复制：**在另一个 context 上选 **Copy settings from…**，从可搜索选择器中选源：另一个 context，或 **Previous global settings**（见下文）。当前表单成为未保存草稿；选 **Save changes** 前先调整端点或凭据。选择另一个源会替换草稿而不保存。**Discard** 恢复之前的设置。替换已有连接在保存时需要确认。这是独立副本，不是共享引用。后续编辑只影响所选集群。其他 context 只有对该集成保存了显式端点（URL）时才作为源出现；其仅发现的凭据无法复制，需在每个 context 重新输入。旧全局设置单独列出，可包含无 URL 的源。

只复制服务于目标集群的后端。端点可达不证明它包含该集群的数据。认证与租户 header 在保存时于服务端复制；其值绝不返回浏览器。你可以在草稿中替换或移除它们。若源在保存前发生变化，Radar 拒绝过期的复制，而不是静默使用不同凭据。Kubecost 的源集群映射绝不复制：保留或编辑目标 ID，或让发现去检测。环境支撑的 header 保留引用而非解析后的秘密值；两个副本仍可依赖同一个环境变量。

**编辑：**常规表单始终只编辑此 context。每个 context 存储自己的端点与凭据。

**凭据：**Settings 显示 header 名与 token/key 是否存在，绝不显示已保存值。直接在凭据字段输入即替换其值；不动即保留，或选 **Remove** 在保存时清除。更改 URL origin（scheme、host 或 port）要求替换或清除每个保留的凭据，复制后也一样。支持纯 HTTP 但不加密传输中的凭据；可信本地路径之外请用 HTTPS。

**连接检查：**Metrics 先保存再测可达性；不可达的后端保持保存并带警告。保存 Argo CD 端点或 token、Kubecost 模式、或带任何 Kubecost 覆盖（URL、API key 或集群 ID）的 Automatic 时，先测试隔离的候选；测试失败阻止保存并保持原连接生效。切到自动发现并确认集群已变的保存不做测试。无 Kubecost 覆盖的 Automatic、或基于 Prometheus 的成本模式，保存该偏好而不声称后端测试成功。显式 Kubecost 连接检查本集群的映射与数据就绪；成本查询需要窄集群过滤。中心 Argo 连通性不增加跨集群资源发现。

**清理：**切到发现或显式替换已保存设置会移除此 context 之前的凭据。其他 context 不变。缺失的 kubeconfig 绝不触发自动删除。**Settings → Connection → Integration settings by cluster** 让你显式移除不再加载的 kubeconfig 条目的集成，包括发现凭据与映射。当前 context 请用其集成标签页。标记 **Kubeconfig not loaded** 的条目来自本次 Radar 运行未加载的 kubeconfig 文件；它可能仍被另一个 Radar 进程使用。

切换 Settings 标签页时未保存的编辑留在对话框中。关闭时会先询问再丢弃。编辑期间若另一个客户端更改了活跃集群，Radar 冻结旧草稿；需显式丢弃并重载才能编辑新集群。过期的保存被拒绝，而不是应用到不同 context 或与并发的文件编辑合并。

#### 文件编辑与刷新

让 Settings 创建 context 键与已接受的目标指纹。每个条目把自己的配置直接存在 `profiles[context-key].integrations` 下，以 `metrics`、`argocd`、`cost` 为键。例如，在已有 context 的 `integrations.metrics` 设置内（保留 Radar 生成的实际 `target` 与 `identity`）：

```json
{
  "target": "<existing accepted target fingerprint>",
  "prometheus": {
    "url": "https://metrics.example.net/prometheus",
    "headersFromEnv": {
      "Authorization": "PROMETHEUS_TOKEN",
      "X-Scope-OrgID": "PROMETHEUS_TENANT"
    }
  }
}
```

环境变量必须存在于 Radar 进程中；Desktop 不一定继承你的终端环境。缺失变量只暂停受影响的连接。环境支撑的 header 引用通过文件编辑，不能在 Settings 中编辑。Radar 读文件时拒绝未知字段，并校验已接受的集群目标、URL、HTTP header 与集成特定规则；无效连接只暂停该集成。

CLI 与 Desktop 在 HTTP 与 MCP 操作入口重读有界的文件内容。后台工作使用其集成成员捕获的设置。内容哈希避免重复解析未变数据。并发保存使用文件锁与修订检查。草稿修订覆盖所选 context 与集成，包括脱敏凭据：保存 Argo CD 或另一个集群不会使未完成的 Metrics 草稿失效。例外：在任何 context 导入带显式端点的旧设置，要求其他 context 上该集成的打开草稿重载。对同一设置的并发编辑要求重载。复制也检查源修订，因此端点或秘密不会在选择与应用复制之间被静默更改。最终写入还检查整个文件，因此连接测试期间重叠的保存仍可能冲突，而不是覆盖另一个进程。畸形 JSON、无法识别的字段或不支持的版本会阻塞文件而不覆盖它。已识别字段用错集成、或其他语义无效的连接设置，只阻塞该集成；无关编辑保留无效连接。读取器接受的某些空 JSON 值在写入时归一化；schema 描述写入形态。

存储格式独立于 Radar 发布版本化。未来格式变更必须保留对现有 v1 文件的支持或提供显式迁移。旧读取器拒绝陌生字段与版本，而不是静默丢数据。更新的格式产生升级指引，而不是修复或删除文件的指示。

#### 集群身份与恢复

<a id="cluster-identity-and-recovery"></a>

context 键包含 kubeconfig 源路径与文件内 context 名。不同文件中的同名 context 不共享凭据。context 被改名或其文件被移动时，把已保存连接复制到新 context，然后从 **Settings → Connection → Integration settings by cluster** 移除旧连接。为每个 shell 写新临时 kubeconfig 的工具每次产生新键；请改用 `--kubeconfig` 指向稳定文件启动 Radar。该区域按 kubeconfig 条目分组已保存集成；不再加载的条目提供移除，并对所选集成要求确认。每个集成显示为已保存，或在切回且无端点、凭据或集群映射残留时显示为自动发现（Cost：Automatic）。Overview 折叠的 **Configuration files** 区域解释三个本地文件与凭据存储；每个集成标签页中集群名旁的信息按钮标识其 kubeconfig 条目。集群内安装显示运维者配置指引而非本地文件信息。仅发现的凭据可能需要重新输入。不可用的 kubeconfig 与已确认从可读文件中移除的 context 会被区分。

断连时保存 Kubecost URL 且 Radar 无法解析集群 ID，Settings 会报告保存了 URL 但未检查。Kubernetes 可用后 Cost 会检查已保存连接。

CAPI profile 使用管理源/namespace/name 身份，而非临时 kubeconfig 路径。Kubernetes server、CA 信任、TLS 设置、代理或用户引用的变化会暂停每个受影响的集成，因为已保存端点现在可能服务于另一个集群的数据。**Review changes** 询问设置是否仍适用，并让你把选中的集成一起保留。要改为拒绝，**Use auto-discovery instead**（Cost：**Reset to Automatic**）在确认后移除该集成已保存的端点与凭据，包括无 URL 的已保存 token 或 key。无已保存映射的匿名发现无需确认。仅 token 轮换不提示。在相同端点、信任与用户引用背后替换集群，该指纹无法检测。

#### GKE 系统指标连接

启用 GKE 系统指标后，本地 Radar 可通过 Google 托管的 Prometheus API 读取 Cloud Monitoring。此路径既不需要集群内 frontend，也不需要托管 Prometheus 采集。本地会话中，把 `SCOPING_PROJECT_ID` 替换为其指标 scope 包含该集群的项目。你的 Google 身份需要有读取该 scope 时间序列的权限。

```sh
RADAR_GKE_AUTH="Bearer $(gcloud auth print-access-token)" kubectl radar \
  --prometheus-url='https://monitoring.googleapis.com/v1/projects/SCOPING_PROJECT_ID/location/global/prometheus' \
  --prometheus-header-from-env=Authorization=RADAR_GKE_AUTH
```

Radar 在启动时读取 header。token 过期后重跑命令获取新 token。显式配置的 URL 也服务于 Radar 的原始 PromQL 查询，可读取该 token 的完整指标 scope。[Google 的 Prometheus HTTP API](https://docs.cloud.google.com/stackdriver/docs/managed-prometheus/query-api-ui#prometheus_http_api)

在 GKE 上，Radar 先读取常规 Prometheus 兼容后端。当支持的图表没有常规测量时，Radar 可在常规后端之外从 Google Managed Service for Prometheus 查询 frontend 获取该图表。有可用常规数据的图表立即返回。只有 Google frontend 时，Radar 提供支持的原生图表。自动发现只信任运维者管理的 `gmp-public`、`gmp-system` 或 `gke-gmp-system` namespace 中的 `frontend` 或 `gmp-frontend` Service。请把这些 namespace 中的 Pod 与 Service 写权限限制给平台运维者。自定义 namespace 中的 frontend 请显式配置其 URL。本地自动检测使用 Kubernetes Service proxy（frontend 所在 namespace 的 `services/proxy` GET）。集群内使用 Service 地址。发现会验证 Service 选中的 Pod，并从已连接集群查询原生节点数据。GKE 托管采集与查询 frontend 独立安装。

Radar 从已连接 API server 的 OpenID issuer 获取 GKE 项目、控制面 location 与集群名。issuer 无法识别集群时，可在现有 metrics 集群标签设置中以 `project_id`、`location`、`cluster_name` 提供这三个精确值。值冲突时不提供原生图表。手动配置的端点保持优先，可同时提供常规与原生序列。显式 URL 时，Radar 只对该端点检查两种来源，且只向它发送配置的 header。[GKE 图表覆盖](workload-metrics.md#google-kubernetes-engine-system-metrics)

#### 启动覆盖与旧设置

显式的本地 `--prometheus-url` 是完整、只读的 **Set for this launch** 覆盖，绑定初始 context 与目标。它从不继承已保存 header；本地 header 参数要求同次启动带 URL 参数。Argo CD 与成本的环境覆盖同样构成完整、绑定 context 的启动配置，而不是叠在已保存凭据上的层。切走即禁用覆盖；回到该目标即恢复。不带覆盖重启即可编辑其已保存设置。

Workload 指标作用范围断言保持进程级，并在 context 切换尝试时清除，即使切换不成功。已保存设置绝不恢复它们。修复启动时不可用的连接会恢复自动匹配，而非其启动断言。

旧的全局 `config.json` 集成设置在本地模式不会应用到每个集群。加载的 kubeconfig 恰好只有一个 context 时，Radar 假定它们就是为它准备的并在启动时导入。这只发生一次，在 `clusters.json` 首次创建时：首次这样的启动导入，之后移除的设置不会恢复，之后启动的其他单 context kubeconfig 文件使用下面的选择器。由启动参数或环境设置的集成不受影响。多个 context 时，每个集成标签页中的 **Copy settings from… → Previous global settings** 填充可编辑草稿；**Save changes** 为当前集群导入，**Discard** 保持其连接不变。选择器条目描述无 URL 的源（例如带已保存 API key 的自动发现），无效的旧设置带着错误继续列出。已保存凭据保持隐藏。显式端点每个集成导入一次，之后通过从该 context 复制复用；无 URL 的旧设置对每个 context 保持可用。绑定发现的凭据与 Kubecost 映射遵循其原 context 绑定，草稿会点名留下的内容。Settings → Overview 解释该变化并链接到受影响标签页，直到你选 **Don't show again**——它在所有地方静默这些提醒但不移除选择器条目。旧文件作为恢复副本保留，绝不是回退；移除不会使其复活。旧版 Radar 仍读那个全局文件，因此回滚不保留新的按 context 行为。

Metrics、Rightsizing、PVC 用量、Cost（包括 workload 与 application 标签页）及 Argo CD diff/health 视图中缺失连接的提示保留惯常的 **Configure** 动作，并在旧全局设置可为此集群复制时附加说明。Metrics 与 Cost 还会在后端服务于本集群时提示可复制另一 context 的已保存设置；Argo CD 不会，因为重要的是拥有本集群 Application 的那台 server。该动作打开相关 Settings 标签页，绝不导入或保存任何内容。现有错误保持可见，旧连接不保证其后端可达。正常工作的视图不变：自动发现找到可用后端时，Settings → Overview 仍解释变化。这些恢复提示面向本地 CLI/Desktop 配置，不面向运维者管理或嵌入式 Cloud 安装。

集群内 OSS 设置仍由 Helm/运维者控制并在 UI 中只读。Cloud 保持安装级；`clusters.json` 不是 Hub 配置传输通道。

profile 文件与锁以 Unix 模式 `0600` 创建；新建目录用 `0700`。现有目录权限不被更改。header 是明文，未加密：请保护备份与你的 OS 账号。在 Unix 上手动创建或替换文件时请 `chmod 600 ~/.radar/clusters.json`；Radar 不会仅因读取而更改现有文件权限。原子替换防止部分写入，但不保证最新保存在突然断电后幸存。Windows 上用用户目录 ACL 保护访问；Unix 模式不是 ACL 保证。锁面向本地文件系统，未在网络 home 上验证。Windows 上打开的读取器或杀毒扫描可能短暂阻止原子替换。失败的保存保持原文件与运行中连接不变；等读取器结束后重载重试。

共享 OSS/Cloud 配置保持安装级。共享部署的仅 header 配置仍可与其 URL 参数配对；更改已保存 server 要求替换每个继承的 header 源。这些安装不读本地 profile。

跨 origin 的 HTTP 重定向被拒绝，自定义认证与租户 header 也一样。header 需要显式 URL，自动发现期间不发送。[Workload 匹配](workload-metrics.md#automatic-attribution)与 [PVC 作用范围](workload-metrics.md#pvc-usage-scope)描述集群身份检查及其限制。其他基于名称的指标没有这些检查。

集群内 Radar 没有 context 切换器。请为该安装配置集成，在支持处用 Secret 支撑的环境变量存凭据；本地配置持久化不能替代部署配置。

#### 自动 port-forward

<a id="automatic-port-forwarding"></a>

本地运行时，Radar 无法直连集群中发现的服务（Prometheus、Hubble Relay、Calico Goldmane、Caretta 的指标存储、Kubecost、Argo CD）时通过 port-forward 触达。每个 port-forward 是一个 `pods/portforward` 请求，某些集群会审计或告警。

要停止，用 `--disable-auto-port-forward` 启动 Radar，或在配置文件设 `"disableAutoPortForward": true`。它对整个运行期间的每个 context 生效。Prometheus、Hubble 与 Argo CD 发现仍尝试直连 Service。Calico、Caretta 与 Kubecost 发现从你的机器没有直连路径。Radar 无法触达的集成显示为不可用并说明原因。对 metrics（Caretta 流量也读它）、Kubecost 与 Argo CD，在 Settings 保存该集群的 URL 即可使用。Hubble 没有 URL 设置，因此需要到 `hubble-relay` Service 的直连路由。

Agent Substrate 的 API 在未保存端点时总是通过 port-forward 触达；不会先尝试直连。关闭 port-forward 后，请在 [Settings → Agent Substrate](#agent-substrate-connection) 保存端点。

你从 UI 发起的 port-forward，以及你从 UI 或 AI agent 触发的证据收集，仍会打开 port-forward。

占位的 `--prometheus-url` 不起同样作用：它只作用于启动 context，切到另一个 context 就回到发现。

### OpenObserve（本地）

本地 Radar 可以从多个集群共同写入的 OpenObserve organization 读取某集群的指标。连接保存一次，然后逐集群开启。未开启的集群绝不使用 OpenObserve，即使 OpenObserve 里有它的数据。

**在 Settings 中。**打开 Settings → Metrics，选 **OpenObserve** 而非 **Prometheus-compatible**。首次输入 OpenObserve 地址、organization ID（空表示 `default`）、用户或服务账号邮箱及其 token，然后点 **Save changes**。Advanced 里有额外 CA 证书文件与集群标签覆盖。Radar 只在登录成功且在 OpenObserve 中找到本集群时才保存：

- 按集群 ID 找到：保存。
- 仅按集群名找到：按钮要求你确认该名称，确认后保存。
- 未找到：不保存任何内容。Radar 说明原因，列出 OpenObserve 拥有的集群名，并展示如何添加 ID 标签（见下文）。

下一个集群：切过去再选 OpenObserve，Radar 会提供已填好的已保存连接，**Use for this cluster** 为其测试并为该集群保存。对连接的修改作用于使用它的每个集群。地址、organization 与用户不变时留空 token 即保留已保存 token。**Use Prometheus for this cluster**（在 Prometheus-compatible 下）仅对当前集群关闭 OpenObserve；**Remove OpenObserve connection** 移除连接及每个集群的匹配。保存与移除只在 Radar 仅监听本机时可用，共享 `--listen-address` 上不可用。

**从命令行。**同一连接，用 CLI 保存：

```bash
radar openobserve connect --url https://openobserve.example.com --org default \
  --user radar@example.com --token-env OPENOBSERVE_TOKEN [--context NAME] [--yes]
radar openobserve status        # 连接（绝不显示 token）及此 context 的匹配
radar openobserve disconnect    # 移除连接及所有匹配
```

`connect` 保存连接、测试它，并为一个 context（未给 `--context` 时为当前 context）开启 OpenObserve。对其他 context 带 `--context` 重跑；已保存连接被复用。其他参数：`--token`（明文存储）、`--ca-cert FILE`（额外信任的 CA bundle）、`--cluster-label NAME`（Radar 尚不知道的集群标签）。`--token-env` 从环境变量读 token，变量已设置且非空时优先于已保存 token；Settings 会显示该 token 来自那个变量并保留它。

两者都在 `~/.radar/config.json` 保存一个 `openobserve` 条目，仅你可读。在 Settings 输入或用 `--token` 传入的 token 明文存于其中。每个使用 OpenObserve 的集群在 `matches` 中有一个条目，以其 kube-system namespace UID 为键：

```json
"openobserve": {
  "baseUrl": "https://openobserve.example.com", "org": "default", "user": "radar@example.com",
  "tokenEnv": "OPENOBSERVE_TOKEN", "caCertFile": "/path/ca.pem", "clusterLabel": "",
  "matches": { "<kube-system namespace UID>": { "label": "cluster", "value": "prod-eu", "by": "name", "confirmedAt": "2026-11-23T10:00:00Z", "context": "prod-eu" } }
}
```

更改地址或 organization 会移除已保存匹配，因为它们描述的是另一个 organization 的数据。

**匹配。**Radar 按 kube-system namespace UID 识别每个集群。它在 `radar_cluster_uid` 标签（Prometheus remote write）或 OpenObserve collector 的 `k8s_cluster_uid` 中寻找该 UID。两者都没有时，Radar 抽样查询该集群运行中的 Pod，建议它们存储所用的集群名并请你确认（CLI 中 `--yes` 接受）。只有确认过的名称才会被使用，且绝不使用共享默认名 `cluster1` 或其他集群 Pod 也在用的名称。以 `_o2_` 开头的名称也不行：OpenObserve 把其仪表盘占位符（默认 `_o2_all_`，可用 `ZO_DASHBOARD_PLACEHOLDER` 更改）视为"任意值"并丢弃过滤，所以不要用集群名撞它。发送此类名称的 collector 只按集群 ID 匹配。名称匹配带一个长期警告：若另一个集群以同名写入，Radar 无法区分。ID 匹配在 Radar 每次激活该集群时重新查询。

添加 ID 标签让匹配不会失效：

- Prometheus remote write，在 `prometheus.yml` 的 `global` 段：
  `external_labels: { radar_cluster_uid: "<kube-system UID>" }`
  （kube-prometheus-stack：`prometheus.prometheusSpec.externalLabels`）。
  `kubectl get namespace kube-system -o jsonpath='{.metadata.uid}'` 打印 UID。
- OpenObserve：其 collector 已发送 UID。给每个集群唯一的集群名而非 `cluster1`（`k8s.cluster.name` 资源属性）；在此之前 Radar 拒绝只带名称的指标（restarts、HPA 等 kube-state 指标及抓取的磁盘指标）。该名称在最近 7 天内必须独属于本集群，且这些指标只读最近 7 天：14 天图表从 7 天前开始显示它们，更早的查询（offset 或 @ 时间）被拒绝。不得有其他 collector 发送该名称，也不得有其他集群以任何集群标签在该名称下写指标（Radar 检查 `kube_pod_info` 与 `up`，以及该名称下每个有 Pod 的节点都是本集群 collector 报告的节点）。同名重建的集群在旧数据超过 7 天后获得这些指标。

**变化。**对匹配的 context，常规指标视图、rightsizing 与 AI 的 `query_prometheus` 读取 OpenObserve。每个查询都附加本集群的过滤，包括自由 PromQL（查询中对集群标签的过滤与之并存，因此只能收窄答案：`radar_cluster_uid!="<this cluster>"` 返回空），其他集群的序列从答案中剔除。会写入集群标签的查询（`label_replace`、`label_join`、`count_values`）作为调用方错误被拒绝，`scalar()` 也是：其裸数字不带可检查的集群标签，请改查向量（`sum(x)` 而非 `scalar(sum(x))`）。无时间范围的序列或标签查询读最近一小时，因为 OpenObserve 拒绝无范围的查询。指标元数据与指标名列表不可用：OpenObserve 对整个 organization 应答这两者，没有过滤能收窄到单集群。AI 的 `discover_metrics` 在被要求指标名时会说明；命名指标的标签值仍可用。OpenObserve 无数据的图表显示 "OpenObserve has no data for this chart"，Settings → Metrics 在 "OpenObserve · shared connection · matched by cluster ID"（或 "matched by confirmed name"）下把这些指标系列列为 "No data in OpenObserve for: …"。

**`cluster` 标签。**OpenObserve 默认在 remote write 时移除 `cluster` 标签：它是其 HA 去重标签（`ZO_PROMETHEUS_HA_CLUSTER`）。请用 `radar_cluster_uid`，或把集群标签命名为别的，如 `cluster_name`。

**来自 OpenObserve collector 的 CPU 限流。**collector 的 gateway 抓取 cAdvisor，但默认只保留磁盘读写指标，因此 CPU 限流图表显示 "OpenObserve has no data for this chart"。要看到它，把 `container_cpu_cfs_(periods_total|throttled_periods_total)` 加进 collector Helm values 中 `cadvisor` job 的 `keep` 正则（`gateway.receivers.prometheus.config.scrape_configs`）。Helm 替换列表而非合并，所以从 `helm show values openobserve/openobserve-collector` 复制整个 `scrape_configs` 列表，修改该正则，用 `--reuse-values -f <file>` 升级。节点与卷图表尚不读取 collector 的节点与卷指标。

**每个集群的优先级：**为集群开启的 OpenObserve 优先，甚至高于为该 context 手动设置的 Prometheus URL；手动 URL 保持保存，把集群切回 Prometheus 后再次使用。其次是手动设置的 Prometheus URL（Settings 保存的，或其启动 context 上的 `--prometheus-url`），再是自动检测的 Prometheus。未开启的集群继续用自己的 Prometheus。使用 OpenObserve 的集群无法触达它时，指标显示 "OpenObserve unavailable" 而非其他后端的数据。Radar 在启动及每次 context 切换时检查匹配并记住结果五分钟。Settings 中的修改立即生效；CLI 的修改在 Radar 下次切到该 context 或重启时生效。

**版本。**Radar 从 OpenObserve 的 config 端点（`/api/<org>/config`，v1.1 之前是 `/config`）读取版本。v1.2 之前的 OpenObserve 忽略对指标不存在的标签的过滤，因此 Radar 警告并只显示数据带集群标签的指标；其他显示为无数据。v1.1 之前的 OpenObserve 还会从所有集群的序列应答标签查询（某标签的值，如 Pod 名），因此 Radar 在那里拒绝它们。版本读不到时，Radar 保持两项检查开启（标签检查始终开启；指标检查除非测试查询显示存储会过滤）。请升级到 v1.2 或更新。

**服务账号。**OpenObserve 开源版没有只读角色（RBAC 是企业版功能），服务账号也能写。请给 Radar 用专用账号；Radar 只读。

**仅本地。**集群内运行的 Radar 在 Settings 中没有 OpenObserve 选项，忽略该条目并记录 `Ignoring the OpenObserve entry in ~/.radar/config.json: OpenObserve connections are local only`。Radar Cloud 请在 Radar Hub 中连接 OpenObserve。

### Agent Substrate 连接

<a id="agent-substrate-connection"></a>

Agent Substrate 把其 actor、模板与 worker 存在自己的 API server 中，而非 Kubernetes。私有本地 Radar（CLI 或 Desktop，认证关闭，回环监听）在你在 **Settings → Agent Substrate** 中选定读取身份后读取该 API。该区域对提供 Substrate（`ate.dev`）的集群出现，也对仍有已保存连接的集群出现，以便断开。

- **Shared** 以 `ate-system/ate-client` 身份读取，按 `kubectl ate` 不带 `--token-file` 的方式铸造 token。你需要 `ate-system` 中的 `create serviceaccounts/token`。
- **Token file** 发送来自你机器上文件的 bearer token。Radar 每次调用都读文件，轮换的 token 无需重连即被采用。
- **Atespaces**（可选）列出最多 64 个逐个读取的 atespace，用于可读但不能 list 它们的身份。
- **Advanced：**默认 Radar port-forward 到 Service `ate-system/api`，需要你的 Kubernetes 访问能转发到其 Pod，并用集群中 Substrate 的 ClusterTrustBundle 验证服务器证书，你需要 list 它们的权限。**Endpoint**（`host:port`）改为直连。除非提供 **CA file**（PEM），仍用那些 bundle 验证；除非设置 **Server name**，仍校验名称 `api.ate-system.svc`。使用 `--disable-auto-port-forward` 时请设置端点。

选择按 context 保存在 `~/.radar/substrate.json`。它与 `clusters.json` 分开，因为旧版 Radar 拒绝 CLI 与 Desktop 共享的 `clusters.json` 中不认识的集成类型。它只存文件路径，绝不存 token。请从 Settings 保存而非手工编辑。

每个已保存连接记录其保存时的集群。context 后来指向不同集群时，连接暂停，直到你在 Settings 审查新目标并重新确认，或断开。更改已保存凭据的发送目的地（端点、CA 文件或 server name）也会在 Radar 发送前要求确认。

集群内 Radar 与 Radar Hub 上，**Settings → Agent Substrate** 只读：显示安装的设置及你是否可读。运维者在 Helm chart 设置 `substrate.api.*`（参见[安装设置](in-cluster.md#installation-settings)）或对应环境变量：`RADAR_SUBSTRATE_API_ENABLED`（默认 `true`）、`RADAR_SUBSTRATE_ENDPOINT`（默认 `api.ate-system.svc:443`）、`RADAR_SUBSTRATE_SERVER_NAME`（默认 `api.ate-system.svc`）、`RADAR_SUBSTRATE_CA_FILE`（PEM 文件；未设置用 Substrate 的 ClusterTrustBundle）、`RADAR_SUBSTRATE_ATESPACES`（list atespace 被拒时的逗号分隔回退）。谁可读见[认证](authentication.md#agent-substrate-api)。

## 按运行模式的 Workload 指标覆盖

<a id="workload-metrics-overrides-by-run-mode"></a>

Workload 指标与 PVC 用量通常使用自动身份匹配。`--prometheus-single-cluster` 与可重复的 `--prometheus-cluster-label` 为 workload 请求/资源图表、历史、Pod 对比与 PVC 用量取代它。它们还作用于 rightsizing、overview、namespace、Node 与 HPA 图表、diagnose vitals 及来自指标存储的 OpenCost 成本；参见[共享存储中的其他视图](workload-metrics.md#other-views-in-a-shared-metrics-store)。两者都不设置则自动匹配。配置的标签必须存在于每个受影响的指标源上，包括 kubelet 卷统计。参见[作用范围与补救](workload-metrics.md#pvc-usage-scope)。

同一组 `--prometheus-cluster-label` 标签也在 Caretta、Beyla 与 Istio 流量图读取你配置的指标存储时限定其范围。参见[共享指标存储中的流量图](#traffic-map-in-a-shared-metrics-store)。

| 运行模式 | 如何配置显式覆盖 |
|---|---|
| 本地 CLI / `kubectl radar` | 在每次需要的启动中提供参数。这些覆盖没有 `config.json` 键或环境变量等价物 |
| Desktop | 支持自动匹配；这些覆盖不在 Desktop 的参数解析器或 Settings 中暴露。需要显式覆盖请用独立 CLI Radar |
| 集群内 OSS | 运维者通过 Helm/GitOps 提供 `traffic.prometheusSingleCluster` 或 `traffic.prometheusClusterLabels`，在进程启动时应用 |
| Radar Cloud | 安装的运维者配置相同的 Radar Helm values；这不是查看者偏好或 Hub 认证设置 |

更改 Kubernetes 连接、逻辑 metrics 后端或 header 会清除生效的覆盖并恢复自动匹配。到同一已发现 Service 的新本地 port-forward 不算不同后端。只在验证新连接的作用范围后重新应用覆盖。参见[运维者覆盖详情](workload-metrics.md#optional-operator-override)。

### 共享指标存储中的流量图

<a id="traffic-map-in-a-shared-metrics-store"></a>

流量图从你配置的指标存储（`--prometheus-url`、Helm `traffic.prometheusUrl` 或 Settings 保存的 URL）读取 Caretta、Beyla 或 Istio 流量时，会尽量限定在本集群的流量。设置了 `--prometheus-cluster-label` 标签时使用它们，否则使用 kube-state-metrics 为本集群 Pod 携带的集群标签。Radar 自行发现的存储（包括 Caretta 自己的存储）按原样读取。

流量不匹配本集群标签、可能包含其他集群流量、或 Radar 无法检查时，地图会说明并链接到这里。但没有说明的地图也不是证明：Radar 无法确认的单一集群名下的流量、或完全没有集群标签的流量，按原样显示。共享存储中，请在抓取或发送到存储处为每个集群的流量打标签（例如 relabel 规则或 external label），并按与 workload 指标相同的方式设置本集群的标签与值（[按运行模式](#workload-metrics-overrides-by-run-mode)）。流量指标必须携带你设置的每个标签；不带标签的流量不显示。

## 启动 Context

<a id="startup-context"></a>

Radar 启动时落在哪个集群取决于你的启动方式。

**Desktop 应用重新打开你离开时的位置。**启动时选择的 context 及每次成功的 context 切换都记录为 `~/.radar/settings.json` 中的 `lastDesktopContext`，下次启动重连到它——这是关了又开的窗口的自然行为。

**`kubectl radar`、`radar` 与 `radar diagnose --standalone` 从 kubeconfig 的 `current-context` 启动**，与 `kubectl` 一致。紧接 `kubectl config use-context staging` 输入的命令对 staging 运行，几天前在 Desktop 应用中选的集群绝不会重定向它。终端运行也不记录切换，所以你在终端做的任何事都不会移动 Desktop 应用重开的位置。

这种分离不是偏好：记住的集群写在 Desktop 专属的键下，CLI 绝不读取，也没有让 CLI 加入的设置。

要阻止 Desktop 应用重开上次的集群，在 Settings → Connection 关闭 **Reopen on the last used cluster**，或在 `~/.radar/config.json` 设置：

```json
{
  "restoreLastDesktopContext": false
}
```

值得了解的细节：

- 记住的 context 记录其来源 kubeconfig 文件，不只是名字——名字本身不是稳定句柄。加载多个 kubeconfig 时，两个文件可定义同名 context，谁保留不带限定的名字取决于文件读取顺序，因此新增文件可能把该名字交给不同集群。
- Radar 只在精确匹配时重开：同一文件中的同一 context。其他任何情况——context 改名或删除、文件移动或不再加载——改为打开 kubeconfig 的 `current-context`，并在 Diagnostics 中说明。另一文件中的同名 context 不被视为同一集群的证据；失去便利只多一次点击，落错集群代价更大。
- 记住的集群不可达（例如 VPN 断了）时，Radar 报告连接失败而非静默连到别的集群。请从头部另选集群。
- 经 CAPI 连接的集群绝不被记住：其 kubeconfig 是临时文件，下次运行已不存在。
- 关闭记忆在下次 Desktop 启动生效：它清除记住的集群并停止新记录，因此之后再开启是全新开始，而不是重开你几个月前就不用的集群。

## 本地终端 context

每个本地终端标签页显示 Radar 放入其临时 kubeconfig 的 context，终端工具栏中有 **Opened for**。悬停标签可看完整 context 名。这记录终端的启动配置；shell 设置、`KUBECONFIG` 变更与显式命令参数可覆盖它。

在 Radar 中切换集群不影响已运行的本地 shell。为其他 context 打开的终端在现有工具栏显示 **Different context** 与 **New terminal** 动作。悬停提示可看两个完整 context 名。该动作为 Radar 当前显示的 context 打开 shell。每个标签页保留其打开时选择的完整 context。重连只在 Radar 仍选中该 context 时启动新 shell；否则请你切回或为当前 context 开新终端。重连尝试期间标签页保留其之前的 context 标签。Radar 显示不同 context 时 Reconnect 与 Retry 禁用。选中 context 后、首个 shell 启动前，工具栏显示 **Requested**。服务器用其导出的同一快照校验请求的 context，因此标签页打开期间切换 context 不会让该 shell 为不同 context 启动。**Authenticate in terminal** 等动作提供的命令每个标签页只发送一次。重连不重复已发送的命令。连接在发送前关闭时，命令保持待发送到下次连接。

Radar 无法创建临时 kubeconfig 时，现有的原始/继承 kubeconfig 回退仍可用，标签页显示 **Context not confirmed**。该 shell 的 Kubernetes 目标未由 Radar 确立。所选 context 与标签页请求的 context 不同时，提示显示 **Requested context differs**，tooltip 把该请求与已确认的 kubeconfig 区分开。Desktop 应用在没有可用 kubeconfig 时还可打开未确认的恢复 shell。其显式的空 context 意图必须匹配服务器的空活跃 context；一旦选中 context，请为它开新终端。这些检查在打开与重连间保持 context 选择；它们不强制 shell 的实时命令目标，也不检测 kubeconfig context 在同名下被重指向不同物理集群。context 切换在 Radar 更换活跃客户端前失败时，为新 context 请求的终端被拒绝。请完成该连接的恢复、切回之前的 context，或把恢复命令复制到外部终端。Radar 不会用之前 context 的 shell 替代。

## Namespace 选择器

<a id="namespace-picker"></a>

头部右侧有 namespace 选择器。选单个 namespace 聚焦视图，或 **All namespaces** 看你有权限的一切。集群级资源（Nodes、Namespaces、PVs、StorageClasses）在 RBAC 允许时不受选择影响——它们没有可过滤的 namespace。没有自己集群级 RBAC 的 namespace 受限用户完全看不到集群级区域。

选择属于浏览器标签页。一个标签页的选择不改变其他标签页或其他人看到的内容，重载后标签页保留其选择，包括 **All namespaces**。新标签页从本 Radar 上该 kubeconfig context 最近一次选择（任意标签页）开始。本地该最近选择跨重启记忆。共享（启用认证）部署中它存活到 Radar 重启或重连集群，且被 Radar 映射到同一 Kubernetes 用户的所有人共享，因此共享身份下新标签页可能从别人最近的选择开始。

选择在视图间移动时保持生效。它让资源列表为空时，列表会说明你能读的其他 namespace 中该类型有多少，并带 **Show all namespaces** 按钮。Radar 无法完整读取的计数、或受你访问限制的计数显示为 "At least N"。`--namespace-scope` 下 Radar 不持有其他 namespace，列表不再多说。

选择只收窄 Radar 自己的视图，且仅因为 UI 随每个请求发送它。未指名 namespace 的 API 读取（`?namespace=` / `?namespaces=`）绝不继承已记忆的选择：它返回你被允许看到的一切，在设置了 `--namespace-scope` 固定时受其约束。因此同一用户经其他客户端读取——MCP 上的 AI 工具、Radar Cloud 的全舰队视图与后台轮询器、或 `curl`——绝不会被静默收窄到浏览时选的 namespace。少数 UI 界面刻意覆盖你的所有 namespace 而无视选择：⌘K 面板中的 namespace 列表、**My permissions** 对话框、独立 Cost 视图（它禁用选择器）。Home 的 Cost Insights 卡片跟随选择。

在你做出选择前，本地会话默认使用 kubeconfig context 上设置的 namespace（与 kubectl 一致——`kubectl` 会用的同一 namespace，包括经 `kubectl config set-context` 或 `kubens` 设置的）。显式 `--namespace` / `--namespaces` 参数优先于 kubeconfig 值，两者都没有的 context 默认 **All namespaces**。一旦你选择 namespace 或显式选 **All namespaces**，该选择成为此 context 新标签页的起点，不再参考 kubeconfig 值。

选择器列表来自实时 namespace LIST。该 LIST 因 RBAC 以外的原因失败时（常见的是刚切换集群、缓存仍在加载时的超时），Radar 在 namespace 缓存同步后从中应答，否则只用 context 与 `--namespace` 的 namespace 应答。两种情况响应都带 `listFailed`：UI 会反复询问直到 LIST 成功（3s 后开始，退避到 30s），且不会因为可能滞后于刚创建 namespace 的列表而丢掉标签页的选择。

选择器显示你自己的过滤。Radar 本身可能只在部分 namespace 收集某些类型，例如其凭据只能在 `team-a` list Pod。此时选择器旁出现 **Partial** 按钮，除非你只选了 Radar 收集全部类型的 namespace。点击或轻触它（或聚焦后按 Enter/Space）打开面板，列出 Radar 在哪些 namespace 收集哪些内置类型——与限制列表、计数与搜索对其显示类型的报告一致；Esc、点击别处或移开焦点关闭它。超过三个类型的组显示计数，可展开为完整列表。手机上选择器旁没有空间，同一列表改在 namespace 下拉底部。只点名你能看到的 namespace。Radar 无法 list 其收集所在的全部 namespace 时（其 namespace LIST 被拒，或启动时检查的 namespace 被截断），面板补充它可能收集的范围比列出的更多。它也覆盖 Radar 经动态缓存 watch 的内置类型，如 DRA ResourceClaims；自定义资源尚未覆盖。`--namespace-scope` 下选择器已说明 Radar 只 watch 一个 namespace，不再补充。

Radar 以 `--namespace-scope` 启动时，选择器控制进程级缓存范围而不只是视图过滤，因此它对每个标签页与每个用户是同一个设置。带 namespace 的 informer 缓存固定到一个 namespace，集群级资源保持集群范围。本地/无认证会话可通过在同一客户端上打开新连接切换被固定的 namespace。打开失败时 Radar 进入断连，Retry 打开之前的 namespace 固定。启用认证与 Radar Cloud 会话把选择器锁定在启动 namespace，避免一个用户为所有人重塑共享后端缓存。

**仅单 namespace。**`--namespace-scope` 把缓存固定到恰好一个 namespace；暂不支持同时固定多个。传多个（如 `--namespace=a,b`）在启动时以明确错误失败，而不是静默不缓存。固定后 namespace 选择器变为单选，切换把整个缓存重指向新 namespace 而非追加。

### 选择器中缺失的 namespace

你的账号能在某些 namespace 使用资源、但不被允许在集群范围 list namespace 时，Radar 无法发现存在哪些 namespace。选择器只显示已告知 Radar 的 namespace：kubeconfig context 的 namespace 及你配置的任何 namespace。添加你使用的每个 namespace 后重启 Radar：

```bash
kubectl radar --namespaces ns1,ns2,ns3
```

Radar Desktop 不接受命令行参数，请在 `~/.radar/config.json` 设置同一列表（对 CLI 也有效）：

```json
{ "namespaces": ["ns1", "ns2", "ns3"] }
```

Radar 逐个探测所列 namespace 的访问权限，并 watch 每个获授权的 namespace——资源视图随之覆盖全部，而不只是第一个。该列表也是每个用户的初始选择器选择：本地经启动 URL，共享（启用认证）部署中作为用户首个标签页的默认起点。与任何选择一样，它只收窄 UI 视图，不收窄未指名 namespace 的 API 读取。把选择器清回 **All namespaces** 后，新标签页即从那里开始。选择器可在这些 namespace 间切换或同时保留多个选中。

这同样覆盖内置资源类型与自定义资源：CRD（GitOps、Gateway API 等）按类型在同一列表上逐个探测，并在每个获授权 namespace 中 watch。在 Radar 检查过的所有地方都被拒绝的自定义资源类型会保持拒绝一分钟再重查，因此运行期间授予的访问可能要这么久才出现。列表受 `--max-scope-candidates`（默认 20）限制，kubeconfig context 的 namespace 不在列表中时也计入。CLI 不会静默只探测子集，而是带错误退出；Radar Desktop 在窗口中显示错误打开且不连接；用 `~/.radar/config.json` 的 `maxScopeCandidates` 调高上限并重开 Desktop。

## 部分访问下的审计证据

未使用 ConfigMap/Secret 检查区分"观察到使用"与"无使用的证据"。可见的 workload 或受支持控制器的引用确立使用。"未使用"的发现要求相关消费者清单在 Radar 的审计范围内可读、且已对该 namespace 完成初始同步。未知主体既不贡献发现，也不贡献通过/已评估计数。扫描级 `missingInputs` 在因此无法评估时报告 `configmap-references` 或 `secret-references`；仅零发现不能确立完整扫描。

namespace 选择器选定审计主体。对带 Reflector 注解的主体，远程镜像的已授权可见消费者仍可确立源的使用。不可读的跨 namespace 消费者可能阻止证明某 Secret 未使用，即使所有本地 workload 都可见。ClusterIssuer 凭据 namespace 从观察到的 cert-manager 控制器的显式 flag 解析，包括其字面或 downward-API 的 namespace 环境值；未解析的 namespace 为未知。显式 flag 优先于配置文件；不假定任何控制器默认值或不可读的文件值。

这些检查覆盖 Radar 支持的引用字段，而非任意控制器行为。缓存就绪记录的是初始同步，不是持续 watch 的新鲜度；现有扫描 memo 可能滞后证据变化最多五秒。按资源的审计端点仍是发现数组，没有完整性元数据。需要该区分时请用扫描响应或 AI 资源上下文。

### 资源预算检查

缺失 CPU/内存 request 与 limit 的检查同时识别容器资源与 `spec.resources`（或 workload 的 Pod 模板）中的共享 Pod 预算。检查常规容器与可重启 init sidecar；一次性 init 容器被排除在这些效率检查之外。

对无 owner 引用的独立 Pod，Radar 读取存储的、已准入的规格。有 owner 的 Pod 不被这些效率检查直接检查。对 workload 模板，它考虑 request-from-limit 默认化、namespace LimitRange 及可能的共享预算准入行为。这些可能性不一致时，Radar 让受影响的评估保持未知，而不是报告确定的通过或失败。该不确定性阻止评估时，扫描级 `missingInputs` 包含 `pod-resource-defaulting`。这些是配置检查，不是实际消耗的测量。LimitRange 无法 list 时，workload 模板效率检查被跳过，`missingInputs` 包含 `limitranges`。

### 按资源的检查抑制

给发现中点名的资源添加 `radarhq.io/ignore-checks`，值为逗号分隔的检查 ID，例如 `singleReplica,hostNetwork`。对 workload Pod-spec 的发现，把注解放在 Deployment 或其他 owning workload 上，而不只是其生成的 Pod。未知检查 ID 无效。注解随 manifest 传播，为每个读到它的 Radar 抑制匹配的发现；它不为其他资源禁用这些检查。

同一注解放在 Namespace 上会跳过该 namespace 中每个资源的所列检查，其他地方保持开启：

```bash
kubectl annotate namespace batch-jobs radarhq.io/ignore-checks=cpuLimitMissing
```

它与资源自身的注解叠加，不影响 PersistentVolume 等集群级资源。Radar 只在能于集群范围 list Namespace 时应用它；否则那些发现保持可见。启用认证时，不能读 Namespace 对象的用户仍可从隐藏发现计数推断其 namespace 带该注解及所列的检查 ID。

### 存储审查检查

**Efficiency** 中的三个快照检查，姿态优先级为 **Medium**（原始扫描中为 `warning`）：

| 检查 ID | 标记 | 阈值 |
|---|---|---|
| `pvcNoConsumer` | 未观察到消费者的 Bound PVC | 转变时间已知时，距 `Unused=True` 超过 24h；否则 PVC 存在超过 24h |
| `pvcLongPending` | 未观察到消费者的 Pending PVC，包括 WaitForFirstConsumer claim | PVC 存在超过 24h |
| `releasedPV` | 以 Retain 保留的 Released PV，或以 Delete 尚未删除的 PV；Failed PV（claim 删除后回收失败） | Retain：释放后 24h，或释放时间未知。Delete：释放时间已知时 1h 宽限，或最近 24h 内有 `VolumeFailedDelete` 警告时立即。Failed：立即 |

消费者是任何 Pod（包括已完成的）或 Deployment、ReplicaSet、StatefulSet、DaemonSet、Job、CronJob 模板。模板在零副本时也计入，StatefulSet claim 模板的每个序号都计入，包括缩容后留下的。通用临时 Pod 卷也计入。Pending 的 PVC 克隆在 `dataSource` 或 `dataSourceRef` 指名核心 PersistentVolumeClaim 时算作其源 claim 的消费者。`dataSource` 使用目标所在 namespace；`dataSourceRef` 设置了显式 namespace 时用之，否则用目标所在 namespace。Bound 克隆不计入。克隆目标即使有 owner、年轻或正在删除也计入。带控制器 owner 引用的 claim 被排除在审计主体之外。CRD 消费者（如虚拟机）、快照操作与外部消费者可能看不到：**未观察到消费者不等于存储可以安全删除**。

Kubernetes 1.37+ 上，PVC 保护控制器为 Bound claim 设置 `Unused` condition（feature gate `PersistentVolumeClaimUnusedSinceTime`，beta，默认开启）。Radar 在其存在时使用它：

- `Unused=False`（运行中的 Pod 使用该 claim）算作消费者，即使 Radar 未观察到该 Pod。
- `Unused=True` 时，24h 下限从 claim 变为未使用起算而非创建时间，发现报告该 condition 的时间。该时间是近似的：Kubernetes 指出因控制器延迟可能双向偏差。功能刚启用时（例如升级到 1.37 后），每个未使用 claim 的时间戳都是启用时间，因此长期未使用的 claim 会被扣住 24h，然后以较短的年龄报告。
- 观察到的 Pod 与模板仍算消费者，包括零副本 StatefulSet。
- 无 condition 或状态 `Unknown` 保持按创建年龄的行为。缺失绝不意味着 claim 未使用。`pvcLongPending` 不使用该 condition。

namespace 选择器选定 PVC 主体。PV 与 StorageClass 需要调用者的集群级 list 授权；无 PV 授权时，PV 不是该调用者扫描的主体。`pvc-consumers`、`persistentvolumeclaims`、`persistentvolumes`、`pv-deletion-events`、`pv-release-time` 只在该输入缺失导致主体未被评估时出现在 `missingInputs`。仍能让发现触发的缺口改在发现中说明，如 **reclaim policy not visible**、**StorageClass binding mode not visible**、**Deletion warning events not fully visible**。

- Bound PV 算作通过的 `releasedPV` 主体；Available 与 Pending PV 不计入。
- 正在删除的 claim 与卷（设置了 `metadata.deletionTimestamp`）是 `stuckTerminating` 主体，不是存储检查主体：该检查在 5 分钟后标记它们。阻塞的 finalizer 是 `kubernetes.io/pvc-protection` 或 `kubernetes.io/pv-protection` 时，发现解释什么在阻止删除、释放后会发生什么，并警告不要手工移除 finalizer。删除无法取消，所以也不会让你去完成它。
- 消费者清单不可读或未同步的 namespace 中，有观察到消费者的合格 claim、或 `Unused=False` 的 Bound claim 仍通过；其他合格 claim 既非发现也非通过（`pvc-consumers`）。
- 处于 1h 宽限内的 Released Delete PV，事件覆盖不完整（仅当调用者能看到所有 namespace 时才完整）且未观察到当前警告时，为未知：既非已评估也非通过（`pv-deletion-events`）。
- PV 阈值使用距 `status.lastPhaseTransitionTime` 的时间，这也排除了当前阶段之前的警告。无非零转变时间时释放时长未知：无近期删除警告的 Released Delete PV 既非已评估也非通过（`pv-release-time`）；近期警告仍确立失败。Released Retain PV 以 **release time unknown** 与 **PV age** 标记，不暗示 24h 宽限已过。

## 自定义关系规则

Radar 通过 owner 引用、标签选择器及其了解的集成连接资源。你自己的 CRD 常在 Radar 无法解读的字段中指名其他对象，例如 `InternalApp` 在 `.spec.serviceName` 中指名其 Service。关系规则告诉 Radar 哪个字段指名什么。Radar 随后在所有展示关系的地方显示该链接：两个对象的 Related Resources、资源拓扑、AI 资源上下文与 MCP 工具。

规则存在于两处，格式相同：

- **你的机器上**，`~/.radar/relations/` 中任意数量的 `.yaml`、`.yml` 或 `.json` 文件。CLI 与 Radar Desktop 启动时读取该文件夹，文件新增、编辑或删除后几秒内应用。
- **Radar Cloud 中**，整个组织一份文档，每个已连接集群都应用（[见下文](#rules-from-radar-cloud)）。这是集群内安装的 Radar 获得规则的方式。CLI 与 Radar Desktop 只用它们自己的文件。

### 编写规则

规则文件或 Radar Cloud 文档形如：

```yaml
version: 1
rules:
- name: app-backing-service          # unique; lowercase letters, digits, dashes
  source: {group: platform.acme.io, kind: InternalApp}
  label: backend                     # optional link label, up to 40 characters
  ref:
    path: .spec.serviceName          # client-go JSONPath, without braces
    target: {group: "", kind: Service}
- name: app-dependencies
  source: {group: platform.acme.io, kind: InternalApp}
  ref:
    path: .spec.dependencies[*].serviceRef   # objects with name and optional namespace
    crossNamespace: true                     # allow targets in other namespaces
    target: {group: "", kind: Service}
- name: pipeline-outputs
  source: {group: platform.acme.io, kind: Pipeline}
  label: outputs
  ref:
    path: .spec.outputs[*]           # objects naming their own kind
    targets:                         # the kinds a value may name; others are skipped
    - {group: apps, kind: Deployment}
    - {group: platform.acme.io, kind: WorkerPool, scope: namespaced}
```

`path` 是由字段、索引与过滤器组成的 JSONPath，如 `.spec.serviceName` 或 `.spec.backends[?(@.enabled==true)].name`。它找到的值可以是：

- 裸名称，在源的 namespace 中查找；
- `namespace/name` 字符串（对象名不能含 `/`，所以带 `/` 的值总是指名 namespace）；
- 带 `name` 与可选 `namespace` 的对象（`ref.fields` 重命名从中读取的键：`name`、`namespace`、`kind`、`group`、`apiVersion` 均可）；
- 使用 `targets` 时，还携带 `kind` 及 `group` 或 `apiVersion` 的对象，在所列类型中选择。

指名其他 namespace 的值被跳过，并在规则的[状态](#check-that-a-rule-works)中计为 `read_error`，除非规则设置 `crossNamespace: true`；集群级源指名带 namespace 的目标总是需要它。Radar 把自定义目标类型视为带 namespace：对集群级目标，请在 target 上设置 `scope: cluster`，否则其名称永不匹配。

链接只意味着源的某个字段指名了目标。Radar 绝不把它当作依赖、后端、管理或所有权；用 `label` 说明其含义。

### 链接出现在哪里

- **Related Resources**：源上的 References 与目标上的 Referenced By，以规则的 label 命名，如 "References · backend"。Radar 已在其他区域列出的对象（如 Autoscaler 下的 ScaledObject）不重复列出。
- **资源拓扑**：带规则 label 的青色虚线边。带 namespace 的 CRD 对象在其链接到已绘制对象时绘制，每类型最多 50 个，且仅在显示 CRD 时。流量视图尚不绘制这些链接，源是 Deployment 等内置类型的规则在资源拓扑中也不绘制。
- **AI 资源上下文与 MCP 工具**：源上的 `ruleReferences` 与目标上的 `ruleReferrers`，各带规则的 `label`。

应用分组不使用这些规则。

### 检查规则是否生效

<a id="check-that-a-rule-works"></a>

打开规则源类型的一个对象：Related Resources 在 References 下列出目标，目标在 Referenced By 下列出源。

你的机器上，`GET /api/custom-relations/status` 显示 Radar 加载了什么、每条规则找到什么。CLI 与 Radar Desktop 把端口写在 `~/.radar/mcp-port` 第一行：

```bash
curl -s "localhost:$(head -n1 ~/.radar/mcp-port)/api/custom-relations/status"
```

它列出：

- 每个文件，及 Radar 无法使用的文件的问题；
- 生效的规则及其来源文件；
- 对规则读取的每个类型，Radar 是否持有其对象（见下表）；
- 每条规则的计数：源对象、它们指名的目标、Radar 持有多少、一个未持有目标的示例、及无法读取的值（`read_error`）。链接不到任何东西的规则通常读错了字段。

| 类型状态 | 含义 |
|---|---|
| `ready`、`built_in` | Radar 持有该类型的对象 |
| `syncing` | Radar 正在 list 该类型的对象 |
| `not_installed` | 集群不提供该类型 |
| `not_watched` | Radar 可能无法 list 它（通常是 RBAC），或不收集该内置类型，如 `--secret-access none` 下的 Secret |
| `unknown` | Radar 尚未连接集群 |

作用于非 `ready`/`built_in` 类型的规则暂时链接不到任何东西。

Radar 无法使用的文件会被报告，并保持其最后可用版本生效（从未有过则无）；其他文件仍应用。两个文件定义同名规则时，按文件名排序靠前的文件获胜。

### 来自 Radar Cloud 的规则

<a id="rules-from-radar-cloud"></a>

组织 owner 在 Radar Cloud 的 **Settings → Integrations → Your resource kinds** 下为整个组织维护一份规则文档，用 **Add rules** 或 **Edit rules**：从示例开始或加载 `.yaml`、`.yml`、`.json` 文件，保存或删除。保存替换整个文档。有问题的文档被拒绝，每个问题按规则与字段点名。成员可读可下载。

已连接集群几秒内应用保存的文档，离线集群重连时获取。集群需要 Radar 1.22.2 或更新。按[上文](#check-that-a-rule-works)在 Related Resources 中检查规则；无链接时检查该集群的 Radar 能否 list 与 watch 规则的类型（[限制](#limits)）。

从脚本保存文档请用 owner 的个人访问 token（在 **Agents** 页创建）。带 token `GET https://api.radarhq.io/api/orgs` 只列出其组织，把其 `id` 放进地址：

```bash
jq -n --rawfile yaml rules.yaml '{yaml: $yaml}' |
  curl -X PUT -H "Authorization: Bearer rhp_..." -H "Content-Type: application/json" \
    --data-binary @- https://api.radarhq.io/api/orgs/<org_id>/custom-relations
```

对同一地址 `GET` 返回保存的文档，`DELETE` 从每个集群移除它。

### 限制

<a id="limits"></a>

- 单个文件或文档最大 256 KiB，每个对象最多 100 个目标。
- 所有文件或 Radar Cloud 文档中最多 100 条规则，其中读取所有 namespace 的（`crossNamespace` 或集群级目标）最多 20 条。超限的文件保持规则生效。
- Radar watch 规则指名的每个类型，因此作用于超大 CRD 的规则要付出 watch 它的内存代价。
- 集群内安装时，Radar 的 ServiceAccount 必须能 list 与 watch 规则读取的每个类型；把私有 API group 加进 chart 的 `rbac.additionalCrdGroups`。

## Radar Cloud

Radar 无账号即免费且功能完整。头部的 Cloud 按钮提议把集群连接到 [Radar Cloud](https://app.radarhq.io)——可选，其他一切都不依赖它。

少数地方也在本地应用做不到时提及 Radar Cloud：

- 未安装 agent 时，AI 设置屏幕在本地 agent 之后列出 Radar Cloud。
- 共享安装中本地 AI 调查无法运行时，问题列表上方一行说明并点名 Radar Cloud。其 X 永久隐藏它。Settings 的 AI 标签页同样说明。
- 部署到另一个集群的 GitOps 应用链接到 Radar Cloud，在那里两个集群可一起查看。

每处都打开同一个 Cloud 对话框。它们都不自行发送任何内容。某处打开 Cloud 对话框时，对话框的复制请求及你从中打开的链接会点名该提示（见下文，及链接上的 `utm_term`）。

| 变量 | 效果 |
|---|---|
| `RADAR_CLOUD_FUNNEL=off` | 移除 Cloud 按钮及所有应用内 Radar Cloud 提示。`on` 强制开启 |
| `RADAR_CLOUD_HINTS=off` | 移除应用内 Radar Cloud 提示但保留 Cloud 按钮（Helm：`hideCloudHints: true`） |
| `RADAR_HUB_URL` | 连接你自己的 Radar Cloud Self-Managed 控制面而非托管服务 |
| `RADAR_HUB_APP_URL` | 该控制面的 web origin，与 `RADAR_HUB_URL` 不同时设置 |

从命令行连接集群用 `radar cloud install`（Self-Managed 控制面加 `--hub-url`）。`radar cloud install` 与 `radar cloud status` 面向单个集群，因此使用配置的主 kubeconfig 并报告其忽略的已配置目录。无配置源时，使用常规 `KUBECONFIG` / 默认 kubeconfig 加载规则。仅目录的配置必须先添加主 kubeconfig 这些命令才能运行。

不改动地检查集群内 Radar Cloud 安装：

```bash
radar cloud status
radar cloud status --context my-cluster
radar cloud status --context my-cluster --namespace radar --release radar
```

该命令报告安装归属、chart 与镜像、Radar 就绪状态及 Cloud 配置，不打印连接 token。同时传 `--namespace` 与 `--release` 选择精确安装。实时隧道状态由 Radar Cloud 使用所引用 Kubernetes Secret 中的 token 报告。Secret 或 Hub 不可用时，本地安装诊断仍运行。交互终端使用克制的状态颜色；设 `NO_COLOR`（或管道输出）得纯文本。URL、token 与建议命令保持无样式。

### Radar 发送什么

在你把集群连接到 Cloud 之前，Radar 发出以下出站请求，全部发往 Skyhook，均不含你的资源、日志或事件：

- **更新检查**——发往 `releases.skyhook.io`，带 Radar 版本、OS/架构、安装方式、本地还是集群内运行、及 Radar 能确定时的安装时间戳。Radar 缓存发布结果一小时。开发构建跳过浏览器中继，获取发布元数据时只用 release-only 查询。
- **[匿名用量统计](usage-stats.md)**：每天一次，严格 opt-in。
- **Cloud 对话框复制**——仅在你*打开* Cloud 对话框时，获取其中显示的当前条款。它点名对话框显示哪种设置页脚、Radar 本地还是集群内运行、及应用内提示打开对话框时是哪一个（如 `ai-setup` 的固定名称）。不发送任何标识符。`RADAR_CLOUD_FUNNEL=off` 让此请求绝不发生。
- **问卷回答**：仅在你回答应用内 "help us improve Radar OSS" 问卷期间，发往 `usage.radarhq.io/poll`。每次进入下一屏都发送回答，因此中途停止也计数；关闭问卷不再发送。每次发送携带你至今的全部回答、为该次响应生成的随机 ID、及安装的粗粒度事实：Radar 版本、OS、安装方式、本地或集群内、三档安装年龄。更改或跳过的回答替换之前的。不携带安装或浏览器标识符。你的 IP 不与回答一起存储，尽管服务器在传输中看得到。自由文本回答按原样发送，请略去不想分享的内容。只有你在最后一屏添加邮箱并请求通话时才发送邮箱。邮箱与该响应关联以便回复，存入我们的 CRM 并标记来自问卷。不会因此订阅营销邮件。问卷最多每 90 天提供一次，且需使用满两周及五个不同日子之后，只到内置于 Radar 的该轮结束日期为止。共享 Radar（集群内、登录后、或他人可达的地址上）对每个查看者分别提供，无论其用量统计设置，且仅在登录后提供通话。开发构建、Radar Cloud 或带 `--cloud-url` 时绝不提供。`RADAR_POLL=off` 关闭它（集群内经 chart 的 `env` value 设置）。

用 `--no-version-check`、`RADAR_DISABLE_VERSION_CHECK=1`（或 `true`）、或 `~/.radar/config.json` 的 `"noVersionCheck": true` 禁用自动版本检查。配置项对 CLI 与 Desktop 都有效，包括从 Finder 或 Dock 启动的 Desktop。这些控制同时停止自动发布查询与集群内浏览器中继。Desktop 的 Help > Check for Updates 仍可用，点击时做一次新鲜查询，即使自动检查已禁用。它报告可用更新、已是最新或查询失败，并不改动自动检查设置。`DO_NOT_TRACK` 不影响版本检查；[用量统计](usage-stats.md)单独控制。

Helm 部署用 chart 现有的环境变量支持：

```yaml
env:
  - name: RADAR_DISABLE_VERSION_CHECK
    value: "1"
```

独立 Radar 不把你的集群数据发往任何地方：它直接与你的 Kubernetes API 通信，读取的一切留在你的机器上。

把集群连接到 Cloud 才改变这一点，而这正是连接的目的——Radar 向 Hub 打开出站隧道，让团队无需每人持有 kubeconfig 访问即可看到相同视图。是否连接是与上述请求分开的问题。

## 相关文档

- [CLI 参考](https://radarhq.io/docs/configuration/cli)——命令与面向运维者的参数
- [集群内部署](in-cluster.md)——用 Helm 把 Radar 部署进集群
- [认证与授权](authentication.md)——共享部署的 Proxy 与 OIDC 认证

## 附录：环境变量速查表（翻译补充）

> 本附录不属于英文原文，由译者基于源码（`cmd/explorer/main.go`、`internal/`、`pkg/` 中的非测试代码）整理，覆盖 Radar 实际读取的全部环境变量。标注**（补充）**的条目未在英文 `configuration.md` 中出现。通用优先级：显式 CLI 参数 > 环境变量 > `~/.radar/config.json`。

### 与启动参数等价（显式参数优先）

| 变量 | 等价参数 / 说明 |
|---|---|
| `RADAR_ALLOWED_HOSTS` | `--allowed-hosts`，未认证共享监听额外接受的 Host |
| `RADAR_TRUSTED_ORIGINS` | `--trusted-origins`，额外信任的 Origin |
| `RADAR_RBAC_NAMESPACES` | `--rbac-namespaces`，SA 被授权的完整 namespace 列表（Helm 设置） |
| `RADAR_CONTEXT_SWITCH_TIMEOUT` | `--context-switch-timeout`，目标连通性检查与同步切换期限 |
| `RADAR_FIRST_PAINT_BACKSTOP` | `--first-paint-backstop`，初始关键缓存同步等待上限（默认 5m） |
| `RADAR_NAMESPACE_LIST_TIMEOUT` | `--namespace-list-timeout`，namespace LIST 超时（默认 5s） |
| `RADAR_MAX_SCOPE_CANDIDATES` | `--max-scope-candidates`，namespace 回退探测上限（默认 20） |
| `RADAR_DISABLE_VERSION_CHECK` | `--no-version-check`，`1`/`true` 禁用自动版本检查 |
| `RADAR_MCP_READ_ONLY` | `--mcp-read-only`，仅暴露只读 MCP 工具 |

### 认证凭据（补充）

| 变量 | 说明 |
|---|---|
| `RADAR_AUTH_SECRET` | 会话 cookie 的 HMAC 密钥（等价 `--auth-secret`，避免出现在 `ps` 中；未设时自动生成） |
| `RADAR_OIDC_CLIENT_SECRET` | OIDC client secret（等价 `--auth-oidc-client-secret`） |
| `RADAR_AUTH_K8S_CREDENTIALS` | 等价 `--auth-k8s-credentials`：`impersonate`（默认）或 `user-token`（需 `RADAR_CLOUD_MODE` 与已验证隧道） |

### Radar Cloud / Hub

| 变量 | 说明 |
|---|---|
| `RADAR_CLOUD_URL` | （补充）等价 `--cloud-url`，Hub WebSocket URL（如 `wss://api.radarhq.io/agent`） |
| `RADAR_CLOUD_TOKEN` | （补充）等价 `--cloud-token`，安装流程签发的连接 token（`rhc_...`） |
| `RADAR_CLOUD_CLUSTER_NAME` | （补充）等价 `--cluster-name`，Cloud 中显示的集群名 |
| `RADAR_CLOUD_HUB_URL` | （补充）等价 `--cloud-hub-url`，用 enrollment key 加入的 Hub https 地址 |
| `RADAR_CLOUD_ENROLLMENT_KEY_FILE` | （补充）等价 `--cloud-enrollment-key-file`，存 enrollment key（`rhe_...`）的文件 |
| `RADAR_CLOUD_CA_FILE` | （补充）等价 `--cloud-ca-file`，enrollment 模式下额外信任的 Hub CA PEM 文件 |
| `RADAR_CLUSTER_NAME_PREFIX` / `RADAR_CLUSTER_NAME_SUFFIX` | （补充）等价 `--cluster-name-prefix` / `--cluster-name-suffix`，enrollment 模式自选集群名的前后缀 |
| `RADAR_CLOUD_INSECURE_SKIP_VERIFY` | （补充）等价 `--cloud-insecure-skip-verify`，`true` 跳过 Hub 隧道 TLS 验证（仅限自签名试用） |
| `RADAR_CLOUD_MODE` | （补充）Cloud 形态开关；强制 auth-mode 为 proxy，信任隧道供给的身份头 |
| `RADAR_HUB_URL` | 连接自托管 Radar Cloud Self-Managed 控制面 |
| `RADAR_HUB_APP_URL` | 该控制面的 web origin（与 `RADAR_HUB_URL` 不同时） |
| `RADAR_CLOUD_FUNNEL` | `off` 移除 Cloud 按钮与全部应用内提示；`on` 强制开启 |
| `RADAR_CLOUD_HINTS` | `off` 仅移除应用内提示，保留 Cloud 按钮 |
| `RADAR_CLOUD_OWNER_ACCESS` | （补充）Cloud owner 访问名单（逗号分隔） |
| `RADAR_CLOUD_OWNER_ACCESS_SETUP` | （补充）owner 访问引导的 JSON 配置 |
| `RADAR_HELM_RELEASE` | （补充）Helm release 名，供 Cloud 启动解析定位自身安装 |
| `MY_POD_NAMESPACE` | （补充）Pod 所在 namespace（Helm downward API 注入），供 Cloud 启动解析使用 |

### 存储

| 变量 | 说明 |
|---|---|
| `RADAR_TIMELINE_POSTGRES_DSN` | PostgreSQL DSN，**仅运行时**，绝不写入 `config.json` |

### 集成（声明式部署，设置后 UI 只读）

| 变量 | 说明 |
|---|---|
| `RADAR_ARGOCD_TOKEN` | （补充，见 gitops.md）Argo CD API token |
| `RADAR_ARGOCD_TOKEN_FILE` | （补充）存 Argo CD token 的文件（挂载 Secret） |
| `RADAR_ARGOCD_URL` | （补充）显式 argocd-server URL |
| `RADAR_ARGOCD_INSECURE_TLS` | （补充）`true` 跳过 Argo CD TLS 验证 |
| `RADAR_COST_SOURCE` | 成本源覆盖：`auto`/`prometheus`/`kubecost` |
| `RADAR_KUBECOST_URL` | Kubecost Aggregator URL |
| `RADAR_KUBECOST_API_KEY` | Kubecost API key（`X-API-KEY`） |
| `RADAR_KUBECOST_CLUSTER_ID` | Kubecost 集群 ID |
| `RADAR_ECR_REGISTRIES` | 启用 ECR 私有仓库访问的 registry 主机列表；旧名 `RADAR_JAVA4SHELL_ECR_REGISTRIES`（补充）仍兼容 |
| `RADAR_SUBSTRATE_API_ENABLED` | Agent Substrate API 开关（默认 `true`） |
| `RADAR_SUBSTRATE_ENDPOINT` | Substrate API 端点（默认 `api.ate-system.svc:443`） |
| `RADAR_SUBSTRATE_SERVER_NAME` | TLS 校验名（默认 `api.ate-system.svc`） |
| `RADAR_SUBSTRATE_CA_FILE` | 额外 CA PEM 文件；未设用 ClusterTrustBundle |
| `RADAR_SUBSTRATE_ATESPACES` | list 被拒时逐个读取的 atespace 逗号列表 |

### 运行时行为

| 变量 | 说明 |
|---|---|
| `RADAR_OPERATOR_SETTINGS_FILE` | 共享实例的 operator 设置文件（认证开启后 Settings 只读） |
| `RADAR_PPROF` | `true`/`false`（或 `1`/`0`）覆盖 `/debug/pprof` 自动策略 |
| `RADAR_COMPRESS_LEVEL` | （补充，见 in-cluster.md）gzip 级别，默认 1，`0` 关闭，2–9 换带宽 |
| `RADAR_POLL` | `off`/`false`/`0`/`no` 关闭应用内问卷 |
| `RADAR_USAGE_REPORTING` | （补充）`on`/`off` 强制匿名用量统计开关，优先于用户选择 |
| `RADAR_IMAGE` | （补充，见 reachability.md）reachability 探测 Job 用的 radar 镜像（Helm 设置） |
| `GOMEMLIMIT` | （补充）未设时 Radar 自动按 cgroup 内存限额设置（`internal/memlimit`） |

### AI 调查

| 变量 | 说明 |
|---|---|
| `RADAR_AI_CLI_BIN` | 指定 agent CLI 完整路径；设置后只用该 CLI |
| `RADAR_AI_MAX_TURNS` | （补充）单次调查的最大 agent 轮数 |
| `RADAR_AI_TURN_TIMEOUT` | （补充）单轮超时（Go duration 格式） |

### MCP 安全与限制

| 变量 | 说明 |
|---|---|
| `RADAR_MCP_TRUSTED_ORIGINS` | `/mcp` 专用信任 Origin（独立于 `RADAR_TRUSTED_ORIGINS`） |
| `RADAR_MCP_DISABLE_LOCALHOST_PROTECTION` | （补充）`1` 关闭 MCP localhost 保护（仅限受控环境） |
| `RADAR_MCP_DISABLE_ORIGIN_PROTECTION` | （补充）`1` 关闭 MCP Origin 保护（仅限受控环境） |
| `RADAR_MCP_PROM_MAX_RESPONSE_BYTES` | （补充）MCP Prometheus 查询响应字节上限 |

### 调试与内部使用（补充）

| 变量 | 说明 |
|---|---|
| `RADAR_DEBUG_SYNC_DELAY` | 模拟缓存同步延迟（测试/调试用） |
| `RADAR_APPIMAGE_KEYS` / `RADAR_APPIMAGE_ORIG_*` | Desktop AppImage 子进程环境恢复，内部使用，勿手动设置 |
| `RADAR_RELAUNCH_AFTER_PID` | Windows 更新器重启等待，内部使用 |

### 标准与第三方变量

| 变量 | 说明 |
|---|---|
| `KUBECONFIG` | 标准 kubeconfig 路径（可多文件）；优先级见[集群连接优先级](#cluster-connection-precedence) |
| `KUBERNETES_SERVICE_HOST` | Kubernetes 自动注入，触发集群内配置检测 |
| `NO_COLOR` | CLI 终端输出禁用颜色 |
| `DO_NOT_TRACK` | 不影响版本检查；用量统计单独控制 |
| `CODEX_API_KEY` / `OPENAI_API_KEY` | （补充）设置后 Radar 跳过 Codex 登录状态检查 |
| `WEBKIT_DMABUF_RENDERER_FORCE_SHM` | （补充）Linux NVIDIA 渲染修复，见 [Linux 桌面渲染](#linux-desktop-rendering) |
| `RADAR_GKE_AUTH` | 非 Radar 直接读取：仅是 GKE 示例中配合 `--prometheus-header-from-env` 使用的自定义变量名 |

> 测试专用变量（如 `RADAR_UPDATE_GOLDEN`、`RADAR_TEST_PROMTOOL_IMAGE`、`RADAR_TIMING_TESTS`）不影响运行行为，未列入。