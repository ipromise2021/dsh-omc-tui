import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TuiApp } from '../src/index.js'
import { handleStatus } from '../src/commands/status.js'
import { handleLocalCommand } from '../src/commands/registry.js'
import { handleBtw } from '../src/commands/btw.js'
import { currentModelSelection, toolResultError } from '../src/core/session-events.js'

assert.deepEqual(toolResultError({ error: {
  message: 'Workspace access denied', info: { name: 'FilesystemError', code: 'EACCES' }
} }), { code: 'EACCES', detail: 'Workspace access denied' },
'structured Harness error identity must remain visible in tool diagnostics')

// New Harness sessions own a durable selection that can be newer than the last request.
assert.deepEqual(currentModelSelection({
  model: { current: () => ({ provider: 'mock', model: 'selected', reasoningEffort: 'low' }) },
  session: { requestHeader: () => ({ config: { provider: 'mock', model: 'previous' } }) }
}), { provider: 'mock', model: 'selected', reasoningEffort: 'low' })

let officialSelection = { provider: 'mock', model: 'selected' }
const officialHandlers = new Map()
const officialAgent = {
  model: { current: () => officialSelection, select: (value) => { officialSelection = value } },
  ctx: { on(name, fn) { officialHandlers.set(name, fn); return () => officialHandlers.delete(name) } }
}
const officialApp = {
  agent: officialAgent,
  ctx: { agentDefaultModel: { saveSelection: async () => {} } },
  reasoningMetadata: async () => ({ entries: [{ id: 'high' }] }),
  scheduleRender() {}, log() {}
}
await TuiApp.prototype.chooseEffort.call(officialApp, 'high')
assert.equal(officialSelection.reasoningEffort, 'high', 'effort selection must update the official session model')
const disposeOfficial = TuiApp.prototype.createRequestOverride.call(officialApp, officialAgent)
assert.equal(officialHandlers.has('agent/request'), false, 'new Harness must own request routing')
disposeOfficial()

// Official selections can change independently of the TUI's legacy cache.
for (const selection of [
  { provider: 'mock', model: 'selected', reasoningEffort: 'low' },
  { provider: 'mock', model: 'selected' }
]) {
  const app = { agent: { model: { current: () => selection } }, reasoningEffort: 'high' }
  assert.equal(TuiApp.prototype.currentEffort.call(app), selection.reasoningEffort ?? 'provider',
    'the HUD must project the official pending effort instead of a stale local choice')
  for (const sidecar of ['btw', 'suggestion']) {
    let options
    const controller = new AbortController()
    Object.assign(app, {
      ctx: { agents: { async create(value) { options = value; throw new Error('selection captured') } } },
      promptSuggestion: { requestId: 1, controller },
      appendLocalOutput() {}, scheduleRender() {}, log() {}
    })
    app.agent.session = { id: 'official-main' }
    if (sidecar === 'btw') await handleBtw(app, '/btw inspect official selection')
    else await TuiApp.prototype.generatePromptSuggestion.call(app, 1, controller)
    assert.deepEqual(options.agentOptions, selection, `${sidecar} must inherit the official pending selection`)
  }
}

