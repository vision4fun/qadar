// Nodes 列表批量操作条「Edit labels」入口（Delete 旁）：超管对选中节点批量打标签。
// 同一份 merge patch（设置/移除若干键）逐节点套用，失败逐节点汇报。
// 由 ui/patches.ts 注入 ResourcesView 批量条（仅核心 Node 渲染）；组件自带
// 网关+超管门控，独立 Radar 与普通用户渲染为空。namespace 归属只是其中一个
// label，弹窗内附可见性提示。
import { useId, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Plus, Tags, Trash2, X } from 'lucide-react'
import { DialogPortal } from '@skyhook-io/k8s-ui'
import { useNodeLabelAdmin } from './useNodeLabelAdmin'
import {
  NODE_NAMESPACE_LABEL,
  bulkLabelPatch,
  draftRowsIssue,
  fetchClusterNamespaces,
  putNodeLabels,
  type BulkLabelRow,
} from './nodeLabels'

export function GatewayBulkNodeLabels({ nodes }: { nodes: string[] }) {
  const admin = useNodeLabelAdmin()
  if (!admin) return null
  return <BulkLabelButton cluster={admin.cluster} nodes={nodes} />
}

const inputClass =
  'w-full rounded-md border border-theme-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text-primary ' +
  'placeholder:text-theme-text-disabled focus:border-skyhook-500 focus:outline-none disabled:opacity-50'

function BulkLabelButton({ cluster, nodes }: { cluster: string; nodes: string[] }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        disabled={nodes.length === 0}
        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-theme-elevated hover:bg-theme-hover disabled:opacity-50 disabled:cursor-not-allowed text-theme-text-primary border border-theme-border rounded-lg transition-colors"
      >
        <Tags className="w-3.5 h-3.5" />
        Edit labels
      </button>
      {open && <BulkLabelDialog cluster={cluster} nodes={nodes} onClose={() => setOpen(false)} />}
    </>
  )
}

