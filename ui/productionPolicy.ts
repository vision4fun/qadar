// 生产集群写保护策略（confirm 档）：网关把集群标记为 production 时默认
// 即 confirm（不再提供直写档），reviewed apply 落地前须本人二次确认。
// 策略读自网关根 API /api/clusters（与 GatewayClustersSettings 同一数据
// 源，独立 query key 防常驻 tabpanel 间串缓存）；存量空策略兜底为
// confirm。dual 档由服务端拦截（批量按钮常显，apply 时按实时策略拒绝）。
// 独立 Radar（无 /c/<name> 前缀）查询不启用，零请求。
import { useCallback, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { gatewayClusterFromPath } from './AcrImagePicker'

interface ProtectedCluster {
  name: string
  production?: boolean
  confirmPolicy?: string
}

/**
 * useProductionPolicy answers "does the current cluster demand an extra
 * self-confirmation before a reviewed write?" and owns the ask/settle
 * promise pair the hosting dialog renders its ConfirmDialog from.
 */
export function useProductionPolicy() {
  const clusterName = gatewayClusterFromPath()
  const { data } = useQuery({
    queryKey: ['gateway-production-policy', clusterName],
    queryFn: async (): Promise<ProtectedCluster[]> => {
      const res = await fetch('/api/clusters', { credentials: 'same-origin' })
      if (!res.ok) return []
      const body: unknown = await res.json()
      return Array.isArray(body) ? (body as ProtectedCluster[]) : []
    },
    enabled: clusterName !== '',
    staleTime: 30_000,
  })
  const cluster = data?.find(c => c.name === clusterName)
  const policy = cluster?.production ? cluster.confirmPolicy || 'confirm' : ''

  // The pending confirmation: target lines to show, plus the resolver of
  // the promise the apply flow is awaiting.
  const [pending, setPending] = useState<string[] | null>(null)
  const resolver = useRef<((ok: boolean) => void) | null>(null)
  const ask = useCallback((targets: string[]) => new Promise<boolean>(resolve => {
    resolver.current = resolve
    setPending(targets)
  }), [])
  const settle = useCallback((ok: boolean) => {
    resolver.current?.(ok)
    resolver.current = null
    setPending(null)
  }, [])

  return { clusterName, policy, pending, ask, settle }
}