// The immutable header keeps the original project after working_directory cd.
// File references and relative exports must use the official effective directory.
const root = await mkdtemp(join(tmpdir(), 'dsh-tui-working-directory-'))
try {
  const original = join(root, 'original')
  const current = join(root, 'current')
  await mkdir(original)
  await mkdir(current)
  await writeFile(join(original, 'example.js'), 'original project')
  await writeFile(join(current, 'example.js'), 'current project')
  let effective = current
  const session = { header: { cwd: original } }
  const agent = {
    session,
    ctx: {
      get(name) {
        if (name !== 'workingDirectory') return undefined
        return { get: (target) => {
          assert.equal(target, session)
          return effective
        } }
      }
    }
  }
  const app = { agent }
  const expanded = await TuiApp.prototype.expandFileReferences.call(app, '@example.js')
  assert.deepEqual(expanded.missing, [])
  assert.match(expanded.text, /current project/, 'references must follow working_directory cd')
  assert.doesNotMatch(expanded.text, /original project/)
  assert.equal(TuiApp.prototype.resolveExportDirectoryInput.call(app, 'exports'), join(current, 'exports'))
  assert.equal(TuiApp.prototype.exportDirectory.call(app, 'exports'), join(current, 'exports'))

  const legacy = { agent: { session } }
  assert.equal(TuiApp.prototype.resolveExportDirectoryInput.call(legacy, 'exports'), join(original, 'exports'))

  let refreshes = []
  TuiApp.prototype.onSessionEvent.call({
    agent,
    refreshSkills: () => refreshes.push('skills'),
    refreshGitStatus: (options) => refreshes.push(options),
    loadShellHistory: () => refreshes.push('history'),
    scheduleRender() {}
  }, session, { type: 'working-directory/change', data: { cwd: current } })
  assert.deepEqual(refreshes, ['skills', { force: true }, 'history'])

  refreshes = []
  TuiApp.prototype.onSessionEvent.call({
    agent,
    refreshSkills: () => refreshes.push('skills'),
    refreshGitStatus: (options) => refreshes.push(options),
    loadShellHistory: () => refreshes.push('history'),
    scheduleRender() {}
  }, session, { type: 'workspace-root/change', data: { cwd: current } })
  assert.deepEqual(refreshes, ['skills', { force: true }, 'history'],
    'Host workspace changes must refresh directory-bound UI just like legacy directory events')

  let finishOldSkills
  const skillsApp = {
    agent,
    skillsService: {
      list: ({ cwd }) => cwd === original
        ? new Promise((resolve) => { finishOldSkills = resolve })
        : Promise.resolve([{ name: 'current-skill' }])
    },
    preferences: { disabledSkills: [] },
    scheduleRender() {}
  }
  effective = original
  const oldSkills = TuiApp.prototype.refreshSkills.call(skillsApp)
  effective = current
  await TuiApp.prototype.refreshSkills.call(skillsApp)
  finishOldSkills([{ name: 'old-skill' }])
  await oldSkills
  assert.deepEqual(skillsApp.skills.map((skill) => skill.name), ['current-skill'], 'an old directory lookup must not replace current skills')

  const historyApp = {
    agent,
    stateDir: () => root,
    preferences: { persistHistory: true, importSystemShellHistory: false },
    clearShellCompletion() {}
  }
  TuiApp.prototype.appendShellHistory.call(historyApp, 'pwd')
  let record
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { record = JSON.parse((await readFile(join(root, 'shell-history.jsonl'), 'utf8')).trim()) } catch {}
    if (record) break
    await delay(10)
  }
  assert.equal(record?.cwd, current, 'Shell history must be stored under the execution directory')
  historyApp.shellHistory = ['keep current history']
  effective = original
  const oldHistory = TuiApp.prototype.loadShellHistory.call(historyApp, original)
  effective = current
  await oldHistory
  assert.deepEqual(historyApp.shellHistory, ['keep current history'], 'an old directory history read must not replace current history')
} finally {
  await rm(root, { recursive: true, force: true })
}

// Managed credentials need not exist in process.env. The service reports presence.
const credentialRef = 'TUI_COMPAT_MANAGED_API_KEY'
assert.equal(process.env[credentialRef], undefined)
const providerApp = {
  llmService: {
    listProviders: () => [{ id: 'managed' }],
    listModels: async () => []
  },
  ctx: {
    settings: { describe() {} },
    get(name) {
      if (name === 'credentials') return {
        describe: async (ref) => {
          assert.equal(ref, credentialRef)
          return { configured: true, source: 'file', writable: true }
        }
      }
    }
  },
  settingsNamespace: () => ({ value: { providers: { managed: { apiKeyEnv: credentialRef } } } }),
  scheduleRender() {},
  log() {}
}
await TuiApp.prototype.openProviderPanel.call(providerApp)
assert.equal(providerApp.providerPanel.providers[0].hasKey, true, 'saved credentials must be shown as configured')
assert.equal(process.env[credentialRef], undefined, 'credential presence checks must not materialize secrets')