function BulkLabelDialog({ cluster, nodes, onClose }: { cluster: string; nodes: string[]; onClose: () => void }) {
  const queryClient = useQueryClient()
  const titleId = useId()
  const listId = useId()
  // 仅 datalist 建议——失败不阻塞打标。
  const { data: namespaces } = useQuery({
    queryKey: ['gateway-cluster-namespaces', cluster],
    queryFn: () => fetchClusterNamespaces(cluster),
    retry: false,
  })
  const [rows, setRows] = useState<BulkLabelRow[]>([{ key: '', value: '', remove: false }])
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState(0)
  const [failures, setFailures] = useState<{ node: string; message: string }[]>([])

  const patch = bulkLabelPatch(rows)
  const issue = rows.length === 0 ? 'Add at least one label.' : draftRowsIssue(rows)
  const ready = !issue && Object.keys(patch).length > 0

  const setRow = (index: number, next: Partial<BulkLabelRow>) => {
    setRows(rs => rs.map((row, i) => (i === index ? { ...row, ...next } : row)))
  }

  const apply = async () => {
    setBusy(true)
    setFailures([])
    setProgress(0)
    const failed: { node: string; message: string }[] = []
    // 逐节点套用同一份 patch；单节点失败不中断其余节点。
    for (let i = 0; i < nodes.length; i++) {
      setProgress(i + 1)
      try {
        await putNodeLabels(cluster, nodes[i], patch)
      } catch (e) {
        failed.push({ node: nodes[i], message: e instanceof Error ? e.message : String(e) })
      }
    }
    queryClient.invalidateQueries({ queryKey: ['gateway-node-labels', cluster] })
    queryClient.invalidateQueries({ queryKey: ['resources', 'nodes'] })
    queryClient.invalidateQueries({ queryKey: ['resource', 'nodes'] })
    setBusy(false)
    if (failed.length === 0) {
      onClose()
    } else {
      setFailures(failed)
    }
  }

  return (
    <DialogPortal open onClose={onClose} closable={!busy} className="flex max-h-[80vh] w-full max-w-xl flex-col" ariaLabelledBy={titleId}>
      <div className="flex shrink-0 items-start gap-3 border-b border-theme-border p-4">
        <div className="min-w-0 flex-1">
          <h3 id={titleId} className="text-lg font-semibold text-theme-text-primary">Label nodes</h3>
          <p className="mt-0.5 text-xs text-theme-text-tertiary">
            <span className="font-medium text-theme-text-secondary">{nodes.length}</span> nodes selected — the same change applies to every one.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          aria-label="Close"
          className="rounded-lg p-1.5 text-theme-text-tertiary transition-colors hover:bg-theme-elevated hover:text-theme-text-primary disabled:opacity-50"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
        <p className="text-xs text-theme-text-tertiary">
          The namespace label decides which namespace members can see a node; without it the node stays super-admin-only.
        </p>
        <datalist id={listId}>
          {(namespaces ?? []).map(ns => <option key={ns} value={ns} />)}
        </datalist>
        <ul className="space-y-2">
          {rows.map((row, index) => (
            <li key={index} className="flex items-center gap-2">
              <input
                className={inputClass}
                value={row.key}
                onChange={e => setRow(index, { key: e.target.value })}
                placeholder="key"
                spellCheck={false}
                aria-label="Label key"
              />
              <select
                className="shrink-0 rounded-md border border-theme-border bg-theme-surface px-2 py-1.5 text-sm text-theme-text-primary focus:border-skyhook-500 focus:outline-none"
                value={row.remove ? 'remove' : 'set'}
                onChange={e => setRow(index, { remove: e.target.value === 'remove' })}
                aria-label="Label action"
              >
                <option value="set">Set value</option>
                <option value="remove">Remove key</option>
              </select>
              <input
                className={inputClass}
                value={row.value}
                onChange={e => setRow(index, { value: e.target.value })}
                placeholder="value"
                disabled={row.remove}
                list={row.key.trim() === NODE_NAMESPACE_LABEL ? listId : undefined}
                spellCheck={false}
                aria-label="Label value"
              />
              <button
                type="button"
                onClick={() => setRows(rs => rs.filter((_, i) => i !== index))}
                aria-label={`Remove row ${index + 1}`}
                className="shrink-0 rounded-md p-1.5 text-theme-text-tertiary transition-colors hover:bg-theme-elevated hover:text-red-600 dark:hover:text-red-400"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
        <button
          type="button"
          onClick={() => setRows(rs => [...rs, { key: '', value: '', remove: false }])}
          className="flex items-center gap-1.5 rounded-md border border-theme-border px-2.5 py-1 text-xs text-theme-text-secondary transition-colors hover:text-theme-text-primary"
        >
          <Plus className="h-3 w-3" /> Add row
        </button>
        {issue && <p className="text-xs text-red-600 dark:text-red-400">{issue}</p>}
        {failures.length > 0 && (
          <div className="space-y-1 rounded-md border border-red-500/40 bg-red-500/5 p-3">
            <p className="text-xs font-medium text-red-600 dark:text-red-400">Some nodes failed:</p>
            <ul className="space-y-0.5">
              {failures.map(f => (
                <li key={f.node} className="text-xs text-red-600 dark:text-red-400">
                  <span className="font-mono">{f.node}</span>: {f.message}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-theme-border p-4">
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          className="rounded-lg px-4 py-2 text-sm font-medium text-theme-text-secondary transition-colors hover:bg-theme-elevated hover:text-theme-text-primary disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || !ready}
          onClick={apply}
          className="flex items-center gap-1.5 rounded-lg bg-skyhook-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-skyhook-500 disabled:opacity-50"
        >
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {busy ? `Applying… (${progress}/${nodes.length})` : 'Apply'}
        </button>
      </div>
    </DialogPortal>
  )
}