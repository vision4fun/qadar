# Multi-Cluster 网关

一个低耦合的多集群扩展：网关统一持有 OIDC 登录，为每个纳管集群拉起一个独立的
Radar 子进程（proxy 鉴权 + 独立 `--base-path`），浏览器只访问网关一个入口。

## 仓库布局与无侵入机制

```
radar/            ← 纯净上游 Radar（submodule，git 工作树保持干净）
gateway/          ← 网关 Go 源码，按功能域分子目录（构建时 overlay 平铺进 radar 模块的虚拟 cmd/multicluster）
  ├─ *.go         ← 装配入口（main/config）、PG 基座（store）、子进程编排（supervisor）+ 核心测试
  ├─ proxy/       ← HTTP 反代：路由/认证/集群 API/能力注入/脱敏
  ├─ acr/         ← ACR 镜像仓库功能域（handler + store + 测试）
  ├─ admins/      ← 超管功能域（handler + RBAC 同步 + CLI + 测试）
  ├─ grants/      ← 项目授权功能域（handler + RBAC + CLI + store + SSO 同步 + 测试）
  ├─ tokens/      ← PAT 功能域
  └─ quota/       ← 命名空间配额功能域
ui/               ← 前端组件 + vite transform 补丁（构建期注入 radar/web 源码）
l10n/             ← 汉化词典与运行时脚本
build.sh          ← 一键构建：前端补丁构建 → embed → 纯净 radar → overlay 网关
```

上游仓库**零改动**：

- **Go**：`go build -overlay` 把 `gateway/**/*.go` 按 basename 平铺映射为
  `radar/cmd/multicluster/*.go` 虚拟路径（物理子目录仅做功能域分组，包结构仍是
  单一 main 包，basename 须全局唯一，build.sh 会校验），`internal/auth` 导入与
  go.mod 依赖自然解析，磁盘上不落任何文件。
- **前端**：vite 插件按 `ui/patches.ts` 的锚点做 transform 注入
  （命中数 ≠ 1 立即构建失败，上游漂移即报错）。
- **能力标记**：子进程不带任何网关 flag；网关在反代 `/api/capabilities`
  响应中注入 `"multiClusterGateway": true`（见 `gateway/proxy/capability.go`），
  前端据此显隐多集群 UI。直连子进程时行为与上游完全一致。

- **没有配置文件**：启动选项全部是命令行参数，与 Radar 同概念的参数同名
  （`--port`、`--listen-address`、`--auth-oidc-*`、`--auth-secret`）。
- **集群配置存 PostgreSQL**：纳管/删除在运行时通过前端设置页完成，重启自动恢复。
- **同一个数据库**也存所有子进程的 Timeline（网关把 DSN 透传给子进程）。

## 参数一览

| 参数 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `--postgres-dsn` | **是**（或环境变量 `RADAR_TIMELINE_POSTGRES_DSN`） | 无 | 存集群配置 + 所有子进程 Timeline。不填直接报错退出 |
| `--auth-oidc-issuer` | 三选一 | 无 | OIDC Issuer，登录由网关统一持有；与 `--auth-dingtalk-*`、`--auth-feishu-*` 互斥 |
| `--auth-oidc-client-id` | 三选一 | 无 | OIDC Client ID |
| `--auth-oidc-client-secret` | 三选一 | 无 | OIDC Client Secret |
| `--auth-oidc-scopes` | 否 | 无 | 额外 scope（openid profile email groups 恒带） |
| `--auth-dingtalk-client-id` | 三选一 | 无 | 钉钉登录：应用 AppKey（见「钉钉扫码登录」章节） |
| `--auth-dingtalk-client-secret` | 三选一 | 无 | 钉钉应用 AppSecret；username 优先企业通讯录邮箱，个人邮箱兜底 |
| `--auth-dingtalk-corp-id` | 否 | 无 | 组织 corpId：设置后仅本组织成员可登录（授权页限定 + 回调二次校验） |
| `--auth-feishu-client-id` | 三选一 | 无 | 飞书登录：应用 AppID（见「飞书授权登录」章节） |
| `--auth-feishu-client-secret` | 三选一 | 无 | 飞书应用 AppSecret；username 优先企业邮箱，个人邮箱兜底 |
| `--auth-feishu-tenant-key` | 否 | 无 | 租户 tenant_key：设置后仅本组织成员可登录（回调校验 user_info 的 tenant_key） |
| `--port` | 否 | `9290` | 网关监听端口 |
| `--listen-address` | 否 | `127.0.0.1` | 网关绑定地址 |
| `--public-url` | 否 | `http://localhost:<port>` | 浏览器可见的入口 origin，OIDC 回调由它推导 |
| `--radar-bin` | 否 | `./radar` | 每集群拉起的 Radar 二进制 |
| `--state-dir` | 否 | `~/.radar-multicluster` | 每集群私有状态：pin 住的 kubeconfig、隔离 HOME；子进程日志不落盘，带 `[child <集群名>]` 前缀并入网关自身日志流 |
| `--child-port-base` | 否 | `9310` | 子进程端口从这里向上动态分配 |
| `--auth-secret` | 否 | 自动生成并存入 PG | 网关会话 cookie 的 HMAC 密钥；留空则重启不掉线 |
| `--sso-group-prefix` | 否 | `radar:` | OIDC groups → 项目成员映射的前缀（见授权体系章节） |
| `--no-sso-sync` | 否 | 关闭（即默认自动同步） | 停用登录期 SSO 自动同步：不再自动建项目、不再增删改 sso 来源成员关系；存量授权冻结不变，新用户仅注册进用户列表，等待管理员手动分配 |
| `--dex-config <path>` | 否 | 无 | 生成注册了网关回调的 Dex 配置后退出（需同时传 OIDC 三件套；本地开发用） |

> 本地开发的默认值不再硬编码在 Go 里：根目录 `run-gateway.sh` 负责填本地 Dex
> 测试客户端与 PG DSN，改默认值编辑脚本或用同名环境变量覆盖即可。

## 本地开发

### 1. 自己运行一个 PostgreSQL

```bash
docker run -d --name radar-dev-pg \
  -e POSTGRES_USER=radar -e POSTGRES_PASSWORD=radar -e POSTGRES_DB=radar \
  -p 127.0.0.1:55432:5432 \
  postgres:16-alpine
```

> Docker Hub 不可达时换镜像源，例如
> `docker.m.daocloud.io/library/postgres:16-alpine`。
> 已有容器直接 `docker start radar-dev-pg` 复用，数据不丢。

对应 DSN：

```
postgres://radar:radar@127.0.0.1:55432/radar?sslmode=disable
```

### 2. 本地 Dex（测试 IdP）

生成注册了网关回调的 Dex 配置（issuer/client 显式传入，与启动参数一致）：

```bash
./bin/radar-multicluster --dex-config dev/dex.yaml \
  --auth-oidc-issuer http://localhost:5556/dex \
  --auth-oidc-client-id radar --auth-oidc-client-secret radar-secret
```

> `run-gateway.sh` 在 `dev/dex.yaml` 缺失时会自动执行这一步。
> 仓库自带的 `dev/dex.yaml` 还注册了单机 Radar（9280）与前端热更新（9273）
> 的回调，一个 Dex 容器可共用；重新生成会退回只含网关回调的版本。

启动 Dex：

```bash
docker run -d --name radar-dev-dex \
  -p 127.0.0.1:5556:5556 \
  -v "$(pwd)/dev/dex.yaml:/etc/dex/config.yaml:ro \
  ghcr.io/dexidp/dex:v2.41.1 dex serve /etc/dex/config.yaml
```

测试账号：`admin@example.com` / `password`。

### 3. 启动网关

```bash
./run-gateway.sh
```

脚本默认填本地 Dex 三件套、PG DSN 与 `radar/radar` 路径，均可用环境变量覆盖
（`PG_DSN`、`OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET`、`PORT`、
`PUBLIC_URL`、`RADAR_BIN`），额外参数原样透传。等价的手工写法：

```bash
./bin/radar-multicluster \
  --postgres-dsn 'postgres://radar:radar@127.0.0.1:55432/radar?sslmode=disable' \
  --radar-bin "$(pwd)/radar/radar" \
  --auth-oidc-issuer http://localhost:5556/dex \
  --auth-oidc-client-id radar --auth-oidc-client-secret radar-secret
```

打开 http://localhost:9290 ，登录后在 **Settings → Multi-Cluster** 纳管集群。

### 4. 前端热更新开发（网关版 UI）

改 `ui/` 下的组件（集群切换器、纳管页、补丁）时，可让 vite 直连网关热更新，
不必每次 `./build.sh`：

