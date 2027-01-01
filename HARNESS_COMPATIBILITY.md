# DSH TUI · Harness 兼容性契约

本项目是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的原生终端 projection layer，不是独立 Agent runtime。TUI 可以自主管理终端渲染和即时交互；所有可影响 Agent、会话、工具或持久化配置的功能，必须以 Harness 官方服务和 durable event 为真相源。

## 规则

1. Agent 业务状态不在 TUI 复制：会话、运行状态、权限、模型、任务、技能与配置均从 Harness 读取。
2. 业务写入走官方 API：不要由 TUI 直接篡改 session log、权限状态、模型状态或 Harness 配置文件。
3. durable event 是可重放状态的依据：恢复会话时，应由事件重建 UI，而不是使用未持久化的内存缓存猜测状态。
4. 可选服务须 capability-detect：服务未挂载时显示明确提示或关闭该入口，不能静默伪造结果。
5. Harness 仍为 developer preview。源码的 peer 依赖支持 `^0.2.1-rc.2 || ^0.2.2-rc.3 || ^0.2.3-alpha.2 || 0.3.0-rc.2 || 0.3.0-rc.3 || 0.3.0-rc.5 || 0.4.0-rc.1 || 0.4.0-rc.2`，Cordis 范围另包含 `^4.2.0-alpha.1`。实际运行时验证范围见下文。Session V4 的迁移由 Harness 负责，TUI 经 `readEvents()`、`snapshotEvents()` 和 `sessionQuery` 投影。工具失败兼容读取 `message.isError`、`error.info` 与旧版 `error.reason`，持久化生命周期由 `ctx.agents.create/resume()` 返回的 handle 管理。每次升级后，仍须复核 patch、注入服务、命令签名、事件 payload，并运行真实 Profile 的图片与 PTY 回归。

## 已适配的 Harness 能力

| TUI 功能 | Harness 适配 | 状态来源 / 写路径 |
| --- | --- | --- |
| 创建、恢复和提交对话 | `ctx.agents`、`ctx.sessions`、`sessionQuery` | `agents.create/resume`、`agent.followup`、durable `session/event`；读取使用官方 `snapshotEvents()`，不直接持有 persistence service |
| 会话重命名 | `ctx.sessionTitle.rename(session, title)` | 官方服务规范化标题并记录完整 `session/title`，以 user source 固定手动标题；服务不可用或写入失败时显示错误 |
| 流式输出、reasoning、工具调用、usage | `session/event`、`agent/status` | durable 消息/工具/usage 事件与 agent 状态；历史 reasoning/thought/thinking 与普通 text 分开展示 |
| 模型与 effort | `ctx.llm`、`agent.model`、`agentDefaultModel`、`session.requestHeader()` | 新版以官方 pending selection 为准；旧版依次读取终端已确认选择、请求头及 Agent 初始路由。视觉能力、effort 和状态展示使用同一路由，`model.select()` 保存当前会话选择，`saveSelection()` 保存新会话默认 |
| Agent preset 与 plan/build | `agentPresets`、`planMode`、`subagentModelSelection` | preset mount/recompose 与 durable preset/plan 事件；Host 挂载官方 subagent model-selection settings 服务 |
| 权限审批 | `permissionPresets`、`approval/request` | rc.1 `current(session)` / `set(session, name)`、审批回调、durable permission 事件 |
| Slash 命令 | `ctx.commands` | 官方 command registry 的 find/list/execute |
| 上下文压缩 | `ctx.compaction`（`compaction-basic`）与官方 `/compact` | 阈值压力压缩在 `agent/pre-step` 内自动执行并继续当前回合（`thresholdRatio` 默认 0.8，保留原文尾部）；TUI 只投影 `compaction/start`、`compaction/summary`、`compaction/end`，不自行改写会话历史 |
| Skills | `ctx.skills` | 官方 skill registry；技能选择仅回填输入，由 Harness tool 注入 |
| 图片附件 | `ctx.attachments` | 粘贴时 `validateImage`；普通消息提交时批量 `saveImages`，命令图片由 registry admission 负责；durable ref 不携带 base64/本地路径 |
| 问卷 | `ctx.userQuestions` + `dsh-tool-ask-user` | TUI 注册 provider，支持选项、`custom` 自由文本和多行回答 |
| 后台任务 | `ctx.jobs` | list/read/kill/onJobsChanged；归一化 bash、subagent、workflow 等任务快照，不自行制造百分比进度 |
| 图片命令 | `ctx.commands` + `ctx.attachments` | 以新版 `execute(agent, line, images, signal)` 传递 `/goal`、官方 `/plan` 等命令图片附件；准入失败保留 composer draft |
| TUI 设置 | `ctx.settings` / settings-file | `dsh-omc-tui` namespace，主题与输入历史偏好持久化到 `$DSH_HOME/settings.yaml` |
| 会话当前目录 | `ctx.workingDirectory` | `get(session)` 读取；新版 `workspace-root/change` 和旧版 `working-directory/change` 均驱动技能、Git、文件菜单和 Shell 历史刷新。文件、Shell 与显示使用当前目录，immutable header 仅表示原始项目 |
| Provider 凭据 | `ctx.credentials` | `describe(ref)` 查询是否配置，`set(ref, value)` 写入官方存储。删除 Provider 只撤销路由配置，共用凭据仍可供其他路由和 Profile 使用 |

