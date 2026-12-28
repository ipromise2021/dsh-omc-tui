import { installSessions, createSession } from './fixtures/harness-session.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { TuiApp } from '../src/index.js'

const runtimeRequire = createRequire(resolve(process.env.DSH_RUNTIME_DIR ?? '.', 'package.json'))
const load = (name) => import(runtimeRequire.resolve(`@deepseek-ai/${name}`))
async function loadOptional(name) {
  let path
  try {
    path = runtimeRequire.resolve(`@deepseek-ai/${name}`)
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') return undefined
    throw error
  }
  return import(path)
}

const { Context } = await load('cordis')
const { createScope } = await loadOptional('dsh-scope') ?? {}
const { default: LocalJobs } = await loadOptional('dsh-jobs-local') ?? {}
const { default: UserQuestions } = await loadOptional('dsh-user-questions') ?? {}
const jobsTestOptions = { skip: !createScope || !LocalJobs ? 'runtime has no scoped Jobs registry' : false }
const questionsTestOptions = { skip: !createScope || !UserQuestions ? 'runtime has no scoped user questions service' : false }

async function createHarness(t, service) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await installSessions(ctx)
  await ctx.plugin((await load('dsh-agent')).default)
  await ctx.plugin(service, {})
  const createAgent = async (id) => {
    const agent = { id, session: await createSession(ctx, id), status: 'idle' }
    const scope = createScope(ctx, agent)
    agent.ctx = scope.ctx
    let detach
    if (typeof ctx.agents.register === 'function') {
      await ctx.agents.register(agent)
    } else {
      detach = ctx.agents.enter(agent)
      await ctx.agents.announce(agent, 'startup')
    }
    return {
      agent,
      dispose: async () => {
        detach?.()
        await scope.dispose()
      }
    }
  }
  const app = Object.assign(Object.create(TuiApp.prototype), {
    ctx,
    disposers: [],
    jobOutputCache: new Map(),
    tuiShellJobIds: new Set(),
    log() {},
    scheduleRender() {},
    ensureJobStatusTimer() {},
    refreshContextTokens() {},
  })
  return { ctx, app, createAgent }
}

test('Jobs list and cancel a Harness job and inspect its output without consuming model output', jobsTestOptions, async (t) => {
  const { ctx, app, createAgent } = await createHarness(t, LocalJobs)
  if (typeof ctx.jobs.readAt !== 'function') return t.skip('runtime has no independent job output reads')
  app.agent = (await createAgent('jobs-owner')).agent
  ctx.jobs.attachController('test producer controller')
  let producer
  const done = Promise.withResolvers()
  const id = ctx.jobs.start({
    kind: 'bash', label: 'test producer', owner: app.agent.id,
    run(job) {
      producer = job
      return { done: done.promise, cancel() { done.resolve({ status: 'killed' }) } }
    },
  })
  producer.append('first\n')

  app.openJobsPanel()
  assert.deepEqual(app.jobPanel.entries.map(({ id }) => id), [id])
  await app.inspectSelectedJob()
  assert.equal(app.jobPanel.output, 'first\n')
  assert.equal(ctx.jobs.read(id, app.agent.id).chunks[0].text, 'first\n')
  producer.append('second\n')
  await app.readSelectedJob()
  await app.readSelectedJob()
  assert.equal(app.jobPanel.output, 'first\nsecond\n')
  assert.equal(ctx.jobs.read(id, app.agent.id).chunks[0].text, 'second\n')
  await app.killSelectedJob()
  assert.equal((await ctx.jobs.wait(id, 100, app.agent.id)).status, 'killed')
})

