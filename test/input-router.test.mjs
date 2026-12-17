import assert from 'node:assert/strict'
import { InputRouter } from '../src/input/router.js'
import { TuiApp } from '../src/index.js'

let mouseEvents = []
let pasteEvents = []
let pageEvents = []
let navEvents = []
let tokenEvents = []
let historyNavCalled = false

const mockApp = {
  onMouseWheel(ev) { mouseEvents.push(ev) },
  onMouseDown(ev) { mouseEvents.push(ev) },
  onMouseMove(ev) { mouseEvents.push(ev) },
  onMouseUp(ev) { mouseEvents.push(ev) },
  handlePaste(text) { pasteEvents.push(text) },
  onPageUp() { pageEvents.push('up') },
  onPageDown() { pageEvents.push('down') },
  onNavigateUserMessage(dir) { navEvents.push(dir) },
  handleToken(tok) { tokenEvents.push(tok) },
  historyNav() { historyNavCalled = true }
}

const router = new InputRouter({ app: mockApp })

// 1. SGR Mouse Wheel Up and Down
router.processInput('\x1b[<64;20;10M')
router.processInput('\x1b[<65;20;10M')

assert.equal(mouseEvents.length, 2)
assert.equal(mouseEvents[0].type, 'wheel')
assert.equal(mouseEvents[0].deltaY, -2)
assert.equal(mouseEvents[1].deltaY, 2)
assert.equal(historyNavCalled, false, 'Mouse wheel MUST NEVER trigger historyNav')
assert.equal(tokenEvents.length, 0, 'Mouse wheel MUST NOT leak raw tokens')

// 2. SGR Mouse Drag Selection Cycle
mouseEvents = []
router.processInput('\x1b[<0;10;5M')  // press left button at col 9, row 4
router.processInput('\x1b[<32;15;5M') // move with button held to col 14, row 4
router.processInput('\x1b[<0;20;5m')  // release button at col 19, row 4

assert.equal(mouseEvents.length, 3)
assert.equal(mouseEvents[0].action, 'press')
assert.equal(mouseEvents[0].col, 9)
assert.equal(mouseEvents[0].row, 4)

assert.equal(mouseEvents[1].action, 'move')
assert.equal(mouseEvents[1].col, 14)

assert.equal(mouseEvents[2].action, 'release')
assert.equal(mouseEvents[2].col, 19)

// 3. Focus In / Out silently consumed
router.processInput('\x1b[I')
router.processInput('\x1b[O')
assert.equal(tokenEvents.length, 0, 'Focus sequences must be silently ignored')

// 4. Bracketed Paste
router.processInput('\x1b[200~const a = 123;\x1b[201~')
assert.deepEqual(pasteEvents, ['const a = 123;'])

// Pasting into a masked form field must leave the ordinary composer draft alone.
{
  const app = Object.assign(Object.create(TuiApp.prototype), {
    input: 'existing draft',
    cursor: 14,
    providerPanel: {
      view: 'form',
      formField: 3,
      formDraft: { api: 'openai', apiKey: '', models: [] }
    },
    scheduleRender() {}
  })
  const formRouter = new InputRouter({ app })
  formRouter.processInput('\t\x1b[200~mock-form-value\r\n\x1b[201~')
  assert.equal(app.providerPanel.formDraft.apiKey, 'mock-form-value', 'Paste should fill the focused API Key')
  assert.equal(app.input, 'existing draft', 'Pasted form value must stay out of the composer')
  formRouter.processInput('\t\x1b[200~a\x1b[201~')
  assert.deepEqual(app.providerPanel.formDraft.models, [], 'Paste cannot invoke a model-list shortcut')
  assert.equal(app.input, 'existing draft')
  formRouter.dispose()
}

// 5. PageUp / PageDown & User Nav
router.processInput('\x1b[5~')
router.processInput('\x1b[6~')
assert.deepEqual(pageEvents, ['up', 'down'])

