// ALB Ingress 注解目录（网关补丁注入，radar 零修改）。
// 逐条固定阿里云 ACK《ALB Ingress 全量配置》文档中 Ingress 支持的全部 Annotation：
// https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/alb-ingress-configuration-dictionary
// 说明取文档描述的第一句（保持短小，选择器里一眼可读），用英文书写、由 l10n 词典汉化；
// 有参考值的做成下拉（select），允许自定义取值的做成下拉+输入（combo/datalist），
// 有默认值的在行内提示默认值。
import { validateRFC1123Subdomain } from '@skyhook-io/k8s-ui/utils/validators'
import type { Kv } from './deploymentForm'

export interface AlbAnnotationDef {
  /** Full annotation key; `{svcName}` marks a per-service parametrized key. */
  key: string
  group: string
  desc: string
  control: 'select' | 'combo' | 'number' | 'text' | 'json'
  options?: string[]
  defaultValue?: string
  min?: number
  max?: number
  /** Comma-separated combination of `options` (still free-form editable). */
  multi?: boolean
  /** Value must parse as JSON. */
  json?: boolean
  placeholder?: string
}

/** One added annotation row; `key` references a catalog entry. */
export interface AlbRow { key: string; svc: string; value: string }

const P = 'alb.ingress.kubernetes.io/'
const BOOL = ['true', 'false']
const HTTP_CODES = ['http_2xx', 'http_3xx', 'http_4xx', 'http_5xx']

