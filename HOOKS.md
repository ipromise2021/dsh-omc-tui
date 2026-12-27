# DSH Hooks 接入指南（终端事件通知）

> 核对基准：DeepSeek Harness `0.3.0-rc.4` 源码（当前运行版本）。\
> 范围：只记录 DSH 原生 Cordis hooks 与 durable `session/event`，不涉及 Claude Code / Codex hooks 兼容桥。\
> 读者：在 `dsh-omc-tui` 或独立终端运行时中接入事件通知的维护者。DSH 升级后需重新核对事件签名与 payload。

## 结论

- DSH 没有独立的“hooks 配置文件”。它的原生接入面是 **Cordis 事件 `ctx.on(...)`** 与持久化事件 **`session/event`**。
- `dsh-omc-tui` 是 Host 内的 Cordis 插件，可直接在当前进程订阅；根 `ctx` 能收到所有 agent/session 的事件，`agent.ctx` 只收该 agent 作用域内的事件。
- 做通知优先订阅 **观察型事件**（`emit` / `session/event`）；`waterfall` / `serial` 是控制型钩子，会参与决策或阻塞流程，不要在里做耗时通知。
- **当前会话通知不需要先改运行时代码**：`dsh-omc-tui` 现有订阅已覆盖审批、提问、状态与 `turn/end`。
- **后台/多会话通知需要一次小调整**：把只处理 `this.agent` 的监听升级为根 `ctx` 的全局观察，按 `agent.id` / `session.header.id` 维护状态映射，并补订阅 `agent/error`、`subagent/end` 等。
- **MCP Elicitation 不支持**：DSH `0.3.0-rc.4` 的 MCP 客户端不支持 human-input elicitation，因此没有对应 hook。

## 1. 事件模式与使用原则

| 模式 | 含义 | 通知场景 |
| --- | --- | --- |
| `emit` | 同步广播；同步异常汇总后抛出，具体影响取决于事件发布方的处理 | ✅ 适合观察，需核对异常处理 |
| `session/event` | 事件提交到会话日志后广播，可重放 | ✅ 首选 |
| `waterfall` | 监听器环绕 `next()` 组成决策链；可以返回决策、替换或阻断 | ⚠️ 仅用于应答或控制；纯观察必须 `return next()` |
| `serial` | 顺序 `await` 每个监听器，可能阻塞被等待的流程 | ⚠️ 保持轻量，不要做耗时 IO |
| `parallel` | 等待所有监听器完成 | 仅用于 `session/flush` 等确认点 |

- 用 `ctx.on(...)` 注册，返回的 disposer 要保存并在退出/切换时清理（TUI 存入 `this.disposers`）。
- `ctx.on(name, listener, { prepend: true })` 可以把观察者放到其他监听器之前。
- 观察者应自行隔离异常；通知投递应异步、可丢失、带防抖/去重。`session/event` 会隔离观察者失败，而 `session/created` 的同步监听器抛错会导致会话创建回滚。
- waterfall 观察者写法：先记录“等待中”，再把调用透传给下游；除非你就是应答者，否则不要自己返回答案。

## 2. 观察型原生 hooks（推荐用于通知）

以下事件均为 `emit`（除特别标注），可直接用于订阅。

