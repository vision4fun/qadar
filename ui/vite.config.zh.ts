// 汉化版构建配置（不含网关补丁）：包装 radar/web 官方 vite.config.ts，
// 只注入 l10n 脚本，radar 仓库零修改。
// 用法: cd radar/web && npx vite build --config ../../ui/vite.config.zh.ts
import path from 'path'
import { fileURLToPath } from 'node:url'
import { mergeConfig } from 'vite'
import base from '../radar/web/vite.config'
import { l10nInject } from './vite-plugin-l10n'

const here = path.dirname(fileURLToPath(import.meta.url))

export default mergeConfig(base, {
  plugins: [l10nInject(path.resolve(here, '../l10n'))],
})