`0.2.1-rc.2` 的 Standard/PTC/Cordis 使用官方时间上下文与托管子 Agent，不再声明 `backgroundMode`。Minimal 按官方定义挂载仅图片读取的 `tool-fs` 与独立压缩组。Web 的自动化工具依赖 Web Host，本 TUI 不挂载该工具；`tool-ralph` 已从 base 移除，TUI 不再 patch 该 entry。提示词不再引用 `{{cwd}}`，无 Preset 的旁路 Agent 也通过官方 working-directory context 接收当前目录。Shell 历史按实际执行目录存储，目录切换后重新加载，恢复列表的项目归组仍使用创建时的 header。

官方新旧发布源码中，默认模型保存、附件、命令、权限和问答核心调用签名未变。Jobs 使用不透明 UUID ID，并增加 `job/registered` / `job/settled` durable 事件；TUI 继续经 `jobs` 服务管理活跃任务。新版凭据优先级为托管文件、继承环境变量、项目与用户 dotenv 回退，具体读取由官方服务处理。

Reasoning effort 必须来自具体模型的 `reasoning.efforts` 元数据。官方适配器可直接提供能力；第三方中转或本地反向代理无法暴露该元数据时，由用户在 `models[].reasoningEfforts` 中声明选择 ID 到网关值的映射。元数据缺失时使用 Provider 默认行为，TUI 显示 `PROVIDER`，不生成或发送猜测档位；能力查询本身失败时则显示真实诊断。

用户确认 effort 后，TUI 将当前 provider、model 与规范化 effort ID 作为一份完整选择交给 `agentDefaultModel.saveSelection()`。内存状态只在 Harness 设置写入成功后更新，因此新会话可通过 `currentSelection()` 恢复相同档位，写入失败也不会造成界面状态与持久化配置分叉。直接命令输入必须先匹配当前模型声明的 effort；无效值不会持久化。选择不支持 reasoning effort 的模型时，通过省略 `reasoningEffort` 的完整保存清除旧覆盖值。

## DSH 0.4.0-rc.2 适配（TUI v0.2.23）

2027-01-01 核对 npm，DSH 的 `latest` 与 `next` 均为 `0.4.0-rc.2`。Node.js 要求与 `rc.1` 相同：`^24.22.3 || >=26.13.1`。

- **源码对照**　逐包对比 `rc.1` 与 `rc.2` 的 `src/`：TUI 注入的 `agents`、`agentDefaultModel`、`agentPresets`、`permissionPresets`、`commands`、`sessionQuery`、`settings`、`systemPrompt`、`tools` 及其依赖的 Agent loop、Session、Jobs、UserApproval、UserQuestions 包源码一致；`dsh-base/cordis.patch.yml` 组合行一致，patch 引用的 row id 与插入包均未变化。差异集中在 Web Client UI、Computer Use 与实验包，TUI 不引用；`dsh-desktop-host`、`dsh-host-authentication-desktop`、`dsh-remote-config` 三个 Desktop 包被移除，TUI 亦不引用。
- **升级指南**　官方 `v0.4.0-rc.2` 节唯一条目：`write` 与 `apply_patch` 新建文本文件改为请求 `0644`（受宿主 umask 限制），`ctx.fs.writeText` 同样受影响。TUI 不经 `ctx.fs` 写文件，自身设置与历史文件仍由 `node:fs` 管理；需要私有文件时在启动 DSH 前设置 `umask 077`。
- **版本声明**　peer 范围加入 `0.4.0-rc.2`，保留 `0.4.0-rc.1` 与更早版本。

在 macOS、Node.js `24.22.3` 上以隔离的 `0.4.0-rc.2` npm 安装验证（`DSH_RUNTIME_DIR`）：

| 检查 | `0.4.0-rc.2` |
| --- | --- |
| Profile 装配（隔离 `DSH_HOME`，`dsh plugin add` 本地目录后 `dsh tui --dump-config`） | 通过：无 `incompatible-version` / `skipping profile bundle`，`tui-runner`、`cordis-host-runner`、`cordis-inspect-providers`、`subagent-model-selection-settings`、`tui-legacy-preset-registry`、`mcp-chrome-devtools` 六行均在组合树中 |
| 反向验证 | 临时移除 `0.4.0-rc.2` 的 peer 范围后，`rc.2` 启动器报 `skipping profile bundle "dsh-omc-tui"` 并省略全部 TUI 行，证明版本声明即加载门禁 |
| `npm run verify` / `npm test` | 模块导入通过；单元套件全部通过 |
| `test:harness` | 11/11（提问超时与作答、权限沙箱、多目录工作区），Sidecar 提示词、模型选择与标题用例通过 |
| PTY 八组 | 未在本轮重跑；`rc.1` 结果见下节，Host 源码一致 |

