// @vitest-environment jsdom
// 回归：label/selector/tag 芯片是机器标识符，键名单独成文本节点时曾被
// 词典全局词条误译（'namespace' → '个命名空间'，芯片显示「个命名空间=test」）。
// 契约：KeyValueBadge 整 chip 带 data-no-translate（l10n 跳过名单成员）。
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { KeyValueBadge, KeyValueBadgeList } from '@skyhook-io/k8s-ui/components/ui/drawer-components'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

describe('KeyValueBadge translation guard', () => {
  it('marks every chip no-translate so identifier keys and values stay raw', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(<KeyValueBadgeList items={{ namespace: 'test', pool: 'gpu' }} />)
    })
    const chips = Array.from(container.querySelectorAll('.badge'))
    expect(chips.length).toBe(2)
    for (const chip of chips) {
      expect(chip.closest('[data-no-translate]')).toBeTruthy()
    }
    expect(container.textContent).toContain('namespace=test')
    expect(container.textContent).toContain('pool=gpu')
    await act(async () => root.unmount())
    container.remove()
  })

  it('guards the single-badge form too', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(<KeyValueBadge k="namespace" v="test" />)
    })
    const chip = container.querySelector('.badge')!
    expect(chip.closest('[data-no-translate]')).toBeTruthy()
    expect(chip.textContent).toBe('namespace=test')
    await act(async () => root.unmount())
    container.remove()
  })
})