test('Jobs refresh an open panel from official registration, output, and settlement events', jobsTestOptions, async (t) => {
  const { ctx, app, createAgent } = await createHarness(t, LocalJobs)
  if (typeof ctx.jobs.readAt !== 'function' || typeof ctx.jobs.events?.subscribe !== 'function') {
    return t.skip('runtime has no independent job output and event stream')
  }
  app.agent = (await createAgent('event-owner')).agent
  ctx.jobs.attachController('test producer controller')
  app.installJobsEvents()
  app.openJobsPanel()
  const done = Promise.withResolvers()
  let producer
  const id = ctx.jobs.start({
    kind: 'bash', label: 'event producer', owner: app.agent.id,
    run(job) {
      producer = job
      return { done: done.promise, cancel() { done.resolve({ status: 'killed' }) } }
    },
  })
  assert.equal(app.jobPanel.entries[0]?.id, id)
  await app.inspectSelectedJob()
  producer.append('event output\n')
  assert.equal(app.jobPanel.output, 'event output\n')
  app.jobPanel.outputFollow = false
  producer.append('queued while scrolled\n')
  assert.equal(app.jobPanel.output, 'event output\nqueued while scrolled\n')
  assert.equal(app.jobPanel.outputNewLines, 1)
  done.resolve({ status: 'completed' })
  await ctx.jobs.wait(id, 100, app.agent.id)
  assert.equal(app.jobPanel.entries[0].status, 'completed')
})

test('Backgrounded terminal shell registers under the active Harness session and forwards output', jobsTestOptions, async (t) => {
  const { ctx, app, createAgent } = await createHarness(t, LocalJobs)
  if (typeof ctx.jobs.readAt !== 'function') return t.skip('runtime has no independent job output reads')
  app.agent = (await createAgent('shell-owner')).agent
  app.installJobsEvents()
  const done = Promise.withResolvers()
  const shell = { id: 'local', command: 'echo test', status: 'running', output: 'before\n', done: done.promise }
  app.activeBash = shell
  app.backgroundBash(shell)
  app.captureLocalBashOutput(shell, 'after\n')
  done.resolve({ status: 'completed' })

  const [snapshot] = ctx.jobs.list(app.agent.id)
  assert.equal(snapshot?.id, shell.id)
  assert.equal(ctx.jobs.readAt(shell.id, 0, app.agent.id).chunks.map(({ text }) => text).join(''), 'before\nafter\n')
})

test('Attached foreground jobs stay hidden in the real Jobs registry until detached', jobsTestOptions, async (t) => {
  const { ctx, app, createAgent } = await createHarness(t, LocalJobs)
  if (typeof ctx.jobs.detach !== 'function') return t.skip('runtime has no attached foreground jobs')
  app.agent = (await createAgent('attached-owner')).agent
  ctx.jobs.attachController('test producer controller')
  app.installJobsEvents()
  app.openJobsPanel()
  const done = Promise.withResolvers()
  const id = ctx.jobs.start({
    kind: 'bash',
    label: 'foreground sleep',
    owner: app.agent.id,
    attached: true,
    run() {
      return { done: done.promise, cancel() { done.resolve({ status: 'killed' }) } }
    },
  })

  assert.deepEqual(app.jobSnapshots().map((job) => job.id), [])
  assert.deepEqual(app.jobPanel.entries.map((job) => job.id), [])
  assert.deepEqual(app.recentUsage().jobs.map((job) => job.id), [])

  ctx.jobs.detach(id, app.agent.id)
  assert.deepEqual(app.jobSnapshots().map((job) => job.id), [id])
  assert.deepEqual(app.jobPanel.entries.map((job) => job.id), [id])
  assert.deepEqual(app.recentUsage().jobs.map((job) => job.id), [id])

  done.resolve({ status: 'completed' })
  await ctx.jobs.wait(id, 100, app.agent.id)
  assert.equal(app.jobPanel.entries.length, 1)
  assert.equal(app.jobPanel.entries[0].status, 'completed')
})

test('Questions follow the active Agent across a session switch', questionsTestOptions, async (t) => {
  const { ctx, app, createAgent } = await createHarness(t, UserQuestions)
  if (typeof ctx.userQuestions.registerProvider === 'function') return t.skip('runtime uses the legacy question provider')
  const first = await createAgent('question-first')
  const second = await createAgent('question-second')
  app.agent = first.agent
  app.installQuestionHandler()
  const questions = [{ id: 'decision', question: 'Proceed?', options: [{ label: 'Yes' }] }]
  const answer = { answers: [{ id: 'decision', selected: ['Yes'] }] }
  const startQuestion = ctx.userQuestions.ask({ agent: first.agent, questions })
  assert.equal(app.questionPanel?.questions[0].id, 'decision')
  app.handleQuestionToken('1')
  assert.deepEqual(await startQuestion, answer)

  const outgoingQuestion = assert.rejects(ctx.userQuestions.ask({ agent: first.agent, questions }), /user cancelled the question/)
  app.commitSessionState({ handle: second })
  await outgoingQuestion
  assert.equal(app.questionPanel, undefined)
  await assert.rejects(ctx.userQuestions.ask({ agent: first.agent, questions }), { code: 'NO_PROVIDER' })
  await first.dispose()
  const switchedQuestion = ctx.userQuestions.ask({ agent: second.agent, questions })
  assert.equal(app.questionPanel?.questions[0].id, 'decision')
  app.handleQuestionToken('1')
  assert.deepEqual(await switchedQuestion, answer)
})

