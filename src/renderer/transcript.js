import { widthOf, truncateWidth, safe, shorten, wrap, wrapWithSpans, formatTime, formatDurationMs, formatTokens, textOf, reasoningOf, visibleOf } from './ansi.js'
import { formatImageBytes } from '../image-protocol.js'
import { ANSI as defaultAnsi } from './themes.js'
import { renderMarkdownRows, renderMarkdownDocument } from './markdown.js'
import { renderDiffLines } from './diff.js'
import { compactExpandedFileReferences, stripImageAttachmentNotices } from '../core/events.js'
import { toolResultError, toolResultFailure } from '../core/session-events.js'
import { groupActivitySpans, parseToolArgs, summarizeToolCall, toolResultText } from './activity.js'

function metaDiffText(meta) {
  if (!Array.isArray(meta?.diffs) || meta.diffs.length === 0) return ''
  return meta.diffs.map((diff, index) => {
    const path = safe(String(diff?.path || `change-${index + 1}`))
    const oldText = String(diff?.oldText ?? '')
    const newText = String(diff?.newText ?? '')
    const oldLines = oldText.split('\n').map((line) => `-${line}`)
    const newLines = newText.split('\n').map((line) => `+${line}`)
    return [`diff -- ${path}`, `--- ${path}`, `+++ ${path}`, ...oldLines, ...newLines].join('\n')
  }).join('\n')
}

function metaSummary(meta) {
  if (!meta || typeof meta !== 'object') return ''
  const path = typeof meta.path === 'string' ? safe(meta.path) : ''
  const totalLines = Number.isFinite(meta.totalLines) ? meta.totalLines : undefined
  const lineStart = Number.isFinite(meta.lineStart) ? meta.lineStart : undefined
  const lineEnd = Number.isFinite(meta.lineEnd) ? meta.lineEnd : undefined
  const lang = typeof meta.lang === 'string' ? safe(meta.lang) : ''
  const parts = []
  if (path) parts.push(path)
  if (lineStart !== undefined && lineEnd !== undefined) {
    parts.push(`lines ${lineStart}–${lineEnd}${totalLines !== undefined ? `/${totalLines}` : ''}`)
  } else if (totalLines !== undefined) {
    parts.push(`${totalLines} lines`)
  }
  if (lang) parts.push(lang)
  return parts.join(' · ')
}

export function renderStatusPanelRows(text, contentWidth, ANSI = defaultAnsi) {
  const sourceLines = safe(text).split(/\r?\n/).map((line) => {
    const oldField = line.match(/^\s+([^:]+):\s*(.*)$/)
    return oldField ? `${oldField[1].trim()}|${oldField[2]}` : line
  })
  const title = sourceLines.shift() || 'STATUS'
  const labelWidth = Math.min(14, Math.max(8, ...sourceLines
    .filter((line) => line.includes('|'))
    .map((line) => widthOf(line.slice(0, line.indexOf('|')).trim()))))
  const valueWidth = Math.max(8, contentWidth - labelWidth - 7)
  const rows = []
  const logicalLines = []
  logicalLines.push(title)
  rows.push(`  ${ANSI.teal}◆${ANSI.reset} ${ANSI.bold}/status${ANSI.reset}`)
  for (const sourceLine of sourceLines) {
    if (!sourceLine) continue
    if (!sourceLine.includes('|')) {
      logicalLines.push(sourceLine)
      continue
    }

    const separator = sourceLine.indexOf('|')
    const label = sourceLine.slice(0, separator).trim()
    const value = sourceLine.slice(separator + 1).trim()
    const wrapped = wrap(value, valueWidth)
    for (const [index, part] of wrapped.entries()) {
      const labelText = index === 0 ? label : ''
      const labelPad = ' '.repeat(Math.max(0, labelWidth - widthOf(labelText)))
      rows.push(`     ${ANSI.detail}${labelText}${labelPad}${ANSI.reset}  ${ANSI.ink}${part}${ANSI.reset}`)
      logicalLines.push(index === 0 ? `${label}: ${part}` : part)
    }
  }

  rows.push('')
  return { rows, logicalLines }
}

/**
 * Pure projection from durable events + state to TranscriptDocument (blocks, rows, layoutMap).
 */