## DSH 0.4.0-rc.1 适配（TUI v0.2.21）

2026-12-28 核对 npm，DSH 的 `latest` 与 `next` 均为 [`0.4.0-rc.1`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1)。建议固定候选版本，Node.js 需满足 `^24.22.3 || >=26.13.1`。

- **Preset 装配**　Standard 和 Cordis 在 `rc.5` 保留 Workflow，`0.4.0-rc.1` 跳过已移除的插件。PTC 和 Minimal 通过官方 `tools.restrict()` 屏蔽旧 Base 声明的全局 `workflow`，Minimal 也屏蔽旧版的独立 `list_agents`。
- **任务投影**　`0.4.0-rc.1` 先以 `attached: true` 登记前台 Shell，超时后经 `detached` 转入后台。`/jobs`、状态栏计数和事件刷新都排除 `attached` 任务，与官方 `job-controller/rows.ts` 一致。退出确认和退出清理仍包含前台任务，避免遗留进程。
- **`/provider`**　删除通过官方设置接口移除路由配置。API Key 保存在 DSH 的共用凭据存储，其他路由或 Profile 仍可引用。设置服务不可用时，保存和删除均报错。关闭面板后，后续失败记录为一条错误，进行中的写入会阻止重复提交。
- **压缩**　`0.4.0-rc.1` 的 `compaction-basic` 默认 `thresholdRatio 0.9`、`headroomTokens 32768`，计算阈值时不再扣除输出上限。TUI Profile 仍显式设置 `thresholdRatio: 0.8`，因此比官方默认更早压缩，但也不是 `rc.5` 的原阈值。TUI 只投影 `compaction/*` 事件，不改变压缩行为。

在 macOS、Node.js `24.22.3` 上验证（隔离运行时与 `DSH_HOME`，模型响应为本地 mock）：

| 检查 | `0.4.0-rc.1` | `0.3.0-rc.5` |
| --- | --- | --- |
| `test:harness` | 11/11，含多目录与真实 `LocalJobRegistry` 的 attached → detached | 9/9，attached 用例按能力跳过 |
| `--dump-config` 与默认配置启动、退出 | 通过 | 通过 |
| PTY 八组（含提问超时与作答、PTC、四 preset 工具目录） | 8/8，Standard/Cordis 无 `workflow` | 8/8，Standard/Cordis 保留 `workflow` |
| 跨版本恢复 | `rc.5` 生成的会话在 `0.4.0-rc.1` 通过 `/resume`、`-c`、模型、effort 和图片路由 | — |
| 真实 Bash 超时与手动压缩 | Bash 超时后的状态栏、`/jobs` 完成状态及会话恢复通过，`/compact` 成功生成检查点 | 见下节 |

- **多目录工作区**　集成测试通过 `workspaceRegistry.environments.setResources()` 配置两个真实目录，使用 `workingDirectory.set()` 切换活动目录。验证同名文件引用、文件补全和相对导出路径跟随活动目录，`@` 引用不能通过 `..` 读取另一个目录。TUI 没有新增多目录管理界面。
- **自动压力压缩**　PTY 测试使用 200,000 token 的模型窗口，mock Provider 报告 160,000 输入 token，触发 Harness 的自动压缩。验证下一次请求和 `-c` 恢复后的请求都包含带摘要的 `compact-checkpoint`。用量与摘要由本地夹具提供，压缩决策、会话存储与恢复由真实 Harness 执行。

未覆盖真实云模型的长上下文压力、会话全文搜索和多目录管理界面。PTY 需在宿主沙箱外运行，否则 `sandbox-exec` 无法嵌套，PTC 会失败。

## DSH 0.3.0-rc.5 适配（TUI v0.2.20-rc.2）

