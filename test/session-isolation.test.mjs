import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { TuiApp } from '../src/index.js'
import { handleBtw } from '../src/commands/btw.js'

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

let runtime
if (process.env.DSH_RUNTIME_DIR) {
  const requireRuntime = createRequire(resolve(process.env.DSH_RUNTIME_DIR, 'package.json'))
  runtime = {
    ...await import('./fixtures/harness-session.mjs'),
    ...await import(requireRuntime.resolve('@deepseek-ai/dsh-agent'))
  }
  const { Context } = await import(requireRuntime.resolve('@deepseek-ai/cordis'))
  runtime.ctx = new Context()
  await runtime.installSessions(runtime.ctx)
}

let agentId = 0
async function makeAgent(model, modern = true) {
  const selection = { provider: 'mock', model, reasoningEffort: 'low' }
  if (runtime && modern) {
    const session = await runtime.createSession(runtime.ctx, `isolation-${++agentId}`)
    const definition = runtime.modelSelectionProjectionDefinition
    return {
      session,
      model: new runtime.AgentModel(() => session.snapshotEvents().reduce(
        (state, event) => definition.apply(state, event), definition.init(session.header, 0)
      ), session, selection)
    }
  }
  let current = selection
  return {
    session: {
      id: `isolation-${++agentId}`, header: {}, seq: 0, events: [],
      requestHeader: () => ({ config: selection }),
      append(type, data) { this.events.push({ type, data }) }
    },
    ...(modern ? { model: { current: () => current, select: value => { current = value } } } : {})
  }
}

async function modelApp(modern = true) {
  const app = {
    agent: await makeAgent('origin', modern),
    defaults: { provider: 'mock', model: 'origin', reasoningEffort: 'low' },
    saves: [], logs: [], reasoningEffort: 'low',
    reasoningMetadata: async () => ({ entries: [{ id: 'low' }, { id: 'high' }] }),
    scheduleRender() {},
    log(...args) { this.logs.push(args) }
  }
  app.ctx = { agentDefaultModel: {
    async saveSelection(value) { app.saves.push(value); app.defaults = value },
    currentSelection: () => app.defaults
  } }
  return app
}

function choose(app, kind) {
  if (kind === 'effort') return TuiApp.prototype.chooseEffort.call(app, 'high')
  if (kind === 'variant') {
    app.variantPicker = { provider: 'mock', model: 'origin', entries: [{ id: 'high' }], selected: 0 }
    return TuiApp.prototype.chooseVariant.call(app)
  }
  app.modelPicker = { entries: [{ provider: 'mock', model: 'chosen' }], selected: 0 }
  if (kind === 'text-model') app.reasoningMetadata = async () => ({ entries: [] })
  return TuiApp.prototype.chooseModel.call(app)
}

// A save already admitted by Harness may finish after /resume; it must never
// append a model/selection to the replacement Agent or alter that Agent's UI.
for (const modern of [true, false]) {
  for (const kind of ['effort', 'variant', 'model', 'text-model']) {
    const app = await modelApp(modern)
    const original = app.agent
    const entered = deferred(), save = deferred()
    app.ctx.agentDefaultModel.saveSelection = async () => { entered.resolve(); await save.promise }
    const pending = choose(app, kind)
    await entered.promise
    app.agent = await makeAgent('restored', modern)
    app.activeModel = { provider: 'mock', model: 'restored' }
    app.reasoningEffort = 'low'
    app.variantPicker = undefined
    app.message = 'restored session activity'
    save.resolve()
    await pending
    if (modern) {
      assert.equal(original.model.current().reasoningEffort, 'low')
      assert.deepEqual(app.agent.model.current(), { provider: 'mock', model: 'restored', reasoningEffort: 'low' }, kind)
    }
    assert.deepEqual(app.activeModel, { provider: 'mock', model: 'restored' }, kind)
    assert.equal(app.reasoningEffort, 'low', kind)
    assert.equal(app.variantPicker, undefined, kind)
    assert.equal(app.message, 'restored session activity', kind)
    assert.equal(app.logs.length, 0, kind)
  }
}