export function projectTranscript(events = [], columns = 80, options = {}) {
  const {
    expandedKeys = new Set(),
    skills = [],
    reasoningBlocks = [],
    activeModel = undefined,
    defaultModel = '',
    ANSI = defaultAnsi,
    focusedBlockKey = undefined,
    welcomeRows = [],
    markdownCache,
    activityCache
  } = options

  const contentWidth = Math.max(20, columns - 2)
  const blocks = []
  const flatRows = []
  const layoutMap = [] // index -> { blockKey, blockRowIndex, blockKind }

  const addBlock = (block) => {
    const startRow = flatRows.length
    block.startRow = startRow
    for (let r = 0; r < block.rows.length; r++) {
      flatRows.push(block.rows[r])
      layoutMap.push({
        blockKey: block.key,
        blockRowIndex: r,
        blockKind: block.kind,
        isSummary: r === 0 && (block.kind === 'activity' || block.kind === 'reasoning')
      })
    }
    block.rowCount = block.rows.length
    blocks.push(block)
  }

  if (Array.isArray(welcomeRows) && welcomeRows.length > 0) {
    addBlock({
      key: 'welcome',
      kind: 'welcome',
      startSeq: 0,
      endSeq: 0,
      rows: welcomeRows,
      logicalLines: welcomeRows.map((r) => visibleOf(r))
    })
  }

  // First group events into semantic items (activity spans, user messages, etc.)
  const groupedItems = groupActivitySpans(events, options.callCache)
  let turnHeaderPrinted = Boolean(options.suppressTurnHeader)
  let lastTurnStartTime = undefined

  for (let itemIndex = 0; itemIndex < groupedItems.length; itemIndex++) {
    const item = groupedItems[itemIndex]

    if (item.kind === 'activity') {
      const span = item.span
      if (!lastTurnStartTime && span.events[0]?.time) {
        lastTurnStartTime = span.events[0].time
      }
      const blockKey = span.key
      const isExpanded = expandedKeys.has(blockKey)
      const isFocused = focusedBlockKey === blockKey
      const summary = span.summary
      const totalCalls = span.calls.length

      // Late results can extend a closed span. Reuse only the rendered content
      // of an identical durable span, never its position in a previous layout.
      const cached = isExpanded && activityCache?.get(span.events[0])
      if (cached && cached.width === contentWidth && cached.theme === ANSI && cached.focus === isFocused
        && cached.state === span.state && cached.block.summary === summary.summaryText
        && cached.events.length === span.events.length && cached.events.every((event, i) => event === span.events[i])) {
        addBlock({ ...cached.block })
        continue
      }
      const detailRows = []
      const logicalLines = []

      // 1. Summary line
      const expandHint = isExpanded ? '(ctrl+o to collapse)' : '(ctrl+o to expand)'
      const focusMarker = isFocused ? `${ANSI.pink}▶${ANSI.reset} ` : '  '
      const statusIcon = span.state === 'failed' ? `${ANSI.coral}✗${ANSI.reset}` : (span.state === 'aborted' ? `${ANSI.dim}∅${ANSI.reset}` : '⚙')

      const summaryRow = `${focusMarker}${ANSI.detail}${statusIcon} ${summary.summaryText} ${ANSI.dim}${expandHint}${ANSI.reset}`
      detailRows.push(summaryRow)
      logicalLines.push(summary.summaryText)

      // 2. Expanded details. Rendering these rows dominates long-session
      // projection time, so collapsed blocks intentionally retain only their
      // summary; reopening the block rebuilds the exact detail rows.
      if (isExpanded) {
        const indent = totalCalls > 1 ? '    ' : '  '
        for (const event of span.events) {
        if (event.type === 'tool/call') {
          const args = parseToolArgs(event.data?.arguments)
          const name = safe(event.data?.name || 'tool')
          const isBash = /bash|shell|terminal|exec/i.test(name)
          const isRunCode = /^run_?code$/i.test(name)
          const isSkill = /^skill$/i.test(name)
          const isWrite = /write|create|save/i.test(name)
          const isEdit = /edit|replace|patch/i.test(name)
          const isRead = /read|view|cat|grep|list/i.test(name)

          let line = ''
          let logicalText = ''
          if (isBash) {
            const command = args.command ?? args.cmd ?? args.script ?? ''
            line = `${indent}${ANSI.amber}● Bash(${safe(shorten(String(command), Math.max(20, contentWidth - 16)))})`
            logicalText = `Bash(${command})`
          } else if (isRunCode) {
            const summary = summarizeToolCall(event, Math.max(20, contentWidth - 16))
            if (summary.nestedTools?.length > 0) {
              for (const tool of summary.nestedTools) {
                detailRows.push(`${indent}${ANSI.amber}● ${safe(tool.text)}${ANSI.reset}`)
                logicalLines.push(tool.text)
              }
              const details = summary.codeDetails || 'source'
              line = `${indent}${ANSI.dim}↳ run_code (${safe(details)})${ANSI.reset}`
              logicalText = `run_code (${details})`
            } else {
              line = `${indent}${ANSI.amber}● ${safe(summary.text)}${ANSI.reset}`
              logicalText = summary.text
            }
          } else if (isSkill) {
            const skillName = args.name ?? args.skill ?? args.skillName ?? args.id ?? 'instructions'
            line = `${indent}${ANSI.blueSoft}● Skill(${safe(shorten(String(skillName), Math.max(20, contentWidth - 16)))})`
            logicalText = `Skill(${skillName})`
          } else if (isWrite) {
            const file = args.file_path ?? args.path ?? args.targetFile ?? ''
            line = `${indent}${ANSI.blueSoft}● Write(${safe(shorten(String(file), Math.max(20, contentWidth - 16)))})`
            logicalText = `Write(${file})`
          } else if (isEdit) {
            const file = args.file_path ?? args.path ?? args.targetFile ?? ''
            line = `${indent}${ANSI.blueSoft}● Edit(${safe(shorten(String(file), Math.max(20, contentWidth - 16)))})`
            logicalText = `Edit(${file})`
          } else if (isRead) {
            const file = args.file_path ?? args.path ?? args.targetFile ?? args.searchPath ?? ''
            line = `${indent}${ANSI.blueSoft}● Read(${safe(shorten(String(file), Math.max(20, contentWidth - 16)))})`
            logicalText = `Read(${file})`
          } else if (/ask_user_question|ask_question|question|interview/i.test(name)) {
            const qText = args.questions?.[0]?.question ?? args.question ?? args.prompt ?? args.header ?? '向用户发起交互确认'
            line = `${indent}${ANSI.peach}● AskUserQuestion(${safe(shorten(String(qText), Math.max(20, contentWidth - 26)))})`
            logicalText = `AskUserQuestion(${qText})`
          } else {
            const target = args.file_path ?? args.path ?? args.query ?? ''
            line = `${indent}${ANSI.ink}● ${name}(${safe(shorten(String(target), Math.max(20, contentWidth - name.length - 8)))})`
            logicalText = `${name}(${target})`
          }
          detailRows.push(line)
          logicalLines.push(logicalText)

          if (isRunCode) {
            const rawCode = args.code ?? args.script ?? args.source
            if (rawCode !== undefined && rawCode !== null && String(rawCode).length > 0) {
              const code = safe(String(rawCode)).replace(/\t/g, '  ')
              const boxWidth = Math.max(8, contentWidth - widthOf(indent))
              const innerWidth = Math.max(6, boxWidth - 2)
              const codeWidth = Math.max(4, innerWidth - 2)
              const codeLines = wrap(code, codeWidth)

              detailRows.push(`${indent}${ANSI.rule}╭${'─'.repeat(innerWidth)}╮${ANSI.reset}`)
              for (const codeLine of codeLines) {
                const padding = ' '.repeat(Math.max(0, codeWidth - widthOf(codeLine)))
                detailRows.push(`${indent}${ANSI.rule}│${ANSI.reset} ${ANSI.ink}${codeLine}${padding}${ANSI.reset} ${ANSI.rule}│${ANSI.reset}`)
              }
              detailRows.push(`${indent}${ANSI.rule}╰${'─'.repeat(innerWidth)}╯${ANSI.reset}`)
              logicalLines.push(code)
            }
          }
        } else if (event.type === 'approval/asked') {
          detailRows.push(`${indent}${ANSI.coral}! approval needed · ${safe(event.data?.toolName ?? '')}${ANSI.reset}`)
          logicalLines.push(`! approval needed · ${event.data?.toolName ?? ''}`)
        } else if (event.type === 'approval/decided') {
          detailRows.push(`${indent}${ANSI.dim}└ decision: ${safe(event.data?.outcome ?? '')}${ANSI.reset}`)
          logicalLines.push(`decision: ${event.data?.outcome ?? ''}`)
        } else if (event.type === 'hook/invoked') {
          detailRows.push(`${indent}${ANSI.dim}ϟ hook · ${safe(event.data?.point ?? '')} · ${safe(event.data?.dialect ?? '')}${event.data?.matcher ? ` · ${safe(event.data.matcher)}` : ''}${ANSI.reset}`)
          logicalLines.push(`hook: ${event.data?.point ?? ''}`)
        } else if (event.type === 'hook/result') {
          const data = event.data ?? {}
          const ok = data.decision === 'allow' || data.decision === 'pass'
          const decision = ok ? `${ANSI.blue}${safe(data.decision ?? '')}${ANSI.reset}` : `${ANSI.coral}${safe(data.decision ?? '')}${ANSI.reset}`
          const duration = data.durationMs !== undefined ? ` · ${formatDurationMs(data.durationMs)}` : ''
          detailRows.push(`${indent}${ANSI.dim}└ ${decision}${duration}${data.stderrSummary ? ` · ${shorten(data.stderrSummary, 40)}` : ''}${ANSI.reset}`)
          logicalLines.push(`hook result: ${data.decision ?? ''}`)
        } else if (event.type === 'tool/result') {
          const resultText = toolResultText(event.data)
          const diffText = metaDiffText(event.data?.meta)
          const summary = metaSummary(event.data?.meta)
          if (toolResultFailure(event.data)) {
            const failure = toolResultError(event.data)
            const detail = failure.detail ?? resultText ?? 'failed'
            detailRows.push(`${indent}${ANSI.coral}└ ✗ ${safe(failure.code)} · ${shorten(detail, Math.max(20, contentWidth - 24))}${ANSI.reset}`)
            logicalLines.push(`error: ${detail}`)
          } else if (diffText || (/^diff |\n(---|\+\+\+)/.test(`\n${resultText}`) && /^[+-]/.test(resultText.split('\n').find((l) => l.startsWith('+') || l.startsWith('-')) ?? ''))) {
            const diffLines = renderDiffLines(diffText || resultText, contentWidth - widthOf(indent), ANSI)
            for (const line of diffLines) detailRows.push(`${indent}${line}`)
            logicalLines.push(diffText || resultText)
          } else if (resultText) {
            const resultLines = safe(resultText).split(/\r?\n/).filter((l) => l.trim().length > 0)
            if (resultLines.length > 0) {
              if (summary) {
                detailRows.push(`${indent}${ANSI.dim}└ ${shorten(summary, Math.max(20, contentWidth - 10))}${ANSI.reset}`)
                logicalLines.push(summary)
              }
              detailRows.push(`${indent}${ANSI.dim}└ ${shorten(resultLines[0], Math.max(20, contentWidth - 10))}${ANSI.reset}`)
              logicalLines.push(resultLines[0])
              for (let idx = 1; idx < Math.min(6, resultLines.length); idx++) {
                detailRows.push(`${indent}${ANSI.dim}  ${shorten(resultLines[idx], Math.max(20, contentWidth - 10))}${ANSI.reset}`)
                logicalLines.push(resultLines[idx])
              }
              if (resultLines.length > 6) {
                detailRows.push(`${indent}${ANSI.dim}  … ${resultLines.length - 6} more lines${ANSI.reset}`)
              }
            }
          } else if (summary) {
            detailRows.push(`${indent}${ANSI.dim}└ ${shorten(summary, Math.max(20, contentWidth - 10))}${ANSI.reset}`)
            logicalLines.push(summary)
          } else {
            const message = 'no displayable output returned by the runtime'
            detailRows.push(`${indent}${ANSI.dim}└ ${message}${ANSI.reset}`)
            logicalLines.push(message)
          }
        } else if (event.type === 'assistant/message') {
          const transText = textOf(event.data?.message?.content)?.trim()
          if (transText) {
            const cleanLead = shorten(transText.replace(/\s+/g, ' '), Math.max(20, contentWidth - 4))
            detailRows.push(`  ${ANSI.dim}${cleanLead}${ANSI.reset}`)
            logicalLines.push(cleanLead)
          }
          if (event.data?.error) {
            const errStr = shorten(event.data.error.message || 'failed', contentWidth - indent.length - 6)
            const errLine = `${indent}  ${ANSI.coral}✗ ${errStr}${ANSI.reset}`
            detailRows.push(errLine)
            logicalLines.push(`✗ ${errStr}`)
          }
        }
        }
      }

      detailRows.push('')

      const block = {
        key: blockKey,
        kind: 'activity',
        startSeq: span.startSeq,
        endSeq: span.endSeq,
        collapsed: !isExpanded,
        summary: summary.summaryText,
        rows: detailRows,
        logicalLines
      }
      if (isExpanded && span.state !== 'live') {
        activityCache?.set(span.events[0], {
          events: span.events, width: contentWidth, theme: ANSI, focus: isFocused, state: span.state, block
        })
      }
      addBlock(block)
      continue
    }

    const event = item.event
    if (!event) continue

    switch (item.kind) {
      case 'turn/start': {
        break
      }

      case 'user/message': {
        turnHeaderPrinted = false
        lastTurnStartTime = event.time || Date.now()
        if (event.data?.source?.kind !== 'user') break
        const contentBlocks = event.data.content ?? []
        const isBashCmd = contentBlocks.some((b) => b.type === 'text' && b.text?.startsWith('!') && !b.text?.startsWith('!!'))

        const rows = []
        const rowSpans = []
        const logicalLines = []
        let userPromptText = ''
        const appendPromptText = (text) => {
          if (userPromptText) userPromptText += '\n'
          const sourceStart = userPromptText.length
          userPromptText += text
          return sourceStart
        }

        if (!isBashCmd) {
          rows.push(`${ANSI.blue}${ANSI.bold}YOU${ANSI.reset} ${ANSI.dim}·${ANSI.reset} ${ANSI.muted}${formatTime(event.time)}`)
          logicalLines.push(`YOU · ${formatTime(event.time)}`)
          rowSpans.push({ sourceStart: 0, sourceEnd: 0, prefixCols: 0, text: 'YOU' })
        }

        // Every row must have a matching span: selection maps rows to source
        // offsets positionally, so an unpaired row shifts the whole block and
        // dragging over the prompt then copies an empty slice.
        const pushPlaceholderSpan = () => {
          rowSpans.push({ sourceStart: userPromptText.length, sourceEnd: userPromptText.length, prefixCols: 0, text: '' })
        }

        const pushImageRow = (ref) => {
          const size = formatImageBytes(ref?.bytes ?? 0)
          const dimensions = ref?.width && ref?.height ? ` · ${ref.width}×${ref.height}` : ''
          rows.push(`${ANSI.dim}◱ image · ${size}${dimensions}${ANSI.reset}`)
          logicalLines.push(`[image ${size}${dimensions}]`)
          pushPlaceholderSpan()
        }

        for (const block of contentBlocks) {
          if (block.type === 'image') {
            pushImageRow(block.attachment)
          } else if (block.type === 'text') {
            const { text: promptText, images: routedImages } = stripImageAttachmentNotices(block.text ?? '')
            for (const ref of routedImages) pushImageRow(ref)
            const rawText = promptText
            if (rawText.startsWith('!') && !rawText.startsWith('!!')) {
              const [firstLine, ...restLines] = rawText.split('\n')
              const pushBashRow = (prefix, text, prefixCols) => {
                const sourceStart = appendPromptText(text)
                rows.push(`${prefix}${text}${ANSI.reset}`)
                logicalLines.push(text)
                rowSpans.push({ sourceStart, sourceEnd: userPromptText.length, prefixCols, text })
              }
              pushBashRow(`${ANSI.bash}${ANSI.bold}`, `! ${safe(firstLine.slice(1).trim())}`, 0)
              if (restLines.length > 0) {
                const textLines = restLines.join('\n').trimEnd().split('\n').slice(0, 30)
                for (const [i, line] of textLines.entries()) {
                  const prefix = i === 0 ? `${ANSI.dim}└${ANSI.reset} ` : `  `
                  pushBashRow(`${prefix}${ANSI.answer}`, safe(line), 2)
                }
              }
            } else if (rawText) {
              const displayText = safe(compactExpandedFileReferences(rawText))
              const sourceStart = appendPromptText(displayText)
              const blockWidth = Math.max(10, contentWidth)
              const innerWidth = Math.max(8, blockWidth - 2)
              const { lines: wrappedLines, spans } = wrapWithSpans(displayText, innerWidth - 2)

              // Top border
              rowSpans.push({ sourceStart, sourceEnd: sourceStart, prefixCols: 0, text: '' })
              rows.push(`${ANSI.rule}╭${'─'.repeat(innerWidth)}╮${ANSI.reset}`)

              for (let idx = 0; idx < wrappedLines.length; idx++) {
                const line = wrappedLines[idx]
                const sp = spans[idx]
                const padLength = Math.max(0, innerWidth - 2 - widthOf(line))
                const padding = ' '.repeat(padLength)
                rows.push(`${ANSI.rule}│${ANSI.reset} ${ANSI.ink}${line}${padding}${ANSI.reset} ${ANSI.rule}│${ANSI.reset}`)
                logicalLines.push(line)
                rowSpans.push({
                  sourceStart: sourceStart + sp.sourceStart,
                  sourceEnd: sourceStart + sp.sourceEnd,
                  prefixCols: 2,
                  text: sp.text
                })
              }

              // Bottom border
              rows.push(`${ANSI.rule}╰${'─'.repeat(innerWidth)}╯${ANSI.reset}`)
              pushPlaceholderSpan()
            }
          }
        }

        const skillCount = skills.length || 0
        if (skillCount > 0 && !isBashCmd) {
          rows.push(`${ANSI.dim}◫ 上下文注入 · skill-catalog (${skillCount} skills)${ANSI.reset}`)
          logicalLines.push(`skill-catalog (${skillCount} skills)`)
          rowSpans.push({ sourceStart: userPromptText.length, sourceEnd: userPromptText.length, prefixCols: 0, text: '' })
        }
        rows.push('')
        rowSpans.push({ sourceStart: userPromptText.length, sourceEnd: userPromptText.length, prefixCols: 0, text: '' })

        const userBlockKey = event.localKey || (event.localId ? `user-local-${event.localId}` : `user-${event.seq || item.index}`)
        addBlock({
          key: userBlockKey,
          kind: 'user',
          startSeq: event.seq,
          endSeq: event.seq,
          rows,
          logicalLines,
          plainText: userPromptText,
          rowSpans
        })
        break
      }

      case 'assistant': {
        if (!lastTurnStartTime) lastTurnStartTime = event.time || Date.now()
        const fullAnswerText = textOf(event.data?.message?.content)
        const answerText = fullAnswerText
        const reasoningText = reasoningOf(event.data?.message?.content)
        const block = reasoningBlocks.find((entry) => entry.key === `reason-${event.seq}` || entry.seq === event.seq) || (reasoningText ? {
          key: `reason-${event.seq}`,
          seq: event.seq,
          lines: reasoningText.split('\n').length,
          text: reasoningText
        } : undefined)

        if (!answerText && !block) break

        if (!turnHeaderPrinted) {
          turnHeaderPrinted = true
          const modelName = activeModel?.model ?? defaultModel ?? 'DeepSeek'
          addBlock({
            key: `header-${event.seq || item.index}`,
            kind: 'turn-header',
            startSeq: event.seq,
            endSeq: event.seq,
            rows: [
              `${ANSI.blueSoft}DSH  ${ANSI.muted}${modelName} · ${formatTime(event.time)}${ANSI.reset}`,
              ''
            ],
            logicalLines: [`DSH ${modelName} · ${formatTime(event.time)}`]
          })
        }

        if (block) {
          const blockKey = block.key || `reason-${event.seq}`
          const isExpanded = expandedKeys.has(blockKey)
          const msStr = block.ms !== undefined ? `${(block.ms / 1000).toFixed(0)}s` : `${block.lines} lines`
          const expandHint = isExpanded ? '(ctrl+o to collapse)' : '(ctrl+o to expand)'

          const reasonRows = []
          const reasonLogical = []
          const reasonHeader = `  ${ANSI.detail}⚛ Thought for ${msStr} ${ANSI.dim}${expandHint}${ANSI.reset}`
          reasonRows.push(reasonHeader)
          reasonLogical.push(`Thought for ${msStr}`)

          if (isExpanded) {
            for (const line of wrap(block.text, contentWidth - 4)) {
              reasonRows.push(`    ${ANSI.detail}${line}${ANSI.reset}`)
              reasonLogical.push(line)
            }
          }
          reasonRows.push('')

          addBlock({
            key: blockKey,
            kind: 'reasoning',
            startSeq: event.seq,
            endSeq: event.seq,
            collapsed: !isExpanded,
            summary: `Thought for ${msStr}`,
            rows: reasonRows,
            logicalLines: reasonLogical
          })
        }

        if (answerText) {
          const cached = markdownCache?.get(event)
          const reusable = cached && cached.text === answerText && cached.width === contentWidth && cached.ansi === ANSI
          const doc = reusable ? cached.doc : renderMarkdownDocument(answerText, contentWidth, ANSI.answer, ANSI)
          if (!reusable) markdownCache?.set(event, { text: answerText, width: contentWidth, ansi: ANSI, doc })
          const answerRows = [...doc.rows, '']
          const rowSpans = [...doc.rowSpans, { sourceStart: doc.plainText.length, sourceEnd: doc.plainText.length, prefixCols: 0, text: '' }]

          addBlock({
            key: `answer-${event.seq || item.index}`,
            kind: 'answer',
            startSeq: event.seq,
            endSeq: event.seq,
            rows: answerRows,
            logicalLines: [answerText],
            plainText: doc.plainText,
            rowSpans
          })
        }
        break
      }

      case 'turn/end': {
        const rows = []
        const logicalLines = []

        if (event.data?.reason?.kind === 'aborted') {
          rows.push(`  ${ANSI.dim}∅ interrupted${ANSI.reset}`)
          logicalLines.push('interrupted')
        } else if (event.data?.reason?.kind === 'error') {
          const error = event.data.reason.error
          rows.push(`  ${ANSI.coral}✗ ${error?.code ?? 'error'}: ${shorten(error?.message ?? '', contentWidth - 20)}${ANSI.reset}`)
          logicalLines.push(`error: ${error?.message ?? ''}`)
        }

        const durationMs = event.data?.durationMs || (lastTurnStartTime ? Math.max(100, (event.time || Date.now()) - lastTurnStartTime) : undefined)
        const cost = event.data?.cost
        const durStr = durationMs ? formatDurationMs(durationMs) : ''
        const tokStr = cost?.totalTokens ? `${cost.totalTokens} tokens` : ''
        const toolCount = event.data?.toolCallsCount ? `${event.data.toolCallsCount} tools` : ''

        let summary = ''
        if (durStr && tokStr) {
          summary = `✻ finished in ${tokStr} · ${durStr}${toolCount ? ` · ${toolCount}` : ''}`
        } else if (durStr) {
          summary = `✻ Worked for ${durStr}${toolCount ? ` · ${toolCount}` : ''}`
        } else if (tokStr) {
          summary = `✻ finished in ${tokStr}`
        } else {
          summary = `✻ finished`
        }

        rows.push(`  ${ANSI.dim}${summary}${ANSI.reset}`)
        logicalLines.push(summary)

        if (event.data?.recap) {
          const safeRecap = safe(String(event.data.recap))
          if (safeRecap) {
            rows.push('')
            const fullText = `${safeRecap} (disable recaps in /settings)`
            const prefix = `  ${ANSI.dim}※ ${ANSI.bold}recap:${ANSI.reset} `
            const wrapWidth = Math.max(20, contentWidth - 11)
            const wrappedLines = wrap(fullText, wrapWidth)
            if (wrappedLines.length > 0) {
              rows.push(`${prefix}${ANSI.dim}${wrappedLines[0]}${ANSI.reset}`)
              logicalLines.push(`※ recap: ${wrappedLines[0]}`)
              for (let i = 1; i < wrappedLines.length; i++) {
                rows.push(`           ${ANSI.dim}${wrappedLines[i]}${ANSI.reset}`)
                logicalLines.push(`           ${wrappedLines[i]}`)
              }
            }
          }
        }
        lastTurnStartTime = undefined

        rows.push('')
        addBlock({
          key: `turn-end-${event.seq || item.index}`,
          kind: 'turn-end',
          startSeq: event.seq,
          endSeq: event.seq,
          rows,
          logicalLines
        })
        break
      }

      case 'approval/asked': {
        const rows = []
        const logicalLines = []
        const toolName = safe(event.data?.tool?.name || 'tool')
        rows.push(`  ${ANSI.amber}⚙ Permission required: ${toolName}${ANSI.reset}`)
        rows.push('')
        logicalLines.push(`Permission required: ${toolName}`)

        addBlock({
          key: `approval-${event.seq || item.index}`,
          kind: 'approval',
          startSeq: event.seq,
          endSeq: event.seq,
          rows,
          logicalLines
        })
        break
      }

      case 'approval/decided': {
        const rows = []
        const logicalLines = []
        const outcome = event.data?.outcome === 'allow' ? 'Approved' : 'Denied'
        const color = event.data?.outcome === 'allow' ? ANSI.green : ANSI.coral
        rows.push(`  ${color}⚙ Permission ${outcome}${ANSI.reset}`)
        rows.push('')
        logicalLines.push(`Permission ${outcome}`)

        addBlock({
          key: `approval-decided-${event.seq || item.index}`,
          kind: 'approval/decided',
          startSeq: event.seq,
          endSeq: event.seq,
          rows,
          logicalLines
        })
        break
      }

      case 'hook/invoked':
      case 'hook/result':
        // Hooks are rendered in activity tree or omitted in main stream
        break

      case 'compaction/summary': {
        // The official compaction engine replaces a span of the model-visible
        // surface with one checkpoint. Keep a durable marker in the transcript
        // so the visible history says why earlier messages left the context.
        const data = event.data ?? {}
        const count = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.length : 0
        const parts = []
        if (count > 0) parts.push(`${count} history item${count > 1 ? 's' : ''}`)
        if (Number.isFinite(data.shadowedTokenCount) && data.shadowedTokenCount > 0) {
          parts.push(`~${formatTokens(data.shadowedTokenCount)} tokens`)
        }
        const detail = parts.length > 0 ? ` · ${parts.join(' · ')}` : ''
        const rows = [`  ${ANSI.blueSoft}◈${ANSI.reset} ${ANSI.dim}context compacted${detail}${ANSI.reset}`]
        const logicalLines = [`context compacted${detail}`]
        const preview = shorten(textOf(data.summary).replace(/\s+/g, ' ').trim(), Math.max(20, contentWidth - 10))
        if (preview) {
          rows.push(`    ${ANSI.dim}└ ${preview}${ANSI.reset}`)
          logicalLines.push(preview)
        }
        rows.push('')
        addBlock({
          key: `compaction-${event.seq || item.index}`,
          kind: 'compaction',
          startSeq: event.seq,
          endSeq: event.seq,
          rows,
          logicalLines
        })
        break
      }

      case 'session/title': {
        // Handled in statusline/header
        break
      }

      case 'local/log': {
        const entry = event.data
        if (!entry || !entry.text) break
        const rows = []
        const logicalLines = []
        const color = entry.level === 'ok' ? ANSI.teal : (entry.level === 'err' ? ANSI.coral : ANSI.dim)
        const icon = entry.level === 'ok' ? '✓' : (entry.level === 'err' ? '✗' : '·')

        if (entry.structured === 'side-query') {
          const boxWidth = Math.max(32, Math.min(contentWidth, 100))
          const markdownRows = renderMarkdownRows(entry.text, Math.max(24, boxWidth - 4), ANSI.answer, ANSI)
          const tagText = truncateWidth(` ✦ Side Query · ${safe(entry.model || 'model')} (not saved to session) `, Math.max(10, boxWidth - 8))
          const ruleLen = Math.max(2, boxWidth - 3 - widthOf(tagText))
          rows.push(`  ${ANSI.blueSoft}╭─${ANSI.bold}${tagText}${ANSI.reset}${ANSI.blueSoft}${'─'.repeat(ruleLen)}╮${ANSI.reset}`)
          logicalLines.push(`Side Query · ${entry.model || 'model'}\n${entry.query || ''}\n${entry.text}`)
          for (const row of markdownRows) {
            if (row === null) {
              rows.push(`  ${ANSI.blueSoft}│${ANSI.reset}${' '.repeat(boxWidth - 2)}${ANSI.blueSoft}│${ANSI.reset}`)
              continue
            }
            const lineText = row[1]
            const pad = ' '.repeat(Math.max(0, boxWidth - 4 - widthOf(visibleOf(lineText))))
            rows.push(`  ${ANSI.blueSoft}│${ANSI.reset} ${lineText}${pad} ${ANSI.blueSoft}│${ANSI.reset}`)
          }
          rows.push(`  ${ANSI.blueSoft}╰${'─'.repeat(boxWidth - 2)}╯${ANSI.reset}`)
        } else if (entry.structured === 'compaction-result') {
          const title = entry.alreadyCompacted
            ? 'Conversation is already compacted'
            : 'Conversation compacted successfully'
          const elapsed = entry.duration ? ` (in ${entry.duration}s)` : ''
          const doc = renderMarkdownDocument(entry.text, Math.max(20, contentWidth - 4), ANSI.answer, ANSI)
          rows.push(`  ${ANSI.teal}✓${ANSI.reset} ${ANSI.bold}${title}${ANSI.reset}${ANSI.dim}${elapsed}${ANSI.reset}`)
          logicalLines.push(`${title}${elapsed}`)
          for (const row of doc.rows) {
            rows.push(row ? `    ${row}` : '')
          }
          logicalLines.push(...doc.plainText.split('\n'))
          if (entry.contextChange) {
            rows.push(`    ${ANSI.dim}${safe(entry.contextChange)} · Context window freed for new tasks${ANSI.reset}`)
            logicalLines.push(`${entry.contextChange} · Context window freed for new tasks`)
          }
        } else if (entry.isRecapResponse) {
          const wrapWidth = Math.max(20, contentWidth - 4)
          const wrapped = wrap(entry.text, wrapWidth)
          for (const line of wrapped) {
            rows.push(`  ${ANSI.answer}${safe(line)}${ANSI.reset}`)
            logicalLines.push(line)
          }
        } else if (entry.badge === '※ recap') {
          const prefix = `  ${ANSI.dim}※ ${ANSI.bold}recap:${ANSI.reset} `
          const wrapWidth = Math.max(20, contentWidth - 11)
          const wrapped = wrap(entry.text, wrapWidth)
          if (wrapped.length > 0) {
            rows.push(`${prefix}${ANSI.dim}${wrapped[0]}${ANSI.reset}`)
            logicalLines.push(`※ recap: ${wrapped[0]}`)
            for (let i = 1; i < wrapped.length; i++) {
              rows.push(`           ${ANSI.dim}${wrapped[i]}${ANSI.reset}`)
              logicalLines.push(`           ${wrapped[i]}`)
            }
          }
        } else if (entry.badge) {
          rows.push(`  ${color}${icon} ${safe(entry.badge)}: ${safe(entry.text)}${ANSI.reset}`)
          logicalLines.push(`${entry.badge}: ${entry.text}`)
        } else if (entry.structured === 'status') {
          const panel = renderStatusPanelRows(entry.text, contentWidth, ANSI)
          rows.push(...panel.rows)
          logicalLines.push(...panel.logicalLines)
        } else {
          for (const line of String(entry.text).split('\n')) {
            rows.push(`  ${color}${safe(line)}${ANSI.reset}`)
            logicalLines.push(line)
          }
        }
        rows.push('')

        const logBlockKey = event.localKey || (event.localId ? `log-local-${event.localId}` : `log-${event.seq || item.index}`)
        addBlock({
          key: logBlockKey,
          kind: 'local/log',
          startSeq: event.seq,
          endSeq: event.seq,
          rows,
          logicalLines
        })
        break
      }

      default:
        break
    }
  }

  // Active stream block (live in-progress assistant streaming following the message flow)
  const activeStream = options.activeStream
  if (activeStream && (activeStream.text || activeStream.reasoning)) {
    const isReasonCollapsed = expandedKeys.has('active-reasoning:collapsed')
    const hasReason = Boolean(activeStream.reasoning && activeStream.reasoning.trim().length > 0)
    const hasText = Boolean(activeStream.text && activeStream.text.length > 0)

    if (hasText || hasReason) {
      if (!turnHeaderPrinted) {
        turnHeaderPrinted = true
        const modelName = activeStream.model || (activeModel?.model ?? defaultModel ?? 'DeepSeek')
        addBlock({
          key: 'active-header',
          kind: 'turn-header',
          startSeq: 999999,
          endSeq: 999999,
          rows: [
            `${ANSI.blueSoft}DSH  ${ANSI.muted}${modelName} · ${formatTime(activeStream.time || Date.now())}${ANSI.reset}`,
            ''
          ],
          logicalLines: [`DSH ${modelName} · ${formatTime(activeStream.time || Date.now())}`]
        })
      }
    }

    if (hasReason) {
      const reasonRows = []
      const reasonLogical = []
      const elapsedSec = activeStream.elapsedSec ?? Math.max(1, Math.floor((Date.now() - (activeStream.time || Date.now())) / 1000))
      const timeStr = formatDurationMs(elapsedSec * 1000)
      const summaryText = `Thinking for ${timeStr}...`

      const fullHint = isReasonCollapsed ? '(ctrl+o to expand)' : '(ctrl+o to collapse)'
      const shortHint = isReasonCollapsed ? '(^O expand)' : '(^O collapse)'
      const minHint = '(^O)'

      let headerText = `Thinking for ${timeStr}...`
      let hintText = ''
      if (widthOf(visibleOf(`  ${headerText} ${fullHint}`)) <= columns) {
        hintText = ` ${ANSI.dim}${fullHint}${ANSI.reset}`
      } else if (widthOf(visibleOf(`  ${headerText} ${shortHint}`)) <= columns) {
        hintText = ` ${ANSI.dim}${shortHint}${ANSI.reset}`
      } else if (widthOf(visibleOf(`  ${headerText} ${minHint}`)) <= columns) {
        hintText = ` ${ANSI.dim}${minHint}${ANSI.reset}`
      } else {
        const avail = Math.max(4, columns - 2)
        if (widthOf(headerText) > avail) {
          headerText = truncateWidth(headerText, avail)
        }
      }

      const reasonHeader = `  ${ANSI.detail}${headerText}${ANSI.reset}${hintText}`
      reasonRows.push(reasonHeader)
      reasonLogical.push(summaryText)

      if (!isReasonCollapsed) {
        const wrapWidth = Math.max(4, columns - 6)
        const wrapped = wrap(activeStream.reasoning, wrapWidth)
        for (let i = 0; i < wrapped.length; i++) {
          const isLast = i === wrapped.length - 1
          const cursor = (isLast && !activeStream.text) ? `${ANSI.blue}▋${ANSI.reset}` : ''
          reasonRows.push(`    ${ANSI.detail}${wrapped[i]}${cursor}${ANSI.reset}`)
          reasonLogical.push(wrapped[i])
        }
      }
      reasonRows.push('')

      addBlock({
        key: 'active-reasoning',
        kind: 'reasoning',
        startSeq: 999999,
        endSeq: 999999,
        collapsed: isReasonCollapsed,
        summary: summaryText,
        rows: reasonRows,
        logicalLines: reasonLogical
      })
    }

    if (hasText) {
      const doc = renderMarkdownDocument(activeStream.text, contentWidth, ANSI.answer, ANSI, options.streamMarkdownCache)
      const answerRows = [...doc.rows]
      if (answerRows.length > 0) {
        answerRows[answerRows.length - 1] += `${ANSI.blue}▋${ANSI.reset}`
      }
      answerRows.push('')
      addBlock({
        key: 'active-stream',
        kind: 'answer',
        startSeq: 999999,
        endSeq: 999999,
        rows: answerRows,
        logicalLines: [activeStream.text],
        plainText: doc.plainText,
        rowSpans: doc.rowSpans
      })
    }
  }

  return finalizeTranscriptDocument(blocks, flatRows, layoutMap)
}