test('A blocking question displays the Harness deadline and closes when it expires', questionsTestOptions, async (t) => {
  const { ctx, app, createAgent } = await createHarness(t, UserQuestions)
  if (typeof ctx.userQuestions.watchTimeout !== 'function') return t.skip('runtime has no blocking question deadlines')
  app.agent = (await createAgent('question-deadline-owner')).agent
  app.installQuestionHandler()
  const logs = []
  app.log = (_, text) => logs.push(text)
  const questions = [{ id: 'decision', question: 'Proceed?', options: [{ label: 'Yes' }] }]

  const expired = assert.rejects(ctx.userQuestions.ask({ agent: app.agent, questions, timeoutMs: 1200 }), {
    code: 'ASK_TIMED_OUT'
  })
  // The first value arrives from the Host iterator, after the panel mounts.
  for (let index = 0; index < 40 && app.questionPanel?.timeoutSeconds === undefined; index += 1) {
    await delay(10)
  }
  assert.match(app.inputFrame(100).join('\n'), /Question expires in [12]s/)
  await expired
  assert.equal(app.questionPanel, undefined)
  assert.deepEqual(logs, ['Question timed out.'])

  app.handleQuestionToken('1')
  const next = ctx.userQuestions.ask({ agent: app.agent, questions, timeoutMs: 2000 })
  app.handleQuestionToken('1')
  assert.deepEqual(await next, { answers: [{ id: 'decision', selected: ['Yes'] }] })
  assert.equal(app.questionPanel, undefined)
})

test('An external cancellation closes a blocking question without reporting expiry', questionsTestOptions, async (t) => {
  const { ctx, app, createAgent } = await createHarness(t, UserQuestions)
  if (typeof ctx.userQuestions.watchTimeout !== 'function') return t.skip('runtime has no blocking question deadlines')
  app.agent = (await createAgent('question-cancel-owner')).agent
  app.installQuestionHandler()
  const logs = []
  app.log = (_, text) => logs.push(text)
  const cancel = new AbortController()
  const questions = [{ id: 'decision', question: 'Proceed?', options: [{ label: 'Yes' }] }]
  const cancelled = assert.rejects(ctx.userQuestions.ask({
    agent: app.agent, questions, timeoutMs: 2000, signal: cancel.signal
  }), { code: 'ASK_ABORTED' })
  cancel.abort()
  await cancelled
  assert.equal(app.questionPanel, undefined)
  assert.deepEqual(logs, [])
})

test('The Host rejects a late selection even before its timeout callback can run', questionsTestOptions, async (t) => {
  const { ctx, app, createAgent } = await createHarness(t, UserQuestions)
  if (typeof ctx.userQuestions.watchTimeout !== 'function') return t.skip('runtime has no blocking question deadlines')
  app.agent = (await createAgent('question-deadline-race')).agent
  app.installQuestionHandler()
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const questions = [{ id: 'decision', question: 'Proceed?', options: [{ label: 'Yes' }] }]
  const expired = assert.rejects(ctx.userQuestions.ask({ agent: app.agent, questions, timeoutMs: 1000 }), {
    code: 'ASK_TIMED_OUT'
  })
  assert.ok(app.questionPanel)
  now += 1001
  app.handleQuestionToken('1')
  await expired
  assert.equal(app.questionPanel, undefined)
})

