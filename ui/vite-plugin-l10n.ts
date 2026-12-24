// vite 插件：汉化注入（原 web/vite.config.zh.ts 的能力，l10n 资源移到
// 仓库根目录 l10n/ 后由本插件负责注入 script 标签并在构建/开发期提供文件）。
// 产物 dist/l10n/* 随 make embed 进入二进制，服务端 frontendHandler 会把
// index.html 里的 src 重写为带 basePath 的绝对路径，子路径部署天然可用。
import fs from 'node:fs'
import path from 'node:path'
import type { Plugin, ViteDevServer } from 'vite'

export function l10nInject(l10nDir: string): Plugin {
  let outDir = ''
  let isBuild = false
  return {
    name: 'zh-cn-inject',
    configResolved(cfg) {
      isBuild = cfg.command === 'build'
      outDir = path.resolve(cfg.root, cfg.build.outDir)
    },
    transformIndexHtml() {
      return [
        { tag: 'script', attrs: { src: '/l10n/zh-cn.dict.js' }, injectTo: 'head' },
        { tag: 'script', attrs: { src: '/l10n/zh-cn.js', defer: true }, injectTo: 'head' },
      ]
    },
    configureServer(server: ViteDevServer) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? '').split('?')[0]
        if (!url.startsWith('/l10n/')) return next()
        const file = path.join(l10nDir, path.basename(url))
        if (!fs.existsSync(file)) return next()
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
        res.end(fs.readFileSync(file))
      })
    },
    closeBundle() {
      if (!isBuild) return
      fs.cpSync(l10nDir, path.join(outDir, 'l10n'), { recursive: true })
    },
  }
}