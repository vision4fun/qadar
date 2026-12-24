// vite 插件：构建期把 gatewayPatches（及可选追加补丁组）应用到上游源码
// （transform 钩子，enforce:'pre' 保证在 react/esbuild 转换前拿到原始 TSX 文本）。
// 锚点命中数 != 1 即抛错终止构建——上游漂移保护。
import fs from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'
import { gatewayPatches, type SourcePatch } from './patches'

export function gatewayInject(radarRoot: string, extraPatches: SourcePatch[] = []): Plugin {
  const byFile = new Map<string, { find: string; replace: string }[]>()
  for (const p of [...gatewayPatches, ...extraPatches]) {
    const abs = fs.realpathSync(path.resolve(radarRoot, p.file))
    const list = byFile.get(abs) ?? []
    list.push({ find: p.find, replace: p.replace })
    byFile.set(abs, list)
  }
  return {
    name: 'gateway-inject',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?')[0]
      let list = byFile.get(file)
      if (!list) {
        // vite 的 id 可能经过符号链接 realpath 化，两侧都归一再匹配
        try { list = byFile.get(fs.realpathSync(file)) } catch { return null }
      }
      if (!list) return null
      let out = code
      for (const { find, replace } of list) {
        const hits = out.split(find).length - 1
        if (hits !== 1) {
          throw new Error(
            `[gateway-inject] 锚点在 ${file} 命中 ${hits} 次（应为 1）：\n` +
            `${find.slice(0, 120)}\n上游源码已漂移，请更新 ui/patches.ts`,
          )
        }
        out = out.replace(find, () => replace)
      }
      return { code: out, map: null }
    },
  }
}