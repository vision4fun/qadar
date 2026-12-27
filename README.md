# Qadar — Radar 多集群网关

> **The missing radar UI for aliyun ACK, with a built-in MCP server for your AI agent.**


本项目基于 [skyhook-io/radar](https://github.com/skyhook-io/radar)（Apache-2.0，以 git submodule 引入），在其之上构建多集群 Kubernetes 可视化网关，面向阿里云 ACK 场景补齐上游缺失的能力：引导式工作负载运维（创建/编辑、灰度发布、弹性伸缩、混合调度、网络策略）、ACR 镜像仓库与凭据管理、ACK 成本套件接入、细粒度授权与生产写保护、节点与命名空间治理，并全量汉化。登录支持 OIDC / 钉钉扫码 / 飞书授权三选一；每个集群的 Radar 内置 MCP server 经网关统一认证后直接供 AI Agent（Qoder / 千问办公 / Claude / Cursor 等）使用，配合可吊销的 Personal Access Token 一次配置长期可用。

> tips： `co-radar` 谐音 **Qadar**

## Highlights

- **多集群**：一个入口纳管任意多个集群，顶栏一键切换；每集群一个 Radar 子进程，网关按 `/c/<name>/` 路由，登录上收（OIDC / 钉钉 / 飞书，单回调），数据面权限完全委托各集群 RBAC。
- **非侵入**：`radar/` 是纯净上游 submodule，工作树恒干净。后端用 `go build -overlay` 注入，前端用 vite transform 按锚点注入补丁（锚点命中数 ≠ 1 即构建失败，防止上游漂移静默破坏）。跟随上游升级只需 rebase submodule。
- **不增加依赖**：Go 侧零新增模块依赖（overlay 映射进 radar 自己的 `go.mod`，`internal/auth` 等直接复用）；前端零新增 npm 依赖（借道 radar 的 `node_modules`）；唯一外部状态存储是一个 PostgreSQL。
- **内置 MCP server**：每集群 `/c/<name>/mcp` 经网关认证直达；MCP 接入弹窗内嵌 PAT 管理（创建 / 吊销 / 一键复制 `mcpServers` JSON 配置），Bearer 认证、SHA-256 落库、即时吊销、绝不透传给子进程。
- **ACK 场景增强**：引导式创建/编辑 Deployment、Set Service / Set Ingress（ALB 全量注解）、ALB 交互式灰度、原地转 Rollout 与反向转换、HPA/CronHPA/AHPA、ACK 混合调度、网络策略、ACR 级联镜像选择与免保存试连、凭据管理、批量节点标签、命名空间配额与 PodSecurity 基线（详见[功能详解](#功能详解)）。
- **ACK 成本套件零配置接入**：子进程答「无成本源」时，网关自动探测集群的 ACK Cost V2 并映射注入成本视图，无需 AK/SK；CPU/内存权重可在成本页滑块热调。
- **企业登录与写保护**：钉钉扫码 / 飞书授权免 IdP 直连，部门同名自动授权；生产集群写操作默认二次确认，可升级为双人审批（服务端拦截，批准后按申请人的当前权限执行）。
- **全量汉化与 Qadar 品牌**：约 3000 条词典，运行时递归翻译 + 构建期注入，覆盖上游 UI、全部新增功能与 MCP 工具目录/参数说明；K8s 资源类型名保留英文；自有 logo 与浅色主题，默认隐藏上游社区/推广入口。

## 架构

```
浏览器 / AI Agent (MCP)
        │  网关会话 cookie 或 PAT (Bearer)
        ▼
┌──────────────────────────────────────────────┐
│  radar-multicluster 网关                      │
│  · 登录上收：OIDC / 钉钉 / 飞书（单回调）     │
│  · 超管/授权/审批/配额/ACR/凭据/成本 API      │
│  · 反向代理 /c/<name>/ → 子进程               │
│    - 注入身份头，剥离伪造头与 Authorization   │
│    - 注入 capabilities.multiClusterGateway    │
│    - 非超管读面脱敏（connection/config 等）   │
│    - 节点可见性过滤 / ACK 成本注入            │
└──────────────┬───────────────────────────────┘
               │ 每集群一个子进程（回环端口）
   ┌───────────┼───────────────┐
   ▼           ▼               ▼
 radar(prod)  radar(staging)  radar(...)      ← 纯净上游二进制
   │           │               │                --auth-mode=proxy
   ▼           ▼               ▼                内置 MCP server
 ACK 集群 A   ACK 集群 B      集群 ...
```

状态（集群清单、登录用户、超管、授权、写审批、配额申请、ACR 配置、PAT、子进程参数）全部持久化在 PostgreSQL，网关重启自动恢复并拉起子进程；凭据（Secret）与节点标签以集群对象为唯一事实源，网关不建镜像表。

## 功能详解

以下均为本网关新增、上游 Radar 没有的能力。启动参数、API 契约与 CLI 细节见 [docs/multicluster.md](docs/multicluster.md)。

> 接集群的操作步骤另见 [docs/onboarding.zh-CN.md](docs/onboarding.zh-CN.md)：云侧要装哪些组件、Prometheus 怎么授权、
> 安全组为什么要放行 kubelet 端口，以及一份容易漏掉的配套项清单。

下面每节配了实际界面截图，取自一套真实环境：ack 集群、default 命名空间、nginx 工作负载。写操作一律只打开表单到审查前一步就取消，没有真正提交；个别功能（扩缩容、ACR tag）受集群现状限制，图注里会说明。

### 多集群纳管与切换

- **纳管**：Settings → Multi-Cluster（仅超管可见）填集群名（小写字母/数字/连字符，成为 `/c/<name>/` 路径）+ 粘贴 kubeconfig + 可选 context，提交即写 PostgreSQL 并拉起子进程；启动失败自动回滚记录，不留半纳管状态。同一表单可一步配好 Prometheus、生产写保护与子进程启动参数。
- **Prometheus / ARMS 接入**：每集群独立配置地址与 Authorization 头（只写不读，永不回显）；多集群共用一套 Prometheus 时可声明「单集群信任」或 `cluster=<label>` 断言，替代子进程的自动身份匹配（两者互斥；换后端时断言自动失效，需重新声明）。
- **删除**：先停止子进程，再删除该纳管记录独有的 PostgreSQL Timeline schema 和集群记录；失败保留记录供重试。项目/授权行随记录清理，本网关拥有的 RBAC 绑定与状态目录按卸载流程清理。同名重新纳管从空 Timeline 开始。
- **重启恢复**：网关重启从 PG 恢复全部集群并拉起子进程；会话密钥也持久化在 PG，重启不掉线。
- **切换与落地**：顶栏集群切换器替换上游 context 切换器；访问 `/` 直接回到上次访问的集群（`radar_mc_last` cookie，有效期一年），无记录则进第一个有授权的集群；零集群时出网关自带的中文 setup 页，纳管后每秒探活、子进程就绪才跳入；删除当前集群、其他标签页删掉你正在看的集群、整页刷新落到已删集群，均有自动跳转兜底。
- **子进程运维**：日志不落盘，带 `[child <集群名>]` 前缀并入网关日志流；崩溃由 supervisor 退避自动重启；每集群私有状态目录与隔离 HOME，kubeconfig 以粘贴内容 pin 住（不改源文件）。

![多集群页：ack 与 test 两个已纳管集群](docs/images/01-clusters.png)

多集群页：已纳管集群行内三个图标分别编辑指标连接、启动参数和删除，下方是纳管表单入口。

![顶栏集群切换器](docs/images/02-cluster-switcher.png)

顶栏切换器展开后的集群列表，替代上游的 context 切换。

![集群编辑面板：生产写保护与 Prometheus 接入](docs/images/03-cluster-prometheus.png)

集群编辑面板：生产写保护开关与策略下拉、kubeconfig、Prometheus 地址、只写不读的 Authorization 头，以及共用后端时的单集群信任断言。

### 登录与身份（OIDC / 钉钉 / 飞书，三选一）

- **OIDC**：标准 IdP（Dex / Keycloak / 企业 IdP）。登录由网关统一持有，IdP 侧只需注册一个回调 `<public-url>/auth/callback`，子进程完全不接触 IdP。
- **钉钉扫码**：内置钉钉方言直连（钉钉不是标准 OIDC），无需任何 IdP 容器。username 优先企业通讯录邮箱（`org_email` → 通讯录 `email`），通讯录无邮箱或查询失败时回落个人绑定邮箱，两者都空拒绝登录；可选 corpId 限定仅本组织成员可登录（授权页限定 + 回调二次校验）。
- **飞书授权**：同形内置实现。username 优先企业邮箱 `enterprise_email`、个人邮箱兜底；可选 tenant_key 限定仅本租户成员。
- **部门 → 项目自动授权**：登录时沿部门祖先链取钉钉「部门编码 code」/ 飞书「自定义部门 ID」，与**已存在的同名项目**匹配，自动成为该项目 readonly 成员。含子部门（映射父部门即覆盖全部子部门）；只匹配已存在项目，不会按部门刷出空项目；登录时快照（调岗/离职/改编码需重新登录才生效）；通讯录链任一步失败即本次零部门 groups（fail-closed），登录本身与手工授权不受影响。
- **会话与账号停用**：三种模式均使用 HMAC Cookie（4 小时滑动续期，自最近一次成功认证起最长 12 小时）。Cookie 和 PAT 都按网关当前身份与授权校验，不会触发 SSO 同步。不会首登自举；首次安装须用 `admins add` 预置超管。`admins disable/enable <username>` 停用或恢复账号；停用后 Cookie/PAT 的新请求均拒绝，已有长连接不强制断开。

![我的权限页](docs/images/04-my-access.png)

我的权限：当前身份在所选命名空间的生效权限，由 SelfSubjectRulesReview 实时算出，三种登录模式看到的都是同一张页。

### 超级管理员与读面脱敏

- 名单存 PG `radar_mc_admins`，**无需任何启动参数**；表空时第一个带有效会话的请求原子自举（advisory lock 并发安全），之后不再自动加入。
- Settings → Access → Users 内直接「设为管理员 / 撤销管理员」（撤销二次确认），也可按 username 预添加从未登录过的用户；**最后一名超管禁删**防锁死。
- **RBAC 自动对账**：每集群维护 `radar-multicluster-admins` → `cluster-admin` ClusterRoleBinding；纳管、增删超管、启动时对账，运行期每 30 秒检测名单变化、每 5 分钟全量兜底，失败标记并重试，CLI/直接改库的带外变更半分钟内收敛，无需重启。只认「`managed-by` 标签 + roleRef 精确匹配」为自己所有，异主同名绑定绝不改删，仅告警。
- **break-glass 恢复**：唯一超管失联（IdP 账号被删、username 变更）时，用离线 `admins list/add/remove` 子命令直接维护名单——只需 DSN，不需 OIDC、不需启动网关，不新增 HTTP 攻击面。
- **进程级运维门控**：`connection/retry` 会重建 informer 缓存并断开该实例上所有用户的 exec/port-forward 会话，K8s RBAC 无法表达「能否折腾共享进程」，故保留给超管。
- **非超管读面脱敏**：反代出口改写子进程的 `connection` / `contexts` / `config` 响应——剥除 kubeconfig 元数据（user/source/awsProfile/含账号 ID 的 EKS ARN 等）、Prometheus/Kubecost/ArgoCD/OpenObserve 端点与 token、自由文本错误里的 API server URL；保留「已配置」布尔信号与功能字段，有授权的非超管 UI 不受影响。身份缺失或名单查询失败一律按非超管处理（fail-closed）。

![用户总览与超管管理](docs/images/05-admins.png)

用户总览：超管徽标、每人在各集群的生效授权徽标，右侧设为/撤销管理员，底部可按 username 预添加从未登录过的用户。

### 细粒度授权（User–Project–Namespace）

- **模型**：用户 —(成员, 角色)→ 项目 —(纯 scope 关联)→ namespace；另有用户 → (集群, namespace) 的直接授权。项目是**集群内资源**（主键 `(cluster, name)`），只能关联本集群的 namespace，新纳管集群不继承其他集群的项目与授权。
- **角色只挂在用户上**：`readonly` → 内置 ClusterRole `view`（可读工作负载/配置，**不可读 Secret**）；`ops` → 内置 `edit`（可读写工作负载/配置/Secret，不可改 RBAC/ResourceQuota）。跨来源（多项目 + 直接授权）取最高档。
- **执行态落集群 RBAC**：每集群每 namespace 两条固定名 RoleBinding（`radar-multicluster-readonly` → `view`、`-ops` → `edit`），同样带所有权标签保护；子进程照常 impersonate 真实用户做 SAR，审计日志保留真实身份，撤权即时生效。目标 namespace 不存在时自动创建并启用 Pod Security `baseline`，保留更严格的 `restricted`；不合规的现有命名空间不下发新增 `ops`。
- **三层无状态对账**：启动全量 + 每 5 分钟全量 + 变更/失败后 30 秒快速重试；期望态只以 PG 为准，不依赖进程内状态，集群短暂不可达不阻塞管理操作。
- **集群可见性**：集群名不保密（登录用户切换器里见全量列表），但**进入按授权拦截**：非超管只能进入有 ≥1 条授权的集群；无授权访问出中文 403 提示页（附全部集群链接、标出可访问项，非死胡同），数据面 API 仍返回纯 JSON 403。网关不向普通用户授予集群级 Node 或 Node 指标读取权限；租户 Nodes 页面仅列出标签 `namespace` 与当前授权精确匹配的节点名、归属、就绪与可调度状态。原生 Nodes 与标签管理保留给超管。
- **SSO groups 同步**：约定 `radar:<cluster>:<project>[:ops]`（前缀可配），登录即注册用户、项目不存在且集群已纳管时自动创建；只在经验证的新登录回调对账 `source='sso'` 成员行，**手工授予永远优先**；未纳管集群的组直接忽略。
- **管理入口**：Settings → Access（超管）先选集群 → 项目建删 → 项目详情（成员增删改角色、关联本集群 namespace）→ 用户总览（每人在各集群的生效权限、最后登录）→ 勾选用户批量加入当前集群的某项目某角色 → 用户直接授权（跨集群）。namespace 一律**实时下拉选择**（集群不可达则禁用授权并提示）；建项目时「自动关联同名命名空间」默认开启（不存在则创建），结果以 `created/exists/error` 明示。
- **离线 CLI**：`projects` / `grants` 子命令仅凭 DSN 维护项目、成员、关联与直接授权，运行中的网关半分钟内对账。
- **本人视角**：`GET /api/me/grants` 返回自己的生效授权并标注归因（direct / project:<name>）。

![项目列表与创建表单](docs/images/06-access-projects.png)

项目列表与创建表单：先选集群，建项目时默认自动关联同名命名空间（不存在则创建）。

![项目详情：成员与命名空间](docs/images/07-access-project-detail.png)

项目详情：成员角色（只读 view / 运维 edit）与关联命名空间分两块管理，角色只挂在成员上。

### 命名空间治理与配额

- **配额用量面板**（容量页）：按子进程 RBAC 诚实口径展示当前用户可见 namespace 的 ResourceQuota 用量与限额。上游容量页对集群级节点无权限的用户会 403 早退，网关把配额面板与该早退块放在同一滚动列——命名空间级用户（正是面板的目标人群）仍能正常使用。
- **配额扩容申请 → 审批**：普通用户（ops 本就无权改 quota）在面板发起扩容申请并填理由；超管在同页审批，批准后网关用自己的 kubeconfig 合并写入 ResourceQuota；申请可撤销，批准失败留错误详情并可重试。
- **创建命名空间**（超管）：面板右上角 Create namespace，新 namespace 出生即带 `pod-security.kubernetes.io/enforce: baseline` 与所有权标签，可选同步播种名为 `radar-quota` 的 ResourceQuota（CPU 核 / 内存 Gi / Pod 个数固定单位表单，留空即不建）；重名 409，配额写入失败明示部分成功。
- **PSA 状态与一键切换**：每行以盾牌图标标记保护状态（绿=baseline 已启用、灰=未打标、琥珀=其他级别），悬浮解释准入层具体拒绝什么（特权容器、hostPath、host 命名空间、hostPort、超白名单 capabilities、Unconfined seccomp）；旁侧按钮单击即设置/清除 enforce 标签（warn/audit 与外来标签不动）。
- **为什么需要它**：ops 绑的是内置 `edit`，RBAC 表达不了「不许 privileged/hostPath」这类字段级限制——普通用户本可自建特权 Pod 拿节点 root。PodSecurity 准入在 API Server 层拦截，覆盖所有客户端（含绕过网关的 kubectl 直连），才是真正的边界。
- **资源视图创建也默认受保护**：经 `resources/apply` 提交的 Namespace 清单（创建对话框、YAML apply、GitOps 引导）在转发前自动注入 `baseline`，显式写了其他档位的尊重原值；dry-run 预览同样注入，审批重放携带同一标签。

![容量概览与命名空间配额面板](docs/images/08-quotas.png)

容量页：上方概览的可分配容量与节点数按真实节点统计，ECI 虚拟节点不计入；下半部分的配额面板用盾牌图标标记 PSA 状态，右侧启用/停用防护与申请配额，超管另有创建命名空间入口。

### 生产集群写保护（二次确认 / 双人审批）

- 每集群可标记为**生产集群**，一律带写保护、不提供「直写」档；策略默认 `confirm`，可升级为 `dual`。策略是网关侧状态，保存**即时生效、不重启子进程**；集群列表行显示徽标。
- **`confirm`**：reviewed apply 落地前弹窗列出集群名与目标资源清单，须本人确认。
- **`dual`**：服务端拦截 Tier-1 单资源写入（`POST /api/resources/apply` 与资源 PUT/DELETE；不拦 dry-run），保存在 PostgreSQL 并返回 403 `approval_required`。多资源清单和现有 UI 的批量删除、重启、扩缩容被拒绝；普通单项扩缩容、exec、port-forward、MCP 等不属于 Tier-1。相同的待审提交复用原待审单。
- **审批资格**：申请人和审批人必须不同，两人都须具备当前网关授权及 Kubernetes 对目标资源的操作权限；集群级资源仅超管可提交及审批。无法确定单一目标时拒绝请求。
- **执行与核对**：PostgreSQL 先原子认领，再按申请人身份执行。若撤销先成功则不会写入。执行中显示 `Executing`；超时或结果不明显示 `Needs verification`，须核对真实资源，不自动重试，也不能再次批准原单。

![生产集群开关与策略下拉](docs/images/09-cluster-production.png)

集群编辑面板里的生产写保护行：开关加策略下拉（二次确认 / 双人审批），保存即时生效、不重启子进程。

### 节点治理与可见性

- **归属 label**：真实 Node 上的裸键 `namespace`（值为单个 namespace 名）是唯一事实源，网关不建表镜像；kubectl/YAML 可见、随集群持久。
- **可见性规则**：超管全量；非超管「节点可见 ⇔ 带该 label 且值 ∈ 自己在该集群的生效授权 namespace 集合」，未打标节点不可见；身份缺失、授权查询失败、节点缓存刷新失败一律不可见任何节点（fail-closed）。
- **RBAC 前提**：为所有有授权的非超管同步集群级只读绑定（ClusterRole `radar-multicluster-node-reader` + Binding `-node-readers`，含 `metrics.k8s.io`），子进程能力探测才放行 Nodes 页面，网关再过滤到「自己的节点」；写操作（cordon/drain/label）由只读绑定自然拒绝。
- **打标入口**（仅超管）：Node 详情页动作条 **Labels** 弹窗编辑该节点全部标签（增/改/删行，附可见性提示）；Nodes 列表勾选后批量操作条 **Edit labels** 配置若干「设置值/移除键」行，逐节点套用并逐节点汇报失败；表格默认展示可排序/可筛选的 namespace 列。写成功后立即失效节点缓存（TTL 30 秒）。
- **过滤面**：节点列表与详情、cascade-preview、审计、拓扑（剥节点与关联边）、SSE 事件流（逐帧过滤）、vitals/dashboard/resource-counts（按可见子集重算）、按名字的节点端点（allocated/drain-plan/指标）、top/search/events/changes/timeline/issues 的 Node 行——JSON/NDJSON/SSE 全通道一致。
- **已知边界**：`capacity*` 与 `gpus/*` 是集群级聚合视图，对非超管直接 403；一个节点只归属一个 namespace；Pod 列表的 `nodeName` 仍会泄露节点名（上游行为）。网关过滤只约束经网关的访问，不构成对持本人 kubeconfig 直连集群的隔离。

![节点列表的 namespace 列](docs/images/10-nodes.png)

节点列表：最右是可排序筛选的 namespace 列，打了归属标签的节点显示值，未打标的为空（对非超管即不可见）。

![单节点标签编辑弹窗](docs/images/11-node-labels.png)

Node 详情动作条 Labels 打开的编辑弹窗：逐行增改删该节点的全部标签，直接写 Node 对象。

![批量节点标签弹窗](docs/images/12-bulk-labels.png)

列表勾选两个节点后的批量弹窗：一行「设置值 / 移除键」，示例为把 namespace 设成 default，逐节点套用并逐节点汇报。

### 工作负载引导式操作（ACK 控制台同款）

全部入口复用上游共享审查对话框（服务端 dry-run + diff 预览），因此**自动继承生产写保护与双人审批**；依赖 CRD 的功能入口一律常显，缺 CRD 时点击给安装引导而不是隐藏。

- **Create**（Applications 页头部）：单页全配置引导式创建 Deployment——基本信息（名称/命名空间/副本/标签注解/应用分组）、多容器配置（镜像与拉取策略、CPU/内存/临时存储的 requests 与 limits、GPU 独占/共享、端口、环境变量与 Secret 引用、存活/就绪/启动探针、命令与参数、postStart/preStop、时区 TZ、emptyDir/hostPath/PVC 卷挂载、init/privileged/stdin/tty）、高级配置（滚动更新策略与 maxSurge/maxUnavailable/minReadySeconds、节点/Pod 亲和与反亲和、容忍、Pod 标签注解）。
- **Edit**（动作栏）：Deployment / StatefulSet / 内联模板 Rollout 共用同一表单，从实时对象反向预填；提交时把表单**合并回实时对象**——未建模字段（serviceAccountName、imagePullSecrets、nodeSelector、securityContext、STS 的 updateStrategy/serviceName/volumeClaimTemplates、Rollout 的 canary 策略等）原样保留并在界面披露；选择器不可变、名称/命名空间锁定；workloadRef 型 Rollout 解析到被引用的 Deployment 上编辑。
- **Scale**：全屏工作负载概览（RuntimeCard 头部）的快速扩缩容——上游只有侧边抽屉里有；复用同一套权限门控与 reviewed 审批，HPA/KEDA 托管时阻断手改副本。
- **Set Service**：ClusterIP / LoadBalancer（**NodePort 方案已禁用**）+ Headless、选择器可一键引用工作负载标签、端口可从容器端口带入、注解与标签；已存在匹配该负载的 Service 时预填并走 apply 更新，否则 strict create。
- **Set Ingress**：ALB Ingress 引导（Nginx 方案禁用、APIG 占位禁选）——域名/路径/pathType/后端服务与端口、TLS、标签注解；后端自动识别关联当前负载的 Service，存量路由预填更新。**ALB 高级配置**按官方《ALB Ingress 全量配置》固定全部支持的注解，按需添加、带说明与默认值提示，有参考值的走下拉、允许自定义的走下拉+输入，灰度与自定义转发注解也在此按需添加。
- **Canary**：ALB Ingress 交互式灰度发布，Header / Cookie / Weight 三种策略（生效优先级 Header > Cookie > Weight），域名/路径/Class 从正式 Ingress 预填、灰度后端默认取当前负载的 Service；按文档约束 Header/Cookie 与 Weight 不能同条 Ingress，同时启用时自动拆成 `-match` / `-weight` 两条；已存在的灰度 Ingress 按组预填并 apply 更新。
- **Rolling Update**：主形态是**原地转换**——把 Deployment 换成同名 Argo Rollout（模板/选择器原样克隆、pod-template-hash 一致 → 认领现有 ReplicaSet，**Pod 零重启、Service/Ingress 零改动**），配好 canary 批次权重后下次变更按批推进，每批 pause 等人 promote 或到时自动放行。引用型 Rollout 可只编辑 steps，或一键转为原地；内联 Rollout 直接编辑自身 steps。
- **To Deployment**：反向原地转换——内联模板 Rollout 换回同名 Deployment（旧 RS 补 pod-template-hash 后被控制器认领，Pod 零重启），canary 配置丢弃、strategy 换原生 RollingUpdate（25% surge / 25% unavailable）。
- **Autoscaling**：三种弹性方案引导创建/更新——**HPA**（原生 autoscaling/v2：资源指标 + Prometheus 指标 + behavior 精细调节）、**CronHPA**（ACK 定时伸缩，与 HPA 共存时按官方兼容方案把 scaleTargetRef 指向 HPA）、**AHPA**（ACK 弹性预测，默认 observer 只观察）。已存在指向本负载的同方案对象时反向预填并 apply 更新，打开即默认选中已有方案；存量对象可经确认弹窗删除；缺 metrics-adapter 聚合 API 时 Prometheus 指标行阻断审查并给安装指引。
- **Hybrid Schedule**：ACK 自定义弹性资源优先级调度（ResourcePolicy）引导——selector 取工作负载 Pod 模板标签，units **按序扩容、逆序缩容**；ECS 单元按节点池/自定义标签圈定，ECI/ACS 单元做弹性兜底，附节点池/ECI/ACS 场景模板；工作负载本体零改动；表达不了的存量形态（podLabels/maxResources/多键 selector）劝退到 YAML 编辑。
- **Network Policy**：两个入口——拓扑工具栏的全局向导（自选命名空间/工作负载）与工作负载动作栏的 Set Network Policy（预填当前负载 Pod 标签、认领存量策略）。ACK 文档场景模板卡 + 可编辑 ingress/egress 规则表（命名空间/Pod 选择器、CIDR 与排除网段、协议/端口），文档约束落进校验（ipBlock 与选择器同条目互斥、GNP 规则数与端口数上限）；并支持 ACK GlobalNetworkPolicy（CRD 缺失时给安装指引并拦截审查）。

![nginx 工作负载概览](docs/images/13-workload.png)

nginx 概览：动作条（编辑/混合调度/滚动更新/弹性伸缩/网络策略/重启/回滚）与卡片级入口（扩缩容/镜像/灰度/Ingress/Service），Controlled by 标出托管它的 HPA。

![快速扩缩容对话框](docs/images/14-scale.png)

快速扩缩容：示例用 nginx1，因为 nginx 被 HPA 托管、手改副本按设计被禁。审查前给出 /spec/replicas 的 planned change 和预览身份。

![Set image 对话框](docs/images/15-set-image.png)

Set image：填入新引用后底部显示变更数，提交走共享审查对话框。

![Set Service 对话框](docs/images/16-set-service.png)

Set Service：存量 nginx-svc 反向预填，类型只有 ClusterIP / LoadBalancer / Headless，NodePort 不在选项里。

![Set Ingress 对话框](docs/images/17-set-ingress.png)

Set Ingress：ALB 方案预填存量路由（域名、路径、后端服务与端口），APIG 占位禁选，高级配置按官方注解清单按需添加。

![灰度发布对话框](docs/images/18-canary.png)

灰度发布：Header / Cookie / Weight 三张策略卡，当前选 Weight 10%；域名、Class 与灰度后端从正式 Ingress 和当前负载预填。

![原地转换为 Rollout 对话框](docs/images/19-rolling-update.png)

原地转 Rollout：批次 20/50/80 与批间暂停策略，发布预览逐批列出，底部说明 Pod 零重启、Service/Ingress 零改动。

![弹性伸缩对话框](docs/images/20-autoscaling.png)

弹性伸缩：HPA 已配置并反向预填（nginx-hpa，2–10 副本、CPU 50%），CronHPA 就绪、AHPA 因组件未安装标黄提示。

![混合调度对话框](docs/images/21-hybrid-schedule.png)

混合调度：存量 ResourcePolicy nginx-hybrid 反向预填，ECS 与 ECI 两个单元按序扩容逆序缩容，附调度预览与审查清单。

![网络策略向导](docs/images/22-network-policy.png)

网络策略向导：场景卡一键铺规则，作用对象预填当前负载 Pod 标签；同名存量策略含向导表达不了的字段时会提示改走 YAML。

![引导式创建 Deployment](docs/images/23-create-deployment.png)

引导式创建：单页填基本信息、容器与高级配置，镜像框聚焦即展开 ACR 级联，审查后才写入。

![编辑 Deployment 表单](docs/images/24-edit-deployment.png)

编辑：从实时对象反向预填标签注解，名称与命名空间锁定，表单表达不了的字段原样保留并在界面披露。

### 镜像仓库（阿里云 ACR 企业版）

- **配置**：Settings → Image registry（仅超管）填地域、实例 ID（`cri-…`）、AccessKey ID/Secret，可选覆盖仓库域名（如 VPC 端点）。Secret **只写不读**：永不回显，留空提交即保留已存值。
- **免保存试连**：Test connection 直接提交当前表单值，服务端**不落库**——首次填写即可测试，改错了也不丢已存连接。
- **级联选择**：引导式创建/编辑表单的 Image 字段与上游 Set image 弹窗的每个 New image 输入框，聚焦展开「命名空间 → 仓库 → tag」恒三栏面板（ACK 控制台同款），每级随选随取、实时拉取；已是完整引用时展开即回填选中路径并高亮；点 tag 填入完整引用并收起，也接受全自定义引用。面板经 portal 浮于弹窗之上，空间不足自动上翻。
- **可见范围**：普通用户有且仅有「ACR 命名空间名 = 自己在本集群的项目名，且该命名空间默认仓库类型为 PUBLIC」，其内仅列 PUBLIC 仓库；**超管浏览整个实例**（含 PRIVATE）。每仓库取最新 20 个 tag（按推送时间降序）。
- **实现与降级**：纯 stdlib 手写 ACS3-HMAC-SHA256 v3 签名（零新 Go 依赖），端点恒在 `aliyuncs.com` 内；**无库存缓存**，每次下钻都重新校验项目归属与 PUBLIC 可见性，ACR 侧变更即时生效。未配置/无项目/非网关形态/一级 API 失败时退化为普通输入框，手填镜像不受影响。

![镜像仓库配置页](docs/images/25-acr-settings.png)

镜像仓库配置：地域、实例 ID、AK/SK 与可选域名覆盖；SK 只写不读永不回显，截图里的 AK ID 已打码。

![ACR 三栏级联选择](docs/images/26-acr-picker.png)

镜像输入框聚焦后的恒三栏面板：命名空间 → 仓库 → tag，每级实时拉取，点 tag 回填完整引用（示例 default/test:v1）。

### 凭据（Secret）管理

- Applications 页头部 **Credentials** 弹窗：按命名空间列出 Opaque Secret，支持创建 / 编辑 / 删除 / 查看值；集群里的 Secret 对象是唯一事实源，网关不建镜像表。
- **分级可见**（服务端强制）：值仅超管可见；ops 可增删改但看不到值（编辑时留空即保留原值，空值绝不抹掉隐藏值）；readonly 只见凭据名与键名。
- **与表单打通**：创建/编辑 Deployment 的环境变量卡片可把值填成普通值，或从候选里选「Secret 名/键」成为 `secretKeyRef` 引用，另有整只注入（`envFrom` + 可选前缀）区块。表单与生成的 manifest **只携带引用、不携带值**，readonly 用户审查工作负载看到的是引用而非明文。

![凭据管理弹窗](docs/images/27-credentials.png)

凭据弹窗：按命名空间列 Opaque Secret 与键名，超管可显示值、编辑、删除，也可创建。

![环境变量转为 Secret 引用](docs/images/28-secret-env.png)

编辑表单的环境变量行：值填成 db/test 命中凭据候选后整行转为 Secret 引用（右侧钥匙徽标），manifest 只带引用不带值。

### 成本（ACK Cost V2 零配置接入）

- **自动探测**：子进程对成本读请求答「无成本源」时，网关探测集群 `kube-system` 的 `ack-metrics-adapter-api-service`，经 apiserver service proxy 用**已有的托管 kubeconfig** 取数——不需要 AK/SK，也不需要额外连接配置。
- **覆盖面**：成本汇总、工作负载列表、趋势、节点视图，以及单工作负载详情与趋势；子进程自身的 403/404 裁决与「已有可用成本源」（OpenCost/Kubecost 等）一律原样透传，绝不覆盖。
- **CPU/内存拆分**：ACK 只返回一个混合 `cost` 标量，网关按 adapter 的 `costWeights` 与节点容量比例拆成 CPU/内存两列（节点单价在比值中约掉），单资源权重则整额落在一列。
- **权限收窄**：注入的汇总/趋势按调用者的生效 namespace 授权过滤，节点视图按 label 可见节点收窄；授权查询失败时保持子进程的「不可用」回答（fail-closed）。
- **权重热调**：成本视图标签行右端的滑块（左 CPU 右内存，两权重之和恒为 1），拖动只改草稿、点 Apply 才写入——patch adapter 的 `--cost-weights` 触发滚动重启，并失效全部成本缓存让新权重立即生效；弹窗同时展示当前权重的读取来源（adapter 启动参数 / Helm values / 组件默认值）。入口只依赖 adapter 已安装，Prometheus 尚未配好也能先把权重设到位。
- **推荐比例（调度水位）**：弹窗按 ACK 成本估算模型文档的公式给出推荐权重——集群调度水位 = Σ Pod requests ÷ Σ Node capacity（Pod 请求量取调度器口径：max(容器之和, 最大 init 容器)，排除终态 Pod），两种资源水位的占比即推荐权重；同时展示水位百分比与节点/Pod 计数，一键「采用推荐」填入滑块。结果 60 秒缓存；数据不足或列表失败时该区块自动隐藏，不影响权重读写。
- **注意**：权重写在 adapter 启动参数上，后续从 ACK 控制台做 Helm 升级会恢复其自带权重，需重新设定。

![成本汇总页](docs/images/29-cost.png)

成本页：ACK Cost V2 自动接入后的汇总与命名空间/节点拆分，混合 cost 被拆成 CPU、内存两列，右下角标出数据来源。

![成本权重弹窗](docs/images/30-cost-weights.png)

权重弹窗：当前权重的读取来源（adapter 启动参数）、CPU/内存滑块、按调度水位算出的推荐比例与一键采用。

![单工作负载成本页](docs/images/31-workload-cost.png)

工作负载的成本页签：规格调优建议与月度预估；历史曲线缺数据时如实写明，不编造趋势。

### 拓扑与应用视图增强

- **按域名分组**：拓扑新增 By Domain 模式，同一 hostname 的 Ingress 归入一个固定形态的紧凑竖排卡片容器，每张卡片保留独立点击与详情抽屉，不可折叠、无级别切换。
- **灰度标识**：服务端拓扑节点不带 Ingress 注解，网关在宿主侧读 Ingress 列表把灰度注解（ALB / nginx 两套前缀）join 到节点与边上——灰度节点显示 Canary 徽标 + 策略字幕，其 routes-to 出边带策略标签（Resources / Network Flow 两种视图共用）。
- **导航重心**：Applications 提升到主导航第二位（Home 之后、Resources 之前），契合网关形态下以应用为日常主入口。
- **空应用租户崩溃修复**：上游 `/api/applications` 在租户可见命名空间无应用时返回 `null`，会让整个 Timeline 崩在 `.find` 上；网关在出口把 `null` 修成 `[]`（纯形状修复，不增删任何行）。

![拓扑按域名分组](docs/images/32-topology-domain.png)

拓扑切到按域名：hubble.163.com 归入一个紧凑容器，三张 Ingress 卡各自可点，灰度节点带 Canary 徽标、出边带权重标签。

![应用页](docs/images/33-applications.png)

应用页在主导航第二位：按应用/发布证据分组，头部是创建与凭据两个入口。

### PAT + MCP（AI Agent 长效凭据）

- **为什么需要**：浏览器会话 cookie 只有 4h TTL，MCP/API 这类静态 header 客户端拿不住；PAT 是以签发者身份行事的长效 Bearer 凭据。
- **创建入口**：首页 MCP 弹窗内的 API tokens 段（令牌管理唯一入口，不在 Settings 里）——填名称 + 选有效期（30 天 / 90 天 / 1 年），明文**仅在创建响应中展示一次**，可一键复制令牌 / 完整 `Authorization` 头 / 含当前 MCP 端点的 `mcpServers` JSON 配置。超管额外看到全量列表并可吊销任何人的令牌。
- **格式与存储**：`radar_pat_` + 64 位 hex；PG 只存 SHA-256 哈希与公开短 id，库内无明文；每用户上限 20 个；`last_used_at` 节流更新供面板展示活跃度。
- **权限语义**：等同签发者本人——集群可见性、namespace RBAC、审计身份全部沿用现有授权体系；读取服务端当前权限和停用状态，不触发 SSO 同步。
- **吊销即时生效**：删行即失效（每请求查库，无缓存窗口），过期在 SQL 层强制。
- **边界**：PAT 只认证数据面 `/c/<name>/…`（含 `/mcp`）；管理 API 与 `connection/retry` 一律拒绝 PAT。网关转发前**必剥 `Authorization` 头**——子进程会把 bearer 当作转发的 K8s token，网关凭据绝不到达子进程。

![MCP 接入弹窗与令牌管理](docs/images/34-mcp-tokens.png)

首页「连接」打开的 MCP 弹窗：当前集群的 MCP 端点、创建令牌与一键复制 mcpServers 配置，超管额外看到全量用户的令牌并可吊销。

### 子进程启动参数白名单

- 只有**目录中显式声明**的参数可管理（API 拒绝任何其他键，值域正则校验防 flag 注入），空值 = 目录默认：
  - `debug-image`：临时调试容器与节点调试 Pod 的镜像，默认指向国内可达镜像（`registry.cn-beijing.aliyuncs.com/acs/busybox:latest`），避开上游默认的 Docker Hub。
  - `reachability-image`：集群内可达性探测 Job 的镜像，留空沿用 Radar 自身解析链。
  - `disable-exec`：关闭该集群实例的 Pod exec——终端、调试 shell、Pod 文件浏览、CloudNativePG 会话与 MCP `exec_pod`。
- 纳管表单可一步配置；集群卡片展开的编辑面板保存且值变化时**原端口重启**子进程，值未变不重启；删除集群时级联清理覆盖值。

![子进程启动参数面板](docs/images/35-cluster-params.png)

集群行展开的参数面板：只有 debug-image、reachability-image、disable-exec 三个白名单参数，各带默认值说明；值未变时保存按钮禁用。

### YAML 编辑的卡死字段救援

- **问题**：SSA 只能删除自己 Apply 账本拥有的字段；若某字段最后一次是被全量 Update（PUT）写入的，编辑器里删掉它也删不掉——preview 把它预测回来，review 显示「no effective changes」。
- **救援**：网关在反代层拦截编辑器保存（PUT）与预览（preview），子进程 SSA 成功后对「提交里省略、apply 后仍存活」的字段补一条定点 `op:remove` JSON-patch（不受 SSA 所有权限制），preview 同步调整 `predictedYaml` 让 review 显示真实 diff。
- **范围**：仅内嵌 PodSpec 的工作负载（Pod/RC/Deployment/ReplicaSet/StatefulSet/DaemonSet/Job/CronJob/Argo Rollout），其他 kind 原样透传；检测是 PodSpec 逐层浅 diff，覆盖「整字段省略」这一常见场景。
- **安全边界**：仅在子进程 SSA 返回 2xx（用户已用自己的 RBAC 证明有 update 权限）之后触发，且只删用户在提交 YAML 里明确省略的字段；`resourceVersion` 的 `test` op 钉住版本，并发写会让补刀失败而非覆盖；每次补刀记审计日志，冲突显式上报可重试。

![工作负载 YAML 页签](docs/images/36-yaml.png)

YAML 页签与编辑入口。卡死字段救援发生在反代层的保存/预览路径上，界面没有额外按钮：删掉字段后 review 能看到真实 diff 就是它在工作。

### 汉化与品牌

- **词典**：约 3000 条整句精确匹配 + 正则捕获组条目，运行时递归翻译（含晚到节点）与构建期注入双通道，覆盖上游 UI、全部新增功能、MCP 工具目录与参数说明；未命中保持英文，新增词条直接追加。
- **术语约定**：K8s 内置资源类型名（Pod/Deployment/Job/Service/Secret/CrashLoopBackOff 等）一律保留英文，Namespace/Node/Event 等惯用术语维持中文；机器标识符走 `data-no-translate` 保护，避免短词误译资源名。
- **语言开关**：界面可切回英文，偏好持久化。
- **Qadar 品牌**：侧边栏 logo、名称与副标（Based on Radar）替换，浅色冰蓝主题与画布渐变；About/浏览器标题等其余品牌面保持上游。
- **隐藏上游推广**：默认移除侧边栏「更新动态 / 社区」、顶栏 GitHub star、报告页 Ask in Slack / Report Bug 等入口；`RADAR_HIDE_COMMUNITY=0 ./build.sh` 可还原上游行为。
- **单独汉化构建**：`./build-zh-radar.sh` 产出只带汉化、不带网关补丁的单集群中文版 `bin/radar-zh`，不会覆盖原版 `radar/radar`。

![汉化后的首页](docs/images/37-home.png)

首页：Qadar logo 与副标、全量汉化的导航与卡片，右上角是 MCP 在线入口；容量卡的节点池与请求比例按真实节点统计，未命中词典的少量上游文案保持英文。

## 代码结构

所有自有代码在父仓库根目录；`radar/` 为纯净上游 submodule，零改动。

```
├── radar/                  # 上游 submodule（恒干净，不含任何本地修改）
├── gateway/                # 网关 Go 源码（按功能域分组，overlay 平铺为单一 main 包）
│   ├── main.go / config.go / store.go / supervisor.go   # 入口、CLI 参数、PG 存储、子进程生命周期
│   ├── multicluster_test.go / supervisor_test.go        # 核心端到端与子进程行为测试
│   ├── proxy/              # 反代核心：路由、认证注入、能力注入、脱敏、节点可见性、
│   │                       #   namespace 基线、卡死字段救援、ACK 成本注入、应用形状修复
│   ├── admins/             # 超管 DB 方案 + RBAC + break-glass CLI
│   ├── grants/             # 授权 + SSO groups 同步 + RBAC 落地 + CLI
│   ├── approvals/          # 生产写双人审批：拦截 / 资格 / 重放 / 状态机
│   ├── quota/              # 命名空间创建与 PSA 切换 + 配额扩容申请审批
│   ├── acr/                # ACR 连接配置 / 免保存试连 / 镜像查询（ACS3-HMAC-SHA256 签名）
│   ├── credentials/        # Opaque Secret 凭据 CRUD + 分级可见投影
│   ├── cost/               # ACK Cost V2 探测 / 映射 / 权重 API
│   ├── nodes/              # 节点标签 merge patch + node-reader RBAC
│   ├── childparams/        # 子进程启动参数白名单目录
│   ├── dingtalk/           # 钉钉扫码登录 + 通讯录（企业邮箱优先 / 部门授权）
│   ├── feishu/             # 飞书授权登录 + 通讯录（部门授权）
│   └── tokens/             # PAT：生成/哈希落库/过期/吊销
├── ui/                     # 前端补丁组件（*.tsx）+ 纯逻辑模块（*.ts）+ 锚点注入表 + 全部 vitest 测试
│   ├── patches.ts          # 唯一注入点：按源码锚点 transform，命中数≠1 即构建失败
│   ├── deploymentForm.ts / autoscalingForm.ts / networkPolicyForm.ts / …  # 表单→manifest 纯模型
│   ├── convertToInPlace.ts / convertToDeployment.ts / canaryTopology.ts / hostGrouping.ts
│   ├── vite.config.gateway.ts / vitest.config.gateway.ts / vite-plugin-l10n.ts
│   └── Gateway*.tsx / *Action.tsx / AcrImagePicker.tsx / qadar-theme.css / qadar-logo.svg
├── l10n/                   # zh-CN 运行时词典与注入脚本
├── docs/                   # multicluster.md（部署/纳管/超管）、configuration.zh-CN.md
├── dev/dex.yaml            # 本地测试 IdP（Dex）配置
├── build.sh                # 一键构建：前端补丁 → embed → 生成 overlay.json → go build -overlay
├── run.sh          # 本地开发启动（环境变量可覆盖全部默认值）
├── overlay.json            # build.sh 自动生成的 Go overlay 映射（勿手改）
└── LICENSE                 # Apache-2.0（保留上游 Skyhook 版权声明）
```

### 非侵入机制（如何做到零改动上游）

- **后端**：`go build -overlay overlay.json` 把 `gateway/**/*.go` 按 basename 平铺映射为 radar 模块内的虚拟 `cmd/multicluster/*.go`。物理子目录仅做功能域分组，虚拟包仍是单一 `main` 包（basename 须全局唯一，`build.sh` 有查重校验）。`internal/auth`、`go.mod` 依赖自然解析，**零新增依赖**。
- **前端**：vite transform 按 `ui/patches.ts` 的源码锚点注入 import / 组件 / 导航项；每个锚点命中数必须恰好为 1，否则构建失败——上游升级导致的锚点漂移会在构建期显式暴露，而不是线上静默失效。
- **能力门控**：子进程不带任何网关 flag，行为与直连上游完全一致；网关在反代 `/api/capabilities` 时注入 `"multiClusterGateway": true`，前端所有新增入口一律 gated on 该能力标记。

## 关键测试

后端 28 个 Go 测试文件、前端 42 个 vitest 测试文件，重点覆盖安全不变量与生命周期，而非仅 happy path：

| 不变量 | 代表测试 |
| --- | --- |
| PAT 过期/吊销即时生效、错误凭据拒绝 | `TestPATRejectedCredentials` / `TestTokensAPILifecycle` |
| PAT 只达数据面，管理 API 一律拒绝 | `TestPATScopeLimits` / `TestPATNeverBootstraps` |
| 网关 PAT / 浏览器 Authorization 绝不泄漏给子进程 | `TestSessionPathStripsAuthorization` |
| 身份头注入与伪造头剥离 | `TestGatewayIdentityPassthrough` / `TestGatewayUnauthenticated` |
| 能力注入只影响 `/api/capabilities`，其余原样 | `TestProxyInjectsGatewayCapability` / `TestProxyLeavesOtherPathsAlone` |
| 非超管读面脱敏（集群清单 / 子进程 connection、config） | `TestClusterListRedactedForNonAdmins` / `TestChildResponseRedaction` |
| 节点可见性 fail-closed，JSON/NDJSON/SSE 全通道一致 | `TestNodeVisibilityFailClosed` / `TestNodeVisibilitySSEStream` |
| 纳管失败回滚、重启恢复持久化集群 | `TestSpawnFailureRollsBackRecord` / `TestRestartRestoresPersistedClusters` |
| 生产集群写保护默认 confirm、策略热切换 | `TestProductionDefaultsToConfirm` / `TestUpdateClusterPolicyHotSwap` |
| 新建 namespace 注入 PodSecurity 基线，显式值不覆盖 | `TestApplyInjectsNamespaceBaseline` / `TestApplyBaselineRespectsExplicitAndOtherKinds` |
| 子进程 env 钉死 shared 判定副作用（上报关闭等） | `TestChildEnvPinsSharedInstallOptOuts` / `TestSpawnWidensNamespaceListTimeout` |
| 卡死字段清理顺序、JSON Pointer 转义、冲突上报 | `TestRemoveOrder` / `TestStuckFieldRemovalConflictSurfacesApplied` |
| 双人审批：拒绝自批和批量、并发只认领一次、结果不明不重试 | `TestApplyApprovalLifecycle` / `TestApplyRejectsMultipleResourcesWithoutForwarding` / `TestApplyConcurrentApprovalAndCancellation` / `TestApplyReplayFailureIsTerminal` |
| 配额扩容申请生命周期、批准合并存量、失败可重试 | `TestQuotaRequestLifecycle` / `TestQuotaApproveMergesExisting` / `TestQuotaApproveFailureRetryable` |
| 凭据分级可见（值仅超管、ops 留空不抹值） | `TestCredentialsVisibilityTiers` / `TestCredentialsCRUD` |
| ACK 成本只在「无源」时注入、已有源/错误裁决透传、fail-closed | `TestACKInjectPassthrough` / `TestACKInjectFailClosed` / `TestACKMapSummaryMixedWeights` |
| 成本权重 API 鉴权、adapter patch、调度水位推荐口径 | `TestCostWeightsAPIAuth` / `TestPatchACKCostWeights` / `TestACKRecommendWeights` / `TestPodEffectiveRequest` |
| 子进程参数白名单：未知键/非法值拒绝、值变才重启、纳管一步配置 | `TestChildParamsPutRejectsUnknownAndInvalid` / `TestChildParamsUnchangedNoRestart` / `TestChildParamsAdoptOneStep` |
| 节点标签 API 鉴权与 merge patch、node-reader 绑定异主不动 | `TestNodeLabelsAPIAuth` / `TestNodeReaderRBACForeignUntouched` |
| 钉钉/飞书登录：state 校验、企业邮箱优先/个人邮箱兜底、组织门控、部门授权 fail-closed | `TestDingTalkCorpIDRestriction` / `TestFeishuTenantKeyRestriction` / `TestDingTalkOrgEmailPreferredLogin` / `TestDingTalkLoginContactsFailClosed` / `TestFeishuLoginDepartmentGroups` |

前端测试覆盖全部新增组件与纯逻辑模块（表单、patch 生成、灰度拓扑、ACR 级联等），并含汉化词典回归（`zh-cn-lang.test.tsx`）。

```bash
# Go（需先 ./build.sh 生成 overlay.json；Rosetta 环境加 CGO_ENABLED=0）
npm run test:go
# UI
npm run test:ui
```

## 构建与运行

```bash
./build.sh            # 产物：原版 radar/radar + bin/radar-multicluster + bin/radar-web
./run.sh      # 本地开发：需 PG 与 Dex（钉钉/飞书模式无需 IdP），详见 docs/multicluster.md
./build-zh-radar.sh   # 只要汉化、不要网关补丁：单集群中文版 bin/radar-zh
```

构建默认 `CGO_ENABLED=0`（Rosetta 环境必需）与 `RADAR_HIDE_COMMUNITY=1`；改 `ui/` 组件时可走 vite 热更新开发链（`PUBLIC_URL=http://localhost:9273 ./run.sh` + `npx vite --config ../../ui/vite.config.gateway.ts`），不必每次全量构建。

接入步骤见 [docs/onboarding.zh-CN.md](docs/onboarding.zh-CN.md)；线上参数、纳管流程、超管恢复（break-glass）、钉钉/飞书应用权限与部门编码设置、前端热更新开发链见 [docs/multicluster.md](docs/multicluster.md)；上游配置项中文说明见 [docs/configuration.zh-CN.md](docs/configuration.zh-CN.md)。

## 部署建议

**使用独立 ECS 部署网关（及其 PostgreSQL），不要部署在被纳管的集群内。**

- **避免循环依赖**：网关的价值恰恰是在集群异常时提供观测与救援入口。若网关本身跑在被纳管集群里，集群控制面/网络故障时救援工具随之失联，形成"用集群救集群"的死锁。
- **子进程资源隔离**：每集群一个 Radar 子进程（informer 缓存、timeline），多集群时内存开销可观，独立 ECS 便于容量规划且不与业务负载抢资源。
- **升级与故障域隔离**：网关/上游升级、重启、OOM 均不影响业务集群；kubeconfig 凭据集中在 ECS + PG，暴露面小于散落在集群内的 Secret。
- 网络要求：ECS 能可达各集群 API Server 与 IdP（OIDC issuer，或钉钉/飞书开放平台 API）即可；子进程全部绑回环端口，网关是唯一对外入口。
- **子进程端口绝不可暴露**：子进程跑在 `--auth-mode=proxy`，无条件信任 `X-Forwarded-User` / `X-Forwarded-Groups`——绕过网关直连回环端口即可伪造任意身份。不要做端口发布/公网转发，共享主机部署时确保主机访问本身受控（详见 docs/multicluster.md 的安全章节）。
- **生产必须 HTTPS**：钉钉/飞书模式的身份来自服务端 TLS 直连上游 API（无 id_token 可验签），`--public-url` 须为 https；首次安装先用 `admins add <你的邮箱>` 离线预置超管；登录不会自动授予超管权限。

## 许可证

本项目遵循 **Apache License 2.0**（见 [LICENSE](LICENSE)），基于上游 [skyhook-io/radar](https://github.com/skyhook-io/radar)（同为 Apache-2.0，Copyright 2025 Skyhook）构建：

- `radar/` submodule 为未经修改的上游源码，保留其原始 [LICENSE](radar/LICENSE) 与全部版权/署名声明；
- 本仓库新增的网关（`gateway/`）、前端补丁（`ui/`）、汉化（`l10n/`）与构建脚本同样以 Apache-2.0 发布；
- 分发构建产物（内嵌上游前端/后端的二进制）时，请随附本 LICENSE 并保留上游署名。