router.processInput('\x1b[1;6A')
router.processInput('\x1b[1;6B')
assert.deepEqual(navEvents, [-1, 1])

// 6. Regular typing and escape keys
tokenEvents = []
router.processInput('hello\r')
assert.deepEqual(tokenEvents, ['h', 'e', 'l', 'l', 'o', '\r'])

tokenEvents = []
router.processInput('\x1b\r')
router.processInput('\x1b')
router.processInput('\r')
assert.deepEqual(tokenEvents, ['\x1b\r', '\x1b\r'], 'Alt+Enter must reach the app as one key')

// 7. X10 Standard Mouse Protocol Wheel
mouseEvents = []
tokenEvents = []
historyNavCalled = false
// \x1b[M followed by (64 + 32 = 96 = '`'), (col 10 + 32 + 1 = 43 = '+'), (row 5 + 32 + 1 = 38 = '&')
router.processInput('\x1b[M`+&')
assert.equal(mouseEvents.length, 1)
assert.equal(mouseEvents[0].type, 'wheel')
assert.equal(mouseEvents[0].deltaY, -2)
assert.equal(historyNavCalled, false, 'X10 mouse wheel must never trigger historyNav')
assert.equal(tokenEvents.length, 0, 'X10 mouse wheel must never leak characters to input')

// 7.1 urxvt 1015 mouse reports are numeric CSI sequences. They must be
// recognized before generic CSI key handling or their bytes reach the editor.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b[96;20;10M')
assert.equal(mouseEvents.length, 1)
assert.equal(mouseEvents[0].type, 'wheel')
assert.equal(mouseEvents[0].deltaY, -2)
assert.deepEqual(tokenEvents, [], 'urxvt mouse reports must not leak raw tokens to input')

// The same report may arrive after an idle gap between chunks.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b[96;20;')
await new Promise((resolve) => setTimeout(resolve, 60))
router.processInput('10M')
assert.equal(mouseEvents.length, 1, 'Split urxvt mouse reports must still dispatch')
assert.deepEqual(tokenEvents, [], 'Split urxvt mouse reports must not leak into input')

// 8. Delayed split Escape Sequence across chunks (SGR Mouse)
mouseEvents = []
tokenEvents = []
router.processInput('\x1b[<64;2')
await new Promise((resolve) => setTimeout(resolve, 60))
router.processInput('0;10M')
assert.equal(mouseEvents.length, 1, 'Delayed SGR mouse input must be parsed successfully across chunk boundary')
assert.equal(mouseEvents[0].type, 'wheel')
assert.equal(tokenEvents.length, 0, 'Delayed partial mouse input must never leak as raw tokens')

// 8.1 A permanently truncated SGR report must not poison later typing
mouseEvents = []
tokenEvents = []
router.processInput('\x1b[<35;94;')
await new Promise((resolve) => setTimeout(resolve, 60))
router.processInput('123')
router.processInput('hello')
assert.deepEqual(tokenEvents, ['1', '2', '3', 'h', 'e', 'l', 'l', 'o'], 'Typing after a truncated SGR report must remain intact')
assert.equal(mouseEvents.length, 0, 'A truncated SGR report must not create a mouse event')

// 8.2 A permanently truncated X10 report expires without swallowing typing
mouseEvents = []
tokenEvents = []
router.processInput('\x1b[M`+')
await new Promise((resolve) => setTimeout(resolve, 60))
router.processInput('abc')
assert.deepEqual(tokenEvents, ['a', 'b', 'c'], 'Typing after a truncated X10 report must remain intact')
assert.equal(mouseEvents.length, 0, 'An expired X10 report must not create a mouse event')

