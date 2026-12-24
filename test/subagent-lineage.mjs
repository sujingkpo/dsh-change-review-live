/*
 * @description 子代理改动聚合的离线回归（假 ctx + 一次性 DSH_HOME，按 DSH 0.4.0-alpha.1
 *              的 session.header.origin/parentSession 口径）：多层子代理归到根会话、
 *              普通会话与 side/fork 子会话不串并、父 agent 卸载时经 ctx.sessions 兜底、循环父链不死循环。
 *              跑法：node test/subagent-lineage.mjs
 * @author chenzhenyao
 * @date 2026-12-24
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 状态根指向一次性目录：绝不碰真实的 $DSH_HOME/diff-review
const home = mkdtempSync(join(tmpdir(), 'drv-lineage-'))
const work = join(home, 'work')
process.env.DSH_HOME = home
const { apply } = await import('../lib/index.js')

const SID = 'root'
const listeners = new Map()
const routes = new Map()
const agents = new Map()
const liveSessions = new Map()
let now = 1_700_000_000_000

/** 建一个带轮次日志的假 Session（header 按 0.4.0-alpha.1 的 SessionHeader 口径） */
function makeSession(id, header) {
  const session = {
    id,
    header: Object.assign({ id, cwd: work, isSeeded: false, version: 4 }, header || {}),
    snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 }, time: now }],
    ownEvents: () => []
  }
  liveSessions.set(id, session)
  return session
}

/** 把会话登记为在线 Agent（0.4 的 Agent 带 session，AgentEntry 无 owner） */
function attach(id, session) {
  const agent = { id, session }
  agents.set(id, agent)
  return agent
}

const rootAgent = attach(SID, makeSession(SID, {}))
const subAgent = attach('sub', makeSession('sub', { origin: 'subagent', parentSession: SID, delegationDepth: 1 }))
const sub2Agent = attach('sub2', makeSession('sub2', { origin: 'subagent', parentSession: 'sub', delegationDepth: 2 }))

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
  get(name) {
    // 0.4 Host 公开的 SessionStore（ctx.sessions）：这里只模拟 get(id)
    return name === 'sessions' ? { get: (id) => liveSessions.get(id) } : null
  },
  inject(services, cb) { cb(ctx) },
  webServer: {
    register(route) {
      routes.set(route.path, route)
      return () => {}
    }
  },
  agents: {
    get(id) { return agents.get(id) || null },
    // 0.4.0-alpha.1 的 AgentEntry 没有 owner 字段（旧 owner 链实现在这里必然失效）
    store: { get(id) { const a = agents.get(id); return a ? { agent: a } : undefined } }
  }
}
apply(ctx)

const onResult = (listeners.get('tools/result') || [])[0]
assert.equal(typeof onResult, 'function', 'tools/result 监听器已注册')

/** 触发一次 write 成功结果（0.4 的 ToolExecutionInput 用 name/arguments） */
function emitWrite(agent, file, content) {
  now += 10
  onResult(
    { name: 'write', callId: 'call-' + Math.random(), agent, arguments: { file_path: file, content } },
    { isError: false, value: { path: file, before: null, after: content } }
  )
}

/** 读一次 /diff-review/summary 载荷（路由 handler 直接调用，不经鉴权层） */
function summary(session) {
  let body = ''
  const res = { statusCode: 0, setHeader() {}, end(text) { body = text } }
  routes.get('/diff-review/summary').handler({ url: '/diff-review/summary?session=' + encodeURIComponent(session) }, res)
  return JSON.parse(body)
}
/** 按绝对路径取 summary 文件项 */
function item(session, absPath) {
  return summary(session).files.find((f) => f.absPath === absPath)
}

mkdirSync(work, { recursive: true })

// 1) 孙级子代理：沿 origin==='subagent' 的 parentSession 链一路归到根会话
const deepFile = join(work, 'deep.js')
emitWrite(sub2Agent, deepFile, 'deep\n')
assert.ok(item(SID, deepFile), '孙级子代理的改动聚合到根会话')
const deepRoot = item(SID, deepFile)
assert.equal(deepRoot.ops, 1)
assert.equal(deepRoot.turn, 1, '聚合后按根会话当前轮次打标')
assert.equal(deepRoot.added, 2)

// 2) side 子会话（侧边对话）不是子代理：不并入根会话
const sideAgent = attach('side', makeSession('side', { origin: 'side', parentSession: SID, isSeeded: true }))
const sideFile = join(work, 'side.js')
emitWrite(sideAgent, sideFile, 'side\n')
assert.equal(item(SID, sideFile), undefined, 'side 子会话不并入父会话')
assert.ok(item('side', sideFile), 'side 子会话记录在自己名下')

// 3) 仅保留历史 parentSession、没有 origin 的普通 fork 也不算子代理
const forkAgent = attach('fork', makeSession('fork', { parentSession: SID, isSeeded: true }))
const forkFile = join(work, 'fork.js')
emitWrite(forkAgent, forkFile, 'fork\n')
assert.equal(item(SID, forkFile), undefined, '普通 fork 不并入父会话')
assert.ok(item('fork', forkFile), '普通 fork 记录在自己名下')

// 4) 父 agent 已卸载、会话仍在 ctx.sessions：仍能沿 parentSession 聚合与扫轮次
const orphanRootSession = makeSession('root2', {})
const orphanChildAgent = attach('sub3', makeSession('sub3', { origin: 'subagent', parentSession: 'root2', delegationDepth: 1 }))
const orphanFile = join(work, 'orphan.js')
emitWrite(orphanChildAgent, orphanFile, 'orphan\n')
assert.equal(agents.has('root2'), false, '父 agent 不在 ctx.agents 中')
const orphanRoot = item('root2', orphanFile)
assert.ok(orphanRoot, '父 agent 不在时经 ctx.sessions 仍聚合到根会话')
assert.equal(orphanRoot.turn, 1, '经 ctx.sessions 扫到根会话日志的当前轮次')
assert.ok(orphanRootSession, '假会话存在')

// 5) 父链成环（坏数据）时安全终止，不卡死
const cycAAgent = attach('cycA', makeSession('cycA', { origin: 'subagent', parentSession: 'cycB', delegationDepth: 1 }))
attach('cycB', makeSession('cycB', { origin: 'subagent', parentSession: 'cycA', delegationDepth: 1 }))
const cycFile = join(work, 'cycle.js')
emitWrite(cycAAgent, cycFile, 'cycle\n')
assert.ok(item('cycA', cycFile) || item('cycB', cycFile), '父链成环时安全终止并记录到环内会话')

rmSync(home, { recursive: true, force: true })
console.log('子代理聚合自检通过：多层聚合 / side 与 fork 独立 / ctx.sessions 兜底 / 父链成环保护')