| Hook | payload | 说明 / 通知用途 |
| --- | --- | --- |
| `session/event` | `(session, event)`；`event = { type, seq, time, data }` | **统一事实源**。事件提交到会话日志后触发（post-commit，不保证已刷入存储），覆盖 `turn/*`、`tool/call`、`tool/result`、`approval/*`、`user/message`、`assistant/message`、`job/*`、`plan/mode` 等。推荐作为通知主干 |
| `agent/status` | `{ agent, status }`；`status: 'idle' \| 'running'` | 仅在状态翻转时触发。连续排队的新 turn 可能不会再触发 `running`，需结合 `turn/start` / `turn/end` |
| `agent/error` | `{ agent, turn, step, error }` | 步骤/本轮失败。用户取消不会触发；可能包含没有 durable turn 位置的失败，可与 `turn/end error` 配合 |
| `agent/created` | `{ agent, source, signal? }`；`source: startup \| resume \| clear \| compact` | **`serial` 且被等待**：创建完成前会等监听器。适合初始化通知映射/会话就绪，保持轻量快速返回，不要 `await agent.whenIdle()` 或做耗时 IO |
| `agent/disposed` | `{ agent }` | 清理该 agent 的通知状态 |
| `session/created` / `session/disposed` | `(session)` | 会话进入/离开 live store，用于补全映射和清理；`session/created` 同步监听器抛错会回滚创建 |
| `tools/result` | `(exec, result)`；最终冻结结果 | 工具完成/失败的只读观察：`exec.name`、`exec.callId`、`result.isError`、`result.error` |
| `subagent/start` | `info`：`runId`、`provider`、`parentSessionId`、`id`、`local` | 子代理启动；`id` 是子会话 id |
| `subagent/end` | `info` + `stopReason`、`lastAssistantMessage?` | 子代理结束通知，用 `runId` 与 start 配对 |
| `agent/inbox/inserted` | `{ agent, message }` | 消息进入 live inbox（排队提示、静默监测） |
| `agent/inbox/claimed` | `{ agent, message, turn }` | 消息被某个 turn 认领 |
| `agent/inbox/discarded` | `{ agent, message }` | 消息被丢弃；通知状态可据此清理 |
| `agent/assistant-stream` | `{ agent, frame }`；`frame.type: start \| chunk \| end` | 仅适合流式渲染/活动指示，不适合作为完成通知 |
| `tools/change` | 无 | 工具注册/注销变化，非 agent 通知 |

补充：

- `tools/result` 与 `session/event` 的 `tool/result` 区别：前者是实时冻结结果对象（`result.isError`），后者是写入会话日志的事件（`event.data.message.isError`、`event.data.error?.code`）。只做通知时二者皆可，跨会话/重放用 `session/event`，需要实时拿到工具执行对象用 `tools/result`。
- 后台任务也可观察 `session/event` 的 `job/registered` / `job/settled`；TUI 当前另有 `ctx.jobs.events.subscribe` 的实时订阅路径（见第 7 节）。

## 3. 交互等待 hooks（waterfall）

### 3.1 `approval/request` —— 等待权限审批

```js
ctx.on('approval/request', (req, next) => {
  return next()
}, { prepend: true })
```

- `req`：`agent`、`toolName`、`callId?`、`reason?`、`displayReason?`、`signal?`
- 返回值：`'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`
- 仅在有效审批策略不是 `'never'` 且请求未取消时派发。
- 落盘审计（`session/event`）始终记录：
  - `approval/asked`：`{ id, toolName, callId?, reason? }`
  - `approval/decided`：`{ id, outcome }`
- 由于 `approval/asked` / `approval/decided` 在 `policy: 'never'` 下也会出现，**“真正等待用户审批”的实时信号应使用 `approval/request`**；历史重建/审计再用落盘事件。
- 纯观察者建议 `{ prepend: true }` 并 `return next()`；TUI 自己是当前 agent 的应答者时，直接在自己的审批函数里发通知。

### 3.2 `user-questions/request` —— 等待用户输入 / 计划确认

```js
ctx.on('user-questions/request', (request, next) => {
  return next()
}, { prepend: true })
```

- `request`：`questions[]`（`id`、`question`、`detail?`、`options?`、`multiSelect?`、`header?`、`intent?`）、`agent?`、`signal?`、`wait?: { callId, timed? }` 或 `timeout: { id }`
- 返回：`{ answers: [{ id, selected: string[], custom? }] }`
- 触发来源：`ask_user_question`、`exit_plan_mode`（计划评审），以及带 `intent.kind === 'approval'` 的审批卡片式提问。
- 判定计划评审：`request.questions.some(q => q.intent?.kind === 'plan-review')`。
- 没有单独的 durable `user-question/asked` 事件；持久化侧可看 `tool/call` / `tool/result`，以及 timed 提问的投影状态。
- 纯观察者同样使用 `{ prepend: true }` + `return next()`。若下游已有 answerer 直接返回答案，后续监听器不会再收到，所以观察者要提前注册或直接作为 answerer。
- TUI 当前通过 `userQuestions.registerProvider`（服务提供时）或 `user-questions/request` 接管当前会话的提问面板。