// 8.3 VS Code can deliver Escape before the rest of an SGR wheel report after
// idle. Once Escape has timed out, the bare report must still be consumed.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 60))
router.processInput('[<65;62;38M')
assert.equal(mouseEvents.length, 1, 'A bare SGR wheel remainder must be parsed')
assert.equal(mouseEvents[0].type, 'wheel')
assert.equal(mouseEvents[0].deltaY, 2)
assert.deepEqual(tokenEvents, [], 'The delayed Escape must remain part of the mouse report')

// 8.3.1 Some terminal bridges split the delayed bare remainder one byte
// further: ESC times out, then [ arrives before the rest of the SGR report.
// The report body must not leak into the composer.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 180))
router.processInput('[')
router.processInput('<0;115;42M')
assert.equal(mouseEvents.length, 1, 'A three-part SGR mouse report must be parsed')
assert.equal(mouseEvents[0].type, 'mouse')
assert.deepEqual(tokenEvents, ['\x1b'], 'Only the independently expired Escape may reach the app')

// After an idle period VS Code can delay the `[` and SGR body longer than the
// ordinary Escape timeout. The complete report must still be consumed.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 350))
router.processInput('[')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('<64;112;26M')
assert.equal(mouseEvents.length, 1, 'Delayed idle SGR mouse report must be parsed')
assert.equal(mouseEvents[0].type, 'wheel')
assert.deepEqual(tokenEvents, ['\x1b'], 'Delayed SGR report body must never enter the composer')

// An arrow key can be split at the same boundary after terminal wake. Its
// remainder must be delivered as one key, never typed as visible [A text.
tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('[A')
assert.deepEqual(tokenEvents, ['\x1b', '\x1b[A'])

tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('[')
router.processInput('D')
assert.deepEqual(tokenEvents, ['\x1b', '\x1b[D'], 'Three-part arrow keys must not leak a bracket or letter')

tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('[1;3')
router.processInput('C')
assert.deepEqual(tokenEvents, ['\x1b', '\x1b[1;3C'], 'A delayed modified arrow key must stay intact')

mouseEvents = []
tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('[96;20;')
router.processInput('10M')
assert.equal(mouseEvents.length, 1, 'A delayed urxvt wheel report must still dispatch')
assert.deepEqual(tokenEvents, ['\x1b'], 'A delayed urxvt wheel report must not reach the editor')

// 8.4 A CSI or SGR mouse report split after the ESC [ introducer must survive
// an arbitrary idle gap. Terminals write the introducer and the report body
// separately, and consuming the introducer as Alt+[ leaks the body as text.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b[')
await new Promise((resolve) => setTimeout(resolve, 80))
router.processInput('<64;20;10M')
assert.equal(mouseEvents.length, 1, 'SGR wheel split after ESC [ must still parse as mouse input')
assert.equal(mouseEvents[0].type, 'wheel')
assert.deepEqual(tokenEvents, [], 'The split SGR body must never leak into the composer')

mouseEvents = []
tokenEvents = []
router.processInput('\x1b[1;3')
await new Promise((resolve) => setTimeout(resolve, 80))
router.processInput('D')
assert.deepEqual(tokenEvents, ['\x1b[1;3D'], 'A split modified arrow key must be delivered intact')

mouseEvents = []
tokenEvents = []
navEvents = []
router.processInput('\x1b[1;6')
await new Promise((resolve) => setTimeout(resolve, 80))
router.processInput('A')
assert.deepEqual(navEvents, [-1], 'A split user-message navigation key must dispatch once')

mouseEvents = []
tokenEvents = []
pageEvents = []
router.processInput('\x1b[5')
await new Promise((resolve) => setTimeout(resolve, 80))
router.processInput('~')
assert.deepEqual(pageEvents, ['up'], 'A split PageUp sequence must dispatch once')

// Resume projection can delay the SGR body beyond the generic CSI timeout.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b[')
await new Promise((resolve) => setTimeout(resolve, 210))
router.processInput('<65;29;29M')
assert.equal(mouseEvents.length, 1, 'A late wheel body after ESC [ must still scroll')
assert.deepEqual(tokenEvents, [], 'A late wheel body must not appear in the composer')

