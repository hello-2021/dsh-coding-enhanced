import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-chat-host-'))
const stateDir = path.join(home, 'coding-enhanced')
fs.mkdirSync(stateDir, { recursive: true })
fs.writeFileSync(path.join(stateDir, 'settings.json'), JSON.stringify({
  reviewChannel: 'both',
  webUrl: 'http://127.0.0.1:4317',
  webDeviceToken: 'smoke-token',
  webDeviceId: 'smoke-device',
}))
process.env.DSH_HOME = home

const sockets = []
const sent = []
class MockWebSocket {
  constructor(url) {
    this.url = url
    this.readyState = 1
    this.listeners = {}
    sockets.push(this)
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn)
  }
  emit(type, event) {
    for (const fn of this.listeners[type] ?? []) fn(event)
  }
  send(raw) {
    sent.push(JSON.parse(raw))
  }
  close() {
    this.readyState = 3
  }
}
globalThis.WebSocket = MockWebSocket

const handlers = new Map()
let activationSpec = null
let sendSpec = null
let mainTurns = 0
const parent = {
  id: 'session-smoke',
  status: 'idle',
  session: { id: 'session-smoke', header: { origin: 'human', delegationDepth: 0 } },
  followup() { mainTurns += 1 },
  steer() { mainTurns += 1 },
}
let liveAgents = [parent]
let providers = ['spawn', 'fork']
const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  tools: { get() { return undefined }, register() {} },
  on(event, fn) {
    const list = handlers.get(event) ?? []
    list.push(fn)
    handlers.set(event, list)
  },
  inject(names, callback) {
    callback({ effect(fn) { fn() }, systemPrompt: { section() { return {} } } })
  },
  sessions: { get(id) { return id === 'session-smoke' ? parent.session : undefined } },
  agents: {
    list() { return liveAgents },
    get(id) { return id === 'session-smoke' ? parent : undefined },
  },
  subagents: {
    listProviders() { return providers },
    async startActivation(spec) {
      activationSpec = spec
      return { childId: 'child-chat-1', result: Promise.resolve(), dispose: async () => {} }
    },
    async sendMessage(sender, target, content, options) {
      sendSpec = { sender, target, content, options }
      return 'msg-2'
    },
  },
  connection: { fetch: { register() {} } },
}
apply(ctx)

const bridge = sockets[0]
assert.ok(bridge)
const send = (message) => bridge.emit('message', { data: JSON.stringify(message) })
const childEvent = (type, data = {}) => {
  for (const fn of handlers.get('session/event') ?? []) fn({ id: 'child-chat-1' }, { type, data })
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

send({ type: 'review.catalog', reviews: [{ id: 'review-auth', title: 'review-auth-cleanup', sessionId: 'session-smoke', entries: [] }] })
send({ type: 'chat.send', requestId: 'req-1', sessionId: 'session-smoke', text: 'What changed in review-auth-cleanup?' })
await tick()
assert.ok(activationSpec, 'fork activation was started')
assert.equal(activationSpec.provider, 'fork')
assert.equal(activationSpec.delivery, 'caller')
assert.equal(activationSpec.request.parent, parent)
assert.match(activationSpec.request.prompt[0].text, /review-auth-cleanup/)
assert.match(activationSpec.request.prompt[0].text, /What changed/)
assert.match(activationSpec.request.prompt[0].text, /forked review assistant/)
assert.equal(mainTurns, 0, 'chat never appends to the main agent')

childEvent('assistant/message', { message: { content: [{ type: 'text', text: 'It renamed the auth helper.' }] } })
childEvent('turn/end', { turn: 1 })
await tick()
const first = sent.find((message) => message.type === 'chat.message' && message.requestId === 'req-1')
assert.ok(first, 'answer forwarded to the web chat')
assert.equal(first.role, 'assistant')
assert.equal(first.text, 'It renamed the auth helper.')

send({ type: 'chat.send', requestId: 'req-2', sessionId: 'session-smoke', text: 'And review-web-chat?' })
await tick()
assert.ok(sendSpec, 'follow-up went to the forked child')
assert.equal(sendSpec.target, 'child-chat-1')
assert.match(sendSpec.content[0].text, /review-web-chat/)

send({ type: 'chat.send', requestId: 'req-3', sessionId: 'session-smoke', text: 'One more.' })
await tick()
assert.equal(sendSpec.content[0].text.includes('One more'), false, 'second message queued while the child is busy')

childEvent('assistant/message', { message: { content: [{ type: 'text', text: 'Web chat uses the forked agent.' }] } })
childEvent('turn/end', { turn: 2 })
await tick()
const second = sent.find((message) => message.type === 'chat.message' && message.requestId === 'req-2')
assert.ok(second, 'follow-up answer forwarded')
assert.equal(sendSpec.content[0].text.includes('One more'), true, 'queued message starts after the previous answer')

childEvent('assistant/message', { message: { content: [{ type: 'text', text: 'Third answer.' }] } })
childEvent('turn/end', { turn: 3 })
await tick()
assert.ok(sent.find((message) => message.type === 'chat.message' && message.requestId === 'req-3'), 'third answer forwarded')
assert.equal(mainTurns, 0, 'main agent never received a chat turn')

providers = []
liveAgents = []
const before = activationSpec
send({ type: 'chat.send', requestId: 'req-4', text: 'Anybody there?' })
await tick()
const failed = sent.find((message) => message.type === 'chat.error' && message.requestId === 'req-4')
assert.ok(failed, 'chat.error when no live session exists')
assert.equal(activationSpec, before, 'no activation without a live parent')
console.log('host chat smoke: ok')
fs.rmSync(home, { recursive: true, force: true })