- [DSH 0.3.0-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.5) 允许执行 PowerShell 时省略 `description`。TUI 从 `command` 提取命令摘要。Bash 和 PowerShell 超时转后台时，TUI 将工具结果末尾的交接标记与同次调用的 `job/registered` 或 `job/settled` 事件核对。实际任务状态和输出仍由 `/jobs` 读取。
- 在 macOS、Node.js `24.22.3` 上，用 `0.3.0-rc.5` 默认 Provider 配置验证启动和退出。用本地 mock 模型驱动真实 Bash，在 `0.3.0-rc.2`、`0.3.0-rc.3` 和 `0.3.0-rc.5` 上验证超时转后台后可通过 `/jobs` 查到任务。还验证了 `rc.5` 的 Bash 可以省略 `description`，普通命令打印相同末行时仍显示正常完成。PowerShell 覆盖 TUI 事件投影，Windows 上的真实 PowerShell 执行未验证。
- `0.2.3-alpha.2`、`0.3.0-rc.2`、`0.3.0-rc.3` 和 `0.3.0-rc.5` 均通过 Harness 集成与八组 PTY 回归。`rc.3` 与 `rc.5` 额外验证了提问超时、取消和及时作答。用 `rc.2`、`rc.3` 生成的会话在 `rc.5` 验证了 `/resume`、`-c`、模型、effort 和图片路由。

## DSH 0.3.0-rc.3 适配（TUI v0.2.20-rc.1）

- [DSH 0.3.0-rc.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.3) 通过 `request.timeout.id` 提供阻塞提问的截止时间。TUI 用 `userQuestions.watchTimeout()` 观察倒计时，Host 通过 `AbortSignal` 和 `ASK_TIMED_OUT` 决定超时结果。提交、取消或切换会话都会释放该面板的观察者。
- `0.3.0-rc.3` 的真实启动使用默认 Provider 配置，验证进入终端并正常退出。Harness 和 PTY 测试使用本地 mock 提供模型响应，覆盖截止瞬间作答、超时、外部取消和切换会话后的迟到回调。缓冲的 `Esc` 和未收齐的粘贴只会交给原来的会话与提问面板，后续独立按键仍可编辑草稿。
- 跨版本恢复使用 `0.3.0-rc.2` 生成的测试会话，复制到独立的 `0.3.0-rc.3` 测试 Home 后验证 `/resume`、`-c`、模型、effort 和图片路由。

在 macOS、Node.js `24.22.3` 上验证：

| Harness | 集成测试 | PTY |
| --- | --- | --- |
| `0.3.0-rc.3` | 通过，覆盖阻塞提问截止时间 | 8/8，含超时和及时作答 |
| `0.3.0-rc.2` | 通过，按能力跳过三项新版截止时间用例 | 8/8 |

## 2026-12-15 · DSH 0.3.0-rc.2 适配（GitHub v0.2.19）

[0.3.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.1) 拆分了 Session 服务。[0.3.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.2) 的 Node.js 范围为 `^24.22.3 || >=26.13.1`。本轮仅为该 RC 增加精确 peer 范围，保留旧版声明。

- **Profile**　启用 Base 预设注册表，旧版按 Base 依赖声明补挂。仅在旧版导出存在时加载 `dsh-tool-cordis/host`。PTC 使用新版 `dsh-tool-registry-ptc`，旧版使用 `dsh-agent-tool-presentation`。
- **会话**　生产环境通过 `ctx.agents.create/resume` 获取 Agent。异步初始化和恢复优先使用 `readEvents()`，旧版与同步渲染仍读取 `snapshotEvents()`。测试夹具在新版挂载 Session Store、Session Data 和 Session Projections。
- **权限**　预设、沙箱和审批策略变化时重读官方有效权限。`/new` 和 `/clear` 仅继承可写的预设名。对 `custom` 保留新会话的 Harness 默认策略。
- **计划与清单**　`plan-review` 支持 Markdown 分页、原文和自定义反馈，答案沿用原始选项标签。`/tasks` 与状态栏在 `turn/start` 清空上一回合的清单。
- **长会话**　按不可变事件复用工具摘要与展开布局。合并流式输出时只调整追加区块的位置。可运行 `npm run benchmark:transcript -- --warm --turns=400 --iterations=5` 对比同一组历史事件的重复投影。

在 macOS 和 Node.js `24.22.3` 上，`npm run verify`、`npm test`、`git diff --check` 与打包预检均通过。以下测试在隔离的 `DSH_HOME` 中加载本地源码。

| Harness | 默认模型配置启动及退出 | `test:harness` | PTY 八组 | 用 rc.2 续接旧会话 |
| --- | --- | --- | --- | --- |
| `0.2.2-rc.5` | 通过 | 通过 | 8/8 | 通过 |
| `0.2.3-alpha.2` | 通过 | 通过 | 8/8 | 通过 |
| `0.3.0-rc.2` | 通过 | 通过 | 8/8 | 同版本恢复通过 |

默认配置仅验证启动和退出。PTY 使用真实 CLI、Agent Loop、审批、工具和持久化，本地 mock 提供模型响应。覆盖计划末页与审批结果、四个 preset、实际 PTC 执行、队列、图片和模型选择。跨版本验证使用旧版新建的测试会话，核对历史、模型、effort 和图片路由。未发起云模型请求，未测试真实浏览器操作、Windows 或 Linux。

