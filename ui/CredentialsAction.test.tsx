// @vitest-environment jsdom
// Credentials 入口按钮：capabilities 门控、点开承载管理面板的弹窗、Close 关闭。
// 面板本身的分级 / CRUD 行为由 GatewayCredentials.test.tsx 覆盖，这里 mock 成探针。
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CredentialsAction } from './CredentialsAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let gatewayCapable = true
vi.mock('@radar-web/contexts/CapabilitiesContext', () => ({
  useCapabilitiesContext: () => ({ multiClusterGateway: gatewayCapable }),
}))
vi.mock('./GatewayCredentials', () => ({
  GatewayCredentialsPanel: ({ active, initialNamespace }: { active: boolean; initialNamespace?: string }) => (
    <div data-testid="credentials-panel">panel active={String(active)} ns={initialNamespace ?? ''}</div>
  ),
}))
// DialogPortal 替身：保留 open 门控与 onClose 接线，省掉 portal/动画的异步壳。
vi.mock('@skyhook-io/k8s-ui', () => ({
  DialogPortal: ({ open, onClose, children }: any) =>
    open ? (
      <div data-testid="credentials-dialog" role="dialog">
        {children}
        <button onClick={onClose}>Close</button>
      </div>
    ) : null,
}))

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  gatewayCapable = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

async function render(namespaces: string[] = []) {
  await act(async () => { root.render(<CredentialsAction namespaces={namespaces} />) })
}

const click = (el: Element) => act(async () => { (el as HTMLButtonElement).click() })
const buttonByText = (text: string) => [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)
const dialog = () => container.querySelector('[data-testid="credentials-dialog"]')

describe('CredentialsAction', () => {
  it('renders nothing outside the gateway', async () => {
    gatewayCapable = false
    await render()
    expect(container.textContent).toBe('')
  })

  it('shows the Credentials button and opens the management dialog on click', async () => {
    await render()
    const btn = buttonByText('Credentials')!
    expect(btn.getAttribute('aria-label')).toBe('Credentials')
    expect(dialog()).toBeNull()
    await click(btn)
    expect(dialog()).not.toBeNull()
    expect(container.querySelector('[data-testid="credentials-panel"]')?.textContent).toBe('panel active=true ns=')
    expect(dialog()?.textContent).toContain('Secrets that inject environment variables into workloads')
  })

  it('follows the view namespace filter like CreateDeploymentAction', async () => {
    // 单选过滤 → 预选；多选 / 无过滤 → 不预选（面板回退首个可见命名空间）。
    await render(['shop'])
    await click(buttonByText('Credentials')!)
    expect(container.querySelector('[data-testid="credentials-panel"]')?.textContent).toBe('panel active=true ns=shop')
    await click(buttonByText('Close')!)
    await act(async () => { root.render(<CredentialsAction namespaces={['shop', 'logs']} />) })
    await click(buttonByText('Credentials')!)
    expect(container.querySelector('[data-testid="credentials-panel"]')?.textContent).toBe('panel active=true ns=')
  })

  it('closes the dialog via the footer Close button', async () => {
    await render()
    await click(buttonByText('Credentials')!)
    await click(buttonByText('Close')!)
    expect(dialog()).toBeNull()
    // 再开仍正常（面板随弹窗重新挂载）。
    await click(buttonByText('Credentials')!)
    expect(dialog()).not.toBeNull()
  })
})