// A resumed session can use a different model from the saved default. Route
// images and effort changes using that session's last official request header.
const sessionSelection = { provider: 'session-provider', model: 'session-vision', reasoningEffort: 'high' }
const defaultSelection = { provider: 'default-provider', model: 'default-text', reasoningEffort: 'low' }
const queriedModels = []
const savedSelections = []
let imageMessage
let statusText
const modelApp = {
  agent: {
    status: 'idle',
    session: { requestHeader: () => ({ config: sessionSelection }), events: [] },
    followup(message) { imageMessage = message }
  },
  ctx: {
    agentDefaultModel: {
      currentSelection: () => defaultSelection,
      saveSelection: async (selection) => { savedSelections.push(selection) }
    }
  },
  llmService: {
    async resolveModelInfo(provider, model) {
      queriedModels.push({ provider, model })
      return {
        inputModalities: model === 'session-vision' ? ['text', 'image'] : ['text'],
        reasoning: { efforts: [{ id: 'high' }] }
      }
    }
  },
  imageAttachments: new Map(),
  pendingImages: [],
  expandFileReferences: async (text) => ({ text, missing: [] }),
  persistImageDrafts: async () => [{ ref: { attachmentId: 'resumed-image', mediaType: 'image/png' } }],
  reasoningMetadata: async (provider, model) => {
    queriedModels.push({ provider, model })
    return { entries: [{ id: 'high' }], capability: 'selectable' }
  },
  currentEffort() { return TuiApp.prototype.currentEffort.call(this) },
  planModeService: () => undefined,
  scheduleRender() {},
  log(_level, text) { statusText = text }
}
const modelHandlers = new Map()
modelApp.agent.ctx = { on(event, handler) { modelHandlers.set(event, handler); return () => modelHandlers.delete(event) } }
const removeModelOverride = TuiApp.prototype.createRequestOverride.call(modelApp, modelApp.agent)
const requestHandler = modelHandlers.get('agent/request')
const resumedRequest = await requestHandler({}, async () => ({ ...defaultSelection, messages: [] }))
assert.equal(resumedRequest.provider, sessionSelection.provider, 'the next request must retain the restored provider')
assert.equal(resumedRequest.model, sessionSelection.model, 'the next request must retain the restored model')
assert.equal(resumedRequest.reasoningEffort, 'high', 'the next request must retain the explicitly selected effort')
queriedModels.length = 0
await TuiApp.prototype.submitUserMessage.call(modelApp, 'inspect the resumed image', [], [{ data: Buffer.from('image') }])
assert.deepEqual(queriedModels[0], { provider: sessionSelection.provider, model: sessionSelection.model }, 'image capability checks must use the resumed model')
assert.equal(imageMessage.content[0].type, 'image', 'a resumed vision model must receive the native image')
await TuiApp.prototype.chooseEffort.call(modelApp, 'high')
assert.deepEqual(savedSelections, [sessionSelection], 'effort changes must preserve the resumed provider/model')
handleStatus(modelApp)
assert.match(statusText, /Model\|session-provider\/session-vision/, 'status must describe the active session rather than new-session defaults')

// A live /model override takes precedence over the previous request header.
modelApp.activeModel = { provider: 'override-provider', model: 'override-text' }
modelApp.reasoningEffort = undefined
await TuiApp.prototype.submitUserMessage.call(modelApp, 'inspect after switching', [], [{ data: Buffer.from('image') }])
assert.deepEqual(queriedModels.at(-1), modelApp.activeModel)
assert.equal(imageMessage.content[0].type, 'text', 'a selected text model must use the image notice')
assert.equal(modelApp.currentEffort(), 'provider', 'clearing effort on a model switch must not inherit the old request effort')

modelApp.activeModel = undefined
modelApp.agent.session.requestHeader = () => ({ config: { provider: 'session-provider', model: 'session-text' } })
assert.equal(modelApp.currentEffort(), 'provider', 'a resumed provider default must not inherit the global effort')

modelApp.agent.session.requestHeader = () => ({ config: sessionSelection, adapterDefaults: { reasoningEffort: true } })
assert.equal(modelApp.currentEffort(), 'provider', 'an adapter-defaulted effort must remain a provider default after resume')
const defaultedRequest = await requestHandler({}, async () => ({ ...defaultSelection, messages: [] }))
assert.equal('reasoningEffort' in defaultedRequest, false, 'the adapter must resolve its default again instead of pinning the historical value')