// A stall during restore releases a whole wheel burst, and the bridge can cut
// the report anywhere: the remainder then arrives as bare SGR bodies with no
// introducer at all. Every report must scroll, and none of it may be typed.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b[')
await new Promise((resolve) => setTimeout(resolve, 210))
router.processInput('<65;7;26M<65;7;26M<65;7;26M')
assert.equal(mouseEvents.length, 3, 'A late wheel burst must scroll once per report')
assert.deepEqual(tokenEvents, [], 'A late wheel burst must not appear in the composer')

// A single flushed Escape is also the head of a wheel report, so the same
// window stays open for the body that follows it.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('<65;7;26M')
assert.equal(mouseEvents.length, 1, 'A wheel body after a lone Escape must still scroll')
assert.deepEqual(
  tokenEvents,
  ['\x1b'],
  'Only the Escape key itself may reach the app when the body arrives after it'
)

// The burst can keep arriving in later reads; the window stays open until it stops.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b[')
await new Promise((resolve) => setTimeout(resolve, 210))
router.processInput('<65;7;26M<65;7;26M')
await new Promise((resolve) => setTimeout(resolve, 40))
router.processInput('<65;7;26M')
assert.equal(mouseEvents.length, 3, 'A burst split across reads must still scroll every report')
assert.deepEqual(tokenEvents, [], 'A split burst must not appear in the composer')

// A lone flushed Escape can head a bubble of reports just as `ESC [` can, so a
// burst that follows it must scroll every tick instead of being typed.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('<65;1;21M<65;1;21M<65;1;21M')
assert.equal(mouseEvents.length, 3, 'A burst after a lone Escape must scroll once per report')
assert.deepEqual(tokenEvents, ['\x1b'], 'A burst after a lone Escape must not reach the composer')

// Ordinary typing after an abandoned prefix is never mistaken for a report,
// because a report body always carries its `<` and the `c`/`x`/`y` separators.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b[')
await new Promise((resolve) => setTimeout(resolve, 210))
router.processInput('<div>')
assert.deepEqual(tokenEvents, ['<', 'd', 'i', 'v', '>'], 'Typing "<div>" after a prefix timeout must stay ordinary input')
assert.equal(mouseEvents.length, 0, 'Ordinary typing must not dispatch a mouse event')

// 8.5 A lone Escape must still flush after the grace window: the incomplete
// prefix wait must never swallow the Escape key itself.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 200))
assert.deepEqual(tokenEvents, ['\x1b'], 'A lone Escape must reach the composer after the grace window')

// 8.6 Alt+O stays a real key: its SS3-shaped byte pair must flush after the
// bounded grace window instead of waiting forever for a continuation.
mouseEvents = []
tokenEvents = []
router.processInput('\x1bO')
await new Promise((resolve) => setTimeout(resolve, 220))
assert.deepEqual(tokenEvents, ['\x1bO'], 'Alt+O must flush as its own token after the grace window')

// 8.7 A rapid double Escape must still deliver two separate Escape keys.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b')
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 220))
assert.deepEqual(tokenEvents, ['\x1b', '\x1b'], 'A double Escape must not collapse into one token')

// 8.8 An abandoned generic CSI prefix must expire before later typing arrives.
// SGR reports retain their separate unbounded path because they have a final M/m.
mouseEvents = []
tokenEvents = []
router.processInput('\x1b[1;6')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('a')
assert.deepEqual(tokenEvents, ['a'], 'An expired CSI prefix must not consume the next typed character')

// 9. Split Bracketed Paste across chunks
pasteEvents = []
router.processInput('\x1b[200~function test() {')
router.processInput('\n  return 42;\n}\x1b[201~')
assert.deepEqual(pasteEvents, ['function test() {\n  return 42;\n}'])

