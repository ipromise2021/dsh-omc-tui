import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { TuiApp } from '../src/index.js'
import { handleCompact } from '../src/commands/compact.js'

function agent(id) {
  return { status: 'idle', ctx: { get() {} }, session: { id, header: { id, cwd: process.cwd() }, events: [] } }
}

function terminal(t, ctx = {}) {
  const app = new TuiApp({ get() {}, ...ctx }, {})
  for (const dispose of app.disposers.splice(0)) dispose()
  app.agent = agent('A')
  app.scheduleRender = () => {}
  app.log = () => {}
  app.appendHistory = app.touchMru = () => {}
  t.after(() => {
    clearInterval(app.statuslineJobTimer)
    clearTimeout(app.imageFlushTimer)
    app.inputRouter.dispose()
  })
  return app
}

test('shell output stays literal while typed file references still expand', async t => {
  const app = terminal(t)
  const received = Promise.withResolvers()
  app.agent.followup = message => received.resolve(message.content[0].text)
  app.lastBashCommand = 'example'
  app.finishBash(0, '@package.json')
  assert.equal(await received.promise, '! example\n@package.json')
  assert.match((await app.expandFileReferences('@package.json')).text, /dsh:file_ref_start/)
})

test('a second foreground command keeps the first in exit checks', { skip: process.platform === 'win32' }, async t => {
  const app = terminal(t)
  app.runBash('sleep 5')
  const first = app.activeBash
  try {
    app.runBash('printf second')
    await app.activeBash.done
    assert.ok(app.runningExitJobs().some(job => job.id === first.id))
  } finally {
    await app.stopLocalJob(first)
    await app.stopRunningJobs()
  }
})

test('stopping a foreground job does not submit its partial output', { skip: process.platform === 'win32' }, async t => {
  const app = terminal(t)
  const sent = []
  app.agent.followup = message => sent.push(message)
  app.runBash('sleep 5')
  const job = app.activeBash
  await app.stopRunningJobs()
  await job.done
  await setImmediate()
  assert.equal(job.status, 'killed')
  assert.equal(sent.length, 0)
})

test('image validation belongs to the draft where it started', async t => {
  const check = Promise.withResolvers()
  const app = terminal(t, { get(key) { if (key === 'attachments') return { validateImage: () => check.promise } } })
  const paste = app.acceptImage({ name: 'A.png', data: Buffer.from('image') })
  app.commitSessionState({ handle: { agent: agent('B') }, usage: {} })
  check.resolve()
  await paste
  assert.deepEqual(app.pendingImages, [])
})

for (const action of ['answer', 'cancel']) {
  test(`question ${action} restores the composer draft and cursor`, async t => {
    const app = terminal(t)
    app.input = '下一条消息'
    app.cursor = 2
    app.selection = { start: 1, end: 2 }
    const answer = app.openQuestion({ questions: [{ question: 'Why?' }] })
    if (action === 'answer') {
      await app.handleInput(Buffer.from('abc\r'))
      await answer
    } else {
      app.handleToken('\x1b')
      await assert.rejects(answer, /cancelled/)
    }
    assert.equal(app.input, '下一条消息')
    assert.equal(app.cursor, 2)
    assert.deepEqual(app.selection, { start: 1, end: 2 })
  })
}

test('file preparation cannot reorder consecutive messages', async t => {
  const app = terminal(t)
  const sent = []
  app.agent.followup = message => sent.push(message.content[0].text.split(' ')[0])
  await Promise.all([app.submitUserMessage('first @package.json'), app.submitUserMessage('second')])
  assert.deepEqual(sent, ['first', 'second'])
})

for (const key of ['\x03', '\x1b']) {
  test(`registry command ignores ordinary stdin until explicit cancel ${JSON.stringify(key)}`, async t => {
    const done = Promise.withResolvers()
    let signal
    const app = terminal(t, { commands: {
      find: () => true,
      execute(_agent, _line, _images, abortSignal) { signal = abortSignal; return done.promise }
    } })
    const command = app.runCommand('/demo')
    try {
      process.stdin.emit('data', Buffer.from('x'))
      assert.equal(signal.aborted, false)
      app.handleToken(key)
      assert.equal(signal.aborted, true)
    } finally {
      done.resolve({ result: { kind: 'success' } })
      await command
    }
  })
}

test('mixed image input retains text on both sides, including split UTF-8', async t => {
  const app = terminal(t)
  const input = Buffer.from('前\x1b]1337;File=inline=1:YQ==\x07后')
  await app.handleInput(input.subarray(0, 1))
  await app.handleInput(input.subarray(1, -1))
  await app.handleInput(input.subarray(-1))
  assert.equal(app.input, '前后')
  assert.equal(app.pendingImages.length, 1)
})

test('compact errors never produce a success card', async t => {
  const app = terminal(t, { commands: {
    find: () => true,
    execute: async () => ({ result: { kind: 'error', text: 'mock failure' } })
  } })
  const output = []
  app.log = (level, text) => output.push([level, text])
  app.appendLocalOutput = entry => output.push([entry.level, entry.text])
  await handleCompact(app, '/compact')
  assert.deepEqual(output, [['error', 'mock failure']])
})

test('a split image header is recognized after normal keys', async t => {
  const app = terminal(t)
  await app.handleInput(Buffer.from('a\x1b]13'))
  await app.handleInput(Buffer.from('37;File=inline=1:YQ==\x07b'))
  assert.equal(app.input, 'ab')
  assert.equal(app.pendingImages.length, 1)
})

test('a partial image never completes into a new session', async t => {
  const app = terminal(t)
  await app.handleInput(Buffer.from('\x1b]1337;File=inline=1:YQ'))
  app.commitSessionState({ handle: { agent: agent('B') }, usage: {} })
  await app.handleInput(Buffer.from('==\x07b'))
  assert.deepEqual(app.pendingImages, [])
  assert.equal(app.input, 'b')
})

test('image persistence interrupted by a session switch cannot attach to the next draft', async t => {
  const app = terminal(t)
  const started = Promise.withResolvers()
  const saved = Promise.withResolvers()
  app.persistImageDrafts = () => { started.resolve(); return saved.promise }
  const submission = app.submitUserMessage('inspect', [], [{ name: 'A.png' }])
  await started.promise
  app.commitSessionState({ handle: { agent: agent('B') }, usage: {} })
  saved.resolve([])
  await submission
  assert.deepEqual(app.pendingImages, [])
})

test('a split image introducer keeps its original session', async t => {
  const app = terminal(t)
  await app.handleInput(Buffer.from('\x1b]13'))
  app.commitSessionState({ handle: { agent: agent('B') }, usage: {} })
  await app.handleInput(Buffer.from('37;File=inline=1:YQ==\x07b'))
  assert.deepEqual(app.pendingImages, [])
  assert.equal(app.input, 'b')
})

test('Enter during image validation cannot send text without its image', async t => {
  const check = Promise.withResolvers()
  const app = terminal(t, { get(key) { if (key === 'attachments') return { validateImage: () => check.promise } } })
  const sent = []
  app.agent.followup = message => sent.push(message)
  await app.handleInput(Buffer.from('inspect\x1b]1337;File=inline=1:YQ==\x07\r'))
  await setImmediate()
  assert.equal(sent.length, 0)
  assert.equal(app.input, 'inspect')
  check.resolve()
  await setImmediate()
  assert.equal(app.pendingImages.length, 1)
  assert.equal(app.input, 'inspect')
})