## 4. 控制型 hooks（不要只当通知钩子）

| Hook | 模式 | 作用 |
| --- | --- | --- |
| `agent/pre-step` | `waterfall` | 步骤进入前拒绝或替换消息（返回 `enter` / `reject`）；每个 proposed step 批次都会走这里，包括 steering 与注入上下文 |
| `agent/request-error` | `waterfall` | 模型请求失败后决定重试（`{ kind: 'retry' }`）或保留错误；可能尚未最终失败 |
| `agent/turn-stopping` | `serial` | 自然停止边界，监听器可 `agent.steer()` 强制再执行一步；不等于 turn 已结束 |
| `tools/pre-execute` | `waterfall` | 工具执行前 `allow / deny / cancel / ask`，可被审批/守卫使用 |
| `tools/execute` | `waterfall` | 包裹工具实际执行，适合超时、重试、埋点；不是通知点 |
| `tools/post-execute` | `waterfall` | 接受/替换/带反馈阻断工具结果；工具抛错也会进入；可加 `additionalContexts` |
| `approval/request` | `waterfall` | 见第 3.1 节 |
| `user-questions/request` | `waterfall` | 见第 3.2 节 |
| `agent/request` | `waterfall` | **已废弃**，不要接 |

其他非通知控制点：`system-prompt/assemble`、`llm/stream`、`session/flush`（parallel）等；与事件通知无关，不在此展开。

## 5. `session/event` 与 `turn/end` 判定

`session/event` 在事件追加提交后触发，监听器失败会被隔离，不影响已提交的会话日志。常用事件：

| 事件 `type` | `data` 关键字段 | 用途 |
| --- | --- | --- |
| `turn/start` | `{ turn }` | 新一轮开始（可补足 `agent/status` 漏掉的排队 turn 开始） |
| `turn/end` | `{ turn, reason }` | **回合完成/失败/中断的最终依据** |
| `step/start` / `step/end` | `{ turn, step }` | 步骤起止 |
| `user/message` | `UserMessage` | 用户消息/注入上下文进入模型可见面 |
| `assistant/message` | 助手消息与流 | 回复完成 |
| `tool/call` | `{ turn, step, callId, name, arguments }` | 工具开始 |
| `tool/result` | `{ turn, step, message, error?, meta? }` | 工具结束；`message.isError`、`error.code` |
| `approval/asked` | `{ id, toolName, callId?, reason? }` | 审批发起（审计） |
| `approval/decided` | `{ id, outcome }` | 审批结果（审计） |
| `job/registered` / `job/settled` | 任务身份、状态与结果 | 后台任务生命周期 |
| `plan/mode` | `{ active }` | 计划模式切换 |
| `command/run` / `command/done` | 命令与结果 | Slash 命令生命周期 |

### `turn/end` 的 `reason.kind`

| `reason.kind` | 语义 | 通知建议 |
| --- | --- | --- |
| `completed` | 正常完成 | ✅ 本轮完成 |
| `error` | 失败，`reason.error` 为 `LlmFailure` | ✅ 本轮失败 |
| `aborted` | 被取消；`reason.reason.kind` 为 `user` / `parent` / `hook` / `disposed` / `legacy` | 用户中断判断 `reason.reason.kind === 'user'` |
| `blocked` | pre-step 被拒绝，未进入模型步骤 | 可提示被阻止 |
| `max-tokens` | 达到输出 token 上限 | 可提示输出被截断 |
| `interrupted` | 崩溃恢复时补写的终止标记 | ❌ 不是实时用户中断 |
| `forked` | fork 种子关闭旧 turn 的标记 | ❌ 无需通知 |

注意：

- `agent/status` 只描述 `idle ⇄ running`，不要用它判断“每一轮完成”；以 `turn/end` 为准。
- `agent/turn-stopping` 之后仍可能因 `steer()` 进入新步骤，不以它作为最终完成信号。
- `agent/error` 是实时错误信号，可能在 `turn/end error` 之前到达，或报告没有 durable turn 位置的错误；做通知时两者可配合并按 turn/agent 去重。

