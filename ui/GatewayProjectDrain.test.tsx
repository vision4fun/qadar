import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DrainPlanContent, type DrainPlan } from '../radar/packages/k8s-ui/src/components/shared/DrainPlanDialog'
import { describeDrainResult } from '@radar-web/api/client'

const options = { force: false, deleteEmptyDirData: true }
const hiddenPlan = {
  node: 'worker-1',
  generatedAt: '2026-09-10T10:00:00Z',
  estimate: true,
  options: { ignoreDaemonSets: true, ...options },
  summary: { evict: 3, skip: 1, mayBlock: 0 },
  pods: [],
  pdbsEvaluated: true,
  hiddenPods: 4,
  emptyDirAtRiskCount: 2,
} as DrainPlan & { hiddenPods: number; emptyDirAtRiskCount: number }

function renderPlan(plan: DrainPlan) {
  return renderToStaticMarkup(
    <DrainPlanContent nodeName="worker-1" plan={plan} loading={false} options={options} onOptionsChange={() => {}} planSupported />,
  )
}

describe('project node drain', () => {
  it('displays anonymous totals and emptyDir risk when no pod rows are visible', () => {
    const content = renderPlan(hiddenPlan)
    expect(content).toContain('Drain may evict pods in other namespaces')
    expect(content).toContain('Some or all pod details are hidden.')
    expect(content).toContain('3 pods to evict')
    expect(content).toContain('Pods at risk of losing emptyDir data: 2.')
    expect(content).not.toContain('No pods are scheduled on this node.')
    expect(content).not.toContain('No pod that would be evicted uses emptyDir')
  })

  it('distinguishes a truly empty node from an empty projected list', () => {
    const content = renderPlan({ ...hiddenPlan, hiddenPods: 0, emptyDirAtRiskCount: 0, summary: { evict: 0, skip: 0, mayBlock: 0 } } as typeof hiddenPlan)
    expect(content).toContain('No pods are scheduled on this node.')
    expect(content).not.toContain('Some or all pod details are hidden.')
  })

  it('reports structured totals and the upstream outcome without raw failure text', () => {
    const data = {
      counts: { accepted: 5, skipped: 2, failed: 1, pending: 3, unconfirmed: 1 },
      errors: ['sensitive failure text'],
      outcome: 'incomplete' as const,
      waitedForDeletion: true,
    }
    const result = describeDrainResult(data)
    expect(result).toMatchObject({ outcome: 'incomplete', type: 'error', failed: true })
    expect(result.detail).toContain('Accepted evictions: 5\nSkipped pods: 2\nFailed evictions: 1\nPods still on the node: 3\nUnconfirmed pod departures: 1')
    expect(result.detail).not.toContain('sensitive failure text')
    expect(result.detail).not.toContain('All evicted pods have left the node.')
  })

  it('does not equate an accepted eviction with a completed one', () => {
    const counts = { accepted: 2, skipped: 0, failed: 0, pending: 0, unconfirmed: 0 }
    const started = describeDrainResult({ counts, outcome: 'started', waitedForDeletion: false } as Parameters<typeof describeDrainResult>[0])
    expect(started.type).toBe('info')
    expect(started.detail).toContain('pod deletion has not been confirmed')
    const complete = describeDrainResult({ counts, outcome: 'complete', waitedForDeletion: true } as Parameters<typeof describeDrainResult>[0])
    expect(complete.type).toBe('success')
    expect(complete.detail).toContain('All evicted pods have left the node.')
  })
})