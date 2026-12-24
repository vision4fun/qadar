import { describe, expect, it } from 'vitest'
import {
  NODE_NAMESPACE_COLUMN_DEF,
  NODE_NAMESPACE_COLUMN_KEY,
  NODE_NAMESPACE_LABEL,
  seedNodeNamespaceColumn,
  type LabelColumnDef,
} from './nodeLabelColumn'

const OTHER: LabelColumnDef = { source: 'label', path: 'topology.kubernetes.io/zone' }

describe('seedNodeNamespaceColumn', () => {
  it('seeds the namespace label column for core nodes with no saved settings', () => {
    expect(seedNodeNamespaceColumn([], 'nodes', '', undefined)).toEqual([NODE_NAMESPACE_COLUMN_DEF])
    expect(seedNodeNamespaceColumn([], 'nodes', undefined, undefined)).toEqual([NODE_NAMESPACE_COLUMN_DEF])
  })

  it('keeps existing custom columns and appends the seed after them', () => {
    expect(seedNodeNamespaceColumn([OTHER], 'nodes', '', [])).toEqual([OTHER, NODE_NAMESPACE_COLUMN_DEF])
  })

  it('leaves other kinds untouched', () => {
    expect(seedNodeNamespaceColumn([], 'pods', '', undefined)).toEqual([])
    expect(seedNodeNamespaceColumn([OTHER], 'deployments', 'apps', undefined)).toEqual([OTHER])
    // A CRD plural "nodes" in another group is not the core Node.
    expect(seedNodeNamespaceColumn([], 'nodes', 'longhorn.io', undefined)).toEqual([])
  })

  it('does not duplicate a column the user already added', () => {
    const mine: LabelColumnDef = { source: 'label', path: NODE_NAMESPACE_LABEL }
    expect(seedNodeNamespaceColumn([mine], 'nodes', '', [])).toEqual([mine])
  })

  it('respects a deliberate removal recorded in the offered-key history', () => {
    expect(seedNodeNamespaceColumn([], 'nodes', '', [NODE_NAMESPACE_COLUMN_KEY, 'name'])).toEqual([])
  })

  it('seeds for old blobs whose offered history predates the column', () => {
    expect(seedNodeNamespaceColumn([], 'nodes', '', ['name', 'status'])).toEqual([NODE_NAMESPACE_COLUMN_DEF])
  })

  it('tolerates a corrupted offered-key record', () => {
    expect(seedNodeNamespaceColumn([], 'nodes', '', 'not-an-array')).toEqual([NODE_NAMESPACE_COLUMN_DEF])
    expect(seedNodeNamespaceColumn([], 'nodes', '', null)).toEqual([NODE_NAMESPACE_COLUMN_DEF])
  })

  it('drops the legacy prefixed-key column saved before the hard switch', () => {
    const legacy: LabelColumnDef = { source: 'label', path: 'radar.qadar.io/namespace' }
    expect(seedNodeNamespaceColumn([legacy], 'nodes', '', [])).toEqual([NODE_NAMESPACE_COLUMN_DEF])
    expect(seedNodeNamespaceColumn([legacy, OTHER], 'nodes', '', [])).toEqual([OTHER, NODE_NAMESPACE_COLUMN_DEF])
    // 用户已移除过新列时，清理旧列但不重新种子。
    expect(seedNodeNamespaceColumn([legacy], 'nodes', '', [NODE_NAMESPACE_COLUMN_KEY])).toEqual([])
  })
})