// A delayed metadata result must not persist its old route after a newer
// model choice has already succeeded in the very same Session.
for (const kind of ['effort', 'model']) {
  const app = await modelApp()
  const metadata = deferred()
  app.reasoningMetadata = () => metadata.promise
  const older = choose(app, kind)
  app.reasoningMetadata = async () => ({ entries: [] })
  app.modelPicker = { entries: [{ provider: 'mock', model: 'newest' }], selected: 0 }
  await TuiApp.prototype.chooseModel.call(app)
  metadata.resolve({ entries: [{ id: 'high' }] })
  await older
  assert.deepEqual(app.agent.model.current(), { provider: 'mock', model: 'newest' }, kind)
  assert.deepEqual(app.defaults, { provider: 'mock', model: 'newest' }, kind)
  assert.equal(app.saves.length, 1, kind)
  assert.equal(app.variantPicker, undefined, kind)
}

// Rejecting an effort must leave an earlier model choice active, whether it
// is waiting for metadata or its profile write has already started.
for (const phase of ['metadata', 'save']) {
  const app = await modelApp()
  const entered = deferred(), release = deferred()
  const metadata = app.reasoningMetadata
  const saveSelection = app.ctx.agentDefaultModel.saveSelection
  app.reasoningMetadata = async (provider, model) => {
    if (model === 'chosen' && phase === 'metadata') {
      entered.resolve()
      await release.promise
    }
    return metadata(provider, model)
  }
  app.ctx.agentDefaultModel.saveSelection = async value => {
    if (phase === 'save') {
      entered.resolve()
      await release.promise
    }
    await saveSelection(value)
  }
  const pending = choose(app, 'model')
  await entered.promise
  await TuiApp.prototype.chooseEffort.call(app, 'unsupported')
  release.resolve()
  await pending
  assert.deepEqual(app.agent.model.current(), { provider: 'mock', model: 'chosen', reasoningEffort: 'low' }, phase)
  assert.deepEqual(app.defaults, app.agent.model.current(), phase)
  assert.equal(app.saves.length, 1)
  assert.equal(app.message, '')
  assert.match(app.logs[0][1], /unsupported is not supported/)
}

{
  const app = await modelApp()
  const metadata = deferred()
  const immediate = app.reasoningMetadata
  app.reasoningMetadata = () => metadata.promise
  const older = choose(app, 'effort')
  app.reasoningMetadata = immediate
  await TuiApp.prototype.chooseEffort.call(app, 'low')
  metadata.resolve({ entries: [{ id: 'high' }] })
  await older
  assert.equal(app.agent.model.current().reasoningEffort, 'low')
  assert.equal(app.saves.length, 1)
}

// Harness serializes profile writes. While the newer write is still pending,
// completion of the older write must not temporarily select its stale route.
{
  const app = await modelApp()
  const entered = [deferred(), deferred()], saves = [deferred(), deferred()]
  let queue = Promise.resolve(), index = 0
  app.ctx.agentDefaultModel.saveSelection = value => {
    const own = index++
    queue = queue.then(async () => {
      entered[own].resolve()
      await saves[own].promise
      app.defaults = value
    })
    return queue
  }
  const older = choose(app, 'effort')
  await entered[0].promise
  app.reasoningMetadata = async () => ({ entries: [] })
  app.modelPicker = { entries: [{ provider: 'mock', model: 'newest' }], selected: 0 }
  const newer = TuiApp.prototype.chooseModel.call(app)
  saves[0].resolve()
  await entered[1].promise
  await older
  assert.deepEqual(app.agent.model.current(), { provider: 'mock', model: 'origin', reasoningEffort: 'low' })
  assert.equal(app.message, 'switching model…')
  saves[1].resolve()
  await newer
  assert.deepEqual(app.agent.model.current(), { provider: 'mock', model: 'newest' })
  assert.deepEqual(app.defaults, { provider: 'mock', model: 'newest' })
}

