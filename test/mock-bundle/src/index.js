// Duck-typed LlmAdapter + approval-gated tool. No static @deepseek-ai
// imports: this bundle is installed into the profile by directory link, so
// Node would resolve them from the source tree instead of the profile's
// dependency graph. The runtime only calls these methods (providerInfo,
// resolveModel, stream, ...), so a plain object satisfies the contract.

export const name = 'mock-provider'
export const inject = ['llm', 'tools', 'approval', 'agents', 'skills']

const CONTEXT_WINDOW = 200000

function pause(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

class MockAdapter {
  providerInfo(provider) {
    return { id: provider, name: 'Mock Provider' }
  }

  providerRetryPolicy() {
    return undefined
  }

  imageRequestPricing() {
    return undefined
  }

  listModels() {
    return Promise.resolve([
      { provider: 'mock', id: 'mock-v1', name: 'Mock V1', description: 'local echo provider for tests', inputModalities: ['text', 'image'] },
      { provider: 'mock', id: 'mock-v2', name: 'Mock V2', description: 'second mock model for live-switch tests', inputModalities: ['text', 'image'] },
      { provider: 'mock', id: 'mock-text', name: 'Mock Text', description: 'text-only model for image routing tests', inputModalities: ['text'] }
    ])
  }

  resolveModel(provider, model) {
    return Promise.resolve({
      provider,
      id: model,
      name: model === 'mock-v2' ? 'Mock V2' : 'Mock V1',
      context: { contextWindow: CONTEXT_WINDOW },
      inputModalities: model === 'mock-text' ? ['text'] : ['text', 'image'],
      defaultMaxTokens: 8192,
      reasoning: model === 'mock-text' ? undefined : {
        efforts: [
          { id: 'off', name: 'Off' },
          { id: 'high', name: 'High' },
          { id: 'max', name: 'Maximum' },
          { id: 'xhigh', name: 'Extra High' }
        ]
      }
    })
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options)
    }
  }

  async *stream(options) {
    const { messages, signal } = options
    const wantsTools = (options.tools?.length ?? 0) > 0
    const queuePrompt = messages.findLast((message) => message.role === 'user' && message.source?.kind === 'user')
      ?.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n') ?? ''
    // Cross the profile's 160k pressure threshold with reported model usage.
    // Only the real compactor can put the resulting marker in a checkpoint.
    if (['smoke-pressure', 'smoke-after-pressure', 'smoke-resume-pressure'].includes(queuePrompt)) {
      const checkpoint = messages.some(message => message.source?.kind === 'compact-checkpoint'
        && message.content.some(block => block.text?.includes('mock checkpoint summary')))
      const seed = queuePrompt === 'smoke-pressure' && options.purpose !== 'compaction'
      let text = 'pressure-checkpoint-missing'
      if (seed) text = 'test context '.repeat(500) + 'pressure-ready'
      else if (options.purpose === 'compaction') text = 'mock checkpoint summary'
      else if (checkpoint) text = queuePrompt === 'smoke-resume-pressure'
        ? 'pressure-checkpoint-restored' : 'pressure-checkpoint-received'
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: seed ? 160000 : 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (queuePrompt === 'smoke-tools') {
      const text = [...(options.tools ?? []).map((tool) => `catalog-tool:${tool.name}`), 'catalog-end'].join('\n')
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (queuePrompt === 'smoke-question-expire' || queuePrompt === 'smoke-question-answer') {
      const id = queuePrompt
      const result = messages.findLast(message => message.role === 'tool' && message.source?.callId === id)
      if (result) {
        const content = JSON.stringify(result.content)
        const text = ['TIMEOUT_PROBE_EXPIRED', 'TIMEOUT_PROBE_ANSWERED'].find(marker => content.includes(marker))
          ?? 'TIMEOUT_PROBE_FAILED'
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } else {
        const args = '{}'
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name: 'mock_blocking_question', argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'mock_blocking_question', arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      }
      return
    }
    if (queuePrompt === 'smoke-plan') {
      const result = messages.findLast(message => message.role === 'tool' && message.source?.callId === 'plan-review-1')
      if (result) {
        const text = JSON.stringify(result.content).includes('approved') && !result.isError ? 'PLAN_ACCEPTED' : 'PLAN_FAILED'
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } else {
        const plan = ['# Review start', ...Array.from({ length: 42 }, (_, i) => `- Step ${i + 1}`), '**Review end**'].join('\n')
        const args = JSON.stringify({ plan })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: 'plan-review-1', name: 'exit_plan_mode', argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'plan-review-1', name: 'exit_plan_mode', arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      }
      return
    }
    if (queuePrompt === 'smoke-ptc') {
      if (!this.awaitingToolResult) {
        const args = JSON.stringify({
          code: 'console.log(Object.hasOwn(tools, "workflow") ? "PTC_LEAKED_WORKFLOW" : "PTC_RUNTIME_OK_482")',
          description: 'Verify PTC runtime execution and tool isolation'
        })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: 'ptc-smoke-1', name: 'run_code', argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'ptc-smoke-1', name: 'run_code', arguments: args } }
        this.awaitingToolResult = true
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else {
        this.awaitingToolResult = false
        const toolResult = messages.findLast((message) => message.role === 'tool')
        const text = JSON.stringify(toolResult?.content ?? '').includes('PTC_RUNTIME_OK_482') ? 'PTC_PASS' : 'PTC_FAIL'
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      return
    }
    if (queuePrompt.includes('smoke-probe ')) {
      const probe = queuePrompt.match(/smoke-probe ([\w-]+)/)?.[1]
      const latest = messages.findLast((message) => message.role === 'user' && message.source?.kind === 'user')
      const images = latest?.content.filter((block) => block.type === 'image').length ?? 0
      const identity = messages.some((message) => message.content?.some((block) => block.type === 'text'
        && block.text.includes(`powered by the ${options.model} model`)))
      const text = [
        `smoke-result:${probe}`,
        `model=${options.model}`,
        `effort=${options.reasoningEffort ?? 'provider'}`,
        `images=${images}`,
        `notice=${queuePrompt.includes('[Image attachment ')}`,
        `identity=${identity}`,
        `tools=${(options.tools ?? []).map((tool) => tool.name).join(',')}`
      ].join('\n')
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (queuePrompt.startsWith('queue-test ')) {
      const start = `Queue reply: ${queuePrompt}\n`
      const done = `Queue done: ${queuePrompt}`
      yield { type: 'text-delta', index: 0, text: start }
      await pause(queuePrompt.includes('slow') ? 5000 : 80, signal)
      yield { type: 'text-delta', index: 0, text: done }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: start + done } }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const imageBlocks = (messages.findLast((message) =>
      message.content?.some((block) => block.type === 'image')
    )?.content ?? []).filter((block) => block.type === 'image')
    const textBlocks = (messages.findLast((message) =>
      message.content?.some((block) => block.type === 'text' && /@[^\s@]+:\n(?:<!-- dsh:file_ref_start:[^\n]+ -->\n)?```/.test(block.text ?? ''))
    )?.content ?? []).filter((block) => block.type === 'text')
    const hasFileRef = textBlocks.some((block) => /@[^\s@]+:\n(?:<!-- dsh:file_ref_start:[^\n]+ -->\n)?```/.test(block.text ?? ''))
    const asksQuestion = messages
      .flatMap((message) => message.content ?? [])
      .some((block) => block.type === 'text' && /question-panel/.test(block.text ?? ''))

    if (hasFileRef && !this.awaitingToolResult) {
      const joined = textBlocks.map((block) => block.text ?? '').join('\n')
      const refLine = joined.match(/@([^\s@]+):\n(?:<!-- dsh:file_ref_start:[^\n]+ -->\n)?```(\w*)\n/)?.[1]
      const text = `File reference received: ${refLine ?? 'unknown'}`
      for (const piece of text.split(/(?<=\s)/)) {
        await pause(10, signal)
        yield { type: 'text-delta', index: 0, text: piece }
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield {
        type: 'usage',
        usage: { inputTokens: 120, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 }
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    if (imageBlocks.length > 0 && !this.awaitingToolResult) {
      // A pasted-image turn: skip the tool-call round trip and echo the
      // attachment metadata so PTY tests can assert images reached the model.
      const refs = imageBlocks.map((block) => block.attachment ?? {})
      const detail = refs
        .map((ref) => `${ref.width ?? '?'}x${ref.height ?? '?'}:${ref.bytes ?? 0}`)
        .join(' ')
      const text = `Image received: ${refs.length} block(s) · ${detail}`
      for (const piece of text.split(/(?<=\s)/)) {
        await pause(10, signal)
        yield { type: 'text-delta', index: 0, text: piece }
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield {
        type: 'usage',
        usage: { inputTokens: 120, outputTokens: 18, cacheReadTokens: 0, cacheWriteTokens: 0 }
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    if (wantsTools && asksQuestion && !this.questionRequested && !this.awaitingToolResult) {
      this.questionRequested = true
      const args = JSON.stringify({
        questions: [
          {
            id: 'mode',
            header: 'Mode',
            question: 'Which execution mode should the mock use?',
            options: [
              { label: 'Build', description: 'Make the requested change.' },
              { label: 'Plan', description: 'Describe the change before editing.' }
            ]
          },
          {
            id: 'extras',
            header: 'Extras',
            question: 'Which optional checks should run?',
            options: [
              { label: 'Tests', description: 'Run the focused test suite.' },
              { label: 'Lint', description: 'Check formatting and static rules.' }
            ],
            multi_select: true
          }
        ]
      })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      for (const piece of args.match(/.{1,8}/g) ?? []) {
        await pause(10, signal)
        yield { type: 'tool-call-delta', index: 0, id: 'question-call-1', name: 'ask_user_question', argumentsDelta: piece }
      }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: 'question-call-1', name: 'ask_user_question', arguments: args }
      }
      yield { type: 'usage', usage: { inputTokens: 180, outputTokens: 24, cacheReadTokens: 20, cacheWriteTokens: 4 } }
      this.awaitingToolResult = true
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    if (wantsTools && !this.awaitingToolResult) {
      // First request: emit two parallel tool calls — one approval-gated
      // (mock_tool) and one direct (mock_read) — so the TUI renders the
      // collapsible parallel-tool group.
      const args = JSON.stringify({ message: 'hello from mock' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      for (const piece of args.match(/.{1,8}/g) ?? []) {
        await pause(10, signal)
        yield { type: 'tool-call-delta', index: 0, id: 'mock-call-1', name: 'mock_tool', argumentsDelta: piece }
      }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: 'mock-call-1', name: 'mock_tool', arguments: args }
      }
      const readArgs = JSON.stringify({ file_path: 'src/index.js', limit: 40 })
      yield { type: 'block-start', index: 1, blockType: 'tool-call' }
      for (const piece of readArgs.match(/.{1,8}/g) ?? []) {
        await pause(8, signal)
        yield { type: 'tool-call-delta', index: 1, id: 'mock-call-2', name: 'mock_read', argumentsDelta: piece }
      }
      yield {
        type: 'block-end',
        index: 1,
        block: { type: 'tool-call', id: 'mock-call-2', name: 'mock_read', arguments: readArgs }
      }
      yield {
        type: 'usage',
        usage: { inputTokens: 220, outputTokens: 12, cacheReadTokens: 40, cacheWriteTokens: 60 }
      }
      this.awaitingToolResult = true
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    // Second request: stream reasoning, then a text reply, usage and stop.
    this.awaitingToolResult = false
    const reasoning = 'thinking about the mock answer carefully before replying'
    for (const piece of reasoning.match(/.{1,7}/g) ?? []) {
      await pause(8, signal)
      yield { type: 'reasoning-delta', index: 0, text: piece }
    }
    const text = `Mock tool approved. This is a streamed final answer from the mock provider, demonstrating live chunk output, token usage accounting and a clean turn end. [model=${options.model}]`
    for (const piece of text.split(/(?<=\s)/)) {
      await pause(16, signal)
      yield { type: 'text-delta', index: 0, text: piece }
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield {
      type: 'usage',
      usage: { inputTokens: 310, outputTokens: 64, cacheReadTokens: 260, cacheWriteTokens: 8 }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function apply(ctx) {
  const adapter = new MockAdapter()
  const releaseAdapter = ctx.llm.registerAdapter(['mock'], adapter)
  const removeSkill = ctx.skills.register({
    name: 'mock-guide',
    description: 'load the mock reusable instruction set for terminal testing'
  })
  const removeTool = ctx.tools.register({
    name: 'mock_tool',
    description: 'A mock tool that always asks the user for approval. Use it to test the approval flow.',
    parameters: {
      message: { type: 'string', description: 'a message to echo' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['allowed', 'outcome'],
        properties: {
          allowed: { type: 'boolean' },
          outcome: { type: 'string' }
        }
      },
      render(args, value) {
        return [{ type: 'text', text: `mock_tool ${args.message ?? ''} → ${value.outcome}` }]
      }
    },
    async execute(args, exec) {
      const agent = ctx.agents.currentInitiator()
      const outcome = await ctx.approval.request({
        agent,
        toolName: 'mock_tool',
        reason: `mock approval gate for "${args.message ?? ''}"`,
        args: {
          file_path: 'src/mock-file.js',
          old_str: 'const old = 1\nreturn old',
          new_str: 'const fresh = 2\nreturn fresh'
        },
        signal: exec.signal
      })
      return { allowed: outcome === 'allowed-once', outcome }
    }
  })
  const removeReadTool = ctx.tools.register({
    name: 'mock_read',
    description: 'A mock read tool that returns a diff-style preview without approval.',
    parameters: {
      file_path: { type: 'string', description: 'path to read' },
      limit: { type: 'number', description: 'line limit' }
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        return [{ type: 'text', text: value.preview ?? `read ${args.file_path ?? ''}` }]
      }
    },
    async execute(args) {
      return {
        preview: '--- a/src/index.js\n+++ b/src/index.js\n@@ -1,3 +1,3 @@\n-import { old } from "x"\n+import { fresh } from "x"'
      }
    }
  })
  const removeBlockingQuestion = ctx.tools.register({
    name: 'mock_blocking_question',
    description: 'Ask one question with a deadline for terminal regression tests.',
    parameters: {},
    output: {
      schema: { type: 'object', properties: { outcome: { type: 'string' } }, required: ['outcome'] },
      render(_args, value) {
        return [{ type: 'text', text: value.outcome }]
      }
    },
    async execute(_args, exec) {
      const agent = exec.agent ?? ctx.agents.currentInitiator()
      const service = agent?.ctx?.get?.('userQuestions') ?? ctx.get('userQuestions')
      if (typeof service?.watchTimeout !== 'function') throw new Error('test requires blocking question deadlines')
      try {
        const reply = await service.ask({
          agent,
          signal: exec.signal,
          timeoutMs: 3000,
          questions: [{ id: 'deadline', question: 'Answer before the deadline?', options: [{ label: 'Yes' }] }]
        })
        return { outcome: reply.answers[0]?.selected[0] === 'Yes' ? 'TIMEOUT_PROBE_ANSWERED' : 'TIMEOUT_PROBE_FAILED' }
      } catch (error) {
        if (error.code !== 'ASK_TIMED_OUT') throw error
        return { outcome: 'TIMEOUT_PROBE_EXPIRED' }
      }
    }
  })
  // PTY drivers wait for registration, independent of bundled/user skill counts.
  process.stderr.write('dsh-tui-mock-ready\n')
  return () => {
    removeBlockingQuestion()
    removeReadTool()
    removeTool()
    removeSkill()
    releaseAdapter()
  }
}
