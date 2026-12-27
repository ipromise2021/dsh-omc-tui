import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TuiApp } from '../src/index.js'
import { permissionFromEvents } from '../src/core/events.js'
import { summarizeToolCall } from '../src/renderer/activity.js'
import { visibleOf, widthOf } from '../src/renderer/ansi.js'
import { renderQuestionPanel } from '../src/panels/question-panel.js'

test('a shell timeout reports a background handoff in live and restored activity', () => {
  const output = 'partial output\n[still running after 250.5ms; moved to background job job-7]'
  const call = { type: 'tool/call', data: { name: 'pwsh', callId: 'call-7', arguments: '{"command":"Get-Date"}' } }
  const result = { type: 'tool/result', data: {
    message: { source: { callId: 'call-7' }, content: [{ type: 'text', text: output }] }
  } }
  const events = [call, result]
  const session = { snapshotEvents: () => events }
  const app = Object.assign(Object.create(TuiApp.prototype), {
    agent: { session }, streaming: {}, scheduleRender() {}, refreshGitStatus() {}, jobSnapshots: () => []
  })

  // A normally completed command can print exactly the same line to stdout.
  app.onSessionEvent(session, result)
  assert.equal(app.message, 'tool complete')
  assert.deepEqual(app.recentUsage().toolDetails, ['✓ Exec: Get-Date'])

  const registration = { type: 'job/registered', data: {
    jobId: 'job-7', kind: 'pwsh', toolCall: { callId: 'other-call' }
  } }
  events.splice(1, 0, registration)
  app.onSessionEvent(session, result)
  assert.equal(app.message, 'tool complete')

  registration.data.toolCall.callId = 'call-7'
  registration.data.jobId = 'different-job'
  app.onSessionEvent(session, result)
  assert.equal(app.message, 'tool complete')

  registration.data.jobId = 'job-7'
  app.onSessionEvent(session, result)
  assert.equal(app.message, 'shell moved to background · /jobs')
  assert.equal(summarizeToolCall(call).text, 'PowerShell(Get-Date)')
  assert.deepEqual(app.recentUsage().toolDetails, ['→ Exec: Get-Date · background'])
  registration.type = 'job/settled'
  assert.deepEqual(app.recentUsage().toolDetails, ['→ Exec: Get-Date · background'])

  result.data.message.isError = true
  app.onSessionEvent(session, result)
  assert.equal(app.message, 'tool error · error')
  assert.deepEqual(app.recentUsage().toolDetails, ['! Exec: Get-Date'])

  result.data.message.isError = false
  call.data.name = 'read_file'
  app.onSessionEvent(session, result)
  assert.equal(app.message, 'tool complete')
  assert.deepEqual(app.recentUsage().toolDetails, ['✓ Read'])
})

test('attached foreground jobs enter the TUI roster only after detaching', async () => {
  const foreground = { id: 'bash-1', kind: 'bash', status: 'running', attached: true }
  const background = { id: 'bash-2', kind: 'bash', status: 'running' }
  const killed = []
  let listener
  let refreshes = 0
  const service = {
    list: () => [foreground, background],
    events: {
      subscribe(_, handle) {
        listener = handle
        return () => {}
      }
    },
    kill: (id) => killed.push(id)
  }
  const app = Object.assign(Object.create(TuiApp.prototype), {
    ctx: { get: (name) => name === 'jobs' ? service : undefined },
    disposers: [],
    streaming: {},
    agent: { status: 'running', cancel() {} },
    jobPanel: {},
    refreshJobsPanel() { refreshes += 1 },
    ensureJobStatusTimer() {}
  })

  app.installJobsEvents()
  listener({ type: 'registered', job: foreground })
  assert.equal(refreshes, 0)
  assert.deepEqual(app.jobSnapshots().map(({ id }) => id), ['bash-2'])
  assert.deepEqual(app.runningExitJobs().map(({ id }) => id), ['bash-2', 'current-agent-turn'])
  await app.stopRunningJobs()
  assert.deepEqual(killed, ['bash-1', 'bash-2'])

  delete foreground.attached
  listener({ type: 'detached', job: foreground })
  assert.equal(refreshes, 1)
  assert.deepEqual(app.jobSnapshots().map(({ id }) => id), ['bash-1', 'bash-2'])
})