// 10. Split Bracketed Paste with closing ESC[201~ split across chunk boundaries
pasteEvents = []
router.processInput('\x1b[200~hello world\x1b[20')
router.processInput('1~')
assert.deepEqual(pasteEvents, ['hello world'], 'Bracketed paste with split closing marker must resolve successfully')
assert.equal(router.inPaste, false, 'inPaste must be reset to false')

// A question can time out while the terminal is still transmitting an answer.
tokenEvents = []
pasteEvents = []
mockApp.questionPanel = {}
router.processInput('\x1b[200~answer for the old question')
mockApp.questionPanel = undefined
router.processInput('\x1b[201~r')
assert.deepEqual(pasteEvents, [], 'closing the question must discard its pending paste')
assert.deepEqual(tokenEvents, ['r'], 'the first key after a discarded paste still belongs to the composer')

mockApp.questionPanel = {}
router.processInput('\x1b[2')
mockApp.questionPanel = undefined
router.processInput('00~answer for the old question\x1b[201~')
assert.deepEqual(pasteEvents, [], 'a split opening marker must keep the original question owner')

tokenEvents = []
mockApp.questionPanel = {}
router.processInput('\x1b')
mockApp.questionPanel = {}
await new Promise(resolve => setTimeout(resolve, 200))
assert.deepEqual(tokenEvents, [], 'a buffered Escape must not cancel a replacement question')
router.processInput('\x1b')
await new Promise(resolve => setTimeout(resolve, 200))
assert.deepEqual(tokenEvents, ['\x1b'], 'Escape still cancels the question it belongs to')
delete mockApp.questionPanel

pasteEvents = []
mockApp.agent = {}
router.processInput('\x1b[200~draft from the old session')
mockApp.agent = {}
router.processInput('\x1b[201~')
assert.deepEqual(pasteEvents, [], 'switching sessions must discard the outgoing paste')
delete mockApp.agent

// A paste start without its closing marker must not leave the composer
// permanently unresponsive after the terminal has been asleep for hours.
tokenEvents = []
pasteEvents = []
router.processInput('\x1b[200~unfinished paste')
router.pasteLastActivityAt = Date.now() - 48 * 60 * 60 * 1000
router.processInput('ready\x1b[A')
assert.deepEqual(tokenEvents, ['r', 'e', 'a', 'd', 'y', '\x1b[A'], 'the first input after stale paste must work')
assert.deepEqual(pasteEvents, [], 'an incomplete paste must be discarded')
assert.equal(router.inPaste, false)

mouseEvents = []
router.processInput('\x1b[200~still unfinished')
router.pasteStartedAt = Date.now() - 6 * 60 * 1000
router.processInput('\x1b[<0;10;5M')
assert.equal(mouseEvents.length, 1, 'a mouse click must recover even if stale paste saw recent activity')
assert.equal(router.inPaste, false)

// 11. Alt/Option and Meta key sequence dispatch
tokenEvents = []
router.processInput('\x1bb') // Alt+Left (iTerm2/Emacs)
router.processInput('\x1bf') // Alt+Right (iTerm2/Emacs)
router.processInput('\x1b\x7f') // Alt+Backspace
router.processInput('\x1b\x1b[D') // Meta+Left (macOS Terminal)
router.processInput('\x1b\x1b[C') // Meta+Right (macOS Terminal)
router.processInput('\x1b[1;3D') // Alt+Left (xterm)
router.processInput('\x1b[1;3C') // Alt+Right (xterm)
assert.deepEqual(tokenEvents, [
  '\x1bb',
  '\x1bf',
  '\x1b\x7f',
  '\x1b\x1b[D',
  '\x1b\x1b[C',
  '\x1b[1;3D',
  '\x1b[1;3C'
], 'Alt and Meta sequences must be dispatched intact to app.handleToken')