for (const fail of [false, true]) {
  const app = await modelApp()
  const entered = deferred(), save = deferred()
  const saveSelection = app.ctx.agentDefaultModel.saveSelection
  app.ctx.agentDefaultModel.saveSelection = async value => {
    if (value.model === 'chosen') {
      entered.resolve()
      await save.promise
    }
    if (fail && value.model === 'origin') throw new Error('effort save failed')
    return saveSelection(value)
  }
  const older = choose(app, 'model')
  await entered.promise
  await choose(app, 'effort')
  save.resolve()
  await older
  assert.equal(app.message, '', 'a superseded model change must release its progress message')
  assert.equal(app.logs.length, 1, 'only the current effort result should be reported')
}

// A late /effort menu can carry both the route and the options of the agent
// that requested it. It must not open after that agent or route changes.
for (const changed of ['session', 'model']) {
  const app = await modelApp()
  const metadata = deferred()
  app.reasoningMetadata = () => metadata.promise
  const picker = TuiApp.prototype.openEffortPicker.call(app)
  if (changed === 'session') app.agent = await makeAgent('restored')
  else app.agent.model.select({ provider: 'mock', model: 'newest' })
  metadata.resolve({ entries: [{ id: 'high' }] })
  await picker
  assert.equal(app.variantPicker, undefined, `stale effort menu after ${changed} change`)
}

// If /effort opens while a text-only model is being saved, its visible
// options belong to the old model and must disappear when the switch lands.
{
  const app = await modelApp()
  const entered = deferred(), save = deferred()
  app.ctx.agentDefaultModel.saveSelection = async () => { entered.resolve(); await save.promise }
  const switching = choose(app, 'text-model')
  await entered.promise
  app.reasoningMetadata = async () => ({ entries: [{ id: 'low' }, { id: 'high' }] })
  await TuiApp.prototype.openEffortPicker.call(app)
  assert.equal(app.variantPicker.model, 'origin')
  save.resolve()
  await switching
  assert.equal(app.variantPicker, undefined, 'old effort menu must close when the text model becomes active')
}

// Failures from an obsolete save must not add errors or clear status in a
// replacement Session. A current failure must still be visible and retryable.
for (const stale of [false, true]) {
  const app = await modelApp()
  const entered = deferred(), save = deferred()
  app.ctx.agentDefaultModel.saveSelection = async () => { entered.resolve(); await save.promise }
  const pending = choose(app, 'effort')
  await entered.promise
  if (stale) app.agent = await makeAgent('restored')
  app.message = 'current activity'
  save.reject(new Error('profile write failed'))
  await pending
  assert.equal(app.logs.length, stale ? 0 : 1)
  assert.equal(app.message, 'current activity')
  app.ctx.agentDefaultModel.saveSelection = async value => { app.defaults = value }
  await choose(app, 'effort')
  assert.equal(app.agent.model.current().reasoningEffort, 'high')
}

async function switchApp() {
  const app = await modelApp()
  const entered = deferred(), release = deferred()
  const attempts = [], disposed = []
  app.handle = { agent: app.agent, dispose: () => disposed.push('origin') }
  const acquire = async id => {
    attempts.push(id)
    if (attempts.length === 1) {
      entered.resolve()
      await release.promise
    }
    return { agent: await makeAgent(id), dispose: () => disposed.push(id) }
  }
  app.ctx.agents = {
    resume: ({ resumeSessionId }) => acquire(resumeSessionId),
    create: () => acquire('new')
  }
  app.ctx.agentPresets = { defaultId: 'standard', composedPreset: () => 'standard' }
  app.ctx.permissionPresets = { current: () => undefined }
  Object.assign(app, {
    extractReasoningBlocks: () => [],
    createRequestOverride() {},
    async createDangerGuardDisposer() {},
    commitSessionState({ handle }) { this.handle = handle; this.agent = handle.agent },
    async cleanupPreviousSession(handle) { await handle.dispose() },
    reprojectDocument() {}, repaint() {}, touchMru() {}, refreshSkills() {}
  })
  const resume = id => {
    app.picker = { selected: 0, sessions: [{ header: { id } }] }
    return TuiApp.prototype.resumeSelected.call(app)
  }
  const start = (source = '/new') => TuiApp.prototype.startNewSession.call(app, { source })
  return { app, entered, release, attempts, disposed, resume, start }
}