长会话基准使用 120 列、400 回合、12,400 个合成事件。相对 `5406823`，缓存预热后 5 次重复投影的中位耗时，折叠视图由 258.84 ms 降至 49.89 ms，全展开由 916.91 ms 降至 64.70 ms。两次输出分别保持 9,999 和 28,799 行。该基准只测重复投影，不代表首次打开会话的延迟。

## 2026-11-28 · DSH 0.2.3-alpha.2 源码适配（收录于 GitHub v0.2.19）

本轮按 [alpha.2 Release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.2) 与发布包核对，以 npm `latest` 的 `0.2.2-rc.5` 做回归。`alpha.2` 的 Node 范围为 `^24.22.3 || >=26.13.1`；本轮使用 macOS / Node.js `24.22.3`。

- **工作目录**：新版由 Host 操作记录 `workspace-root/change`，TUI 继续经官方 `workingDirectory.get(session)` 读取，不复活已移除的模型 `working_directory` 工具。新增事件现在同样清理旧目录文件候选、刷新技能/Git、重新加载 Shell 历史；旧事件仍兼容。
- **工具错误**：兼容工具执行结果中的 `error.info.{name,code}` 身份，同时保留 durable `tool/result` 的扁平 `error.{name,code,reason}` 读取。详情保留官方 message/reason，不用嵌套身份替换真实错误文本。
- **系统提示词**：新版 SystemPrompt 注入 `sessionProjections`。独立真实运行测试先挂载该服务；TUI Profile 继续使用 Base 官方组合。增量 `system/message` 章节与压缩后的重建由 Harness Agent Loop 管理，TUI 不组装或覆盖系统历史。
- **Cordis 与 PTC**：peer 范围加入 Cordis `4.2.0-alpha.1`。Profile 沿用官方插件 API，未使用已移除的 `ctx.root` 或 `inspectSession`。Cordis 目录测试接受新版 `cordis_inspect` 或旧版 `cordis_inspect_query` 中的一个，并拒绝重复注册。PTC 继续交给官方 executor/runtime 处理，测试执行真实 `run_code` 程序。

新增目录事件和嵌套错误身份回归均先复现失败，再实施最小修复。两版真实运行测试已通过，覆盖提示词组装、官方 pending 模型/effort、标题重放与 Chrome MCP 握手。

| 检查 | 2026-11-28 结果 |
| --- | --- |
| `npm run verify`、`npm test` | 全部通过 |
| `test:harness` | `0.2.3-alpha.2`、`0.2.2-rc.5` 均通过 |
| `test:pty` | 两版均完整八组通过：e2e、features、file、image、interaction、queue、resume、model-resume |
| PTC 与恢复 | 两版均执行真实 PTC 程序；覆盖模型/effort、pending 选择、`/resume` / `-c`、审批、图片、队列与四 preset 工具目录 |
| 源码与审查 | 两版测试夹具 60 个源码/配置文件及 mock adapter 与工作区一致；独立只读审查无待修问题，`git diff --check` 通过 |

该轮历史验证使用全局 CLI `0.2.3-alpha.2` 和独立运行时 `0.2.2-rc.5`，未使用日常 Profile 配置。

测试均使用无凭据 mock Profile；仅模型响应为本地夹具，CLI、Agent Loop、持久化、审批、图片处理与工具执行使用真实 Harness。未覆盖真实云模型、实际浏览器操作、真实工作树创建或 Windows/Linux；不将预发布范围声明视为对未来版本的验证。

## 2026-11-14 · DSH 0.2.2-rc.3 源码适配（收录于 GitHub v0.2.19）

- **模型选择**：新版优先读取 `agent.model.current()`，`/model`、变体与 `/effort` 调用官方 `agent.model.select()` 记录 durable `model/selection`。不再注册修改 `agent/request` 路由的旧监听器；步骤路由与提示词的绑定交由 Harness。旧版继续沿用原有请求头/终端选择兼容路径。
- **effort 真相源**：状态栏、effort 选择器、切换模型、`/btw` 和提示建议优先读取官方 pending selection；清除 effort 后使用 Provider 默认值，旧的本地缓存不覆盖官方选择。
- **工具与 preset**：移除已废弃的根 `tools.mode` / `DSH_TOOLS_MODE` 配置，避免继承旧环境变量导致新版启动失败。PTC preset 保留官方仍支持的 `agent-tool-presentation` 兼容包装，由其选择作用域内的 PTC executor；其他 preset 使用原生执行器。Standard/PTC/Cordis 仅在旧导出可解析时挂载 `tool-subagent-control/list-agents`，新版开启 `modelSelection` / `modelDiscovery`，旧版保留 `modelSelectionSettings`。
- **运行环境**：DSH `0.2.2-rc.3` 要求 Node.js `>=24.9.0`；TUI 继续保留旧版 Harness 所需的 Node 范围。npm 上的 `0.2.18` 不包含本次改动。

