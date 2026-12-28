import { safe, shorten, formatTokens } from '../renderer/ansi.js'
import { ANSI } from '../renderer/themes.js'
import { foldUsage } from '../core/events.js'
import { sessionEvents } from '../core/session-events.js'

function commitCompactOutput(app, data, lines) {
  if (typeof app.appendLocalOutput === 'function') {
    app.appendLocalOutput({ structured: 'compaction-result', level: 'ok', ...data }, lines)
  } else {
    app.commitToScrollback(lines)
  }
}

export const COMPACT_PHRASES = [
  'Distilling key context and decisions',
  'Summarizing conversation thread memories',
  'Pruning obsolete message turns',
  'Compressing workspace file contexts',
  'Synthesizing final compacted summary'
]

export const COMPACT_TIPS = [
  'Tip: Say "fan out subagents" and Claude sends a team. Each one digs deep so nothing gets missed.',
  'Tip: Use @filename to inject specific file contents directly into conversation context.',
  'Tip: Press Shift+Tab to cycle permission presets (auto-read, workspace-write, unrestricted).',
  'Tip: Press Ctrl+O to expand or collapse thinking steps and tool executions.',
  'Tip: Run !<command> for direct bash shell passthrough with output context injection.',
  'Tip: Run /effort to choose the model\'s available reasoning level.',
  'Tip: Run /cost or /status anytime to inspect session token expenditure.'
]

export async function handleCompact(app, line) {
  if (app.compacting) {
    app.log('ok', 'Compaction is already in progress, please wait…', '/compact')
    return
  }

  const registry = app.ctx.commands
  const found = registry?.find(app.agent, 'compact')
  if (!found) {
    app.log('ok', 'No compactable history yet.', '/compact')
    return
  }

  app.compacting = true
  app.message = 'compacting conversation…'
  
  const startedAt = Date.now()
  let currentTipIndex = Math.floor(Math.random() * COMPACT_TIPS.length)
  let currentPhraseIndex = 0

  app.compactState = {
    startedAt,
    phrase: COMPACT_PHRASES[currentPhraseIndex],
    tip: COMPACT_TIPS[currentTipIndex]
  }
  app.scheduleRender()

  // Live animation timer (smooth spinner & phrase rotation)
  let timer
  let step = 0
  timer = setInterval(() => {
    if (!app.compactState) {
      clearInterval(timer)
      return
    }
    step++
    // Rotate phrase every ~1.8s
    if (step % 18 === 0) {
      currentPhraseIndex = (currentPhraseIndex + 1) % COMPACT_PHRASES.length
      app.compactState.phrase = COMPACT_PHRASES[currentPhraseIndex]
    }
    // Rotate tip every ~4.5s
    if (step % 45 === 0) {
      currentTipIndex = (currentTipIndex + 1) % COMPACT_TIPS.length
      app.compactState.tip = COMPACT_TIPS[currentTipIndex]
    }
    app.scheduleRender()
  }, 100)

  // The Harness token meter represents the current model-visible surface and
  // drops immediately when a compaction summary replaces older messages.
  const beforeContextTokens = Number.isFinite(app.contextTokens) ? app.contextTokens : undefined

  try {
    const ctrl = new AbortController()
    const execution = await registry.execute(app.agent, line || '/compact', [], ctrl.signal)
    const result = execution?.result

    clearInterval(timer)
    const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1)
    if (app.agent?.session) app.usage = foldUsage(sessionEvents(app.agent.session))
    app.statusRowsCache = null
    app.refreshContextTokens?.()

    if (result?.kind === 'success' || (!result?.kind && result?.text)) {
      const text = safe(String(result.text ?? 'Conversation compacted successfully'))
      if (text.includes('could not produce a useful summary') || text.includes('conversation is unchanged')) {
        const summaryLines = [
          `  ${ANSI.dim}· Conversation is already fully compacted (no new messages to compress).${ANSI.reset}`,
          ''
        ]
        commitCompactOutput(app, {
          text: 'Conversation is already fully compacted (no new messages to compress).',
          duration: totalSec,
          alreadyCompacted: true
        }, summaryLines)
      } else {
        const afterContextTokens = Number.isFinite(app.contextTokens) ? app.contextTokens : undefined
        const tokenDiff = beforeContextTokens !== undefined && afterContextTokens !== undefined && beforeContextTokens > afterContextTokens
          ? ` · Context ${formatTokens(beforeContextTokens)} → ${formatTokens(afterContextTokens)}`
          : ''
        
        const summaryLines = [
          `  ${ANSI.blueSoft}✔${ANSI.reset} ${ANSI.bold}Conversation compacted successfully${ANSI.reset} ${ANSI.dim}(in ${totalSec}s)${ANSI.reset}`,
          `    ${ANSI.dim}└ ${text}${tokenDiff} · Context window freed for new tasks${ANSI.reset}`,
          ''
        ]
        commitCompactOutput(app, {
          text,
          duration: totalSec,
          contextChange: tokenDiff
        }, summaryLines)
      }
    } else if (result?.kind === 'error') {
      app.log('error', result.text ?? 'failed', '/compact')
    }
  } catch (err) {
    clearInterval(timer)
    app.log('error', err instanceof Error ? err.message : String(err), '/compact')
  } finally {
    clearInterval(timer)
    app.compacting = false
    app.compactState = undefined
    app.message = ''
    app.scheduleRender()
  }
}