// 12. Terminal reports (device attributes, DEC private mode replies, OSC/DCS
// answers) are delivered asynchronously — typically right after focus, resize,
// wake or an external editor — and must never self-insert into the composer.
tokenEvents = []
router.processInput('\x1b[?1;2c')            // Primary device attributes
router.processInput('\x1b[>0;95;0c')         // Secondary device attributes
router.processInput('\x1b[?2004;1$y')        // DECRPM: bracketed paste enabled
router.processInput('\x1b[?2026;2$y')        // DECRPM: synchronized output
router.processInput('\x1b[>4;2m')            // modifyOtherKeys reply
router.processInput('\x1b[?u')               // Kitty keyboard flags reply
router.processInput('\x1b]11;rgb:0000/0000/0000\x07')       // OSC 11 background
router.processInput('\x1b]10;rgb:ffff/ffff/ffff\x1b\\')     // OSC 10 with ST
router.processInput('\x1bP1$r0m\x1b\\')                  // DECRQSS reply
router.processInput('\x1b[12;34R')           // CPR stays one ignored token
assert.deepEqual(tokenEvents, ['\x1b[12;34R'],
  'DEC private, OSC and DCS reports must be consumed, never typed')

// 12.1 A private-mode reply split across chunks must still be consumed whole.
tokenEvents = []
router.processInput('\x1b[?2004;')
await new Promise((resolve) => setTimeout(resolve, 40))
router.processInput('1$y')
assert.deepEqual(tokenEvents, [], 'A split DEC private-mode reply must not leak')

// 12.2 An abandoned private-mode prefix expires without eating later typing.
tokenEvents = []
router.processInput('\x1b[?2004;1')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('abc')
assert.deepEqual(tokenEvents, ['a', 'b', 'c'], 'An expired private CSI prefix must not consume typing')

// 12.3 A split OSC reply must be consumed across the chunk boundary.
tokenEvents = []
router.processInput('\x1b]11;rgb:00')
await new Promise((resolve) => setTimeout(resolve, 40))
router.processInput('00/0000/0000\x07')
assert.deepEqual(tokenEvents, [], 'A split OSC reply must not leak into the composer')

// 12.4 A focus report whose leading Escape was flushed early is still consumed.
tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('[I')
assert.deepEqual(tokenEvents, ['\x1b'], 'Only the early Escape may reach the app; focus-in is consumed')

tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('[?1;2c')
assert.deepEqual(tokenEvents, ['\x1b'], 'Only the early Escape may reach the app; a DEC reply is consumed')

tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('P1$r0m\x1b\\')
assert.deepEqual(tokenEvents, ['\x1b'], 'Only the early Escape may reach the app; a DCS reply is consumed')

tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput(']11;rgb:0000/0000/0000\x07')
assert.deepEqual(tokenEvents, ['\x1b'], 'Only the early Escape may reach the app; an OSC reply is consumed')

// 12.5 Alt+] and Alt+P stay ordinary keys rather than being read as reports.
// They share the bounded grace window because a reply may be split right after
// the introducer, so they are released after the window instead of instantly.
tokenEvents = []
router.processInput('\x1b]')
router.processInput('\x1bP')
await new Promise((resolve) => setTimeout(resolve, 200))
assert.deepEqual(tokenEvents, ['\x1b]', '\x1bP'], 'Alt+] and Alt+P must remain dispatches, not OSC/DCS starts')

// 12.5.1 ESC, then a bare [, then the report body (the three-part VS Code
// split) must still be consumed for every report shape.
for (const body of ['<0;115;42M', '?2004;1$y', '?1;2c', '>0;95;0c', '12;34R', 'I', 'O']) {
  tokenEvents = []
  mouseEvents = []
  router.processInput('\x1b')
  await new Promise((resolve) => setTimeout(resolve, 200))
  router.processInput('[')
  await new Promise((resolve) => setTimeout(resolve, 10))
  router.processInput(body)
  await new Promise((resolve) => setTimeout(resolve, 10))
  // A numeric CPR keeps its single-token dispatch (the app ignores it); every
  // other report is consumed without reaching the app at all.
  const expected = body === '12;34R' ? ['\x1b', '\x1b[12;34R'] : ['\x1b']
  assert.deepEqual(tokenEvents, expected, 'Only the early Escape may reach the app for a three-part ' + body)
  if (body === '<0;115;42M') assert.equal(mouseEvents.length, 1, 'A three-part SGR report must still dispatch as mouse input')
}

