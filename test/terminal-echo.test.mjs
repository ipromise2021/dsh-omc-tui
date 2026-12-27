import assert from 'node:assert/strict'
import test from 'node:test'
import { TuiApp } from '../src/index.js'
import { visibleOf, truncateAnsi, wrapWithSpans } from '../src/renderer/ansi.js'
import { projectTranscript } from '../src/renderer/transcript.js'
import { InputRouter } from '../src/input/router.js'

function terminal(t) {
  const app = new TuiApp({ get() {} }, {})
  // Leave the test runner in control of stdout/stderr.
  for (const dispose of app.disposers.splice(0)) dispose()
  const frames = []
  app.agent = { session: { events: [] }, ctx: { get() {} }, status: 'idle' }
  app.terminalOpen = true
  app.screenRenderer.isAltScreen = true
  app.screenRenderer.stdout = { write(frame) { frames.push(frame) } }
  t.after(() => {
    app.terminalOpen = false
    clearTimeout(app.renderTimer)
    app.inputRouter.dispose()
  })
  app.reprojectDocument()
  app.render()
  frames.length = 0
  return { app, frames }
}

test('one read paints once and respects editing keys and Unicode boundaries', async t => {
  const { app, frames } = terminal(t)
  await app.handleInput(Buffer.from('中文🙂a\x1b[D好'))
  assert.equal(app.input, '中文🙂好a')
  assert.equal(frames.length, 1)
  assert.match(frames[0], /中文🙂好a/)
  assert.doesNotMatch(frames[0], /[\p{Cs}�]/u)
})

test('typing does not wait for, consume, or cancel the next transcript frame', async t => {
  const { app, frames } = terminal(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  app.active = true
  app.handleAssistantChunk({ type: 'text-delta', text: 'stream-output' })
  await app.handleInput(Buffer.from('草稿'))
  assert.equal(frames.length, 1)
  assert.match(frames[0], /草稿/)
  assert.doesNotMatch(frames[0], /stream-output/)
  t.mock.timers.tick(60)
  assert.match(frames.slice(1).join(''), /stream-output/)
  app.agent.session.events.push({ seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'durable-message' }] } })
  app.queueTranscriptProjection()
  await app.handleInput(Buffer.from('\x7f'))
  assert.match(frames.at(-1), /草/)
  assert.doesNotMatch(frames.at(-1), /durable-message/)
  t.mock.timers.tick(60)
  assert.match(frames.at(-1), /durable-message/)
})

test('the terminal cursor tracks the last visible input row after scrolling', t => {
  const { app, frames } = terminal(t)
  app.insertText('行\n'.repeat(14) + '尾')
  const row = app.screenRenderer.prevScreenLines.findIndex(line => visibleOf(line).includes('尾')) + 1
  assert.ok(row > 0)
  assert.ok(frames.at(-1).endsWith(`\x1b[${row};5H\x1b[?25h`))
})

test('soft wraps retain source offsets and locate the caret within wrapped words', t => {
  const { app } = terminal(t)
  app.input = '123456789012345   abcdefghijklmnop'
  app.cursor = 21
  app.inputFrame(27)
  assert.deepEqual(app.inputOffsets, [0, 18])
  assert.deepEqual([app.caretRow, app.caretCol], [1, 5])
})

test('wide glyphs and combining marks are measured once during ANSI truncation', t => {
  const segment = Intl.Segmenter.prototype.segment
  let calls = 0
  t.mock.method(Intl.Segmenter.prototype, 'segment', function (text) {
    calls++
    return segment.call(this, text)
  })
  assert.equal(truncateAnsi('中文👩‍💻é!!!', 7), '中文👩‍💻é\x1b[0m')
  assert.ok(calls <= 1)
})

test('a tail edit does not re-segment an entire long draft', t => {
  const { app } = terminal(t)
  app.insertText('中文🙂'.repeat(1000))
  const segment = Intl.Segmenter.prototype.segment
  let largest = 0
  t.mock.method(Intl.Segmenter.prototype, 'segment', function (text) {
    largest = Math.max(largest, text.length)
    return segment.call(this, text)
  })
  app.insertText('末')
  assert.ok(largest < 1000)
  assert.ok(app.screenRenderer.prevScreenLines.some(line => line.includes('末')))
})