真实运行测试覆盖 rc.3/rc.5 的提示词组装、请求头读取、手动标题持久化重放和 Chrome MCP 握手；rc.3 额外使用发布包的 `AgentModel` 与真实 Session projection 验证 pending effort、切换文本模型时清除 effort，以及未发起下一请求前的选择重放。

PTY 通过真实 CLI、Agent Loop、Session 持久化、审批和工具执行链路运行；仅模型响应使用本地 mock Provider。完整套件包含 `e2e`、`features`、`file`、`image`、`interaction`、`queue`、`resume`、`model-resume` 八组，其中包含实际 PTC 程序执行、模型/effort、`/resume`、`-c`、图片路由、旁路 effort，以及四 preset 的模型可见工具目录。pending 选择恢复仅对具备官方 durable selection 的 `0.2.2+` 断言；旧版继续恢复最后一次请求路由，不由 TUI 伪造选择事件。

2026-11-14 验证结果（macOS，Node.js `24.22.3`）：

| 检查 | 结果 |
| --- | --- |
| `npm run verify`、`npm test` | 全部通过 |
| `test:harness` | 真实 `0.2.2-rc.3`、`0.2.1-rc.5` 均通过 |
| rc.3 `test:pty` | 完整八组通过；继承 `DSH_TOOLS_MODE=native` 验证旧环境变量不再影响启动 |
| rc.3 最终 `pty-model-resume.py` | 版本范围调整后独立重跑通过，包含 pending 选择恢复与四 preset 目录 |
| rc.5 PTY | 前七组通过；最终 `pty-model-resume.py` 独立重跑通过，八组场景均已覆盖 |
| 源码与审查 | 两套隔离 Profile 的 60 个源码/配置文件及 mock adapter 与工作区一致；独立只读审查无待修问题，`git diff --check` 通过 |

未覆盖真实云模型请求、真实浏览器工具调用、Windows 或 Linux；不据此声明兼容未经独立验证的 `0.2.2` alpha / 其他 rc 版本。

## 2026-11-02 · 历史版本复核