## 6. 通知场景速查

| 通知场景 | 推荐接入 |
| --- | --- |
| 会话就绪 | `agent/created`（轻量处理）或 `session/created` |
| 用户提交 / 消息入队 | `agent/inbox/inserted` / `claimed` 或 `session/event` 的 `user/message` |
| 等待权限审批 | `approval/request`；历史/审计用 `approval/asked` + `approval/decided` |
| 等待用户回答 | `user-questions/request`（`intent` 为空或非 `plan-review`） |
| 等待计划确认 | `user-questions/request` 中 `question.intent?.kind === 'plan-review'` |
| 工具开始 / 完成 / 失败 | `session/event` 的 `tool/call` + `tool/result`；实时只读也可用 `tools/result` |
| 运行中 / 空闲 | `agent/status`，并结合 `turn/start` / `turn/end` |
| 本轮完成 | `session/event` 的 `turn/end` + `reason.kind === 'completed'` |
| 本轮失败 | `turn/end` + `reason.kind === 'error'`，辅以 `agent/error` |
| 用户中断 | `turn/end` + `reason.kind === 'aborted'` 且 `reason.reason.kind === 'user'` |
| 子代理开始 / 结束 | `subagent/start` / `subagent/end` |
| 后台任务完成 | `session/event` 的 `job/registered` / `job/settled`，或 `ctx.jobs` 的实时事件流 |
| MCP 表单（Elicitation） | ❌ 不支持：MCP 客户端不支持 human-input elicitation |

DSH 原生不存在这些 Claude Code 命名的事件：`Notification.*`、`PostToolUseFailure`、`StopFailure`、`Interrupt`、`Elicitation`、`ElicitationResult`。对应语义用上表原生事件组合判断。

## 7. `dsh-omc-tui` 当前接入情况

| 事件 / 服务 | 位置 | 当前处理 | 过滤范围 |
| --- | --- | --- | --- |
| `session/event` | `src/index.js` 初始化订阅 + `onSessionEvent()` | 投影消息、工具、`turn/end`、审批/压缩等；`onTurnEnd()` 处理错误原因 | 仅 `this.agent?.session` |
| `agent/status` | `src/index.js` 初始化订阅 | `onStatus()` 更新运行态 | 仅 `this.agent` |
| `agent/assistant-stream` | `src/index.js` 初始化订阅 | 流式文本/工具参数渲染 | 仅 `this.agent` |
| `approval/request` | `src/index.js` 初始化订阅 | `requestApproval()` 作为当前会话审批应答者 | 仅 `this.agent`；其他 agent `next()` 透传 |
| `user-questions/request` | `installQuestionHandler()` | `openQuestion()` 打开提问/计划评审面板，作为 answerer | 仅当前 owner |
| `ctx.jobs.events.subscribe` | `installJobsEvents()` | 任务列表与输出刷新 | 按 `owner === this.agent.id` 过滤 |
| `tools/pre-execute` | `danger-guard.js`、`browser-lease.js` 等 | 安全守卫/租约控制，不是通知订阅 | 局部控制钩子 |
| `agent/error` | `commands/btw.js`、`vision-router.js` | 旁路 Agent 的临时等待，不是主运行时通知 | 临时 agent |
| `subagent/start` / `subagent/end`、`tools/result` | — | 尚未在主运行时订阅 | 无 |

当前主运行时**没有**终端通知输出（BEL / OSC / 系统通知）和跨会话通知状态表；现有订阅主要是渲染与交互投影。

## 8. 推荐接入方式

### 8.1 当前会话通知

不需要先改运行时代码：在现有处理函数中复用已经接住的事件即可，例如：

- `requestApproval(request)` 被调用时 → “等待权限审批”；
- `openQuestion(request)` 被调用时 → 按 `intent.kind` 区分普通提问与计划评审；
- `onSessionEvent()` 收到 `turn/end` → 按 `reason` 通知完成/失败/中断；
- 等待结果或用户决定后，在既有完成路径里清除通知状态。

需要注意：`session/event` 只在当前会话生效；若只做当前会话通知，这已足够。