test('completed Markdown blocks survive deltas, with correct spans after resize and replacement', t => {
  const { app } = terminal(t)
  app.active = true
  const answer = width => app.projectLiveStreamDocument(width).blocks.find(b => b.key === 'active-stream')
  app.streaming.text = '开头\n\n正文'
  const initial = answer(80)
  app.streaming.text += '追加'
  assert.equal(answer(80).rowSpans[0], initial.rowSpans[0])
  for (const part of ['\n| a | b |\n', '| --- | --- |\n', '| c | d |', '\n\n```js\n', 'const a = 1', '\n```\n', '尾'.repeat(300), '🙂']) {
    app.streaming.text += part
    const full = projectTranscript([], 80, { activeStream: app.activeStreamPayload() })
    assert.deepEqual(answer(80), full.blocks.find(b => b.key === 'active-stream'))
  }
  assert.ok(answer(40).rows.length > answer(80).rows.length)
  app.streaming.text = '新回复'
  assert.equal(answer(80).plainText, '新回复')
})

test('a standalone Ctrl+C cancels a stalled paste without dispatching its contents', () => {
  const tokens = []
  const router = new InputRouter({ app: { handleToken: key => tokens.push(key), handlePaste: () => assert.fail() } })
  router.processInput('\x1b[200~!partial\r')
  router.pasteLastActivityAt -= 1000
  router.processInput('\x03')
  router.processInput('a')
  assert.deepEqual(tokens, ['a'])
})

test('a lone Escape and following bracket have bounded waits', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const keys = []
  const router = new InputRouter({ app: { handleToken: key => keys.push(key) } })
  router.processInput('\x1b')
  t.mock.timers.tick(110)
  assert.deepEqual(keys, ['\x1b'])
  router.processInput('[')
  t.mock.timers.tick(350)
  assert.deepEqual(keys, ['\x1b', '['])
  router.dispose()
})

test('foreground shell output appears before exit and clears on backgrounding', t => {
  const { app } = terminal(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  app.activeBash = { id: 'test', output: '', status: 'running' }
  app.captureLocalBashOutput(app.activeBash, '输出中\x1b[2J\n')
  t.mock.timers.tick(40)
  assert.ok(app.screenRenderer.prevScreenLines.some(line => line.includes('输出中') && !line.includes('\x1b[2J')))
  app.activeBash = undefined
  app.render()
  assert.ok(!app.screenRenderer.prevScreenLines.some(line => line.includes('输出中')))
})

test('whitespace trimming preserves a grapheme with a variation selector at a wrap', () => {
  const { lines } = wrapWithSpans('abc   \ufe0fabcdefghi', 5)
  assert.deepEqual(lines, ['abc', ' \ufe0fabc', 'defgh', 'i'])
})

test('clearing a draft also paints within the current read while running', async t => {
  const { app, frames } = terminal(t)
  app.active = true
  await app.handleInput(Buffer.from('草稿'))
  await app.handleInput(Buffer.from('\x15'))
  assert.equal(frames.length, 2)
  assert.doesNotMatch(frames[1], /草稿/)
})

test('stalled paste shows a cancellation hint without disclosing the partial text', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { app, frames } = terminal(t)
  await app.handleInput(Buffer.from('\x1b[200~partial-secret'))
  t.mock.timers.tick(550)
  t.mock.timers.tick(40)
  assert.match(frames.join(''), /Ctrl\+C/)
  assert.doesNotMatch(frames.join(''), /partial-secret/)
  await app.handleInput(Buffer.from('\x03'))
  await app.handleInput(Buffer.from('继续'))
  assert.equal(app.input, '继续')
  assert.doesNotMatch(app.screenRenderer.prevScreenLines.join(''), /Ctrl\+C/)
})

test('search fields accept supplementary characters and erase whole graphemes', async t => {
  const { app } = terminal(t)
  await app.handleInput(Buffer.from('\x12中👩‍💻'))
  assert.equal(app.historySearch.query, '中👩‍💻')
  await app.handleInput(Buffer.from('\x7f'))
  assert.equal(app.historySearch.query, '中')
})

test('a delayed paste can finish after the hint without submitting control keys', async t => {
  const { app } = terminal(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  await app.handleInput(Buffer.from('\x1b[200~第一行\r'))
  t.mock.timers.tick(600)
  await app.handleInput(Buffer.from('第二行\x1b[20'))
  await app.handleInput(Buffer.from('1~。'))
  assert.equal(app.input, '第一行\n第二行。')
  assert.equal(app.history.length, 0)
  assert.doesNotMatch(app.screenRenderer.prevScreenLines.join(''), /Ctrl\+C/)
})