// Prompt variables and the next request must use the same captured choice.
modelApp.agent.session.requestHeader = () => ({ config: sessionSelection })
const assemblyHandler = modelHandlers.get('system-prompt/assemble')
assert.equal(typeof assemblyHandler, 'function', 'model overrides must also update the assembled prompt')
const assembly = await assemblyHandler({}, {}, async () => ({ variables: { ...defaultSelection, other: 'retained' } }))
assert.equal(assembly.variables.model, sessionSelection.model)
assert.equal(assembly.variables.provider, sessionSelection.provider)
assert.equal(assembly.variables.other, 'retained')
modelApp.activeModel = { provider: 'next-provider', model: 'next-model' }
const capturedRequest = await requestHandler({}, async () => ({ ...defaultSelection, messages: [] }))
assert.equal(capturedRequest.model, sessionSelection.model, 'a concurrent switch must not change the route after prompt assembly')
assert.equal(capturedRequest.reasoningEffort, 'high', 'a concurrent switch must not change the captured effort')
await assemblyHandler({}, {}, async () => ({ variables: {} }))
const nextRequest = await requestHandler({}, async () => ({ ...defaultSelection, messages: [] }))
assert.equal(nextRequest.model, 'next-model', 'the next assembly must pick up the new selection')
assert.equal('reasoningEffort' in nextRequest, false)
removeModelOverride()
assert.equal(modelHandlers.size, 0, 'disposing a session must remove both model listeners')

// A side query or optional suggestion can start before the main Agent records
// another request. Its current effort must win over the historical header.
for (const sidecar of ['btw', 'suggestion']) {
  for (const state of [
    { activeModel: { provider: 'mock', model: 'mock-v2' }, reasoningEffort: 'high', expected: 'high' },
    { activeModel: undefined, reasoningEffort: 'off', expected: 'off' },
    { activeModel: { provider: 'mock', model: 'mock-text' }, reasoningEffort: undefined, expected: undefined }
  ]) {
    let options
    const controller = new AbortController()
    const app = {
      ...state,
      agent: { session: { id: 'sidecar-main', requestHeader: () => ({ config: { provider: 'mock', model: 'mock-v2', reasoningEffort: 'high' } }) } },
      ctx: { agents: { async create(value) { options = value; throw new Error('stop after capturing the selection') } } },
      promptSuggestion: { requestId: 1, controller },
      appendLocalOutput() {},
      scheduleRender() {},
      log() {}
    }
    if (sidecar === 'btw') await handleBtw(app, '/btw inspect the selection')
    else await TuiApp.prototype.generatePromptSuggestion.call(app, 1, controller)
    const expected = state.activeModel ?? { provider: 'mock', model: 'mock-v2' }
    assert.deepEqual(options.agentOptions, {
      ...expected,
      ...(state.expected !== undefined ? { reasoningEffort: state.expected } : {})
    }, `${sidecar} must use the current effort, including a cleared provider default`)
  }
}

// The title service owns required event fields and pins manual titles against
// in-flight automatic generation. A bare { title } event cannot be replayed.
const titleLogs = []
const renameSession = { append() { throw new Error('rename must use the official title service') } }
const renameApp = {
  agent: { session: renameSession },
  ctx: { sessionTitle: { rename(session, title) {
    assert.equal(session, renameSession)
    assert.equal(title, 'my session')
    return { title: 'My session' }
  } } },
  scheduleRender() {},
  log(level, text) { titleLogs.push({ level, text }) }
}
handleLocalCommand(renameApp, 'rename', '/rename my session')
assert.deepEqual(titleLogs, [{ level: 'ok', text: 'session renamed to: My session' }])
renameApp.ctx.sessionTitle.rename = () => { throw new Error('title write failed') }
handleLocalCommand(renameApp, 'rename', '/rename retry')
assert.deepEqual(titleLogs.at(-1), { level: 'error', text: 'title write failed' })
renameApp.ctx.sessionTitle = undefined
handleLocalCommand(renameApp, 'rename', '/rename unavailable')
assert.equal(titleLogs.at(-1).level, 'error')
assert.match(titleLogs.at(-1).text, /title service.*unavailable/)

