/**
 * state-storage.test.mjs — P2-5 结构化状态迁官方 storageDomain 通道单测。
 *
 * 覆盖面（假宿主 + 忠实官方运行时的假 facility）：
 *   ① spec/schema 契约：UNIT_NAME_RE 命名、版本、严格 parse（坏值抛错 = 官方
 *      invalid-record 损坏隔离口径）、global 标记拒 null。
 *   ② syncTable diff 语义：删缺席键 / put 变更键 / 未变更不重写。
 *   ③ storage 在场：旧自写文件一次性导入（global 标记置位、旧文件保留不删）、
 *      通道披露 stateStorage=storage。
 *   ④ 热改路径（upstream-set / module-off / mix-import + mix-upstream-set）落领域
 *      + 文件镜像；dispose drain 后重启（新空 logDir、同一介质）回读一致。
 *   ⑤ 服务缺席：完全回退自写文件（行为与迁移前一致）+ storageDomain 晚激活登记。
 *   ⑥ 损坏隔离：invalid-record / version-mismatch → 该领域降级文件通道，其余照常，
 *      文件基线仍生效（fail-open 不拒启）。
 *   ⑦ 晚激活 attach：导入当前内存态（最新值），此后保存走领域。
 *   ⑧ 无 logDir + storage：领域承担持久化，重启 reconcile。
 *
 * 假 facility 按 dsh-storage-domain 0.2.1-rc.5 lib/index.js 实核形状实现：
 * open 校验版本 + 逐记录 schema.parse（坏记录拒 invalid-record）、global null =
 * 从未写入哨兵回 initial、读面同步、写链串行、close drain 并释放名字。
 *
 * 运行：npm run build 后 `node --test tests/storage/state-storage.test.mjs`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { apply } from '../../dist/index.js'
import { saveUpstreamOverride, overridePath } from '../../dist/upstream/upstream-admin.js'
import { saveMixState, mixOverridePath } from '../../dist/mix/store.js'
import { saveModuleStates, loadModuleStates } from '../../dist/governance/modules.js'
import {
  UPSTREAMS_DOMAIN_SPEC, MIX_DOMAIN_SPEC, MODULES_DOMAIN_SPEC, MODULES_STATES_KEY,
  upstreamPatchSchema, mixUpstreamSchema, moduleStatesSchema, initMarkerSchema,
  isInitialized, markInitialized, syncTable,
} from '../../dist/governance/state-storage.js'

const delay = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, { attempts = 100 } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (await fn()) return true
    await delay(20)
  }
  return false
}

// ---------- 假 facility（忠实官方 DomainFacility 运行时契约） ----------

function fakeStorage() {
  const medium = new Map() // name -> { version, tables: { t: { k: v } }, global }
  const opened = new Set()
  const writes = []
  const facility = {
    async open(spec) {
      if (!/^[a-z][a-z0-9_]*$/.test(spec.name)) throw Object.assign(new Error('bad unit name'), { code: 'malformed-medium' })
      if (opened.has(spec.name)) throw Object.assign(new Error(`domain '${spec.name}' is already open`), { code: 'already-open' })
      let unit = medium.get(spec.name)
      if (unit !== undefined && unit.version !== spec.version) {
        throw Object.assign(new Error(`version-mismatch: ${spec.name}`), { code: 'version-mismatch' })
      }
      if (unit === undefined) {
        unit = { version: spec.version, tables: {}, global: null }
        medium.set(spec.name, unit)
      }
      const tables = new Map()
      for (const [t, ts] of Object.entries(spec.tables)) {
        const recs = new Map()
        for (const [k, raw] of Object.entries(unit.tables[t] ?? {})) {
          let parsed
          try { parsed = ts.valueSchema.parse(raw) } catch (cause) {
            throw Object.assign(new Error(`invalid record ${t}/${k}`), { code: 'invalid-record', detail: { table: t, key: k }, cause })
          }
          recs.set(k, parsed)
        }
        tables.set(t, recs)
      }
      let globalValue = spec.global === undefined ? undefined
        : unit.global === null ? spec.global.initial
        : spec.global.schema.parse(unit.global)
      opened.add(spec.name)
      let chain = Promise.resolve()
      let closing = false
      const enqueue = (job) => {
        if (closing) return Promise.reject(Object.assign(new Error('closed'), { code: 'closed' }))
        const r = chain.then(job)
        chain = r.then(() => {}, () => {})
        return r
      }
      return {
        name: spec.name,
        global: {
          get: () => globalValue,
          set: (value) => enqueue(async () => {
            unit.global = value
            globalValue = value
            writes.push({ domain: spec.name, op: 'setGlobal', value })
          }),
        },
        table(name) {
          const recs = tables.get(name)
          if (recs === undefined) throw new Error(`no table ${name}`)
          return {
            get: (k) => recs.get(k),
            entries: () => [...recs.entries()][Symbol.iterator](),
            keys: () => [...recs.keys()][Symbol.iterator](),
            get size() { return recs.size },
            put: (k, v) => enqueue(async () => {
              ;(unit.tables[name] ??= {})[k] = v
              recs.set(k, v)
              writes.push({ domain: spec.name, op: 'put', table: name, key: k, value: v })
            }),
            delete: (k) => enqueue(async () => {
              if (!recs.has(k)) return false
              delete unit.tables[name][k]
              recs.delete(k)
              writes.push({ domain: spec.name, op: 'delete', table: name, key: k })
              return true
            }),
          }
        },
        close: async () => { closing = true; await chain; opened.delete(spec.name) },
      }
    },
  }
  return { facility, medium, opened, writes }
}

// ---------- 假宿主（cordis 4 代理形态同款：get/effect/on/inject + provide 晚激活） ----------

function fakeHost(services = new Map()) {
  const cleanups = []
  const routes = new Map()
  const deferred = []
  const ctx = {
    effect(cb) { const r = cb(); if (typeof r === 'function') cleanups.push(r) },
    get: (name) => services.get(name),
    on: () => () => {},
    inject(deps, cb) { deferred.push({ deps, cb }) },
  }
  const provide = (name, svc) => {
    services.set(name, svc)
    for (let i = deferred.length - 1; i >= 0; i--) {
      if (deferred[i].deps.every((d) => services.has(d))) { const { cb } = deferred.splice(i, 1)[0]; cb() }
    }
  }
  return { cleanups, routes, deferred, services, provide, ctx }
}

const webServer = (routes) => ({
  register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) },
})

function fakeLlm() {
  const adapters = new Map()
  return {
    listProviders: () => [{ id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1' }] }],
    registerAdapter: (ids, adapter) => {
      for (const id of ids) adapters.set(id, adapter)
      return { replace: (next) => { for (const id of next) adapters.set(id, adapter) } }
    },
    stream: () => (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })(),
    __adapters: adapters,
  }
}

const TOKEN = 'storage-test-token'
const baseConfig = (dir) => ({
  port: 0,
  adminToken: TOKEN,
  ...(dir !== undefined ? { logDir: dir } : {}),
  upstreams: { main: { baseUrl: 'http://127.0.0.1:9', apiKeyEnv: 'AGENTOS_STORAGE_TEST_KEY' } },
})

async function status(host) {
  const handler = host.routes.get('/agentos/status')
  assert.ok(handler, 'status 路由已注册')
  const res = { headersSent: false, writeHead(s) { this.s = s }, end(b) { this.body = b } }
  await handler({ method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res)
  return { code: res.s, body: JSON.parse(res.body) }
}

function action(host, body) {
  const handler = host.routes.get('/agentos/tasks/action')
  assert.ok(handler, 'action 路由已注册')
  return new Promise((resolve, reject) => {
    const req = new EventEmitter()
    req.method = 'POST'
    req.url = '/agentos/tasks/action'
    req.headers = { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` }
    const res = { statusCode: 0, setHeader() {}, end(b) { try { resolve({ code: this.statusCode, body: JSON.parse(b) }) } catch (e) { reject(e) } } }
    handler(req, res).catch(reject)
    req.emit('data', Buffer.from(JSON.stringify(body)))
    req.emit('end')
  })
}

async function dispose(host) {
  for (const off of host.cleanups) await off().catch(() => {})
}

const mixEntry = (provider, over = {}) => ({
  provider, displayName: provider, baseUrl: null,
  models: [{ id: 'm1', name: 'M1' }], autoModel: null, concurrency: 4, enabled: true, ...over,
})

// ================= ① spec / schema 契约 =================

test('P2-5 spec：领域/表名匹配 UNIT_NAME_RE，版本为非负整数，global 带初始化标记', () => {
  for (const spec of [UPSTREAMS_DOMAIN_SPEC, MIX_DOMAIN_SPEC, MODULES_DOMAIN_SPEC]) {
    assert.match(spec.name, /^[a-z][a-z0-9_]*$/, `领域名 ${spec.name}`)
    assert.ok(Number.isInteger(spec.version) && spec.version >= 0)
    for (const t of Object.keys(spec.tables)) assert.match(t, /^[a-z][a-z0-9_]*$/, `表名 ${t}`)
    assert.ok(spec.global, 'global 标记 slot 在场')
    assert.equal(spec.global.initial.initialized, false)
    assert.throws(() => spec.global.schema.parse(null), 'global schema 拒 null（介质哨兵纪律）')
  }
  assert.deepEqual(
    [UPSTREAMS_DOMAIN_SPEC.name, MIX_DOMAIN_SPEC.name, MODULES_DOMAIN_SPEC.name],
    ['agentos_upstreams', 'agentos_mix', 'agentos_modules'],
  )
})

test('P2-5 schema：upstream patch 严格 parse（白名单 + 逐域校验，坏值抛错）', () => {
  assert.deepEqual(upstreamPatchSchema.parse({ baseUrl: 'https://x.example/v1' }), { baseUrl: 'https://x.example/v1' })
  assert.deepEqual(upstreamPatchSchema.parse({ apiKey: null }), { apiKey: null })
  assert.throws(() => upstreamPatchSchema.parse({ nope: 1 }), /unknown field/)
  assert.throws(() => upstreamPatchSchema.parse({ baseUrl: 'ftp://x' }))
  assert.throws(() => upstreamPatchSchema.parse(null))
})

test('P2-5 schema：mix 条目严格 parse（provider 必备；杂形拒收）', () => {
  const e = mixEntry('p1', { concurrency: 3 })
  assert.deepEqual(mixUpstreamSchema.parse(e), e)
  assert.throws(() => mixUpstreamSchema.parse({ displayName: 'x' }), /provider missing/)
  assert.throws(() => mixUpstreamSchema.parse([]))
})

test('P2-5 schema：模块态拒 null/未知键/非 boolean；缺键回缺省（前向兼容）', () => {
  assert.deepEqual(moduleStatesSchema.parse({ gateway: false }), { gateway: false, taskmgr: true, console: true, discipline: true, execmem: true })
  assert.throws(() => moduleStatesSchema.parse(null))
  assert.throws(() => moduleStatesSchema.parse({ gateway: 'yes' }), /invalid keys/)
  assert.throws(() => moduleStatesSchema.parse({ typo: true }), /invalid keys/)
  assert.throws(() => initMarkerSchema.parse(null))
  assert.deepEqual(initMarkerSchema.parse({ initialized: true, importedAt: 5 }), { initialized: true, importedAt: 5 })
})

// ================= ② syncTable diff + 标记往返 =================

test('P2-5 syncTable：删缺席键 / put 变更键 / 未变更不重写；标记往返一致', async () => {
  const store = fakeStorage()
  const d = await store.facility.open(UPSTREAMS_DOMAIN_SPEC)
  assert.equal(isInitialized(d), false, '未导入 = 标记未置位')
  const t = d.table('overrides')
  await t.put('a', { baseUrl: 'http://127.0.0.1:1' })
  await t.put('b', { baseUrl: 'http://127.0.0.1:2' })
  const before = store.writes.length
  await syncTable(t, new Map([['a', { baseUrl: 'http://127.0.0.1:1' }], ['c', { baseUrl: 'http://127.0.0.1:3' }]]))
  const ops = store.writes.slice(before)
  assert.deepEqual(ops.map((w) => `${w.op}:${w.key}`).sort(), ['delete:b', 'put:c'], 'a 未变更不重写')
  assert.deepEqual([...t.keys()].sort(), ['a', 'c'])
  await markInitialized(d)
  assert.equal(isInitialized(d), true)
  assert.equal(store.medium.get('agentos_upstreams').global.initialized, true, '标记已持久化')
  await d.close()
  // 重开（名字已释放）：标记与记录往返一致
  const d2 = await store.facility.open(UPSTREAMS_DOMAIN_SPEC)
  assert.equal(isInitialized(d2), true)
  assert.deepEqual(d2.table('overrides').get('c'), { baseUrl: 'http://127.0.0.1:3' })
  await d2.close()
})

// ================= ③ storage 在场：旧文件一次性导入 =================

test('P2-5 导入：storage 在场 + 旧自写文件 → 一次性导入领域，旧文件保留不删', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-storage-import-'))
  const store = fakeStorage()
  try {
    await saveUpstreamOverride(overridePath(dir), { main: { baseUrl: 'http://127.0.0.1:11' } })
    await saveMixState(mixOverridePath(dir), new Map([['p1', mixEntry('p1', { concurrency: 3 })]]))
    const modStore = loadModuleStates(join(dir, 'agentos-modules.json'))
    modStore.states.taskmgr = false
    assert.equal(saveModuleStates(modStore), true)

    const host = fakeHost(new Map([['storageDomain', store.facility]]))
    host.services.set('webServer', webServer(host.routes))
    apply(host.ctx, baseConfig(dir))
    const st = await status(host)
    assert.equal(st.code, 200)
    assert.deepEqual(st.body.stateStorage, { upstreams: 'storage', mix: 'storage', modules: 'storage' })
    // 领域介质 = 旧文件内容 + 初始化标记
    const u = store.medium.get('agentos_upstreams')
    assert.deepEqual(u.tables.overrides.main, { baseUrl: 'http://127.0.0.1:11' })
    assert.equal(u.global.initialized, true)
    assert.equal(store.medium.get('agentos_mix').tables.upstreams.p1.concurrency, 3)
    assert.equal(store.medium.get('agentos_modules').tables.states[MODULES_STATES_KEY].taskmgr, false)
    // 启动合并吃到文件基线（boot 闸：attach 落定后才起网关）
    assert.equal(st.body.gatewayConfig.upstreamDetails.find((x) => x.alias === 'main').baseUrl, 'http://127.0.0.1:11')
    assert.equal(st.body.modules.taskmgr, false)
    // 旧文件保留不删（保守口径）
    for (const f of ['agentos-upstreams.json', 'agentos-mix.json', 'agentos-modules.json']) {
      assert.ok(existsSync(join(dir, f)), `${f} 保留`)
    }
    await dispose(host)
    assert.equal(store.opened.size, 0, 'dispose 释放全部领域名字')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ================= ④ 热改落领域 + 镜像；重启回读一致 =================

test('P2-5 热改 + 重启：面板动作落领域与文件镜像，dispose 后新 logDir 回读一致', async () => {
  const dir1 = await mkdtemp(join(tmpdir(), 'agentos-storage-hot1-'))
  const dir2 = await mkdtemp(join(tmpdir(), 'agentos-storage-hot2-'))
  const store = fakeStorage()
  try {
    // ---- 第一阶段：空基线导入 + 三类热改 ----
    const host1 = fakeHost(new Map([['storageDomain', store.facility], ['llm', fakeLlm()]]))
    host1.services.set('webServer', webServer(host1.routes))
    apply(host1.ctx, baseConfig(dir1))
    assert.equal((await status(host1)).code, 200)

    const r1 = await action(host1, { action: 'upstream-set', key: 'main', value: { baseUrl: 'http://127.0.0.1:22' } })
    assert.equal(r1.body.ok, true, JSON.stringify(r1.body))
    const r2 = await action(host1, { action: 'module-off', key: 'taskmgr' })
    assert.equal(r2.body.ok, true)
    const r3 = await action(host1, { action: 'mix-import', key: '' })
    assert.equal(r3.body.ok, true, JSON.stringify(r3.body))
    const r4 = await action(host1, { action: 'mix-upstream-set', key: 'p1', value: { concurrency: 7 } })
    assert.equal(r4.body.ok, true, JSON.stringify(r4.body))

    // 领域介质已落权威值（upstream/mix 是 await 持久化；modules 写链异步 → 轮询）
    assert.equal(store.medium.get('agentos_upstreams').tables.overrides.main.baseUrl, 'http://127.0.0.1:22')
    assert.equal(store.medium.get('agentos_mix').tables.upstreams.p1.concurrency, 7)
    assert.ok(await until(() => store.medium.get('agentos_modules')?.tables.states?.[MODULES_STATES_KEY]?.taskmgr === false), 'modules 写链落盘')
    // 文件镜像保鲜（回退通道读到的是现值）
    assert.equal(JSON.parse(await readFile(join(dir1, 'agentos-upstreams.json'), 'utf8')).upstreams.main.baseUrl, 'http://127.0.0.1:22')
    assert.equal(JSON.parse(await readFile(join(dir1, 'agentos-mix.json'), 'utf8')).upstreams.p1.concurrency, 7)
    assert.equal(JSON.parse(await readFile(join(dir1, 'agentos-modules.json'), 'utf8')).modules.taskmgr, false)
    await dispose(host1)
    assert.equal(store.opened.size, 0)

    // ---- 第二阶段：同一介质 + 全新空 logDir（旧文件不在场）→ 领域权威 reconcile ----
    const host2 = fakeHost(new Map([['storageDomain', store.facility], ['llm', fakeLlm()]]))
    host2.services.set('webServer', webServer(host2.routes))
    apply(host2.ctx, baseConfig(dir2))
    const st2 = await status(host2)
    assert.equal(st2.code, 200)
    assert.deepEqual(st2.body.stateStorage, { upstreams: 'storage', mix: 'storage', modules: 'storage' })
    assert.equal(st2.body.modules.taskmgr, false, '模块关态跨重启（领域权威）')
    assert.equal(st2.body.gatewayConfig.upstreamDetails.find((x) => x.alias === 'main').baseUrl, 'http://127.0.0.1:22', '覆盖 patch 跨重启')
    assert.equal(st2.body.gatewayConfig.mix.upstreams.find((x) => x.provider === 'p1').concurrency, 7, '混合上游决策跨重启')
    await dispose(host2)
  } finally {
    await rm(dir1, { recursive: true, force: true })
    await rm(dir2, { recursive: true, force: true })
  }
})

// ================= ⑤ 服务缺席：完全回退自写文件 =================

test('P2-5 缺席：无 storageDomain → 自写文件原样 + 晚激活注入登记', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-storage-absent-'))
  try {
    const host = fakeHost()
    host.services.set('webServer', webServer(host.routes))
    apply(host.ctx, baseConfig(dir))
    const st = await status(host)
    assert.equal(st.code, 200)
    assert.deepEqual(st.body.stateStorage, { upstreams: 'file', mix: 'file', modules: 'file' })
    assert.ok(host.deferred.some((i) => i.deps[0] === 'storageDomain'), 'storageDomain 晚激活注入已登记')
    const r = await action(host, { action: 'module-off', key: 'console' })
    assert.equal(r.body.ok, true)
    assert.equal(JSON.parse(await readFile(join(dir, 'agentos-modules.json'), 'utf8')).modules.console, false, '缺席 = 自写文件落盘（迁移前行为）')
    const r2 = await action(host, { action: 'upstream-set', key: 'main', value: { baseUrl: 'http://127.0.0.1:33' } })
    assert.equal(r2.body.ok, true)
    assert.equal(JSON.parse(await readFile(join(dir, 'agentos-upstreams.json'), 'utf8')).upstreams.main.baseUrl, 'http://127.0.0.1:33')
    await dispose(host)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ================= ⑥ 损坏隔离：逐领域降级，不拒启 =================

test('P2-5 损坏隔离：invalid-record → 该领域回退文件通道，其余领域照常', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-storage-corrupt-'))
  const store = fakeStorage()
  try {
    // 介质预置坏记录（绕过 schema 直写介质 = 盘上损坏形态）+ 已初始化标记
    store.medium.set('agentos_upstreams', {
      version: 1,
      tables: { overrides: { main: { baseUrl: 123 } } },
      global: { initialized: true, importedAt: 1 },
    })
    await saveUpstreamOverride(overridePath(dir), { main: { baseUrl: 'http://127.0.0.1:44' } })
    const host = fakeHost(new Map([['storageDomain', store.facility]]))
    host.services.set('webServer', webServer(host.routes))
    apply(host.ctx, baseConfig(dir))
    const st = await status(host)
    assert.equal(st.code, 200, '损坏不拒启（fail-open）')
    assert.equal(st.body.stateStorage.upstreams, 'file', '坏领域降级文件通道')
    assert.equal(st.body.stateStorage.mix, 'storage', '其余领域照常（单元隔离）')
    assert.equal(st.body.stateStorage.modules, 'storage')
    assert.equal(st.body.gatewayConfig.upstreamDetails.find((x) => x.alias === 'main').baseUrl, 'http://127.0.0.1:44', '文件基线仍生效')
    // 降级后的热改走自写文件
    const r = await action(host, { action: 'upstream-set', key: 'main', value: { baseUrl: 'http://127.0.0.1:55' } })
    assert.equal(r.body.ok, true)
    assert.equal(JSON.parse(await readFile(join(dir, 'agentos-upstreams.json'), 'utf8')).upstreams.main.baseUrl, 'http://127.0.0.1:55')
    await dispose(host)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P2-5 损坏隔离：version-mismatch → 该领域回退文件通道', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-storage-version-'))
  const store = fakeStorage()
  try {
    store.medium.set('agentos_mix', { version: 99, tables: {}, global: null })
    const host = fakeHost(new Map([['storageDomain', store.facility]]))
    host.services.set('webServer', webServer(host.routes))
    apply(host.ctx, baseConfig(dir))
    const st = await status(host)
    assert.equal(st.code, 200)
    assert.equal(st.body.stateStorage.mix, 'file', '版本不匹配降级')
    assert.equal(st.body.stateStorage.upstreams, 'storage')
    await dispose(host)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ================= ⑦ 晚激活 attach =================

test('P2-5 晚激活：storageDomain 晚到 → 导入当前内存态，此后保存走领域', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-storage-late-'))
  const store = fakeStorage()
  try {
    const host = fakeHost()
    host.services.set('webServer', webServer(host.routes))
    apply(host.ctx, baseConfig(dir))
    assert.equal((await status(host)).code, 200)
    // 缺席期热改（文件通道）
    const r = await action(host, { action: 'upstream-set', key: 'main', value: { baseUrl: 'http://127.0.0.1:66' } })
    assert.equal(r.body.ok, true)
    // 服务晚到 → inject 回调触发 attach（导入当前内存态 = 最新值）
    host.provide('storageDomain', store.facility)
    assert.ok(await until(() => store.medium.get('agentos_upstreams')?.global?.initialized === true), '晚到 attach 完成导入')
    assert.equal(store.medium.get('agentos_upstreams').tables.overrides.main.baseUrl, 'http://127.0.0.1:66', '导入的是热改后的现值')
    const st = await status(host)
    assert.equal(st.body.stateStorage.upstreams, 'storage')
    // 此后保存走领域
    const r2 = await action(host, { action: 'upstream-set', key: 'main', value: { baseUrl: 'http://127.0.0.1:77' } })
    assert.equal(r2.body.ok, true)
    assert.equal(store.medium.get('agentos_upstreams').tables.overrides.main.baseUrl, 'http://127.0.0.1:77')
    await dispose(host)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ================= ⑧ 无 logDir + storage =================

test('P2-5 无 logDir：storage 承担持久化，重启 reconcile（文件镜像静默缺席）', async () => {
  const store = fakeStorage()
  const host1 = fakeHost(new Map([['storageDomain', store.facility]]))
  host1.services.set('webServer', webServer(host1.routes))
  apply(host1.ctx, baseConfig(undefined))
  assert.equal((await status(host1)).code, 200)
  const r = await action(host1, { action: 'module-off', key: 'console' })
  assert.equal(r.body.ok, true, '无 logDir 切换仍 ok（storage 持久化）')
  assert.ok(await until(() => store.medium.get('agentos_modules')?.tables.states?.[MODULES_STATES_KEY]?.console === false))
  await dispose(host1)

  const host2 = fakeHost(new Map([['storageDomain', store.facility]]))
  host2.services.set('webServer', webServer(host2.routes))
  apply(host2.ctx, baseConfig(undefined))
  const st2 = await status(host2)
  assert.equal(st2.code, 200)
  assert.equal(st2.body.modules.console, false, '无 logDir 跨重启回读（领域权威）')
  await dispose(host2)
})