```bash
# 终端 1：网关公开入口指向 vite（OIDC 回调才会落回 9273）
PUBLIC_URL=http://localhost:9273 ./run-gateway.sh

# 终端 2：vite dev server（网关补丁 + 汉化照常注入）
cd radar/web && npx vite --config ../../ui/vite.config.gateway.ts
```

打开 http://localhost:9273/ 即自动进入集群；未登录会经 Dex 登录后跳回 9273
（`dev/dex.yaml` 已注册该回调）。网关端口非 9290 时用 `GATEWAY_PORT=<port>`
指定代理目标。

原理（全部在 `ui/vite.config.gateway.ts`，上游零改动）：

- HTML 导航与静态资产走 vite（热更新）；`/auth/*`、`/api/*`（网关管理 API）、
  `/c/<name>/api|auth|health|mcp` 反代到网关，SSE/WS 同路。
- 代理保留原 Host（`changeOrigin: false`）：网关同源校验比对 Origin 与请求
  Host，转发子进程时也保留 Host，两层写检查才能通过。
- dev 专用插件按 URL 的 `/c/<name>` 前缀推导 `__RADAR_RUNTIME_CONFIG__`
  （basePath/apiBase），等价子进程线上的 `rewriteFrontendIndex`；资产仍由
  vite 从根路径提供，故不注入 assetBase。
- 网关的 OIDC 回调固定由 `--public-url` 推导（不随请求 Host 变），所以热更新
  开发必须 `PUBLIC_URL=http://localhost:9273`；否则登录后会落在 9290 的构建版
  UI（会话 cookie 跨 localhost 端口共享，手动回 9273 也能继续，但推荐上述配法）。

## 线上运行

自带数据库与 IdP，全部显式传参：

```bash
./radar-multicluster \
  --postgres-dsn 'postgres://user:pw@db-host:5432/radar?sslmode=require' \
  --auth-oidc-issuer https://idp.example.com \
  --auth-oidc-client-id radar \
  --auth-oidc-client-secret '<secret>' \
  --public-url https://radar.example.com \
  --listen-address 0.0.0.0 --port 9290 \
  --radar-bin /usr/local/bin/radar
```

在 IdP 侧把回调注册为 `<public-url>/auth/callback`（只有这一个，子进程不接触 IdP）。
`--auth-secret` 留空即可：密钥自动生成并持久化在 PG，重启后会话不失效。

## 钉钉扫码登录（无需 OIDC IdP）

钉钉的统一授权登录不是标准 OIDC（无发现文档、JSON token 端点、无 id_token），
所以网关内置了钉钉方言的直连实现（`gateway/dingtalk/`）：登录路由仍是网关自己的
`/auth/login|callback|logout`，签发的会话 cookie 与 OIDC 模式完全一致，下游
（身份头透传、Grants、超管表、PAT、集群 RBAC）零改动。与 OIDC、飞书模式三选一。

### 1. 钉钉开放平台准备