for (const effective of ['read-only', 'custom']) {
  const test = await switchApp()
  test.app.permissionName = 'workspace-write'
  const inherited = []
  test.app.ctx.permissionPresets = {
    current: () => effective,
    set: (_session, preset) => inherited.push(preset)
  }
  test.release.resolve()
  await test.start()
  assert.deepEqual(inherited, effective === 'custom' ? [] : ['read-only'])
  assert.equal(test.app.agent.model.current().model, 'new')
}

for (const [first, second] of [['/resume', '/resume'], ['/resume', '/clear'], ['/preset', '/resume']]) {
  const test = await switchApp()
  const pending = first === '/resume' ? test.resume('first') : test.start(first)
  await test.entered.promise
  await (second === '/resume' ? test.resume('second') : test.start(second))
  test.release.resolve()
  await pending
  assert.deepEqual(test.attempts, [first === '/resume' ? 'first' : 'new'])
  assert.deepEqual(test.disposed, ['origin'])
  assert.equal(test.app.picker, undefined)
  assert.ok(test.app.logs.some(([, text, source]) => source === second && /already in progress/.test(text)))
  await test.resume('retry')
  assert.equal(test.app.agent.model.current().model, 'retry')
}

{
  const test = await switchApp()
  const pending = test.resume('broken')
  await test.entered.promise
  test.release.reject(new Error('resume failed'))
  await pending
  assert.equal(test.app.agent.model.current().model, 'origin')
  assert.deepEqual(test.disposed, [])
  await test.start()
  assert.equal(test.app.agent.model.current().model, 'new')
}

// Preset composition in a blank session shares the switch gate and writes to
// the Agent whose composition was changed, including on older Harness.
for (const official of [true, false]) {
  const test = await switchApp()
  const { app } = test
  const original = app.agent
  app.sessionHasProduced = TuiApp.prototype.sessionHasProduced
  const enterPreset = deferred(), finishPreset = deferred()
  const applyPreset = async () => {
    enterPreset.resolve()
    await finishPreset.promise
  }
  if (official) {
    app.ctx.agentPresets.select = async (agent, id) => {
      assert.equal(agent, original)
      await applyPreset()
      agent.session.append('agent-preset/selected', { agentPreset: id })
      return id
    }
  }
  let legacyCalls = 0
  app.ctx.agentPresets.recompose = async (_ctx, id) => {
    legacyCalls++
    await applyPreset()
    return { id }
  }
  app.ctx.agents.create = async () => {
    test.attempts.push('new')
    return { agent: await makeAgent('new'), dispose() {} }
  }
  const choosing = TuiApp.prototype.choosePreset.call(app, 'minimal')
  await enterPreset.promise
  await test.start('/clear')
  finishPreset.resolve()
  await choosing
  assert.deepEqual(test.attempts, [])
  assert.equal(app.agent, original)
  assert.equal(app.presetName, 'minimal')
  assert.equal(legacyCalls, official ? 0 : 1)
  const events = original.session.snapshotEvents?.() ?? original.session.events
  assert.deepEqual(events.at(-1).data, { agentPreset: 'minimal' })
}

