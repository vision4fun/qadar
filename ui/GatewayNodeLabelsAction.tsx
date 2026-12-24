// Node 详情页动作条「Labels」入口（Cordon 旁）：超管的通用节点标签编辑器。
// namespace 归属（label 键就叫 namespace）只是其中一个 label，弹窗内附可见性提示。
// 由 ui/patches.ts 注入 ResourceActionsBar 的 nodeLabelsAction 插槽（仅核心 Node
// 的动作区渲染）；组件自带网关+超管门控，独立 Radar 与普通用户渲染为空。
// 外壳用 DialogPortal（与 CredentialsAction 同一契约）；保存走网关管理 API
// 的最小 merge patch，成功后立即失效节点列表/详情与标签缓存。
import { useEffect, useId, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Plus, Tags, Trash2, X } from 'lucide-react'
import { DialogPortal } from '@skyhook-io/k8s-ui'
import { useNodeLabelAdmin } from './useNodeLabelAdmin'
import {
  NODE_NAMESPACE_LABEL,
  diffLabelPatch,
  draftRowsIssue,
  fetchClusterNamespaces,
  fetchNodeLabelRows,
  putNodeLabels,
  type LabelDraftRow,
} from './nodeLabels'

export function GatewayNodeLabelsAction({ node }: { node: string }) {
  const admin = useNodeLabelAdmin()
  if (!admin) return null
  return <NodeLabelsButton cluster={admin.cluster} node={node} />
}

const inputClass =
  'w-full rounded-md border border-theme-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text-primary ' +
  'placeholder:text-theme-text-disabled focus:border-skyhook-500 focus:outline-none'

function NodeLabelsButton({ cluster, node }: { cluster: string; node: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium btn-brand-muted rounded-lg"
      >
        <Tags className="w-3.5 h-3.5" />
        Labels
      </button>
      {open && <NodeLabelsDialog cluster={cluster} node={node} onClose={() => setOpen(false)} />}
    </>
  )
}

