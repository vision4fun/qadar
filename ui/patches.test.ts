// 补丁锚点漂移守卫：对真实上游源码按声明顺序复刻 vite-plugin-gateway 的
// 应用规则（每条锚点命中数必须恰为 1），不跑完整构建即可发现上游漂移。
// 用法: cd radar/web && npx vitest run --config ../../ui/vitest.config.gateway.ts
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { gatewayPatches, hideCommunityPatches, brandPatches, type SourcePatch } from './patches'

const radarRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../radar')

// 与插件一致：按文件分组、按声明顺序逐条替换，命中数 != 1 即失败。
function applyPatches(patches: SourcePatch[]) {
  const byFile = new Map<string, SourcePatch[]>()
  for (const p of patches) {
    const list = byFile.get(p.file) ?? []
    list.push(p)
    byFile.set(p.file, list)
  }
  for (const [file, list] of byFile) {
    let code = fs.readFileSync(path.resolve(radarRoot, file), 'utf8')
    for (const { find, replace } of list) {
      const hits = code.split(find).length - 1
      expect(hits, `锚点在 ${file} 命中 ${hits} 次（应为 1）：\n${find.slice(0, 120)}`).toBe(1)
      code = code.replace(find, () => replace)
    }
  }
}

describe('补丁锚点与上游源码对齐', () => {
  it('gatewayPatches 全部命中', () => {
    applyPatches(gatewayPatches)
  })

  it('hideCommunityPatches 全部命中', () => {
    applyPatches(hideCommunityPatches)
  })

  it('brandPatches 全部命中', () => {
    applyPatches(brandPatches)
  })

  it('三组叠加（build.sh 默认形态）全部命中', () => {
    applyPatches([...gatewayPatches, ...brandPatches, ...hideCommunityPatches])
  })
})

describe('hideCommunityPatches 生效后的源码形态', () => {
  const patched = (() => {
    const byFile = new Map<string, string>()
    for (const p of hideCommunityPatches) {
      const abs = path.resolve(radarRoot, p.file)
      const code = byFile.get(abs) ?? fs.readFileSync(abs, 'utf8')
      byFile.set(abs, code.replace(p.find, () => p.replace))
    }
    return byFile
  })()

  it('App.tsx 不再渲染社区/推广入口', () => {
    const app = patched.get(path.resolve(radarRoot, 'web/src/App.tsx'))!
    expect(app).toContain('whatsNew={undefined}')
    expect(app).toContain('communityUrl={undefined}')
    expect(app).not.toContain('<GitHubStarButton />')
    expect(app).not.toContain('onOpenCommunity={() => openExternal(COMMUNITY_SLACK_URL)}')
    // 渲染入口移除，但组件定义保留（tsc 跑在补丁前的纯净源码上）
    expect(app).toContain('function GitHubStarButton()')
  })

  it('DiagnosticsOverlay.tsx 不再渲染 Report Bug 按钮', () => {
    const diag = patched.get(path.resolve(radarRoot, 'web/src/components/ui/DiagnosticsOverlay.tsx'))!
    expect(diag).not.toContain('Report Bug')
    // Copy as Markdown / Copy Raw JSON 保留
    expect(diag).toContain('Copy as Markdown')
    expect(diag).toContain('Copy Raw JSON')
  })
})

describe('SetImageDialog 补丁后的 ACR 级联选择形态', () => {
  it('import + 每容器两行布局与级联 combobox 接线', () => {
    const file = 'packages/k8s-ui/src/components/shared/SetImageDialog.tsx'
    let code = fs.readFileSync(path.resolve(radarRoot, file), 'utf8')
    for (const p of gatewayPatches.filter(p => p.file === file)) {
      code = code.replace(p.find, () => p.replace)
    }
    expect(code).toContain("import { AcrImagePicker } from '@gw/AcrImagePicker'")
    // 原 clsx 仅供旧 input 使用，替换后不得遗留未用 import
    expect(code).not.toContain("import { clsx } from 'clsx'")
    // 三列表头与三列行布局移除：Current image 与 New image 分两行
    expect(code).not.toContain('sm:grid-cols-[minmax(100px,0.6fr)')
    expect(code).toContain('>Current image</span>')
    expect(code).toContain('>New image</span>')
    // 级联 combobox 独占整行，选中/手填均写该容器草稿；提交中不取数
    expect(code).toContain('value={drafts[key] ?? container.image}')
    expect(code).toContain('onChange={(image) => onChange(container, image)}')
    expect(code).toContain('enabled={!disabled}')
    expect(code.split('<AcrImagePicker').length - 1).toBe(1)
    // 旧 datalist 接线已移除
    expect(code).not.toContain('gw-acr-set-image')
  })
})

describe('brandPatches 生效后的品牌区形态', () => {
  it('PrimaryNavRail 换用 Qadar 标识', () => {
    let code = fs.readFileSync(path.resolve(radarRoot, 'web/src/components/nav/PrimaryNavRail.tsx'), 'utf8')
    for (const { find, replace } of brandPatches) {
      code = code.replace(find, () => replace)
    }
    expect(code).toContain('import qadarLogo from "@gw/qadar-logo.svg";')
    expect(code).toContain('const radarLogoUrl = qadarLogo;')
    expect(code).toContain('Qadar\n          </span>')
    expect(code).toContain('Based on Radar\n          </span>')
    expect(code).toContain('aria-label="Qadar — go to home"')
    // 品牌区不再残留旧副标（其余上游组件不在本补丁组范围）
    expect(code).not.toContain('by Skyhook')
  })

  it('浅色页底换用冰蓝 token 与渐变装饰层，深色保持平底', () => {
    let main = fs.readFileSync(path.resolve(radarRoot, 'web/src/main.tsx'), 'utf8')
    for (const { find, replace } of brandPatches) {
      main = main.replace(find, () => replace)
    }
    // theme css 必须在 index.css 之后引入，cascade 覆盖顺序才成立
    expect(main.indexOf("import '@gw/qadar-theme.css'")).toBeGreaterThan(main.indexOf("import './index.css'"))
    const css = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'qadar-theme.css'), 'utf8')
    expect(css).toContain('--bg-base: light-dark(#EEF4FC, #050B14);')
    expect(css).toContain('--canvas-decoration: light-dark(var(--qadar-canvas-light), none);')
    expect(css).toContain('radial-gradient(42% 55% at 85% 8%')
    // 拓扑边标签去白底：作用域类名须与 TopologyGraph 补丁一致
    expect(css).toContain('.topology-react-flow .react-flow__edge-textbg')
    let graph = fs.readFileSync(path.resolve(radarRoot, 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx'), 'utf8')
    for (const p of gatewayPatches.filter(p => p.file.endsWith('TopologyGraph.tsx'))) {
      graph = graph.replace(p.find, () => p.replace)
    }
    expect(graph).toContain('className="topology-react-flow"')
  })
})