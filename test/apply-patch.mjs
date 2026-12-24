/*
 * @description apply_patch 记录路径的离线自检（假 ctx + 一次性 DSH_HOME）：断言多文件补丁的
 *              新建 / 修改 / 删除 / 空改动 / 重复写入五种情形按预期入记录，且 +N/−N 与状态准确。
 *              跑法：node test/apply-patch.mjs
 * @author chenzhenyao
 * @date 2026-12-14
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 状态根指向一次性目录：绝不碰真实的 $DSH_HOME/diff-review
const home = mkdtempSync(join(tmpdir(), 'drv-apply-patch-'))
const work = join(home, 'work')
process.env.DSH_HOME = home
const { apply } = await import('../lib/index.js')

const SID = 'selftest'
const listeners = new Map()
const routes = new Map()
const session = {
  id: SID,
  header: { cwd: work },
  snapshotEvents: () => [{ type: 'turn/start', data: { turn: 3 } }]
}
const agent = { id: SID, session }
const ctx = {
  on(event, fn) {
    const list = listeners.get(event) || []
    list.push(fn)
    listeners.set(event, list)
  },
  effect(fn) {
    const dispose = fn()
    return () => { if (typeof dispose === 'function') { dispose() } }
  },
  get() { return null },
  inject(services, cb) { cb(ctx) },
  webServer: {
    register(route) {
      routes.set(route.path, route)
      return () => {}
    }
  },
  agents: {
    get(id) { return id === SID ? agent : null },
    store: { get(id) { return id === SID ? { agent, owner: undefined } : undefined } }
  }
}
apply(ctx)

const onResult = (listeners.get('tools/result') || [])[0]
assert.equal(typeof onResult, 'function', 'tools/result 监听器已注册')
assert.ok(routes.has('/diff-review/summary'), '/diff-review/summary 路由已注册')

/** 触发一次 apply_patch 结果（每个 change 一条 operation，与真实载荷同形） */
function emitPatch(changes) {
  const operations = changes.map((change, index) => ({
    index,
    kind: 'update',
    path: change.path,
    patchLine: index * 3 + 1,
    status: 'completed',
    changes: [change]
  }))
  onResult(
    { tool: 'apply_patch', callId: 'call-' + Math.random(), agent }, 
    { isError: false, value: { phase: 'commit', cancelled: false, affectedPaths: changes.map((c) => c.path), operations } }
  )
}

/** 读一次 /diff-review/summary 载荷（路由 handler 直接调用，不经鉴权层） */
function summary() {
  let body = ''
  const res = { statusCode: 0, setHeader() {}, end(text) { body = text } }
  routes.get('/diff-review/summary').handler({ url: '/diff-review/summary?session=' + SID }, res)
  return JSON.parse(body)
}

/** 按文件名取列表项（path 是绝对路径） */
function item(name) {
  return summary().files.find((f) => f.absPath === join(work, name))
}

const NEW = join(work, 'new.js')
const MOD = join(work, 'mod.js')
const DEL = join(work, 'del.js')
const SAME = join(work, 'same.js')
mkdirSync(work, { recursive: true })
writeFileSync(NEW, 'a\nb\n')
writeFileSync(MOD, 'x\nY\nz\n')
writeFileSync(SAME, 'same\n')

// 1) 新建：before === null，整份内容算新增
emitPatch([{ path: NEW, before: null, after: 'a\nb\n' }])
const created = item('new.js')
assert.ok(created, '新文件入了记录')
assert.equal(created.ops, 1)
// splitLines 把结尾换行算成末尾空行（与 write 的 content 口径一致）：'a\nb\n' → 3 行
assert.equal(created.added, 3)
assert.equal(created.removed, 0)
assert.equal(created.status, 'added')
assert.deepEqual(created.tools, ['apply_patch'])
assert.equal(created.turn, 3, '记在本轮（fake 日志只有 turn/start 3）')
assert.equal(created.revertible, true, '载荷带快照 → 可撤回')

// 2) 修改：只有一行变化 → +1 / −1（不能把整份文件都算成新增）
emitPatch([{ path: MOD, before: 'x\ny\nz\n', after: 'x\nY\nz\n' }])
const modified = item('mod.js')
assert.equal(modified.ops, 1)
assert.equal(modified.added, 1)
assert.equal(modified.removed, 1)
assert.equal(modified.status, 'modified')

// 3) 删除：after === null → 按整份清空记，磁盘上确实没有 → deleted
emitPatch([{ path: DEL, before: 'p\nq\n', after: null }])
const deleted = item('del.js')
assert.equal(deleted.ops, 1)
assert.equal(deleted.added, 0)
assert.equal(deleted.removed, 3)
assert.equal(deleted.status, 'deleted')

// 4) 空改动（before === after）不入记录
emitPatch([{ path: SAME, before: 'same\n', after: 'same\n' }])
assert.equal(item('same.js'), undefined, '内容没变 → 不建记录')

// 5) 同一文件再写同样内容：去重，不新增 op
emitPatch([{ path: MOD, before: 'x\ny\nz\n', after: 'x\nY\nz\n' }])
assert.equal(item('mod.js').ops, 1, '重复写入同样内容不重复记录')

// 6) 一次调用改多个文件：每条 change 各记一条 op
emitPatch([
  { path: join(work, 'm1.js'), before: null, after: 'one\n' },
  { path: join(work, 'm2.js'), before: null, after: 'two\nthree\n' }
])
assert.equal(item('m1.js').added, 2)
assert.equal(item('m2.js').added, 3)

// 7) 回归：内置 write 的口径不变（无 added/removed 字段 → 按 content 行数算，splitLines 含末尾空行）
onResult(
  { tool: 'write', callId: 'call-write', agent, input: { file_path: join(work, 'w.js'), content: 'w\n' } },
  { isError: false, value: { before: null, after: 'w\n' } }
)
const written = item('w.js')
assert.equal(written.ops, 1)
assert.equal(written.added, 2)
assert.deepEqual(written.tools, ['write'])

rmSync(home, { recursive: true, force: true })
console.log('apply_patch 记录自检通过：7 组断言')