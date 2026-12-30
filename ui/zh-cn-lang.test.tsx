// @vitest-environment jsdom
// 汉化运行时的语言开关测试：真实加载 l10n/zh-cn.js（词典替身），
// 验证按钮挂载、偏好持久化、英文模式不翻译、header 晚到自适应。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))
const runtimeSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.js'), 'utf8')

const reload = vi.fn()

function bootRuntime() {
  // 脚本是 IIFE，直接 eval 进 jsdom 的 window 上下文。
  ;(window as unknown as { eval: (s: string) => void }).eval(runtimeSrc)
}

function headerDom() {
  document.body.innerHTML =
    '<header><div>left</div><div id="right-controls"><button>Settings</button></div></header>' +
    '<main><span id="probe">Managed clusters</span></main>'
}

beforeEach(() => {
  localStorage.clear()
  reload.mockClear()
  vi.stubGlobal('location', { ...window.location, reload })
  // 每个用例换新 body：上一用例运行时挂的 MutationObserver 随旧 body
  // 脱离文档，不会串到下一用例（jsdom 的 document 跨用例复用）。
  document.body = document.createElement('body')
  ;(window as unknown as Record<string, unknown>).__RADAR_ZH_DICT = { 'Managed clusters': '已纳管集群' }
  ;(window as unknown as Record<string, unknown>).__RADAR_ZH_PATTERNS = []
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute('lang')
})