const deadlineRequest = new AbortController()
const deadlineHeld = Promise.withResolvers()
let deadlineObserved
const deadlineApp = Object.assign(Object.create(TuiApp.prototype), {
  ctx: { get: () => ({
    async *watchTimeout(agent, id, signal) {
      assert.equal(agent, deadlineApp.agent)
      assert.equal(id, 'deadline')
      deadlineObserved = signal
      yield { remainingMs: 60_000 }
      await deadlineHeld.promise
      yield { held: true }
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    }
  }) },
  agent: { session: { id: 'timeout-owner' } },
  log() {},
  scheduleRender() {}
})
const deadlineAnswer = deadlineApp.openQuestion({
  questions: [{ id: 'decision', question: 'Continue?', options: [{ label: 'Yes' }] }],
  timeout: { id: 'deadline' },
  signal: deadlineRequest.signal
})
const deadlineRejected = assert.rejects(deadlineAnswer, /user cancelled the question/)
await delay(0)
assert.match(deadlineApp.inputFrame(100).join('\n'), /Question expires in 60s/)
deadlineHeld.resolve()
await delay(0)
assert.doesNotMatch(deadlineApp.inputFrame(100).join('\n'), /Question expires in/)
assert.ok(deadlineApp.questionPanel, 'a Host hold leaves the question open')
deadlineRequest.abort()
await deadlineRejected
assert.equal(deadlineObserved.aborted, true)
assert.equal(deadlineApp.questionPanel, undefined)

const liveQuestion = deadlineApp.openQuestion({
  questions: [{ id: 'live', question: 'Keep this panel open?' }]
})
// Observe an unintended rejection if the cancelled request replaces this panel.
void liveQuestion.catch(() => {})
const livePanel = deadlineApp.questionPanel
const expiredReason = Object.assign(new Error('user question timed out'), { code: 'ASK_TIMED_OUT' })
await assert.rejects(deadlineApp.openQuestion({
  questions: [{ id: 'stale', question: 'This request already expired' }],
  timeout: { id: 'stale-deadline' },
  signal: AbortSignal.abort(expiredReason)
}), { code: 'ASK_TIMED_OUT' })
assert.equal(deadlineApp.questionPanel, livePanel)
const liveAnswer = { answers: [{ id: 'live', selected: [], custom: 'Yes' }] }
deadlineApp.finishQuestion(undefined, liveAnswer)
assert.deepEqual(await liveQuestion, liveAnswer)

const staleFrame = Promise.withResolvers()
const observerClosed = Promise.withResolvers()
let staleObserver
const switchedApp = Object.assign(Object.create(TuiApp.prototype), {
  ctx: { get: () => ({
    async *watchTimeout(_agent, _id, signal) {
      staleObserver = signal
      // Model a frame that was already in flight when cancellation arrived.
      try { yield await staleFrame.promise } finally { observerClosed.resolve() }
    }
  }) },
  agent: { session: { id: 'old-question-owner' } },
  scheduleRender() {}
})
const staleAnswer = switchedApp.openQuestion({
  questions: [{ id: 'old', question: 'Old session' }],
  timeout: { id: 'old-deadline' }
})
const staleRejected = assert.rejects(staleAnswer, /user cancelled the question/)
switchedApp.commitSessionState({ handle: { agent: { session: { id: 'new-question-owner' } } } })
const freshAnswer = switchedApp.openQuestion({ questions: [{ id: 'new', question: 'New session' }] })
const freshPanel = switchedApp.questionPanel
staleFrame.resolve({ remainingMs: 60_000 })
await observerClosed.promise
await staleRejected
assert.equal(staleObserver.aborted, true)
assert.equal(switchedApp.questionPanel, freshPanel)
assert.equal(freshPanel.timeoutSeconds, undefined)
assert.doesNotMatch(switchedApp.inputFrame(100).join('\n'), /Question expires in/)
switchedApp.finishQuestion(undefined, { answers: [] })
await freshAnswer

console.log('✓ Harness directory, credential, resumed-model and question deadline compatibility passed')
