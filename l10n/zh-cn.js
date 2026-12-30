// Radar 汉化运行时：词典驱动的 DOM 文本替换。
// 由 vite.config.zh.ts 在构建期注入 index.html，不修改任何上游源码。
// 护栏：跳过编辑器/终端/日志/代码块/输入框，只做整句精确匹配，
// 不碰资源原文（YAML、kubectl 输出、日志行、资源名数据值）。
(function () {
  'use strict'

  // 语言偏好：默认中文（汉化构建），顶栏按钮可切回英文。
  // 切换 = 写 localStorage + 整页刷新：文本节点已被替换，刷新是最可靠
  // 的“还原英文”方式；英文模式下运行时只挂按钮、不做任何翻译。
  var LANG_KEY = 'radar-lang'
  function readLang() {
    try { return localStorage.getItem(LANG_KEY) === 'en' ? 'en' : 'zh' } catch (e) { return 'zh' }
  }
  var lang = readLang()
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'

  var dict = window.__RADAR_ZH_DICT || {}
  // 带计数/变量的短语：[正则源, 替换串]，精确匹配未命中时尝试。
  var patterns = (window.__RADAR_ZH_PATTERNS || []).map(function (p) {
    return [new RegExp(p[0]), p[1]]
  })

  // 日志查看器根节点带内联 monospace 字体（LogCore），一并跳过。
  var SKIP_SELECTOR = [
    'script', 'style', 'noscript', 'template',
    'input', 'textarea', 'select',
    'pre', 'code', 'kbd', 'samp',
    '.monaco-editor', '.xterm',
    '[contenteditable="true"]', '[contenteditable=""]',
    '[data-no-translate]',
    '[style*="monospace" i]',
  ].join(',')

  // 属性（placeholder/aria-label/title）护栏：输入框的 value 不是文本节点，
  // 其 placeholder 恰恰需要翻译，故属性通道不跳过 input/textarea。
  // title 为原生 tooltip（如拓扑控制栏 Policies/Fleet 按钮），整句精确匹配同样安全。
  var ATTR_SKIP_SELECTOR = [
    'script', 'style',
    '.monaco-editor', '.xterm',
    '[data-no-translate]',
    '[style*="monospace" i]',
  ].join(',')

  // 未命中词条收集（辅助扩充词典）：控制台执行 __radarZhMissing() 查看。
  var missing = new Set()
  var MISSING_CAP = 5000

  function shouldSkip(el) {
    // option 的文本是展示文案（value 才是提交值），放行翻译；
    // select 本体仍在跳过名单，避免误伤其他结构。
    if (el && el.tagName === 'OPTION') return false
    return !el || el.closest(SKIP_SELECTOR) !== null
  }

  // 整句查找：精确词典 → 复合分段 → 正则模式。
  // 替换串中的 $Tn 表示“对第 n 个捕获组再做一次查找”（用于内嵌的计数/时长，
  // 如 “Affects 3 pods” → “影响 3 个 Pod”）；$n 仍为原样回填。
  // 复合分段：以 ' · '、换行、'; '、'. ' 连接的长文本（问题页 meta 行、
  // tooltip 多句等）逐段查找，至少一段命中才改写，未命中的段保持原文。
  // 分段先于模式：避免贪婪 (.+) 把多句长文本吞进单句模式。
  function lookup(key, depth) {
    depth = depth || 0
    if (!key || depth > 4) return null
    var zh = dict[key]
    if (zh) return zh
    if (/ · |\n|; |\. /.test(key)) {
      var parts = key.split(/( · |\n|; |\. )/)
      var changed = false
      for (var j = 0; j < parts.length; j++) {
        if (j % 2 === 1) {
          // 分隔符汉化（· 保留，中文排版同样使用）
          if (parts[j] === '; ') parts[j] = '；'
          else if (parts[j] === '. ') parts[j] = '。'
          continue
        }
        var seg = parts[j].trim()
        if (!seg) continue
        var sz = lookup(seg, depth + 1)
        if (sz && sz !== seg) {
          // 按位置整段替换，避免子串误替换
          var at = parts[j].indexOf(seg)
          parts[j] = parts[j].slice(0, at) + sz + parts[j].slice(at + seg.length)
          changed = true
          // 译文自带句末标点时吸收原分隔符，避免出现“。。”
          var sep = parts[j + 1]
          if (sep === '. ' && /。$/.test(sz)) parts[j + 1] = ''
          else if (sep === '; ' && /；$/.test(sz)) parts[j + 1] = ''
        }
      }
      if (changed) return parts.join('')
    }
    for (var i = 0; i < patterns.length; i++) {
      if (patterns[i][0].test(key)) {
        var repl = patterns[i][1]
        var out = key.replace(patterns[i][0], function () {
          var groups = Array.prototype.slice.call(arguments, 1, arguments.length - 2)
          return repl.replace(/\$(T?)(\d+)/g, function (m, t, n) {
            var g = groups[+n - 1]
            if (g == null) return ''
            if (!t) return g
            return lookup(g.trim(), depth + 1) || g
          })
        })
        if (out !== key) return out
      }
    }
    return null
  }

  function translateText(node) {
    var parent = node.parentElement
    if (shouldSkip(parent)) return
    var raw = node.textContent
    if (!raw) return
    var key = raw.trim()
    if (!key) return
    var zh = lookup(key)
    if (zh && zh !== key) {
      node.textContent = raw.replace(key, zh)
      return
    }
    // 记录疑似未翻译的英文短语（两个及以上单词、纯 ASCII 字母开头）
    if (!zh && missing.size < MISSING_CAP && /^[A-Za-z][A-Za-z0-9 '&/.-]* [A-Za-z]/.test(key) && key.length <= 80) {
      missing.add(key)
    }
  }

  function translateAttributes(el) {
    if (!el || el.closest(ATTR_SKIP_SELECTOR) !== null) return
    var attrs = ['placeholder', 'aria-label', 'title']
    for (var i = 0; i < attrs.length; i++) {
      var name = attrs[i]
      var val = el.getAttribute && el.getAttribute(name)
      if (!val) continue
      // 带变量的动态 aria-label（如“Open project team-a”）同样走模式通道。
      var zh = lookup(val)
      if (zh && zh !== val) el.setAttribute(name, zh)
    }
  }

  function walk(root) {
    if (!root) return
    if (root.nodeType === Node.TEXT_NODE) {
      translateText(root)
      return
    }
    if (root.nodeType !== Node.ELEMENT_NODE || shouldSkip(root)) return
    translateAttributes(root)
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
    var n
    while ((n = walker.nextNode())) {
      if (n.nodeType === Node.TEXT_NODE) translateText(n)
      else translateAttributes(n)
    }
  }

  function start() {
    walk(document.body)
    new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var m = muts[i]
        if (m.type === 'childList') {
          for (var j = 0; j < m.addedNodes.length; j++) walk(m.addedNodes[j])
        } else if (m.type === 'characterData') {
          translateText(m.target)
        } else if (m.type === 'attributes') {
          translateAttributes(m.target)
        }
      }
    }).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['placeholder', 'aria-label', 'title'],
    })
  }

  window.__radarZhMissing = function () {
    return Array.from(missing).sort()
  }

  // ── 顶栏语言切换按钮 ──────────────────────────────────────────
  // 直接 DOM 注入（与汉化层同属运行时，不进 React 树、不加源码补丁）：
  // 挂到 header 右侧控件区末尾；header 尚未渲染时返回 false 继续等。
  function mountToggle() {
    if (document.getElementById('radar-lang-toggle')) return true
    var header = document.querySelector('header')
    if (!header) return false
    var btn = document.createElement('button')
    btn.id = 'radar-lang-toggle'
    btn.type = 'button'
    btn.setAttribute('data-no-translate', '')
    btn.textContent = lang === 'zh' ? 'EN' : '中文'
    btn.title = lang === 'zh' ? 'Switch to English' : '切换为中文'
    btn.setAttribute('aria-label', btn.title)
    // 与顶栏图标按钮（Bug/终端）同款：bg-theme-elevated + hover:bg-theme-hover。
    // 注意取 variables.css 的 --bg-*/--text-* 原始变量（light-dark() 随主题切换）；
    // --color-theme-* 是 Tailwind @theme inline token，不落 CSS 变量，引用只会吃到 fallback。
    var REST_BG = 'var(--bg-elevated,#142238)'
    var REST_FG = 'var(--text-secondary,#D8DAE0)'
    btn.style.cssText =
      'padding:6px 8px;font-size:11px;line-height:16px;border-radius:6px;' +
      'border:none;background:' + REST_BG + ';color:' + REST_FG + ';' +
      'cursor:pointer;flex-shrink:0;transition:background-color .15s,color .15s;'
    btn.addEventListener('mouseenter', function () {
      btn.style.background = 'var(--bg-hover,#1F2F4A)'
      btn.style.color = 'var(--text-primary,#F5F6F8)'
    })
    btn.addEventListener('mouseleave', function () {
      btn.style.background = REST_BG
      btn.style.color = REST_FG
    })
    var controls = header.lastElementChild
    if (controls && controls.tagName === 'DIV') {
      controls.appendChild(btn)
    } else {
      // header 结构异常时的保底：右上角固定定位。
      btn.style.position = 'fixed'
      btn.style.top = '10px'
      btn.style.right = '12px'
      btn.style.zIndex = '60'
      btn.style.background = 'var(--bg-base,#050B14)'
      document.body.appendChild(btn)
    }
    btn.addEventListener('click', function () {
      try { localStorage.setItem(LANG_KEY, lang === 'zh' ? 'en' : 'zh') } catch (e) { /* 隐私模式等场景忽略 */ }
      location.reload()
    })
    return true
  }

  function startToggle() {
    if (mountToggle()) return
    // React 尚未渲染出 header：等它出现再挂，挂上即停。
    var mo = new MutationObserver(function () {
      if (mountToggle()) mo.disconnect()
    })
    mo.observe(document.body, { childList: true, subtree: true })
  }

  function boot() {
    startToggle()
    if (lang !== 'en') start()
  }

  if (document.body) boot()
  else document.addEventListener('DOMContentLoaded', boot)
})()