本轮按用户选择优先保证 rc 系列，核对官方 [Release 列表](https://github.com/deepseek-ai/deepseek-harness/releases)，并读取 npm 发布的 `0.2.1-rc.5` 与 `0.2.2-alpha.2` 的 Agent、Agent Loop、Session、Tools、Base 和相关插件源码。

| 版本 | 与 TUI 相关的变更 | 处理结论 |
| --- | --- | --- |
| [v0.2.1-rc.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.1-rc.3) | DeepSeek API Key 适配器调整模型列表更新方式；其他列出的变化属于 Web 交互 | TUI 已动态调用官方 Provider/Model 目录，无须写死新模型 ID |
| [v0.2.1-rc.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.1-rc.4) | 修复 ACP 诊断输出混入 stdout | TUI 独立终端 Host 所用服务签名保持兼容 |
| [v0.2.1-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.1-rc.5) | 优化思考内容展示 | 现有投影把 reasoning 与普通 text 分开展示；工具之间的助手正文也保持独立可见 |
| [v0.2.2-alpha.2](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-alpha.2) | 模型选择、工具执行、投影生命周期及 Node 版本发生迁移 | 当前不声明支持，需完成下面的迁移与独立验证 |

源码复核期间修复了现有 rc 路径的问题：恢复会话后，图片能力判断、effort、模型选择器、`/status`、旁路问答及提示建议可能读取全局默认模型，恢复后的首次请求也可能切到该默认路由。现在这些路径统一读取终端当前选择或官方会话请求头；新建会话才使用全局默认。提示词组装与后续请求使用同一次捕获的模型和 effort，组装期间的新选择从下一步生效。`/btw` 和提示建议同时合并终端当前 effort，避免恢复后修改档位、主请求尚未记录时继承旧历史值。`adapterDefaults.reasoningEffort` 标记的历史默认值不会变成显式 effort 选择，切换至无 effort 的模型也不会继承旧档位。该读取使用 Harness 增量维护的 `requestHeader()`，不会额外枚举持久化日志。

验证边界：本地单元回归覆盖“会话视觉模型与全局文本模型不同”、恢复后的请求路由与 effort、组装与请求之间切换模型、监听器释放、切换模型后清除旧 effort、Provider 默认值恢复，以及标题服务缺失/失败处理。发版前独立审查发现并修复 1 项 P2：旁路 Agent 可能遗漏当前 effort 或显式使用陈旧 effort；新增 `/btw` 与提示建议各三种状态回归，独立复核无未关闭阻断项。`test:harness` 已在真实 `0.2.1-rc.2` 和隔离安装的 `0.2.1-rc.5` 上通过，覆盖真实 Session 请求头折叠、恢复后的提示词模型身份、手动标题重放、旁路提示词组装及 Chrome MCP 握手。

`rc.5` 使用全新隔离 `DSH_HOME`，通过官方 CLI 安装当前源码 tarball 与本地 mock Provider，并核对安装代码与源码一致。以下五组 PTY 全部通过：

- `pty-model-resume.py`：模型与 effort 切换；会话模型与全局默认不同时的 `/resume` 和 `-c`；恢复后原生图片直传；文本模型收到图片引用提示；提示词模型身份一致。
- `pty-features.py`：审批 diff、流式思考折叠、工具组、导出、历史搜索、模型变体及同会话后续请求。
- `pty-e2e.py`：启动、完整对话、审批、工具结果、权限切换、中断和退出。
- `pty-image.py`：OSC 1337 与 Kitty 图片协议、附文图片和纯图片提交。
- `pty-resume.py`：窄屏、四种 preset 切换、压缩入口和会话恢复。

首次冒烟发现 `/rename` 直接追加 `{ title }`，缺少官方格式要求的 `messageSeqs` 和 `source`，导致持久化会话恢复报格式损坏；还会被进行中的自动标题生成覆盖。已改用官方 `sessionTitle.rename()`，由服务记录完整且固定的手动标题；修复后在另一全新隔离 Home 重跑通过。新增模型恢复用例已加入 `test:pty`。本轮没有覆盖真实云模型请求、浏览器工具实际调用、Windows 或完整 PTY 套件中的其他用例。

### v0.2.2-alpha.2 迁移清单

以下为 2026-11-02 对 alpha.2 的历史评估；当前 rc.3 的实现与验证以上节为准。

- **运行环境与依赖**：Harness 要求 Node.js `>=24.9.0`；当前 peer 范围不包含 `0.2.2-alpha.2`。应在独立 Profile 验证后再扩大支持范围。
- **模型选择**：通过 `agent.model.current()` / `agent.model.select()` 读取和写入官方 `model/selection` 状态；在步骤准备之前完成选择。现有 `agent/request` 路由/effort 覆盖会被新版 Agent Loop 拒绝，必须迁移，并验证恢复与切换较小上下文模型的行为。
- **工具执行配置**：移除根 patch 的 `tools.mode` / `DSH_TOOLS_MODE`，按 Agent 作用域挂载原生或 PTC executor；核对三种完整 preset 的执行器及 PTC runtime。旧 `agent-tool-presentation` 在 alpha.2 仍提供兼容包装，但已弃用。
- **子 Agent 组合**：alpha.2 已移除 `@deepseek-ai/dsh-tool-subagent-control/list-agents` 导出和对应 Base entry。本项目根 patch 及 Standard/PTC/Cordis preset 仍引用该子路径，需一起迁移，并验证 Minimal 不会继承完整工具集。
- **投影与权限恢复**：TUI 当前没有自行注册投影；组合仍需保留 `sessionProjections`，等待依赖服务激活。若新增投影，使用异步注册返回的句柄管理读取与释放，并验证审批/权限恢复。
- **取消分类**：PTC 由调用方取消时返回 `ABORTED`；迁移时应让工具摘要把取消与执行失败分别呈现，并核对新版 Node PTC 的脚本语义。

## 允许保留在 TUI 本地的内容

- ANSI 主题渲染、终端尺寸、光标、选区、滚动位置、动画和当前面板选中项。
- 输入框的即时编辑状态：未提交文本、换行、历史搜索 query、文件菜单筛选与待发送附件列表。
- 仅供展示的折叠状态，例如 reasoning/tool 结果是否展开。
- 本地输入历史缓存文件；它不等同于 Harness 会话，也不影响模型上下文。

这些本地状态不得被表述为 Agent 的真实状态；重启或恢复会话后可丢失或重新计算。

## 会话恢复的读取成本与 TUI 的应对

官方 `sessionQuery` 的三个接口在成本上差异极大，恢复路径必须按成本选择：

| 接口 | 底层读取 | 实测成本 |
| :--- | :--- | :--- |
| `listSessions()` / `readSession(id)` | 枚举**全部项目**的会话（逐个开日志、解压首个 zstd 帧取 header、再 stat） | 随语料线性增长，451 个会话时**每次约 8–11 秒** |
| `agents.resume({ resumeSessionId })` | 经 `persistence.open(id)` → `findLog()` 只扫**一个项目目录**，再直读该会话日志 | 单会话 **84–458ms** |
| 首屏投影 | 只排版事件流的尾部（预览窗口） | **13–46ms** |

因此本轮做了三处调整：

- `/resume` 与 `-c` 在 `agents.resume()` 的 setup 中投影已加载的会话事件，最后一次 `agent-preset/selected` 优先于创建时的 `SessionHeader.agentPreset`；无选择事件才使用 header 或默认 preset。其他客户端可以在空会话中修改 preset，因此不能只信任创建时的 header。旧会话也不再为读取 preset 额外调用 `readSession(id)`。
- `/resume` 列表与 `-c` 的 `findResumeRecord()` 共用一个进程内列表缓存（TTL 5 分钟，支持 `force`），避免来回切换每次重新枚举。官方 `listSessions()` 包含活跃会话，因此每次读取缓存都通过官方 `sessions.list()` 核对 live 状态。旧会话成功 flush 后更新其持久化元数据、清除旧标题缓存；flush 失败或没有持久化监听器时让下次官方查询重新确认。当前会话不会进入恢复列表，新建后退出的会话也能立即出现。
- 首屏只投影事件流尾部，更早内容在滚到顶部时按需载入；`preset-read` 从 1.6–14.7 秒降至 0ms，恢复总耗时从 10–21 秒降至 109–436ms。

仍未消除的部分：`listSessions()` 首次枚举的固有成本（随会话总数增长）。官方没有"按 cwd 列举"或"按 id 直读"的会话查询接口，TUI 只能减少调用次数，不能改变实现。

## 目前的边界与待验证项

- `/settings` 只保存 TUI 偏好；模型、权限和 preset 均继续由各自的官方服务持久化，不应移入 TUI namespace。
- 压缩阈值由 profile 的 `compaction-basic.thresholdRatio` 决定（本插件 patch 显式设为 0.8），TUI 的 `contextCriticalAt` 只控制状态栏告警配色；`autoCompact` 仅是未挂载官方压缩引擎时的回退开关。
- `/jobs` 的流式输出读取会消费官方单一游标，因此只在用户显式选中任务后读取。
- 插件市场/安装目前**未适配**：TUI 没有 `ctx.plugins` 或 catalog 服务，也不会直接修改 profile manifest。计划中的 `/plugins` 应只做市场发现与确认，并把安装/移除委托给官方 `dsh plugin --profile tui add/remove`；profile 重组后需重启 TUI。
- `/fork`、`/rewind`、会话内全文检索等功能，只有在 Harness 提供稳定 session/checkpoint 合约后才能实现；不能通过截断 durable log 模拟。
- Windows、真实 provider 下的技能发送与长任务生产者仍须做独立 E2E 验证。
- TUI Profile 已关闭不需要的 HMR。Chrome MCP `1.7.0` 作为项目依赖随插件安装，Profile 用包解析器定位程序并直接用当前 Node 启动，不再在交互期间调用 npm/npx。首次 `tools/list` 仍有 10 秒期限；失败通过 JSON-RPC error 回传，由官方 MCP supervisor 重连，子进程 stderr 不继承到终端。TUI 订阅官方日志，将同次断连的重复错误汇总为一条可见提示，重连成功后恢复。真实 MCP 握手与工具发现、正常/失败两种启用 MCP 的输入草稿 PTY 已通过。2026-10-05 用户曾确认真实 Provider 与 Chrome MCP 同时启用时模型选择可以保存；本轮未重新覆盖该联合场景、Windows 或长期断连。

## 发布前检查

真实运行时提示词检查需提供安装了目标 DSH 的目录；`npm test` 不依赖外部 Harness 安装。

```sh
DSH_RUNTIME_DIR=<runtime-with-node_modules> npm run test:harness
dsh --profile tui --dump-config
DSH_HOME=<isolated-home> python3 test/pty-e2e.py
DSH_HOME=<isolated-home> python3 test/pty-interaction.py
DSH_HOME=<isolated-home> python3 test/pty-resume.py
DSH_BIN=<target-dsh-bin> DSH_TEST_FIXTURE_HOME=<mock-fixture-home> \
  DSH_TEST_OUTPUT_DIR=<persistent-log-directory> npm run test:pty
```

夹具应包含当前源码快照、mock bundle，且默认模型初始化为 `mock/mock-v1`；完整套件通过复制 Profile 创建新的临时 Home，避免此前测试保存的模型设置干扰回归。`DSH_TEST_OUTPUT_DIR` 可保留各场景日志；未设置时日志位于测试 Home 的 `pty-logs`，临时 Home 清理时会一并删除。

使用 `0.3.0-rc.3` 或 `0.3.0-rc.5` 的 mock Profile 跑整套 PTY 时，设置 `DSH_TEST_BLOCKING_QUESTIONS=1` 以执行阻塞提问用例。跨版本恢复可在 `test/pty-model-resume.py` 中同时设置 `DSH_TEST_SEED_BIN` 和 `DSH_TEST_SEED_HOME`。测试先用旧版 CLI 在种子 Home 生成会话，再复制到 `DSH_HOME` 中恢复。两边均使用隔离的 mock Profile，目标使用尚未生成 `sessions` 目录的新 Home。

任何新增的 Agent-facing 功能都应先在本表新增对应的官方服务、事件和验证项，再实现 UI。
