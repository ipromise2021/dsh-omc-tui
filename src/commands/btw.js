import { currentModelSelection, currentWorkingDirectory } from '../core/session-events.js'
import { randomUUID } from 'node:crypto'
import { safe, textOf, truncateWidth, visibleOf, widthOf } from '../renderer/ansi.js'
import { userMessage } from '../core/events.js'
import { renderMarkdownRows } from '../renderer/markdown.js'
import { ANSI } from '../renderer/themes.js'

const pendingSideQueries = new WeakMap()

function commitBtwOutput(app, data, lines) {
  if (typeof app.appendLocalOutput === 'function') {
    app.appendLocalOutput(data, lines)
  } else {
    app.commitToScrollback(lines)
  }
}

export async function handleBtw(app, line) {
  const query = line.replace(/^\/btw\s*/i, '').trim()
  if (!query) {
    const usageLines = [
      '',
      `${ANSI.blue}${ANSI.bold}❯ /btw${ANSI.reset}`,
      `  ${ANSI.blueSoft}·${ANSI.reset} ${ANSI.bold}Side Query (旁路问答)${ANSI.reset} · 在不污染主会话上下文的前提下快速提问`,
      `  ${ANSI.dim}  用法: /btw <你的问题...>${ANSI.reset}`,
      `  ${ANSI.dim}  示例: /btw 什么是 AST 抽象语法树？${ANSI.reset}`,
      ''
    ]
    commitBtwOutput(app, {
      badge: '/btw',
      level: 'ok',
      text: 'Side Query (旁路问答)\n用法: /btw <你的问题...>\n示例: /btw 什么是 AST 抽象语法树？'
    }, usageLines)
    return
  }

  const sourceAgent = app.agent
  const isCurrent = () => app.agent === sourceAgent
  let pending = pendingSideQueries.get(app)
  if (!pending || pending.agent !== sourceAgent) {
    pending = { agent: sourceAgent, count: 0 }
    pendingSideQueries.set(app, pending)
  }
  pending.count++
  const pendingMessage = 'asking side query (ephemeral context)…'
  app.message = pendingMessage
  app.scheduleRender()

  try {
    const selection = currentModelSelection(sourceAgent, app.activeModel) ?? app.ctx.agentDefaultModel.currentSelection()
    const tempSessionId = `side-${randomUUID()}`
    const { agent: tempAgent, dispose } = await app.ctx.agents.create({
      sessionId: tempSessionId,
      meta: {
        cwd: currentWorkingDirectory(sourceAgent),
        ephemeral: true,
        parentSession: sourceAgent?.session?.header?.id,
        origin: 'subagent',
        delegationDepth: (sourceAgent?.session?.header?.delegationDepth ?? 0) + 1
      },
      agentOptions: { ...selection, ...(typeof sourceAgent?.model?.current !== 'function' && app.reasoningEffort !== undefined ? { reasoningEffort: app.reasoningEffort } : {}) },
      setup(agentCtx) {
        agentCtx.tools?.restrict?.({ allow: [] })
        agentCtx.tools?.guard?.(() => 'side query ephemeral agent cannot call tools')
      }
    })

    let fullResponse = ''
    let cleanupEvent
    let cleanupStatus
    let cleanupError
    let timeout
    try {
      if (!isCurrent()) return
      await new Promise((resolve, reject) => {
        let settled = false
        const finish = (error) => {
          if (settled) return
          settled = true
          clearTimeout(timeout)
          if (error) reject(error)
          else resolve()
        }
        cleanupEvent = app.ctx.on('session/event', (session, event) => {
          if (session.id === tempSessionId && event.type === 'assistant/message') {
            const text = textOf(event.data.message.content)
            if (text) fullResponse = text
          }
        })
        cleanupStatus = app.ctx.on('agent/status', ({ agent: a, status }) => {
          if (a === tempAgent && (status === 'idle' || status === 'error')) finish()
        })
        cleanupError = app.ctx.on('agent/error', ({ agent: a, error }) => {
          if (a === tempAgent) finish(error instanceof Error ? error : new Error(String(error)))
        })
        timeout = setTimeout(() => finish(new Error('side query timed out')), 120000)
        try {
          Promise.resolve(tempAgent.followup(userMessage([{ type: 'text', text: query }]))).catch(finish)
        } catch (error) {
          finish(error)
        }
      })
    } finally {
      clearTimeout(timeout)
      cleanupEvent?.()
      cleanupStatus?.()
      cleanupError?.()
      try { await dispose?.() } catch {}
    }

    if (!isCurrent()) return
    if (fullResponse) {
      const columns = Math.max(60, process.stdout.columns || 100)
      const boxWidth = Math.max(32, Math.min(columns - 2, 100))
      // The card body is `boxWidth + 2` columns wide including the 2-space
      // indent, so the markdown budget must follow the card rather than the
      // terminal, or wide terminals tear the right border open.
      const contentWidth = Math.max(24, boxWidth - 4)
      const mdRows = renderMarkdownRows(fullResponse, contentWidth, ANSI.answer, ANSI)

      const tagText = truncateWidth(` ✦ Side Query · ${safe(selection.model)} (not saved to session) `, Math.max(10, boxWidth - 8))
      const ruleLen = Math.max(2, boxWidth - 3 - widthOf(tagText))

      const cardLines = [
        `  ${ANSI.blueSoft}╭─${ANSI.bold}${tagText}${ANSI.reset}${ANSI.blueSoft}${'─'.repeat(ruleLen)}╮${ANSI.reset}`
      ]

      for (const r of mdRows) {
        if (r === null) {
          cardLines.push(`  ${ANSI.blueSoft}│${ANSI.reset}${' '.repeat(boxWidth - 2)}${ANSI.blueSoft}│${ANSI.reset}`)
        } else {
          const lineText = r[1]
          const pad = ' '.repeat(Math.max(0, boxWidth - 4 - widthOf(visibleOf(lineText))))
          cardLines.push(`  ${ANSI.blueSoft}│${ANSI.reset} ${lineText}${pad} ${ANSI.blueSoft}│${ANSI.reset}`)
        }
      }

      cardLines.push(`  ${ANSI.blueSoft}╰${'─'.repeat(boxWidth - 2)}╯${ANSI.reset}`)
      cardLines.push('')
      commitBtwOutput(app, {
        structured: 'side-query',
        level: 'ok',
        query,
        model: selection.model,
        text: fullResponse
      }, cardLines)
    } else {
      commitBtwOutput(app, {
        badge: '/btw',
        level: 'err',
        text: 'No response received for side query'
      }, [`  ${ANSI.coral}✗ No response received for side query${ANSI.reset}`, ''])
    }
  } catch (err) {
    if (!isCurrent()) return
    const text = `Side query failed: ${safe(err instanceof Error ? err.message : String(err))}`
    commitBtwOutput(app, { badge: '/btw', level: 'err', text }, [`  ${ANSI.coral}✗ ${text}${ANSI.reset}`, ''])
  } finally {
    pending.count--
    const isLast = pending.count === 0 && pendingSideQueries.get(app) === pending
    if (isLast) pendingSideQueries.delete(app)
    if (isCurrent()) {
      if (isLast && app.message === pendingMessage) app.message = ''
      app.scheduleRender()
    }
  }
}