for (const initialModel of ['vision', 'text']) {
  const app = await modelApp()
  const nextModel = initialModel === 'vision' ? 'text' : 'vision'
  const { agent } = app
  const entered = deferred(), release = deferred()
  const requestedModels = []
  const image = { data: new Uint8Array([1]) }
  const ref = { attachmentId: 'attachment-race', mediaType: 'image/png', bytes: 1, width: 1, height: 1 }
  let submitted
  agent.model.select({ provider: 'mock', model: initialModel })
  agent.followup = (message) => { submitted = message.content }
  app.expandFileReferences = async text => ({ text, missing: [] })
  app.persistImageDrafts = async () => [{ ref }]
  app.imageAttachments = new Map()
  app.llmService = {
    async resolveModelInfo(_provider, model) {
      requestedModels.push(model)
      if (model === initialModel) {
        entered.resolve()
        await release.promise
      }
      return { inputModalities: model === 'vision' ? ['text', 'image'] : ['text'] }
    }
  }
  const submission = TuiApp.prototype.submitUserMessage.call(app, 'inspect the image', [], [image])
  await entered.promise
  agent.model.select({ provider: 'mock', model: nextModel })
  release.resolve()
  await submission
  assert.deepEqual(requestedModels, [initialModel, nextModel])
  if (nextModel === 'vision') {
    assert.deepEqual(submitted[0], { type: 'image', attachment: ref })
  } else {
    assert.equal(submitted.length, 1)
    assert.match(submitted[0].text, /Image attachment attachment-race/)
    assert.equal(app.imageAttachments.get(ref.attachmentId), ref)
  }
}

async function btwApp() {
  const events = new EventEmitter()
  const requests = []
  const app = {
    agent: await makeAgent('origin'), localLog: [], localEventCounter: 0,
    scheduleRender() {}, commitToScrollback() {},
    appendLocalLogEntry: TuiApp.prototype.appendLocalLogEntry,
    appendLocalOutput: TuiApp.prototype.appendLocalOutput,
    ctx: {
      agents: { create: options => requests.shift()(options) },
      on(type, fn) { events.on(type, fn); return () => events.off(type, fn) }
    }
  }
  function request() {
    const started = deferred(), creation = deferred()
    let sessionId, disposed = 0
    const sideAgent = { followup() { started.resolve() } }
    requests.push(async options => {
      sessionId = options.sessionId
      await creation.promise
      return { agent: sideAgent, dispose: async () => { disposed++ } }
    })
    return {
      app, creation, started,
      get disposed() { return disposed },
      get listenerCount() {
        return ['session/event', 'agent/status', 'agent/error'].reduce((sum, type) => sum + events.listenerCount(type), 0)
      },
      fail(error, agent = sideAgent) { events.emit('agent/error', { agent, error }) },
      finish(text) {
        if (text) events.emit('session/event', { id: sessionId }, {
          type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } }
        })
        events.emit('agent/status', { agent: sideAgent, status: 'idle' })
      }
    }
  }
  return Object.assign(request(), { request })
}

for (const text of ['answer from origin', '']) {
  for (const switchSession of [false, true]) {
    const test = await btwApp()
    test.creation.resolve()
    const pending = handleBtw(test.app, '/btw original question')
    await test.started.promise
    if (switchSession) test.app.agent = await makeAgent('restored')
    test.app.message = switchSession ? 'restored activity' : test.app.message
    test.fail(new Error('unrelated request failed'), test.app.agent)
    test.finish(text)
    await pending
    assert.equal(test.app.localLog.length, switchSession ? 0 : 1, 'side query output must stay with its source Session')
    if (!switchSession) assert.equal(test.app.localLog[0].data.text, text || 'No response received for side query')
    assert.equal(test.app.message, switchSession ? 'restored activity' : '')
    assert.equal(test.disposed, 1)
    assert.equal(test.listenerCount, 0)
  }
}

