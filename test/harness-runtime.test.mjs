import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { currentModelSelection } from '../src/core/session-events.js'
import { TuiApp } from '../src/index.js'
import { handleLocalCommand } from '../src/commands/registry.js'

const runtimeRequire = createRequire(resolve(process.env.DSH_RUNTIME_DIR ?? '.', 'package.json'))
const { Context } = await import(runtimeRequire.resolve('@deepseek-ai/cordis'))
const { default: SystemPrompt, renderPrompt } = await import(runtimeRequire.resolve('@deepseek-ai/dsh-system-prompt'))
const { default: SessionProjections } = await import(runtimeRequire.resolve('@deepseek-ai/dsh-session-projection'))
const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const personaPrefix = patch.match(/personaPrefix: >-\n\s+([^\n]+)/)[1]
const ctx = new Context()
try {
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SystemPrompt, { personaPrefix })
  // Sidecars do not mount a preset persona; these are the variables registered
  // by the current agent-loop. Current directory comes from working-directory.
  ctx.systemPrompt.variable('provider', () => 'mock')
  ctx.systemPrompt.variable('model', () => 'mock-model')
  assert.match(renderPrompt(await ctx.systemPrompt.assemble()), /mock-model/)
} finally {
  await ctx.fiber.dispose()
}
console.log('✓ Harness runtime sidecar prompt passed')

// Exercise the published Session fold, including its adapter-default marker.
const { Session, SessionStore, canonicalHeader } = await import(runtimeRequire.resolve('@deepseek-ai/dsh-session'))
const session = Session.create('tui-model-compatibility')
const explicitSelection = { provider: 'mock', model: 'resumed-model', reasoningEffort: 'high' }
session.append('request/header', { header: canonicalHeader({ config: explicitSelection }), reason: 'initial' })
assert.deepEqual(currentModelSelection({ session }), explicitSelection)
session.append('request/header', {
  header: canonicalHeader({ config: explicitSelection, adapterDefaults: { reasoningEffort: true } }),
  reason: 'config-change'
})
assert.deepEqual(currentModelSelection({ session }), { provider: 'mock', model: 'resumed-model' })
console.log('✓ Harness Session request-header route and provider-default effort passed')

const modelCtx = new Context()
try {
  await modelCtx.plugin(SessionProjections)
  await modelCtx.plugin(SystemPrompt, { personaPrefix })
  modelCtx.systemPrompt.variable('provider', () => 'initial-provider')
  modelCtx.systemPrompt.variable('model', () => 'initial-model')
  const disposeOverride = TuiApp.prototype.createRequestOverride.call({}, { ctx: modelCtx, session })
  try {
    const prompt = renderPrompt(await modelCtx.systemPrompt.assemble())
    assert.match(prompt, /resumed-model/)
    assert.doesNotMatch(prompt, /initial-model/)
  } finally {
    disposeOverride()
  }
} finally {
  await modelCtx.fiber.dispose()
}
console.log('✓ Harness prompt assembly uses the resumed model identity')

const { default: AgentRegistry, AgentModel, modelSelectionProjectionDefinition } = await import(runtimeRequire.resolve('@deepseek-ai/dsh-agent'))
const { default: SessionTitle, foldSessionTitle } = await import(runtimeRequire.resolve('@deepseek-ai/dsh-session-title'))
const titleCtx = new Context()
try {
  await titleCtx.plugin(SessionStore)
  await titleCtx.plugin(SessionProjections)
  await titleCtx.plugin(AgentRegistry)
  await titleCtx.plugin(SessionTitle, { fallbackMaxWords: 12, fallbackMaxBytes: 128, maxTitleBytes: 256 })
  const live = titleCtx.sessions.create('tui-rename-compatibility')
  const renameLogs = []
  handleLocalCommand({
    ctx: titleCtx,
    agent: { session: live },
    log: (level, text) => renameLogs.push({ level, text }),
    scheduleRender() {}
  }, 'rename', '/rename  pinned   smoke title ')
  assert.equal(renameLogs.at(-1).level, 'ok')
  const replay = Session.create('tui-rename-replay', JSON.parse(JSON.stringify(live.snapshotEvents())))
  const title = foldSessionTitle(replay.snapshotEvents())
  assert.equal(title.title, 'pinned smoke title')
  assert.deepEqual(title.messageSeqs, [])
  assert.deepEqual(title.source, { kind: 'user' })

  if (AgentModel) {
    // Exercise the TUI against the published selection projection, including
    // an unrequested pending choice that must survive a session replay.
    const projection = await titleCtx.sessionProjections.register(modelSelectionProjectionDefinition)
    const selectedSession = titleCtx.sessions.create('tui-official-model-selection')
    const model = new AgentModel(() => projection.stateOf(selectedSession), selectedSession,
      { provider: 'mock', model: 'mock-v1', reasoningEffort: 'high' })
    const app = {
      agent: { session: selectedSession, model },
      ctx: { agentDefaultModel: { async saveSelection() {} } },
      reasoningEffort: 'high',
      reasoningMetadata: async () => ({ entries: [{ id: 'low' }, { id: 'high' }] }),
      scheduleRender() {}, log() {}
    }
    await TuiApp.prototype.chooseEffort.call(app, 'low')
    assert.deepEqual(currentModelSelection(app.agent), { provider: 'mock', model: 'mock-v1', reasoningEffort: 'low' })
    app.modelPicker = { entries: [{ provider: 'mock', model: 'mock-text' }], selected: 0 }
    app.reasoningMetadata = async () => ({ entries: [] })
    await TuiApp.prototype.chooseModel.call(app)
    assert.deepEqual(model.current(), { provider: 'mock', model: 'mock-text' })
    const replay = Session.create('tui-official-model-replay', JSON.parse(JSON.stringify(selectedSession.snapshotEvents())))
    const restored = new AgentModel(() => projection.stateOf(replay), replay,
      { provider: 'mock', model: 'wrong-default', reasoningEffort: 'high' })
    assert.deepEqual(currentModelSelection({ model: restored, session: replay }), { provider: 'mock', model: 'mock-text' })
    assert.equal(TuiApp.prototype.currentEffort.call({ agent: { model: restored }, reasoningEffort: 'high' }), 'provider')
    console.log('✓ Harness official pending model/effort selection and cleared-effort replay passed')
  }
} finally {
  await titleCtx.fiber.dispose()
}
console.log('✓ Harness manual title uses the service and replays with its user source')

const { Client } = await import(runtimeRequire.resolve('@modelcontextprotocol/client'))
const { StdioClientTransport } = await import(runtimeRequire.resolve('@modelcontextprotocol/client/stdio'))
const projectRequire = createRequire(new URL('../package.json', import.meta.url))
const launcher = patch.match(/          - >-\n((?:            .*\n?)+)/)[1]
  .replace(/^            /gm, '').replace(/\n/g, ' ')
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['-e', launcher, projectRequire.resolve('chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js')],
  stderr: 'pipe'
})
const client = new Client({ name: 'tui-browser-regression', version: '1' }, { capabilities: {} })
let stderr = ''
transport.stderr.on('data', (chunk) => { stderr += String(chunk) })
try {
  await client.connect(transport)
  const { tools } = await client.listTools()
  assert.ok(tools.some((tool) => tool.name === 'list_pages'))
  assert.ok(tools.some((tool) => tool.name === 'take_snapshot'))
  assert.equal(stderr, '', 'MCP notices must not reach the terminal')
} finally {
  await client.close()
}
console.log('✓ Project Chrome MCP handshake and tool discovery passed without opening a browser')