test('Switching sessions rejects a late request from the detached legacy provider', async () => {
  const registered = new Map()
  const agentHandle = (id) => {
    const service = {
      registerProvider(provider) {
        registered.set(id, provider)
        return () => registered.delete(id)
      },
    }
    return { agent: {
      session: { id },
      ctx: { get: (name) => name === 'userQuestions' ? service : undefined },
    } }
  }
  const first = agentHandle('legacy-first')
  const second = agentHandle('legacy-second')
  const app = Object.assign(Object.create(TuiApp.prototype), { agent: first.agent, scheduleRender() {} })
  app.installQuestionHandler()
  assert.deepEqual([...registered.keys()], ['legacy-first'])
  const detachedProvider = registered.get('legacy-first')
  app.commitSessionState({ handle: second })
  assert.deepEqual([...registered.keys()], ['legacy-second'])
  const questions = [{ id: 'decision', question: 'Proceed?', options: [{ label: 'Yes' }] }]
  const answer = registered.get('legacy-second').ask({ questions })
  const panel = app.questionPanel
  await assert.rejects(detachedProvider.ask({ questions }), /user cancelled the question/)
  assert.equal(app.questionPanel, panel)
  app.handleQuestionToken('1')
  assert.deepEqual(await answer, { answers: [{ id: 'decision', selected: ['Yes'] }] })
})

test('effective Harness permissions follow sandbox policy changes after a named preset', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await installSessions(ctx)
  await ctx.plugin((await load('dsh-agent')).default)
  ctx.provide('shell', { sandboxMode: 'workspace-write' })
  await ctx.plugin((await load('dsh-user-approval')).default, { policy: 'ask' })
  await ctx.plugin((await load('dsh-permission-presets')).default, { presets: {
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    'read-only': { sandbox: 'read-only', approval: 'ask' }
  } })
  const session = await createSession(ctx, 'tui-permissions')
  const app = Object.assign(Object.create(TuiApp.prototype), { ctx, agent: { session }, scheduleRender() {} })
  ctx.on('session/event', (source, event) => app.onSessionEvent(source, event))
  session.append('permission/preset', { preset: 'workspace-write' })
  session.append('sandbox/mode', { mode: 'read-only' })
  assert.equal(ctx.permissionPresets.current(session), 'read-only')
  assert.equal(app.permissionName, 'read-only')
})

const workspace = await loadOptional('dsh-workspace')
test('multi-directory workspace follows the active root for references, completion and exports', {
  skip: !workspace?.EnvironmentResourcesInvalidError && 'runtime has no multi-directory environments'
}, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-tui-roots-'))
  const ctx = new Context()
  try {
    const dirs = ['alpha', 'beta'].map(name => join(root, name))
    for (const [i, dir] of dirs.entries()) {
      await mkdir(dir)
      await writeFile(join(dir, 'note.md'), 'directory ' + i)
      await writeFile(join(dir, 'only-' + i), '')
    }
    await installSessions(ctx)
    await ctx.plugin((await load('dsh-storage')).default)
    await ctx.plugin(await load('dsh-storage-json'), { root: join(root, 'storage') })
    await ctx.plugin(await load('dsh-storage-domain'), { backend: 'json' })
    await ctx.plugin(await load('dsh-session-persistence-jsonl'), { root: join(root, 'sessions') })
    await ctx.plugin(workspace.default)
    await ctx.plugin((await load('dsh-fs-local')).default, { cwd: dirs[0] })
    await ctx.plugin((await load('dsh-working-directory')).default, { defaultDirectory: dirs[0] })
    const registry = ctx.workspaceRegistry
    const record = await registry.create(dirs[0], 'two roots')
    const environment = await registry.environments.setResources(record.defaultEnvironmentId,
      dirs.map(path => ({ kind: 'dir', path })))
    const agent = { ctx, session: await createSession(ctx, 'two-roots'), inject() {} }
    const app = Object.assign(Object.create(TuiApp.prototype), { agent, currentFileQuery: 'only-', scheduleRender() {} })
    assert.equal(environment.resources.length, 2)
    for (const [i, resource] of environment.resources.entries()) {
      await ctx.workingDirectory.set(agent, resource.path)
      const other = i === 0 ? 'beta' : 'alpha'
      const expanded = await app.expandFileReferences(`@note.md @../${other}/note.md`)
      assert.ok(expanded.text.includes('directory ' + i))
      assert.deepEqual(expanded.missing, [`../${other}/note.md`])
      await app.refreshFilePicker('', 'only-')
      assert.deepEqual(app.filePicker.entries.map(entry => entry.name), ['only-' + i])
      assert.equal(app.resolveExportDirectoryInput('out'), join(dirs[i], 'out'))
    }
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