// 12.5.2 A bare [ after an early Escape must not swallow ordinary text.
tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('[')
await new Promise((resolve) => setTimeout(resolve, 10))
router.processInput('text]')
await new Promise((resolve) => setTimeout(resolve, 200))
assert.deepEqual(tokenEvents, ['\x1b', '[', 't', 'e', 'x', 't', ']'], 'Text after a bare [ must stay typed')

tokenEvents = []
router.processInput('\x1b')
await new Promise((resolve) => setTimeout(resolve, 200))
router.processInput('[123')
await new Promise((resolve) => setTimeout(resolve, 1050))
assert.deepEqual(tokenEvents, ['\x1b', '[', '1', '2', '3'], 'An incomplete numeric bracket must eventually remain ordinary text')

// 12.6 A reply split immediately after ESC ] / ESC P must still be consumed.
tokenEvents = []
router.processInput('\x1b]')
await new Promise((resolve) => setTimeout(resolve, 40))
router.processInput('11;rgb:0000/0000/0000\x07')
assert.deepEqual(tokenEvents, [], 'An OSC reply split after the introducer must not leak')

tokenEvents = []
router.processInput('\x1bP')
await new Promise((resolve) => setTimeout(resolve, 40))
router.processInput('1$r0m\x1b\\')
assert.deepEqual(tokenEvents, [], 'A DCS reply split after the introducer must not leak')

// 12.7 A DCS reply split inside its ST terminator must not leak either.
tokenEvents = []
router.processInput('\x1bP1$r0m\x1b')
await new Promise((resolve) => setTimeout(resolve, 40))
router.processInput('\\')
assert.deepEqual(tokenEvents, [], 'A DCS reply split before the ST final byte must not leak')

router.dispose()

// Preserve mixed input and paste boundaries at every possible read split.
const wheel = '\x1b[<65;7;26M'
const pastedReport = `hello${wheel}world`
const mixedInput = `hi${wheel}\x1b[A${wheel}ok\x1b[200~${pastedReport}\x1b[201~!`
const expectedMixed = ['h', 'i', 'wheel', '\x1b[A', 'wheel', 'o', 'k', ['paste', pastedReport], '!']
for (let split = 0; split <= mixedInput.length; split++) {
  const events = []
  const mixedRouter = new InputRouter({ app: {
    handleToken: (token) => events.push(token),
    onMouseWheel: () => events.push('wheel'),
    handlePaste: (text) => events.push(['paste', text])
  } })
  mixedRouter.processInput(mixedInput.slice(0, split))
  mixedRouter.processInput(mixedInput.slice(split))
  assert.deepEqual(events, expectedMixed, `Mixed input must preserve order and pasted reports at split ${split}`)
  mixedRouter.dispose()
}

const splitEvents = []
const splitRouter = new InputRouter({ app: {
  handleToken: (token) => splitEvents.push(token),
  onMouseWheel: () => splitEvents.push('wheel'),
  handlePaste: (text) => splitEvents.push(['paste', text])
} })
for (const byte of mixedInput) splitRouter.processInput(byte)
assert.deepEqual(splitEvents, expectedMixed, 'One-byte reads must preserve mixed input')
splitEvents.length = 0
splitRouter.processInput(`${wheel}\x1b`)
await new Promise((resolve) => setTimeout(resolve, 180))
assert.deepEqual(splitEvents, ['wheel', '\x1b'], 'A standalone Escape after scrolling must still flush as a key')
splitRouter.dispose()

console.log('✓ input router unit tests passed')