export const ALB_ANNOTATIONS: AlbAnnotationDef[] = [
  // ── 健康检查 ─────────────────────────────────────────────
  { key: `${P}healthcheck-enabled`, group: 'Health check', control: 'select', options: BOOL, defaultValue: 'false', desc: 'Enable health checks for the backend server group.' },
  { key: `${P}healthcheck-path`, group: 'Health check', control: 'text', defaultValue: '/', desc: 'Health check path.' },
  { key: `${P}healthcheck-protocol`, group: 'Health check', control: 'select', options: ['HTTP', 'HTTPS', 'TCP', 'GRPC'], defaultValue: 'HTTP', desc: 'Protocol used for health checks.' },
  { key: `${P}healthcheck-httpversion`, group: 'Health check', control: 'select', options: ['HTTP1.0', 'HTTP1.1'], defaultValue: 'HTTP1.1', desc: 'HTTP version used for health checks.' },
  { key: `${P}healthcheck-method`, group: 'Health check', control: 'select', options: ['HEAD', 'POST', 'GET'], defaultValue: 'HEAD', desc: 'Health check method.' },
  { key: `${P}healthcheck-httpcode`, group: 'Health check', control: 'combo', options: HTTP_CODES, multi: true, defaultValue: 'http_2xx', desc: 'Health check status codes.' },
  { key: `${P}healthcheck-code`, group: 'Health check', control: 'combo', options: HTTP_CODES, multi: true, defaultValue: 'http_2xx', desc: 'Health check status codes (overrides healthcheck-httpcode).' },
  { key: `${P}healthcheck-timeout-seconds`, group: 'Health check', control: 'number', min: 1, max: 300, defaultValue: '5', desc: 'Health check timeout in seconds.' },
  { key: `${P}healthcheck-interval-seconds`, group: 'Health check', control: 'number', min: 1, max: 50, defaultValue: '2', desc: 'Interval between health checks in seconds.' },
  { key: `${P}healthy-threshold-count`, group: 'Health check', control: 'number', min: 2, max: 10, defaultValue: '3', desc: 'Consecutive successes required to mark the backend healthy.' },
  { key: `${P}unhealthy-threshold-count`, group: 'Health check', control: 'number', min: 2, max: 10, defaultValue: '3', desc: 'Consecutive failures required to mark the backend unhealthy.' },
  { key: `${P}healthcheck-connect-port`, group: 'Health check', control: 'number', min: 0, max: 65535, defaultValue: '0', desc: 'Health check port.' },
  // ── 重定向 ───────────────────────────────────────────────
  { key: `${P}ssl-redirect`, group: 'Redirect', control: 'select', options: BOOL, defaultValue: 'false', desc: 'Redirect HTTP requests to the HTTPS listener (port 443) with status 308.' },
  // ── 后端服务使用的协议 ───────────────────────────────────
  { key: `${P}backend-protocol`, group: 'Backend protocol', control: 'select', options: ['http', 'https', 'grpc'], defaultValue: 'http', desc: 'Protocol of the backend server group.' },
  // ── 重写 ─────────────────────────────────────────────────
  { key: `${P}rewrite-target`, group: 'Rewrite', control: 'text', placeholder: '/', desc: 'Target path for path rewriting.' },
  // ── 监听 ─────────────────────────────────────────────────
  {
    key: `${P}listen-ports`, group: 'Listeners', control: 'combo', json: true, placeholder: '[{"HTTP": 80}]',
    options: ['[{"HTTP": 80}]', '[{"HTTPS": 443}]', '[{"QUIC": 443}]', '[{"HTTP": 80}, {"HTTPS": 443}]', '[{"HTTPS": 443}, {"QUIC": 443}]'],
    desc: 'Listener ports and protocols this Ingress binds to.',
  },
  // ── 慢启动 ───────────────────────────────────────────────
  { key: `${P}slow-start-enabled`, group: 'Slow start', control: 'select', options: BOOL, defaultValue: 'false', desc: 'Enable slow start.' },
  { key: `${P}slow-start-duration`, group: 'Slow start', control: 'number', min: 30, max: 900, defaultValue: '30', desc: 'Slow start ramp duration in seconds.' },
  // ── 优先级 ───────────────────────────────────────────────
  { key: `${P}order`, group: 'Priority', control: 'number', min: 1, max: 1000, defaultValue: '10', desc: 'Relative priority of the forwarding rule, lower values take precedence.' },
  // ── 灰度 ─────────────────────────────────────────────────
  { key: `${P}canary`, group: 'Canary', control: 'select', options: BOOL, defaultValue: 'false', desc: 'Enable canary release.' },
  { key: `${P}canary-by-header`, group: 'Canary', control: 'text', placeholder: 'location', desc: 'Request header that routes traffic to the canary.' },
  { key: `${P}canary-by-header-value`, group: 'Canary', control: 'text', placeholder: 'hz', desc: 'Header value that routes traffic to the canary.' },
  { key: `${P}canary-by-cookie`, group: 'Canary', control: 'text', desc: 'Cookie marker that routes traffic to the canary.' },
  { key: `${P}canary-weight`, group: 'Canary', control: 'number', min: 0, max: 100, desc: 'Percentage of requests sent to the canary service.' },
  // ── 会话保持 ─────────────────────────────────────────────
  { key: `${P}sticky-session`, group: 'Session persistence', control: 'select', options: BOOL, defaultValue: 'false', desc: 'Enable session persistence for the backend server group.' },
  { key: `${P}sticky-session-type`, group: 'Session persistence', control: 'select', options: ['Insert', 'Server'], defaultValue: 'Insert', desc: 'Session persistence type.' },
  { key: `${P}cookie-timeout`, group: 'Session persistence', control: 'number', min: 1, max: 86400, defaultValue: '1000', desc: 'Session persistence timeout in seconds.' },
  { key: `${P}cookie`, group: 'Session persistence', control: 'text', defaultValue: '', desc: 'Custom cookie value.' },
  // ── 连接优雅中断 ─────────────────────────────────────────
  { key: `${P}connection-drain-enabled`, group: 'Connection draining', control: 'select', options: BOOL, defaultValue: 'false', desc: 'Enable connection draining.' },
  { key: `${P}connection-drain-timeout`, group: 'Connection draining', control: 'number', min: 0, max: 900, defaultValue: '300', desc: 'Connection draining timeout in seconds.' },
  // ── 负载均衡 ─────────────────────────────────────────────
  { key: `${P}backend-scheduler`, group: 'Load balancing', control: 'select', options: ['wrr', 'wlc', 'sch', 'uch'], defaultValue: 'wrr', desc: 'Load balancing algorithm of the backend server group.' },
  { key: `${P}backend-scheduler-uch-value`, group: 'Load balancing', control: 'text', desc: 'URL parameter used for hashing when the scheduler is uch.' },
  // ── 跨域 ─────────────────────────────────────────────────
  { key: `${P}enable-cors`, group: 'CORS', control: 'select', options: BOOL, defaultValue: 'false', desc: 'Enable CORS handling.' },
  { key: `${P}cors-allow-origin`, group: 'CORS', control: 'text', defaultValue: '*', desc: 'Origins allowed for CORS.' },
  { key: `${P}cors-expose-headers`, group: 'CORS', control: 'text', desc: 'Headers exposed to the client.' },
  { key: `${P}cors-allow-methods`, group: 'CORS', control: 'combo', options: ['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'PATCH'], multi: true, defaultValue: 'GET, PUT, POST, DELETE, PATCH, OPTIONS', desc: 'Request methods allowed for CORS.' },
  { key: `${P}cors-allow-credentials`, group: 'CORS', control: 'select', options: BOOL, defaultValue: 'true', desc: 'Allow credentials on CORS requests.' },
  { key: `${P}cors-max-age`, group: 'CORS', control: 'number', min: -1, max: 172800, defaultValue: '172800', desc: 'Browser cache time for preflight requests in seconds.' },
  { key: `${P}cors-allow-headers`, group: 'CORS', control: 'text', defaultValue: 'DNT,X-CustomHeader,Keep-Alive,User-Agent,X-Requested-With,If-Modified-Since,Cache-Control,Content-Type,Authorization', desc: 'Headers allowed on CORS requests.' },
  // ── 自定义转发（按后端服务名参数化）─────────────────────
  { key: `${P}actions.{svcName}`, group: 'Custom forwarding', control: 'json', desc: 'Custom forwarding actions (JSON).' },
  { key: `${P}conditions.{svcName}`, group: 'Custom forwarding', control: 'json', desc: 'Custom forwarding conditions (JSON).' },
  { key: `${P}rule-direction.{svcName}`, group: 'Custom forwarding', control: 'select', options: ['Request', 'Response'], defaultValue: 'Request', desc: 'Direction of the custom forwarding rule.' },
  // ── 服务器组支持 IPv6 挂载 ───────────────────────────────
  { key: `${P}enable-ipv6`, group: 'IPv6', control: 'select', options: BOOL, defaultValue: 'false', desc: 'Enable IPv6 mounting for the server group.' },
  // ── 其他 ─────────────────────────────────────────────────
  { key: `${P}backend-keepalive`, group: 'Other', control: 'select', options: BOOL, defaultValue: 'false', desc: 'Enable backend keep-alive connections.' },
  { key: `${P}traffic-limit-qps`, group: 'Other', control: 'number', min: 1, max: 1000000, desc: 'QPS rate limit.' },
  { key: `${P}use-regex`, group: 'Other', control: 'select', options: BOOL, defaultValue: 'false', desc: 'Allow regular expressions in the path field, effective only with the Prefix path type.' },
]

export const ALB_GROUPS = [...new Set(ALB_ANNOTATIONS.map((d) => d.group))]
const BY_KEY = new Map(ALB_ANNOTATIONS.map((d) => [d.key, d]))
export const albDef = (key: string): AlbAnnotationDef | undefined => BY_KEY.get(key)

/** Resolve the concrete annotation key of a row (fills the {svcName} slot). */
export const albRowKey = (row: AlbRow): string => row.key.replace('{svcName}', row.svc.trim())

/** Match a live annotation key against the catalog; parametrized keys match by prefix. */
export function matchAlbAnnotation(key: string): { def: AlbAnnotationDef; svc: string } | undefined {
  const exact = BY_KEY.get(key)
  if (exact) return { def: exact, svc: '' }
  for (const def of ALB_ANNOTATIONS) {
    if (!def.key.includes('{svcName}')) continue
    const prefix = def.key.split('{svcName}')[0]
    if (key.startsWith(prefix) && key.length > prefix.length) return { def, svc: key.slice(prefix.length) }
  }
  return undefined
}

/** Split live annotations into catalog-backed advanced rows and free-form leftovers. */
export function splitAlbAnnotations(map: Record<string, string> | undefined): { advanced: AlbRow[]; rest: Kv[] } {
  const advanced: AlbRow[] = []
  const rest: Kv[] = []
  for (const [key, value] of Object.entries(map ?? {})) {
    const hit = matchAlbAnnotation(key)
    if (hit) advanced.push({ key: hit.def.key, svc: hit.svc, value })
    else rest.push({ key, value })
  }
  return { advanced, rest }
}

/** Rows merged into metadata.annotations at build time. */
export const albMap = (rows: AlbRow[]): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const row of rows) out[albRowKey(row)] = row.value
  return out
}