/**
 * Combine independently projected document sections without reparsing their
 * already-rendered rows. The streaming tail uses this to avoid rebuilding the
 * complete transcript for each delta.
 */
export function mergeTranscriptDocuments(documents = []) {
  // Each section has already been normalized and has no trailing blank.
  // Only appended blocks need new offsets. Leave both inputs reusable.
  const parts = documents.filter(doc => doc?.blocks?.length)
  if (parts.length === 0) return { blocks: [], rows: [], layoutMap: [], totalLines: 0 }
  if (parts.length === 1) return parts[0]
  const blocks = parts[0].blocks.slice()
  let offset = parts[0].rows.length
  for (const part of parts.slice(1)) {
    for (const block of part.blocks) {
      blocks.push({ ...block, startRow: block.rowCount ? block.startRow + offset : 0 })
    }
    offset += part.rows.length
  }
  return {
    blocks,
    rows: [].concat(...parts.map(part => part.rows)),
    layoutMap: [].concat(...parts.map(part => part.layoutMap)),
    totalLines: offset
  }
}

function finalizeTranscriptDocument(blocks, flatRows, layoutMap) {
  // Clean empty consecutive rows and re-synchronize blocks metadata
  const cleanedRows = []
  const cleanedLayout = []
  for (let idx = 0; idx < flatRows.length; idx++) {
    const r = flatRows[idx]
    if (r === '' && cleanedRows.length > 0 && cleanedRows[cleanedRows.length - 1] === '') {
      continue
    }
    cleanedRows.push(r)
    cleanedLayout.push(layoutMap[idx] || { blockKey: 'unknown', blockRowIndex: 0, blockKind: 'unknown' })
  }
  while (cleanedRows.length > 0 && cleanedRows[cleanedRows.length - 1] === '') {
    cleanedRows.pop()
    cleanedLayout.pop()
  }

  // Re-map blocks startRow & rowCount so they strictly match cleanedRows and cleanedLayout
  const blockMetaMap = new Map()
  for (let i = 0; i < cleanedLayout.length; i++) {
    const entry = cleanedLayout[i]
    if (!blockMetaMap.has(entry.blockKey)) {
      blockMetaMap.set(entry.blockKey, { startRow: i, count: 1 })
    } else {
      blockMetaMap.get(entry.blockKey).count += 1
    }
  }

  for (const block of blocks) {
    const meta = blockMetaMap.get(block.key)
    if (meta) {
      block.startRow = meta.startRow
      block.rowCount = meta.count
    } else {
      block.startRow = 0
      block.rowCount = 0
    }
  }

  return {
    blocks,
    rows: cleanedRows,
    layoutMap: cleanedLayout,
    totalLines: cleanedRows.length
  }
}

/**
 * Backward-compatible helper returning plain row array.
 */
export function formatEvents(events, columns, options = {}) {
  const result = projectTranscript(events, columns, options)
  return result.rows
}

/**
 * Checks if the current (last) turn in the document already contains a turn-header.
 * Scans backwards from the end of blocks:
 * - If a 'turn-header' is found first, returns true (the current turn already has a header).
 * - If a 'user' block is found first (or doc is empty), returns false.
 */
export function hasTurnHeaderInCurrentTurn(doc) {
  if (!doc?.blocks?.length) return false
  for (let i = doc.blocks.length - 1; i >= 0; i--) {
    const block = doc.blocks[i]
    if (block.kind === 'turn-header') {
      return true
    }
    if (block.kind === 'user') {
      return false
    }
  }
  return false
}
