import { describe, expect, it } from 'vitest'
import { bulkLabelPatch, diffLabelPatch, draftRowsIssue } from './nodeLabels'

describe('diffLabelPatch', () => {
  const initial = { 'namespace': 'team-a', pool: 'gpu' }

  it('returns an empty patch when the draft matches the live labels', () => {
    const rows = [
      { key: 'namespace', value: 'team-a' },
      { key: 'pool', value: 'gpu' },
    ]
    expect(diffLabelPatch(initial, rows)).toEqual({})
  })

  it('sets changed and added keys, nulls removed keys', () => {
    const rows = [
      { key: 'pool', value: 'cpu' },
      { key: 'tier', value: 'prod' },
    ]
    expect(diffLabelPatch(initial, rows)).toEqual({
      pool: 'cpu',
      tier: 'prod',
      'namespace': null,
    })
  })

  it('trims keys and values and ignores empty-key rows', () => {
    const rows = [
      { key: ' pool ', value: ' gpu ' },
      { key: '  ', value: 'x' },
      { key: 'namespace', value: 'team-a' },
    ]
    expect(diffLabelPatch(initial, rows)).toEqual({})
  })

  it('treats an empty value as a real (settable) label value', () => {
    expect(diffLabelPatch({ tier: 'prod' }, [{ key: 'tier', value: '' }])).toEqual({ tier: '' })
  })

  it('seeds every key as new when the node has no labels', () => {
    expect(diffLabelPatch({}, [{ key: 'pool', value: 'gpu' }])).toEqual({ pool: 'gpu' })
  })
})

describe('bulkLabelPatch', () => {
  it('maps set rows to values and remove rows to null', () => {
    const rows = [
      { key: 'pool', value: 'gpu', remove: false },
      { key: 'legacy', value: 'ignored', remove: true },
    ]
    expect(bulkLabelPatch(rows)).toEqual({ pool: 'gpu', legacy: null })
  })

  it('trims and skips empty-key rows', () => {
    const rows = [
      { key: ' pool ', value: ' gpu ', remove: false },
      { key: '', value: 'x', remove: false },
    ]
    expect(bulkLabelPatch(rows)).toEqual({ pool: 'gpu' })
  })
})

describe('draftRowsIssue', () => {
  it('passes unique non-empty keys', () => {
    expect(draftRowsIssue([{ key: 'a' }, { key: 'b' }])).toBe('')
  })

  it('flags an empty key', () => {
    expect(draftRowsIssue([{ key: 'a' }, { key: '  ' }])).toBe('Every label needs a key.')
  })

  it('flags duplicate keys after trimming', () => {
    expect(draftRowsIssue([{ key: 'pool' }, { key: ' pool ' }])).toBe('Duplicate label key: pool')
  })
})