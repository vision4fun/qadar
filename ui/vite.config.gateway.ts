// 网关版前端构建配置：包装 radar/web 的官方 vite.config.ts，
// 构建期注入网关补丁（patches.ts）与汉化脚本，radar 仓库零修改。
// 用法: cd radar/web && npx vite build --config ../../ui/vite.config.gateway.ts
//       npx vite --config ../../ui/vite.config.gateway.ts   (开发模式同样生效)
// 开发模式直连网关热更新：HTML/资产走 vite，登录与 API 反代到网关，
// 网关需 PUBLIC_URL=http://localhost:9273 启动（见 docs/multicluster.md）。
import path from 'path'
import { fileURLToPath } from 'node:url'
import { mergeConfig } from 'vite'
import type { Plugin } from 'vite'
import base from '../radar/web/vite.config'
import { gatewayInject } from './vite-plugin-gateway'
import { brandPatches, hideCommunityPatches } from './patches'
import { l10nInject } from './vite-plugin-l10n'

const here = path.dirname(fileURLToPath(import.meta.url))
const radarRoot = path.resolve(here, '../radar')

// 隐藏上游社区/推广入口（侧边栏更新动态/社区、GitHub star、报告页
// Ask in Slack / Report Bug）。build.sh 默认置 1；显式置 0 还原上游行为。
const hideCommunity = process.env.RADAR_HIDE_COMMUNITY === '1'

// dev 代理目标：网关监听端口（与根目录 run.sh 的 PORT 同义）。
const gatewayTarget = `http://localhost:${process.env.GATEWAY_PORT || '9290'}`

// 独立前端按当前 URL 选择集群 API，生产静态资源由网关统一托管。
const assetBase = '/radar-gateway-ui'
const gatewayRuntimeConfig = (production: boolean): Plugin => ({
  name: 'gateway-runtime-config',
  transformIndexHtml() {
    return [
      {
        tag: 'script',
        injectTo: 'head-prepend',
        children: `(function(){var m=location.pathname.match(/^\\/c\\/[a-z0-9][a-z0-9-]{0,62}(?=\\/|$)/);if(m)window.__RADAR_RUNTIME_CONFIG__={basePath:m[0],apiBase:m[0]+'/api'${production ? `,assetBase:${JSON.stringify(assetBase)}` : ''}};})();`,
      },
    ]
  },
})

export default ({ command }: { command: 'serve' | 'build' }) => mergeConfig(base, {
  base: command === 'build' ? `${assetBase}/` : './',
  plugins: [gatewayInject(radarRoot, [...brandPatches, ...(hideCommunity ? hideCommunityPatches : [])]), l10nInject(path.resolve(here, '../l10n')), gatewayRuntimeConfig(command === 'build')],
  resolve: {
    alias: {
      // 补丁注入的 import 与被移出的组件都走这两个别名，避免相对路径依赖布局
      '@gw': here,
      '@radar-web': path.resolve(radarRoot, 'web/src'),
    },
  },
  server: {
    proxy: {
      // 登录三件套与网关管理 API（/api/clusters、/api/admins*）进网关。
      // changeOrigin 必须关：网关同源校验比对 Origin 与请求 Host，且网关
      // 转发子进程时保留原 Host，子进程的 Origin 写检查也要看到 9273。
      '/auth': { target: gatewayTarget, changeOrigin: false },
      '/api': { target: gatewayTarget, changeOrigin: false, ws: true },
      '^/clusters(\\?|$)': { target: gatewayTarget, changeOrigin: false },
      // 集群实例的 API/登录弹跳（SSE/WS 同路）。HTML 导航不代理——
      // 留给 vite 的 SPA fallback 出 dev index.html，热更新才成立。
      '^/c/[^/]+/(api|auth|health|mcp)(/|\\?|$)': { target: gatewayTarget, changeOrigin: false, ws: true },
      // 登录落地：网关 "/" 消费 radar_mc_return 后 302 回 /c/<name>/。
      '^/(index\\.html)?(\\?.*)?$': { target: gatewayTarget, changeOrigin: false },
    },
  },
})