const HEALTHCHECK_CODE = `${P}healthcheck-code`

/** Validation message for one advanced row, without the annotation-key prefix. */
export function albRowIssue(row: AlbRow): string | undefined {
  const def = BY_KEY.get(row.key)
  if (!def) return undefined
  if (def.key.includes('{svcName}')) {
    const svc = row.svc.trim()
    if (!svc) return 'select the backend service for this annotation.'
    const check = validateRFC1123Subdomain(svc)
    if (!check.valid) return check.error
  }
  const value = row.value.trim()
  if (def.control === 'select') {
    if (!def.options!.includes(value)) return 'choose one of the listed values.'
    return undefined
  }
  if (def.control === 'number') {
    if (!/^-?\d+$/.test(value)) return 'enter a whole number.'
    const n = Number(value)
    if ((def.min !== undefined && n < def.min) || (def.max !== undefined && n > def.max)) {
      return `must be between ${def.min} and ${def.max}.`
    }
    return undefined
  }
  if (def.json) {
    if (!value) return 'enter a JSON value.'
    try { JSON.parse(value) } catch { return 'enter a valid JSON value.' }
    return undefined
  }
  if (def.multi) {
    if (!value) return 'enter a value.'
    const parts = value.split(',').map((p) => p.trim())
    if (def.key === HEALTHCHECK_CODE && parts.some((p) => !p.startsWith('http_'))) {
      // GRPC mode: values or ranges within [0, 99], at most 20 entries.
      if (parts.length > 20 || parts.some((p) => !/^\d{1,2}(-\d{1,2})?$/.test(p) || p.split('-').some((n) => Number(n) > 99))) {
        return 'enter http_ codes or GRPC status values/ranges within 0–99.'
      }
      return undefined
    }
    if (parts.some((p) => !def.options!.includes(p))) return 'choose values from the listed options.'
    return undefined
  }
  if (def.control === 'combo' && !value) return 'enter a value.'
  return undefined
}