### 8.2 后台/多会话通知（后续需要时再做）

要覆盖非当前会话，建议新增一个独立的根 `ctx` 级观察者，不把通知逻辑塞进当前 agent 的渲染分支：

- 在根 `ctx` 上监听 `session/event`、`agent/status`、`agent/error`、`agent/disposed`、`subagent/end`；不再用 `this.agent` 过滤。
- 用 `session.header.id` 索引会话，用 `agent.id` 关联 Agent；`subagent` 的 `id` 是子会话 id，`parentSessionId` 指向父会话。
- 对 `approval/request` / `user-questions/request` 的纯观察使用 `{ prepend: true }` 并 `return next()`；不要截走其他会话的请求。若 TUI 自己就是某个会话的 answerer，继续由原有处理函数应答并发通知。
- 用 `agent/disposed`、`session/disposed` 清理对应状态，避免重启/切换后残留“等待中”。

示意骨架（只表达订阅关系，通知投递、去重、勿扰策略另设）：

```js
const disposers = [
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') observeTurnEnd(session, event.data)
    if (event.type === 'tool/result') observeToolResult(session, event.data)
  }),
  ctx.on('agent/status', ({ agent, status }) => observeStatus(agent, status)),
  ctx.on('agent/error', ({ agent, error }) => observeError(agent, error)),
  ctx.on('agent/disposed', ({ agent }) => cleanupAgent(agent)),
  ctx.on('subagent/end', (info) => observeSubagentEnd(info)),
  // 纯观察者：提前注册并透传，不抢答其他会话的请求
  ctx.on('approval/request', (request, next) => {
    observeApprovalWaiting(request)
    const pending = next()
    observeApprovalSettled(request, pending)
    return pending
  }, { prepend: true }),
  ctx.on('user-questions/request', (request, next) => {
    observeQuestionWaiting(request)
    const pending = next()
    observeQuestionSettled(request, pending)
    return pending
  }, { prepend: true }),
]
```

### 8.3 独立进程 / Remote API

如果终端运行时不是 Host 内 Cordis 插件，而是通过 Remote API 连接：

- DSH 只转发 `packages/api/remotes/src/remote-events.ts` 白名单中的事件；相关项包括 `api-session/status`、`api-session/error`、`api-session/added`、`api-session/removed`、`api-session/activity`、`approval/request`、`user-questions/request`、`agent-preset/selected`。
- Remote 侧没有 `session/event`、`agent/status`、`agent/error` 这些原始名称；使用 `api-session/*` 与 session controller 的投影/状态流。
- `SessionState.pendingInput` 提供 Remote 待处理请求的等待态（`approval` / `question` / `other`）；`SessionWaitValue.reason === 'input-required'` 可表示需要用户输入。
- 该路径需要 Host 挂载 session-controller 等 Remote 服务，和 CLI 内嵌 TUI 的进程内 `ctx.on` 不是同一条链路。

## 9. 源码索引（DSH `0.3.0-rc.4`）

- `packages/core/agent/src/runtime-types.ts`：agent 生命周期、状态、inbox、pre-step、turn-stopping、错误事件
- `packages/core/tools/src/events.ts`、`contracts.ts`、`pipeline.ts`：工具 pre/execute/post/result 钩子与结果类型
- `packages/core/session/src/index.ts`、`types.ts`：`session/event`、`TurnEndReason`、`AgentCancelCause`、`SessionEvent`
- `packages/interaction/user-approval/src/types.ts`、`index.ts`：`approval/request`、`approval/asked` / `approval/decided`
- `packages/interaction/user-questions/src/types.ts`、`index.ts`：`user-questions/request`、问题与 intent 结构
- `packages/subagent/subagent/src/index.ts`、`types.ts`：`subagent/start` / `subagent/end`
- `packages/api/remotes/src/remote-events.ts`、`packages/api/session-controller/src/types.ts`：Remote 白名单、`SessionState` / `pendingInput`
- `docs/subsystems/mcp.md`：MCP prompts、elicitation、tasks、resource subscriptions 不支持
- 本仓库 `src/index.js`、`src/commands/btw.js`、`src/vision-router.js`：TUI 现有订阅
