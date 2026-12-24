// 网关组件的 vitest 配置：复用 radar/web 的 vite 配置（别名/插件），
// 只跑迁出到本目录的组件测试。挂 gatewayInject 使上游源码在测试里
// 也带上补丁（芯片/列头不译等回归断言的是打补丁后的行为），
// 顺带每次跑测试都校验补丁锚点未漂移。
// 用法: cd radar/web && npx vitest run --config ../../ui/vitest.config.gateway.ts
import path from 'path'
import { fileURLToPath } from 'node:url'
import { mergeConfig } from 'vitest/config'
import base from '../radar/web/vite.config'
import { gatewayInject } from './vite-plugin-gateway'

const here = path.dirname(fileURLToPath(import.meta.url))
const radarRoot = path.resolve(here, '../radar')

export default mergeConfig(base, {
  plugins: [gatewayInject(radarRoot)],
  resolve: {
    alias: {
      '@gw': here,
      '@radar-web': path.resolve(radarRoot, 'web/src'),
    },
  },
  test: {
    include: [path.resolve(here, '*.test.{ts,tsx}')],
  },
})