describe('l10n language toggle', () => {
  it('mounts an EN button into the header right controls and translates by default', async () => {
    headerDom()
    bootRuntime()
    const btn = document.getElementById('radar-lang-toggle') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.textContent).toBe('EN')
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(btn.parentElement?.id).toBe('right-controls')
    expect(document.getElementById('probe')?.textContent).toBe('已纳管集群')
  })

  it('persists the preference and reloads on click', async () => {
    headerDom()
    bootRuntime()
    const btn = document.getElementById('radar-lang-toggle') as HTMLButtonElement
    btn.click()
    expect(localStorage.getItem('radar-lang')).toBe('en')
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('english mode mounts a 中文 button and never translates', async () => {
    localStorage.setItem('radar-lang', 'en')
    headerDom()
    bootRuntime()
    const btn = document.getElementById('radar-lang-toggle') as HTMLButtonElement
    expect(btn.textContent).toBe('中文')
    expect(document.documentElement.lang).toBe('en')
    expect(document.getElementById('probe')?.textContent).toBe('Managed clusters')
    // 动态新增的英文文本同样不被翻译。
    const span = document.createElement('span')
    span.textContent = 'Managed clusters'
    document.querySelector('main')?.appendChild(span)
    await new Promise((r) => setTimeout(r, 10))
    expect(span.textContent).toBe('Managed clusters')
  })

  it('clicking back from english restores chinese', async () => {
    localStorage.setItem('radar-lang', 'en')
    headerDom()
    bootRuntime()
    ;(document.getElementById('radar-lang-toggle') as HTMLButtonElement).click()
    expect(localStorage.getItem('radar-lang')).toBe('zh')
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('waits for a late-rendered header instead of falling back immediately', async () => {
    document.body.innerHTML = '<main><span id="probe">Managed clusters</span></main>'
    bootRuntime()
    expect(document.getElementById('radar-lang-toggle')).toBeNull()
    // React 稍后才渲染出 header。
    const header = document.createElement('header')
    header.innerHTML = '<div>left</div><div id="right-controls"></div>'
    document.body.appendChild(header)
    await new Promise((r) => setTimeout(r, 10))
    const btn = document.getElementById('radar-lang-toggle') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.parentElement?.id).toBe('right-controls')
    expect(btn.style.position).not.toBe('fixed')
  })

  it('translates the Access settings page with the real dictionary', async () => {
    // 加载真实词典（覆盖 beforeEach 的替身），验证 Access 页关键文案与动态 aria-label。
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML =
      '<main><span id="nav">Access</span><span id="section">Direct user grants</span>' +
      '<span id="create">Create project</span><span id="role">Ops (read-write, edit)</span>' +
      '<span id="autons">Auto-link same-name namespace in this cluster (created if missing)</span>' +
      '<span id="notice">Project created, but auto-namespace failed: error: cluster unreachable</span>' +
      '<span id="users">Users</span><span id="addtoproject">Add to project</span><span id="selcount">2 selected</span>' +
      '<input id="seluser" aria-label="Select user bob@example.com">' +
      '<button id="open" aria-label="Open project team-a">x</button>' +
      '<button id="revoke" aria-label="Revoke user namespace alpha/logs">x</button></main>'
    bootRuntime()
    expect(document.getElementById('nav')?.textContent).toBe('访问授权')
    expect(document.getElementById('section')?.textContent).toBe('用户直接授权')
    expect(document.getElementById('create')?.textContent).toBe('创建项目')
    expect(document.getElementById('role')?.textContent).toBe('运维（读写，edit）')
    expect(document.getElementById('autons')?.textContent).toBe('自动关联本集群中的同名命名空间（不存在则自动创建）')
    expect(document.getElementById('notice')?.textContent).toBe('项目已创建，但自动关联命名空间失败：error: cluster unreachable')
    expect(document.getElementById('users')?.textContent).toBe('用户')
    expect(document.getElementById('addtoproject')?.textContent).toBe('添加到项目')
    expect(document.getElementById('selcount')?.textContent).toBe('已选 2 人')
    expect(document.getElementById('seluser')?.getAttribute('aria-label')).toBe('选择用户 bob@example.com')
    expect(document.getElementById('open')?.getAttribute('aria-label')).toBe('打开项目 team-a')
    expect(document.getElementById('revoke')?.getAttribute('aria-label')).toBe('撤销用户命名空间授权 alpha/logs')
  })

  it('translates the certificate request and missing cert-manager prompt', () => {
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML = '<main><button>Request Let’s Encrypt certificate</button>' +
      '<select aria-label="ACME challenge"><option>DNS-01 · Public or private ALB</option></select>' +
      '<p>Certificate API not found. Ask your administrator to install cert-manager in this cluster.</p></main>'
    bootRuntime()
    expect(document.querySelector('main button')?.textContent).toBe('一键Let’s Encrypt(免费)')
    expect(document.querySelector('main option')?.textContent).toBe('DNS-01 · 公网或私网 ALB')
    expect(document.querySelector('main select')?.getAttribute('aria-label')).toBe('ACME 验证方式')
    expect(document.querySelector('main p')?.textContent).toBe('未发现 Certificate API。请联系管理员在当前集群安装 cert-manager。')
  })

  it('translates the user’s pending ops notice without changing namespace names', () => {
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML = '<div role="status"><div>Ops pending</div>' +
      '<div>These grants are limited to read-only. Ask a cluster administrator to enable PodSecurity baseline or restricted enforcement.</div>' +
      '<div><span>Affected namespaces:</span><code data-no-translate>ops</code></div></div>'
    bootRuntime()
    const notice = document.querySelector('[role="status"]')
    expect(notice?.textContent).toContain('运维待生效')
    expect(notice?.textContent).toContain('受影响的命名空间：')
    expect(notice?.textContent).toContain('这些授权目前按只读处理。请联系集群管理员启用 PodSecurity baseline 或 restricted 防护。')
    expect(notice?.querySelector('code')?.textContent).toBe('ops')
  })

  it('translates the ACK cost trend aggregation interval', () => {
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML = '<main><p>ACK namespace cost (CNY/hr) · 12h buckets</p></main>'
    bootRuntime()
    expect(document.querySelector('main p')?.textContent).toBe('ACK 命名空间成本（CNY/小时） · 每 12 小时聚合')
  })

  it('preserves millicores in separate CPU text nodes but translates explicit durations', () => {
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML =
      '<main><span id="cpu-used">166m<!-- --> / <!-- -->3900m</span>' +
      '<span id="cpu-requested"><span>≥</span> 1825m</span>' +
      '<span id="age">5m ago</span><span id="window">last 5m</span>' +
      '<span id="compound-age">3h 20m ago</span></main>'
    bootRuntime()
    expect(document.getElementById('cpu-used')?.textContent).toBe('166m / 3900m')
    expect(document.getElementById('cpu-requested')?.textContent).toBe('≥ 1825m')
    expect(document.getElementById('age')?.textContent).toBe('5 分钟前')
    expect(document.getElementById('window')?.textContent).toBe('最近 5 分钟')
    expect(document.getElementById('compound-age')?.textContent).toBe('3 小时 20 分钟前')
  })

  it('翻译节点限额、Sveltos 状态和更新操作，保留命令原文', () => {
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML = '<main><div id="limits" aria-label="Memory limits: none visible.">Limits</div>' +
      '<p id="unlimited">At least 3 Pods have no limit</p><p id="sveltos">No matching clusters</p>' +
      '<button aria-label="Copy update command">Copy</button><code>brew upgrade radar</code></main>'
    bootRuntime()
    expect(document.getElementById('limits')?.textContent).toBe('限额')
    expect(document.getElementById('limits')?.getAttribute('aria-label')).toBe('内存 限额：未看到任何限额')
    expect(document.getElementById('unlimited')?.textContent).toBe('至少 3 个 Pod 未设置限额')
    expect(document.getElementById('sveltos')?.textContent).toBe('没有匹配的集群')
    expect(document.querySelector('main button')?.getAttribute('aria-label')).toBe('复制更新命令')
    expect(document.querySelector('main code')?.textContent).toBe('brew upgrade radar')
  })

  it('translates the assigned-node summary and its scope with the real dictionary', () => {
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    const labels = [
      ['Assigned node capacity', '已分配节点容量'],
      ['All nodes ready', '全部节点就绪'],
      ['CPU cores', '核'],
      ['At least', '至少'],
      ['Unknown', '未知'],
      ['No assigned nodes.', '暂无已分配节点。'],
      ['View assigned nodes', '查看已分配节点'],
      ['View capacity', '查看容量'],
      ['Whole-node totals include system and other namespace workloads, regardless of the namespace filter.', '按已分配节点整机统计，含系统及其他命名空间负载，不受命名空间筛选影响。'],
    ]
    document.body.innerHTML = `<main>${labels.map(([english]) => `<span>${english}</span>`).join('')}</main>`
    bootRuntime()
    expect(Array.from(document.querySelectorAll('main > span'), node => node.textContent)).toEqual(labels.map(([, chinese]) => chinese))
  })

  it('translates the scale dialog copy with the real dictionary', async () => {
    // 加载真实词典：快速扩缩容弹窗标题/效果句/服务端预览摘要/HPA 托管阻断整句
    // （'. ' 复合分段）与禁用原因 aria（$T 递归）。
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML =
      '<main><h3 id="title">Scale coffee</h3>' +
      '<p id="effect">Set desired replicas from 5 to 6.</p>' +
      '<p id="preview">Scale Deployment prod/coffee from 5 to 6 replicas</p>' +
      '<p id="noop">Deployment prod/coffee is already at 1 replica (no-op)</p>' +
      '<p id="blocked">Manual scaling is disabled because replicas are controlled by HorizontalPodAutoscaler prod/coffee. Manage scaling there instead.</p>' +
      '<p id="ack-blocked">Manual scaling is disabled because replicas are controlled by CronHorizontalPodAutoscaler prod/coffee-cron, AdvancedHorizontalPodAutoscaler prod/coffee-ahpa. Manage scaling there instead.</p>' +
      '<p id="ack-checking">Checking autoscaling controllers…</p>' +
      '<p id="needs">Not enabled for Radar on this cluster: needs workloadWrites.deployments.</p>' +
      '<p id="hint">Choose a different replica count</p>' +
      '<span id="other">Scale on Overview</span>' +
      '<span id="exposure">No serving path detected</span>' +
      '<span id="empty">No Service or entry point targets this workload yet.</span>' +
      '<span id="path">2 entry points detected. Use Topology to inspect the serving graph.</span>' +
      '<span id="route">1 entry point route to 2 services.</span>' +
      '<button id="dec" aria-label="Decrease replicas">-</button>' +
      '<button id="inc" aria-label="Increase replicas">+</button>' +
      "<button id=\"denied\" aria-label=\"Can't scale: Not enabled for Radar on this cluster\">x</button>" +
      "<button id=\"imgdenied\" aria-label=\"Can't set image: Not enabled for Radar on this cluster\">x</button></main>"
    bootRuntime()
    expect(document.getElementById('title')?.textContent).toBe('扩缩容 coffee')
    expect(document.getElementById('effect')?.textContent).toBe('将期望副本数从 5 调整为 6。')
    expect(document.getElementById('preview')?.textContent).toBe('将 Deployment prod/coffee 的副本数从 5 调整为 6')
    expect(document.getElementById('noop')?.textContent).toBe('Deployment prod/coffee 已处于 1 副本（无操作）')
    expect(document.getElementById('blocked')?.textContent).toBe('副本数由 HorizontalPodAutoscaler prod/coffee 托管，手动扩缩容已禁用。请到该对象上管理扩缩容。')
    expect(document.getElementById('ack-blocked')?.textContent).toBe('副本数由 CronHorizontalPodAutoscaler prod/coffee-cron, AdvancedHorizontalPodAutoscaler prod/coffee-ahpa 托管，手动扩缩容已禁用。请到该对象上管理扩缩容。')
    expect(document.getElementById('ack-checking')?.textContent).toBe('正在检查弹性伸缩控制器…')
    expect(document.getElementById('needs')?.textContent).toBe('该集群的 Radar 未启用此操作：需要 workloadWrites.deployments。')
    expect(document.getElementById('hint')?.textContent).toBe('请选择不同的副本数')
    // 标题模式不误吞按钮文案；按钮走专用词条。
    expect(document.getElementById('other')?.textContent).toBe('在概览页扩缩容')
    expect(document.getElementById('exposure')?.textContent).toBe('未检测到服务路径')
    expect(document.getElementById('empty')?.textContent).toBe('尚无任何 Service 或入口资源指向该工作负载。')
    expect(document.getElementById('path')?.textContent).toBe('检测到 2 个入口资源。请到拓扑视图查看服务路径。')
    expect(document.getElementById('route')?.textContent).toBe('1 个入口资源路由到 2 个 Service。')
    expect(document.getElementById('dec')?.getAttribute('aria-label')).toBe('减少副本')
    expect(document.getElementById('inc')?.getAttribute('aria-label')).toBe('增加副本')
    expect(document.getElementById('denied')?.getAttribute('aria-label')).toBe('无法扩缩容：该集群的 Radar 未启用此操作')
    expect(document.getElementById('imgdenied')?.getAttribute('aria-label')).toBe('无法设置镜像：该集群的 Radar 未启用此操作')
  })

  it('translates the topology controls tooltip split nodes and native titles', async () => {
    // 加载真实词典：Network Flow 提示长句被 <em>should</em> 拆成三个文本节点，
    // 逐段命中后拼接仍通顺；Policies/Fleet 按钮的原生 title 走属性通道。
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML =
      '<header><div>left</div><div id="right-controls"></div></header>' +
      '<main><div id="tip">' +
      '<p id="how">How requests <em id="em">should</em> route, derived from Ingress, Services and routing CRDs (Traefik, Gateway API, Istio…) — not observed packets.</p>' +
      '<p id="ask">Looking for observed, measured traffic? <button id="open">Open Live Traffic →</button></p>' +
      '</div>' +
      '<button id="flow">Network Flow <span id="cfg">(config)</span></button>' +
      '<button id="group">By Namespace</button>' +
      '<button id="policies" title="Show NetworkPolicy effects on edges">Policies</button>' +
      '<button id="fleet" title="Cluster API fleet view — shows only CAPI resources and nodes">Fleet</button></main>'
    bootRuntime()
    expect(document.getElementById('how')?.textContent).toBe(
      '请求 应当 如何路由——由 Ingress、Service 与路由类 CRD（Traefik、Gateway API、Istio…）推导，而非实测报文。',
    )
    expect(document.getElementById('ask')?.textContent).toContain('想看实际观测到的流量？')
    expect(document.getElementById('open')?.textContent).toBe('打开实时流量 →')
    expect(document.getElementById('flow')?.textContent).toBe('网络流向 （配置）')
    expect(document.getElementById('group')?.textContent).toBe('按命名空间')
    expect(document.getElementById('policies')?.textContent).toBe('策略')
    expect(document.getElementById('policies')?.getAttribute('title')).toBe('在连线上显示 NetworkPolicy 的效果')
    expect(document.getElementById('fleet')?.textContent).toBe('舰队')
    expect(document.getElementById('fleet')?.getAttribute('title')).toBe('Cluster API 舰队视图——仅显示 CAPI 资源与节点')
    // 语言切换按钮自带 data-no-translate，其 title 不被误译。
    expect(document.getElementById('radar-lang-toggle')?.getAttribute('title')).toBe('Switch to English')
  })

  it('translates the ALB advanced annotation catalog with the real dictionary', async () => {
    // 加载真实词典：高级配置的说明/分组/默认值提示/校验消息与 aria 标签。
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML =
      '<main><h4 id="title">Advanced configuration</h4>' +
      '<p id="hint">ALB Ingress annotations with descriptions and defaults, added on demand.</p>' +
      '<input id="picker" aria-label="Search ALB annotations" placeholder="Search by name or description…">' +
      '<p id="grp">Health check</p>' +
      '<button id="opt"><code id="optkey">healthcheck-enabled</code><span id="optdesc">Enable health checks for the backend server group.</span></button>' +
      '<p id="empty">No matching annotations.</p>' +
      '<p id="desc">Enable health checks for the backend server group.</p>' +
      '<p id="desc2">Health check method.</p>' +
      '<span id="def">Default: false</span><span id="def2">Default: GET, PUT, POST, DELETE, PATCH, OPTIONS</span>' +
      '<span id="range">Range: 1–300</span><span id="range2">Range: -1–172800</span>' +
      '<p id="issue">Annotation alb.ingress.kubernetes.io/healthcheck-timeout-seconds: must be between 1 and 300.</p>' +
      '<p id="issue2">Annotation alb.ingress.kubernetes.io/order: enter a whole number.</p>' +
      '<p id="issue3">Annotation alb.ingress.kubernetes.io/actions.nginx-svc: select the backend service for this annotation.</p>' +
      '<input id="val" aria-label="Annotation value 1"><input id="svc" aria-label="Annotation service 2" placeholder="Backend service name">' +
      '<button id="rm" aria-label="Remove advanced annotation 1">x</button></main>'
    bootRuntime()
    expect(document.getElementById('title')?.textContent).toBe('高级配置')
    expect(document.getElementById('hint')?.textContent).toBe('ALB Ingress 支持的全量注解，附说明与默认值，按需添加。')
    expect(document.getElementById('picker')?.getAttribute('aria-label')).toBe('搜索 ALB 注解')
    expect(document.getElementById('picker')?.getAttribute('placeholder')).toBe('按名称或说明搜索…')
    expect(document.getElementById('grp')?.textContent).toBe('健康检查')
    // 面板项：键名在 code 护栏内保留原文，说明独立文本节点精确命中词典。
    expect(document.getElementById('optkey')?.textContent).toBe('healthcheck-enabled')
    expect(document.getElementById('optdesc')?.textContent).toBe('是否开启后端服务器组的健康检查。')
    expect(document.getElementById('empty')?.textContent).toBe('没有匹配的注解。')
    expect(document.getElementById('desc')?.textContent).toBe('是否开启后端服务器组的健康检查。')
    expect(document.getElementById('desc2')?.textContent).toBe('健康检查的方法。')
    expect(document.getElementById('def')?.textContent).toBe('默认值：false')
    expect(document.getElementById('def2')?.textContent).toBe('默认值：GET, PUT, POST, DELETE, PATCH, OPTIONS')
    expect(document.getElementById('range')?.textContent).toBe('取值范围：1–300')
    expect(document.getElementById('range2')?.textContent).toBe('取值范围：-1–172800')
    expect(document.getElementById('issue')?.textContent).toBe('注解 alb.ingress.kubernetes.io/healthcheck-timeout-seconds：取值范围为 1–300。')
    expect(document.getElementById('issue2')?.textContent).toBe('注解 alb.ingress.kubernetes.io/order：请输入整数。')
    expect(document.getElementById('issue3')?.textContent).toBe('注解 alb.ingress.kubernetes.io/actions.nginx-svc：请选择该注解对应的后端 Service。')
    expect(document.getElementById('val')?.getAttribute('aria-label')).toBe('注解取值 1')
    expect(document.getElementById('svc')?.getAttribute('aria-label')).toBe('注解后端 Service 2')
    expect(document.getElementById('svc')?.getAttribute('placeholder')).toBe('后端 Service 名称')
    expect(document.getElementById('rm')?.getAttribute('aria-label')).toBe('移除高级注解 1')
  })

  it('translates the canary release dialog with the real dictionary', async () => {
    // 加载真实词典：灰度对话框的策略/提示/校验/流量预览与 aria 标签。
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML =
      '<main><h3 id="title">Canary release</h3>' +
      '<button id="entry">Canary</button>' +
      '<button id="hdr">Header</button><button id="ck">Cookie</button><button id="wt">Weight</button>' +
      '<p id="prio">Priority: Header > Cookie > Weight.</p>' +
      '<p id="note">To retire the canary, delete its Ingress instead of setting canary to false, which would send it full traffic.</p>' +
      '<p id="split">Header/Cookie and Weight cannot share one Ingress, so two Ingresses are written.</p>' +
      '<p id="stable">Stable backend: <code id="backend">tea-svc:80</code></p>' +
      '<span id="ratio">Stable 90% / Canary 10%</span>' +
      '<span id="other">Other requests</span><span id="target">Canary</span>' +
      '<p id="issue">Enable at least one canary strategy.</p>' +
      '<p id="issue2">Weight must be a whole number between 0 and 100.</p>' +
      '<p id="issue3">This name is already used by another Ingress.</p>' +
      '<input id="slider" aria-label="Canary weight slider"><input id="pct" aria-label="Canary weight percent">' +
      '<select id="svc" aria-label="Canary service"></select>' +
      '<button id="card-h" aria-label="Header">Header</button>' +
      '<p id="desc-h">Route requests with a matching header to the canary.</p>' +
      '<p id="desc-c">Route requests with a matching cookie to the canary.</p>' +
      '<p id="desc-w">Split a percentage of all requests to the canary.</p>' +
      '<svg><text id="svg-req">Requests</text><text id="svg-canary">Canary</text><text id="svg-stable">Stable</text>' +
      '<text id="svg-other">Other requests</text><g data-no-translate><text id="svg-tag">location: hz</text></g></svg>' +
      '<p id="lock">Locked to the baseline Ingress: the canary must mirror its host, path and class.</p>' +
      '<span id="br-label">Baseline rule</span><span id="pt-label">Path type</span>' +
      '<select id="br" aria-label="Canary baseline rule"><option id="br-miss">Does not match the baseline</option></select>' +
      '<p id="mismatch">The current rule matches no rule of the baseline Ingress, so the canary will not take effect.</p></main>'
    bootRuntime()
    expect(document.getElementById('title')?.textContent).toBe('灰度发布')
    expect(document.getElementById('entry')?.textContent).toBe('灰度')
    expect(document.getElementById('hdr')?.textContent).toBe('请求标头（Header）')
    expect(document.getElementById('ck')?.textContent).toBe('Cookie')
    expect(document.getElementById('wt')?.textContent).toBe('权重（Weight）')
    expect(document.getElementById('prio')?.textContent).toBe('优先级：Header > Cookie > Weight。')
    expect(document.getElementById('note')?.textContent).toBe('下线灰度请直接删除灰度 Ingress，而非将 canary 置为 false——后者会让灰度后端接收全量流量。')
    expect(document.getElementById('split')?.textContent).toBe('Header/Cookie 与 Weight 不能配在同一条 Ingress 上，将拆分为两条 Ingress 写入。')
    expect(document.getElementById('stable')?.textContent).toBe('正式后端： tea-svc:80')
    expect(document.getElementById('backend')?.textContent).toBe('tea-svc:80')
    expect(document.getElementById('ratio')?.textContent).toBe('稳定 90% / 灰度 10%')
    expect(document.getElementById('other')?.textContent).toBe('其他请求')
    expect(document.getElementById('target')?.textContent).toBe('灰度')
    expect(document.getElementById('issue')?.textContent).toBe('请至少启用一种灰度策略。')
    expect(document.getElementById('issue2')?.textContent).toBe('权重须为 0–100 之间的整数。')
    expect(document.getElementById('issue3')?.textContent).toBe('该名称已被其他 Ingress 使用。')
    expect(document.getElementById('slider')?.getAttribute('aria-label')).toBe('灰度权重滑块')
    expect(document.getElementById('pct')?.getAttribute('aria-label')).toBe('灰度权重百分比')
    expect(document.getElementById('svc')?.getAttribute('aria-label')).toBe('灰度 Service')
    // 示意图策略卡片：aria-label、描述文案与 SVG 内文本均汉化，命中条件标签保留原文。
    expect(document.getElementById('card-h')?.getAttribute('aria-label')).toBe('请求标头（Header）')
    expect(document.getElementById('desc-h')?.textContent).toBe('将携带匹配请求标头的请求导入灰度。')
    expect(document.getElementById('desc-c')?.textContent).toBe('将携带匹配 Cookie 的请求导入灰度。')
    expect(document.getElementById('desc-w')?.textContent).toBe('按百分比把部分请求分流到灰度。')
    expect(document.getElementById('svg-req')?.textContent).toBe('请求')
    expect(document.getElementById('svg-canary')?.textContent).toBe('灰度')
    expect(document.getElementById('svg-stable')?.textContent).toBe('稳定')
    expect(document.getElementById('svg-other')?.textContent).toBe('其他请求')
    expect(document.getElementById('svg-tag')?.textContent).toBe('location: hz')
    // 路由规则锁定态：提示、规则选择器与失配警告。
    expect(document.getElementById('lock')?.textContent).toBe('已锁定为正式 Ingress 的镜像：灰度必须与其域名、路径和 Class 一致。')
    expect(document.getElementById('br-label')?.textContent).toBe('正式转发规则')
    expect(document.getElementById('pt-label')?.textContent).toBe('路径类型')
    expect(document.getElementById('br')?.getAttribute('aria-label')).toBe('灰度基准规则')
    expect(document.getElementById('br-miss')?.textContent).toBe('与正式规则不一致')
    expect(document.getElementById('mismatch')?.textContent).toBe('当前规则与正式 Ingress 的任何规则都不一致，灰度将不生效。')
  })

  it('translates topology canary badges edge labels and subtitles with the real dictionary', async () => {
    // 加载真实词典：拓扑图灰度标识的节点徽标、边标签、悬浮明细与 Ingress 字幕后缀。
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML =
      '<main><span id="badge">Canary</span>' +
      '<span id="edge-w">Canary 50%</span><span id="edge-h">Canary Header</span><span id="edge-c">Canary Cookie</span>' +
      '<div id="details"><div id="d-w">Weight: 50%</div><div id="d-h">Header: location = hz</div>' +
      '<div id="d-c">Cookie: gray</div><div id="d-o">Order: 100</div>' +
      '<div id="d-zero">Weight 0% sends no traffic to the canary</div><div id="d-none">No canary policy set</div></div>' +
      '<div id="sub-w">hubble.163.com • Weight 50%</div><div id="sub-h">hubble.163.com • Header location:hz</div>' +
      '<div id="sub-c">hubble.163.com • Cookie gray</div><div id="sub-n">hubble.163.com • Canary</div></main>'
    bootRuntime()
    expect(document.getElementById('badge')?.textContent).toBe('灰度')
    expect(document.getElementById('edge-w')?.textContent).toBe('灰度 50%')
    expect(document.getElementById('edge-h')?.textContent).toBe('灰度·标头')
    expect(document.getElementById('edge-c')?.textContent).toBe('灰度·Cookie')
    expect(document.getElementById('d-w')?.textContent).toBe('权重：50%')
    expect(document.getElementById('d-h')?.textContent).toBe('请求标头：location = hz')
    expect(document.getElementById('d-c')?.textContent).toBe('Cookie：gray')
    expect(document.getElementById('d-o')?.textContent).toBe('优先级：100')
    expect(document.getElementById('d-zero')?.textContent).toBe('权重 0% 时不向灰度后端转发流量')
    expect(document.getElementById('d-none')?.textContent).toBe('未设置灰度策略')
    // 字幕后缀：域名保留原文，• 不在复合分段分隔符之列，整句走模式。
    expect(document.getElementById('sub-w')?.textContent).toBe('hubble.163.com • 权重 50%')
    expect(document.getElementById('sub-h')?.textContent).toBe('hubble.163.com • 标头 location:hz')
    expect(document.getElementById('sub-c')?.textContent).toBe('hubble.163.com • Cookie gray')
    expect(document.getElementById('sub-n')?.textContent).toBe('hubble.163.com • 灰度')
  })

  it('translates production write protection with the real dictionary', async () => {
    // 加载真实词典：生产开关/策略选择、集群行徽标（' · ' 分段）、confirm 门
    // 动态句（'. ' 分段 + 模式）与后端拦截错误整句模式。
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML =
      '<main><span id="switch">Production cluster</span>' +
      '<span id="row">/c/alpha/ · metrics: auto · production cluster · dual approval</span>' +
      '<span id="row-confirm">/c/alpha/ · production cluster · self confirmation</span>' +
      '<span id="msg">Cluster "alpha" is marked production. Confirm the resources below before applying.</span>' +
      '<span id="held">write held for two-person approval (request #7) — another authorized operator must approve it in the Approvals panel on the Home page</span>' +
      '<span id="reviewer">Reviewed by carol@example.com</span>' +
      '<span id="card-sub">Writes held on production clusters. A second authorized operator approves before anything reaches the cluster.</span>' +
      '<span id="manifest">Show manifest</span>' +
      '<input id="policy" aria-label="Confirmation policy">' +
      '<span id="opt">Dual approval — a second authorized operator must approve</span></main>'
    bootRuntime()
    expect(document.getElementById('switch')?.textContent).toBe('生产集群')
    expect(document.getElementById('row')?.textContent).toBe('/c/alpha/ · metrics: auto · 生产集群 · 双人审批')
    expect(document.getElementById('row-confirm')?.textContent).toBe('/c/alpha/ · 生产集群 · 本人二次确认')
    expect(document.getElementById('msg')?.textContent).toBe('集群 "alpha" 已标记为生产环境。应用前请确认以下资源。')
    expect(document.getElementById('held')?.textContent).toBe('写请求已留存待双人审批（申请 #7）——须由另一位有权限的操作者在首页的 审批 面板中批准')
    expect(document.getElementById('reviewer')?.textContent).toBe('审批人：carol@example.com')
    expect(document.getElementById('card-sub')?.textContent).toBe('生产集群上留存的写请求。须由第二位有权限的操作者批准后才会写入集群。')
    expect(document.getElementById('manifest')?.textContent).toBe('查看清单')
    expect(document.getElementById('policy')?.getAttribute('aria-label')).toBe('确认策略')
    expect(document.getElementById('opt')?.textContent).toBe('双人审批 — 须由第二位有权限的操作者批准')
  })

  it('translates the credentials dialog and Secret env editor with the real dictionary', async () => {
    // 加载真实词典：凭据管理弹窗分级提示、Secret 引用编辑器、动态 aria 与
    // 校验提示（具体整句模式先于通用 Container 前缀模式）。
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML =
      '<main><span id="nav">Credentials</span>' +
      '<span id="subtitle">Secrets that inject environment variables into workloads. Super admins see values; everyone else sees keys only.</span>' +
      '<span id="viewer-hint">You can see credential names and the environment keys they inject. Values are visible to super admins only.</span>' +
      '<span id="section">Secret environment variables</span>' +
      '<span id="editor-hint">Reference credentials managed from Credentials on the Applications page. Values are injected by the cluster and never shown here.</span>' +
      '<span id="keys">Keys: password, username</span>' +
      '<span id="count">key(s)</span>' +
      '<span id="created">· created 2026-12-01</span>' +
      '<span id="issue">Container "main": Secret variable "DB_PASSWORD" needs a key.</span>' +
      `<span id="badkey">Invalid key "bad key": letters, digits, '-', '_' and '.' only.</span>` +
      '<button id="reveal" aria-label="Show values of db-creds">x</button>' +
      '<button id="rmimport" aria-label="Remove Secret import 1">x</button>' +
      '<input id="keyinput" aria-label="Key 1" placeholder="Key (e.g. password)"></main>'
    bootRuntime()
    expect(document.getElementById('nav')?.textContent).toBe('凭据')
    expect(document.getElementById('subtitle')?.textContent).toBe('向工作负载注入环境变量的 Secret。超管可见值；其他用户仅可见键。')
    expect(document.getElementById('viewer-hint')?.textContent).toBe('你可以看到凭据名称及其注入的环境变量键。值仅超管可见。')
    expect(document.getElementById('section')?.textContent).toBe('Secret 环境变量')
    expect(document.getElementById('editor-hint')?.textContent).toBe('引用在应用页「凭据」中管理的凭据。值由集群注入，此处永不显示。')
    // 键名保留英文原文，只译前缀。
    expect(document.getElementById('keys')?.textContent).toBe('键：password, username')
    expect(document.getElementById('count')?.textContent).toBe('个键')
    expect(document.getElementById('created')?.textContent).toBe('· 创建于 2026-12-01')
    expect(document.getElementById('issue')?.textContent).toBe('容器“main”：Secret 变量“DB_PASSWORD”需要选择键。')
    expect(document.getElementById('badkey')?.textContent).toBe(`无效键“bad key”：仅允许字母、数字、'-'、'_' 与 '.'。`)
    expect(document.getElementById('reveal')?.getAttribute('aria-label')).toBe('显示 db-creds 的值')
    expect(document.getElementById('rmimport')?.getAttribute('aria-label')).toBe('移除 Secret 导入 1')
    expect(document.getElementById('keyinput')?.getAttribute('aria-label')).toBe('键 1')
    expect(document.getElementById('keyinput')?.getAttribute('placeholder')).toBe('键（如 password）')
  })

  it('translates the autoscaling wizard with the real dictionary', async () => {
    // 加载真实词典：弹性伸缩入口/方案卡片/安装引导/校验分段消息与带序号 aria；
    // kind 缩写与 cron 表达式（code 护栏）保留原文。
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML =
      '<main><button id="entry" aria-label="Autoscaling">Autoscaling</button>' +
      '<button id="card-cron" aria-label="CronHPA"><span id="card-title">CronHPA</span><span id="card-desc">Scheduled scaling</span><span id="card-status">Component missing</span></button>' +
      '<span id="effect">Scheduled scaling needs the CronHPA controller, and this cluster does not serve the CronHorizontalPodAutoscaler CRD.</span>' +
      '<p id="install">In the ACK console open the cluster, go to Components and install ack-kubernetes-cronhpa-controller.</p>' +
      '<span id="ahpa-note">AHPA also needs the application-intelligence ConfigMap pointing at your Prometheus instance and at least 7 days of collected history.</span>' +
      '<span id="compat">The CronHPA targets the HorizontalPodAutoscaler so scheduled scaling and metric scaling cooperate instead of overwriting each other.</span>' +
      '<span id="observer">Observer (no scaling)</span><span id="preset">Insert a preset metric…</span>' +
      '<span id="issue">Prometheus metrics need the ack-alibaba-cloud-metrics-adapter component. Install it or use resource metrics.</span>' +
      '<span id="issue2">Cron expressions need 6 fields: seconds minutes hours day month weekday.</span>' +
      '<span id="title">Create HPA</span>' +
      '<select id="mt" aria-label="Metric type 1"></select><input id="job" aria-label="Job name 2">' +
      '<input id="once" aria-label="Run once 1"><input id="bounds" aria-label="Bounds cron 1">' +
      '<select id="compat-sel" aria-label="Compatible HPA"></select>' +
      '<code id="cron" data-no-translate>0 0 9 * * *</code></main>'
    bootRuntime()
    expect(document.getElementById('entry')?.textContent).toBe('弹性伸缩')
    expect(document.getElementById('entry')?.getAttribute('aria-label')).toBe('弹性伸缩')
    // 方案缩写保留英文，描述与状态角标汉化。
    expect(document.getElementById('card-cron')?.getAttribute('aria-label')).toBe('CronHPA')
    expect(document.getElementById('card-title')?.textContent).toBe('CronHPA')
    expect(document.getElementById('card-desc')?.textContent).toBe('定时伸缩')
    expect(document.getElementById('card-status')?.textContent).toBe('组件未安装')
    expect(document.getElementById('effect')?.textContent).toBe('定时伸缩依赖 CronHPA 控制器，而当前集群未提供 CronHorizontalPodAutoscaler CRD。')
    expect(document.getElementById('install')?.textContent).toBe('在 ACK 控制台进入目标集群，在组件管理中安装 ack-kubernetes-cronhpa-controller。')
    expect(document.getElementById('ahpa-note')?.textContent).toBe('AHPA 还需要指向 Prometheus 实例的 application-intelligence ConfigMap，以及至少 7 天的采集历史数据。')
    expect(document.getElementById('compat')?.textContent).toBe('CronHPA 将指向 HorizontalPodAutoscaler，使定时伸缩与指标伸缩协同而非互相覆盖。')
    expect(document.getElementById('observer')?.textContent).toBe('Observer（只观察不伸缩）')
    expect(document.getElementById('preset')?.textContent).toBe('插入预设指标…')
    // 校验消息按 '. ' 分段命中后拼接。
    expect(document.getElementById('issue')?.textContent).toBe('Prometheus 指标依赖 ack-alibaba-cloud-metrics-adapter 组件。请安装该组件，或改用 Resource 指标。')
    expect(document.getElementById('issue2')?.textContent).toBe('Cron 表达式须为 6 个字段：秒 分 时 日 月 星期。')
    expect(document.getElementById('title')?.textContent).toBe('创建 HPA')
    expect(document.getElementById('mt')?.getAttribute('aria-label')).toBe('指标类型 1')
    expect(document.getElementById('job')?.getAttribute('aria-label')).toBe('定时任务名称 2')
    expect(document.getElementById('once')?.getAttribute('aria-label')).toBe('仅运行一次 1')
    expect(document.getElementById('bounds')?.getAttribute('aria-label')).toBe('边界 cron 1')
    expect(document.getElementById('compat-sel')?.getAttribute('aria-label')).toBe('兼容的 HPA')
    expect(document.getElementById('cron')?.textContent).toBe('0 0 9 * * *')
  })

  it('translates the hybrid scheduling wizard with the real dictionary', async () => {
    // 加载真实词典：混合调度入口/场景/单元行/溢出策略/校验模式与带序号 aria；
    // selector chips 与预览摘要（data-no-translate）保留原文。
    const dictSrc = fs.readFileSync(path.resolve(here, '../l10n/zh-cn.dict.js'), 'utf8')
    ;(window as unknown as { eval: (s: string) => void }).eval(dictSrc)
    document.body.innerHTML =
      '<main><button id="entry" aria-label="Hybrid scheduling">Hybrid Schedule</button>' +
      '<h3 id="title">Hybrid scheduling</h3><h3 id="title2">Update hybrid scheduling</h3>' +
      '<span id="effect">Hybrid scheduling needs the ACK ResourcePolicy CRD, and this cluster does not serve it.</span>' +
      '<span id="ask">Ask your cluster administrator to enable the ACK scheduler on an ACK Pro cluster, then reopen this dialog.</span>' +
      '<span id="eci-note">ECI units also need the ack-virtual-node component installed.</span>' +
      '<span id="name-label">ResourcePolicy name</span><span id="sel-label">Pod selector</span>' +
      '<select id="scenario" aria-label="Hybrid scenario"><option id="sc-pools">Node pool priority</option><option id="sc-eci">ECS first, ECI burst</option><option id="sc-acs">ECS first, ACS burst</option></select>' +
      '<span id="units-title">Scheduling units</span><span id="unit">Unit 2</span>' +
      '<select id="res" aria-label="Unit resource 1"><option id="res-ecs">ECS node</option><option id="res-eci">ECI elastic</option><option id="res-acs">ACS serverless</option></select>' +
      '<select id="nodes" aria-label="Unit node selection 1"><option id="sel-pool">Node pool</option><option id="sel-nodelabel">Node label</option><option id="sel-any">Any ECS node</option></select>' +
      '<input id="pool" aria-label="Unit node pool 1"><input id="max" aria-label="Unit max 2" placeholder="no limit">' +
      '<input id="key" aria-label="Unit label key 1"><input id="val" aria-label="Unit label value 1">' +
      '<button id="up" aria-label="Move unit 2 up">x</button><button id="down" aria-label="Move unit 1 down">x</button><button id="rm" aria-label="Remove unit 3">x</button>' +
      '<span id="add">Add unit</span><span id="manual">Node pools could not be listed, so enter the pool ID manually.</span>' +
      '<span id="pool-opt">alpha · 1 nodes</span>' +
      '<select id="overflow" aria-label="Overflow policy"><option id="of-default">When the unit is full or out of resources</option><option id="of-max">Only when the unit reaches its max</option><option id="of-timeout">Wait for the unit, then overflow after a timeout</option><option id="of-term">When full or empty and no Pod is terminating</option></select>' +
      '<span id="timeout-label">Wait timeout</span>' +
      '<span id="note">Scale-up fills units in order and scale-down removes Pods in reverse order on a best-effort basis.</span>' +
      '<span id="note2">This policy conflicts with the pod-deletion-cost annotation.</span>' +
      '<span id="note3">Existing Pods are not moved back when cheaper capacity returns.</span>' +
      '<span id="note4">The last unit has a max, so Pods beyond it stay Pending.</span>' +
      '<span id="reverse">Scale-down removes Pods in reverse order.</span>' +
      '<span id="write">ResourcePolicy to write: </span><code id="write-name" data-no-translate>coffee-hybrid</code>' +
      '<code id="chip" data-no-translate>app=coffee</code><code id="summary" data-no-translate>ECS · alibabacloud.com/nodepool-id=np-a · max 4</code>' +
      '<span id="issue">Pick a node pool for unit 2.</span>' +
      '<span id="issue2">Unit 1 max must be a whole number of at least 1.</span>' +
      '<span id="issue3">Enter a label key for unit 1.</span>' +
      '<span id="issue4">Unit 1 has an invalid label key.</span>' +
      '<span id="issue5">Enter a timeout like 30s, 1m or 2h.</span>' +
      '<span id="issue6">This name is already used by another ResourcePolicy.</span>' +
      '<span id="issue7">The existing ResourcePolicy uses features this form cannot express — edit its YAML instead.</span>' +
      '<span id="issue8">The workload Pod template has no labels to select.</span>' +
      '<span id="issue9">Add at least one scheduling unit.</span>' +
      '<span id="issue10">Enter a name for the ResourcePolicy.</span></main>'
    bootRuntime()
    expect(document.getElementById('entry')?.textContent).toBe('混合调度')
    expect(document.getElementById('entry')?.getAttribute('aria-label')).toBe('混合调度')
    expect(document.getElementById('title')?.textContent).toBe('混合调度')
    expect(document.getElementById('title2')?.textContent).toBe('更新混合调度')
    expect(document.getElementById('effect')?.textContent).toBe('混合调度依赖 ACK ResourcePolicy CRD，而当前集群未提供该资源。')
    expect(document.getElementById('ask')?.textContent).toBe('请联系集群管理员在 ACK Pro 集群上开通 ACK 调度器，然后重新打开此对话框。')
    expect(document.getElementById('eci-note')?.textContent).toBe('ECI 单元还需要安装 ack-virtual-node 组件。')
    expect(document.getElementById('name-label')?.textContent).toBe('ResourcePolicy 名称')
    expect(document.getElementById('sel-label')?.textContent).toBe('Pod 选择器')
    expect(document.getElementById('scenario')?.getAttribute('aria-label')).toBe('混合调度场景')
    expect(document.getElementById('sc-pools')?.textContent).toBe('节点池优先级')
    expect(document.getElementById('sc-eci')?.textContent).toBe('ECS 优先，ECI 弹性兜底')
    expect(document.getElementById('sc-acs')?.textContent).toBe('ECS 优先，ACS 弹性兜底')
    expect(document.getElementById('units-title')?.textContent).toBe('调度单元')
    expect(document.getElementById('unit')?.textContent).toBe('单元 2')
    expect(document.getElementById('res')?.getAttribute('aria-label')).toBe('单元 1 资源类型')
    expect(document.getElementById('res-ecs')?.textContent).toBe('ECS 节点')
    expect(document.getElementById('res-eci')?.textContent).toBe('ECI 弹性实例')
    expect(document.getElementById('res-acs')?.textContent).toBe('ACS 算力')
    expect(document.getElementById('nodes')?.getAttribute('aria-label')).toBe('单元 1 节点圈定方式')
    expect(document.getElementById('sel-pool')?.textContent).toBe('节点池')
    expect(document.getElementById('sel-nodelabel')?.textContent).toBe('节点标签')
    expect(document.getElementById('sel-any')?.textContent).toBe('任意 ECS 节点')
    expect(document.getElementById('pool')?.getAttribute('aria-label')).toBe('单元 1 节点池')
    expect(document.getElementById('max')?.getAttribute('aria-label')).toBe('单元 2 最大 Pod 数')
    expect(document.getElementById('max')?.getAttribute('placeholder')).toBe('不限')
    expect(document.getElementById('key')?.getAttribute('aria-label')).toBe('单元 1 标签键')
    expect(document.getElementById('val')?.getAttribute('aria-label')).toBe('单元 1 标签值')
    expect(document.getElementById('up')?.getAttribute('aria-label')).toBe('上移单元 2')
    expect(document.getElementById('down')?.getAttribute('aria-label')).toBe('下移单元 1')
    expect(document.getElementById('rm')?.getAttribute('aria-label')).toBe('移除单元 3')
    expect(document.getElementById('add')?.textContent).toBe('添加单元')
    expect(document.getElementById('manual')?.textContent).toBe('无法列出节点池，请手动填写节点池 ID。')
    // datalist 选项按 ' · ' 分段：池名保留原文，计数段命中既有模式。
    expect(document.getElementById('pool-opt')?.textContent).toBe('alpha · 1 个节点')
    expect(document.getElementById('overflow')?.getAttribute('aria-label')).toBe('溢出策略')
    expect(document.getElementById('of-default')?.textContent).toBe('单元已满或资源不足时')
    expect(document.getElementById('of-max')?.textContent).toBe('仅当单元达到上限时')
    expect(document.getElementById('of-timeout')?.textContent).toBe('先等待本单元，超时后再溢出')
    expect(document.getElementById('of-term')?.textContent).toBe('单元已满或资源不足且无 Pod 正在终止时')
    expect(document.getElementById('timeout-label')?.textContent).toBe('等待超时')
    expect(document.getElementById('note')?.textContent).toBe('扩容按顺序填充单元，缩容按相反顺序尽力移除 Pod。')
    expect(document.getElementById('note2')?.textContent).toBe('该策略与 pod-deletion-cost 注解冲突。')
    expect(document.getElementById('note3')?.textContent).toBe('廉价算力恢复后存量 Pod 不会自动迁回。')
    expect(document.getElementById('note4')?.textContent).toBe('最后一个单元设置了上限，超出的 Pod 将保持 Pending。')
    expect(document.getElementById('reverse')?.textContent).toBe('缩容按相反顺序移除 Pod。')
    // 尾随空格保留；code 护栏内的用户数据不译。
    expect(document.getElementById('write')?.textContent).toBe('将写入的 ResourcePolicy： ')
    expect(document.getElementById('write-name')?.textContent).toBe('coffee-hybrid')
    expect(document.getElementById('chip')?.textContent).toBe('app=coffee')
    expect(document.getElementById('summary')?.textContent).toBe('ECS · alibabacloud.com/nodepool-id=np-a · max 4')
    expect(document.getElementById('issue')?.textContent).toBe('请为单元 2 选择节点池。')
    expect(document.getElementById('issue2')?.textContent).toBe('单元 1 的上限须为不小于 1 的整数。')
    expect(document.getElementById('issue3')?.textContent).toBe('请输入单元 1 的标签键。')
    expect(document.getElementById('issue4')?.textContent).toBe('单元 1 的标签键不合法。')
    expect(document.getElementById('issue5')?.textContent).toBe('请输入超时时长，如 30s、1m 或 2h。')
    expect(document.getElementById('issue6')?.textContent).toBe('该名称已被另一个 ResourcePolicy 使用。')
    expect(document.getElementById('issue7')?.textContent).toBe('现有 ResourcePolicy 使用了本表单无法表达的字段——请改为编辑其 YAML。')
    expect(document.getElementById('issue8')?.textContent).toBe('该工作负载的 Pod 模板没有可用于选择的标签。')
    expect(document.getElementById('issue9')?.textContent).toBe('请至少添加一个调度单元。')
    expect(document.getElementById('issue10')?.textContent).toBe('请输入 ResourcePolicy 名称。')
  })
})