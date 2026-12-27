/**
 * tests/compat/client-metadata.test.mjs — P2-3（dsh 0.2.2-rc.2 前向兼容）客户端
 * bundle 元数据双兼容机检。
 *
 * 官方依据（kb/extra/upgrade-guide/v0.2.2-rc.2/client-module-metadata）：
 *   - 注册可带 meta（与 id/factory/chunk 同级）；meta.stylesheets = 按包内样式表
 *     路径键控的记录，描述符 { text(context) }，context.asset() 解析载体资源 URL；
 *   - 旧 loader 忽略 meta（新 preset bundle 可在旧版加载、只是不带样式）；
 *   - 新 loader renderer 按声明安装样式（style[data-plugin][data-path]，不再带
 *     data-plugin-css）；旧 preset bundle 的 factory 自注入 <style data-plugin>
 *     仍被容忍（Modules 不再移除）；
 *   - 注册时不得求值 metadata；meta 不进 factory 返回的业务 exports。
 *
 * 本 bundle 双兼容方案：CSS/injectCss 提升到 IIFE 注册作用域；注册带
 * meta.stylesheets（text 返回内联 CSS，无 url() 引用）；injectCss 检测到
 * renderer 已安装节点（data-path）即让位，否则照旧自注入（0.2.1 零行为变化）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const loaderCalls = []
globalThis.window = { __ModuleLoader__: { load: (def) => loaderCalls.push(def) } }
await import('../../lib/client.js')

const STYLE_KEY = 'lib/taskmgr.module.css'

/** fake react（require 白名单断言用）。 */
function fakeRequire(spec) {
  if (spec === 'react') return { createElement: (...a) => ({ $$fake: true, tag: a[0], props: a[1] }) }
  throw new Error('unexpected require: ' + spec)
}

/** fake slots ctx（apply 最小挂点；缺 effect → 直跑）。 */
function fakeCtx() {
  return { slots: { inject: () => {}, register: () => {} } }
}

/** fake document：rendererInstalled 模拟新 loader renderer 已按 meta 安装样式。 */
function fakeDocument(rendererInstalled) {
  const appended = []
  const injected = []
  return {
    appended,
    head: { appendChild: (tag) => { appended.push(tag); injected.push(tag) } },
    createElement: (name) => ({ tagName: name, dataset: {}, textContent: '' }),
    querySelector: (sel) => {
      if (sel.includes('[data-path]')) return rendererInstalled ? { dataset: { plugin: 'dsh-plugin-agentos', path: STYLE_KEY } } : null
      if (sel.startsWith('style[data-plugin-css=')) return injected[0] ?? null
      return null
    },
  }
}

test('P2-3 注册形状：恰一次 load、id/factory 旧契约不变、meta 与 id/factory 同级', () => {
  assert.equal(loaderCalls.length, 1)
  const def = loaderCalls[0]
  assert.equal(def.id, 'dsh-plugin-agentos')
  assert.equal(typeof def.factory, 'function')
  assert.equal(typeof def.meta, 'object')
  assert.ok(def.meta !== null)
  assert.deepEqual(Object.keys(def.meta), ['stylesheets'])
})

test('P2-3 meta.stylesheets：键 = 包内逻辑路径，描述符 text 惰性返回完整内联 CSS', () => {
  const sheets = loaderCalls[0].meta.stylesheets
  assert.deepEqual(Object.keys(sheets), [STYLE_KEY])
  const desc = sheets[STYLE_KEY]
  assert.equal(typeof desc.text, 'function')
  // text(context) 签名容忍缺参（本 CSS 无 url() 引用，不需 context.asset()）。
  const css = desc.text()
  assert.equal(typeof css, 'string')
  assert.ok(css.startsWith('.agtm-panel{'), 'CSS 文本完整（首条规则在位）')
  assert.ok(css.includes('.agtm-arrow{'), 'CSS 文本完整（末条规则在位）')
  assert.ok(!css.includes('url('), '内联 CSS 无 url() 引用（无需 asset 解析）')
  // 幂等：多次求值同一文本。
  assert.equal(desc.text(), css)
})

test('P2-3 factory 业务 exports 不带 meta（官方迁移条款 1）；require 白名单仍 react', () => {
  const seen = []
  const mod = loaderCalls[0].factory((spec) => { seen.push(spec); return fakeRequire(spec) })
  assert.deepEqual(seen, ['react'])
  assert.equal(typeof mod.apply, 'function')
  assert.deepEqual(mod.inject, ['slots', 'sidebarRightTabs', 'sidebarRight', 'uiWorkspace'])
  assert.ok(mod.__internals)
  assert.ok(!('meta' in mod), 'meta 不得进业务 exports')
  assert.ok(!('__$dsh_client_module_manifest' in mod), '静态库 manifest 键不属于插件 bundle 契约')
})

test('P2-3 旧 loader（无 renderer 节点）：apply 照旧自注入 style[data-plugin][data-plugin-css]，文本 = meta.text', () => {
  const mod = loaderCalls[0].factory(fakeRequire)
  const doc = fakeDocument(false)
  globalThis.document = doc
  try {
    mod.apply(fakeCtx())
    assert.equal(doc.appended.length, 1, '旧 loader 自注入恰一个样式节点')
    const tag = doc.appended[0]
    assert.equal(tag.dataset.plugin, 'dsh-plugin-agentos')
    assert.equal(tag.dataset.pluginCss, 'dsh-plugin-agentos/taskmgr.module.css')
    assert.equal(tag.textContent, loaderCalls[0].meta.stylesheets[STYLE_KEY].text())
    // 幂等：二次 apply 不重复注入。
    mod.apply(fakeCtx())
    assert.equal(doc.appended.length, 1)
  } finally {
    delete globalThis.document
  }
})

test('P2-3 新 loader（renderer 已按 meta 安装 data-path 节点）：apply 让位不自注入（避免重复样式）', () => {
  const mod = loaderCalls[0].factory(fakeRequire)
  const doc = fakeDocument(true)
  globalThis.document = doc
  try {
    mod.apply(fakeCtx())
    assert.equal(doc.appended.length, 0, 'renderer 节点在场 ⇒ 不自注入')
  } finally {
    delete globalThis.document
  }
})

test('P2-3 无 document（Node/桩环境）：apply 不炸（防御式原行为保持）', () => {
  const mod = loaderCalls[0].factory(fakeRequire)
  assert.equal(typeof globalThis.document, 'undefined')
  assert.doesNotThrow(() => mod.apply(fakeCtx()))
})