1. [开放平台](https://open.dingtalk.com) → 应用开发 → 创建**企业内部应用**，
   记下 AppKey / AppSecret。
2. 安全设置 → 重定向 URL：登记 `<public-url>/auth/callback`
   （本地即 `http://localhost:9290/auth/callback`）。
3. 权限管理：开通个人信息读取（`Contact.User.Read`）与**邮箱权限**——
   username 优先取企业通讯录邮箱（服务端通讯录链：企业 token → unionId 换
   userId → 查用户详情，取 `org_email` 企业邮箱，其次通讯录 `email` 字段，需
   **成员信息读权限** + 「邮箱等个人信息」，且管理员在通讯录维护了邮箱或员工
   开通了钉邮）；通讯录无邮箱或查询失败时回落个人绑定邮箱（需「邮箱等个人
   信息」权限）。两者都为空会被拒绝登录（403）。注意：企业邮箱与个人邮箱
   不同时 username 也不同，已有授权不跨邮箱迁移。

### 2. 启动

```bash
DINGTALK_CLIENT_ID=<AppKey> DINGTALK_CLIENT_SECRET=<AppSecret> ./run-gateway.sh
# 推荐：限定仅本组织成员可登录（corpId 即开发者后台 URL 里的 dingxxx）
DINGTALK_CLIENT_ID=<AppKey> DINGTALK_CLIENT_SECRET=<AppSecret> \
  DINGTALK_CORP_ID=<组织corpId> ./run-gateway.sh
# 等价手工写法：
./bin/radar-multicluster --postgres-dsn '...' --radar-bin ./radar/radar \
  --auth-dingtalk-client-id <AppKey> --auth-dingtalk-client-secret <AppSecret> \
  --auth-dingtalk-corp-id <组织corpId>
```

无需 Dex/任何 IdP 容器；`--dex-config` 在钉钉模式下不可用。登录后落地、回跳、
会话滑动续期与 OIDC 模式一致。

### 3. 身份与安全边界

- **username = 企业通讯录邮箱优先、个人邮箱兜底**（与 OIDC 的 email 身份同形）；
  邮箱换绑会导致身份漂移，既有授权不迁移。部门可自动产生项目授权（见下节），
  其余授权走 Grants/超管名单。
- **登录准入**：不配 `--auth-dingtalk-corp-id` 时任何钉钉用户扫码都能拿到会话
  （组织外人员也可以）；配置后授权请求带 `scope=openid corpid` + `corpId`
  限定组织选择，回调再校验钉钉返回的 corpId 与配置一致，非本组织成员 403。
  数据面权限无论哪种都仍由 Grants/RBAC 控制，无授权者登录后只见无权限页。
- **首登自举**：`radar_mc_admins` 为空时第一个登录者成为超管。上线前先
  `admins add <你的邮箱> --postgres-dsn ...` 预置，再对外暴露入口。
- 身份来自服务端 TLS 直连钉钉 userinfo API（无 id_token 可验签），信任模型
  与 Dex 的 OAuth connector 相同；生产必须 HTTPS（`--public-url https://...`）。
- 会话仍是自包含 cookie（4h 滑动 TTL），钉钉侧禁用账号不会即时踢人，
  应急止血手段见超级管理员章节。

### 4. 部门 → 项目自动授权（同名约定，零管理面）

登录时网关用企业 accessToken 走通讯录链：unionId → userid → 部门列表 →
沿祖先链收集每个部门的 **`code`（部门编码）**，与**已存在的同名项目**匹配，
合成 `radar:<集群>:<项目>` groups 写进会话，由现有 sso_sync 对账为
**readonly** 成员。规则：

- **映射键仅部门编码 `code`**：组织自维护的映射字段（≤30 字符），部门详情
  API 在设置后返回；中文部门名不参与匹配（项目名强制小写 ASCII slug，
  编码也须是合法 slug 才会命中）。含子部门：映射父部门即覆盖其全部子部门成员。
- **只匹配已存在的项目**：超管照常建项目、挂 namespace；不会按部门自动
  刷出空项目。ops 角色不由部门产生，仍由超管手工授予。
- **登录时快照**：调岗/离职/新建项目/改部门编码都需**重新登录**才生效；
  活跃会话滑动续期期间权限不变。
- **DB 写入即登录**：成员行写库同步完成，登录请求就此结束；集群 RBAC
  由后台 watch 循环异步对账（集群不可达不阻塞登录），用户切换进入某
  集群时再对该集群做一次定向一致性对账（后台执行、30 秒缓存，
  best-effort，不阻塞落地页）。
- **立即 fail-closed**：通讯录链任一步失败（含组织外用户查无 userid、权限
  未开、API 故障）→ 本次登录零部门 groups，登录本身成功、手工授权不受影响，
  网关日志告警。

前提：应用开通**通讯录成员信息读 + 部门信息读**权限（设编码还需部门信息写
权限），通讯录授权范围覆盖目标员工；建议同时配 `--auth-dingtalk-corp-id`。

给部门设置编码（一次性，不影响中文显示名）：在钉钉管理后台编辑部门的
「部门编码」字段；若你的后台版本未提供该入口，可用更新部门 API 设置
（官方文档口径：`code` 通过该接口设置，≤30 字符）：

```bash
# 1. 取企业 accessToken
TOKEN=$(curl -s -X POST https://api.dingtalk.com/v1.0/oauth2/accessToken \
  -H 'Content-Type: application/json' \
  -d '{"appKey":"<AppKey>","appSecret":"<AppSecret>"}' | jq -r .accessToken)
# 2. 给部门（dept_id 可在钉钉后台部门管理或部门列表 API 查得）设编码
curl -s -X POST "https://oapi.dingtalk.com/topapi/v2/department/update?access_token=$TOKEN" \
  -d 'dept_id=100' -d 'code=tech-platform'
```

之后在 Radar 里建同名项目 `tech-platform` 并关联 namespace，该部门（含子部门）
成员下次登录即自动成为 readonly 成员。

## 飞书授权登录（无需 OIDC IdP）

飞书的网页应用登录同样不是标准 OIDC（无发现文档、无 id_token、响应包在
`{code,msg,data}` 信封里），网关内置了飞书方言的直连实现（`gateway/feishu/`）：
登录路由仍是网关自己的 `/auth/login|callback|logout`，签发的会话 cookie 与
OIDC 模式完全一致，下游零改动。与 OIDC、钉钉模式三选一。

流程：`/auth/login` → `accounts.feishu.cn/open-apis/authen/v1/authorize`
（扫码/免登授权）→ 回调验 state → `accounts.feishu.cn/oauth/v3/token`
（JSON 请求体换 user_access_token）→ `open.feishu.cn/open-apis/authen/v1/user_info`
（Bearer）→ 租户校验 → 签发会话。

### 1. 飞书开放平台准备

1. [开放平台](https://open.feishu.cn) → 创建**企业自建应用**，记下 AppID / AppSecret。
2. 添加**网页应用**能力，安全设置 → 重定向 URL：登记 `<public-url>/auth/callback`
   （本地即 `http://localhost:9290/auth/callback`）。
3. 权限管理：开通**获取用户邮箱信息**（`contact:user.email:readonly`）——
   username 优先取 `enterprise_email`（企业邮箱，需管理后台已启用飞书邮箱
   服务并维护了企业邮箱），为空时回落 `email`（个人绑定邮箱）。未开通权限时
   飞书会直接从响应里省略这两个字段（不是空串），两者都拿不到会被拒绝登录
   （403，日志带字段存在性诊断）。注意：企业邮箱与个人邮箱不同时 username
   也不同，已有授权不跨邮箱迁移。
4. 发布应用版本并使可用范围覆盖目标员工，否则授权页会拒绝。

### 2. 启动

```bash
FEISHU_CLIENT_ID=<AppID> FEISHU_CLIENT_SECRET=<AppSecret> ./run-gateway.sh
# 推荐：限定仅本组织成员可登录（tenant_key 可在管理后台或 API 查得）
FEISHU_CLIENT_ID=<AppID> FEISHU_CLIENT_SECRET=<AppSecret> \
  FEISHU_TENANT_KEY=<租户tenant_key> ./run-gateway.sh
# 等价手工写法：
./bin/radar-multicluster --postgres-dsn '...' --radar-bin ./radar/radar \
  --auth-feishu-client-id <AppID> --auth-feishu-client-secret <AppSecret> \
  --auth-feishu-tenant-key <租户tenant_key>
```

无需 Dex/任何 IdP 容器；`--dex-config` 在飞书模式下不可用。登录后落地、回跳、
会话滑动续期与 OIDC 模式一致。

### 3. 身份与安全边界

- **username = 企业邮箱优先、个人邮箱兜底**（与 OIDC 的 email 身份同形）；
  邮箱变更会导致身份漂移，既有授权不迁移。部门可自动产生项目授权（见下节），
  其余授权走 Grants/超管名单。
- **登录准入**：不配 `--auth-feishu-tenant-key` 时任何飞书账号授权都能拿到会话
  （组织外人员也可以）；配置后回调校验 user_info 返回的 `tenant_key` 与配置
  一致，非本租户成员 403。数据面权限无论哪种都仍由 Grants/RBAC 控制，
  无授权者登录后只见无权限页。
- **首登自举**：`radar_mc_admins` 为空时第一个登录者成为超管。上线前先
  `admins add <你的邮箱> --postgres-dsn ...` 预置，再对外暴露入口。
- 身份来自服务端 TLS 直连飞书 user_info API（无 id_token 可验签），信任模型
  与钉钉模式相同；生产必须 HTTPS（`--public-url https://...`）。
- 会话仍是自包含 cookie（4h 滑动 TTL），飞书侧禁用账号不会即时踢人，
  应急止血手段见超级管理员章节。

### 4. 部门 → 项目自动授权（同名约定，零管理面）

登录时网关用 tenant_access_token 走通讯录链：open_id → 用户部门列表 →
沿祖先链收集每个部门的 **`department_id`（自定义部门 ID）**，与**已存在的
同名项目**匹配，合成 `radar:<集群>:<项目>` groups 写进会话，由现有 sso_sync
对账为 **readonly** 成员。规则与钉钉版一致：

- **映射键仅自定义部门 ID `department_id`**：飞书部门恒有该 ID（未自定义时
  系统自动生成，自动生成的 ID 不会命中项目名），组织把它维护成项目同名
  slug 才产生授权；中文部门名不参与匹配（项目名强制小写 ASCII slug）。
  含子部门：映射父部门即覆盖其全部子部门成员。两次读取都显式钉住
  `department_id_type=department_id`（API 默认是 `open_department_id`，
  `od-` 开头的值永不匹配项目名）。
- **只匹配已存在的项目**；ops 角色不由部门产生；**登录时快照**（调岗/离职/
  新建项目/改部门 ID 都需重新登录才生效）；**DB 写入即登录**，集群 RBAC
  后台异步对账；**立即 fail-closed**（通讯录链任一步失败 → 本次登录零部门
  groups，登录本身成功、手工授权不受影响，网关日志告警）。

前提：应用开通**通讯录读权限**（`contact:user.base:readonly` +
`contact:department.base:readonly`，或更宽的 `contact:contact.base:readonly`），
通讯录授权范围覆盖目标员工与部门；建议同时配 `--auth-feishu-tenant-key`。

给部门设置自定义 ID（一次性，不影响中文显示名）：创建/更新部门 API 传
`department_id`，或用专门的「更新部门自定义 ID」接口：

```bash
# 1. 取 tenant_access_token
TOKEN=$(curl -s -X POST https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal \
  -H 'Content-Type: application/json' \
  -d '{"app_id":"<AppID>","app_secret":"<AppSecret>"}' | jq -r .tenant_access_token)
# 2. 给部门设自定义 ID（open_department_id 即 od-xxx，部门列表 API 可查得）
curl -s -X PATCH "https://open.feishu.cn/open-apis/contact/v3/departments/<od-xxx>/department_id?department_id_type=open_department_id" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"new_department_id":"tech-platform"}'
```

之后在 Radar 里建同名项目 `tech-platform` 并关联 namespace，该部门（含子部门）
成员下次登录即自动成为 readonly 成员。

## 纳管与删除集群

前端 **Settings → Multi-Cluster**（仅网关后的实例、且当前用户是超管时可见，
门控来自网关 `GET /api/admins/me`）：

- **纳管**：填集群名（小写字母/数字/连字符，成为 `/c/<name>/` 路径）+ 粘贴
  kubeconfig + 可选 context（默认 current-context）。提交后配置写入 PG
  （`radar_mc_clusters` 表）并立即拉起子进程。
- **删除**：两步确认后销毁子进程、删除 PG 中的集群记录、清理该 context 的
  Timeline 事件（`radar_timeline_events`）与状态目录，并删除该集群内的
  超管 RBAC 绑定（best-effort）。
- 网关重启时从 PG 恢复全部集群，无需任何手工操作，并对账超管 RBAC。

### 落地与跳转规则

- 访问网关根路径 `/` 时**直接进入集群**，不再显示选择页：优先回到上次
  访问/切换的集群（`radar_mc_last` cookie，由顶栏切换器写入，有效期一年），
  无记录则进第一个集群；cookie 指向已删除的集群时自动回退。已登录用户
  只会落到**有授权**的集群（见授权体系章节）；一个都进不去时显示 403
  提示页（附全部集群链接，可逐个点开查看，非死胡同）。
- **零集群时** `/` 显示网关自带的 setup 页（中文纳管表单，与设置页同一套
  API 与校验），引导添加第一个集群；纳管成功后页面每秒探活，子进程就绪
  才自动跳入（201 只代表配置入库，启动需要几秒）。此时没有
  任何子进程——Radar 进程没有"无 kubeconfig 空白态"，故由网关直接出页。
- **删除当前所在集群**后前端自动跳转到剩余的第一个集群；删到零个则回
  setup 页。其他标签页/会话删掉了你正在看的集群时，切换器轮询发现后同样
  自动跳走；整页刷新落到已删集群的 `/c/<name>/` 时网关 302 回根路径。

等价 API（写操作需已登录**超管**会话，同源请求）：

```
GET    /api/clusters            # 列表：name/url/ready（供切换器/setup 页轮询）；
                                # 已登录用户见全量列表（集群名不保密，进入仍按授权拦截），匿名空列表；
                                # context/prometheusUrl/prometheusAuth 连接详情仅超管可见
POST   /api/clusters            # {"name","kubeconfig","context"} → 201 / 409 重名 / 400 校验失败 / 403 非超管
DELETE /api/clusters/<name>     # → 200 / 404 不存在 / 403 非超管
GET    /api/admins/me           # {"username","admin"}，前端显隐门控
GET    /api/admins              # 超管名单（仅超管）
POST   /api/admins              # {"username"} → 201 / 409 已存在 / 403 非超管
DELETE /api/admins/<username>   # → 200 / 400 最后一名 / 404 不存在 / 403 非超管
```

## 超级管理员

超管名单存在网关 PG 的 `radar_mc_admins` 表（username 主键），**无需任何
启动参数**：

- **首登自举**：表为空时，第一个带有效会话的请求（浏览集群或提交纳管）
  将其用户原子注册为超管（`INSERT … WHERE NOT EXISTS` + advisory lock，
  并发安全）；之后的登录用户不会自动加入。
- **设置页维护**：Settings → Access → Users 用户列表内直接管理超管：
  每行可「设为管理员 / 撤销管理员」（撤销需二次确认），也可按 OIDC
  username（通常是邮箱）预先添加从未登录过的用户。**最后一名超管不可
  移除**，防止锁死；移除自己后管理标签页随即隐藏。
- **RBAC 自动同步**：每个纳管集群内维护一条固定名 ClusterRoleBinding
  `radar-multicluster-admins` → `cluster-admin`，subjects 为全部超管
  （User 主体）。纳管集群、增删超管、网关启动时都会对账；运行期间
  网关每 30 秒检查一次名单，发现变化（如离线 `admins` 子命令或直接
  改库）自动对账，无需重启；删除集群时删除绑定。同步为 best-effort：
  集群短暂不可达不阻塞纳管/删除。失败的同步会被标记并每 30 秒重试，
  网络恢复后权限自动补齐；另有每 5 分钟一次的无条件全量对账兜底
  （顺带修复绑定被外部删除等漂移）。对账以 PG 名单为唯一期望态、
  不依赖任何进程内状态，网关重启后同样收敛；名单无变化时只读不写。
- **存量资源冲突保护**：只认“`app.kubernetes.io/managed-by=radar-multicluster`
  标签 + roleRef 恰为 cluster-admin”双重匹配的绑定为自己所有。集群内
  若已存在同名但非本网关管理的 ClusterRoleBinding，一律**不改不删**，
  仅在网关日志告警（该集群的超管授权暂不生效，改名或移除冲突绑定后
  下次对账自动恢复）；创建时撞名（AlreadyExists）同样不覆盖。除该
  绑定外不创建/修改任何 ClusterRole 或其他 RBAC 资源。
- **权限语义**：超管的全量可见/可操作完全来自目标集群自身的 RBAC——
  子进程照常 impersonate 真实用户，SAR 检查对超管自然通过，审计日志
  保留真实身份；撤权即时生效。非超管用户的可见集群与命名空间权限
  由下文的授权体系管理，数据面仍全部由各集群自身 RBAC 判定。
- **进程级运维操作门控**：`POST /c/<name>/api/connection/retry` 会重建
  子进程的 informer 缓存并断开该实例上**所有用户**的 exec/port-forward
  会话，属于进程级运维操作而非集群资源操作——K8s RBAC 无法回答
  “能否折腾共享进程”，故网关将其保留给超管（会话 + 同源 + 名单校验，
  非超管 403）。网关不维护用户→集群的权限映射，数据面授权仍全部
  委托各集群 RBAC；普通用户的断线恢复由子进程自身重连循环与
  supervisor 重启保障，不依赖手动 retry。
- **子进程响应连接详情脱敏**：子进程的 `GET /api/connection`、
  `GET /api/contexts`、`GET /api/config` 原生会向所有已登录用户返回
  连接元数据，网关在反代出口对非超管改写这三类 JSON 响应
  （`gateway/proxy/redact.go`；身份缺失或名单查询失败时按非超管处理，
  fail-closed）：
  - connection/contexts：剥除 context 条目的 `user`/`source`/
    `awsProfile`/`namespace`/`originalName`（可为含 AWS 账号 ID 的
    完整 EKS ARN）等 kubeconfig 元数据，保留
    name/cluster/isCurrent（omnibar、diagnose 钉住、CNPG 导航依赖
    当前 context 名，前端对 originalName 均有 name 回退）；自由文本
    `error` 替换为通用提示（client-go 连接错误常内嵌 API server
    URL），保留 `errorType` 供重试分类。
  - config：剥除 file/effective 中 prometheusUrl/kubecostUrl/
    kubecostClusterId/argoCdUrl/argoCdToken/kubecostApiKey/
    prometheusHeaders/openobserve 等端点与凭据字段；
    integrationProfiles 各 profile 剥除 url/clusterId/error；剥除
    argoCdCliSession 与 env 错误文本。保留“已配置”布尔信号与
    header 名（只说配了，不说配在哪、用什么）。
  - state/context/clusterName/connectionId/syncStatus 等功能字段
    原样放行，有 RBAC 授权的非超管用户 UI 不受影响；超管全量。
    Director 对这三个路径强制 identity 编码；非 JSON 或意外编码
    原样放行不破坏（与 capabilities 注入同一模式）。

### 管理员失联恢复（break-glass）

唯一超管无法登录（IdP 账号被删、username 变更等）时，首登自举不会
再触发（表非空）、最后一名又禁删，Web 界面内没有出口。此时用**离线
`admins` 子命令**直接维护名单，只需数据库连接（不需要 OIDC、不需要
启动网关）：

```bash
# 查看当前名单
./bin/radar-multicluster admins list \
  --postgres-dsn 'postgres://radar:radar@127.0.0.1:55432/radar?sslmode=disable'

# 注册一个当前能正常登录的 OIDC username 为新超管
./bin/radar-multicluster admins add new-admin@example.com --postgres-dsn '...'

# 随后可移除失联账号（最后一名仍不可删，先 add 再 remove）
./bin/radar-multicluster admins remove old-admin@example.com --postgres-dsn '...'
```

- DSN 也可用环境变量 `RADAR_TIMELINE_POSTGRES_DSN` 提供；flag 放在
  动作前后均可。
- **信任边界**：能拿到 DSN 的人本就是运维意义上的最高权限者（会话
  密钥也存在同一库里），因此该子命令不新增任何 HTTP 攻击面。
- **生效时机**：网关鉴权每请求查库，add/remove 对网关侧立即生效；
  运行中的网关每 30 秒检查一次名单，发现变化自动对账各集群的
  `radar-multicluster-admins` 绑定，**无需重启**；网关未运行时下次
  启动对账。
- 语义与 HTTP API 一致：重复添加报错、最后一名禁删、未知用户报错。
- 等价的手工做法是直接改库：`UPDATE radar_mc_admins SET username =
  'new-admin@example.com';`，运行中的网关同样会自动对账。清空整表
  则会让下一个登录者重新自举（有竞态窗口，不推荐）。

## 授权体系：User–Project–Namespace

期望态存网关 PG，执行态落集群 RBAC——与超管机制同一套接缝，子进程与
上游 Radar 零改动：`DiscoverNamespaces` 逐命名空间 SAR，天然只列出被授权
的命名空间；写操作经 impersonate 由目标集群的 RoleBinding 判定，审计日志
保留真实身份。

```
user ──(成员, role)──▶ project（属于某集群）──(关联, 纯 scope)──▶ namespace（该集群内）
  └──────(直接授权, role)──────────────────────────▶ (cluster, namespace)
```

- **项目是集群内资源**：每个项目属于恰好一个已纳管集群（主键
  `(cluster, name)`，不同集群可同名），只能关联该集群内的命名空间。
  先选集群、再在集群内创建/管理项目，新纳管集群不会继承其他集群的
  项目与授权。
- **角色**：只挂在用户上（项目成员角色、直接授权角色）。`readonly` →
  内置 ClusterRole `view`（可读工作负载/配置，**不可读 Secret**）；
  `ops` → 内置 `edit`（可读写工作负载/配置/Secret，不可改
  RBAC/ResourceQuota）。项目↔命名空间是纯关联（scope），不带角色。
- **生效权限**：项目成员以自身成员角色访问项目关联的全部命名空间
  （均在项目所属集群内）；跨来源（多个项目 + 直接授权）取最高档
  （ops > readonly）。超管不参与命名空间级授权，始终走 cluster-admin。
- **集群可见性**：集群名不保密——已登录用户在切换器里看到全量列表；
  但**进入仍按授权拦截**：非超管只能进入有 ≥1 条授权（经项目或直接）的
  集群（项目成员身份只打开项目所属的那一个集群）。无授权导航访问
  `/c/<name>/` 返回 403 提示页（文案“没有该集群的访问权限” + 当前账号 +
  全部集群链接，有授权的标“可访问”，可直接切回，非死胡同）；数据面 API
  仍返回纯 JSON 403。落地页只选可访问集群。超管全量。
- **集群级资源**（Nodes、PV、Namespace 对象本身等）对非超管不可见：
  命名空间级授权不含 cluster-scoped 权限，符合授权语义。

### RBAC 落地与对账

每集群每命名空间维护两条固定名 RoleBinding：
`radar-multicluster-readonly` → `view`、`radar-multicluster-ops` → `edit`，
subjects 为该命名空间对应档位的用户全集（ops 用户不进 readonly 绑定）。
所有权保护与超管绑定一致：只认 `app.kubernetes.io/managed-by=radar-multicluster`
标签 + roleRef 精确匹配，异主同名绑定绝不改删；subjects 无变化不写。
对账复用三层无状态模式：启动全量、每 5 分钟全量、失败/变更后 30 秒快速
重试；watch 循环同时检测全部授权表的指纹变化，CLI/直接改库的带外变更
半分钟内收敛，无需重启。删除集群时级联清理其项目、授权行与 owned 绑定。
命名空间的存在性也是期望态的一部分：创建绑定前若目标 namespace 不存在
则自动创建（手工关联不存在的 ns 也能收敛，不会死重试）；已收敛的
同步保持只读。

### SSO 同步（OIDC groups）

约定 groups 前缀 `radar:`（`--sso-group-prefix` 可配）：

| group | 含义 |
| --- | --- |
| `radar:<cluster>:<project>` | 集群 `<cluster>` 内项目 `<project>` 的 readonly 成员 |
| `radar:<cluster>:<project>:ops` | 集群 `<cluster>` 内项目 `<project>` 的 ops 成员 |

- 登录即自动注册用户；项目不存在且集群已纳管时自动创建。集群名与
  项目名均须符合集群名正则（小写字母/数字/连字符）；未纳管集群的组
  直接忽略（不会隐式纳管集群）。
- 每次会话校验时按 groups 对账 `source='sso'` 的成员行（增/改/删），
  进程内按用户缓存 groups 指纹 + 60 秒 TTL，避免每请求打库。
- **手工授予（manual）永远优先**：SSO 对账不触碰 manual 行；同一用户
  同时有 manual 与 sso 来源时以 manual 为准。
- 项目与命名空间的关联由管理员维护（IdP 不知道集群拓扑）。
- IdP 侧删组/删人：成员关系随该用户下次会话校验对账清空；已签发
  cookie 的时效边界沿用现状。
- `--no-sso-sync` 可整体停用上述自动同步（对 OIDC/钉钉/飞书登录一律
  生效）：groups 不再自动创建项目、也不再对账 sso 成员行——**存量授权
  （含既有 sso 行）冻结不变**；登录仍会注册用户（用户列表可见），新用户
  无任何自动授权，等待管理员在 Settings → Access 手动分配项目或直接
  授权。重新去掉该参数重启即恢复自动对账。

### 管理入口

前端 **Settings → Access**（仅网关后、超管可见）：**先选定集群**，再在
集群内项目建/删 → 项目详情（成员增删改角色、关联本集群的 namespace）
→ 用户列表区 → 用户直接授权区（跨集群，带角色）。每次变更写库即返回，
集群 RBAC 对账由后台 watch 循环随即执行（慢集群/不可达集群不阻塞 API）。

用户列表区列出网关已知的全部用户（登录过的 + 被预授权的，后者首次
登录前即可见）：是否超管（超管在所有纳管集群拥有 cluster-admin，不列
命名空间授权），以及每位用户在每个集群的生效命名空间权限（与 RBAC
对账同一套解析，跨来源取最高档）。勾选若干用户后可选定**当前集群**的
一个项目与角色，批量加入（逐个 upsert 成员行，失败的用户保留勾选并
提示）。

命名空间授权（项目关联与用户直接授权）在前端均为**下拉选择**，选项
来自 `GET /api/clusters/<c>/namespaces` 的实时列表——只能选真实存在的
ns，项目关联还会排除已关联项；列表拉取失败（集群不可达）时禁用授权
并提示。API/CLI 写入仍保留期望态语义（可预授权不存在的 ns，对账时
自动创建）；创建项目的「自动关联同名命名空间」开关不受影响。

创建项目时「自动关联同名命名空间」开关**默认开启**（可显式关闭）：在**项目所属集群**关联与
项目同名的 namespace（不存在则自动创建，已存在则认领）。默认开启是因为
无关联的项目对成员不产生任何生效权限（纯 scope），易被误读为「授权没生效」。开关打开时
项目名还须满足更严的 DNS-1123 命名空间规则（不能以连字符结尾）。
尽力而为：集群不可达不会回滚项目，关联仍会写入（对账循环在集群可达后
自动补齐 ns 与绑定），响应 `namespaceResult` 报告
`created` / `exists` / `error: …`，前端以醒目提示展示失败。该能力需要
集群连接，仅 API/前端可用；离线 CLI `projects create` 不带此开关。

等价 API（除 `/api/me/grants` 外均需超管会话 + 同源；变更后即时同步）：

```
GET/POST   /api/clusters/<c>/projects                   # 集群内项目列表 / 创建 {"name","description"}；
                                                        # 可选 {"autoNamespace":true} → 本集群关联/创建同名 ns，
                                                        # 响应含 namespaceResult
DELETE     /api/clusters/<c>/projects/<name>            # 删除（级联成员与命名空间关联）
GET/POST   /api/clusters/<c>/projects/<name>/members    # 成员列表 / 添加 {"username","role"}
PUT/DELETE /api/clusters/<c>/projects/<name>/members/<user>   # 改角色 {"role"} / 移除
GET/POST   /api/clusters/<c>/projects/<name>/namespaces # 关联列表 / 关联 {"namespace"}（纯 scope，无角色，
                                                        # 恒为本集群；ns 不存在也可关联，对账时自动创建）
DELETE     /api/clusters/<c>/projects/<name>/namespaces/<ns>
GET        /api/clusters/<c>/namespaces                 # 集群真实命名空间列表（超管，直读集群，排序返回）；
                                                        # 供前端授权下拉；集群不可达 502，不返回空列表
GET/POST   /api/users/<user>/namespaces                 # 直接授权列表 / 授权 {"cluster","namespace","role"}
DELETE     /api/users/<user>/namespaces/<cluster>/<ns>
GET        /api/users                                   # 用户总览（超管）：{users:[{username,admin,lastLogin?,
                                                        # grants:[{cluster,namespace,role}]}]}；用户来自登录/
                                                        # 超管/成员/直接授权行的并集，grants 为生效权限
GET        /api/me/grants                               # 本人有效授权（登录即可读）：
                                                        # {cluster,namespace,role,sources}，sources 标注
                                                        # direct / project:<name> 归因
```

校验：role（仅成员与直接授权）限 `readonly|ops`、namespace 须 DNS-1123、
cluster 必须已纳管（项目路径上的未知集群 404）、project 名同集群名正则；
错误码 400 校验 / 404 不存在 / 409 重名（同集群内）。

### CLI（仅 DSN 凭据，与 admins 子命令同信任边界）

```bash
DSN='postgres://radar:radar@127.0.0.1:55432/radar?sslmode=disable'

# 项目是集群内资源：先选集群，再管理项目
./bin/radar-multicluster projects list --postgres-dsn "$DSN"                 # 全部集群（输出 cluster/name）
./bin/radar-multicluster projects list alpha --postgres-dsn "$DSN"           # 仅 alpha
./bin/radar-multicluster projects create alpha team-a 'Team A' --postgres-dsn "$DSN"
./bin/radar-multicluster projects add-member alpha team-a bob@example.com ops --postgres-dsn "$DSN"
./bin/radar-multicluster projects grant-ns alpha team-a shop --postgres-dsn "$DSN"
./bin/radar-multicluster projects members alpha team-a --postgres-dsn "$DSN"
./bin/radar-multicluster projects namespaces alpha team-a --postgres-dsn "$DSN"
./bin/radar-multicluster projects revoke-ns alpha team-a shop --postgres-dsn "$DSN"
./bin/radar-multicluster projects remove-member alpha team-a bob@example.com --postgres-dsn "$DSN"
./bin/radar-multicluster projects delete alpha team-a --postgres-dsn "$DSN"

# 直接用户授权（不经项目）
./bin/radar-multicluster grants grant carol@example.com alpha logs readonly --postgres-dsn "$DSN"
./bin/radar-multicluster grants list alpha --postgres-dsn "$DSN"      # 生效权限（展开后）
./bin/radar-multicluster grants user carol@example.com --postgres-dsn "$DSN"
./bin/radar-multicluster grants revoke carol@example.com alpha logs --postgres-dsn "$DSN"
```

运行中的网关经 watch 循环半分钟内对账，无需重启；网关未运行时下次启动对账。

### 撤销即时性

- API 授权变更（含超管名单）：写库即返回，随即发信号交后台 watch 循环
  做全集群 RBAC 对账；SSO/登录成员变更同样只同步写库（DB 写入即登录），
  并在用户切换进入集群时后台定向补一次一致性对账（30 秒缓存）。
  子进程每请求 SAR/impersonate，绑定更新后下一次请求即按新权限判定；
  撤销的生效时点为后台对账收敛之时（正常网络下秒级）。
- CLI / 直接改库：watch 循环（30 秒节奏）检测授权指纹变化后对账。
- 集群短暂不可达不阻塞管理操作：失败标记 + 30 秒重试，恢复后自动补齐。

## 节点可见性（namespace label 门控）

Node 是集群级资源，namespace 授权（view/edit）天然不含 nodes 读取。网关用
**真实 Node label + 反代过滤**把节点按 namespace 划给租户：

- **Label 键**：`namespace`（裸键，无前缀），值为单个 namespace 名，打在真实
  Node 对象上（kubectl/YAML 可见，随集群持久）。label 是唯一事实源，网关
  不建表镜像。硬切换：旧键 `radar.qadar.io/namespace` 不再识别，只带旧标
  的节点对租户不可见（fail-closed），超管重新打标即可。
- **可见性规则**（仅作用于网关数据面 `/c/<name>/...`）：
  - 超管：全量可见，不做任何过滤。
  - 非超管：节点可见 ⇔ 节点带该 label 且 label 值 ∈ 用户在该集群的生效
    授权 namespace 集合。未打 label 的节点对非超管不可见。
  - fail-closed：身份缺失、授权查询失败、节点缓存刷新失败时，非超管一律
    不可见任何节点。
- **RBAC 前提**：为所有有授权的非超管用户同步一个集群级 nodes 只读绑定，
  子进程的能力探测/SAR 才会放行 Nodes 页面，网关再过滤到“自己的节点”：
  - ClusterRole `radar-multicluster-node-reader`：core `nodes`
    get/list/watch + `metrics.k8s.io` `nodes` get/list。
  - ClusterRoleBinding `radar-multicluster-node-readers`：subjects 为生效
    授权中去重的全部非超管用户名。
  - 两者均带 `app.kubernetes.io/managed-by=radar-multicluster` label，随
    grant watch 循环对账；同名外来对象绝不改删；集群移除时一并清理。
    写操作（cordon/drain/label）无需网关处理——node-reader 只读，子进程
    impersonate SAR 自然拒绝。
- **打 label 入口**（均仅超管可见，普通用户与独立 Radar 零变化）：
  - 单节点：Node 详情页动作条 Cordon 旁的 **Labels** 按钮，弹窗编辑该节点
    的全部标签（增/改/删行）；namespace 归属只是其中一个 label，弹窗内
    附可见性提示。
  - 批量：Nodes 列表勾选节点后，批量操作条 Delete 旁的 **Edit labels**
    按钮，弹窗配置若干“设置值/移除键”行，同一份变更逐节点套用，
    失败逐节点汇报。
  - Nodes 表格默认展示 namespace 列（即归属 label 的值，列头保留英文
    不译，可排序/按列头筛选，可在列选择器移除；旧前缀键的存量列自动清理）。
  对应 API `/api/clusters/<name>/node-labels`（GET 列表含全量 labels /
  PUT `{node, labels}` merge patch：字符串设置、null 删除；归属 label 的值
  额外做 DNS-1123 校验）。写成功后网关立即失效该集群节点缓存
  （缓存 TTL 30 秒），下一次读取即按新归属判定。
- **过滤面**：节点列表（含 table cells）、详情/cascade-preview/审计/策略
  详情（不可见 → 404）、拓扑（剥节点与关联边）、SSE 事件流（逐帧过滤）、
  vitals/dashboard/resource-counts（按可见子集重算节点计数、过滤节点池
  成员）、按名字的节点端点（allocated/drain-plan/节点指标，不可见 →
  403）、top/search/events/changes/timeline/issues 的 Node 行。
- **v1 限制**：
  - `/api/capacity*` 与 `/api/gpus/*` 是集群级节点聚合视图，对非超管直接
    403（首页 capacity 卡片呈刷新失败态，属预期）。
  - 一个节点只归属一个 namespace（label 单值）；多 namespace 共享节点
    不在本期范围。
  - 所有有授权的用户都会拿到 nodes 只读绑定（即使其 namespace 未标记
    任何节点，看到的是空列表）。
  - Pod 列表中的 `nodeName` 字段仍会泄露节点名（上游行为，不在本期处理）。
- **信任边界**：node-reader 是真实的集群级绑定——绕过网关、持本人 kubeconfig
  直连集群 API 的用户可以 list 全部节点。这与现有 namespace 授权是同一
  信任模型：网关过滤只约束经网关的访问，不构成对集群直连的隔离。

## 命名空间管理与 PodSecurity baseline

容量页的命名空间配额面板对**超管**额外提供命名空间管理（普通用户界面
不变，仍只见自己可见的命名空间与配额用量）：

- **创建命名空间**：面板右上角 **Create namespace**。新命名空间出生即带
  `pod-security.kubernetes.io/enforce: baseline` 标签与
  `app.kubernetes.io/managed-by: radar-multicluster` 所有权标签，可选同步
  播种名为 `radar-quota` 的 ResourceQuota（固定单位表单：CPU 核 / 内存 Gi /
  Pod 个数，留空即不建配额）。重名 409；配额写入失败时命名空间已存在且
  受保护，错误明示部分成功。
- **PSA 状态与一键切换**：每个命名空间行以盾牌图标标记保护状态（绿色
  ShieldCheck = baseline 已启用，灰色 ShieldOff = 未打标签，琥珀色 ShieldAlert
  = 其他级别），悬浮提示解释准入层具体拒绝什么（特权容器、hostPath、host
  命名空间、hostPort、超白名单 capabilities、Unconfined seccomp）；旁侧
  **Enable/Disable protection**（启用/停用防护）按钮单击即 merge patch 设置或
  清除 enforce 标签（warn/audit 与外来标签不动）。
- **为什么是 baseline**：ops 角色绑的是内置 `edit` ClusterRole，K8s RBAC
  表达不了“不许 privileged/hostPath”这类字段级限制——普通用户本可自建
  特权 Pod 拿节点 root。PodSecurity 准入在 API Server 层拦截，覆盖所有
  写入路径与所有客户端（含绕过网关的 kubectl 直连），才是真正的边界。
  系统命名空间（kube-system、arms-prom 等）不打标签即天然豁免；存量业务
  命名空间是否补打由超管按行一键决定（enforce 会拒绝不合规 Pod 的创建与
  重建，运行中的不受影响）。
- **资源视图创建也默认受保护**：经 `POST /c/<name>/api/resources/apply`
  提交的 Namespace 清单（创建对话框、YAML apply、GitOps 命名空间引导），
  网关在转发前给未带 `pod-security.kubernetes.io/enforce` 的文档注入
  `baseline`（ns_baseline.go）；显式写了其他档位（如 restricted）的尊重
  原值不覆盖。dry-run 预览同样注入；注入发生在双人审批记录之前，被持有
  的写请求重放时携带同一标签。非 Namespace 文档与无法解析的 YAML 原样
  透传（后者由子进程自行拒绝）。
- **API**（均超管专属，authorizedWrite 同源+会话+名单，fail-closed）：
  - `GET /api/clusters/<name>/namespaces`：活列表 + `psa` 映射（授权下拉
    框读同一响应的 `namespaces` 字段，additive 不破既有消费方）。
  - `POST /api/clusters/<name>/namespaces`：`{name, hard?}` 创建。
  - `PUT /api/clusters/<name>/namespaces/<ns>/psa`：`{enforce}` 只接受
    `"baseline"` 或空串（清除）——此面不开放 `privileged` 等档位。
- **不做的事**：不删除命名空间；不改资源视图的 Namespace 界面（注入对
  前端透明）；不代管存量命名空间的标签（除超管显式切换）；不拦截
  PUT 更新路径——经 YAML 编辑存量 Namespace 去掉标签不会被重新注入，
  面板的一键切换是唯一的官方变更面。

## 生产集群写保护（二次确认 / 双人审批）

每个纳管集群可标记为**生产集群**（`production`）。生产集群一律带写保护，
不提供“直写”档；策略（`confirmPolicy`）只选保护档位，默认 `confirm`：

| 策略 | 行为 |
| --- | --- |
| `confirm`（默认） | 纯前端 UX：reviewed apply（“Create reviewed resources / Apply reviewed changes”）落地前弹窗列出集群名与目标资源清单，须本人确认 |
| `dual` | 服务端拦截：Tier-1 写请求被原样记录进 PostgreSQL，返回 403 `approval_required`；须由**另一位**有权限的人在审批队列批准后，网关以审批人身份重放 |

非生产集群不携带策略（`confirmPolicy` 为空），写入直接转发。存量
production=true 且策略为空的记录会被归一化为 `confirm`（保存/启动时）。

入口：Settings → Multi-Cluster → 集群行编辑面板（Production cluster 开关 +
Confirmation policy 选择，打开生产开关即默认二次确认）。策略是网关侧状态，
保存**即时生效、不重启子进程**；关闭生产开关会自动清空策略。集群列表行显示
`production cluster · dual approval` 等徽标。

### Tier-1 拦截边界（dual）

仅拦截自包含的 REST 写路径（子进程路由形状）：

- `POST /c/<cluster>/api/resources/apply`（`dryRun=true` 预览不拦）
- `PUT /c/<cluster>/api/resources/{kind}/{ns}/{name}`
- `DELETE /c/<cluster>/api/resources/{kind}/{ns}/{name}`

scale、exec、port-forward、MCP 等动作类写入不在 Tier-1 内，照常转发。
拦截是 **fail-closed** 的：请求体读不下（上限 1 MiB）或记录失败一律拒绝，
绝不放行。目标 namespace 从 YAML 文档（多文档按 `---` 拆分）或 URL 路径段
提取；解析失败的 apply 只能由超管审批。

同一申请人重复提交完全相同的请求（集群+方法+路径+查询+体哈希）幂等返回
同一条 pending 审批，不会堆积重复行。

### 审批与重放

入口：**首页 Approvals 卡片**（全体网关用户可见，插在 HomeTop 之后、Issues
双栏之前）。只在有待办时渲染——存在待审请求或本人 pending/failed 申请时
才出现，无待办/加载中/拉取失败均不占首页空间。卡片分两区：

- **Writes to review**：我有资格审批的他人请求（超管见全量）。
- **My write requests**：我自己的待办申请（pending/failed），pending 可撤销；
  终态历史不上首页。

审批资格（服务端强制，前端只是展示）：

- 审批人 ≠ 申请人，自批永远 403；
- 超管恒可审批；否则须对**全部**目标 namespace 持 ops 生效授权；
- cluster-scoped / 无 namespace / 解析失败的请求仅超管可审。

批准时网关向子进程 loopback 端口重建原始请求（方法/路径/查询/体/Content-Type
逐字节保留），注入**审批人**身份头——无 Origin、无 cookie，子进程按审批人
诚实做 RBAC/impersonation 裁决。资源自记录后发生漂移时，子进程的
reviewed-version 护栏返回 409，审批落为 `failed` 并保留错误详情，可重试批准。
拒绝仅记录决定（可附理由）；`failed` 之外的终态不可再改。

被拦截的写入在前端以内联错误/提示展示：“write held for two-person approval
(request #N) … the Approvals panel on the Home page”。

### API 与存储

```
GET  /api/apply-requests                 # {username, admin, requests[]}（已按可见性过滤）
POST /api/apply-requests/<id>/approve    # body {comment}；批准即重放，failed 可重试
POST /api/apply-requests/<id>/reject     # body {comment}
POST /api/apply-requests/<id>/cancel     # 仅本人 pending（超管可代撤）
```

集群 PATCH 新增可选字段：`production`（bool）、`confirmPolicy`
（`"confirm" | "dual"`，要求 production=true；production=true 而省略/置空
策略时服务端默认补 `confirm`，非生产集群策略必为空）。

存储：`radar_mc_apply_requests`（外键级联随集群删除），部分唯一索引保证
同一请求只有一条 pending；状态机 `pending → applied / rejected / failed /
cancelled`，`failed → applied`（重试）。审批留痕 reviewer / review_comment /
apply_error / reviewed_at。

## YAML 编辑的字段删除补全（SSA 卡住字段）

YAML 编辑器经子进程的 SSA 端点保存（`PUT <base>/api/resources/{kind}/{ns}/{name}`）。
SSA 只能删除**自己 Apply 账本**拥有的字段：若某字段最后一次是被全量对象
Update（PUT）写入的——例如旧版 Radar 重启走 GET-modify-PUT——它就落在
**Update 账本**里，即使编辑器把它省略（或置 null）也删不掉。表现为：用户删了
字段，preview 却把它预测回来，review 显示 “no effective changes”。

两层处理（B+C）：

- **C（止住新增污染）**：当前上游重启已改为定向 merge patch
  （`BuildNativeRestartMergePatch`），生产代码不再有全量 `.Update`，重构建后的
  `radar/radar` 二进制即不再产生新的所有权污染。运行中的旧子进程需重启加载新
  二进制才生效。
- **B1（治存量，网关反代补刀）**：网关在反代层拦截编辑器的保存（PUT）与预览
  （`POST <base>/api/resources/preview`）。子进程 SSA 成功后，对“提交里省略、
  apply 后仍存活”的字段补一条定点 JSON-patch（`op:remove`）——它不受 SSA 所有权
  限制。preview 同样调整 `predictedYaml`，让 review 显示真实 diff 而非 “no changes”。
  实现见 `gateway/proxy/stuck_fields.go`，在 `serveCluster` 的 `injectIdentity`
  之后接线（捕获的子进程调用需携带用户身份头）。

**支持范围**：仅 `k8score.WorkloadPodSpecPath` 覆盖的内嵌 PodSpec 工作负载
（Pod / ReplicationController / Deployment / ReplicaSet / StatefulSet / DaemonSet /
Job / CronJob / Argo Rollout）；其它 kind 一律原样透传。检测是 PodSpec 的逐层
浅 diff（顶层字段 + 按 name 匹配的容器字段），覆盖“整字段省略”这一常见卡住
场景；v1 不处理“保留列表里删单项”（SSA 按 name 合并这类列表）。

**安全边界（B1 决策，刻意如此）**：补刀用的是网关为 RBAC 同步已持有的集群
kubeconfig，**不是**子进程的逐用户 impersonate。但它**仅在子进程 SSA 返回 2xx
之后**触发——即用户已通过自己的 RBAC 证明对该资源有 update 权限——且**只删用户
在提交 YAML 里明确省略的字段**，不授予超出“用户刚执行的那次 update”的任何能力。
`resourceVersion` 的 `test` op 钉住 apply 后的版本，并发写会让补刀失败而非覆盖；
`FieldManager="radar"`，每次补刀记审计日志（集群 / kind / ns / name / user / paths）。
补刀失败（冲突或被拒）时透出已 apply 的状态并记日志，用户可重试编辑。

## API Tokens（MCP/API 客户端长效凭据）

浏览器会话 cookie 只有 4 小时 TTL（滑动续期也依赖浏览器认 Set-Cookie），
MCP/API 这类静态 header 客户端拿不住。网关为此签发**个人访问令牌
（PAT）**：以签发者身份行事的长效 Bearer 凭据，可设绝对寿命、可随时吊销。

- **创建入口**：首页 MCP 弹窗（MCP Server）内的 API tokens 段——令牌管理的
  唯一入口，不在 Settings 中（所有网关登录用户可见，管理自己的令牌；
  超管额外看到全量列表并可吊销任何人的令牌）。填名称 + 选有效期
  （永不过期 / 30 天 / 90 天 / 1 年），明文**仅在创建响应中展示一次**，
  面板提供复制令牌 / 复制完整 `Authorization` 头 / 含当前 MCP 端点的
  可直接粘贴客户端配置（mcpServers JSON）。
- **格式与存储**：明文 `radar_pat_` + 64 位 hex（32 随机字节）；PG
  `radar_mc_tokens` 表只存 SHA-256 哈希（主键）与公开短 id，库内无明文。
  每用户上限 20 个；签发时快照当时的 OIDC groups。
- **使用**：数据面 `/c/<集群名>/…`（含 `/mcp`）带
  `Authorization: Bearer radar_pat_…` 即可，无需 cookie：

  ```
  POST https://radar.example.com/c/alpha/mcp
  Authorization: Bearer radar_pat_<64位hex>
  ```

- **权限语义**：令牌等同签发者本人——集群可见性、命名空间 RBAC、审计
  身份全部沿用现有授权体系；超管的令牌同样走 cluster-admin。令牌**不会**
  触发首登自举（超管名单不因 PAT 变化）。
- **吊销即时生效**：删行即失效（每请求查库，无缓存窗口）；过期在 SQL
  层强制（`expires_at` 到期即拒）。`last_used_at` 每 5 分钟节流更新，
  供面板展示活跃度。
- **边界**：PAT 只认证数据面；管理 API（`/api/me/tokens`、`/api/tokens`、
  纳管/授权等）仍仅会话 cookie + 同源校验，PAT 访问一律 401。
  `connection/retry` 等进程级运维操作同样不接受 PAT。网关转发前**必剥
  `Authorization` 头**——子进程会把 bearer 当作转发的 K8s token，网关
  凭据绝不到达子进程。

等价 API（管理端点仅会话认证 + 同源；列表/吊销即时生效）：

```
GET    /api/me/tokens           # 本人令牌列表（不含明文）
POST   /api/me/tokens           # {"name","expiresInDays"} → 201 {token,plaintext}；
                                # expiresInDays 0=永不过期，1-3650；超上限 409
DELETE /api/me/tokens/<id>      # 吊销本人令牌
GET    /api/tokens              # 全量令牌（仅超管）
DELETE /api/tokens/<id>         # 吊销任意用户令牌（仅超管）
```

## 镜像仓库（阿里云 ACR 企业版）

网关可全局对接一个阿里云容器镜像服务**企业版**实例，为镜像填写入口
提供候选建议：引导式 Deployment 创建/编辑表单的 Image 字段，以及上游
Set image 弹窗的每个 New image 输入框。交互为**级联 combobox**（ACK
控制台同款）：输入框聚焦展开命名空间 → 仓库 → tag **恒三栏**面板
（未选级的列以引导空态占位，不随选择增删列），每级随选随取、实时
拉取；若输入框已是完整引用，展开即回填选中路径并高亮。点 tag 即填入
完整引用 `registry/命名空间/仓库:tag` 并收起面板；输入框同时接受全自
定义镜像引用，右侧 × 清空。Set image 弹窗每容器改两行布局：第一行
容器名 + Current image，第二行 New image 输入框独占整行（面板展开
空间更大）。面板经 portal 以 fixed 定位浮于弹窗之上（脱离滚动容器
裁剪，下方空间不足自动翻到上方）。

- **配置入口**：Settings → Image registry（独立设置页，仅超管）。
  填地域（如 `cn-hangzhou`）、实例 ID（`cri-…`）、AccessKey ID/Secret；
  可选覆盖镜像仓库域名（如 VPC 端点）。Secret 与 Prometheus 凭据同款
  **只写不读**：永不回显，留空提交即保留已存值。存于 PG
  `radar_mc_state` 的 `acr_config` 键（JSON）。
- **建议范围**：普通用户有且仅有——ACR 命名空间名等于调用者在本集群的
  项目名**且**命名空间默认仓库类型为 PUBLIC，其内仅列 PUBLIC 仓库；
  **超管浏览整个实例**：全部命名空间与仓库（含 PRIVATE）。每仓库取最新
  20 个 tag（按推送时间降序）。
- **实现**：纯 stdlib 手写 ACS3-HMAC-SHA256 v3 签名（零新 Go 依赖），
  走 `cr.<region>.aliyuncs.com` 的 ListNamespace / ListRepository /
  ListRepoTag / GetInstanceEndpoint。**无库存缓存**：命名空间列表在打开
  表单时实时拉取，仓库/tag 在选中上级时实时拉取；每次下钻都重新校验
  命名空间的项目归属与 PUBLIC 可见性，ACR 侧变更即时生效。地域/域名
  严格正则校验，端点恒在 aliyuncs.com 内。
- **降级**：未配置、无项目、非网关形态（无 `/c/<name>` 前缀）或命名空间
  一级 API 失败时，退化为普通输入框（不展开面板）；仓库/tag 一级失败
  在对应列显示重试提示（重点击已选上级即重取），镜像手填不受影响。

等价 API（配置/测试仅超管会话 + 同源；三级选择任意登录会话）：

```
GET    /api/acr/config          # 连接视图（不含 secret）
PUT    /api/acr/config          # {region,instanceId,accessKeyId,accessKeySecret,registryDomain}
                                # secret 留空=保留已存值（首次必填）
DELETE /api/acr/config          # 移除连接
POST   /api/acr/test            # 一次 ListNamespace 探活；失败 502 {error}
GET    /api/acr/namespaces?cluster=<name>
                                # {configured,registry,namespaces:[…]}（实时）
GET    /api/acr/repos?cluster=<name>&namespace=<ns>
                                # {repos:[…]}；普通用户非本人项目/非 PUBLIC 命名空间 404，超管不限
GET    /api/acr/tags?cluster=<name>&namespace=<ns>&repo=<repo>
                                # {tags:[…]}（最新在前）；普通用户 PRIVATE/不存在仓库 404，超管不限
```

## 数据与隔离说明

- 网关表：`radar_mc_clusters`（集群配置）、`radar_mc_state`（会话密钥、
  ACR 连接 `acr_config` 等）、
  `radar_mc_admins`（超管名单）、`radar_mc_users`（登录用户）、
  `radar_mc_projects`（主键 `(cluster, name)`，项目属于一个集群）/
  `radar_mc_project_members` / `radar_mc_project_namespaces`
  （项目成员、命名空间关联，均带 cluster 列）、`radar_mc_user_namespaces`
  （直接授权）、`radar_mc_tokens`（API 令牌：只存 SHA-256 哈希，见
  API Tokens 章节）。授权表外键均 `ON DELETE CASCADE`：删项目/删集群自动
  清理关联行。**存量迁移**：旧版全局项目表在网关启动时自动按命名空间
  关联拆分为每集群一份项目（成员随之复制）；无任何关联的旧项目无法
  归属集群，会被丢弃并记入网关日志。
- 子进程 Timeline 表：`radar_timeline_*`，按 kubeconfig context 名
  （`cluster_context` 列）逻辑隔离。**两个集群若共用同一 context 名会共享
  Timeline 数据**，请为每个集群使用不同 context，或每集群独立 database。
- Timeline retention 清理是全局的：共享库的所有集群需接受同一保留策略。

## 安全注意：子进程端口不可暴露

每个纳管集群的 Radar 子进程都有自己的**本地回环监听**（`127.0.0.1`，从
`--child-port-base` 向上动态分配，默认 9310 起）。这些端口**只能由网关访问，
绝不可直接暴露到公网或共享网络**：

- 子进程运行在 `--auth-mode=proxy`，**无条件信任** `X-Forwarded-User` /
  `X-Forwarded-Groups` 身份头。登录鉴权只存在于网关一层，绕过网关直连子进程
  端口即可伪造任意用户/组身份，造成**权限泄露**。
- 因此：不要把子进程端口发布到容器外（docker `-p` / NodePort / hostPort）、
  不要做端口转发到公网、不要把子进程的 `--listen-address` 改成非回环地址。
  网关（`--listen-address` + `--public-url`）是唯一合法入口。
- 子进程只绑回环，远程无法直达；但**同一台主机上的其他本地进程/用户**可以
  直连并伪造身份头。共享主机部署时请确保主机访问本身受控。
- 已评估过的加固方向（未实施）：网关↔子进程共享密钥签名头（防身份伪造，
  上游约 25 行加性改动）、Unix domain socket 替代 TCP（端口彻底消失）。
  需要时可在此基础上叠加。

## 构建

在仓库根目录一键构建：

```bash
./build.sh
```

流程：`npm run tsc`（纯净上游类型检查）→ vite 按 `ui/vite.config.gateway.ts`
做补丁构建（含汉化 l10n 注入）→ `make -C radar embed backend` 产出纯净
`radar/radar` → 生成 `overlay.json` → `go build -overlay` 产出
`bin/radar-multicluster`。

> overlay 只影响编译期读文件；`go test` 运行阶段需要真实目录 chdir，
> 故 build.sh 会 `mkdir -p radar/cmd/multicluster`（空目录，git 不跟踪，
> 不影响 submodule 纯净性）。

汉化单独构建（不带网关补丁）：`./build-zh.sh`。

测试：

```bash
# Go（在 radar/ 内，overlay 映射网关源码）
mkdir -p radar/cmd/multicluster
cd radar && go test -vet=off -overlay ../overlay.json ./cmd/multicluster
# 或直接在根目录：npm run test:go

# 前端网关组件
cd radar/web && npx vitest run --config ../../ui/vitest.config.gateway.ts
```