test('effective permissions supersede a stale preset on replay and on live policy changes', () => {
  const events = [{ type: 'permission/preset', data: { preset: 'workspace-write' } }]
  const session = { snapshotEvents: () => events }
  const app = Object.assign(Object.create(TuiApp.prototype), {
    agent: { session }, scheduleRender() {},
    ctx: { permissionPresets: { current: () => 'read-only' } }
  })
  app.onSessionEvent(session, events[0])
  events.push({ type: 'sandbox/mode', data: { mode: 'read-only' } })
  app.onSessionEvent(session, events.at(-1))
  assert.equal(app.permissionName, 'read-only')
  app.ctx.permissionPresets.current = () => 'custom'
  app.onSessionEvent(session, { type: 'approval/policy', data: { policy: 'never' } })
  assert.equal(app.permissionName, 'custom')
  assert.equal(permissionFromEvents(events, 'custom'), 'custom')
  assert.equal(permissionFromEvents(events), 'workspace-write')
})

test('Todo is visible at turn end, clears on the next turn and does not rescan unchanged history', () => {
  const events = [{ type: 'todo/write', data: { todos: [{ content: 'first', status: 'pending' }] } }, { type: 'turn/end' }]
  let reads = 0
  const session = { get seq() { return events.length }, snapshotEvents() { reads++; return events.slice() } }
  const app = Object.assign(Object.create(TuiApp.prototype), {
    agent: { session }, jobPanel: {}, onStatus() {}, scheduleRender() {},
    refreshJobsPanel() { this.jobPanel.tasks = this.taskPlanSnapshots().tasks }
  })
  app.refreshJobsPanel()
  assert.equal(app.jobPanel.tasks[0].content, 'first')
  events.push({ type: 'turn/start' })
  app.onSessionEvent(session, events.at(-1))
  assert.deepEqual(app.jobPanel.tasks, [])
  assert.equal(app.taskPlanSnapshots().seen, false)
  assert.equal(reads, 2)
})

test('Plan review scrolls through the complete Markdown without changing the answer or the transcript', async () => {
  const question = {
    id: 'plan-review', question: 'Approve this plan?', intent: { kind: 'plan-review', approve: 'Approve' },
    detail: ['# 第一步', ...Array.from({ length: 40 }, (_, i) => `- 检查 ${i}`), '**最后一步**'].join('\n'),
    options: [{ label: 'Approve' }, { label: 'Keep planning' }]
  }
  const app = Object.assign(Object.create(TuiApp.prototype), {
    terminalOpen: true, scheduleRender() {}, viewport: { scrollTop: 3, pageDown() { assert.fail('scrolled transcript') } }
  })
  const answer = app.openQuestion({ questions: [question] })
  const render = (width = 52, rows = 12) => {
    const lines = renderQuestionPanel(app.questionPanel, question, width, rows).map(visibleOf)
    assert.ok(lines.length <= rows && lines.every(line => widthOf(line) <= width))
    assert.match(lines.join('\n'), /Keep planning/)
    return lines.join('\n')
  }
  assert.match(render(), /第一步/)
  assert.doesNotMatch(render(), /最后一步/)
  app.handleQuestionToken('v')
  assert.match(render(), /# 第一步/)
  app.handleQuestionToken('v')
  assert.doesNotMatch(render(), /# 第一步/)
  app.handleQuestionToken('j')
  let text = ''
  for (let i = 0; i < 24; i++) {
    app.onPageDown()
    text += render()
  }
  assert.match(text, /最后一步/)
  assert.doesNotMatch(text, /\*\*最后一步\*\*/)
  assert.equal(app.questionPanel.selected, 1)
  app.onMouseWheel({ deltaY: -100 })
  assert.match(render(40, 10), /第一步/)
  app.handleQuestionToken('\r')
  assert.deepEqual((await answer).answers[0].selected, ['Keep planning'])
})

test('scrollback reads only the new tail even after a very long session', () => {
  const events = [
    { get seq() { assert.fail('scanned an already committed turn') } },
    { seq: 2, type: 'turn/end' },
    { seq: 3, type: 'tool/call' }
  ]
  const app = {
    agent: { session: { snapshotEvents: () => events } },
    lastCommittedSeq: 2, viewClearedSeq: 0, screenRenderer: { isAltScreen: true },
    queueTranscriptProjection() { this.queued = true }
  }
  TuiApp.prototype.commitUnprintedEvents.call(app)
  assert.equal(app.queued, true)
  assert.equal(app.lastCommittedSeq, 3)
})

test('asynchronous replay uses the official event reader and keeps the legacy fallback', async () => {
  const { readSessionEvents } = await import('../src/core/session-events.js')
  const events = [{ type: 'agent-preset/selected', data: { agentPreset: 'minimal' } }]
  assert.deepEqual(await readSessionEvents({
    async readEvents() { return events },
    snapshotEvents() { assert.fail('deprecated read during replay') }
  }), events)
  assert.deepEqual(await readSessionEvents({ snapshotEvents: () => events }), events)
})
