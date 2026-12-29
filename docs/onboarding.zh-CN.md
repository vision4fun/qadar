# ACK 集群接入指引

这份文档讲怎么把一个 ACK 集群接进 Qadar 网关，以及各个功能要在云侧装什么、配什么才能真正用起来。

网关本身只要一份 kubeconfig 加一个 Prometheus 地址就能跑。但指标、实时流量、成本、弹性、灰度、网络策略这几类功能的数据都在云侧，集群里没装对应组件，网关就没东西可读。所以顺序是先把地基（Prometheus 和纳管）做好，再按需要的功能逐个装组件。

配套文档：

- 功能能做什么：[README 功能详解](../README.md#功能详解)
- 网关部署参数、纳管/超管/授权 API、钉钉飞书应用权限细节：[multicluster.md](multicluster.md)
- 上游 Radar 自己的配置项（Prometheus、Hubble、成本、自动 port-forward）：[configuration.zh-CN.md](configuration.zh-CN.md)

---

## 一、接入前置（网关侧）

| 项 | 要求 | 说明 |
| --- | --- | --- |
| 部署位置 | 单网关，使用独占主机或隔离网络，不要跑在被纳管集群里 | 共享生产环境须先完成网关到子进程的通道认证 |
| 状态目录 | 持久化 `--state-dir` | 保存每个子进程的 kubeconfig 和隔离 HOME |
| 入口 | `--public-url` 用 https，`--listen-address 0.0.0.0 --port 9290` | 钉钉/飞书模式的身份来自服务端 TLS 直连，必须 https |
| 数据库 | 必配，可用 `--postgres-dsn` 或[环境变量](multicluster.md#postgresql-连接配置) | 同一数据库存放网关数据和各子进程 Timeline；账号须能创建和删除专属 Timeline schema |
| 登录 | OIDC / 钉钉 / 飞书 三选一 | IdP 侧只登记一个回调 `<public-url>/auth/callback` |
| 超管 | 上线前用 `admins add <你的邮箱>` 预置 | 空名单不会通过首次登录自动授予超管 |
| 二进制 | `--radar-bin` 指向 `./build.sh` 产出的 `radar/radar` | 子进程全部绑回环，端口不能对外暴露 |

### 1.1 纳管用的 kubeconfig 需要什么权限

这份凭据网关拿去做两件事：拉子进程连集群，以及自己的管理面写入（RBAC 对账、配额批准、节点打标、成本取数、adapter 权重 patch）。

| 用途 | 需要的权限 | 备注 |
| --- | --- | --- |
| 超管数据面 | `cluster-admin` | 超管在 UI 里就是 cluster-admin 语义 |
| RBAC 对账 | `rolebindings` / `clusterrolebindings` 的 get/list/create/update/delete，`clusterroles` get/list（含 `radar-multicluster-*` 与 `view`/`edit` 引用） | 只认「所有权标签 + roleRef 精确匹配」为自己所有，异主同名绑定不动 |
| 命名空间治理 | `namespaces` create/get/list/patch，`resourcequotas` get/list/create/update | 建 ns 注入 PSA baseline、批准配额扩容 |
| 节点打标 | `nodes` get/list/patch | 归属 label 写在真实 Node 上 |
| 成本取数 | `services/proxy` 的 `get`（kube-system） | 经 apiserver service proxy 读 `ack-metrics-adapter-api-service`，跨账号授权的集群尤其容易缺这条 |
| 成本权重热调 | `deployments` get/patch（kube-system 的 adapter） | patch `--cost-weights` 会触发滚动重启 |
| 指标/流量自动打洞 | `services` get/list、`pods` get/list、`pods/portforward` create | 子进程用进程凭据建隧道，权限不足时错误会点名缺失的动词 |
| Hubble mTLS（如启用） | `secrets` get：`hubble-relay-client-certs`（relay 所在 ns） | 明文 relay 不需要 |

直接给 cluster-admin 最省事。受限凭据也能纳管，但上表缺哪一项，对应功能就会静默降级或者报错。普通用户的权限交给网关的授权体系（view/edit RoleBinding）去收窄就行：数据面始终是子进程 impersonate 真实用户做 SAR，审计日志里留的是真实身份。

### 1.2 网络可达性（网关 ECS 视角）

| 目标 | 要求 |
| --- | --- |
| 各集群 API Server | 内网地址需同 VPC 或已打通（CEN、专线）；否则用公网 EIP，并把网关出口 IP 加进 apiserver 白名单 |
| Prometheus HTTP API | 内网地址只在同 VPC（或已打通）可达，网关在别的 VPC 就用公网地址 |
| ACR OpenAPI | `cr.<region>.aliyuncs.com`，公网地域端点，出网即可 |
| IdP / 钉钉 / 飞书 | OIDC issuer 或开放平台 API 出网可达 |
| 集群侧入站 | 不需要为网关开任何入站端口，exec、port-forward、隧道全走 apiserver 子资源 |

---

## 二、核心步骤

### Step 1 · 开通阿里云 Prometheus 监控

Metrics 图表、Rightsizing、AHPA 预测、成本洞察、Prometheus 指标 HPA 都依赖它，先做这一步。

1. ACK 控制台 → 目标集群 → 运维管理 → Prometheus 监控 → 选容器监控版本 → 开始安装（组件是 `ack-arms-prometheus`）。
2. 装完到云监控控制台 → Prometheus 监控 → 实例列表，找到与集群同名的实例 → 设置，复制 HTTP API 地址（内网或公网）。
3. 按[第四章](#四prometheusarms--云监控对接)完成鉴权和网关侧填写，并检查节点安全组（[4.4](#44-安全组提醒)，这是最常见的坑）。

文档：[为 ACK 集群接入并配置阿里云 Prometheus 监控](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/use-managed-service-for-prometheus-to-monitor-an-ack-cluster) · [ack-arms-prometheus 组件说明](https://help.aliyun.com/zh/ack/product-overview/ack-arms-prometheus)

采集器是托管的，集群里看不到 arms-prometheus 的 agent Pod（`arms-prom` 命名空间一般只有 node-exporter / gpu-exporter）。找不到 Pod 不代表没在采集，但也意味着集群内没有可供自动发现的查询 Service，所以 ARMS 场景要在网关手填 HTTP API 地址，自动发现找不到东西。

### Step 2 · 准备 kubeconfig

按 [1.1](#11-纳管用的-kubeconfig-需要什么权限) 核对权限，导出内容。网关按粘贴的内容 pin 住，不改你的源文件。多 context 的文件可以在纳管时指定 `context`。

### Step 3 · 纳管集群

Settings → Multi-Cluster（仅超管可见）→ Adopt cluster。一次填好，省得二次重启：

| 字段 | 填法 |
| --- | --- |
| Name | 小写字母/数字/连字符，成为 `/c/<name>/` 路径 |
| Kubeconfig | 粘贴全文，必填 |
| Context | 可选，留空用文件里的 current-context |
| Production + 策略 | 生产集群勾上；策略选 `confirm`（二次确认）或 `dual`（双人审批）。保存即时生效，不重启子进程 |
| Auto-discover Prometheus | ARMS 场景关掉，展开手填区 |
| Prometheus URL | Step 1 复制的 HTTP API 地址，绝对 http(s) |
| Authentication mode | `Aliyun AccessKey (AK/SK)`（V2 实例）或 `Custom header`（V1 Token、自建 Basic） |
| 信任断言 | 每集群独立 ARMS 实例就勾 Trust single-cluster backend；多集群共用一套存储就填 `cluster=<值>`。两者互斥 |
| 子进程参数 | `debug-image`（默认已指国内可达镜像）、`reachability-image`、`disable-exec` |

提交即写 PG 并拉起子进程。启动失败会自动回滚记录，不留半纳管状态。

### Step 4 · 登录、超管、项目与授权

1. 超管在 Settings → Access → Users 里设或撤（最后一名禁删）。失联时用离线 `admins` CLI，只需要 DSN。
2. 建项目。项目是集群内资源，主键 `(cluster, name)`。关联本集群 namespace（可勾「自动关联同名命名空间」，不存在则创建），加成员并给角色：`readonly` 对应 `view`，`ops` 对应 `edit`。
3. 部门自动授权（钉钉/飞书）：给部门设钉钉部门编码 code 或飞书自定义部门 ID，值与已存在的项目名相同，该部门及子部门成员登录即成为该项目 readonly。登录时快照，调岗要重新登录。
4. OIDC 可以用 SSO groups：`radar:<cluster>:<project>[:ops]`（前缀可配）。手工授予永远优先。
5. 生产集群用 `dual` 时，确保有至少两名不同的操作员；申请人和审批人都需要当前网关与 Kubernetes 写权限。非超管须对目标 namespace 有 `ops` 授权。

### Step 5 · 给节点打归属 label

节点可见性的唯一事实源是真实 Node 上的裸键 `namespace` label，值为单个 namespace 名。不打标的节点对非超管不可见。

- 单节点在 Node 详情页动作条 Labels；批量在 Nodes 列表勾选后 Edit labels。
- 网关不给普通用户授予集群级 Node 或 Node 指标读取权限。普通用户的 Nodes 页只显示当前授权 namespace 下、明确打标分配的节点，仅有节点名、归属 namespace、就绪和可调度状态，不进入原生详情。
- 一个节点只归属一个 namespace。`capacity*` / `gpus/*` 是集群级聚合，对非超管直接 403。

### Step 6 · 按需要的功能装云侧组件

见[第三章对照表](#三功能与云侧依赖对照)，逐项按第四到十一章的步骤安装配置。不装也能纳管，只是对应视图显示「不可用 + 原因」，不会假装有数据。

### Step 7 · 验证

| 功能 | 验证动作 |
| --- | --- |
| 纳管 | 集群卡片 ready，顶栏切换器可切，`/` 落地到上次集群 |
| 指标 | 工作负载详情 → Metrics 有曲线，不是 unavailable；透传查询见 [4.6](#46-验证与排障命令) |
| 实时流量 | Live Traffic 地图有边，source pill 显示 Hubble |
| 成本 | Cost 页有金额且能拆 CPU/内存两列，权重滑块可 Apply |
| 弹性 | Autoscaling 弹窗三方案都可选，不弹「缺 CRD」安装引导 |
| 混合调度 | Hybrid Schedule 能提交 ResourcePolicy，dry-run 通过 |
| 网络策略 | Set Network Policy 可选 GlobalNetworkPolicy 且审查不被拦截 |
| 灰度/分批 | Canary 能建灰度 Ingress，Rolling Update 能原地转 Rollout |
| 镜像 | Image 字段聚焦展开三栏级联（命名空间→仓库→tag） |
| 授权 | 用普通用户登录，只见自己的 namespace 和节点，写操作按角色裁决 |

---

## 三、功能与云侧依赖对照

| 网关功能 | 云侧组件 / CRD | 安装入口 | 官方文档 |
| --- | --- | --- | --- |
| Metrics 图表、Rightsizing、指标归因 | 阿里云 Prometheus（`ack-arms-prometheus`）+ kubelet/cAdvisor、kube-state-metrics 采集 | 运维管理 → Prometheus 监控 | [接入配置](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/use-managed-service-for-prometheus-to-monitor-an-ack-cluster) |
| Overview 资源用量、`kubectl top`、HPA 资源指标 | metrics-server（ACK 默认安装） | 组件管理 → 核心组件 | 见 [8.1](#81-hpa原生-autoscalingv2) |
| 实时流量 Live Traffic | Terway IPvlan + Cilium Hubble（`ack-terway-hubble`，提供 `hubble-relay`） | eni-config 改配置 + 应用 → Helm | [ACK Terway + Cilium Hubble 网络可观测](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/implement-network-observability-by-using-ack-terway-and-cilium-hubble) |
| 成本 Cost V2 | 阿里云 Prometheus + 成本洞察（`ack-cost-exporter`）+ `ack-alibaba-cloud-metrics-adapter`（配 `prometheus.url`） | 成本套件 → 成本洞察；应用 → Helm | [启用成本洞察](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/enable-cost-insights) · [通过 API 获取成本数据](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/overview-of-calling-an-api-to-query-cost-insights-data) |
| 混合调度 | ACK Pro 调度器（`ResourcePolicy` CRD）+ ACK Virtual Node（`ack-virtual-node`，ECI/ACS 弹性单元） | 组件管理 → 核心组件 → ACK Virtual Node | [自定义弹性资源优先级调度](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/configure-priority-based-resource-scheduling) · [虚拟节点调度到 ECI](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/deploy-the-virtual-node-controller-and-use-it-to-create-elastic-container-instance-based-pods) |
| CronHPA | `ack-kubernetes-cronhpa-controller`（CRD `CronHorizontalPodAutoscaler`） | 组件管理 → 应用管理页签 | [CronHPA 定时扩缩容](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/cronhpa) |
| AHPA | AHPA Controller（CRD `AdvancedHorizontalPodAutoscaler`）+ `application-intelligence` ConfigMap + ≥7 天历史指标 | 组件管理 → AHPA Controller | [部署 AHPA 弹性预测](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/deploy-ahpa) |
| HPA 的 Prometheus 指标行 | `ack-alibaba-cloud-metrics-adapter`（聚合 API `external.metrics.k8s.io` / `custom.metrics.k8s.io`） | 应用 → Helm | [基于阿里云 Prometheus 指标的容器水平伸缩](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/horizontal-pod-scaling-based-on-prometheus-service-metrics-1) |
| NetworkPolicy / GlobalNetworkPolicy | Terway ≥ 1.9.4 且启用 NetworkPolicy + Poseidon ≥ 0.5.1（CRD `network.alibabacloud.com/v1beta2`） | 组件管理 → 网络 → Poseidon | [在 ACK 集群使用网络策略](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/use-network-policies) · [ACK GlobalNetworkPolicy](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/using-ack-globalnetworkpolicy) |
| Set Ingress / Canary（ALB 灰度） | ALB Ingress Controller + `AlbConfig` + `IngressClass alb` | 组件管理 → 网络 → ALB Ingress Controller | [管理 ALB Ingress Controller](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/manage-the-alb-ingress-controller-1) · [ALB Ingress 全量配置字典](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/alb-ingress-configuration-dictionary) · [ALB 灰度发布](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/use-alb-ingresses-to-perform-canary-releases-1) |
| Rolling Update / To Deployment | Argo Rollouts controller + CRD `rollouts.argoproj.io`（`Rollout`） | Helm，或 ACK One GitOps 组件 | [Argo Rollouts 安装](https://argoproj.github.io/rollouts/installation/) · [ACK One GitOps + Argo Rollouts 金丝雀](https://help.aliyun.com/zh/ack/distributed-cloud-container-platform-for-kubernetes/use-cases/using-argo-rollouts-to-implement-canary-release-based-on-ack) |
| 镜像级联选择（ACR 企业版） | ACR 企业版实例 + RAM 用户 AK（仅镜像目录查询所需动作） | 网关 Settings → Image registry | [网关全局凭据与 RAM 最小权限](multicluster.md#阿里云全局凭据) |
| 私有镜像拉取（数据面，与上一行无关） | `aliyun-acr-credential-helper` 免密组件，或手工 imagePullSecret | 组件管理 → 免密组件 | [配置免密组件同账号拉取 ACR 镜像](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/non-secret-pulling-container-image) |
| 创建表单的 GPU 共享（`aliyun.com/gpu-mem`） | 云原生 AI 套件 → `ack-ai-installer` + 节点标签 `ack.node.gpu.schedule` | 应用 → 云原生 AI 套件 → 一键部署 | [开启调度功能（独占/共享/拓扑/卡型）](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/enable-scheduling) |
| 登录与部门自动授权 | 钉钉/飞书企业内部应用（通讯录读 + 邮箱权限）或 OIDC IdP | 开放平台 / IdP | [multicluster.md 钉钉](multicluster.md#钉钉扫码登录无需-oidc-idp) · [飞书](multicluster.md#飞书授权登录无需-oidc-idp) |

缺 CRD 的功能入口一律常显，点击给安装引导并拦截审查，而不是隐藏入口。所以按钮能点不代表集群已具备能力，以弹窗提示为准。

---

## 四、Prometheus（ARMS / 云监控）对接

### 4.1 授权文档

| 文档 | 用途 |
| --- | --- |
| [使用 HTTP API 地址在自建 Grafana 中接入并查询 Prometheus 监控数据](https://help.aliyun.com/zh/prometheus/user-guide/http-api-urls) | 核心一份：怎么拿内网/公网 HTTP API 地址、V1 Token 与 V2 AccessKey 两种鉴权、请求示例 |
| [云监控 2.0 · HTTP API 地址说明](https://help.aliyun.com/zh/cms/cloudmonitor-2-0/http-api-address-instructions-1) | 同上，云监控 2.0 入口（ARMS Prometheus 已迁到云监控） |
| [AliyunPrometheusMetricReadAccess（RAM 系统策略）](https://help.aliyun.com/zh/ram/developer-reference/aliyunprometheusmetricreadaccess) | V2 实例读指标所需的授权，授给 AK 所属的 RAM 用户 |
| [AliyunARMSPrometheusAccessAuth](https://help.aliyun.com/zh/ram/developer-reference/aliyunarmsprometheusaccessauth) | 只是控制台访问权限，不等于能读指标数据，别只授这个 |
| [Prometheus 托管探针安全组策略与使用说明](https://help.aliyun.com/zh/cms/cloudmonitor-2-0/security-and-compliance/cloud-monitor-prometheus-service-security-group-usage-instructions) | 安全组机制与 2025-11 方案变更，[4.4](#44-安全组提醒) 的依据 |
| [将 Prometheus 监控数据接入本地 Grafana](https://help.aliyun.com/zh/arms/prometheus-monitoring/import-data-to-a-local-grafana-system) | 地址与 Token 的另一份操作说明 |

鉴权规则按官方文档的结论准备凭据：

- V1 实例默认无需鉴权；一旦在设置页点了「生成 token」，就必须带 `Authorization: <Token>`，否则读不到数据。
- V2 实例默认用 AccessKey ID / Secret 做 Basic 鉴权。给专用 RAM 用户附加 `AliyunPrometheusMetricReadAccess` 即可，不需要 `AliyunCloudMonitorFullAccess`。实例若开启了免密访问则可不带凭据，以控制台设置页为准。
- Basic 值是 `Basic base64(AccessKeyID:AccessKeySecret)`，应使用 HTTPS。全局凭据只接收专用 RAM 用户的固定 AK/SK，不接收 STS Token。
- 网关侧凭据只写不读。V2 可复用[网关启动时加载的全局凭据](multicluster.md#阿里云全局凭据)，或在页面填集群独立凭据。若同一个 RAM 用户还供 ACR 或 ACK Agent 使用，Prometheus 的系统策略仍需单独附加。

### 4.2 核心步骤

1. 开通采集：ACK 控制台 → 运维管理 → Prometheus 监控 → 安装（Step 1）。
2. 建 RAM 用户并授权：优先使用 [ROS 授权模板](multicluster.md#创建-ram-用户和授权)，确需账号范围读取时，打开「Prometheus V2 指标读取（账号范围）」开关；也可以在 RAM 控制台手动创建专用用户并附加 `AliyunPrometheusMetricReadAccess`。该策略不按实例隔离；授权后在 RAM 控制台创建 AccessKey，安全保存 ID 和 Secret。
3. 拿地址：云监控控制台 → Prometheus 监控 → 实例列表 → 目标实例（与集群同名）→ 设置 → 复制内网或公网 HTTP API 地址。
   - 使用全局 AccessKey 时，选择控制台提供的官方 HTTPS API 地址。支持 ARMS 的 `https://<地域端点>.arms.aliyuncs.com:9443/api/v1/prometheus/...` 和 SLS 的 `https://<项目>.<地域>.log.aliyuncs.com/prometheus/<项目>/<MetricStore>`；SLS 的域名和路径须使用同一项目名。HTTP 内网地址和自定义域名不能继承全局凭据。
   - 地址末尾不要自己加 `/api/v1/query`，Radar 会自行拼查询路径，填到实例根地址即可。
4. V1 实例（如仍在用）：设置页生成 Token，网关侧用 `Custom header` 模式粘贴完整的 `Authorization` 值。
5. 填进网关：Settings → Multi-Cluster → 该集群编辑面板（或纳管表单）→ 关 Auto-discover → 填 URL 和认证模式，见 [4.3](#43-网关侧填法与信任断言)。
6. 检查节点安全组（[4.4](#44-安全组提醒)），然后验证（[4.6](#46-验证与排障命令)）。

### 4.3 网关侧填法与信任断言

| UI 字段 | 说明 |
| --- | --- |
| `Auto-discover Prometheus` | 默认开。ARMS 托管场景必须关，集群内没有可发现的查询 Service |
| `Prometheus URL` | 绝对 http(s) 地址。填了 URL 才会带凭据，只有 header 没有 URL 会被拒绝 |
| `Authentication mode` | `Global Aliyun AccessKey` 按集群显式继承，仅适用于官方 HTTPS API；`Aliyun AccessKey (AK/SK)` 用独立凭据在浏览器编码为 Basic Header 再提交；`Custom header` 粘贴完整 `Authorization` 值（如 V1 Token） |
| `Trust single-cluster backend` | 声明这套后端只存本集群指标，替代子进程的自动身份匹配 |
| `Cluster label`（`cluster=production`） | 共享存储时按标签限定本集群。与上一项互斥，同时给会被 400 拒绝 |

两条语义要记住：

- 换后端即失效。修改 Prometheus URL 或凭据时，网关会自动清空这两项断言（防止把信任带到另一套存储上），需要重新声明。
- 断言只在手填 URL 时有意义。保存后子进程带 `--prometheus-url`、`--prometheus-header-from-env=Authorization=RADAR_MC_PROMETHEUS_AUTH`（凭据走环境变量，不上命令行）以及 `--prometheus-single-cluster=true` 或 `--prometheus-cluster-label=<k=v>` 重启。

### 4.4 安全组提醒

这是本仓库实际踩过并修好的坑，接新集群时先查一遍，别等图表空白了再排。

机制见[安全组使用说明](https://help.aliyun.com/zh/cms/cloudmonitor-2-0/security-and-compliance/cloud-monitor-prometheus-service-security-group-usage-instructions)。早先托管探针复用容器集群的安全组，并自动往里注入两条入方向策略：一条源是 `100.64.0.0/10`、端口 All（描述 `Prometheus For VPC (ISP Permission)`，管控面与探针通信）；另一条源是 VPC 主网段加附属网段、端口 All（描述 `Prometheus For VPC (VPC Permission)`，探针抓 kubelet:10250 走的就是这条）。

2025 年 11 月起换了方案：云监控给探针新建一个独立安全组 `alicloud-arms-auto-created-security-group-{VpcID}`，不再复用集群安全组，也不再注入上面两条策略，新组自己的端口范围收窄到 80–65533、协议只留 TCP。结果就是这段时间新建的集群，节点安全组里没有放行规则，所有 kubelet:10250 抓取都 `deadline exceeded`，表现为 Metrics 图表空白、`up` 里查不到 cadvisor target，而集群内部访问一切正常。

修法是在节点安全组入方向自己加规则，别指望云产品注入：

| 方向 | 协议 | 端口 | 授权源（两条都加） |
| --- | --- | --- | --- |
| 入 | TCP（不是 UDP，抓取走 HTTP(S)） | `10250`（kubelet/cAdvisor）、`9100`（node-exporter） | `100.64.0.0/10` |
| 入 | TCP | 同上 | VPC 主网段及附属网段，如 `10.0.0.0/8`，按实际 VPC 填 |

有四点容易判断错，都是实测出来的：

1. 组内互通不覆盖托管探针。组内互通只在源和目的同为该组成员时才放行；新方案下探针属于云产品自建的独立安全组，是组外来源，没命中入方向规则就被静默丢弃。症状是 `deadline exceeded`（超时），不是 `connection refused`，看到超时别先怀疑服务没起。
2. `kube-system/eni-config` 里的 `security_group` 不是节点安全组，它只代表 Pod ENI 绑的组。节点主 ENI 的真实安全组要在 ECS 控制台按实例 ID 查。Terway ENIIP 下 Pod 直接从 VSwitch 拿 VPC IP，两者很容易不同组。
3. 规则要写网段，不能收敛成单 IP。实测用 hostNetwork 调试 Pod 读节点 `/proc/net/tcp`，真正建连的采集器源 IP 是 VPC 内网 IP（命中的是源=VPC 主网段那条），而且托管探针 IP 弹性可变，写单 IP 会在探针漂移后再次失效。
4. 不要复用云产品创建的那个安全组，官方也是这么建议的。`alicloud-arms-auto-created-security-group-{VpcID}` 的策略完全由 Prometheus 托管，随时可能被回收；业务自己的放行需求请独立建组、独立写规则。

加完规则怎么复验：集群内起一个 Running 的调试 Pod，curl 节点的 10250，同时 curl 一个已知健康的端口做对照。拿到任意应用层状态码（401/403 也算）且毫秒级返回，就说明网络层通了；再用 `up` 和 cadvisor 聚合查询由空变有值确认采集恢复。只测故障端口没有判别力，必须有对照端口，才能区分「规则没生效」和「整条链路都断」。

### 4.5 有数据但面板还是 unavailable

这不是安全组问题，也不是没数据，是 Radar 的归因门控在起作用。

ARMS 托管采集把 Pod 级 cAdvisor 序列的 `id` 重写成了 `<ns>/<pod>/<container-N>` 形式（container 名也被改写），不含 Pod UID；含 `kubepods` 的序列只是节点级聚合、没有 pod 标签。真实节点和 ECI virtual-kubelet 都一样。

Radar 的 workload 级归因要求 `id` 匹配标准 cgroup UID 模式，兜底再查 `kube_pod_info` 的 `cluster`/`cluster_name`/`k8s_cluster_name`/`kubernetes_cluster`/`cluster_id` 标签，而 ARMS 的 `kube_pod_info` 这些标签全都没有。两道证明都失败，面板就 `state=unavailable`，理由是「指标存在，但无法自动确立集群身份」。Pod 级单资源图表仍放行。

正确的解法就是用网关的信任断言（[4.3](#43-网关侧填法与信任断言)）：每集群一个独立 ARMS 实例时勾 Trust single-cluster backend；共享存储时给 `cluster=<值>` 断言，前提是指标真的带该标签。

不要试图靠「新建自定义采集任务 + `metric_relabel_configs` 加 cluster 标签」来解决。默认基础 job（`cs-default-monitor`、`_arms/kubelet/cadvisor`、`_kube-state-metrics`）是系统预配置，控制台只能看不能改，也没有停用开关；自定义任务会与默认 job 重复采集，而 Radar 面板查询不带 job 过滤，`sum` 直接双倍计数。实例列表的「标签管理」是云资源分类标签，不注入时序数据；全局聚合实例也没有 relabel 注入能力。真要停默认 job 只能提工单。

### 4.6 验证与排障命令

先直接打云上 HTTP API，证明凭据和地址对：

```bash
# V2 用 AK/SK Basic；V1 把 -u 换成 -H "Authorization: <Token>"
curl -sG -u '<AccessKeyID>:<AccessKeySecret>' \
  '<HTTP API 地址>/api/v1/query' --data-urlencode 'query=up' | head -c 400
```

再复用子进程的连接与鉴权头，证明网关侧配置生效。子进程只监听回环、`--auth-mode=proxy`，端口见网关日志 `[multicluster] child <name> started (pid …, port …)`：

```bash
curl -sG -H 'X-Forwarded-User: <你的登录邮箱>' \
  'http://127.0.0.1:<子进程端口>/c/<集群名>/api/prometheus/query' \
  --data-urlencode 'query=up' --data-urlencode 'type=instant'
```

几个容易踩的点：

- 必须用 GET（`curl -sG`）。这个透传端点只注册了 GET，用 POST 会返回 HTTP 200 加空 body，很容易被误读成「查询无结果」。
- `/c/<集群名>` 前缀不能漏，漏了 404。
- 不存在 `/api/prometheus/status`（404），连通性一律用 `query=up` 判定。
- 判归因问题时接着查 `topk(5, container_cpu_usage_seconds_total)` 看 `id` 的实际格式，查 `kube_pod_info` 看标签键列表。
- 页面各面板的真实 PromQL 模板在上游 `pkg/prom/queries.go`（Pod 侧 `buildPodQuery`），golden 快照在 `pkg/prom/testdata/charts_golden.txt`。要复现页面查询请从这里取，别手写推测。

最后一个反向判据：Overview 的 Resource Usage 走 metrics-server（`metrics.k8s.io`），与 Prometheus 链路互不相干。上游有「Prometheus 给出 CPU 数据时隐藏 metrics-server 区块」的逻辑，所以 Overview 显示 metrics-server 用量，恰好说明 Prometheus 链路没给出 CPU 数据，不能当作 Prometheus 正常的证据。

---

## 五、实时流量：ACK Terway + Cilium Hubble

官方文档：[使用 Cilium Hubble 可视化 Terway 容器网络流量与拓扑](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/implement-network-observability-by-using-ack-terway-and-cilium-hubble)

### 5.1 前提与限制

| 项 | 要求 |
| --- | --- |
| 网络插件 | Terway ENI 多 IP + IPvlan 模式，创建集群时就要选 Terway / IPvlan |
| 判据 | `kube-system/eni-config` 的 `10-terway.conf` 里 `eniip_virtual_type` 必须为 `IPVLAN`；该项不存在或不是 IPVLAN，本集群就不支持 Hubble |
| 集群形态 | ACK 托管集群 |
| L7 能力 | 不支持 DNS、HTTP 这类 L7 解析，只有 L3/L4 流量与丢弃原因 |
| 指标开销 | `cilium_hubble_metrics` 开得越多开销越大，全量列表就是 `drop,tcp,flow,port-distribution,icmp` |

IPvlan 是集群创建期的选择，事后改不了。已建好的非 IPvlan 集群不要试图靠改 ConfigMap 硬开，走 [5.5](#55-不是-terway-ipvlan-集群怎么办) 的替代方案。

### 5.2 配置步骤

装和配两步都要做，只装 Helm 不改 eni-config，Hubble 不会有数据。

第一步，改 `eni-config`。ACK 控制台 → 目标集群 → 配置管理 → 配置项 → 命名空间选 `kube-system` → `eni-config` → YAML 编辑，在 `10-terway.conf` 下追加四个参数：

```json
"cilium_enable_hubble": "true",
"cilium_hubble_listen_address": ":4244",
"cilium_hubble_metrics_server": ":9091",
"cilium_hubble_metrics": "drop,tcp,flow,port-distribution,icmp"
```

| 参数 | 作用 |
| --- | --- |
| `cilium_enable_hubble` | 打开 Hubble 流量分析 |
| `cilium_hubble_listen_address` | 节点侧 Hubble gRPC 监听地址，relay 回源就是连这个端口 |
| `cilium_hubble_metrics_server` | Hubble 指标暴露地址，由 `kube-system/hubble-metrics` Service 承载，可被 Prometheus 采集 |
| `cilium_hubble_metrics` | 采集哪些指标，逗号分隔 |

改完必须重启 Terway 让配置生效：

```bash
kubectl rollout restart daemonset -n kube-system terway-eniip
kubectl -n kube-system rollout status daemonset/terway-eniip
```

第二步，安装 Hubble（relay 和 UI）。ACK 控制台 → 目标集群 → 应用 → Helm → 创建：

| 参数 | 值 |
| --- | --- |
| 应用名 | `ack-terway-hubble` |
| 命名空间 | `kube-system` |
| 来源 | 应用市场 |
| Chart | 应用场景选「全部」、架构 `amd64`、搜索 `ack-terway-hubble` |
| 参数 | `ingress.hosts` 填 Hubble UI 域名。要用官方 UI 才需要，Radar 只用 relay，可以不配 ingress |

装完确认关键对象都在：

```bash
kubectl -n kube-system get deploy,svc | grep -E 'hubble-relay|hubble-ui|hubble-metrics'
```

### 5.3 Radar 侧怎么连

网关不提供 Hubble 地址或凭据的填写框，别去找。子进程会自动在集群里找 `hubble-relay` Service，取 ClusterIP 或 DNS 名，再用自动 port-forward（apiserver `pods/portforward` 子资源）把 relay 的 gRPC 端口打到本地回环。

由此带来几个约束：

- 纳管凭据必须有 `pods/portforward` create，见 [1.1](#11-纳管用的-kubeconfig-需要什么权限)。
- `--disable-auto-port-forward` 关掉自动打洞后，Hubble 就没有替代通路，不能改成 NodePort/LoadBalancer 地址填进去。
- relay 启用 mTLS 时，子进程会读 relay 所在命名空间的 `hubble-relay-client-certs` Secret 拿客户端证书；明文 relay 不需要该权限。
- 流量源优先级是 Hubble > Istio > Calico > Caretta > Beyla（见上游 `radar/docs/traffic-sources.md`）。Live Traffic 的 source pill 会显示实际命中的源，显示 Hubble 才算装对了。
- Hubble 只有 flow 计数，没有字节数。地图上的边权是流量条数，不是带宽；想要带宽或速率请看 Prometheus 指标。

### 5.4 排障：plaintext 报错不等于缺证书

这是本仓库踩过的误诊坑，报错文案会把你带偏。

子进程先试明文、再试 TLS，而 `tlsConfig == nil` 时 TLS 分支被静默跳过，于是失败信息永远停在「plaintext gRPC connection test failed」。看到这句不要第一反应去搞证书，先证明明文链路本身通不通。另外探测预算只有 3 秒，port-forward 建隧道加 gRPC 握手都在这 3s 内，集群慢或跨地域时容易假失败。

按这个顺序排，每一步都能独立证伪：

```bash
# 1) relay 是否真的在明文模式、回源端口是否是 4244
kubectl -n kube-system logs deploy/hubble-relay --tail=100 | grep -Ei 'hubble-tls|peer|4244'
#    期望看到 hubble-tls=false、peer=<节点IP>:4244

# 2) 节点侧 Hubble 是否真的起来了（eni-config 改完有没有重启 Terway）
kubectl -n kube-system get cm eni-config -o yaml | grep -A2 cilium_enable_hubble
kubectl -n kube-system get pods -l app=terway-eniip -o wide

# 3) 手动打洞 + 直连，绕开 Radar 的 3s 预算
kubectl -n kube-system port-forward svc/hubble-relay 4245:80 &
grpcurl -plaintext -d '{"flow_filter":[{}]}' 127.0.0.1:4245 observer.Observer/GetFlows

# 4) 网关侧到底报了什么
grep -i hubble radar.log | tail -50
```

端口链要逐段核对：`eni-config` 的 `cilium_hubble_listen_address`（节点 4244）→ relay 的 peer 端口 → relay Service 端口（80/443）→ port-forward 本地端口。任一段不一致都会表现为同一个 plaintext 报错。

### 5.5 不是 Terway IPvlan 集群怎么办

| 网络方案 | 建议 |
| --- | --- |
| Cilium（自建或其他云） | 直接开 Hubble，Radar 同样自动发现 relay |
| Istio 服务网格 | 用 Istio 流量源，有 L7 信息 |
| Calico | 用 Calico 流量源 |
| Flannel / Terway 非 IPvlan / 其他 | 推荐 Beyla（eBPF，无需改网络插件）。Caretta 自 2025-03 起无更新，不再推荐 |

---

## 六、混合调度：ResourcePolicy + ACK Virtual Node

官方文档：[为应用配置自定义弹性资源优先级调度](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/configure-priority-based-resource-scheduling) · [部署 Virtual Node 调度到 ECI](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/deploy-the-virtual-node-controller-and-use-it-to-create-elastic-container-instance-based-pods)

### 6.1 两个依赖分别是什么

这里很容易只装一半：

| 依赖 | 谁提供 | 怎么装 |
| --- | --- | --- |
| `ResourcePolicy` CRD（`scheduling.alibabacloud.com/v1alpha1`） | ACK 托管 Pro 版的调度器内置，没有独立组件或安装命令 | 集群必须是 ACK 托管 Pro ≥ 1.20.11 且调度器版本达标；不达标只能升级集群/调度器或联系管理员 |
| ECI / ACS 弹性单元 | `ack-virtual-node`（ACK Virtual Node） | 组件管理 → 核心组件 → ACK Virtual Node → 安装 |

调度器版本门槛（官方原文）：

| ACK 集群版本 | 调度器版本要求 |
| --- | --- |
| 1.20 | `v1.20.4-ack-7.0` 及以上 |
| 1.22 | `v1.22.15-ack-2.0` 及以上 |
| 1.24 及以上 | 所有版本均支持 |

只用 ECS 节点池做优先级调度不需要 Virtual Node；units 里出现 `eci` 或 `acs` 就必须装 `ack-virtual-node`，否则 Pod 无处可调度。网关在缺 CRD 时的弹窗也是这么分开说的：先劝开通 ACK Pro 调度器，再提醒 ECI 单元需要 `ack-virtual-node`。

### 6.2 安装 ACK Virtual Node

1. ACK 控制台 → 目标集群 → 组件管理 → 核心组件 → 找到 ACK Virtual Node → 安装。
2. 按提示配置 ECI 相关参数（VSwitch、安全组等）。装完集群里会出现 `virtual-kubelet-*` 虚拟节点：

```bash
kubectl get nodes | grep virtual-kubelet
kubectl -n kube-system get deploy | grep -i virtual-node
```

`eci` / `acs` 单元由调度器内部自动加虚拟节点污点容忍（不体现在 Pod Spec 里），业务 Deployment 不需要自己写 tolerations。

### 6.3 网关表单能表达什么

工作负载详情 → Hybrid Schedule，对 eligible 负载常显：

- 单元资源类型 `ecs` / `eci` / `acs`，不暴露即将废弃的 `elastic`。
- ECS 单元圈定节点的方式：节点池（从 Node 的 `alibabacloud.com/nodepool-id` 标签聚合，名称取 `alibabacloud.com/nodepool-name`）、自定义标签、全部 ECS 节点。ECI/ACS 恒为 any。
- 每单元可设 `max`，即本单元最多调度多少 Pod，空表示不限。
- 溢出策略 `whenTryNextUnits.policy`：`LackResourceOrExceedMax`（默认）、`ExceedMax`、`TimeoutOrExceedMax`、`LackResourceAndNoTerminating`。选 Timeout 时填时长，默认 `1m`。
- 工作负载本体零改动。ResourcePolicy 靠 label selector 命中 Pod；更新时克隆 live 对象只覆写建模字段，`preemptPolicy` 等高级配置原样保留。
- 已存在命中该负载的 ResourcePolicy 会预填并走 apply 更新；表单表达不了的存量策略会提示改 YAML，不硬猜。

### 6.4 官方注意事项

下面几条照抄容易出事：

1. 保留标签不得进 workload selector。`alibabacloud.com/compute-class`、`alibabacloud.com/compute-qos` 会被系统在调度期间改写，放进 `spec.selector.matchLabels` 会导致控制器频繁重建 Pod。
2. 与 `pod-deletion-cost` 冲突，不能同时使用。
3. 不支持与 `ElasticResource` 实现的 ECI 弹性调度混用。
4. 逆序缩容是 BestEffort，不保证严格按 units 逆序。
5. `max` 仅在集群 ≥1.22 且调度器 ≥5.0 可用；`maxResources` 需调度器 ≥6.9.5。
6. 与弹性节点池同用时，把弹性节点池包进某个 Unit，且该 Unit 不要设 `max`，否则可能弹不出节点。
7. cluster-autoscaler 不感知 `max`，实际弹出实例数可能超过 `max`；`ExceedMax` 策略下节点池长时间弹不出节点会让 Pod Pending。
8. 调度器 <6.1 或集群 ≤1.20 时，关联 Pod 未完全删除前不要修改 ResourcePolicy；调度器 <5.0 或集群 ≤1.20 时，策略创建前已存在的 Pod 会最先被缩容。
9. `acs` 需集群 ≥1.26 且调度器 ≥6.7.1；调度器 <6.8.3 不支持多个 acs Unit；ACS Unit 不支持 `timeout`，只受 `max` 限制。
10. 想优先触发节点池自动伸缩，用 Unit 的 `podLabels` 加 `k8s.aliyun.com/resource-policy-wait-for-ecs-scaling: "true"`。该标签不会被写到 Pod 上，也不参与计数。

### 6.5 验证

```bash
kubectl get crd resourcepolicies.scheduling.alibabacloud.com
kubectl -n <ns> get resourcepolicy
kubectl -n <ns> describe resourcepolicy <name>     # 看 units / whenTryNextUnits
kubectl -n <ns> get pods -o wide                   # 扩容后确认落在预期节点池或虚拟节点
```

---

## 七、成本（Cost V2）

官方文档：[启用成本洞察](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/enable-cost-insights) · [通过 API 获取成本数据概述](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/overview-of-calling-an-api-to-query-cost-insights-data) · [通过 Cost V2 API 获取成本数据](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/call-the-cost-v2-api-to-query-cost-data) · [adapter 的 Prometheus 配置（基于阿里云 Prometheus 指标的容器水平伸缩）](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/horizontal-pod-scaling-based-on-prometheus-service-metrics-1)

### 7.1 三个组件各管什么

| 组件 | 干什么 | 不干什么 |
| --- | --- | --- |
| 阿里云 Prometheus | 提供资源用量时序 | — |
| 成本洞察（`ack-cost-exporter`） | 出账单口径的成本数据、控制台成本分析大盘 | 不提供 Radar 读的 Cost V2 API |
| `ack-alibaba-cloud-metrics-adapter` | 提供 `ack-metrics-adapter-api-service:8080` 的 `GET /v2/cost`，以及 HPA 用的聚合指标 API | 不配 `prometheus.url` 就没有数据源 |

最常见的误解是「只开成本洞察就够了」。Radar 读的是 adapter 的 Cost V2 API，所以成本洞察和 adapter 两个都要装，且 adapter 必须指向第四章那套 Prometheus。

### 7.2 安装与配置步骤

第一步，阿里云 Prometheus，见第四章（含安全组检查）。

第二步，开通成本洞察。前提是集群 ≥ 1.18.8 且已开启阿里云 Prometheus。

1. ACK 控制台 → 目标集群 → 成本套件 → 成本洞察 → 授权并安装 `ack-cost-exporter`。
2. 账单数据授权分两种情况：
   - ACK 托管集群：系统自动授予，完成后创建 `AliyunCSManagedCostRole` 角色，也可点「访问控制快速授权」手动确认。
   - ACK 专有集群：需自己给 `KubernetesWorkerRole-***` 的策略补上 `bssapi:QueryInstanceBill` / `bssapi:DescribeInstanceBill`、`ecs:DescribeDisks` / `DescribeSpotPriceHistory` / `DescribeInstances` / `DescribePrice`、`eci:DescribeContainerGroupPrice`。
3. 开启费用标签：到费用与成本控制台开启费用标签功能，并启用 `ack.aliyun.com` 与 `ack.alibabacloud.com/nodepool-id` 两个标签。不开启的话，成本洞察拿不到账单与节点池分析数据，默认就会过滤掉这部分。
4. 计费上留个心：成本洞察会把账单、价格类基础指标上报到阿里云 Prometheus，修改默认设置（例如默认存储时长）可能产生额外费用。

第三步，安装并配置 `ack-alibaba-cloud-metrics-adapter`。ACK 控制台 → 目标集群 → 应用 → Helm → 安装（已装则点更新），参数区填下面这段，YAML 取自上面第四份官方文档：

```yaml
AlibabaCloudMetricsAdapter:
  prometheus:
    enabled: true                     # 打开 Prometheus adapter 总开关
    url: https://cn-beijing.arms.aliyuncs.com:9443/api/v1/prometheus/xxxx/xxxx/xxxx/cn-beijing
    # V1 开了 Token / V2 未开免密时必填：
    prometheusHeader:
      - Authorization: Basic <base64(AccessKeyID:AccessKeySecret)>
    metricsRelistInterval: 1m         # 保持默认
    logLevel: 5                       # 保持默认
  adapter:
    rules:
      default: false                  # 预置指标建议关闭
      custom: []                      # HPA 用自定义指标时再按第八章配规则
```

`url` 与网关侧填的是同一个 HTTP API 地址，`Authorization` 的取值规则同 [4.1](#41-授权文档)。注意这里的凭据写在 Helm values（集群内），与网关侧「只写不读」的凭据是两份独立配置，换 AK 时两边都要改。

第四步，网关侧 RBAC。纳管凭据需要 `services/proxy` 的 `get`（kube-system）。Radar 用托管 kubeconfig 经 apiserver service proxy 取数，不走公网，也不需要 adapter 暴露 LB。跨账号授权过来的集群最容易缺这条，缺了成本页会报权限错误而不是「没数据」。

### 7.3 验证

```bash
# 组件与 Service 是否在
kubectl -n kube-system get deploy ack-alibaba-cloud-metrics-adapter ack-cost-exporter
kubectl -n kube-system get svc ack-metrics-adapter-api-service

# 用与网关完全相同的路径取数，能返回 JSON 就说明链路通
kubectl get --raw \
  '/api/v1/namespaces/kube-system/services/http:ack-metrics-adapter-api-service:8080/proxy/v2/cost?window=today&aggregate=namespace' \
  | head -c 600
```

Cost V2 常用参数：`window`（`today`/`week`/`month`/`yesterday`/`7d`/RFC3339 对/Unix 秒对）、`filter`（`namespace:"default"+label[app]:"nginx"`）、`step`、`aggregate`（`namespace`/`controller`/`controllerKind`/`label:<name>`/`node`）、`idle`（默认 true）、`shareIdle`（默认 false）、`shareSplit`（`weighted` 默认，或 `even`）、`idleByNode`。

### 7.4 成本权重热调的副作用

- 网关的成本权重滑块（仅超管）会 patch `kube-system/ack-alibaba-cloud-metrics-adapter` Deployment 的 `--cost-weights` 参数，改 Pod 模板从而触发 adapter 滚动重启。重启期间成本查询会短暂失败，属预期。
- patch 不回写 Helm release values，之后任何一次 Helm 升级都会把权重重置回 chart 里的值。调完权重请记录数值，升级后复核。
- 权重是定价模型口径（CPU/内存单价比例），不是账单金额本身。改权重会改变 CPU/内存两列的拆分比例。

### 7.5 调度水位推荐

Rightsizing 推荐里的「调度水位比例」= Σ Pod requests ÷ Σ Node capacity。Pod 请求取 `max(容器 requests 之和, 最大 init 容器 request)`，排除终态 Pod，结果缓存 60s。

它只依赖 kubeconfig 里的 Pod/Node 读权限，不依赖 Prometheus 与成本组件。所以「成本页没数据但水位比例有值」是正常现象，不要据此判断成本链路健康。

---

## 八、弹性伸缩：HPA / CronHPA / AHPA

工作负载详情 → Autoscaling，一个弹窗里三方案切换。缺组件时会给安装引导并拦截提交。

### 8.1 HPA（原生 `autoscaling/v2`）

| 指标类型 | 依赖 | 说明 |
| --- | --- | --- |
| Resource（cpu/memory 利用率） | metrics-server（ACK 默认装） | 走 `metrics.k8s.io`，与 Prometheus 无关 |
| Pods / External（Prometheus 指标） | `ack-alibaba-cloud-metrics-adapter` + 第四章 Prometheus | 走 `custom.metrics.k8s.io` / `external.metrics.k8s.io` 聚合 API |

Prometheus 指标行要能选，必须在 adapter 的 Helm values 里配 `adapter.rules.custom` 转换规则，例如：

```yaml
adapter:
  rules:
    default: false
    custom:
      - seriesQuery: 'container_cpu_usage_seconds_total{namespace!="",pod!=""}'
        resources:
          overrides:
            namespace: { resource: "namespace" }
            pod: { resource: "pod" }
        name:
          matches: "^(.*)_seconds_total"
          as: "${1}_core_per_second"
        metricsQuery: 'sum(rate(<<.Series>>{<<.LabelMatchers>>}[1m])) by (<<.GroupBy>>)'
```

网关内置的预设指标名与官方模板一致：Pods 侧 `http_requests_per_second`、`container_cpu_usage_core_per_second`、`container_memory_working_set_bytes_per_second`；External 侧 `http_requests_per_second`、`arms_app_requests_count_per_second`。adapter 里没配对应规则，这些名字就查不到值，表单会直接拦下并提示装 adapter。

验证聚合 API：

```bash
kubectl get --raw "/apis/external.metrics.k8s.io/v1beta1/" | head -c 400
kubectl get --raw "/apis/custom.metrics.k8s.io/v1beta1/namespaces/<ns>/pods/*/container_cpu_usage_core_per_second" | head -c 400
kubectl top pods -n <ns>          # 这条只证明 metrics-server 正常
```

`behavior` 提供四档预设：`default`、`fastUp`、`fastUpSlowDown`、`noScaleDown`，对应 ACK《通过 behavior 字段精细调节 HPA 扩缩容灵敏度》。

### 8.2 CronHPA（定时扩缩容）

官方文档：[CronHPA 定时扩缩容](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/cronhpa)

1. 安装组件：ACK 控制台 → 目标集群 → 组件管理 → 「应用管理」页签 → `ack-kubernetes-cronhpa-controller` → 安装。注意不在「核心组件」页签，找不到多半是页签选错了。
2. CRD 是 `autoscaling.alibabacloud.com/v1beta1` / `CronHorizontalPodAutoscaler`。
3. 网关表单支持多任务行（每天/每周/自定义），cron 是 6 字段（含秒），如 `0 0 9 * * *`；支持 `targetSize`、`runOnce`、`excludeDates`（排除日期同样是 6 字段 cron，如 `* * * 15 11 *`）。
4. 与 HPA 共存时要注意：CronHPA 与 HPA 互不感知，同时直接指向 Deployment 会互相覆盖。官方兼容方案是把 HPA 作为 CronHPA 的扩缩容对象，网关检测到该负载已有 HPA 时，会自动把 `scaleTargetRef` 指向那个 `autoscaling/v2` HPA，而不是 Deployment。
5. 前提是当前应用只有一个 HPA 对象。CronHPA 可作用于任何支持 scale 子资源的对象（Deployment、StatefulSet 等）。

```bash
kubectl get crd cronhorizontalpodautoscalers.autoscaling.alibabacloud.com
kubectl -n <ns> get cronhpa
kubectl -n kube-system get deploy | grep cronhpa
```

### 8.3 AHPA（弹性预测）

官方文档：[在 ACK 集群部署 AHPA 实现弹性预测扩缩容](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/deploy-ahpa)

两条硬门槛：集群是 ACK 托管或 ACK Serverless；已开启 Prometheus 监控且至少已收集 7 天应用历史数据（CPU、Memory 等）。所以新接入的集群当天装 AHPA 是看不到预测结果的，要么等 7 天，要么直接对已有线上应用启用。

步骤：

1. 组件管理 → 定位 AHPA Controller → 安装。
2. 配置 Prometheus 查询地址：在 `kube-system` 建 ConfigMap `application-intelligence`：

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: application-intelligence
  namespace: kube-system
data:
  prometheusUrl: "http://cn-hangzhou-intranet.arms.aliyuncs.com:9443/api/v1/prometheus/xxx/xxx/xxx/cn-hangzhou"
  token: "eyJhxxxxx"
  # 仅当要看 AHPA 的 Prometheus 大盘时才需要下面三项（Remote Write）：
  # prometheus_writer_url: "<Remote Write 内网地址>"
  # prometheus_writer_ak: "<AccessKeyID>"
  # prometheus_writer_sk: "<AccessKeySecret>"
```

```bash
kubectl apply -f application-intelligence.yaml
```

这里的 `prometheusUrl` 与网关侧、adapter 侧是第三份独立配置，三处地址和凭据要保持一致。V2 实例的鉴权口径见 [4.1](#41-授权文档)，以控制台设置页为准。

3. CRD 是 `autoscaling.alibabacloud.com/v1beta1` / `AdvancedHorizontalPodAutoscaler`。
4. 网关表单字段与默认值：`scaleStrategy` 默认 `observer`（只观察不伸缩）、`minReplicas`/`maxReplicas`、Resource 指标（cpu/memory 利用率）、`stabilizationWindowSeconds`（默认 300）、`prediction.quantile`（默认 99，推荐 90~99）、`prediction.scaleUpForward`（冷启动时间，默认 180s）、可选 `instanceBounds`。
5. `instanceBounds` 的 cron 是 5 字段（分 时 日 月 周），与 CronHPA 的 6 字段不同，别混用。
6. 上线节奏建议先 `observer` 观察预测是否符合预期（可与现有 HPA 的实际副本对比），确认后再改 `auto`。`proactive` 只生效主动预测，`reactive` 只生效被动预测。

```bash
kubectl get crd advancedhorizontalpodautoscalers.autoscaling.alibabacloud.com
kubectl -n kube-system get cm application-intelligence -o yaml
kubectl -n <ns> get ahpa
kubectl -n <ns> describe ahpa <name>     # 看预测状态与事件
```

### 8.4 怎么选

| 场景 | 方案 |
| --- | --- |
| 负载随 CPU/内存波动 | HPA Resource，只需 metrics-server，最省事 |
| 有明确周期（早高峰、夜间批处理） | CronHPA；已有 HPA 时让它指向 HPA |
| 周期不规律、想提前预热 | AHPA，先 observer 观察 ≥7 天数据后的预测，再 auto |
| 按 QPS/RT 等业务指标伸缩 | HPA + adapter 的 Prometheus 指标，要先配转换规则 |

---

## 九、网络策略：NetworkPolicy / GlobalNetworkPolicy

官方文档：[在 ACK 集群使用网络策略](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/use-network-policies) · [使用 ACK GlobalNetworkPolicy](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/using-ack-globalnetworkpolicy)

### 9.1 前提

两个组件加一个开关，版本都要够：

| 项 | 要求 |
| --- | --- |
| 网络插件 | Terway ≥ 1.9.4，且启用 NetworkPolicy |
| 集群级策略 | Poseidon ≥ 0.5.1（组件管理 → 网络 → Poseidon）。安装时勾选「为 ECI 实例启用 NetworkPolicy」才能覆盖 ECI |
| CRD | 标准 `networking.k8s.io/v1 NetworkPolicy`；ACK 集群级 `network.alibabacloud.com/v1beta2 GlobalNetworkPolicy` |

官方明确不支持的场景：独占 ENI 模式的节点、虚拟节点（virtual-kubelet）、混合云节点不受 GlobalNetworkPolicy 约束。也就是说混合调度把 Pod 溢到 ECI 时，别指望 GNP 还能管住它，安全边界要重新设计。

### 9.2 数量与语义限制

这些约束网关表单已经落成校验：

| 限制 | 值 |
| --- | --- |
| 集群内 GlobalNetworkPolicy 总数 | < 100 |
| 单个 GNP 的 ingress / egress 规则数 | 各 < 20 |
| 单条规则的 ports 数 | < 10 |
| `ipBlock` 与 `podSelector`/`namespaceSelector` | 同一条目内互斥，只能二选一 |
| `ipBlock` 匹配范围 | Terway eBPF 下只匹配集群外地址，集群内互访请用 Pod/namespace 选择器 |
| GNP 未指定 `namespaceSelector` | 作用于全集群所有 Pod，表单会明确警告 |
| GNP 的「同命名空间」范围 | 不存在。集群级策略没有 same-ns 语义，表单会自动改成 all |

### 9.3 使用与验证

入口在命名空间或工作负载的 Set Network Policy，可选 `NetworkPolicy (namespace)` 或 `GlobalNetworkPolicy (cluster, ACK)`。缺 GNP CRD 时弹窗原文是 "Install the Poseidon component (0.5.1+) with ACK NetworkPolicy enabled, on Terway 1.9.4+."，照此装即可。表单内置 ACK 文档场景模板（默认拒绝、只放通同 ns、放通指定 ns 等），提交前一律走 manifest 审查。

```bash
kubectl get crd globalnetworkpolicies.network.alibabacloud.com
kubectl -n kube-system get ds terway-eniip -o jsonpath='{.spec.template.spec.containers[0].image}'   # 核对 Terway 版本
kubectl -n kube-system get deploy | grep -i poseidon
kubectl get globalnetworkpolicy
kubectl -n <ns> get networkpolicy
```

策略生效后可以用第五章的 Hubble 看被丢弃的流量（`drop` 指标）来验证是否符合预期，这也是 Hubble 和 NetworkPolicy 一起装的额外收益。

---

## 十、灰度与分批发布：ALB Ingress + Argo Rollouts

这两类功能依赖两套完全不同的云侧组件，别混为一谈。

### 10.1 Set Ingress / Set Canary：ALB Ingress Controller

官方文档：[管理 ALB Ingress Controller](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/manage-the-alb-ingress-controller-1) · [ALB Ingress 全量配置字典](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/alb-ingress-configuration-dictionary) · [通过 ALB Ingress 实现灰度发布](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/use-alb-ingresses-to-perform-canary-releases-1)

1. 组件管理 → 网络 → ALB Ingress Controller → 安装。
2. 安装时的 AlbConfig 选项决定后续要不要手工补：选「新建」或「使用已有」ALB 实例，会自动创建名为 `alb` 的 `AlbConfig` 与 `IngressClass`；选「暂不创建」就必须自己建 `AlbConfig` 和 `IngressClass`，否则 Ingress 写了也不生效。
3. 网关侧只支持 `ingressClassName: alb`，`nginx` 明确拒绝，`apig` 尚未支持。Set Ingress 的「高级配置」按官方全量配置字典固定列出所有支持的 `alb.ingress.kubernetes.io/` 注解。
4. Canary 有个关键约束：灰度 Ingress 必须与正式（非灰度）ALB Ingress 共享完全相同的 host 和 path，ALB 按字面相等关联灰度规则。网关会从正式 ALB Ingress 预填域名、路径、Class 并锁定路由规则，灰度后端默认取当前工作负载的 Service。
5. 灰度策略三选一：`canary-weight`（百分比）、`canary-by-header`（可带 `-value`）、`canary-by-cookie`。weight 0% 等于不放流量；`canary: "true"` 但没配任何策略，拓扑上会提示 No canary policy set。
6. 拓扑识别 ALB 与 nginx 两套前缀（`alb.ingress.kubernetes.io/`、`nginx.ingress.kubernetes.io/`），但创建只走 ALB。

```bash
kubectl get ingressclass
kubectl get albconfig -A
kubectl -n kube-system get deploy | grep -i alb
kubectl -n <ns> get ingress -o yaml | grep -E 'ingressClassName|canary'
```

计费上要注意：卸载 ALB Ingress Controller 之前必须先删除 `AlbConfig`，否则自动创建的 ALB 实例会残留并持续计费。

### 10.2 Rolling Update / Convert to Deployment：Argo Rollouts

官方文档：[Argo Rollouts 安装](https://argoproj.github.io/rollouts/installation/) · [ACK One GitOps + Argo Rollouts 金丝雀发布](https://help.aliyun.com/zh/ack/distributed-cloud-container-platform-for-kubernetes/use-cases/using-argo-rollouts-to-implement-canary-release-based-on-ack)

CRD 是 `rollouts.argoproj.io`，对象为 `argoproj.io/v1alpha1` / `Rollout`。本网关的分批发布用的是 Argo Rollouts，不是 OpenKruise，装错组件入口会一直提示缺 CRD。安装方式是 Helm 装 Argo Rollouts controller（集群级 CRD 加 controller），或使用 ACK One GitOps 相关组件。

主形态是原地转换：把 Deployment 换成同名 Rollout，模板和选择器原样克隆，`pod-template-hash` 保持一致，于是认领现有 ReplicaSet，Pod 零重启、Service/Ingress 零改动。

兼容形态有两种：`workloadRef` 引用型 Rollout 可以只编辑 `steps`（update 模式），或一键转为原地（convert 模式，转换被引用 Deployment 后删除引用型 Rollout）。分批参数是批次数和每批暂停秒数（`DEFAULT_BATCHES` / `DEFAULT_PAUSE_SECONDS`），按 Pod 数换算每批副本。缺 CRD 时弹通知窗劝联系管理员安装，入口不隐藏。

```bash
kubectl get crd rollouts.argoproj.io
kubectl -n <ns> get rollout
kubectl -n <ns> describe rollout <name>    # 看 steps 推进与暂停状态
```

---

## 十一、镜像仓库 ACR

查目录和拉镜像是两条独立的链路，各自要各自的授权，配好一个不等于另一个能用。GPU 共享调度也放在本章末尾。

### 11.1 镜像级联选择（网关查 ACR 目录）

1. 准备 ACR 企业版实例，个人版不支持这套 OpenAPI 目录查询。
2. 按[网关全局凭据与 RAM 最小权限](multicluster.md#阿里云全局凭据)为专用 RAM 用户授予 ACR 查询权限并创建 AccessKey。此链路不需要 `cr:Pull*`。
3. 在网关 Settings → Image registry 填写以下字段。先测试连接再保存；试连只验证命名空间权限，保存后在镜像选择器中展开仓库、Tag，验证其余权限。

| 字段 | 示例 / 说明 |
| --- | --- |
| Region | `cn-hangzhou` |
| Instance ID | `cri-xxxxxxxxxxxxxxxx` |
| 鉴权模式 | 选择「全局阿里云 AccessKey」继承网关凭据，或选择「独立 AccessKey（AK/SK）」 |
| AccessKey ID | 仅独立模式显示，填写 RAM 用户的 AccessKey ID |
| AccessKey Secret | 仅独立模式显示，只写不读；原 AK ID 未变时可留空沿用已存 Secret |
| Registry domain (optional) | 可选，留空由 `GetInstanceEndpoint` 取实例公网域名 |

4. 网关调用 `cr/2018-12-01` 的 ListNamespace → ListRepository → ListRepoTag → GetInstanceEndpoint，端点 `https://cr.<region>.aliyuncs.com`，ACS3-HMAC-SHA256（v3）签名，纯标准库实现、无 SDK 依赖。每次都是实时查询，没有库存缓存，ACR 侧新建的仓库和 tag 立刻可见。
5. 可见性有个约定：只列出「ACR 命名空间名 = 网关项目名，且该命名空间默认仓库类型为 PUBLIC」的镜像。想让用户在表单里选到镜像，ACR 命名空间要与项目同名，且默认仓库类型设为公开，私有仓库不列。
6. 出网要求：网关 ECS 能访问 `cr.<region>.aliyuncs.com`（公网地域端点）。

### 11.2 集群拉镜像（免密组件）

官方文档：[配置免密组件同账号拉取 ACR 镜像](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/non-secret-pulling-container-image)

上一节配的是网关查目录，集群真正拉镜像是另一回事：

- 组件管理 → `aliyun-acr-credential-helper`（免密组件）→ 安装，配置 `kube-system/acr-configuration`。
- 或者手工创建 `imagePullSecret` 并在工作负载里引用，网关的 Credentials / SecretEnv 相关入口可以协助。

上一节配好了但这里没配，结果就是表单能选到镜像、Pod 却 `ImagePullBackOff`。这是最典型的「看起来都配了却跑不起来」。

```bash
kubectl -n kube-system get cm acr-configuration -o yaml
kubectl -n kube-system get deploy | grep acr-credential
kubectl -n <ns> get pod <pod> -o jsonpath='{.spec.imagePullSecrets}'
kubectl -n <ns> describe pod <pod> | grep -A5 Events   # 看是否 ImagePullBackOff
```

### 11.3 GPU 共享调度

官方文档：[开启调度功能（独占/共享/拓扑/卡型）](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/enable-scheduling)

| 表单选项 | 写入的资源键 | 云侧依赖 |
| --- | --- | --- |
| 独占 GPU | `nvidia.com/gpu` | 节点装 NVIDIA 设备插件，ACK GPU 节点池默认具备 |
| 共享 GPU（显存隔离） | `aliyun.com/gpu-mem` | 云原生 AI 套件 → 一键部署 `ack-ai-installer`（仅 ACK 托管 Pro）+ 节点池标签 |

节点标签是 `ack.node.gpu.schedule`（取值 `cgpu` / `core_mem` / `share` / `mps`）和 `ack.node.gpu.placement`（`binpack` / `spread`）。

```bash
kubectl get nodes <node> -o yaml | grep -E 'aliyun.com/gpu-mem|aliyun.com/gpu-core.percentage|nvidia.com/gpu'
```

节点没有 `aliyun.com/gpu-mem` 可分配量，共享 GPU 的 Pod 就永远 Pending，这不是表单的问题。

---

## 十二、登录与组织（钉钉 / 飞书 / OIDC）

细节见 [multicluster.md](multicluster.md)，这里只列接入时必须做对的几件事。

| 项 | 要求 |
| --- | --- |
| 回调 | IdP 或开放平台侧只登记一个：`<public-url>/auth/callback`，子进程不接触 IdP |
| HTTPS | 钉钉/飞书模式生产必须 https，身份来自服务端 TLS 直连 |
| 组织限定 | 钉钉配 `--auth-dingtalk-corp-id`、飞书配 `--auth-feishu-tenant-key`，否则组织外人员也能登录（登录后无授权只见无权限页） |
| 钉钉权限 | `Contact.User.Read` 加「邮箱等个人信息」；企业邮箱兜底还需通讯录成员信息读和部门信息读，设部门编码需部门信息写 |
| 飞书权限 | `contact:user.email:readonly`（企业邮箱优先、个人邮箱兜底）；部门自动授权需 `contact:user.base:readonly` + `contact:department.base:readonly`，或更宽的 `contact:contact.base:readonly` |
| 通讯录授权范围 | 必须覆盖目标员工与部门，否则链路上查不到人，fail-closed |
| 身份键 | username 就是邮箱。邮箱换绑等于身份漂移，既有授权不迁移 |
| 超管预置 | 对外暴露入口之前先 `admins add <你的邮箱> --postgres-dsn ...` |

部门到项目的自动授权走同名约定：

- 钉钉的映射键是部门编码 `code`（组织自维护，≤30 字符）；飞书的映射键是自定义部门 ID `department_id`，不是 `od-` 开头的 `open_department_id`，系统自动生成的 ID 不会命中项目名。
- 值必须等于已存在的项目名。项目名强制小写 ASCII slug，中文部门名不参与匹配。
- 映射父部门即覆盖其全部子部门成员；只产生 readonly，ops 不由部门产生。
- 只有下一次成功 SSO 认证才同步 IdP 组和部门快照；网关里的手工撤权不等重新登录。Cookie/PAT 不会回写旧组；需立即阻断新请求时用 `admins disable <username>`。
- fail-closed：通讯录链任一步失败，本次登录零部门 groups（登录本身成功，手工授权不受影响，网关日志告警）。

---

## 十三、容易漏掉的配套项

按「漏了会怎样」排序，逐项自查：

| # | 容易漏的项 | 漏了的症状 | 去哪补 |
| --- | --- | --- | --- |
| 1 | 节点安全组放行 TCP 10250/9100，两条源：`100.64.0.0/10` 和 VPC 网段 | 所有 kubelet 抓取超时，Metrics 全空白，集群内部却一切正常 | [4.4](#44-安全组提醒) |
| 2 | Prometheus 信任断言（single-cluster 或 cluster label） | 有数据但 workload 面板 unavailable，理由是无法确立集群身份 | [4.5](#45-有数据但面板还是-unavailable) |
| 3 | 换 Prometheus URL 或凭据后重新声明断言 | 换后端后断言被自动清空，面板又变 unavailable | [4.3](#43-网关侧填法与信任断言) |
| 4 | 内网与公网 HTTP API 地址选错 | 网关在别的 VPC 却填内网地址，连接超时 | [1.2](#12-网络可达性网关-ecs-视角) |
| 5 | `services/proxy` get（kube-system）权限 | 成本页报权限错误，跨账号授权的集群最常缺 | [1.1](#11-纳管用的-kubeconfig-需要什么权限) |
| 6 | `pods/portforward` create 权限 | Hubble 与指标自动打洞失败；关掉自动 port-forward 后 Hubble 无替代通路 | [5.3](#53-radar-侧怎么连) |
| 7 | 成本洞察开了但 adapter 没装或没配 `prometheus.url` | 控制台成本大盘有数据，Radar 成本页空 | [7.1](#71-三个组件各管什么) |
| 8 | 费用标签未开启（在「费用与成本」开 `ack.aliyun.com`、`ack.alibabacloud.com/nodepool-id`） | 成本洞察拿不到账单与节点池分析数据 | [7.2](#72-安装与配置步骤) |
| 9 | Helm 升级重置成本权重 | 调好的 CPU/内存单价比例被打回原形 | [7.4](#74-成本权重热调的副作用) |
| 10 | metrics-server 与 Prometheus 是两条链路 | 用 Overview 有用量误判 Prometheus 正常 | [4.6](#46-验证与排障命令) |
| 11 | Terway 不是 IPvlan | Hubble 装了也没数据，且事后无法改 | [5.1](#51-前提与限制) / [5.5](#55-不是-terway-ipvlan-集群怎么办) |
| 12 | 改完 `eni-config` 没重启 Terway | 配置写了但节点侧 Hubble 没起 | [5.2](#52-配置步骤) |
| 13 | GNP 不覆盖虚拟节点、独占 ENI、混合云节点 | 混合调度溢到 ECI 后策略失效，安全边界出现缺口 | [9.1](#91-前提) |
| 14 | Poseidon 安装时没勾「为 ECI 实例启用 NetworkPolicy」 | ECI Pod 不受策略约束 | [9.1](#91-前提) |
| 15 | ACK Pro 调度器版本不够 | ResourcePolicy CRD 不存在，且没有独立组件可装 | [6.1](#61-两个依赖分别是什么) |
| 16 | 保留标签进了 workload selector | Pod 被控制器反复重建 | [6.4](#64-官方注意事项) |
| 17 | AHPA 没有 7 天历史数据 | 当天装完看不到任何预测 | [8.3](#83-ahpa弹性预测) |
| 18 | AHPA 的 `application-intelligence` ConfigMap 没建 | AHPA Controller 装了但不工作 | [8.3](#83-ahpa弹性预测) |
| 19 | CronHPA 与 HPA 同时直接指向 Deployment | 两者互相覆盖副本数 | [8.2](#82-cronhpa定时扩缩容) |
| 20 | adapter 没配 `rules.custom` | HPA 的 Prometheus 指标行选不了或查不到值 | [8.1](#81-hpa原生-autoscalingv2) |
| 21 | ALB 选了「暂不创建」却没手建 AlbConfig/IngressClass | Ingress 写了不生效 | [10.1](#101-set-ingress--set-canaryalb-ingress-controller) |
| 22 | 卸载 ALB Controller 前没删 AlbConfig | ALB 实例残留，持续计费 | [10.1](#101-set-ingress--set-canaryalb-ingress-controller) |
| 23 | 装成 OpenKruise 而不是 Argo Rollouts | 分批发布入口一直提示缺 CRD | [10.2](#102-rolling-update--convert-to-deploymentargo-rollouts) |
| 24 | ACR 免密组件没装 | 表单能选镜像，Pod ImagePullBackOff | [11.2](#112-集群拉镜像免密组件) |
| 25 | ACR 命名空间名不等于项目名，或默认仓库类型非 PUBLIC | 级联选择里看不到自己的镜像 | [11.1](#111-镜像级联选择网关查-acr-目录) |
| 26 | GPU 共享缺 `ack-ai-installer` 与节点标签 | 共享 GPU Pod 永远 Pending | [11.3](#113-gpu-共享调度) |
| 27 | 节点没打 `namespace` label | 非超管看不到任何节点 | [Step 5](#step-5--给节点打归属-label) |
| 28 | 生产集群用 `dual` 但只有一名可审批人 | 变更申请无人可批，卡死 | [Step 4](#step-4--登录超管项目与授权) |
| 29 | 首装未用离线 CLI 预置超管 | 可以登录，但无人拥有超管权限，无法纳管集群 | [第一章](#一接入前置网关侧) |
| 30 | 邮箱换绑或部门调岗后没重新登录 | 身份漂移、授权不迁移，部门快照不更新 | [第十二章](#十二登录与组织钉钉--飞书--oidc) |
| 31 | 三处 Prometheus 配置不一致（网关、adapter、AHPA ConfigMap） | 部分功能有数据、部分没有，最难排 | [7.2](#72-安装与配置步骤) / [8.3](#83-ahpa弹性预测) |
| 32 | 子进程端口对外暴露 | 绕过网关鉴权直连数据面，子进程只认 `X-Forwarded-User` | [第十四章](#十四上线前安全检查) |
| 33 | kube-state-metrics 采集缺失 | 归因兜底与部分面板无数据 | [第四章](#四prometheusarms--云监控对接) |
| 34 | debug / reachability 镜像拉不动 | 节点调试、连通性探测失败 | 子进程参数 `debug-image`（默认已指国内可达镜像）、`reachability-image`，见 [Step 3](#step-3--纳管集群) |

---

## 十四、上线前安全检查

- [ ] `--public-url` 是 https 且证书有效，钉钉/飞书身份依赖服务端 TLS 直连。
- [ ] 子进程端口（`--child-port-base` 起，默认 9310）只监听回环；不要公开端口。网关运行在独占主机或隔离网络；开放共享生产环境前须先完成通道认证。
- [ ] 网关 ECS 安全组只放行入口端口（默认 9290）给预期来源，PostgreSQL 不对外。
- [ ] 超管已用离线 CLI 预置，且至少两名可审批人（生产 `dual` 策略）。
- [ ] Prometheus V2 与 ACR 凭据使用专用 RAM 用户，按 [RAM 最小权限指引](multicluster.md#创建-ram-用户和授权)授权，不使用主账号 AK。
- [ ] 节点安全组的 Prometheus 放行规则自己维护，不复用云产品自建安全组，见 [4.4](#44-安全组提醒)。
- [ ] 纳管凭据权限已按 [1.1](#11-纳管用的-kubeconfig-需要什么权限) 核对；普通用户权限由网关授权体系收窄，不直接发 cluster-admin kubeconfig。
- [ ] 生产集群已勾 Production 并选定 `confirm` 或 `dual` 策略。
- [ ] 节点 `namespace` label 已打标，非超管视角实测只见自己的 namespace 和节点。
- [ ] 应急止血手段已演练：离线 `admins` CLI（只需 DSN）、撤销会话与授权、`disable-exec` 子进程参数。
- [ ] 卸载与退场流程已知：先删 AlbConfig 再卸 ALB Controller，避免计费残留；删集群纳管记录会连带清理网关自有 RBAC 绑定。