for (const switchSession of [false, true]) {
  const test = await btwApp()
  test.creation.resolve()
  const pending = handleBtw(test.app, '/btw original question')
  await test.started.promise
  if (switchSession) test.app.agent = await makeAgent('restored')
  test.fail(new Error('provider rejected the request'))
  test.finish()
  await pending
  assert.deepEqual(test.app.localLog.map(entry => entry.data.text),
    switchSession ? [] : ['Side query failed: provider rejected the request'])
  assert.equal(test.disposed, 1)
  assert.equal(test.listenerCount, 0)
}

for (const switchSession of [false, true]) {
  const test = await btwApp()
  const pending = handleBtw(test.app, '/btw original question')
  if (switchSession) test.app.agent = await makeAgent('restored')
  test.app.message = 'current activity'
  test.creation.reject(new Error('side Agent creation failed'))
  await pending
  assert.equal(test.app.localLog.length, switchSession ? 0 : 1)
  assert.equal(test.app.message, 'current activity')
  assert.equal(test.listenerCount, 0)
}

{
  const test = await btwApp()
  test.creation.resolve()
  const pending = handleBtw(test.app, '/btw original question')
  await test.started.promise
  test.app.message = 'main turn activity'
  test.finish('same-session answer')
  await pending
  assert.equal(test.app.localLog.length, 1)
  assert.equal(test.app.message, 'main turn activity', 'side query cleanup must not erase a newer status')
}

// Either answer can finish first. The waiting message belongs to the
// whole group of pending side queries in the current Agent.
for (const firstToFinish of [0, 1]) {
  const test = await btwApp()
  const checks = [test, test.request()]
  const pending = checks.map(({ creation }, index) => {
    creation.resolve()
    return handleBtw(test.app, `/btw question ${index}`)
  })
  await Promise.all(checks.map(check => check.started.promise))
  const waitingMessage = test.app.message
  for (const index of [firstToFinish, 1 - firstToFinish]) {
    checks[index].finish(`answer ${index}`)
    await pending[index]
    assert.equal(test.app.message, index === firstToFinish ? waitingMessage : '')
  }
  assert.deepEqual(test.app.localLog.map(entry => entry.data.text), [
    `answer ${firstToFinish}`, `answer ${1 - firstToFinish}`
  ])
  assert.deepEqual(checks.map(check => check.disposed), [1, 1])
  assert.equal(test.listenerCount, 0)
}

{
  const older = await btwApp()
  older.creation.resolve()
  const oldQuery = handleBtw(older.app, '/btw origin question')
  await older.started.promise
  older.app.agent = await makeAgent('restored')
  const newer = older.request()
  newer.creation.resolve()
  const newQuery = handleBtw(older.app, '/btw restored question')
  await newer.started.promise
  newer.finish('restored answer')
  await newQuery
  assert.equal(older.app.message, '', 'an old session must not keep the current indicator active')
  older.finish('origin answer')
  await oldQuery
  assert.deepEqual(older.app.localLog.map(entry => entry.data.text), ['restored answer'])
  assert.equal(older.listenerCount, 0)
}

// A Session can change even before creation returns. Release the handle
// without starting the obsolete side query or touching the new status.
{
  const test = await btwApp()
  const pending = handleBtw(test.app, '/btw original question')
  test.app.agent = await makeAgent('restored')
  test.app.message = 'restored activity'
  test.creation.resolve()
  // Completing a request, if incorrectly started, also keeps this test bounded.
  test.started.promise.then(() => test.finish('obsolete answer'))
  await pending
  assert.equal(test.app.localLog.length, 0)
  assert.equal(test.app.message, 'restored activity')
  assert.equal(test.disposed, 1)
  assert.equal(test.listenerCount, 0)
}

console.log(`✓ session isolation: async model choices and side query ownership${runtime ? ' (real Harness Session/AgentModel)' : ''}`)

await runtime?.ctx.fiber.dispose()