function NodeLabelsDialog({ cluster, node, onClose }: { cluster: string; node: string; onClose: () => void }) {
  const queryClient = useQueryClient()
  const titleId = useId()
  const listId = useId()
  const { data: rows, isLoading, error } = useQuery({
    queryKey: ['gateway-node-labels', cluster],
    queryFn: () => fetchNodeLabelRows(cluster),
  })
  // 仅 datalist 建议——失败不阻塞编辑。
  const { data: namespaces } = useQuery({
    queryKey: ['gateway-cluster-namespaces', cluster],
    queryFn: () => fetchClusterNamespaces(cluster),
    retry: false,
  })
  const current = rows?.find(r => r.name === node)
  const initial = current?.labels ?? {}

  // 草稿在节点行首次到达时播种一次；此后用户编辑不受 refetch 影响。
  const [draft, setDraft] = useState<LabelDraftRow[] | null>(null)
  useEffect(() => {
    if (current && draft === null) {
      const labels = current.labels ?? {}
      setDraft(Object.keys(labels).sort().map(key => ({ key, value: labels[key] })))
    }
  }, [current, draft])

  const [busy, setBusy] = useState(false)
  const [saveError, setSaveError] = useState('')
  const patch = draft ? diffLabelPatch(initial, draft) : {}
  const issue = draft ? draftRowsIssue(draft) : ''
  const dirty = Object.keys(patch).length > 0

  const save = async () => {
    setBusy(true)
    setSaveError('')
    try {
      await putNodeLabels(cluster, node, patch)
      queryClient.invalidateQueries({ queryKey: ['gateway-node-labels', cluster] })
      // 列表与详情都读子进程资源 API；立即刷新让 Namespace 列/详情页
      // 不等 SSE 就反映写入。
      queryClient.invalidateQueries({ queryKey: ['resources', 'nodes'] })
      queryClient.invalidateQueries({ queryKey: ['resource', 'nodes'] })
      onClose()
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const setRow = (index: number, field: 'key' | 'value', text: string) => {
    setDraft(d => (d ?? []).map((row, i) => (i === index ? { ...row, [field]: text } : row)))
  }

  return (
    <DialogPortal open onClose={onClose} className="flex max-h-[80vh] w-full max-w-xl flex-col" ariaLabelledBy={titleId}>
      <div className="flex shrink-0 items-start gap-3 border-b border-theme-border p-4">
        <div className="min-w-0 flex-1">
          <h3 id={titleId} className="text-lg font-semibold text-theme-text-primary">Node labels</h3>
          <p className="mt-0.5 truncate font-mono text-xs text-theme-text-tertiary">{node}</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="rounded-lg p-1.5 text-theme-text-tertiary transition-colors hover:bg-theme-elevated hover:text-theme-text-primary"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
        <p className="text-xs text-theme-text-tertiary">
          Labels are written to the Node object itself. Changes apply immediately.
        </p>
        <p className="text-xs text-theme-text-tertiary">
          The namespace label decides which namespace members can see this node; without it the node stays super-admin-only.
        </p>
        {error && (
          <p className="text-xs text-amber-700 dark:text-amber-300">
            Can't load this node's labels. The cluster may be unreachable — try again shortly.
          </p>
        )}
        {isLoading && !rows && (
          <p className="flex items-center gap-2 text-sm text-theme-text-secondary">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…
          </p>
        )}
        {rows && !current && !isLoading && (
          <p className="text-sm text-theme-text-secondary">This node is no longer present in the cluster.</p>
        )}
        {draft && (
          <>
            <datalist id={listId}>
              {(namespaces ?? []).map(ns => <option key={ns} value={ns} />)}
            </datalist>
            {draft.length === 0 && (
              <p className="text-sm text-theme-text-secondary">No labels on this node yet.</p>
            )}
            <ul className="space-y-2">
              {draft.map((row, index) => (
                <li key={index} className="flex items-center gap-2">
                  <input
                    className={inputClass}
                    value={row.key}
                    onChange={e => setRow(index, 'key', e.target.value)}
                    placeholder="key"
                    spellCheck={false}
                    aria-label="Label key"
                  />
                  <input
                    className={inputClass}
                    value={row.value}
                    onChange={e => setRow(index, 'value', e.target.value)}
                    placeholder="value"
                    list={row.key.trim() === NODE_NAMESPACE_LABEL ? listId : undefined}
                    spellCheck={false}
                    aria-label="Label value"
                  />
                  <button
                    type="button"
                    onClick={() => setDraft(d => (d ?? []).filter((_, i) => i !== index))}
                    aria-label={`Remove label ${row.key || index + 1}`}
                    className="shrink-0 rounded-md p-1.5 text-theme-text-tertiary transition-colors hover:bg-theme-elevated hover:text-red-600 dark:hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => setDraft(d => [...(d ?? []), { key: '', value: '' }])}
              className="flex items-center gap-1.5 rounded-md border border-theme-border px-2.5 py-1 text-xs text-theme-text-secondary transition-colors hover:text-theme-text-primary"
            >
              <Plus className="h-3 w-3" /> Add label
            </button>
          </>
        )}
        {issue && <p className="text-xs text-red-600 dark:text-red-400">{issue}</p>}
        {saveError && <p className="text-xs text-red-600 dark:text-red-400">{saveError}</p>}
      </div>

      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-theme-border p-4">
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg px-4 py-2 text-sm font-medium text-theme-text-secondary transition-colors hover:bg-theme-elevated hover:text-theme-text-primary"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || !draft || !dirty || !!issue}
          onClick={save}
          className="flex items-center gap-1.5 rounded-lg bg-skyhook-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-skyhook-500 disabled:opacity-50"
        >
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Save
        </button>
      </div>
    </DialogPortal>
  )
}