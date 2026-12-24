import { useEffect, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ClusterSwitcher, type ClusterSwitcherItem } from '@skyhook-io/k8s-ui'
import { getBasename, stripBasename } from '@radar-web/api/config'

interface GatewayCluster {
  name: string
  url: string
  ready: boolean
}

// The gateway serves /api/clusters at the origin root — outside every
// cluster's base path — so this fetch deliberately bypasses apiFetch's
// cluster-scoped apiBase.
async function fetchGatewayClusters(): Promise<GatewayCluster[]> {
  const res = await fetch('/api/clusters', { credentials: 'same-origin' })
  if (!res.ok) throw new Error(`gateway clusters: ${res.status}`)
  const data: unknown = await res.json()
  if (!Array.isArray(data)) throw new Error('gateway clusters: unexpected response shape')
  return data as GatewayCluster[]
}

interface GatewayClusterSwitcherProps {
  className?: string
  variant?: 'chip' | 'segment'
  label?: string
}

// Remember the visited cluster for the gateway root's landing redirect
// (radar_mc_last, read server-side). Path=/ so every /c/<name>/ instance on
// this origin shares it; the gateway only ever selects among known clusters.
function rememberCluster(name: string) {
  if (!name) return
  document.cookie = `radar_mc_last=${encodeURIComponent(name)}; Path=/; Max-Age=31536000; SameSite=Lax`
}

/**
 * Cluster scope control for a Radar behind the multicluster gateway
 * (capabilities.multiClusterGateway). Unlike ContextSwitcher — which switches
 * the single connection inside one process and is locked under auth — this
 * navigates between sibling Radar instances at /c/<name>/, each pinned to its
 * own cluster. The gateway owns the login session, so the switch carries it.
 */
export function GatewayClusterSwitcher({ className, variant, label }: GatewayClusterSwitcherProps) {
  const { data: clusters, isLoading } = useQuery({
    queryKey: ['gateway-clusters'],
    queryFn: fetchGatewayClusters,
    refetchInterval: 30_000,
  })

  // The router basename is the instance's /c/<name> prefix.
  const currentName = getBasename().replace(/^\/c\//, '')

  // Landing in an instance (deep link, login hop) counts as visiting it too.
  useEffect(() => { rememberCluster(currentName) }, [currentName])

  // The current cluster may have been removed from another tab or session;
  // don't strand this one on a dead instance — hop to a survivor, or the
  // gateway's setup page when nothing is left.
  useEffect(() => {
    if (!clusters || !currentName) return
    if (clusters.some(c => c.name === currentName)) return
    window.location.assign(clusters[0]?.url ?? '/')
  }, [clusters, currentName])

  const items = useMemo<ClusterSwitcherItem[]>(
    () => (clusters ?? []).map(c => ({ id: c.name, name: c.name })),
    [clusters],
  )

  const handleSelect = (item: ClusterSwitcherItem) => {
    if (item.id === currentName) return
    rememberCluster(item.id)
    // Keep the current view: swap only the /c/<name> prefix, carry the query.
    const suffix = stripBasename(window.location.pathname)
    window.location.assign(`/c/${item.id}${suffix === '/' ? '/' : suffix}${window.location.search}`)
  }

  return (
    <ClusterSwitcher
      className={className}
      variant={variant}
      label={label}
      currentId={currentName}
      currentName={currentName || 'Unknown'}
      items={items}
      onSelect={handleSelect}
      loading={isLoading}
      searchable={items.length > 1}
    />
  )
}