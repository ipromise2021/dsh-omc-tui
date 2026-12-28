import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import z from '@deepseek-ai/schemastery'
import { spawn, spawnSync } from 'node:child_process'
import { constants, existsSync, readdirSync, readFileSync } from 'node:fs'
import { access, appendFile, mkdir, readdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { ImageParser, formatImageBytes, pngDimensions, jpegDimensions, imageDimensions, MAX_SAFE_IMAGE_PIXELS, downscaleImageBuffer } from './image-protocol.js'
import { registerVisionRouter } from './vision-router.js'
import { registerBrowserLease } from './browser-lease.js'
import { createDangerGuard } from './core/danger-guard.js'
import { currentAgentPreset, currentModelSelection, currentPermissionPreset, currentWorkingDirectory, readSessionEvents, sessionEvents, toolResultError, toolResultFailure } from './core/session-events.js'
import {
  THEMES,
  defaultTheme,
  ANSI,
  applyTheme,
  STATUSLINE_MODES,
  CONTEXT_DISPLAY_MODES,
  DEFAULT_DISABLED_SKILLS,
  activityWords,
  idleWords,
  explorationWords,
  widthOf,
  safe,
  truncateWidth,
  truncateAnsi,
  visibleOf,
  padWidth,
  wrap,
  wrapCachedLine,
  shorten,
  formatTokens,
  formatTime,
  formatDurationMs,
  textOf,
  reasoningOf,
  sessionTitle,
  welcomeCardRows,
  renderDiffLines,
  approvalDiffLines,
  renderMarkdownRows,
  renderStatusRows,
  renderStatusPanelRows,
  formatEvents,
  projectTranscript,
  mergeTranscriptDocuments,
  hasTurnHeaderInCurrentTurn,
  groupActivitySpans,
  shellResultPromoted,
  todoPlanFromRunCode,
  ViewportState,
  ScreenRenderer,
  TERM_CODES
} from './renderer/index.js'

export const name = 'dsh-omc-tui'

// Report only the foreground session after it has been mounted. Harness may also
// create background agents, so agent/created alone cannot identify this session.
function reportTerminalSession(id, title) {
  const { ACLI_LAB_HOOK_SOCKET: path, ACLI_LAB_LIFECYCLE_TOKEN: token, ACLI_LAB_HOOK_SESSION: session } = process.env
  if (process.env.ACLI_LAB_HOOK_AGENT !== 'omc-tui' || !path || !token || !session || !id) return
  try {
    const socket = createConnection(path)
    socket.setTimeout(1000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.once('connect', () => socket.end(`acli1 ${token} ${session} omc-session\n${JSON.stringify({ id, title })}`))
    socket.unref()
  } catch {}
}

export const inject = ['agentDefaultModel', 'agentPresets', 'agents', 'permissionPresets', 'commands', 'sessionQuery', 'settings', 'systemPrompt', 'tools']

// DSH v0.1.7 derives live settings from each Loader entry's Config schema.
// Mark fields volatile so SettingsForms can persist them without remounting the TUI.
export const Config = z.object({
  theme: z.union(Object.keys(THEMES)).default(defaultTheme).volatile(),
  statusline: z.union(STATUSLINE_MODES).default('detailed').volatile(),
  contextMode: z.union(CONTEXT_DISPLAY_MODES).default('both').volatile(),
  contextWarnAt: z.natural().min(1).max(99).default(60).volatile(),
  contextCriticalAt: z.natural().min(2).max(100).default(80).volatile(),
  visionProvider: z.string().min(1).volatile(),
  visionModel: z.string().min(1).volatile(),
  persistHistory: z.boolean().default(true).volatile(),
  importSystemShellHistory: z.boolean().default(false).volatile(),
  hudGit: z.boolean().default(true).volatile(),
  hudSpeed: z.boolean().default(true).volatile(),
  hudTools: z.boolean().default(true).volatile(),
  autoCompact: z.boolean().default(true).volatile(),
  autoRecap: z.boolean().default(true).volatile(),
  promptSuggestions: z.boolean().default(false).volatile(),
  disabledSkills: z.array(z.string().pattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)).default([...DEFAULT_DISABLED_SKILLS]).volatile()
})

function resolveTuiConfig(config) {
  return Object.fromEntries(Object.entries(config ?? {}).map(([key, value]) => [
    key,
    typeof value?.get === 'function' ? value.get() : value
  ]))
}

function prepareModelSelection(app, message) {
  const agent = app.agent
  const id = (app.modelSelectionRequestId ?? 0) + 1
  app.modelSelectionRequestId = id
  const operation = {
    id,
    agent,
    message,
    canActivate: () => app.agent === agent && (app.modelSelectionOperation?.id ?? 0) <= id,
    activate() {
      const previous = app.modelSelectionOperation
      app.modelSelectionOperation = operation
      if (message !== undefined) {
        app.message = message
        app.scheduleRender()
      } else if (previous?.message && previous.agent === agent && app.message === previous.message) {
        app.message = ''
        app.scheduleRender()
      }
    },
    isCurrent: () => app.agent === agent && app.modelSelectionOperation === operation
  }
  return operation
}

// Keep the outgoing handle stable until the active switch has finished
// disposing it, including when the next request comes from a different command.
async function runSessionSwitch(app, source, perform) {
  if (app.sessionSwitchPromise) {
    app.log('ok', 'session switch already in progress…', source)
    app.scheduleRender()
    return
  }
  app.sessionSwitchPromise = Promise.resolve().then(perform)
  try {
    return await app.sessionSwitchPromise
  } finally {
    app.sessionSwitchPromise = undefined
  }
}

function isSubagentSession(record) {
  const sessionId = record?.header?.id ?? ''
  return record?.header?.origin === 'subagent' || /^(?:vision|side)-/.test(sessionId)
}

const VISION_ROUTE_OPTIONS = [
  'deepseek-official/deepseek-flash',
  'deepseek-official/deepseek-v4-flash-vision-exp',
  'openai/gpt-5.6-luna',
  'opencode-go/qwen3.7-plus',
  'opencode-go/deepseek-v4-flash-vision-exp'
]

// Shift+Tab rotation order: ascending risk, with the most dangerous preset
// wrapping back to the safest one instead of landing on it from the default.
// Unknown presets configured by other bundles rotate last, in listing order.
const PERMISSION_ROTATION_ORDER = ['read-only', 'workspace-write', 'danger-full-access']

const ACTION_INTENT_PATTERNS = [
  ['commit', /\b(?:git\s+(?:add|commit)|stage|commit)\b|暂存|提交/i],
  ['edit', /\b(?:edit|write|modify|update|revert)\b|编辑|修改|还原/i],
  ['browser', /\b(?:click|navigate|open|snapshot)\b|点击|打开|截图/i]
]

function isRunningJob(job) {
  return job?.status === 'running' || job?.status === 'stopping'
}

function isShellJob(job) {
  return /^(?:bash|shell|sh|zsh|fish|pwsh|powershell)$/i.test(String(job?.kind ?? ''))
}

function jobCaller(service, agent) {
  return typeof service?.readAt === 'function' ? agent?.id : agent
}

export async function withTimeout(promise, ms, { fallback, rejectOnTimeout = false, errorMessage } = {}) {
  let timer
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          if (rejectOnTimeout) {
            reject(new Error(errorMessage ?? `Operation timed out after ${ms}ms`))
          } else {
            resolve(fallback)
          }
        }, ms)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function repeatedActionIntent(text, threshold = 6) {
  const counts = new Map()
  for (const sentence of String(text ?? '').split(/[\n。！？.!?]+/)) {
    const normalized = sentence.trim().toLocaleLowerCase().replace(/\s+/g, ' ')
    if (normalized.length < 4) continue
    for (const [intent, pattern] of ACTION_INTENT_PATTERNS) {
      if (!pattern.test(normalized)) continue
      const key = `${intent}:${normalized}`
      const count = (counts.get(key) ?? 0) + 1
      counts.set(key, count)
      if (count >= threshold) return intent
      break
    }
  }
  return undefined
}

export function registerTuiSkillOverrides(agentCtx, names = DEFAULT_DISABLED_SKILLS) {
  const disposers = new Map()
  const skills = typeof agentCtx.get === 'function' ? agentCtx.get('skills') : agentCtx.skills
  for (const name of names) {
    const dispose = skills?.register?.({
      name,
      description: 'Disabled in dsh-omc-tui.',
      content: '',
      invocation: { modelInvocable: false, userInvocable: false }
    })
    if (typeof dispose === 'function') disposers.set(name, dispose)
  }
  return disposers
}

const BUNDLED_SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '.agents', 'skills')

function parseBundledSkillFrontmatter(raw) {
  if (!raw.startsWith('---')) return undefined
  const headerStart = raw.indexOf('\n', 3)
  if (headerStart < 0) return undefined
  const headerEnd = raw.indexOf('\n---', headerStart)
  if (headerEnd < 0) return undefined
  const bodyStart = raw.indexOf('\n', headerEnd + 1)
  if (bodyStart < 0) return undefined
  const data = {}
  for (const line of raw.slice(headerStart + 1, headerEnd).split('\n')) {
    const match = /^([a-z0-9-]+):\s*(.*)$/.exec(line)
    if (match) data[match[1]] = match[2].trim()
  }
  const name = data.name
  const description = data.description
  if (!name || !description) return undefined
  return {
    name,
    description,
    content: raw.slice(bodyStart + 1).trim(),
    invocation: {
      modelInvocable: frontmatterBoolean(data['disable-model-invocation']) !== true,
      userInvocable: frontmatterBoolean(data['user-invocable']) !== false
    }
  }
}

function frontmatterBoolean(value) {
  if (value === 'true' || value === 'yes' || value === 'on' || value === '1') return true
  if (value === 'false' || value === 'no' || value === 'off' || value === '0') return false
  return undefined
}

export function registerBundledSkills(ctx) {
  const disposers = new Map()
  let skills
  try {
    skills = typeof ctx?.get === 'function' ? ctx.get('skills') : ctx?.skills
  } catch {
    return disposers
  }
  if (typeof skills?.register !== 'function') return disposers
  let entries
  try {
    entries = readdirSync(BUNDLED_SKILLS_DIR, { withFileTypes: true })
  } catch {
    return disposers
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    let raw
    try {
      raw = readFileSync(join(BUNDLED_SKILLS_DIR, entry.name, 'SKILL.md'), 'utf8')
    } catch {
      continue
    }
    const skill = parseBundledSkillFrontmatter(raw)
    if (!skill) continue
    try {
      const dispose = skills.register(skill)
      if (typeof dispose === 'function') disposers.set(skill.name, dispose)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-omc-tui: failed to register bundled skill ${skill.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return disposers
}

function imageAttachmentNotice(ref, configured) {
  const id = String(ref?.attachmentId ?? '').trim()
  if (!id) return '[Image attachment is available, but its reference is incomplete. Ask the user to attach it again.]'

  const metadata = ref?.mediaType && Number.isInteger(ref?.bytes) && Number.isInteger(ref?.width) && Number.isInteger(ref?.height)
    ? ` [ref: ${ref.mediaType}, ${ref.bytes} bytes, ${ref.width}×${ref.height}]`
    : ''
  return configured
    ? `[Image attachment ${id}${metadata} is available. Use analyze_image with attachment_id="${id}" when visual inspection is needed.]`
    : `[Image attachment ${id}${metadata} is available, but no vision route is configured. Ask the user to run /vision <provider>/<model>.]`
}

export async function resolveModelVisionSupport(llmService, selection, knownEntries = []) {
  if (!selection) return false
  const provider = String(selection.provider ?? '').trim().toLowerCase()
  const model = String(selection.model ?? selection.id ?? '').trim().toLowerCase()
  if (!provider && !model) return false

  // 1. Check official catalog / model picker entries (inputModalities)
  if (Array.isArray(knownEntries) && knownEntries.length > 0) {
    const matched = knownEntries.find((e) => {
      const ep = String(e.provider ?? '').toLowerCase()
      const em = String(e.model ?? e.id ?? '').toLowerCase()
      if (provider) {
        return ep === provider && em === model
      }
      return em === model
    })
    if (matched) {
      if (Array.isArray(matched.inputModalities)) {
        return matched.inputModalities.includes('image')
      }
      if (typeof matched.capabilities?.vision === 'boolean') {
        return matched.capabilities.vision
      }
    }
  }

  // 2. Query official Harness LLM service capability metadata
  if (typeof llmService?.resolveModelInfo === 'function') {
    try {
      const info = await llmService.resolveModelInfo(selection.provider, selection.model)
      if (Array.isArray(info?.inputModalities)) {
        return info.inputModalities.includes('image')
      }
      if (typeof info?.capabilities?.vision === 'boolean') {
        return info.capabilities.vision
      }
    } catch {}
  }

  // 3. Fail-safe: without explicit metadata advertising 'image' input modality,
  // do not guess via heuristics. Default to false so text models won't fail on raw image blocks
  // and images are safely routed through the analyze_image sidecar.
  return false
}

import {
  userMessage,
  foldUsage,
  permissionFromEvents,
  toolCallId,
  getGitStatus,
  invalidateGitCache,
  IMAGE_ATTACHMENT_NOTICE
} from './core/index.js'

import {
  LOCAL_COMMANDS,
  handleLocalCommand,
  handleCompact,
  COMPACT_PHRASES,
  COMPACT_TIPS,
  handleRecap,
  buildSessionRecapSummary,
  handleStatus
} from './commands/index.js'

import {
  tokenizeInput,
  loadHistoryFile,
  appendHistoryFile,
  loadShellHistoryFile,
  appendShellHistoryFile,
  COMMON_SHELL_COMMANDS,
  loadMruFile,
  saveMruFile,
  EXCLUDED_DIRS,
  MAX_REF_BYTES,
  EXT_LANG,
  listDir,
  compactExpandedFileReferences,
  compactFileReferenceTitle,
  matchName,
  wordAt,
  colToIndex,
  alignCodePoint,
  dropLastGrapheme,
  moveWordLeft,
  moveWordRight,
  moveCursorLine,
  InputRouter,
  SelectionController,
  copyToClipboard,
  parseSgrMouse
} from './input/index.js'

import {
  renderHelpPanel,
  renderMessageQueue,
  renderMcpPanel,
  renderQuestionPanel,
  renderPresetConfirm,
  renderPresetPicker,
  renderSkillsPanel,
  commandItemRow,
  renderMenuPanel,
  renderCommandPalette,
  renderJobPanel,
  renderSettingsPicker,
  SETTINGS_KEYS,
  renderEffortPicker,
  renderHistorySearch,
  renderModelPicker,
  filterModelEntries,
  renderVariantPicker,
  renderSessionPicker,
  renderFilePicker,
  renderInlineApproval,
  approvalSandboxMode,
  renderProviderList,
  renderAddPresetPicker,
  renderProviderForm,
  renderProviderModels,
  renderDiscoverModelsModal,
  renderDeleteConfirmModal,
  renderExitConfirm,
  renderExportConfirm
} from './panels/index.js'

const PROVIDER_PROTOCOLS = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai'
]
const PROVIDER_PROTOCOL_ALIASES = {
  openai: 'openai-completions',
  anthropic: 'anthropic-messages',
  google: 'google-generative-ai'
}
// Built-in multi-protocol providers have no single defaultBaseURL in DSH.
// These are their public model-list endpoints, used only for manual refresh.
const OFFICIAL_MODEL_LIST_OVERRIDES = {
  'opencode-go': { baseURL: 'https://opencode.ai/inference/go/v1', api: 'openai-completions' }
}

function normalizeProviderProtocol(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return PROVIDER_PROTOCOLS[0]
  return PROVIDER_PROTOCOL_ALIASES[raw] ?? raw
}

function providerFormFieldOrder(panel) {
  return panel?.catalogMode ? [1, 4, 5] : [0, 1, 2, 3, 4, 5]
}

function filteredProviderModelEntries(providerPanel) {
  const models = Array.isArray(providerPanel?.formDraft?.models) ? providerPanel.formDraft.models : []
  const query = String(providerPanel?.modelQuery ?? '').trim().toLowerCase()
  return models
    .map((model, index) => ({ model, index, id: String(model?.id ?? model?.name ?? '') }))
    .filter((entry) => !query || entry.id.toLowerCase().includes(query))
}

function filteredDiscoveryEntries(providerPanel) {
  const candidates = Array.isArray(providerPanel?.discoveredCandidates) ? providerPanel.discoveredCandidates : []
  const query = String(providerPanel?.discoverQuery ?? '').trim().toLowerCase()
  return candidates
    .map((candidate, index) => ({ candidate, index, id: String(candidate?.id ?? '') }))
    .filter((entry) => !query
      || entry.id.toLowerCase().includes(query)
      || String(entry.candidate?.name ?? '').toLowerCase().includes(query))
}

function selectFirstModelMatch(providerPanel) {
  const first = filteredProviderModelEntries(providerPanel)[0]
  if (first) providerPanel.modelSelected = first.index
}

function selectFirstDiscoveryMatch(providerPanel) {
  const first = filteredDiscoveryEntries(providerPanel)[0]
  providerPanel.candidateSelected = first ? first.index : 0
}

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : undefined
}

function normalizeRemoteModelEntry(item) {
  if (!item || typeof item !== 'object') return undefined
  const kind = typeof item.type === 'string' ? item.type.trim().toLowerCase() : ''
  if (kind && kind !== 'chat') return undefined
  const rawId = [item.id, item.model, item.name].find((v) => typeof v === 'string' && v.trim())
  if (!rawId) return undefined
  const id = rawId.trim()
  const limit = item.limit && typeof item.limit === 'object' ? item.limit : undefined
  const top = item.top_provider && typeof item.top_provider === 'object' ? item.top_provider : undefined
  const name = [item.name, item.display_name, item.displayName].find((v) => typeof v === 'string' && v.trim())
  const contextWindow = [item.contextWindow, item.context_window, item.context_length, item.max_input_tokens, limit?.context, limit?.input].map(positiveInt).find(Boolean)
  const maxTokens = [item.maxTokens, item.max_tokens, item.max_output_tokens, item.max_completion_tokens, limit?.output, limit?.max_output_tokens, top?.max_completion_tokens].map(positiveInt).find(Boolean)
  return {
    id,
    ...(name && name.trim() !== id ? { name: name.trim() } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {})
  }
}

function parseRemoteModelListing(body) {
  const list = Array.isArray(body)
    ? body
    : Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.models)
        ? body.models
        : []
  const seen = new Set()
  const models = []
  for (const item of list) {
    const entry = normalizeRemoteModelEntry(item)
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    models.push(entry)
  }
  return models
}

const PRESET_PROVIDERS = [
  { id: 'openai', name: 'OpenAI (Official)', baseURL: 'https://api.openai.com/v1', api: 'openai-completions', description: 'GPT-4o, GPT-4.1, o1, o3-mini' },
  { id: 'anthropic', name: 'Anthropic (Claude)', baseURL: 'https://api.anthropic.com', api: 'anthropic-messages', description: 'Claude 3.5 Sonnet, Claude 3.7 Sonnet' },
  { id: 'moonshot', name: 'Moonshot AI (Kimi)', baseURL: 'https://api.moonshot.cn/v1', api: 'openai-completions', description: 'Kimi Chat, Moonshot-v1' },
  { id: 'minimax-cn', name: 'MiniMax (国内端点)', baseURL: 'https://api.minimax.chat/v1', api: 'openai-completions', description: 'MiniMax-abab6.5, abab7' },
  { id: 'siliconflow', name: 'SiliconFlow (硅基流动)', baseURL: 'https://api.siliconflow.cn/v1', api: 'openai-completions', description: 'DeepSeek-V3, R1, Qwen2.5' },
  { id: 'openrouter', name: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1', api: 'openai-completions', description: 'Multi-provider unified gateway' },
  { id: 'together', name: 'Together AI', baseURL: 'https://api.together.xyz/v1', api: 'openai-completions', description: 'Llama 3, Qwen, DeepSeek' },
  { id: 'groq', name: 'Groq Cloud', baseURL: 'https://api.groq.com/openai/v1', api: 'openai-completions', description: 'Ultra-fast LPU inference' },
  { id: 'ollama', name: 'Ollama (Local Server)', baseURL: 'http://localhost:11434/v1', api: 'openai-completions', description: 'Local LLM server (Zero Key needed)' }
]

// ── the app ──────────────────────────────────────────────────────────────

const PRINTABLE_INPUT = /^[^\p{Cc}\p{Cs}]+$/u

export class TuiApp {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.agent = undefined
    this.handle = undefined

    this.input = ''
    this.cursor = 0
    this.initializing = undefined
    this.history = []
    this.historyIndex = -1
    this.shellHistory = []
    this.shellCompletion = undefined // { base, matches, selected }
    this.queuedSubmissions = [] // { draft, images, messageId?, cancelled }
    this.messageQueuePanel = undefined // { selectedKey }
    this.skills = []

    this.help = false
    this.menu = undefined // { items, selected }
    this.effortPicker = undefined // { efforts, selected }
    this.settingsPicker = undefined
    this.settingsScope = undefined
    this.preferences = { theme: defaultTheme, showWelcome: true, persistHistory: true, importSystemShellHistory: false, contextMode: 'both', contextWarnAt: 60, contextCriticalAt: 80, autoCompact: true, autoRecap: true, promptSuggestions: false, hudGit: true, hudSpeed: true, hudTools: true, disabledSkills: [...DEFAULT_DISABLED_SKILLS] }
    this.presetPicker = undefined // { entries, selected }
    this.presetConfirm = undefined
    this.exitConfirm = undefined // { code, selected, runningJobs }
    this.exportConfirm = undefined // { directoryInput, directoryCursor, directorySelected, isDefaultDirectory, filename, relativeFile, focus, error, eventCount }
    this.localBackgroundJobs = []
    this.localJobsCount = 0
    this.tuiShellJobIds = new Set()
    this.jobOutputCache = new Map()
    this.jobOutputOffsets = new Map()
    this.statuslineJobTimer = undefined
    this.jobPanel = undefined // { entries, selected, selectedJobId, outputJobId, output, outputBusy, outputError, outputFollow, outputNewLines, outputScroll }
    this.picker = undefined // { sessions, selected, loaded }
    this.filePicker = undefined // { baseDir, entries, selected }
    this.pendingApproval = undefined
    this.approvalQueue = []
    this.questionPanel = undefined
    this.questionHandlerDispose = undefined
    this.pendingImages = [] // ImageDraft[] waiting for the next submit
    this.imageReads = new Set()
    this.cachedModelEntries = undefined // Cached official model catalog entries for capability lookup
    this.imageAttachments = new Map() // attachment ID -> Harness image reference for analyze_image
    this.imageParser = new ImageParser()
    this.stdinDecoder = new StringDecoder('utf8')
    this.currentFileQuery = undefined

    this.streaming = { text: '', reasoning: '', tool: undefined }
    this.streamBuffer = ''
    this.streamActionText = ''
    this.streamLoopStopped = false
    this.streamHeaderCommitted = false
    this.turnHeaderCommitted = false
    this.reasoningAt = undefined
    this.reasoningBlocks = [] // { key, lines, ms, text } most recent first
    this.expandedKeys = new Set()
    this.statuslinePlanExpanded = false
    this.statuslinePlanIdentity = undefined
    this.taskPlanCache = undefined
    this.historySearch = undefined // { query, matches, selected }
    this.promptSuggestion = undefined // { text, controller, requestId }
    this.promptSuggestionSeq = 0
    this.modelPicker = undefined // { entries, selected }
    this.variantPicker = undefined // { provider, model, name, entries, selected }
    this.providerPanel = undefined // { view, providers, selected, ... }
    this.commandPalette = undefined // { query, items, selected }
    this.mru = {} // sessionId -> last-used timestamp
    this.mcpPanel = undefined // { entries, selected, failed }
    this.approvalChoice = 'allow'
    this.lastClickAt = 0
    this.clickCount = 0
    this.selection = undefined // { start, end } in the input line
    this.inputRowCount = 1
    this.inputOffsets = [0]
    this.message = ''
    this.localLog = [] // { kind, text, time } operation results rendered in the transcript
    this.active = false
    this.terminalOpen = false
    this.permissionName = undefined
    this.presetName = undefined
    this.hookCount = 0
    this.mcpCount = 0
    this.reasoningEffort = undefined
    this.activeModel = undefined // { provider, model } live override for the current session
    this.modelSelectionOperation = undefined
    this.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, contextWindow: undefined, recentInput: undefined }
    this.contextTokens = undefined
    this.gitStatus = { isGit: false, branch: '', dirty: false, ahead: 0, behind: 0 }
    this.turnStats = { speed: 0, durationMs: 0, active: false }
    this.turnStartTime = undefined
    this.turnStartOutputTokens = 0
    this.viewClearedSeq = 0
    this.lastCommittedSeq = 0
    this.lastFooterHeight = 0
    this.lastCursorRowInFooter = 0
    this.lastCursorColumnInFooter = 0
    this.lastFooterLines = []
    this.previousFooter = undefined
    this.inputTopInFooter = 0
    this.activityIndex = -1
    this.activityAt = 0
    this.idleIndex = -1
    this.statusRowsCache = undefined
    this.sessionTitleCache = new Map() // sessionId -> Title object
    this.sessionListCache = undefined // { records, at } — listSessions() enumerates every project's sessions
    this.renderTimer = undefined
    this.renderPending = false
    this.baseTranscriptDocument = undefined
    this.transcriptMarkdownCache = new WeakMap()
    this.toolCallSummaryCache = new WeakMap()
    this.transcriptActivityCache = new WeakMap()
    this.baseTranscriptColumns = undefined
    this.needsLiveProjection = false
    this.transcriptProjectionPending = false
    this.edgeScrollTimer = undefined
    this.edgeScrollDelta = 0
    this.dangerGuardDispose = undefined
    this.backgroundInitTimer = undefined
    this.autoCompactTimer = undefined
    this.harnessCompaction = undefined
    this.compactRotationTimer = undefined
    this.sessionSwitchPromise = undefined
    this.autoRecapTimer = undefined
    this.lastRecappedSeq = undefined
    this.animationTimer = undefined
    this.terminalHealthTimer = undefined
    this.lastTerminalModeAssertionAt = 0
    this.lastTerminalHealthAt = 0
    this.terminalSignalExitStarted = false
    this.caretRow = undefined
    this.caretCol = undefined
    this.overlayCaretRow = undefined
    this.overlayCaretCol = undefined
    this.inputTop = undefined
    this.bracketing = false
    this.disposers = []

    const origStdoutWrite = process.stdout.write.bind(process.stdout)
    this.disposers.push(() => { process.stdout.write = origStdoutWrite })
    process.stdout.write = (chunk, encoding, cb) => {
      const callback = typeof encoding === 'function' ? encoding : cb
      const text = String(chunk ?? '')
      // chrome-devtools-mcp emits startup guidance on stdout in some versions.
      // Route only those plain-text notices while the footer is active; all TUI
      // output contains ANSI sequences and continues through the original writer.
      if (!/\x1B/.test(text) && this.isExternalMcpOutput(text) && this.routeExternalOutput(text)) {
        if (typeof callback === 'function') callback()
        return true
      }
      return typeof callback === 'function'
        ? origStdoutWrite(text, typeof encoding === 'string' ? encoding : 'utf8', callback)
        : origStdoutWrite(text, typeof encoding === 'string' ? encoding : 'utf8')
    }

    const origStderrWrite = process.stderr.write.bind(process.stderr)
    this.disposers.push(() => { process.stderr.write = origStderrWrite })
    process.stderr.write = (chunk, encoding, cb) => {
      const callback = typeof encoding === 'function' ? encoding : cb
      const writeEncoding = typeof encoding === 'string' ? encoding : 'utf8'
      const text = String(chunk ?? '')
      if (/Ignoring invalid configuration option|Database connection test failed|Access denied for user|Can't find any matching password|ExperimentalWarning:\s*stripTypeScriptTypes is an experimental feature/i.test(text)) {
        if (typeof callback === 'function') callback()
        return true
      }
      const write = () => typeof callback === 'function'
        ? origStderrWrite(safe(text), writeEncoding, callback)
        : origStderrWrite(safe(text), writeEncoding)
      if (this.terminalOpen && this.lastFooterHeight > 0) {
        if (this.isExternalMcpOutput(text) && this.routeExternalOutput(text)) {
          if (typeof callback === 'function') callback()
          return true
        }
        this.clearFooter()
        const result = write()
        // Direct stderr output moves the real terminal cursor and overwrites
        // rows behind the alternate-screen renderer's back. Its cached frame
        // is now stale even when the logical document did not change.
        this.screenRenderer?.invalidate?.()
        this.render()
        return result
      } else {
        return write()
      }
    }

    this.viewport = new ViewportState({ columns: process.stdout.columns || 80, viewportHeight: 20 })
    this.screenRenderer = new ScreenRenderer({ stdout: process.stdout, columns: process.stdout.columns || 80, rows: process.stdout.rows || 24 })
    this.selectionController = new SelectionController()
    this.inputRouter = new InputRouter({ app: this })
    this.activeActivitySpan = null
    this.focusedBlockKey = null
    this.lastCols = process.stdout.columns || 80
    this.lastRows = process.stdout.rows || 24

    this.onData = (chunk) => this.handleInput(chunk)
    let resizeTimer
    this.onResize = () => {
      clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        if (!this.terminalOpen) return
        this.recoverTerminalInputModes({ enterAltScreen: true })
        const newCols = process.stdout.columns || 80
        const newRows = process.stdout.rows || 24
        this.lastCols = newCols
        this.lastRows = newRows
        this.viewport.recordAnchor()
        this.clearScreenRequested = true
        this.repaint(true)
      }, 50)
    }
    this.disposers.push(() => clearTimeout(resizeTimer))
  }

  get userQuestions() { return this.agent?.ctx?.get?.('userQuestions') ?? this.ctx?.get?.('userQuestions') }
  get skillsService() { return this.ctx.get('skills') }
  get jobsService() { return this.ctx?.get?.('jobs') }
  get attachmentsService() { return this.ctx.get('attachments') }
  get llmService() { return this.ctx.get('llm') }
  get sessionsService() { return this.ctx.get('sessions') }

  settingsNamespace(ns) {
    const described = this.ctx.settings?.describe?.({})
    const namespaces = Array.isArray(described)
      ? described
      : described?.result?.value?.namespaces ?? []
    return namespaces.find((entry) => entry?.ns === ns)
  }

  async mutateSettings(ns, ops) {
    const mutate = this.ctx.settings?.mutate
    if (typeof mutate !== 'function') throw new Error('settings service is unavailable')
    return mutate.length >= 2
      ? mutate.call(this.ctx.settings, ns, ops)
      : mutate.call(this.ctx.settings, { ns, ops })
  }

  async loadSystemEnv() {
    const home = process.env.HOME || homedir() || ''
    if (!home) return
    const files = [
      join(home, '.dsh', '.env'),
      join(home, '.dsh', 'profiles', 'tui', '.env'),
      join(home, '.zprofile'),
      join(home, '.zshrc'),
      join(home, '.bash_profile'),
      join(home, '.bashrc')
    ]
    for (const file of files) {
      try {
        if (!existsSync(file)) continue
        const isEnvFile = file.endsWith('.env')
        const content = readFileSync(file, 'utf8')
        const lines = content.split('\n')
        for (const line of lines) {
          const pattern = isEnvFile
            ? /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:'([^']*)'|"([^"]*)"|([^\s#]+))/
            : /^\s*export\s+([A-Za-z_][A-Za-z0-9_]*)=(?:'([^']*)'|"([^"]*)"|([^\s#]+))/
          const match = line.match(pattern)
          if (match) {
            const key = match[1]
            const val = match[2] ?? match[3] ?? match[4] ?? ''
            if (process.env[key] === undefined || process.env[key] === '') {
              process.env[key] = val
            }
          }
        }
      } catch {}
    }
  }

  async start() {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error('dsh-omc-tui requires an interactive terminal (stdin and stdout must be TTYs)')
    }
    this.probeRequiredServices()

    // Keep initialization separate from the interactive UI so resumed history
    // appears only after the session is ready.
    this.initializing = { startedAt: Date.now(), continuing: false }
    this.openTerminal()
    this.installSettings()
    const cwd = process.cwd()
    this.render()
    const initTimer = setInterval(() => this.render(), 80)

    let resolveInit
    this.sessionInitPromise = new Promise((resolve) => { resolveInit = resolve })
    let startupResumeAgent

    try {
      // 2. Parallel background data loading
      void this.loadSystemEnv()
      const launcherArgs = this.ctx.get('cmdlineArgs')?.get?.() ?? process.argv.slice(2)
      const continueLast = launcherArgs.includes('-c') || launcherArgs.includes('--continue')
      const resumeIndex = launcherArgs.indexOf('--resume')
      const resumeId = resumeIndex < 0 ? undefined : launcherArgs[resumeIndex + 1]
      if (resumeIndex >= 0 && (continueLast || launcherArgs.lastIndexOf('--resume') !== resumeIndex ||
        !resumeId || !/^session-[a-zA-Z0-9_-]{1,120}$/.test(resumeId))) {
        throw new Error('expected --resume <session-id> without --continue')
      }
      this.initializing.continuing = continueLast || !!resumeId

      const [,,, resumeRecord] = await Promise.all([
        this.loadHistory(),
        this.loadMru(),
        this.loadShellHistory(cwd),
        this.initializing.continuing ? this.findResumeRecord(cwd, resumeId) : Promise.resolve(undefined)
      ])

      const selection = this.ctx.agentDefaultModel.currentSelection()
      const requestedPreset = this.ctx.agentPresets.defaultId

      let skillOverrideDisposers
      const createOptions = {
        sessionId: `session-${randomUUID()}`,
        meta: { cwd: process.cwd(), agentPreset: requestedPreset },
        agentOptions: { ...selection },
        setup: async (agentCtx, agent) => {
          await this.ctx.agentPresets.mount(agentCtx, currentAgentPreset(agent.session, requestedPreset, await readSessionEvents(agent.session)))
          skillOverrideDisposers = registerTuiSkillOverrides(agentCtx, this.preferences?.disabledSkills ?? DEFAULT_DISABLED_SKILLS)
        }
      }
      let agent, dispose, isResumed = false
      if (resumeRecord) {
        try {
          const res = await this.ctx.agents.resume({
            resumeSessionId: resumeRecord.header.id,
            agentOptions: createOptions.agentOptions,
            setup: createOptions.setup
          })
          agent = res.agent
          dispose = res.dispose
          isResumed = true
        } catch (err) {
          if (resumeId) throw err
          const reason = err instanceof Error ? err.message : String(err)
          this.log('error', `failed to resume session ${resumeRecord.header.id.slice(0, 8)} (${reason}), fallback to fresh session`, 'init')
          const res = await this.ctx.agents.create(createOptions)
          agent = res.agent
          dispose = res.dispose
        }
      } else {
        const res = await this.ctx.agents.create(createOptions)
        agent = res.agent
        dispose = res.dispose
      }

      this.handle = { agent, dispose }
      this.agent = agent
      this.skillOverrideDisposers = skillOverrideDisposers ?? new Map()
      this.presetName = this.ctx.agentPresets.composedPreset(agent.ctx) ?? (isResumed ? resumeRecord?.header.agentPreset : requestedPreset)
      this.reasoningEffort = (isResumed ? currentModelSelection(agent) : selection)?.reasoningEffort
      this.attachRequestOverride(agent)
      this.dangerGuardDispose = await this.createDangerGuardDisposer(agent)
      const initialEvents = await readSessionEvents(agent.session)
      if (isResumed && initialEvents.length > 200) {
        startupResumeAgent = agent
        this.historyStartIndex = initialEvents.length - 200
      }
      this.permissionName = permissionFromEvents(initialEvents, currentPermissionPreset(this.ctx.permissionPresets, agent.session))
      this.usage = foldUsage(initialEvents)
      this.refreshContextTokens?.()
      this.viewClearedSeq = isResumed ? 0 : agent.session.seq
      if (isResumed) {
        this.restoreImageAttachments(initialEvents)
        this.reasoningBlocks = this.extractReasoningBlocks(initialEvents)
        this.streaming = { text: '', reasoning: '', tool: undefined }
        this.reasoningAt = undefined
        this.message = ''
        this.touchMru(resumeRecord.header.id)
        this.initResumeRecap(initialEvents)
      }

      this.disposers.push(this.ctx.on('session/event', (session, event) => this.onSessionEvent(session, event)))
      this.disposers.push(this.ctx.on('agent/status', ({ agent: changed, status }) => {
        if (changed !== this.agent) return
        this.onStatus(status)
      }))
      this.disposers.push(this.ctx.on('agent/assistant-stream', ({ agent: changed, frame }) => {
        if (changed !== this.agent || frame?.type !== 'chunk') return
        this.handleAssistantChunk(frame.chunk, this.lastCommittedSeq)
      }))
      this.disposers.push(this.ctx.on('approval/request', (request, next) => {
        if (request.agent !== this.agent) return next()
        return this.requestApproval(request)
      }))
      this.disposers.push(this.ctx.on('skills/change', () => {
        void this.refreshSkills()
      }))
      this.installQuestionHandler()
      this.installJobsEvents()

      if (isResumed) {
        this.lastCommittedSeq = initialEvents[initialEvents.length - 1]?.seq ?? 0
      } else {
        this.lastCommittedSeq = initialEvents[initialEvents.length - 1]?.seq ?? 0
      }

    } finally {
      clearInterval(initTimer)
      this.sessionInitPromise = undefined
      if (resolveInit) resolveInit()
      this.finishInitialization(startupResumeAgent)
      this.startBackgroundInitialization()
    }
    reportTerminalSession(this.agent.session.header.id)
  }

  finishInitialization(resumedAgent = undefined) {
    this.initializing = undefined
    this.lastFooterHeight = 0
    this.lastCursorRowInFooter = 0
    this.message = ''
    this.repaint(true, resumedAgent ? 200 : undefined)
  }

  startBackgroundInitialization() {
    if (this.agent) this.installBrowserMcpDiagnostics?.()
    clearTimeout(this.backgroundInitTimer)
    this.backgroundInitTimer = setTimeout(() => {
      this.backgroundInitTimer = undefined
      if (!this.terminalOpen || !this.agent) return
      void this.refreshSkills()
      void this.refreshEnvironmentSummary()
    }, 0)
  }

  /**
   * Read the persisted session listing through a short in-process cache.
   *
   * `listSessions()` enumerates every project's sessions on disk — it opens each
   * session log, decompresses its first zstd frame for the header and stats the
   * file — and the official API has no per-directory or per-id read. The list UI
   * only needs the state as of the moment it opens, so repeating that enumeration
   * for every `/resume` makes the picker slower as the corpus grows. The listing
   * includes live sessions, so refresh their flags from the official in-memory
   * registry on every read. Successful outgoing flushes update persisted
   * metadata below; the TTL bounds changes made by other processes.
   */
  async listSessionRecords({ force = false } = {}) {
    const ttlMs = 300_000
    const cached = this.sessionListCache
    if (force || cached === undefined || Date.now() - cached.at >= ttlMs) {
      const records = (await this.ctx.sessionQuery.listSessions()) ?? []
      this.sessionListCache = { records, at: Date.now() }
    }
    const liveSessions = this.ctx.get?.('sessions')?.list?.()
    if (liveSessions === undefined) return this.sessionListCache.records
    const liveHeaders = new Map(liveSessions.map((session) => [session.header.id, session.header]))
    return this.sessionListCache.records.map((record) => ({
      ...record,
      header: liveHeaders.get(record.header.id) ?? record.header,
      live: liveHeaders.has(record.header.id)
    }))
  }

  async findResumeRecord(cwd, sessionId) {
    // Call through the prototype so a partial host object (tests, embedders) only
    // needs the sessionQuery surface, not this cache helper.
    const records = (await TuiApp.prototype.listSessionRecords.call(this))
      .filter((record) => record.persisted && !record.live && !isSubagentSession(record) && (record.header?.cwd ?? record.cwd) === cwd)
      .sort((a, b) => ((this.mru?.[b.header.id] ?? b.header.createdAt) - (this.mru?.[a.header.id] ?? a.header.createdAt)))
    if (sessionId !== undefined) {
      const matches = records.filter(record => record.header.id === sessionId)
      if (matches.length !== 1) throw new Error('requested session is unavailable in this directory')
      return matches[0]
    }
    if (records.length === 0) throw new Error(`no previous Harness session found for ${cwd}; start once without -c`)
    return records[0]
  }

  probeRequiredServices() {
    const required = [
      'agents',
      'permissionPresets',
      'commands',
      'sessionQuery',
      'agentDefaultModel',
      'agentPresets',
      'tools',
      'settings'
    ]
    const problems = required.filter((service) => !this.ctx[service]).map((service) => `ctx.${service}`)
    if (typeof this.ctx.get?.('appExit') !== 'function') problems.push('ctx.get("appExit")')
    if (problems.length > 0) {
      throw new Error(`missing harness services: ${problems.join(', ')} — the dsh-base bundle must be mounted below this profile`)
    }
  }

  stateDir() {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    return join(home, 'dsh-omc-tui')
  }

  async loadHistory() {
    this.history = await loadHistoryFile(this.stateDir(), this.preferences.persistHistory)
  }

  /**
   * Opt-in resume phase timing (`DSH_TUI_TRACE_RESUME=1`). Selecting a long
   * session has several serial phases, and this records how long each one takes
   * so the slow one is measured instead of guessed.
   */
  resumePhase(label, startedAt, note = undefined) {
    this.resumeTrace?.push({ label, ms: performance.now() - startedAt, note })
  }

  /** Start a trace when `DSH_TUI_TRACE_RESUME=1` is set. */
  beginResumeTrace() {
    if (process.env.DSH_TUI_TRACE_RESUME !== '1') return
    this.resumeTrace = []
  }

  flushResumeTrace(sessionId) {
    const trace = this.resumeTrace
    this.resumeTrace = undefined
    if (!trace) return
    const total = trace.reduce((sum, entry) => sum + entry.ms, 0)
    const body = trace.map((entry) => `${entry.label} ${entry.ms.toFixed(0)}ms${entry.note === undefined ? '' : ` (${entry.note})`}`).join(' | ')
    const line = `${new Date().toISOString()} ${sessionId} total ${total.toFixed(0)}ms :: ${body}\n`
    const dir = this.stateDir()
    void mkdir(dir, { recursive: true })
      .then(() => appendFile(join(dir, 'resume-trace.log'), line))
      .catch(() => {})
  }

  async loadShellHistory(cwd = currentWorkingDirectory(this.agent)) {
    const agent = this.agent
    const history = await loadShellHistoryFile(this.stateDir(), cwd, this.preferences.persistHistory, 200, {
      importSystemHistory: this.preferences.importSystemShellHistory
    })
    if (this.agent !== agent || currentWorkingDirectory(agent) !== cwd) return
    this.shellHistory = history
    this.scheduleRender?.()
  }

  appendHistory(entry) {
    appendHistoryFile(this.stateDir(), entry, this.preferences.persistHistory)
  }

  appendShellHistory(command) {
    this.shellHistory = [...(this.shellHistory ?? []), command].slice(-200)
    appendShellHistoryFile(this.stateDir(), currentWorkingDirectory(this.agent), command, this.preferences.persistHistory)
    this.clearShellCompletion()
  }

  installSettings() {
    const scope = {
      get: () => this.settingsNamespace('tui-runner')?.value ?? resolveTuiConfig(this.config),
      update: (next) => this.ctx.settings.update('tui-runner', next)
    }
    this.settingsScope = scope
    this.applySettings(scope.get())
    this.disposers.push(this.ctx.on('settings/document-updated', (ns) => {
      if (ns === 'tui-runner') this.applySettings(scope.get())
    }))
  }

  applySettings(next) {
    const previousAutoRecap = this.preferences?.autoRecap ?? true
    const reloadShellHistory = this.preferences.persistHistory !== next.persistHistory
      || this.preferences.importSystemShellHistory !== next.importSystemShellHistory
    this.preferences = next
    applyTheme(next.theme)
    if (!next.persistHistory) {
      this.history = []
      this.shellHistory = []
    } else if (reloadShellHistory && this.agent) {
      void this.loadShellHistory()
    }
    if (next.promptSuggestions === false) this.clearPromptSuggestion()
    if (next.autoRecap === false) {
      this.clearAutoRecapTimer?.()
    } else if (previousAutoRecap === false && next.autoRecap !== false && !this.active) {
      this.scheduleAutoRecapTimer?.()
    }
    this.scheduleRender()
  }

  async loadMru() {
    this.mru = await loadMruFile(this.stateDir())
  }

  touchMru(sessionId) {
    this.mru[sessionId] = Date.now()
    saveMruFile(this.stateDir(), this.mru)
  }

  recoverTerminalInputModes({ enterAltScreen = false, repaint = false, reassertModes = true } = {}) {
    if (!this.terminalOpen) return
    let rawModeWasLost = false
    try {
      if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
        rawModeWasLost = !process.stdin.isRaw
        if (rawModeWasLost) process.stdin.setRawMode(true)
      }
      if (process.stdin.isPaused()) process.stdin.resume()
    } catch {}
    if (reassertModes || enterAltScreen || rawModeWasLost) {
      try {
        this.screenRenderer.reassertInputModes({ enterAltScreen: enterAltScreen || rawModeWasLost })
        this.lastTerminalModeAssertionAt = Date.now()
      } catch {}
    }
    if (repaint || rawModeWasLost) {
      this.screenRenderer.invalidate?.()
      this.clearScreenRequested = true
      this.repaint(true)
    }
  }

  restoreTerminalInputModes() {
    if (!this.terminalOpen) return
    try { this.screenRenderer.restoreInputModes() } catch {}
    try {
      if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false)
    } catch {}
  }

  openTerminal() {
    this.terminalOpen = true
    this.screenRenderer.initTerminal()
    this.lastTerminalModeAssertionAt = Date.now()
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.on('data', this.onData)
    process.stdout.on('resize', this.onResize)
    const onSignal = (code) => {
      if (this.terminalSignalExitStarted) return
      this.terminalSignalExitStarted = true
      this.restoreTerminalInputModes()
      void this.quit(code, { ignoreJobErrors: true })
    }
    const onSigint = () => onSignal(130)
    const onSighup = () => onSignal(129)
    const onSigterm = () => onSignal(143)
    const onSigcont = () => {
      if (!this.terminalSignalExitStarted) {
        this.recoverTerminalInputModes({ enterAltScreen: true, repaint: true })
      }
    }
    const onExit = () => this.restoreTerminalInputModes()
    process.on('SIGINT', onSigint)
    process.on('SIGTERM', onSigterm)
    if (process.platform !== 'win32') {
      process.on('SIGHUP', onSighup)
      process.on('SIGCONT', onSigcont)
    }
    process.on('exit', onExit)
    this.disposers.push(() => process.off('exit', onExit))
    if (process.platform !== 'win32') {
      this.disposers.push(() => process.off('SIGCONT', onSigcont))
      this.disposers.push(() => process.off('SIGHUP', onSighup))
    }
    this.disposers.push(() => process.off('SIGTERM', onSigterm))
    this.disposers.push(() => process.off('SIGINT', onSigint))

    this.lastTerminalHealthAt = Date.now()
    this.terminalHealthTimer = setInterval(() => {
      const now = Date.now()
      const resumedAfterSleep = now - this.lastTerminalHealthAt > 30_000
      this.lastTerminalHealthAt = now
      if (resumedAfterSleep) {
        this.recoverTerminalInputModes({ enterAltScreen: true, repaint: true })
        return
      }
      const modeRefreshDue = now - this.lastTerminalModeAssertionAt >= 30_000
      this.recoverTerminalInputModes({ reassertModes: modeRefreshDue })
    }, 5000)
    this.terminalHealthTimer.unref?.()
    this.disposers.push(() => {
      clearInterval(this.terminalHealthTimer)
      this.terminalHealthTimer = undefined
    })
  }

  async stop({ ignoreJobErrors = false } = {}) {
    if (this.stopPromise) return this.stopPromise
    this.stopPromise = (async () => {
      this.clearPromptSuggestion()
      for (const controller of this.commandControllers ?? []) controller.abort()
      try {
        await this.stopRunningJobs()
      } catch (error) {
        if (!ignoreJobErrors) {
          this.stopPromise = undefined
          throw error
        }
      }
      try {
        await this.sessionInitPromise
      } catch {}

      if (this.questionPanel) this.finishQuestion(new Error('user cancelled the question'))
      try { this.questionHandlerDispose?.() } catch {}
      this.questionHandlerDispose = undefined
      const queuedApprovals = this.approvalQueue.splice(0)
      for (const item of queuedApprovals) item.resolve('cancelled')
      this.pendingApproval?.settle?.('cancelled')
      this.inputRouter?.dispose?.()
      try { this.requestOverrideDispose?.() } catch {}
      this.requestOverrideDispose = undefined
      try { this.dangerGuardDispose?.() } catch {}
      this.dangerGuardDispose = undefined

      for (const disposeOverride of this.skillOverrideDisposers?.values?.() ?? []) {
        try { disposeOverride?.() } catch {}
      }
      this.skillOverrideDisposers?.clear?.()

      for (const dispose of this.disposers.splice(0).reverse()) {
        try {
          dispose?.()
        } catch {}
      }
      clearInterval(this.statuslineJobTimer)
      this.statuslineJobTimer = undefined
      if (this.terminalOpen) {
        this.terminalOpen = false
        clearTimeout(this.renderTimer)
        clearTimeout(this.backgroundInitTimer)
        this.backgroundInitTimer = undefined
        clearTimeout(this.autoCompactTimer)
        this.autoCompactTimer = undefined
        clearInterval(this.compactRotationTimer)
        this.compactRotationTimer = undefined
        this.harnessCompaction = undefined
        clearTimeout(this.autoRecapTimer)
        this.autoRecapTimer = undefined
        clearTimeout(this.imageFlushTimer)
        clearInterval(this.animationTimer)
        this.animationTimer = undefined
        this.needsLiveProjection = false
        this.transcriptProjectionPending = false
        this.stopEdgeAutoScroll()
        process.stdin.off('data', this.onData)
        process.stdout.off('resize', this.onResize)
        if (process.stdin.isTTY) process.stdin.setRawMode(false)
        this.clearFooter()
        process.stdin.pause()
        this.screenRenderer.restoreTerminal(this.viewport?.allRows ?? [])
      }

      if (this.agent?.session) {
        try {
          await withTimeout(this.sessionsService?.flush?.(this.agent.session), 500)
        } catch {}
        const sessionId = this.agent.session.header?.id
        if (sessionId) {
          process.stdout.write(`Resume this session with:\n  dsh --profile tui --resume ${sessionId}\n\n`)
        }
      }

      try {
        await this.handle?.dispose?.()
      } catch {}
      this.handle = undefined
      this.agent = undefined
    })()
    return this.stopPromise
  }

  async quit(code = 0, { ignoreJobErrors = false } = {}) {
    const exit = this.ctx.get('appExit')
    try {
      await this.stop({ ignoreJobErrors })
    } catch (error) {
      this.log('error', error instanceof Error ? error.message : String(error), '/exit')
      this.message = ''
      this.scheduleRender(true)
      return
    }
    if (exit) {
      try {
        exit(code)
      } catch {}
    }
    process.exit(code)
  }

  // ── event adapter ──────────────────────────────────────────────────────

  onStatus(status) {
    const wasActive = this.active
    this.active = status === 'running'
    if (this.active && !wasActive) {
      this.turnStartTime = Date.now()
      this.turnStartOutputTokens = this.usage?.output ?? 0
      this.turnStats = { speed: 0, durationMs: 0, active: true }
      if (!this.animationTimer) {
        this.animationTimer = setInterval(() => {
          if (this.turnStartTime) {
            const durationMs = Math.max(100, Date.now() - this.turnStartTime)
            const generatedTokens = Math.max(0, (this.usage?.output ?? 0) - (this.turnStartOutputTokens ?? 0))
            const speed = (generatedTokens > 0 && durationMs > 500) ? (generatedTokens / (durationMs / 1000)) : (this.turnStats?.speed || 0)
            this.turnStats = { speed, durationMs, active: true }
          }
          const hasOverlay = this.questionPanel || this.pendingApproval || this.help || this.menu || this.modelPicker || this.variantPicker || this.providerPanel || this.picker || this.historySearch || this.commandPalette || this.presetPicker || this.settingsPicker || this.mcpPanel || this.exitConfirm || this.exportConfirm || this.skillsPanel || this.messageQueuePanel
          if (hasOverlay) return
          this.scheduleRender()
        }, 100)
      }
    }
    if (!this.active && this.animationTimer) {
      clearInterval(this.animationTimer)
      this.animationTimer = undefined
    }
    if (wasActive && !this.active) {
      this.finishTurn(wasActive)
    }
    this.scheduleRender()
  }

  finishTurn(wasActive = this.active) {
    this.active = false
    if (this.turnStartTime) {
      const durationMs = Math.max(100, Date.now() - this.turnStartTime)
      const generatedTokens = Math.max(0, (this.usage?.output ?? 0) - (this.turnStartOutputTokens ?? 0))
      const speed = generatedTokens > 0 ? (generatedTokens / (durationMs / 1000)) : 0
      this.turnStats = { speed, durationMs, active: false }
      this.turnStartTime = undefined
    }
    this.commitUnprintedEvents()
    this.streaming = { text: '', reasoning: '', tool: undefined }
    this.message = ''
    const pendingIds = new Set([
      ...(this.agent?.inbox?.nextTurn ?? []), ...(this.agent?.inbox?.nextStep ?? [])
    ].map((message) => message.id))
    this.queuedSubmissions = (this.queuedSubmissions ?? []).filter((submission) =>
      !submission.cancelled && (!submission.messageId || pendingIds.has(submission.messageId)))
    if (wasActive) {
      void this.sessionsService?.flush?.(this.agent.session)?.catch?.(() => {})
      void this.refreshGitStatus({ force: true })
    }
  }

  refreshContextTokens() {
    if (!this.agent?.session) return
    try {
      const total = this.ctx.get('tokenMeter')?.measure?.(this.agent.session)?.totalTokens
      if (Number.isFinite(total)) {
        this.contextTokens = Math.max(0, total)
      } else if (Number.isFinite(this.usage?.recentInput)) {
        this.contextTokens = Math.max(0, this.usage.recentInput)
      } else {
        this.contextTokens = undefined
      }
    } catch {
      this.contextTokens = Number.isFinite(this.usage?.recentInput) ? Math.max(0, this.usage.recentInput) : undefined
    }
  }

  shouldAutoCompact() {
    if (this.preferences?.autoCompact === false || this.compacting || this.autoCompactTimer || !this.agent) return false
    // The Harness compaction engine owns threshold pressure compaction between
    // steps. Only fall back to a turn-end manual compaction when that service
    // is not mounted in this profile.
    if (typeof this.ctx?.get?.('compaction')?.compactNow === 'function') return false
    const contextWindow = this.usage?.contextWindow
    const threshold = this.preferences?.contextCriticalAt ?? 80
    return Number.isFinite(contextWindow) && contextWindow > 0 && Number.isFinite(this.contextTokens) && (this.contextTokens / contextWindow) * 100 >= threshold
  }

  scheduleAutoCompact() {
    if (!this.shouldAutoCompact()) return
    this.autoCompactTimer = setTimeout(() => {
      this.autoCompactTimer = undefined
      if (!this.shouldAutoCompact()) return
      const percent = Math.round((this.contextTokens / this.usage.contextWindow) * 100)
      this.log('ok', `Context reached ${percent}%; compacting automatically.`, 'auto compact')
      void handleCompact(this, '/compact')
    }, 0)
  }

  // ── Harness compaction lifecycle projection ────────────────────────────
  // The official compaction engine emits compaction/start before summarizing
  // and compaction/end after the surface commit; pressure compaction runs
  // inside a live turn. Projecting these events shows the spinner while the
  // model-visible surface is replaced and the turn keeps going afterwards.

  beginHarnessCompaction(event) {
    if (this.compacting || this.compactState || this.harnessCompaction) return
    this.harnessCompaction = { compactionId: event?.data?.compactionId, startedAt: Date.now() }
    this.compacting = true
    this.message = 'compacting conversation…'
    let phraseIndex = 0
    let tipIndex = Math.floor(Math.random() * COMPACT_TIPS.length)
    this.compactState = {
      startedAt: Date.now(),
      phrase: COMPACT_PHRASES[phraseIndex],
      tip: COMPACT_TIPS[tipIndex]
    }
    let step = 0
    this.compactRotationTimer = setInterval(() => {
      if (!this.compactState || !this.harnessCompaction) return
      step += 1
      if (step % 18 === 0) {
        phraseIndex = (phraseIndex + 1) % COMPACT_PHRASES.length
        this.compactState.phrase = COMPACT_PHRASES[phraseIndex]
      }
      if (step % 45 === 0) {
        tipIndex = (tipIndex + 1) % COMPACT_TIPS.length
        this.compactState.tip = COMPACT_TIPS[tipIndex]
      }
      this.scheduleRender()
    }, 100)
    this.compactRotationTimer.unref?.()
    this.scheduleRender()
  }

  endHarnessCompaction(event) {
    if (!this.harnessCompaction) return
    const compactionId = event?.data?.compactionId
    if (compactionId !== undefined && this.harnessCompaction.compactionId !== undefined && compactionId !== this.harnessCompaction.compactionId) return
    clearInterval(this.compactRotationTimer)
    this.compactRotationTimer = undefined
    this.harnessCompaction = undefined
    this.compacting = false
    this.compactState = undefined
    this.message = ''
    const failure = event?.data?.error
    if (failure) {
      const detail = typeof failure === 'string' ? failure : (failure.code ?? failure.message ?? 'error')
      this.log('error', 'context compaction failed · ' + detail, 'auto compact')
    }
    this.scheduleRender()
  }

  scheduleAutoRecapTimer() {
    this.clearAutoRecapTimer()
    if (this.preferences?.autoRecap === false || !this.agent || this.active) return
    const events = sessionEvents(this.agent.session)
    if (events.length === 0) return
    // 15-minute idle threshold (900s)
    this.autoRecapTimer = setTimeout(() => {
      this.autoRecapTimer = undefined
      this.triggerIdleAutoRecap()
    }, 15 * 60 * 1000)
  }

  clearAutoRecapTimer() {
    if (this.autoRecapTimer) {
      clearTimeout(this.autoRecapTimer)
      this.autoRecapTimer = undefined
    }
  }

  triggerIdleAutoRecap() {
    if (this.preferences?.autoRecap === false || !this.agent || this.active || (this.input && this.input.trim() !== '')) return
    const events = sessionEvents(this.agent.session)
    const lastTurnEnd = events.findLast?.((e) => e.type === 'turn/end') ?? events.filter((e) => e.type === 'turn/end').pop()
    const lastSeq = lastTurnEnd?.seq ?? events[events.length - 1]?.seq ?? 0
    if (this.lastRecappedSeq !== undefined && this.lastRecappedSeq === lastSeq) return
    this.lastRecappedSeq = lastSeq

    const summary = buildSessionRecapSummary(events, this.viewClearedSeq)
    if (!summary) return

    const columns = Math.max(60, process.stdout?.columns || 100)
    const contentWidth = Math.max(20, columns - 2)

    const fullText = `${safe(summary)} (disable recaps in /settings)`
    const prefix = `  ${ANSI.dim}※ ${ANSI.bold}recap:${ANSI.reset} `
    const wrapWidth = Math.max(20, contentWidth - 11)
    const wrapped = wrap(fullText, wrapWidth)
    const recapLines = [''] // 1 blank line breathing room!
    if (wrapped.length > 0) {
      recapLines.push(`${prefix}${ANSI.dim}${wrapped[0]}${ANSI.reset}`)
      for (let i = 1; i < wrapped.length; i++) {
        recapLines.push(`           ${ANSI.dim}${wrapped[i]}${ANSI.reset}`)
      }
    }
    recapLines.push('')

    const now = Date.now()
    if (typeof this.appendLocalLogEntry === 'function') {
      this.appendLocalLogEntry({
        seq: lastSeq,
        time: now,
        type: 'local/log',
        data: {
          badge: '※ recap',
          text: fullText,
          level: 'ok'
        }
      })
    } else if (Array.isArray(this.localLog)) {
      const localId = (this.localLog.length || 0) + 1
      this.localLog.push({
        localId,
        localKey: `local-log-${localId}`,
        seq: lastSeq,
        time: now,
        type: 'local/log',
        data: {
          badge: '※ recap',
          text: fullText,
          level: 'ok'
        }
      })
      if (this.localLog.length > 200) this.localLog.shift()
    }

    if (typeof this.commitToScrollback === 'function') {
      this.commitToScrollback(recapLines)
    } else {
      this.reprojectDocument?.(true)
      this.scheduleRender?.(true)
    }
  }

  createRequestOverride(agent) {
    // New Harness versions fix the route before prompt assembly and reject
    // changes in agent/request. Their Agent owns the session selection.
    if (typeof agent.model?.select === 'function') return () => {}
    let assembledSelection
    const disposeAssembly = agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const selected = currentModelSelection(agent, this.activeModel)
      const selection = selected && {
        ...selected,
        ...(this.reasoningEffort !== undefined ? { reasoningEffort: this.reasoningEffort } : {})
      }
      const assembled = await next()
      assembledSelection = selection
      if (!selection) return assembled
      return { ...assembled, variables: { ...assembled.variables, provider: selection.provider, model: selection.model } }
    })
    const disposeRequest = agent.ctx.on('agent/request', async (_payload, next) => {
      const request = await next()
      let result = request
      const selection = assembledSelection ?? currentModelSelection(agent, this.activeModel)
      if (selection) {
        const { reasoningEffort: _inheritedEffort, ...controls } = result
        result = { ...controls, ...selection }
      }

      const provider = result?.provider ?? this.ctx.agentDefaultModel?.currentSelection?.()?.provider ?? ''
      const model = result?.model ?? this.ctx.agentDefaultModel?.currentSelection?.()?.model ?? ''
      let modelInfo
      try {
        modelInfo = await this.llmService?.resolveModelInfo?.(provider, model)
      } catch {}

      const advertisedEfforts = modelInfo?.reasoning?.efforts
      const requestedEffort = assembledSelection ? assembledSelection.reasoningEffort : this.reasoningEffort ?? result?.reasoningEffort
      const supportsRequestedEffort = requestedEffort !== undefined
        && Array.isArray(advertisedEfforts)
        && advertisedEfforts.some((effort) => String(effort.id).toLowerCase() === String(requestedEffort).toLowerCase())

      if ((modelInfo && !supportsRequestedEffort) || (!modelInfo && selection)) {
        const { reasoningEffort: _staleEffort, ...withoutReasoningEffort } = result
        result = withoutReasoningEffort
      } else if (modelInfo && requestedEffort !== undefined) {
        result = { ...result, reasoningEffort: requestedEffort }
      }

      return result
    })
    return () => {
      disposeAssembly()
      disposeRequest()
    }
  }

  attachRequestOverride(agent) {
    const dispose = this.createRequestOverride(agent)
    this.requestOverrideDispose?.()
    this.requestOverrideDispose = dispose
    return dispose
  }

  /**
   * Create a dangerous-command watchdog disposer for `agent` (pure, no state
   * mutation — the caller owns commit/rollback via commitSessionState).
   */
  async createDangerGuardDisposer(agent) {
    return createDangerGuard(agent, {
      rulesPath: `${process.cwd()}/.dsh/danger-rules.json`,
      onBlocked: (hit) => {
        this.log('error', `危险命令已拦截 · ${hit.rule} · ${shorten(String(hit.command), 80)} (见 .dsh/danger-rules.json)`, 'guard')
      }
    })
  }

  activeStreamPayload() {
    if (!this.active) return null
    const text = this.streaming?.text || ''
    const reasoning = this.streaming?.reasoning || this.currentTurnReasoning?.text || ''
    const tool = this.streaming?.tool || null
    const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
    const frame = frames[Math.floor(Date.now() / 80) % frames.length]
    const dots = ['.  ', '.. ', '...', '.. '][Math.floor(Date.now() / 240) % 4]
    const elapsedSec = this.reasoningAt
      ? Math.max(1, Math.floor((Date.now() - this.reasoningAt) / 1000))
      : (this.turnStartTime ? Math.max(1, Math.floor((Date.now() - this.turnStartTime) / 1000)) : 1)

    return {
      text,
      reasoning,
      tool,
      frame,
      dots,
      elapsedSec,
      phrase: this.activityPhrase(),
      message: this.message,
      model: currentModelSelection(this.agent, this.activeModel)?.model,
      time: this.reasoningAt || this.currentTurnReasoning?.time || this.turnStartTime || Date.now()
    }
  }

  reprojectDocument(preserveFollowEnd = true, eventLimit = undefined) {
    this.transcriptProjectionPending = false
    const columns = process.stdout.columns || 80
    const rows = process.stdout.rows || 24
    const footerHeight = this.lastFooterHeight || 4
    const viewportHeight = Math.max(1, rows - footerHeight)

    const allEvents = sessionEvents(this.agent?.session)
    const visibleEvents = (eventLimit ? allEvents.slice(-eventLimit) : allEvents.slice(this.historyStartIndex ?? 0))
      .filter((e) => e.seq >= this.viewClearedSeq)
    const logEvents = this.localLog
      .filter((e) => e.seq >= (this.viewClearedSeq ?? 0) && e.command !== '!' && !/^exit /.test(e.command ?? ''))
      .map((entry) => ({
        localId: entry.localId,
        localKey: entry.localKey,
        type: entry.type || 'local/log',
        time: entry.time || Date.now(),
        seq: entry.seq ?? 0,
        data: entry.data || entry
      }))
    const combined = [...visibleEvents, ...logEvents].sort((a, b) => (a.time || 0) - (b.time || 0))

    const contentWidth = Math.max(20, columns - 2)
    const cwd = currentWorkingDirectory(this.agent)
    const workspace = truncateWidth(safe(cwd), Math.max(24, contentWidth - 24))
    const selection = currentModelSelection(this.agent, this.activeModel) ?? this.ctx.agentDefaultModel?.currentSelection?.() ?? { provider: 'deepseek-official', model: 'deepseek-flash' }
    const model = truncateWidth(`${selection.provider}/${selection.model}`, Math.max(20, contentWidth - 28))
    const welcome = this.historyStartIndex > 0
      ? [`  ${ANSI.dim}↑ scroll up to load earlier history${ANSI.reset}`, '']
      : welcomeCardRows(columns, workspace, model, (this.currentEffort?.() ?? 'DEFAULT').toUpperCase())

    const options = {
      expandedKeys: this.expandedKeys,
      skills: this.skills.filter((skill) => skill.enabled !== false),
      reasoningBlocks: this.reasoningBlocks,
      activeModel: currentModelSelection(this.agent, this.activeModel),
      defaultModel: this.agent?.options?.model || '',
      ANSI,
      focusedBlockKey: this.focusedBlockKey,
      welcomeRows: welcome,
      markdownCache: this.transcriptMarkdownCache,
      callCache: this.toolCallSummaryCache,
      activityCache: this.transcriptActivityCache,
      autoRecap: this.preferences?.autoRecap ?? true
    }

    this.baseTranscriptDocument = projectTranscript(combined, columns, options)
    this.baseTranscriptColumns = columns
    this.needsLiveProjection = false

    this.viewport.setDimensions(columns, viewportHeight)
    this.viewport.updateDocument(mergeTranscriptDocuments([
      this.baseTranscriptDocument,
      this.projectLiveStreamDocument(columns)
    ]), { preserveFollowEnd })
  }

  projectLiveStreamDocument(columns = process.stdout.columns || 80) {
    const suppressTurnHeader = hasTurnHeaderInCurrentTurn(this.baseTranscriptDocument)
    const activeStream = this.activeStreamPayload()
    if (!activeStream?.text) this.streamMarkdownCache = undefined
    else this.streamMarkdownCache ??= {}
    return projectTranscript([], columns, {
      expandedKeys: this.expandedKeys,
      activeModel: currentModelSelection(this.agent, this.activeModel),
      defaultModel: this.agent?.options?.model || '',
      ANSI,
      activeStream,
      streamMarkdownCache: this.streamMarkdownCache,
      suppressTurnHeader
    })
  }

  reprojectLiveStream(preserveFollowEnd = true) {
    const columns = process.stdout.columns || 80
    const rows = process.stdout.rows || 24
    const footerHeight = this.lastFooterHeight || 4
    const viewportHeight = Math.max(1, rows - footerHeight)

    if (!this.baseTranscriptDocument || this.baseTranscriptColumns !== columns) {
      this.reprojectDocument(preserveFollowEnd)
      return
    }

    this.viewport.setDimensions(columns, viewportHeight)
    this.viewport.updateDocument(mergeTranscriptDocuments([
      this.baseTranscriptDocument,
      this.projectLiveStreamDocument(columns)
    ]), { preserveFollowEnd })
  }

  markLiveStreamDirty() {
    if (!this.screenRenderer?.isAltScreen) return
    this.needsLiveProjection = true
    this.scheduleRender()
  }

  queueTranscriptProjection() {
    if (!this.screenRenderer?.isAltScreen) return
    this.transcriptProjectionPending = true
    this.scheduleRender()
  }

  commitUnprintedEvents() {
    if (!this.agent) return
    const allEvents = sessionEvents(this.agent?.session)
    const firstSeq = Math.max((this.lastCommittedSeq ?? 0) + 1, this.viewClearedSeq ?? 0)
    const lastSeq = allEvents.at(-1)?.seq
    if (lastSeq == null || lastSeq < firstSeq) return
    this.lastCommittedSeq = lastSeq

    if (this.screenRenderer?.isAltScreen) {
      this.queueTranscriptProjection()
      return
    }

    const columns = Math.max(60, process.stdout.columns || 100)
    // The durable log is ordered. Only walk back to the previous flush.
    const start = allEvents.findLastIndex(event => event.seq < firstSeq) + 1
    const toolEventsOnly = allEvents.slice(start).filter((e) =>
      e.type === 'tool/call' || e.type === 'tool/result' || 
      e.type === 'approval/asked' || e.type === 'approval/decided' || 
      e.type === 'hook/invoked' || e.type === 'hook/result' ||
      e.type === 'user/message'
    )
    if (toolEventsOnly.length === 0) return
    
    const formatted = this.formatEvents(toolEventsOnly, columns)
    if (formatted.length > 0) {
      this.commitToScrollback([...formatted, ''])
    }
  }

  clearScreen() {
    this.screenRenderer?.invalidate?.()
    if (!this.screenRenderer?.isAltScreen) {
      process.stdout.write('\x1b[3J\x1b[2J\x1b[H')
    }
    this.repaint(true)
  }

  repaint(clearScreen = false, eventLimit = undefined) {
    if (!this.terminalOpen) return
    if (clearScreen) this.clearScreenRequested = true
    this.reprojectDocument(true, eventLimit)
    const events = sessionEvents(this.agent?.session)
    if (events.length) {
      this.lastCommittedSeq = events[events.length - 1]?.seq ?? this.lastCommittedSeq
    }
    this.lastFooterHeight = 0
    this.lastCursorRowInFooter = 0
    this.render()
  }

  flushThinking(seq) {
    if (!this.streaming.reasoning) return
    const rlines = this.streaming.reasoning.split('\n').length
    const ms = this.reasoningAt ? Date.now() - this.reasoningAt : undefined
    const msStr = ms !== undefined ? `${Math.max(1, Math.round(ms / 1000))}s` : `${rlines} lines`

    if (!this.screenRenderer?.isAltScreen && !this.turnHeaderCommitted) {
      this.turnHeaderCommitted = true
      this.streamHeaderCommitted = true
      this.commitUnprintedEvents()
      const modelName = currentModelSelection(this.agent, this.activeModel)?.model ?? ''
      const headerLines = [
        `${ANSI.blueSoft}DSH  ${ANSI.muted}${modelName} · ${formatTime(Date.now())}${ANSI.reset}`,
        '',
        `  ${ANSI.detail}⚛ Thought for ${msStr} (ctrl+o to expand)${ANSI.reset}`,
        ''
      ]
      this.commitToScrollback(headerLines)
    } else if (!this.screenRenderer?.isAltScreen) {
      this.commitToScrollback([
        `  ${ANSI.detail}⚛ Thought for ${msStr} (ctrl+o to expand)${ANSI.reset}`,
        ''
      ])
    }

    const blockKey = `reason-${seq || Date.now()}`
    this.currentTurnReasoning = {
      key: blockKey,
      seq: seq || Date.now(),
      lines: rlines,
      ms,
      text: this.streaming.reasoning,
      time: this.reasoningAt || Date.now()
    }
    this.reasoningBlocks.unshift(this.currentTurnReasoning)
    if (this.reasoningBlocks.length > 10) this.reasoningBlocks.pop()
    this.streaming.reasoning = ''
    this.reasoningAt = undefined
  }

  stopRepetitiveStream(chunk) {
    if (this.streamLoopStopped || !this.agent || this.agent.status !== 'running') return false
    this.streamActionText = `${this.streamActionText}${chunk}`.slice(-8000)
    const intent = repeatedActionIntent(this.streamActionText)
    if (!intent) return false
    this.streamLoopStopped = true
    this.message = 'stopped repetitive model output'
    this.log('error', `stopped repeated ${intent} output before it could loop indefinitely`, 'guard')
    this.agent.cancel({ kind: 'user' })
    return true
  }

  flushStreamBuffer(forceAll = false) {
    if (!this.streamBuffer) return
    const columns = Math.max(60, process.stdout.columns || 100)
    const contentWidth = Math.max(24, columns - 2)

    if (forceAll) {
      const textToRender = this.streamBuffer
      this.streamBuffer = ''
      const md = this.renderMarkdownRows(textToRender, contentWidth, ANSI.answer)
      const formattedRows = []
      for (const r of md) {
        if (r === null) formattedRows.push('')
        else formattedRows.push(r[0] + r[1])
      }
      if (formattedRows.length > 0) {
        this.commitToScrollback([...formattedRows, ''])
      }
      return
    }

    if (!this.streamBuffer.includes('\n')) return

    const allLines = this.streamBuffer.split('\n')
    const trailingPartial = allLines.pop()

    let commitLines = []
    let inCodeBlock = false
    let inTable = false
    let tableStartIdx = -1

    for (let i = 0; i < allLines.length; i++) {
      const line = allLines[i]
      const isCodeFence = /^\s*```/.test(line)
      const isTableRow = /^\s*\|.*\|\s*$/.test(line)

      if (isCodeFence) {
        inCodeBlock = !inCodeBlock
        commitLines.push(line)
        continue
      }

      if (inCodeBlock) {
        commitLines.push(line)
        continue
      }

      if (isTableRow) {
        if (!inTable) {
          inTable = true
          tableStartIdx = commitLines.length
        }
        commitLines.push(line)
        continue
      }

      if (inTable && !isTableRow) {
        inTable = false
        tableStartIdx = -1
        commitLines.push(line)
        continue
      }

      commitLines.push(line)
    }

    let remainingLines = []
    if (inCodeBlock) {
      let fenceIdx = -1
      for (let j = commitLines.length - 1; j >= 0; j--) {
        if (/^\s*```/.test(commitLines[j])) {
          fenceIdx = j
          break
        }
      }
      if (fenceIdx !== -1) {
        remainingLines = commitLines.slice(fenceIdx)
        commitLines = commitLines.slice(0, fenceIdx)
      }
    } else if (inTable && tableStartIdx !== -1) {
      remainingLines = commitLines.slice(tableStartIdx)
      commitLines = commitLines.slice(0, tableStartIdx)
    }

    const bufferParts = [...remainingLines]
    if (trailingPartial !== undefined) bufferParts.push(trailingPartial)
    this.streamBuffer = bufferParts.join('\n')

    if (commitLines.length > 0) {
      const textToRender = commitLines.join('\n')
      const md = this.renderMarkdownRows(textToRender, contentWidth, ANSI.answer)
      const formattedRows = []
      for (const r of md) {
        if (r === null) formattedRows.push('')
        else formattedRows.push(r[0] + r[1])
      }
      if (formattedRows.length > 0) {
        this.commitToScrollback(formattedRows)
      }
    }
  }

  // Live assistant deltas. DSH v0.1.5 publishes these as transient
  // `agent/assistant-stream` frames; only v0/v1 session logs still carry them as
  // durable `assistant/chunk` events, so both paths share this handler.
  handleAssistantChunk(chunk, seq) {
    if (chunk?.type === 'text-delta') {
      this.flushThinking(seq)
      this.stopRepetitiveStream(chunk.text)
      if (!this.turnHeaderCommitted && !this.screenRenderer?.isAltScreen) {
        this.turnHeaderCommitted = true
        this.streamHeaderCommitted = true
        const modelName = currentModelSelection(this.agent, this.activeModel)?.model ?? ''
        const headerLines = [
          `${ANSI.blueSoft}DSH  ${ANSI.muted}${modelName} · ${formatTime(Date.now())}${ANSI.reset}`,
          ''
        ]
        this.commitToScrollback(headerLines)
      }
      this.streaming.text += chunk.text
      if (this.screenRenderer?.isAltScreen) {
        this.markLiveStreamDirty()
      } else {
        this.streamBuffer += chunk.text
        this.flushStreamBuffer(false)
      }
    }
    else if (chunk?.type === 'reasoning-delta') {
      if (this.streaming.reasoning === '') {
        this.reasoningAt = Date.now()
      }
      this.streaming.reasoning += chunk.text
      this.markLiveStreamDirty()
    }
    else if (chunk?.type === 'tool-call-delta') {
      this.streamActionText = ''
      this.streamLoopStopped = false
      this.flushThinking(seq)
      if (!this.screenRenderer?.isAltScreen) {
        this.flushStreamBuffer(true)
      }
      const draft = this.streaming.tool ?? { name: '', args: '', startTime: Date.now() }
      if (chunk.name) draft.name = chunk.name
      draft.args += chunk.argumentsDelta ?? ''
      this.streaming.tool = draft
      this.scheduleRender()
    }
  }

  reportSessionRename(title) {
    reportTerminalSession(this.agent?.session?.header?.id, title)
  }

  onSessionEvent(session, event) {
    if (session !== this.agent?.session) return
    switch (event.type) {
      case 'turn/start':
        if (this.jobPanel) void this.refreshJobsPanel()
        // Queued turns can begin without another agent/status transition.
        this.onStatus('running')
        break
      case 'assistant/chunk': {
        // Legacy v0/v1 logs embed the live stream as durable chunk events.
        this.handleAssistantChunk(event.data.chunk, event.seq)
        break
      }
      case 'user/message': {
        this.queuedSubmissions = (this.queuedSubmissions ?? []).filter((submission) => submission.messageId !== event.data.id)
        this.rememberImageAttachments(event.data?.content)
        this.turnHeaderCommitted = false
        this.streamHeaderCommitted = false
        this.streamActionText = ''
        this.streamLoopStopped = false
        break
      }
      case 'assistant/message': {
        this.flushThinking(event.seq)
        if (!this.screenRenderer?.isAltScreen) {
          this.flushStreamBuffer(true)
        }
        this.streamHeaderCommitted = false
        this.streaming.text = ''
        this.streaming.reasoning = ''
        this.currentTurnReasoning = null
        this.streamBuffer = ''
        this.streamActionText = ''
        this.streamLoopStopped = false
        this.reasoningAt = undefined
        this.message = ''
        if (event.data.usage) this.usage = foldUsage(sessionEvents(this.agent.session))
        break
      }
      case 'tool/call':
        this.streamActionText = ''
        this.streamLoopStopped = false
        this.flushThinking(event.seq)
        this.flushStreamBuffer(true)
        this.streaming.tool = { name: event.data.name, args: event.data.args ?? event.data.arguments, startTime: Date.now() }
        this.message = `tool · ${event.data.name}`
        break
      case 'tool/result':
        {
          const resultCallId = toolCallId(event.data)
          let toolName = event.data?.name
          if (!toolName && resultCallId !== undefined) {
            const toolCall = sessionEvents(session).findLast((entry) => {
              if (entry.type !== 'tool/call') return false
              const callId = entry.data?.callId ?? entry.data?.id
              return callId === resultCallId
            })
            toolName = toolCall?.data?.name
          }
          toolName ??= this.streaming.tool?.name
          this.streaming.tool = undefined
          this.message = 'tool complete'
          if (toolResultFailure(event.data)) this.message = `tool error · ${toolResultError(event.data).code}`
          else if (shellResultPromoted(toolName, event.data, session)) this.message = 'shell moved to background · /jobs'
          void this.refreshGitStatus({ force: this.toolMayChangeWorkspace(toolName) })
        }
        break
      case 'request/context':
        if (event.data.contextWindow) this.usage.contextWindow = event.data.contextWindow
        break
      case 'permission/preset':
      case 'sandbox/mode':
      case 'approval/policy':
        this.permissionName = currentPermissionPreset(this.ctx?.permissionPresets, session)
          ?? (event.type === 'permission/preset' ? event.data.preset : this.permissionName)
        break
      case 'agent-preset/selected':
        this.presetName = event.data.agentPreset
        break
      case 'working-directory/change':
      case 'workspace-root/change':
        this.filePicker = undefined
        this.currentFileQuery = undefined
        void this.refreshSkills?.()
        void this.refreshGitStatus?.({ force: true })
        this.shellHistory = []
        this.clearShellCompletion?.()
        void this.loadShellHistory?.()
        break
      case 'compaction/start':
        this.beginHarnessCompaction(event)
        break
      case 'compaction/end':
        this.endHarnessCompaction(event)
        break
      case 'turn/end': {
        this.flushThinking(event.seq)
        this.streaming.text = ''
        this.streaming.reasoning = ''
        this.currentTurnReasoning = null
        this.streaming.tool = undefined
        this.streamBuffer = ''
        if (!this.screenRenderer?.isAltScreen) {
          this.flushStreamBuffer(true)
        }
        this.onTurnEnd(event.data.reason)
        this.scheduleRender(true)
        break
      }
      default:
        break
    }
    if (['user/message', 'assistant/message', 'tool/call', 'tool/result', 'todo/write', 'approval/asked', 'approval/decided', 'hook/invoked', 'hook/result', 'turn/end', 'compaction/start', 'compaction/summary', 'compaction/end', 'compaction/prune'].includes(event.type)) {
      this.commitUnprintedEvents?.()
      this.refreshContextTokens?.()
      if (this.jobPanel) void this.refreshJobsPanel()
    }
    this.scheduleRender()
  }

  onTurnEnd(reason) {
    // A compaction bracket always closes before its owning turn ends; clearing
    // here is a backstop against a missed compaction/end leaving the spinner up.
    if (this.harnessCompaction) this.endHarnessCompaction(undefined)
    this.finishTurn()
    this.refreshContextTokens?.()
    this.scheduleAutoCompact?.()
    this.scheduleAutoRecapTimer?.()
    if (!reason || reason.kind !== 'error') this.schedulePromptSuggestion?.()
    this.streamBuffer = ''
    this.reasoningAt = undefined
    if (this.animationTimer) {
      clearInterval(this.animationTimer)
      this.animationTimer = undefined
    }
    if (!reason) return
    if (reason.kind === 'error') {
      this.log('error', `${reason.error.code}: ${reason.error.message}`)
    }
  }

  clearShellCompletion() {
    this.shellCompletion = undefined
  }

  shellCompletionMatches(base = this.input.slice(1)) {
    if (!this.inBashMode() || this.cursor !== this.input.length || this.input.includes('\n')) return []
    base = String(base).replace(/^\s+/, '')
    const seen = new Set()
    const matches = []
    for (const command of [...(this.shellHistory ?? [])].reverse()) {
      if (command === base || !command.startsWith(base) || seen.has(command)) continue
      seen.add(command)
      matches.push(command)
    }
    for (const command of (COMMON_SHELL_COMMANDS ?? [])) {
      if (command === base || !command.startsWith(base) || seen.has(command)) continue
      seen.add(command)
      matches.push(command)
    }
    return matches
  }

  shellCompletionGhost() {
    if (!this.inBashMode() || this.cursor !== this.input.length || this.input.includes('\n')) return ''
    const base = this.input.slice(1).replace(/^\s+/, '')
    const matches = this.shellCompletion?.base === base
      ? this.shellCompletion.matches
      : this.shellCompletionMatches(base)
    const candidate = matches?.[this.shellCompletion?.selected ?? 0]
    return candidate?.startsWith(base) ? candidate.slice(base.length) : ''
  }

  acceptShellCompletion() {
    if (!this.inBashMode() || this.cursor !== this.input.length || this.input.includes('\n')) return false
    const rawBase = this.input.slice(1)
    const leading = rawBase.slice(0, rawBase.length - rawBase.replace(/^\s+/, '').length)
    const currentBase = rawBase.replace(/^\s+/, '')
    const stateMatches = this.shellCompletion?.base === currentBase
      ? this.shellCompletion.matches
      : this.shellCompletion?.matches?.some((match) => match === currentBase)
        ? this.shellCompletion.matches
        : this.shellCompletionMatches(currentBase)
    if (!stateMatches || stateMatches.length === 0) return false
    const currentIndex = this.shellCompletion?.matches === stateMatches
      ? stateMatches.indexOf(currentBase)
      : -1
    const selected = currentIndex >= 0 ? (currentIndex + 1) % stateMatches.length : 0
    const base = this.shellCompletion?.base ?? currentBase
    const match = stateMatches[selected]
    this.shellCompletion = { base, matches: stateMatches, selected }
    this.input = `!${leading}${match}`
    this.cursor = this.input.length
    this.pasteFolded = undefined
    this.scheduleRender(true)
    return true
  }

  clearPromptSuggestion() {
    clearTimeout(this.promptSuggestionTimer)
    this.promptSuggestionTimer = undefined
    this.promptSuggestionSeq += 1
    try { this.promptSuggestion?.controller?.abort() } catch {}
    this.promptSuggestion = undefined
  }

  acceptPromptSuggestion() {
    const text = this.promptSuggestion?.text
    if (!text || this.input !== '' || this.pendingImages.length > 0) return false
    this.clearPromptSuggestion()
    this.input = text
    this.cursor = text.length
    this.historyIndex = -1
    this.scheduleRender(true)
    return true
  }

  suggestionContext() {
    const events = sessionEvents(this.agent?.session)
    const recent = events
      .filter((event) => event.type === 'user/message' || event.type === 'assistant/message')
      .slice(-4)
      .map((event) => {
        const content = event.type === 'user/message' ? event.data?.content : event.data?.message?.content
        const text = textOf(content).replace(/\s+/g, ' ').trim()
        return text ? `${event.type === 'user/message' ? 'User' : 'Assistant'}: ${text.slice(0, 700)}` : ''
      })
      .filter(Boolean)
    return recent.join('\n')
  }

  canSuggestPrompt() {
    if (this.preferences?.promptSuggestions === false || !this.agent || this.active) return false
    if (this.input !== '' || this.pendingImages.length > 0 || this.queuedSubmissions.length > 0) return false
    if (!this.suggestionContext()) return false
    if (this.inBashMode() || this.questionPanel || this.pendingApproval || this.jobPanel || this.menu || this.filePicker || this.commandPalette || this.historySearch || this.picker) return false
    return typeof this.ctx.agents?.create === 'function'
  }

  schedulePromptSuggestion() {
    this.clearPromptSuggestion()
    if (!this.canSuggestPrompt()) return
    const requestId = this.promptSuggestionSeq + 1
    const controller = new AbortController()
    this.promptSuggestion = { controller, requestId, text: undefined }
    this.promptSuggestionTimer = setTimeout(() => {
      this.promptSuggestionTimer = undefined
      void this.generatePromptSuggestion(requestId, controller)
    }, 250)
  }

  async generatePromptSuggestion(requestId, controller) {
    if (controller.signal.aborted || requestId !== this.promptSuggestion?.requestId) return
    const selection = currentModelSelection(this.agent, this.activeModel) ?? this.ctx.agentDefaultModel?.currentSelection?.()
    if (!selection?.provider || !selection?.model) return
    const sessionId = `suggestion-${randomUUID()}`
    let tempAgent
    let dispose
    let removeEvent
    let removeStatus
    let timeout
    let response = ''
    try {
      const created = await this.ctx.agents.create({
        sessionId,
        meta: { cwd: currentWorkingDirectory(this.agent), ephemeral: true, origin: 'subagent', parentSession: this.agent.session.id },
        agentOptions: { ...selection, ...(typeof this.agent.model?.current !== 'function' && this.reasoningEffort !== undefined ? { reasoningEffort: this.reasoningEffort } : {}) },
        setup(agentCtx) {
          agentCtx.tools?.restrict?.({ allow: [] })
          agentCtx.tools?.guard?.(() => 'prompt suggestions cannot call tools')
        }
      })
      tempAgent = created.agent
      dispose = created.dispose
      if (controller.signal.aborted || requestId !== this.promptSuggestion?.requestId) return
      const prompt = [
        'Suggest exactly one concise next user message for the main coding session.',
        'Return only the message text, with no quotes, bullets, explanation, or markdown.',
        'Keep it actionable and under 120 characters. Do not invent files or facts.',
        '',
        this.suggestionContext()
      ].join('\n')
      await new Promise((resolve, reject) => {
        let settled = false
        const finish = (error) => {
          if (settled) return
          settled = true
          clearTimeout(timeout)
          if (error) reject(error)
          else resolve()
        }
        removeEvent = this.ctx.on('session/event', (session, event) => {
          if (session.id !== sessionId || event.type !== 'assistant/message') return
          const text = textOf(event.data?.message?.content).trim()
          if (text) response = text
        })
        removeStatus = this.ctx.on('agent/status', ({ agent, status }) => {
          if (agent === tempAgent && (status === 'idle' || status === 'error')) finish()
        })
        timeout = setTimeout(() => finish(new Error('prompt suggestion timed out')), 20_000)
        controller.signal.addEventListener('abort', () => {
          try { tempAgent.cancel?.({ kind: 'user' }) } catch {}
          finish(new Error('prompt suggestion cancelled'))
        }, { once: true })
        Promise.resolve(tempAgent.followup(userMessage([{ type: 'text', text: prompt }]))).catch(finish)
      })
      if (controller.signal.aborted || requestId !== this.promptSuggestion?.requestId) return
      const text = response.replace(/^```[\s\S]*?\n|```$/g, '').split('\n')[0].trim().slice(0, 160)
      if (!text || this.input !== '' || this.active) return
      this.promptSuggestion = { text, controller, requestId }
      this.scheduleRender(true)
    } catch {
      // Suggestions are optional and must never surface as a session error.
    } finally {
      clearTimeout(timeout)
      removeEvent?.()
      removeStatus?.()
      try { await dispose?.() } catch {}
    }
  }

  requestApproval(request) {
    if (request.signal?.aborted) {
      return Promise.resolve('cancelled')
    }
    return new Promise((resolve) => {
      this.approvalQueue.push({ request, resolve })
      this.pumpApprovals()
    })
  }

  approvalArgs(request) {
    const raw = request.args ?? request.input ?? request.arguments
    if (raw) {
      if (typeof raw === 'string') {
        try {
          return JSON.parse(raw)
        } catch {
          return {}
        }
      }
      return typeof raw === 'object' ? raw : {}
    }
    // Official approval requests do not inline arguments: find the already
    // presented tool call by callId on the session log.
    const callId = request.callId ?? request.id
    const events = sessionEvents(this.agent?.session)
    for (const event of events) {
      if (event.type !== 'tool/call') continue
      const eventCallId = event.data?.callId ?? event.data?.id
      if (eventCallId !== undefined && eventCallId === callId) {
        try {
          const parsed = JSON.parse(event.data.arguments)
          return typeof parsed === 'object' && parsed !== null ? parsed : {}
        } catch {
          return {}
        }
      }
    }
    return {}
  }

  approvalDiffLines(request, columns) {
    const args = this.approvalArgs(request)
    return approvalDiffLines(request, args, columns, ANSI)
  }

  pumpApprovals() {
    if (this.pendingApproval) return
    while (this.approvalQueue.length > 0) {
      const item = this.approvalQueue.shift()
      if (item.request.signal?.aborted) {
        item.resolve('cancelled')
        continue
      }
      // Parallel calls may already be queued when the user changes the durable
      // session mode. Recheck only canonical sandbox escalations against the
      // official policy; independent tool/browser approval gates still ask.
      const targetMode = approvalSandboxMode(item.request)
      if (targetMode) {
        const mode = this.ctx?.get?.('sandboxPolicy')?.resolve({
          session: item.request.agent?.session ?? this.agent?.session
        }).mode
        if (mode === targetMode || mode === 'danger-full-access') {
          item.resolve('allowed-once')
          continue
        }
      }
      this.pendingApproval = item
      this.approvalChoice = 'allow'
      let settled = false
      const settle = (outcome) => {
        if (settled) return
        settled = true
        item.request.signal?.removeEventListener('abort', onAbort)
        if (this.pendingApproval === item) this.pendingApproval = undefined
        item.resolve(outcome)
        this.render()
        this.pumpApprovals()
      }
      const onAbort = () => settle('cancelled')
      item.request.signal?.addEventListener('abort', onAbort, { once: true })
      item.settle = settle
      this.message = `approval needed · ${item.request.toolName}`
      this.scheduleRender()
      return
    }
  }

  // ── actions ────────────────────────────────────────────────────────────

  maybeOpenFilePicker(allowOpen = false) {
    if (!allowOpen && !this.filePicker) return
    const atIndex = this.input.lastIndexOf('@', this.cursor - 1)
    if (atIndex === -1 || (atIndex > 0 && !/[\s@]/.test(this.input[atIndex - 1]))) {
      this.closeFilePicker()
      return
    }
    const raw = this.input.slice(atIndex + 1, this.cursor)
    const slash = raw.lastIndexOf('/')
    const baseDir = slash === -1 ? '' : raw.slice(0, slash)
    const query = slash === -1 ? raw : raw.slice(slash + 1)
    if (query.includes(' ') || query.includes('@')) {
      this.closeFilePicker()
      return
    }
    this.currentFileQuery = raw
    void this.refreshFilePicker(baseDir, query)
  }

  closeFilePicker() {
    this.filePicker = undefined
    this.currentFileQuery = undefined
  }

  async refreshFilePicker(baseDir, query) {
    const cwd = currentWorkingDirectory(this.agent)
    const { dirs, files } = await listDir(cwd, baseDir)
    const prefix = baseDir ? `${baseDir}/` : ''
    const candidates = [
      ...dirs.map((rel) => ({ rel, name: rel.slice(rel.lastIndexOf('/') + 1), isDir: true })),
      ...files.map((rel) => ({ rel, name: rel.slice(rel.lastIndexOf('/') + 1), isDir: false }))
    ]
    const entries = query ? candidates.filter((entry) => matchName(entry.name, query)) : candidates
    if (this.currentFileQuery !== prefix + query || currentWorkingDirectory(this.agent) !== cwd) return
    if (entries.length === 0) {
      this.filePicker = undefined
      this.scheduleRender()
      return
    }
    this.filePicker = { baseDir, query: prefix + query, entries, selected: 0 }
    this.scheduleRender()
  }

  chooseFile() {
    const picker = this.filePicker
    const entry = picker?.entries[picker.selected]
    if (!entry) return
    if (picker.query !== this.currentFileQuery) return
    const atIndex = this.input.lastIndexOf('@', this.cursor - 1)
    const before = this.input.slice(0, atIndex)
    const after = this.input.slice(this.cursor)
    if (entry.isDir) {
      const target = entry.rel
      this.input = `${before}@${target}/${after}`
      this.cursor = atIndex + 1 + target.length + 1
      this.currentFileQuery = this.input.slice(atIndex + 1, this.cursor)
      void this.refreshFilePicker(target, '')
      return
    }
    this.input = `${before}@${entry.rel}${after}`
    this.cursor = atIndex + 1 + entry.rel.length
    this.closeFilePicker()
    this.updateMenu()
    this.scheduleRender()
  }

  goUpFilePicker() {
    const picker = this.filePicker
    if (!picker) return
    if (!picker.baseDir) {
      this.closeFilePicker()
      this.scheduleRender()
      return
    }
    const slash = picker.baseDir.lastIndexOf('/')
    const parent = slash === -1 ? '' : picker.baseDir.slice(0, slash)
    const atIndex = this.input.lastIndexOf('@', this.cursor - 1)
    const before = this.input.slice(0, atIndex)
    const after = this.input.slice(this.cursor)
    this.input = `${before}@${parent ? `${parent}/` : ''}${after}`
    this.cursor = atIndex + 1 + (parent ? parent.length + 1 : 0)
    this.currentFileQuery = this.input.slice(atIndex + 1, this.cursor)
    void this.refreshFilePicker(parent, '')
  }

  async expandFileReferences(text) {
    const refs = []
    const pattern = /@([^\s@]+)/g
    let match
    while ((match = pattern.exec(text)) !== null) {
      refs.push({ path: match[1], start: match.index, end: match.index + match[0].length })
    }
    if (refs.length === 0) return { text, missing: [] }
    const cwd = currentWorkingDirectory(this.agent)
    const workspaceRoot = await realpath(cwd).catch(() => resolve(cwd))
    const missing = []
    const parts = []
    let last = 0
    for (const ref of refs) {
      parts.push(text.slice(last, ref.start))
      try {
        const target = await realpath(resolve(cwd, ref.path))
        const targetRelative = relative(workspaceRoot, target)
        if (isAbsolute(targetRelative) || targetRelative === '..' || targetRelative.startsWith(`..${sep}`)) {
          throw new Error('file reference is outside the workspace')
        }
        const data = await readFile(target)
        if (data.includes(0)) {
          missing.push(ref.path)
          parts.push(`@${ref.path}`)
          last = ref.end
          continue
        }
        let value = data.toString('utf8')
        if (value.length > MAX_REF_BYTES) value = `${value.slice(0, MAX_REF_BYTES)}\n… (truncated)`
        const lang = EXT_LANG[extname(ref.path).slice(1).toLowerCase()] ?? ''
        parts.push(`@${ref.path}:\n<!-- dsh:file_ref_start:${ref.path} -->\n\`\`\`${lang}\n${value}\n\`\`\`\n<!-- dsh:file_ref_end:${ref.path} -->`)
      } catch {
        missing.push(ref.path)
        parts.push(`@${ref.path}`)
      }
      last = ref.end
    }
    parts.push(text.slice(last))
    return { text: parts.join(''), missing }
  }

  async trackImageRead(task) {
    this.imageReads.add(task)
    try {
      return await task
    } finally {
      this.imageReads.delete(task)
    }
  }

  async acceptImage(image) {
    const draft = this.pendingImages
    const agent = this.agent
    const stale = () => agent !== this.agent || draft !== this.pendingImages
    let data = image.data ? Buffer.from(image.data) : undefined
    let mediaType = image.mediaType || (data && data[0] === 0xff && data[1] === 0xd8 ? 'image/jpeg' : 'image/png')
    let filePath = image.filePath || image.path
    let dimensions = imageDimensions(data, mediaType)
    let width = dimensions?.width ?? image.width
    let height = dimensions?.height ?? image.height
    let didDownscale = false

    if (data && (width > MAX_SAFE_IMAGE_PIXELS || height > MAX_SAFE_IMAGE_PIXELS)) {
      try {
        const downscaled = await downscaleImageBuffer(data, mediaType, MAX_SAFE_IMAGE_PIXELS)
        if (stale()) return
        if (downscaled?.data && (downscaled.data.length !== data.length || downscaled.dimensions?.width !== dimensions?.width)) {
          data = downscaled.data
          mediaType = downscaled.mediaType || mediaType
          dimensions = downscaled.dimensions || imageDimensions(data, mediaType)
          width = dimensions?.width ?? width
          height = dimensions?.height ?? height
          didDownscale = true
        } else if (downscaled?.error) {
          this.log('error', `图片 (${width}×${height}) 超过 ${MAX_SAFE_IMAGE_PIXELS}px 限制，当前系统缺少图像缩放工具 (sips/magick)，请手动缩放后粘贴`, 'Cmd+V')
          this.scheduleRender()
          return
        }
      } catch {
        // preserve original data on downscaling error
      }
    }

    let bytes = data?.length ?? (image.data?.length ?? 0)
    const attachments = this.attachmentsService
    if (typeof attachments?.validateImage === 'function') {
      const candidate = {
        ...image,
        data,
        mediaType,
        width: dimensions?.width ?? image.width,
        height: dimensions?.height ?? image.height,
        bytes
      }
      try {
        await attachments.validateImage(candidate)
      } catch (error) {
        if (stale()) return
        const msg = error instanceof Error ? error.message : String(error)
        if (/pixel limit|exceeds.*pixel|dimension/i.test(msg) && data) {
          try {
            const fallback = await downscaleImageBuffer(data, mediaType, 1568)
            if (stale()) return
            if (fallback?.data && (fallback.data.length !== data.length || fallback.dimensions?.width !== dimensions?.width)) {
              data = fallback.data
              mediaType = fallback.mediaType || mediaType
              dimensions = fallback.dimensions || imageDimensions(data, mediaType)
              width = dimensions?.width ?? width
              height = dimensions?.height ?? height
              bytes = data.length
              didDownscale = true
              candidate.data = data
              candidate.mediaType = mediaType
              candidate.bytes = bytes
              candidate.width = width
              candidate.height = height
              await attachments.validateImage(candidate)
            } else {
              throw error
            }
          } catch (retryError) {
            if (stale()) return
            this.log('error', retryError instanceof Error ? retryError.message : String(retryError), 'Cmd+V')
            this.scheduleRender()
            return
          }
        } else {
          this.log('error', msg, 'Cmd+V')
          this.scheduleRender()
          return
        }
      }
    }

    const base64 = didDownscale
      ? (data ? data.toString('base64') : undefined)
      : (typeof image.base64 === 'string' ? image.base64 : (data ? data.toString('base64') : undefined))
    const effectiveFilePath = didDownscale ? undefined : filePath
    const effectiveWidth = dimensions?.width ?? image.width
    const effectiveHeight = dimensions?.height ?? image.height

    if (stale()) return
    draft.push({
      data,
      base64,
      name: image.name || 'clipboard.png',
      bytes,
      mediaType,
      width: effectiveWidth,
      height: effectiveHeight,
      filePath: effectiveFilePath,
      path: effectiveFilePath
    })
    this.scheduleRender()
  }

  tryPasteClipboardImage() {
    return this.trackImageRead(this.readClipboardImage())
  }

  async readClipboardImage() {
    const draft = this.pendingImages
    this.lastClipboardImagePasteError = undefined
    if (process.platform !== 'darwin') {
      this.lastClipboardImagePasteError = 'system clipboard image paste is currently supported on macOS only'
      return false
    }
    try {
      const script = `
        set imageData to missing value
        set imageExtension to ""
        try
          set pngData to the clipboard as «class PNGf»
          set imageData to pngData
          set imageExtension to ".png"
        on error
          try
            set tiffData to the clipboard as «class TIFF»
            set imageData to tiffData
            set imageExtension to ".tiff"
          on error
            set imageData to missing value
          end try
        end try
        if imageExtension is "" then return ""
        set filePath to POSIX path of (path to temporary items as text) & "dsh-clipboard-" & ((random number from 10000 to 99999) as text) & imageExtension
        set fileRef to open for access (POSIX file filePath) with write permission
        set eof fileRef to 0
        write imageData to fileRef
        close access fileRef
        return filePath
      `
      const { execFile } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const execFileAsync = promisify(execFile)
      const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 3000 })
      const filePath = stdout.trim()
      if (filePath && /\.png$|\.tiff?$/i.test(filePath)) {
        const { readFile, unlink } = await import('node:fs/promises')
        let readablePath = filePath
        const isTiff = /\.tiff?$/i.test(filePath)
        const convertedPath = isTiff ? join(tmpdir(), `dsh-clipboard-${randomUUID()}.png`) : undefined
        try {
          if (convertedPath) {
            await execFileAsync('sips', ['-s', 'format', 'png', filePath, '--out', convertedPath], { timeout: 5000 })
            readablePath = convertedPath
          }
          let data = await readFile(readablePath)
          const dims = pngDimensions(data)
          if (dims && (dims.width > MAX_SAFE_IMAGE_PIXELS || dims.height > MAX_SAFE_IMAGE_PIXELS)) {
            try {
              await execFileAsync('sips', ['-Z', String(MAX_SAFE_IMAGE_PIXELS), readablePath], { timeout: 5000 })
              data = await readFile(readablePath)
            } catch {
              // retain original data; acceptImage will validate and report a precise error if needed
            }
          }
          if (draft !== this.pendingImages) return false
          if (data && data.length > 0) {
            await this.acceptImage({
              data,
              mediaType: 'image/png',
              name: 'clipboard.png'
            })
            return true
          }
          this.lastClipboardImagePasteError = 'clipboard image data was empty'
        } finally {
          await unlink(filePath).catch(() => {})
          if (convertedPath) await unlink(convertedPath).catch(() => {})
        }
      } else {
        this.lastClipboardImagePasteError = 'no PNG or TIFF image found in the system clipboard'
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.lastClipboardImagePasteError = /timed out|ETIMEDOUT/i.test(message)
        ? 'system clipboard image read timed out; copy the image again and retry'
        : 'unable to read system clipboard image; copy the image again or try /paste'
    }
    return false
  }

  appendLocalLogEntry(entry) {
    if (!Array.isArray(this.localLog)) this.localLog = []
    this.localEventCounter = (this.localEventCounter || 0) + 1
    const localId = this.localEventCounter
    const baseSeq = entry.seq ?? this.agent?.session?.seq ?? 0
    const localEntry = {
      ...entry,
      localId,
      localKey: entry.localKey || `local-${entry.type || entry.kind || 'log'}-${localId}`,
      seq: baseSeq,
      time: entry.time || Date.now()
    }
    this.localLog.push(localEntry)
    if (this.localLog.length > 200) this.localLog.shift()
    return localEntry
  }

  appendLocalOutput(data, lines = []) {
    this.appendLocalLogEntry({
      type: 'local/log',
      seq: this.agent?.session?.seq ?? 0,
      time: Date.now(),
      data
    })
    this.commitToScrollback(lines)
  }

  log(kind, text, command, options = {}) {
    const level = options.level ?? (kind === 'error' ? 'err' : kind === 'ok' ? 'ok' : undefined)
    const entry = this.appendLocalLogEntry({ kind, level, text, command, ...options, seq: this.agent?.session?.seq ?? 0, time: Date.now() })
    const lines = this.formatLogEntry(entry)
    this.commitToScrollback(lines)
  }

  installBrowserMcpDiagnostics() {
    const logger = this.ctx.logger
    if (this.browserMcpDiagnosticsInstalled || typeof logger?.exporter !== 'function') return
    this.browserMcpDiagnosticsInstalled = true
    let unavailable = false
    const exporter = {
      levels: { default: 2 },
      export: (record) => {
        const text = (record.args ?? []).filter((arg) => typeof arg === 'string').join(' ')
        if (!text.startsWith('mcp-client(chrome_devtools):')) return
        if (record.type === 'info' && text.includes('reconnected and re-synced tools')) {
          if (unavailable) this.log('ok', '浏览器 MCP 已重新连接', '/mcp')
          unavailable = false
        } else if ((record.type === 'warn' || record.type === 'error') && !unavailable) {
          unavailable = true
          const detail = text.slice('mcp-client(chrome_devtools):'.length).trim()
          this.log('error', `浏览器 MCP 暂不可用：${truncateWidth(safe(detail), 240)}`, '/mcp')
        }
      }
    }
    const buffered = [...(logger.buffer ?? [])]
    this.disposers.push(logger.exporter(exporter))
    for (const record of buffered) exporter.export(record)
  }

  isExternalMcpOutput(text) {
    return /chrome-devtools-mcp exposes content|avoid sharing sensitive or personal information|^\[chrome-devtools-mcp\]/im.test(String(text ?? ''))
  }

  routeExternalOutput(text) {
    if (!this.terminalOpen || this.lastFooterHeight <= 0 || this.routingExternalOutput) return false
    const columns = Math.max(60, process.stdout.columns || 100)
    const externalLines = this.formatExternalStderr(text, columns)
    if (externalLines.length === 0) return false
    this.routingExternalOutput = true
    try {
      this.commitToScrollback([...externalLines, ''])
    } finally {
      this.routingExternalOutput = false
    }
    return true
  }

  formatExternalStderr(text, columns = Math.max(60, process.stdout.columns || 100)) {
    return safe(text)
      .replace(/\r/g, '')
      .split('\n')
      .filter((line, index, lines) => line || index < lines.length - 1)
      .flatMap((line) => wrap(line, Math.max(24, columns - 4)))
      .map((line) => `${ANSI.dim}│ ${line}${ANSI.reset}`)
  }

  formatLogEntry(entry) {
    const lines = []
    if (entry.command) {
      const isExitLine = /^exit /.test(entry.command)
      const isSlashCmd = entry.command.startsWith('/')
      if (isExitLine) {
        // Output block: render command output cleanly
        const exitCode = parseInt(entry.command.replace('exit ', ''), 10)
        const ok = exitCode === 0
        const outputText = safe(String(entry.text ?? '')).trimEnd()
        if (outputText) {
          const outputLines = outputText.split('\n')
          for (const [i, line] of outputLines.entries()) {
            const prefix = i === 0 ? `  ${ANSI.dim}└${ANSI.reset} ` : `    `
            lines.push(`${prefix}${ok ? ANSI.answer : ANSI.coral}${line}${ANSI.reset}`)
          }
        }
        if (!ok) {
          lines.push(`  ${ANSI.coral}↳ exit ${exitCode}${ANSI.reset}`)
        }
        lines.push('')
      } else if (isSlashCmd) {
        // Slash command: "❯ /cmd", Claude Code style
        lines.push('')
        lines.push(`${ANSI.blue}${ANSI.bold}❯ ${entry.command}${ANSI.reset}`)
        if (entry.structured === 'status' && entry.text) {
          lines.push(...renderStatusPanelRows(entry.text, Math.max(20, (process.stdout.columns || 80) - 2), ANSI).rows)
        } else if (entry.text) {
          const isError = entry.kind === 'error'
          const prefix = isError ? `${ANSI.coral}✗${ANSI.reset}` : `${ANSI.blueSoft}·${ANSI.reset}`
          for (const line of String(entry.text).split('\n')) {
            lines.push(`  ${prefix} ${safe(line)}`)
          }
        }
        lines.push('')
      } else {
        // Shell command: "! <cmd>", Claude Code style
        lines.push('')
        const cmdLine = entry.command === '!'
          ? safe(String(entry.text ?? '').replace(/^\$\s*/, ''))
          : safe(entry.command)
        lines.push(`${ANSI.bash}${ANSI.bold}! ${cmdLine}${ANSI.reset}`)
        if (entry.command !== '!' && entry.text) {
          for (const line of String(entry.text).split('\n')) {
            lines.push(`${ANSI.dim}  ${safe(line)}${ANSI.reset}`)
          }
        }
      }
    } else {
      const color = entry.kind === 'error' ? ANSI.coral : entry.kind === 'denied' ? ANSI.dim : ANSI.blue
      const marker = entry.kind === 'error' ? '✗' : entry.kind === 'ok' ? '·' : '∅'
      for (const [index, line] of String(entry.text ?? '').split('\n').entries()) {
        lines.push(`${color}${index === 0 ? marker : ' '} ${safe(line)}${ANSI.reset}`)
      }
      lines.push('')
    }
    return lines
  }

  installQuestionHandler() {
    this.questionHandlerDispose?.()
    const service = this.userQuestions
    const owner = this.agent
    let listening = true
    const accepts = (request) => listening && owner && this.agent === owner && (!request.agent || request.agent === owner)
    const dispose = typeof service?.registerProvider === 'function'
      ? service.registerProvider({
        ask: (request) => accepts(request)
          ? this.openQuestion(request)
          : Promise.reject(new Error('user cancelled the question'))
      })
      : this.ctx?.on?.('user-questions/request', (request, next) => accepts(request) ? this.openQuestion(request) : next())
    this.questionHandlerDispose = () => {
      listening = false
      dispose?.()
    }
  }

  openQuestion(request) {
    const signal = request?.signal
    const expired = () => request.timeout && signal?.reason?.code === 'ASK_TIMED_OUT'
    const abortError = () => expired() ? signal.reason : new Error('user cancelled the question')
    if (signal?.aborted) return Promise.reject(abortError())
    const questions = Array.isArray(request?.questions) ? request.questions.filter(Boolean) : []
    if (questions.length === 0) return Promise.reject(new Error('ask_user_question returned no questions'))
    if (this.questionPanel) this.finishQuestion(new Error('a previous question was replaced'))
    return new Promise((resolve, reject) => {
      const panel = {
        questions,
        index: 0,
        selected: 0,
        selectedOptions: new Set(),
        answers: [],
        customs: [],
        customModes: [],
        customEditing: (questions[0]?.options?.length ?? 0) === 0,
        resolve,
        reject,
        abortCleanup: undefined
      }
      panel.agent = this.agent
      panel.draft = {
        input: this.input, cursor: this.cursor, selection: this.selection,
        pastedTexts: this.pastedTexts, pastedTextCounter: this.pastedTextCounter,
        pasteFolded: this.pasteFolded, menu: this.menu
      }
      this.questionPanel = panel
      this.selection = this.pastedTexts = this.pasteFolded = this.menu = undefined
      this.pastedTextCounter = 0
      this.input = ''
      this.cursor = 0
      if (signal) {
        const onAbort = () => {
          if (this.questionPanel !== panel) return
          this.finishQuestion(abortError())
          if (expired()) this.log('error', 'Question timed out.')
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        panel.abortCleanup = () => signal.removeEventListener('abort', onAbort)
      }
      this.scheduleRender()
      if (request.timeout) void this.observeQuestionTimeout(panel, request)
    })
  }

  async observeQuestionTimeout(panel, request) {
    const service = this.userQuestions
    const agent = request.agent ?? this.agent
    if (!agent || typeof service?.watchTimeout !== 'function') return

    const observer = new AbortController()
    let timer
    panel.timeoutCleanup = () => {
      clearInterval(timer)
      observer.abort()
    }
    try {
      for await (const event of service.watchTimeout(agent, request.timeout.id, observer.signal)) {
        if (this.questionPanel !== panel) break
        clearInterval(timer)
        if (event.held) {
          panel.timeoutSeconds = undefined
          this.scheduleRender()
          continue
        }
        const deadline = performance.now() + event.remainingMs
        const update = () => {
          if (this.questionPanel !== panel) return
          const seconds = Math.max(0, Math.ceil((deadline - performance.now()) / 1000))
          if (seconds === panel.timeoutSeconds) return
          panel.timeoutSeconds = seconds
          this.scheduleRender()
          if (seconds === 0) clearInterval(timer)
        }
        timer = setInterval(update, 200)
        timer.unref?.()
        update()
      }
    } catch {
      // The Host still owns expiry and will close the panel via request.signal.
    }
  }

  finishQuestion(error, answer) {
    const panel = this.questionPanel
    if (!panel) return
    this.questionPanel = undefined
    this.input = ''
    this.cursor = 0
    if (panel.agent === this.agent && panel.draft) Object.assign(this, panel.draft)
    panel.abortCleanup?.()
    panel.timeoutCleanup?.()
    if (error) panel.reject(error)
    else panel.resolve(answer)
    this.scheduleRender()
  }

  currentQuestion() {
    return this.questionPanel?.questions[this.questionPanel.index]
  }

  restoreCurrentQuestionAnswer() {
    const panel = this.questionPanel
    const question = this.currentQuestion()
    if (!panel) return
    panel.customs ??= []
    panel.customModes ??= []
    if (!question) {
      panel.selected = 0
      panel.selectedOptions = new Set()
      panel.customEditing = false
      this.input = ''
      this.cursor = 0
      return
    }
    const options = Array.isArray(question.options) ? question.options : []
    const answer = panel.answers[panel.index]
    const selected = Array.isArray(answer?.selected) ? answer.selected : []
    const selectedOptions = new Set()
    for (const value of selected) {
      const index = options.findIndex((option) => {
        const label = typeof option === 'string' ? option : option?.label ?? option?.value ?? option?.text
        return String(label ?? '') === String(value)
      })
      if (index >= 0) selectedOptions.add(index)
    }
    panel.selectedOptions = selectedOptions
    panel.customs[panel.index] = answer?.custom ?? panel.customs[panel.index] ?? ''
    panel.customEditing = panel.customModes[panel.index] ?? options.length === 0
    panel.selected = panel.customEditing && options.length > 0
      ? options.length
      : [...selectedOptions][0] ?? 0
    this.input = panel.customEditing ? (panel.customs[panel.index] ?? '') : ''
    this.cursor = this.input.length
  }

  enterCustomQuestionInput() {
    const panel = this.questionPanel
    const question = this.currentQuestion()
    if (!panel || !question) return
    const options = Array.isArray(question.options) ? question.options : []
    if (!panel.customEditing) {
      panel.customs ??= []
      panel.customModes ??= []
      panel.customEditing = true
      panel.customModes[panel.index] = true
      this.input = panel.customs[panel.index] ?? ''
      this.cursor = this.input.length
    }
    panel.selected = options.length
    this.scheduleRender()
  }

  insertQuestionText(text) {
    const panel = this.questionPanel
    if (!panel || !panel.customEditing) return
    const value = String(text ?? '')
    const cursor = alignCodePoint(this.input, this.cursor, -1)
    this.input = `${this.input.slice(0, cursor)}${value}${this.input.slice(cursor)}`
    this.cursor = cursor + value.length
    panel.customs[panel.index] = this.input
    this.scheduleRender()
  }

  eraseQuestionText() {
    const panel = this.questionPanel
    if (!panel || !panel.customEditing || this.cursor <= 0) return
    const cursor = alignCodePoint(this.input, this.cursor, -1)
    const start = alignCodePoint(this.input, Math.max(0, cursor - 1), -1)
    this.input = `${this.input.slice(0, start)}${this.input.slice(cursor)}`
    this.cursor = start
    panel.customs[panel.index] = this.input
    this.scheduleRender()
  }

  toggleQuestionOption(index) {
    const panel = this.questionPanel
    const question = this.currentQuestion()
    if (!panel || !question || !Array.isArray(question.options) || !question.options[index]) return
    panel.selected = index
    const isMulti = !!(question.multiSelect || question.multi_select)
    if (isMulti) {
      if (panel.selectedOptions.has(index)) panel.selectedOptions.delete(index)
      else panel.selectedOptions.add(index)
    } else {
      panel.selectedOptions = new Set([index])
    }
    this.scheduleRender()
  }

  saveCurrentQuestionAnswer() {
    const panel = this.questionPanel
    if (!panel) return
    const question = this.currentQuestion()
    if (!question) return
    panel.customs ??= []
    const options = Array.isArray(question.options) ? question.options : []
    if (options.length > 0 && panel.selectedOptions.size === 0 && !question.multiSelect && !question.multi_select) {
      panel.selectedOptions.add(panel.selected)
    }
    const selected = [...panel.selectedOptions]
      .sort((a, b) => a - b)
      .map((index) => {
        const opt = options[index]
        if (typeof opt === 'string') return opt
        return String(opt?.label ?? opt?.value ?? opt?.text ?? '')
      })
      .filter(Boolean)
    const custom = panel.customEditing ? this.input : ''
    panel.customs[panel.index] = custom ?? ''
    const hasCustom = typeof custom === 'string' && custom.trim().length > 0
    const answerSelected = hasCustom && !question.multiSelect && !question.multi_select ? [] : selected
    panel.answers[panel.index] = {
      id: String(question.id ?? `question-${panel.index + 1}`),
      selected: answerSelected,
      ...(hasCustom ? { custom } : {})
    }
  }

  answerQuestion() {
    const panel = this.questionPanel
    if (!panel) return
    this.saveCurrentQuestionAnswer()
    if (panel.questions.length === 1) {
      this.finishQuestion(undefined, { answers: panel.answers.filter(Boolean) })
      return
    }
    const totalTabs = panel.questions.length + 1
    if (panel.index + 1 < totalTabs) {
      panel.index += 1
      this.restoreCurrentQuestionAnswer()
      this.scheduleRender()
      return
    }
    this.finishQuestion(undefined, { answers: panel.answers.filter(Boolean) })
  }

  scrollPlanReview(delta, page = false) {
    const panel = this.questionPanel
    if (!panel || this.currentQuestion()?.intent?.kind !== 'plan-review') return false
    const step = page ? Math.max(1, (panel.planPageSize ?? 1) - 1) : 1
    panel.planOffset = Math.max(0, (panel.planOffset ?? 0) + delta * step)
    this.scheduleRender(true)
    return true
  }

  handleQuestionToken(value) {
    const panel = this.questionPanel
    if (!panel) return
    const isConfirmTab = panel.index >= panel.questions.length
    const totalTabs = panel.questions.length + 1
    const question = this.currentQuestion()
    const options = Array.isArray(question?.options) ? question.options : []

    if (value === '\x1b' || value === '\x03') {
      this.finishQuestion(new Error('user cancelled the question'))
      this.active = false
      this.streaming = { text: '', reasoning: '', tool: undefined }
      this.streamBuffer = ''
      this.reasoningAt = undefined
      this.message = ''
      if (this.animationTimer) {
        clearInterval(this.animationTimer)
        this.animationTimer = undefined
      }
      if (this.agent?.status === 'running') {
        this.agent.cancel({ kind: 'user' })
      }
      this.scheduleRender()
      return
    }

    if (question?.intent?.kind === 'plan-review' && !panel.customEditing && value === 'v') {
      panel.planRaw = !panel.planRaw
      panel.planOffset = 0
      this.scheduleRender()
      return
    }

    if (!isConfirmTab && panel.customEditing) {
      if (value === '\r') {
        this.answerQuestion()
        return
      }
      if (value === '\x1b\r' || value === '\n' || value === '\x1b[13;2u' || value === '\x1b[27;2;13~') {
        this.insertQuestionText('\n')
        return
      }
      if (value === '\x7f' || value === '\x08') {
        this.eraseQuestionText()
        return
      }
      if (value === '\x1b[D' || value === '\x1bOD') {
        this.cursor = alignCodePoint(this.input, Math.max(0, this.cursor - 1), -1)
        this.scheduleRender()
        return
      }
      if (value === '\x1b[C' || value === '\x1bOC') {
        this.cursor = alignCodePoint(this.input, Math.min(this.input.length, this.cursor + 1), 1)
        this.scheduleRender()
        return
      }
      if ((value === '\x1b[A' || value === '\x1bOA') && options.length > 0) {
        panel.customs[panel.index] = this.input
        panel.customEditing = false
        panel.customModes[panel.index] = false
        panel.selected = options.length - 1
        this.input = ''
        this.cursor = 0
        this.scheduleRender()
        return
      }
      if (value === '\t') {
        this.saveCurrentQuestionAnswer()
        panel.index = (panel.index + 1) % totalTabs
        this.restoreCurrentQuestionAnswer()
        this.scheduleRender()
        return
      }
      if (value.length > 0 && !/[\p{Cc}\p{Cs}]/u.test(value)) {
        this.insertQuestionText(value)
        return
      }
    }

    if (isConfirmTab) {
      const isUp = value === '\x1b[A' || value === '\x1bOA' || value === 'k'
      const isDown = value === '\x1b[B' || value === '\x1bOB' || value === 'j'
      if (isUp) {
        panel.selected = 0
        this.scheduleRender()
        return
      }
      if (isDown) {
        panel.selected = 1
        this.scheduleRender()
        return
      }

      const answer = value.trim().toLowerCase()
      if (answer === '1' || answer === 'y') {
        this.finishQuestion(undefined, { answers: panel.answers.filter(Boolean) })
        return
      }
      if (answer === '2' || answer === 'n' || value === '\x1b' || value === '\x03') {
        this.finishQuestion(new Error('user cancelled the question'))
        this.active = false
        this.streaming = { text: '', reasoning: '', tool: undefined }
        this.streamBuffer = ''
        this.reasoningAt = undefined
        this.message = ''
        if (this.animationTimer) {
          clearInterval(this.animationTimer)
          this.animationTimer = undefined
        }
        if (this.agent?.status === 'running') {
          this.agent.cancel({ kind: 'user' })
        }
        this.scheduleRender()
        return
      }

      if (value === '\r' || value === ' ') {
        if (panel.selected === 1) {
          this.finishQuestion(new Error('user cancelled the question'))
          this.active = false
          this.streaming = { text: '', reasoning: '', tool: undefined }
          this.streamBuffer = ''
          this.reasoningAt = undefined
          this.message = ''
          if (this.animationTimer) {
            clearInterval(this.animationTimer)
            this.animationTimer = undefined
          }
          if (this.agent?.status === 'running') {
            this.agent.cancel({ kind: 'user' })
          }
          this.scheduleRender()
          return
        }
        this.finishQuestion(undefined, { answers: panel.answers.filter(Boolean) })
        return
      }
      if (value === '\t' || value === 'l' || value === '\x1b[C' || value === '\x1bOC') {
        panel.index = 0
        panel.selected = 0
        this.restoreCurrentQuestionAnswer()
        this.scheduleRender()
        return
      }
      if (value === '\x1b[Z' || value === 'h' || value === '\x1b[D' || value === '\x1bOD') {
        panel.index = panel.questions.length - 1
        panel.selected = 0
        this.restoreCurrentQuestionAnswer()
        this.scheduleRender()
        return
      }
      return
    }

    if (value === '\r') {
      if (panel.selected === options.length) {
        this.enterCustomQuestionInput()
        return
      }
      const isMulti = !!(question?.multiSelect || question?.multi_select)
      if (!isMulti) {
        panel.selectedOptions = new Set([panel.selected])
      }
      this.answerQuestion()
      return
    }
    if (value === '\t' || value === '\x1b[C' || value === '\x1bOC') {
      this.saveCurrentQuestionAnswer()
      panel.index = (panel.index + 1) % totalTabs
      this.restoreCurrentQuestionAnswer()
      this.scheduleRender()
      return
    }
    if (value === '\x1b[Z' || value === '\x1b[D' || value === '\x1bOD') {
      this.saveCurrentQuestionAnswer()
      panel.index = (panel.index - 1 + totalTabs) % totalTabs
      this.restoreCurrentQuestionAnswer()
      this.scheduleRender()
      return
    }
    if (value === ' ') {
      if (panel.selected === options.length) {
        this.enterCustomQuestionInput()
        return
      }
      this.toggleQuestionOption(panel.selected)
      return
    }
    const choiceCount = options.length + 1
    if (value === 'j') {
      panel.selected = (panel.selected + 1) % choiceCount
      this.scheduleRender()
      return
    }
    if (value === 'k') {
      panel.selected = (panel.selected - 1 + choiceCount) % choiceCount
      this.scheduleRender()
      return
    }
    if ((value === 'h' || value === 'l')) {
      this.saveCurrentQuestionAnswer()
      const delta = value === 'h' ? -1 : 1
      panel.index = (panel.index + delta + totalTabs) % totalTabs
      this.restoreCurrentQuestionAnswer()
      this.scheduleRender()
      return
    }
    if (value.startsWith('\x1b[') || value.startsWith('\x1bO')) {
      this.onEscapeSequence(value)
      return
    }
    if (/^[1-9]$/.test(value)) {
      const idx = Number(value) - 1
      if (idx < options.length) {
        const isMulti = !!(question?.multiSelect || question?.multi_select)
        if (isMulti) {
          this.toggleQuestionOption(idx)
        } else {
          panel.selected = idx
          panel.selectedOptions = new Set([idx])
          this.answerQuestion()
        }
      }
    }
  }

  showRecap() {
    handleRecap(this)
  }

  showStatus() {
    handleStatus(this)
  }

  cyclePermission() {
    if (!this.agent) return
    const service = this.ctx.permissionPresets
    try {
      const names = service?.names ?? []
      if (names.length === 0) return
      const current = currentPermissionPreset(service, this.agent.session) ?? this.permissionName
      // Known presets rotate in safety order; anything the profile adds rotates
      // last so an unrecognized name can never shift the fixed cycle.
      const ordered = [
        ...PERMISSION_ROTATION_ORDER.filter((name) => names.includes(name)),
        ...names.filter((name) => !PERMISSION_ROTATION_ORDER.includes(name))
      ]
      const index = ordered.indexOf(current)
      const next = index === -1 ? ordered[0] : ordered[(index + 1) % ordered.length]
      if (typeof service.set !== 'function') throw new Error('permission presets service unavailable')
      service.set(this.agent.session, next)
      const events = sessionEvents(this.agent.session)
      this.permissionName = permissionFromEvents(events, currentPermissionPreset(service, this.agent.session))
      this.log('ok', `permission mode · ${this.permissionName}`, 'Shift+Tab')
    } catch (error) {
      this.log('error', `failed to set permission mode: ${error instanceof Error ? error.message : String(error)}`, 'Shift+Tab')
    }
    this.scheduleRender()
  }

  submit() {
    if (!this.agent) return
    if (this.imageReads?.size) {
      this.log('ok', '图片处理中，草稿已保留。请在图片加载完成后再次按 Enter。', 'paste')
      this.scheduleRender()
      return
    }
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    if (this.compacting || this.autoCompactTimer) {
      this.log('ok', 'Context is being compacted, please wait…', '/compact')
      return
    }
    if (this.picker) {
      void this.resumeSelected()
      return
    }
    if (this.menu && this.menu.items.length > 0) {
      const selected = this.menu.items[this.menu.selected]
      if (selected) {
        this.menu = undefined
        if (selected.kind === 'skill') {
          this.input = `/${selected.name} `
          this.cursor = this.input.length
          this.scheduleRender()
          return
        }
        const images = this.pendingImages.slice()
        this.pendingImages = []
        this.input = ''
        this.cursor = 0
        void this.runCommand(`/${selected.name}`, images)
        return
      }
    }
    let raw = this.input
    if (this.pastedTexts && this.pastedTexts.size > 0) {
      for (const [tag, item] of this.pastedTexts.entries()) {
        if (!raw.includes(tag)) {
          const corruptedRegex = new RegExp(`\\[Pasted text #${item.id}[^\\]]*\\]?`, 'i')
          if (corruptedRegex.test(raw)) {
            this.log?.('error', `检测到损坏的粘贴占位符 (ID #${item.id})，已拒绝提交以防原文丢失。`, 'Submit')
            this.scheduleRender?.()
            return
          }
        }
      }
      for (const [tag, item] of this.pastedTexts.entries()) {
        if (raw.includes(tag)) {
          raw = raw.replaceAll(tag, () => item.text)
        }
      }
      this.pastedTexts.clear()
      this.pastedTextCounter = 0
    }
    const prompt = raw.trim()
    const images = this.pendingImages.slice()
    if (!prompt && images.length === 0) return
    this.history.push(raw)
    this.appendHistory(raw)
    this.touchMru(this.agent.session.id)
    this.history = this.history.slice(-200)
    this.historyIndex = -1
    this.input = ''
    this.cursor = 0
    this.pasteFolded = undefined
    this.help = false
    this.menu = undefined
    this.pendingImages = []

    if (prompt.startsWith('!') && !prompt.startsWith('!!')) {
      this.appendShellHistory?.(prompt.slice(1).trim())
      if (images.length > 0) this.pendingImages = [...images, ...this.pendingImages]
      this.runBash(prompt.slice(1).trim())
      return
    }
    if (prompt.startsWith('/') && !prompt.startsWith('//')) {
      const firstLine = prompt.split('\n')[0].trim()
      const firstWord = firstLine.split(/\s+/)[0]
      const name = firstWord.slice(1).toLowerCase()
      const isCommand = Boolean(
        LOCAL_COMMANDS.some((entry) => entry.name === name) ||
        this.ctx.commands?.find(this.agent, name)
      )
      const isSkill = this.skills.some((skill) => skill.name === name && skill.enabled !== false)
      if (isSkill && !isCommand) {
        const queuedSubmission = this.trackQueuedSubmission(raw, images)
        this.message = 'queued'
        this.scheduleRender()
        void this.submitUserMessage(prompt, [], images, queuedSubmission)
        return
      }
      if (!isCommand) {
        const queuedSubmission = this.trackQueuedSubmission(raw, images)
        this.message = 'queued'
        this.scheduleRender()
        void this.submitUserMessage(prompt, [], images, queuedSubmission)
        return
      }
      void this.runCommand(prompt, images)
      return
    }
    const queuedSubmission = this.trackQueuedSubmission(raw, images)
    this.message = 'queued'
    this.scheduleRender()
    void this.submitUserMessage(prompt, [], images, queuedSubmission)
  }

  trackQueuedSubmission(draft, images = []) {
    if (this.agent?.status !== 'running') return undefined
    const submission = { draft, images: images.slice(), messageId: undefined, cancelled: false }
    this.queuedSubmissions.push(submission)
    return submission
  }

  queuedMessageEntries() {
    const drafts = this.queuedSubmissions ?? []
    const entries = []
    for (const [target, messages] of [['next-step', this.agent?.inbox?.nextStep], ['next-turn', this.agent?.inbox?.nextTurn]]) {
      for (const message of messages ?? []) {
        if (message.source?.kind !== 'user') continue
        const submission = drafts.find((draft) => draft.messageId === message.id && !draft.cancelled)
        entries.push({ key: message.id, target, message, submission, text: compactExpandedFileReferences(textOf(message.content)) })
      }
    }
    for (const submission of drafts) {
      if (!submission.messageId && !submission.cancelled) {
        entries.push({ key: submission, target: 'preparing', submission })
      }
    }
    return entries
  }

  openMessageQueue() {
    this.messageQueuePanel = { selectedKey: this.queuedMessageEntries()[0]?.key }
    this.scheduleRender()
  }

  steerQueuedMessage(entry = this.queuedMessageEntries().filter((item) => item.target !== 'next-step').at(-1)) {
    if (!entry || this.agent?.status !== 'running') {
      this.log('error', 'no queued message available to insert into the running turn', '/queue')
      return false
    }
    if (entry.target === 'next-step') return true
    if (entry.target === 'preparing') {
      entry.submission.target = 'next-step'
      this.message = 'will insert after attachments are ready'
      this.scheduleRender()
      return true
    }
    // Match Harness's queue action: move the complete identified message,
    // including attachments, rather than copying text into another delivery.
    if (!this.agent.inbox.nextTurn.some((message) => message.id === entry.message.id)) return false
    if (!this.agent.inbox.remove(entry.message.id)) return false
    try {
      this.agent.steer(entry.message)
    } catch (error) {
      this.agent.inbox.append('next-turn', entry.message)
      this.log('error', error instanceof Error ? error.message : String(error), '/queue')
      return false
    }
    this.message = 'message will be inserted at the next step'
    this.scheduleRender()
    return true
  }

  cancelQueuedMessage(entry) {
    if (!entry) return false
    if (entry.message && !this.agent?.inbox?.remove(entry.message.id)) return false
    if (entry.submission) entry.submission.cancelled = true
    this.queuedSubmissions = this.queuedSubmissions.filter((item) => item !== entry.submission)
    this.message = 'queued message cancelled'
    this.scheduleRender()
    return true
  }

  withdrawQueuedSubmission(submission = this.queuedSubmissions.at(-1)) {
    if (!submission) return false
    if (submission.messageId && !this.agent?.inbox?.remove?.(submission.messageId)) {
      this.queuedSubmissions = this.queuedSubmissions.filter((item) => item !== submission)
      return false
    }
    submission.cancelled = true
    this.queuedSubmissions = this.queuedSubmissions.filter((item) => item !== submission)
    this.input = this.input ? `${submission.draft}\n${this.input}` : submission.draft
    this.cursor = this.input.length
    this.pendingImages = [...submission.images, ...(this.pendingImages ?? [])]
    this.historyIndex = -1
    this.pasteFolded = undefined
    this.clearSelection()
    this.message = 'queued message returned to input'
    this.updateMenu()
    this.maybeOpenFilePicker()
    this.scheduleRender(true)
    return true
  }

  async submitUserMessage(prompt, content = [], images = [], queuedSubmission, source = 'user') {
    const sessionAgent = this.agent
    const previous = this.submissionTail
    const turn = Promise.withResolvers()
    this.submissionTail = turn.promise
    try {
      if (previous) await previous
      if (queuedSubmission?.cancelled || this.agent !== sessionAgent || this.stopPromise) return
      let text = prompt
      let missing = []
      try {
        // Shell commands and output are literal text, never user-selected files.
        if (source === 'user') {
          const expanded = await this.expandFileReferences(prompt)
          text = expanded.text
          missing = expanded.missing
        }
      } catch (error) {
        if (queuedSubmission?.cancelled || this.agent !== sessionAgent) return
        this.queuedSubmissions = (this.queuedSubmissions ?? []).filter((submission) => submission !== queuedSubmission)
        this.pendingImages = [...images, ...(this.pendingImages ?? [])]
        if (prompt) {
          this.input = this.input ? `${prompt}\n${this.input}` : prompt
        }
        this.cursor = this.input.length
        this.message = ''
        this.log('error', error instanceof Error ? error.message : String(error), 'expand')
        if (!this.active) this.scheduleAutoRecapTimer?.()
        this.scheduleRender()
        return
      }
      if (queuedSubmission?.cancelled) {
        if (!this.active) this.scheduleAutoRecapTimer?.()
        return
      }
      let persistedImages = []
      let supportsNativeVision = false
      if (images.length > 0 && this.agent === sessionAgent) {
        try {
          persistedImages = await this.persistImageDrafts(images)
          if (this.agent !== sessionAgent) return
        } catch (error) {
          if (queuedSubmission?.cancelled || this.agent !== sessionAgent) return
          this.queuedSubmissions = (this.queuedSubmissions ?? []).filter((submission) => submission !== queuedSubmission)
          this.pendingImages = [...images, ...(this.pendingImages ?? [])]
          if (prompt) {
            this.input = this.input
              ? `${prompt}\n${this.input}`
              : prompt
          }
          this.cursor = this.input.length
          this.message = ''
          this.log('error', error instanceof Error ? error.message : String(error), 'image attachment')
          if (!this.active) this.scheduleAutoRecapTimer?.()
          this.scheduleRender()
          return
        }

        const knownEntries = typeof this.getModelCatalog === 'function'
          ? await this.getModelCatalog()
          : (this.cachedModelEntries ?? [])
        const selectedModel = () => currentModelSelection(sessionAgent, this.activeModel) ?? this.ctx?.agentDefaultModel?.currentSelection?.()
        // Retry for a new route once. If it changes again, keep the durable
        // attachment and use the text notice, which is valid for either model.
        for (let attempt = 0; attempt < 2 && this.agent === sessionAgent && !queuedSubmission?.cancelled; attempt++) {
          const selection = selectedModel()
          const native = await resolveModelVisionSupport(this.llmService, selection, knownEntries)
          if (this.agent !== sessionAgent || queuedSubmission?.cancelled) break
          const current = selectedModel()
          if (current?.provider === selection?.provider && current?.model === selection?.model) {
            supportsNativeVision = native
            break
          }
        }
      }

      if (queuedSubmission?.cancelled) {
        if (!this.active) this.scheduleAutoRecapTimer?.()
        return
      }

      // Recover unsent text on a switch, but never transfer images to another session.
      if (this.agent !== sessionAgent) {
        if (images.length || source === 'shell') return
        this.queuedSubmissions = (this.queuedSubmissions ?? []).filter((submission) => submission !== queuedSubmission)
        if (prompt) {
          this.input = this.input ? `${prompt}\n${this.input}` : prompt
        }
        this.cursor = this.input.length
        this.message = ''
        this.log('error', 'session changed while sending; message not delivered', 'submit')
        this.scheduleRender()
        return
      }
      for (const path of missing) this.log('error', `@${path} not found`)
      if (supportsNativeVision) {
        for (const { ref } of persistedImages) content.push({ type: 'image', attachment: ref })
      }

      let fullText = text
      const priorBashContext = this.pendingBashContext
      // Inject any pending bash context (command + output) from prior ! executions
      if (this.pendingBashContext?.length) {
        const ctxBlock = this.pendingBashContext.map(({ command, output, exitCode }) => [
          `<bash_result command=${JSON.stringify(command)} exit_code="${exitCode ?? 'null'}">`,
          output,
          '</bash_result>'
        ].join('\n')).join('\n\n')
        fullText = fullText ? `${ctxBlock}\n\n${fullText}` : ctxBlock
        this.pendingBashContext = undefined
      }
      if (!supportsNativeVision && persistedImages.length > 0) {
        const configured = this.preferences?.visionProvider && this.preferences?.visionModel
        const imageInfo = persistedImages.map(({ ref }) => {
          const id = ref.attachmentId
          if (id) this.imageAttachments.set(id, ref)
          return imageAttachmentNotice(ref, configured)
        }).join('\n')
        fullText = fullText ? `${imageInfo}\n${fullText}` : imageInfo
      }
      if (fullText) content.push({ type: 'text', text: fullText })
      const message = userMessage(content)
      if (queuedSubmission) queuedSubmission.messageId = message.id
      if (this.agent?.status !== 'running') {
        this.streamBuffer = ''
        this.streamHeaderCommitted = false
        this.turnHeaderCommitted = false
      }
      this.clearAutoRecapTimer?.()
      try {
        if (this.agent?.followup) {
          if (queuedSubmission?.target === 'next-step' && this.agent.status === 'running') {
            await this.agent.steer(message)
          } else {
            await this.agent.followup(message)
          }
        }
      } catch (error) {
        if (this.agent !== sessionAgent) return
        this.queuedSubmissions = (this.queuedSubmissions ?? []).filter((submission) => submission !== queuedSubmission)
        this.pendingImages = [...images, ...(this.pendingImages ?? [])]
        this.pendingBashContext = priorBashContext
        if (prompt && source === 'user') {
          this.input = this.input ? `${prompt}\n${this.input}` : prompt
        }
        this.cursor = this.input.length
        this.message = ''
        if (!this.active) this.scheduleAutoRecapTimer?.()
        this.log('error', error instanceof Error ? error.message : String(error), 'followup')
      } finally {
        this.scheduleRender()
      }
    } finally {
      turn.resolve()
      if (this.submissionTail === turn.promise) this.submissionTail = undefined
    }
  }

  commandImages(images = []) {
    return images.map((image) => {
      const raw = image?.data
      const data = typeof image?.base64 === 'string'
        ? image.base64
        : raw && typeof raw !== 'string'
          ? Buffer.from(raw).toString('base64')
          : typeof raw === 'string'
            ? raw
            : ''
      if (!data) return undefined
      return {
        type: 'image',
        mediaType: image.mediaType || 'image/png',
        data,
        ...(image.name ? { name: image.name } : {})
      }
    }).filter(Boolean)
  }

  async materializeImageDraft(image) {
    if (image?.filePath || image?.path) return image.filePath || image.path
    const data = image?.data ?? (typeof image?.base64 === 'string' ? Buffer.from(image.base64, 'base64') : undefined)
    if (!data || data.length === 0) return undefined
    try {
      const attachDir = join(this.stateDir(), 'attachments')
      await mkdir(attachDir, { recursive: true })
      const filePath = join(attachDir, `image-${Date.now()}-${Math.floor(Math.random() * 1000)}.png`)
      await writeFile(filePath, data)
      return filePath
    } catch {
      return undefined
    }
  }

  async persistImageDrafts(images = []) {
    const attachments = this.attachmentsService
    if (!attachments) throw new Error('image attachments are not available in this profile')
    const inputs = images.map((image) => {
      const data = image?.data instanceof Uint8Array
        ? image.data
        : typeof image?.base64 === 'string'
          ? Buffer.from(image.base64, 'base64')
          : undefined
      if (!data || data.length === 0) throw new Error('image attachment data is missing')
      return {
        data,
        mediaType: image.mediaType || 'image/png',
        ...(image.name ? { name: image.name } : {})
      }
    })
    let refs
    if (typeof attachments.saveImages === 'function') {
      refs = await attachments.saveImages(inputs)
    } else if (typeof attachments.saveImage === 'function') {
      refs = []
      for (const input of inputs) refs.push(await attachments.saveImage(input))
    } else {
      throw new Error('image attachments are not available in this profile')
    }
    if (!Array.isArray(refs) || refs.length !== images.length) {
      throw new Error('image attachment storage returned an incomplete batch')
    }
    return images.map((draft, index) => {
      const ref = refs[index]
      if (Number.isInteger(ref?.width) && Number.isInteger(ref?.height) && Number.isInteger(ref?.bytes) && ref?.mediaType) {
        return { draft, ref }
      }
      const dimensions = draft.mediaType === 'image/png' ? pngDimensions(draft.data) : undefined
      if (!dimensions || !draft.data?.length) {
        throw new Error('image attachment metadata is unavailable for vision routing')
      }
      return {
        draft,
        ref: {
          attachmentId: ref?.attachmentId,
          mediaType: draft.mediaType,
          bytes: draft.data.length,
          ...dimensions,
          ...(draft.name ? { name: draft.name } : {})
        }
      }
    })
  }

  rememberImageAttachments(content = []) {
    for (const block of Array.isArray(content) ? content : []) {
      const attachment = block?.type === 'image' ? block.attachment : undefined
      if (attachment?.attachmentId) this.imageAttachments?.set(String(attachment.attachmentId), attachment)
      if (block?.type !== 'text' || typeof block.text !== 'string') continue
      for (const match of block.text.matchAll(IMAGE_ATTACHMENT_NOTICE)) {
        const [, attachmentId, mediaType, bytes, width, height] = match
        if (!mediaType.startsWith('image/')) continue
        this.imageAttachments?.set(attachmentId, {
          attachmentId,
          mediaType,
          bytes: Number(bytes),
          width: Number(width),
          height: Number(height)
        })
      }
    }
  }

  restoreImageAttachments(events = []) {
    this.imageAttachments?.clear()
    for (const event of events) {
      if (event.type === 'user/message') this.rememberImageAttachments(event.data?.content)
    }
  }

  async runCommand(line, images = []) {
    const namePart = line.trimStart().split(/\s+/)[0] ?? ''
    const commandName = namePart.replace(/^\/+/, '').toLowerCase()
    const local = LOCAL_COMMANDS.find((entry) => entry.name === commandName)
    const registry = this.ctx.commands
    const found = registry?.find(this.agent, commandName)
    const useRegistryCommand = commandName === 'plan' && Boolean(found)
    const useRegistryForImages = images.length > 0 && found?.input?.attachments === true
    if (local && !useRegistryCommand && !useRegistryForImages) {
      if (images.length > 0) {
        this.pendingImages = [...images, ...(this.pendingImages ?? [])]
        this.log('error', `/${commandName} does not accept image attachments`, `/${commandName}`)
        this.scheduleRender()
        return
      }
      this.handleLocalCommand(local.name, line)
      return
    }
    if (!found) {
      if (images.length > 0) this.pendingImages = [...images, ...(this.pendingImages ?? [])]
      this.log('error', `unknown command`, `/${commandName}`)
      this.scheduleRender()
      return
    }
    this.message = `running /${commandName}…`
    this.scheduleRender()
    const controller = new AbortController()
    const agent = this.agent
    this.commandControllers ??= new Set()
    this.commandControllers.add(controller)
    let restoreImages = false
    try {
      const encodedImages = this.commandImages(images)
      if (encodedImages.length !== images.length) restoreImages = true
      const execution = await registry.execute(this.agent, line, encodedImages, controller.signal)
      if (this.agent !== agent) return
      const result = execution?.result
      if (result?.kind === 'success') {
        this.log('ok', result.text ?? 'done', `/${commandName}`)
      } else if (result?.kind === 'error') {
        restoreImages = true
        this.log('error', result.text ?? 'failed', `/${commandName}`)
      } else {
        restoreImages = true
      }
    } catch (error) {
      restoreImages = true
      if (this.agent === agent) this.log('error', error instanceof Error ? error.message : String(error), `/${commandName}`)
    } finally {
      this.commandControllers.delete(controller)
      if (this.agent === agent) {
        if (restoreImages && images.length > 0) this.pendingImages = [...images, ...(this.pendingImages ?? [])]
        if (!this.commandControllers.size) this.message = ''
        this.scheduleRender()
      }
    }
  }

  handleLocalCommand(commandName, line = '') {
    return handleLocalCommand(this, commandName, line)
  }

  async reasoningVariants(provider, model) {
    return (await this.reasoningMetadata(provider, model)).entries
  }

  async reasoningMetadata(provider, model) {
    try {
      const info = await this.llmService?.resolveModelInfo?.(provider, model)
      if (!info) {
        return {
          entries: [],
          defaultEffort: undefined,
          capability: 'unavailable',
          error: 'model capability lookup returned no metadata'
        }
      }
      const efforts = info?.reasoning?.efforts
      if (Array.isArray(efforts) && efforts.length > 0) {
        return {
          entries: efforts.map((effort) => ({
            id: String(effort.id),
            label: String(effort.name ?? effort.id),
            desc: effort.description ?? ''
          })),
          defaultEffort: info?.reasoning?.defaultEffort
            ? String(info.reasoning.defaultEffort)
            : undefined,
          capability: 'selectable'
        }
      }
      return { entries: [], defaultEffort: undefined, capability: 'undeclared' }
    } catch (error) {
      return {
        entries: [],
        defaultEffort: undefined,
        capability: 'unavailable',
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  async openEffortPicker() {
    const agent = this.agent
    const operation = this.modelSelectionOperation
    const liveModel = currentModelSelection(agent, this.activeModel) ?? this.ctx.agentDefaultModel.currentSelection()
    const metadata = await this.reasoningMetadata(liveModel.provider, liveModel.model)
    if (this.agent !== agent || this.modelSelectionOperation !== operation) return
    const current = currentModelSelection(agent, this.activeModel) ?? this.ctx.agentDefaultModel.currentSelection()
    if (current.provider !== liveModel.provider || current.model !== liveModel.model) return
    const variants = metadata.entries
    if (variants.length === 0) {
      const identity = `${liveModel.provider}/${liveModel.model}`
      if (metadata.capability === 'unavailable') {
        this.log('error', `unable to resolve reasoning efforts for ${identity}: ${metadata.error}`, '/effort')
      } else {
        this.log('ok', `${identity} does not declare models[].reasoningEfforts; using the provider default`, '/effort')
      }
      return
    }
    const effort = typeof agent?.model?.current === 'function' ? current.reasoningEffort : this.reasoningEffort
    let sel = variants.findIndex((v) => v.id.toLowerCase() === (effort ?? metadata.defaultEffort ?? 'high').toLowerCase())
    if (sel === -1) sel = 0
    this.variantPicker = {
      provider: liveModel.provider,
      model: liveModel.model,
      entries: variants,
      selected: sel
    }
    this.scheduleRender()
  }

  openSettings() {
    this.settingsPicker = { selected: 0 }
    this.scheduleRender()
  }

  async cycleSetting(direction = 1) {
    if (!this.settingsPicker || !this.settingsScope) return
    const keys = SETTINGS_KEYS
    const key = keys[this.settingsPicker.selected]
    const current = this.preferences[key]
    let next
    if (key === 'theme') {
      const themes = Object.keys(THEMES)
      next = themes[(themes.indexOf(current) + direction + themes.length) % themes.length]
    } else if (key === 'statusline') {
      const modes = STATUSLINE_MODES
      const curIdx = Math.max(0, modes.indexOf(current ?? 'detailed'))
      next = modes[(curIdx + direction + modes.length) % modes.length]
    } else if (key === 'contextMode') {
      const modes = CONTEXT_DISPLAY_MODES
      const curIdx = Math.max(0, modes.indexOf(current ?? 'both'))
      next = modes[(curIdx + direction + modes.length) % modes.length]
    } else if (key === 'contextWarnAt') {
      const values = [50, 60, 70].filter((value) => value < (this.preferences.contextCriticalAt ?? 80))
      const hasPreset = values.length > 0
      const currentValue = Number.isInteger(current) ? current : undefined
      if (currentValue !== undefined && currentValue < (this.preferences.contextCriticalAt ?? 80) && !values.includes(currentValue)) values.push(currentValue)
      if (!hasPreset) values.push(Math.max(1, (this.preferences.contextCriticalAt ?? 80) - 1))
      values.sort((a, b) => a - b)
      const curIdx = Math.max(0, values.indexOf(currentValue ?? 60))
      next = values[(curIdx + direction + values.length) % values.length]
    } else if (key === 'contextCriticalAt') {
      const values = [75, 80, 90].filter((value) => value > (this.preferences.contextWarnAt ?? 60))
      const hasPreset = values.length > 0
      const currentValue = Number.isInteger(current) ? current : undefined
      if (currentValue !== undefined && currentValue > (this.preferences.contextWarnAt ?? 60) && !values.includes(currentValue)) values.push(currentValue)
      if (!hasPreset) values.push(100)
      values.sort((a, b) => a - b)
      const curIdx = Math.max(0, values.indexOf(currentValue ?? 80))
      next = values[(curIdx + direction + values.length) % values.length]
    } else {
      next = !current
    }
    try { await this.settingsScope.update({ [key]: next }); this.log('ok', `${key} · ${next}`, '/settings') }
    catch (error) { this.log('error', error instanceof Error ? error.message : String(error), '/settings') }
    this.scheduleRender()
  }

  async refreshEnvironmentSummary() {
    try {
      const [hooks, mcp] = await Promise.all([this.readHookConfig(), this.readMcpConfig(), this.refreshGitStatus()])
      this.hookCount = hooks.length
      this.mcpCount = mcp.length
    } catch {
      this.hookCount = 0
      this.mcpCount = 0
    }
    this.scheduleRender()
  }

  async refreshGitStatus({ force = false } = {}) {
    try {
      const cwd = currentWorkingDirectory(this.agent)
      if (force) invalidateGitCache(cwd)
      const next = await getGitStatus(cwd, { force })
      const currentCwd = currentWorkingDirectory(this.agent)
      if (currentCwd !== cwd) return
      this.gitStatus = next
      this.scheduleRender()
    } catch {
      this.gitStatus = { isGit: false, branch: '', dirty: false, ahead: 0, behind: 0 }
      this.scheduleRender()
    }
  }

  toolMayChangeWorkspace(name) {
    const normalized = String(name ?? '').toLowerCase()
    return /(?:edit|write|replace|patch|bash|shell|exec|command|run|delete|remove|move|rename|mkdir|touch)|^pwsh$/.test(normalized)
  }

  async showHooks() {
    try {
      const hooks = await this.readHookConfig()
      if (hooks.length === 0) {
        this.log('ok', 'no hook bridges in this profile patch — add @deepseek-ai/dsh-hooks-claude-code or dsh-hooks-codex', '/hooks')
        return
      }
      this.log('ok', `${hooks.length} hook bridge(s) configured · hooks run at harness interception points`, '/hooks')
      for (const hook of hooks) {
        this.log('ok', `${hook.bridge} · config ${hook.configpath ?? '(default)'}`)
      }
    } catch (error) {
      this.log('error', error instanceof Error ? error.message : String(error), '/hooks')
    }
  }

  async readHookConfig() {
    const argvIndex = process.argv.indexOf('--profile')
    const profile = argvIndex !== -1 ? process.argv[argvIndex + 1] : 'web'
    const home = process.env.DSH_HOME
    const candidates = [
      home ? join(home, 'profiles', profile, 'cordis.patch.yml') : undefined,
      join(homedir(), '.dsh', 'profiles', profile, 'cordis.patch.yml')
    ].filter(Boolean)
    let patch
    for (const candidate of candidates) {
      try {
        patch = await readFile(candidate, 'utf8')
        break
      } catch {
        // try the next candidate
      }
    }
    if (!patch) return []
    const hooks = []
    const lines = patch.split('\n')
    let inBlock = false
    let current = null
    for (const line of lines) {
      if (/^\s*-\s+id:/.test(line)) {
        inBlock = false
        current = null
        continue
      }
      if (inBlock && current) {
        const key = line.match(/^\s+(configPath|pluginRoot|projectDir):\s*['"]?(.*?)['"]?\s*$/i)
        if (key) current[key[1].toLowerCase()] = key[2]
        continue
      }
      const bridge = line.match(/^\s+name:\s*['"]@deepseek-ai\/dsh-hooks-(claude-code|codex)['"]/)
      if (bridge) {
        current = { bridge: `hooks-${bridge[1]}` }
        inBlock = true
        hooks.push(current)
      }
    }
    return hooks
  }

  async showMcpServers() {
    try {
      const servers = await this.readMcpConfig()
      if (servers.length === 0) {
        this.log('ok', 'no mcp-client rows in this profile patch', '/mcp')
        return
      }
      const toolView = this.ctx.get('tools')
      const visible = toolView?.view ? toolView.view(undefined)?.visible : undefined
      const entries = servers.map((server) => {
        const prefix = `mcp__${server.servername}__`
        const names = visible ? [...visible.keys()].filter((name) => name.startsWith(prefix)) : []
        const connected = visible ? names.length > 0 : undefined
        return { name: server.servername, transport: server.transport, connected, toolCount: names.length }
      })
      const failed = entries.filter((entry) => entry.connected === false).length
      this.mcpPanel = { entries, selected: 0, failed }
      this.scheduleRender()
    } catch (error) {
      this.log('error', error instanceof Error ? error.message : String(error), '/mcp')
    }
  }

  async readMcpConfig() {
    const argvIndex = process.argv.indexOf('--profile')
    const profile = argvIndex !== -1 ? process.argv[argvIndex + 1] : 'web'
    const home = process.env.DSH_HOME
    const candidates = [
      home ? join(home, 'profiles', profile, 'cordis.patch.yml') : undefined,
      join(homedir(), '.dsh', 'profiles', profile, 'cordis.patch.yml')
    ].filter(Boolean)
    let patch
    for (const candidate of candidates) {
      try {
        patch = await readFile(candidate, 'utf8')
        break
      } catch {
        // try the next candidate
      }
    }
    if (!patch) return []
    const servers = []
    const lines = patch.split('\n')
    let inMcpBlock = false
    let current = null
    for (const line of lines) {
      if (/^\s*-\s+id:/.test(line)) {
        inMcpBlock = false
        current = null
        continue
      }
      if (inMcpBlock && current) {
        const key = line.match(/^\s+(serverName|transport|command|url):\s*['"]?(.*?)['"]?\s*$/i)
        if (key) current[key[1].toLowerCase()] = key[2]
        continue
      }
      if (/^\s+name:\s*['"]@deepseek-ai\/dsh-mcp-client['"]/.test(line)) {
        current = {}
        inMcpBlock = true
        servers.push(current)
      }
    }
    return servers.filter((server) => server.servername)
  }

  exportDirectory(destination = '') {
    const workspace = currentWorkingDirectory(this.agent)
    if (destination) return resolve(workspace, destination)
    const projectName = basename(resolve(workspace)).replace(/[^a-zA-Z0-9._-]+/g, '-') || 'workspace'
    const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
    return join(dshHome, 'exports', projectName)
  }

  resolveExportDirectoryInput(input) {
    const directory = String(input ?? '').trim()
    if (!directory) throw new Error('export directory is required')
    const workspace = currentWorkingDirectory(this.agent)
    return resolve(workspace, directory)
  }

  syncExportDirectoryKind(request = this.exportConfirm) {
    if (!request?.defaultDirectory) return false
    try {
      request.isDefaultDirectory = this.resolveExportDirectoryInput(request.directoryInput) === request.defaultDirectory
    } catch {
      request.isDefaultDirectory = false
    }
    return request.isDefaultDirectory
  }

  async validateExportDirectory(directory) {
    let resolved
    try {
      resolved = await realpath(directory)
    } catch {
      throw new Error(`export directory does not exist: ${directory}`)
    }
    const details = await stat(resolved)
    if (!details.isDirectory()) throw new Error(`export path is not a directory: ${resolved}`)
    try {
      await access(resolved, constants.W_OK)
    } catch {
      throw new Error(`export directory is not writable: ${resolved}`)
    }
    return resolved
  }

  exportSession() {
    if (!this.agent || this.exportConfirm) return
    const sessionId = this.agent.session?.id ?? 'session'
    const timestamp = new Date().toISOString().replace(/[-:.]/g, '')
    const directory = this.exportDirectory()
    const filename = `dsh-session-${sessionId.slice(-4)}-${timestamp}.md`
    this.exportConfirm = {
      filename,
      defaultDirectory: directory,
      directoryInput: directory,
      directoryCursor: directory.length,
      directorySelected: true,
      isDefaultDirectory: true,
      relativeFile: join(directory, filename),
      focus: 'directory',
      eventCount: sessionEvents(this.agent.session).length,
      error: undefined
    }
    this.scheduleRender()
  }

  async verifyExportDirectory() {
    const request = this.exportConfirm
    if (!request) return false
    try {
      const requestedDirectory = this.resolveExportDirectoryInput(request.directoryInput)
      if (this.syncExportDirectoryKind(request)) await mkdir(requestedDirectory, { recursive: true, mode: 0o700 })
      const directory = await this.validateExportDirectory(requestedDirectory)
      request.directoryInput = directory
      request.directoryCursor = directory.length
      request.relativeFile = join(directory, request.filename)
      request.error = undefined
      request.focus = 'export'
      this.scheduleRender()
      return true
    } catch (error) {
      request.error = error instanceof Error ? error.message : String(error)
      request.focus = 'directory'
      this.scheduleRender()
      return false
    }
  }

  async applyExportConfirm(confirm) {
    const request = this.exportConfirm
    if (!request || !confirm) {
      this.exportConfirm = undefined
      if (request) this.log('ok', 'Export cancelled.', '/export')
      this.scheduleRender()
      return
    }
    try {
      const requestedDirectory = this.resolveExportDirectoryInput(request.directoryInput)
      if (this.syncExportDirectoryKind(request)) await mkdir(requestedDirectory, { recursive: true, mode: 0o700 })
      const directory = await this.validateExportDirectory(requestedDirectory)
      const file = join(directory, request.filename)
      const events = sessionEvents(this.agent?.session)
      const lines = [`# DSH TUI session export`, '']
      for (const event of events) {
        if (event.type === 'user/message' && event.data.source?.kind === 'user') {
          const text = (event.data.content ?? [])
            .map((block) => (block.type === 'text' ? block.text : block.type === 'image' ? `![image ${block.attachment?.width ?? '?'}×${block.attachment?.height ?? '?'}]` : ''))
            .join('')
          lines.push(`## You\n\n${text}\n`)
        } else if (event.type === 'assistant/message') {
          const text = textOf(event.data.message.content)
          if (text) lines.push(`## Assistant\n\n${text}\n`)
        } else if (event.type === 'tool/call') {
          lines.push(`\`\`\`\n> ${event.data.name} ${shorten(event.data.arguments, 200)}\n\`\`\`\n`)
        }
      }
      await writeFile(file, `${lines.join('\n').trimEnd()}\n`, { flag: 'wx', mode: 0o600 })
      this.exportConfirm = undefined
      this.log('ok', `exported · ${file}`, '/export')
    } catch (error) {
      request.error = error instanceof Error ? error.message : String(error)
      request.focus = 'directory'
    }
    this.scheduleRender()
  }

  async openExternalEditor() {
    const tmp = join(tmpdir(), `dsh-omc-tui-input-${randomUUID()}.txt`)
    try {
      await writeFile(tmp, this.input)
    } catch (error) {
      this.log('error', error instanceof Error ? error.message : String(error), 'Ctrl+E')
      return
    }
    process.stdout.write(`${ANSI.reset}\x1b[?25h\x1b[?2004l`)
    if (process.stdin.isTTY) process.stdin.setRawMode(false)
    const editor = process.env.EDITOR || process.env.VISUAL || 'vim'
    spawnSync(editor, [tmp], { stdio: 'inherit' })
    this.recoverTerminalInputModes({ enterAltScreen: true, repaint: true })
    try {
      const value = await readFile(tmp, 'utf8')
      this.input = value.replace(/\r?\n$/, '')
      this.cursor = this.input.length
      this.updateMenu()
    } catch {
      // keep the previous input
    }
    await unlink(tmp).catch(() => {})
    this.scheduleRender()
  }

  openHistorySearch() {
    this.historySearch = { query: '', matches: this.history.slice(-50).reverse(), selected: 0 }
    this.scheduleRender()
  }

  openCommandPalette() {
    this.commandPalette = { query: '', items: this.commandItems(), selected: 0 }
    this.scheduleRender()
  }

  updateCommandPalette() {
    const palette = this.commandPalette
    if (!palette) return
    const query = palette.query.toLowerCase()
    palette.items = query
      ? this.commandItems().filter((entry) => entry.name.toLowerCase().includes(query))
      : this.commandItems()
    palette.selected = Math.min(palette.selected, Math.max(0, palette.items.length - 1))
  }

  chooseCommandPalette() {
    const palette = this.commandPalette
    const item = palette?.items[palette.selected]
    if (!item) return
    this.commandPalette = undefined
    if (item.kind === 'skill') {
      this.input = `/${item.name} `
      this.cursor = this.input.length
      this.scheduleRender()
      return
    }
    const images = this.pendingImages.slice()
    this.pendingImages = []
    void this.runCommand(`/${item.name}`, images)
  }

  updateHistorySearch() {
    const search = this.historySearch
    if (!search) return
    search.matches = search.query
      ? this.history.filter((entry) => entry.toLowerCase().includes(search.query.toLowerCase())).reverse().slice(0, 20)
      : this.history.slice(-50).reverse()
    search.selected = Math.min(search.selected, Math.max(0, search.matches.length - 1))
  }

  chooseHistorySearch() {
    const search = this.historySearch
    const chosen = search?.matches[search.selected]
    if (chosen === undefined) return
    this.input = chosen
    this.cursor = this.input.length
    this.historySearch = undefined
    this.scheduleRender()
  }

  async getModelCatalog(forceRefresh = false) {
    if (this.cachedModelEntries && !forceRefresh) return this.cachedModelEntries
    try {
      const llm = this.llmService
      const providers = llm?.listProviders?.() ?? []
      let successfulLists = 0
      const modelLists = await Promise.all(providers.map(async (provider) => {
        try {
          const models = (await llm.listModels(provider.id)) ?? []
          successfulLists++
          return models
        } catch {
          return []
        }
      }))
      const entries = []
      for (let i = 0; i < providers.length; i++) {
        for (const entry of modelLists[i]) {
          entries.push({
            provider: providers[i].id,
            model: entry.id ?? entry.name ?? entry.model,
            name: entry.name ?? entry.id ?? entry.model,
            description: entry.description,
            inputModalities: entry.inputModalities,
            contextWindow: entry.contextWindow,
            maxTokens: entry.maxTokens
          })
        }
      }
      try {
        if (this.ctx?.settings?.describe) {
          const piAiNs = this.settingsNamespace('llm-pi-ai')
          if (piAiNs?.value?.providers) {
            for (const [routeId, prof] of Object.entries(piAiNs.value.providers)) {
              if (Array.isArray(prof.models)) {
                for (const m of prof.models) {
                  if (m.id && !entries.some((e) => e.provider === routeId && e.model === m.id)) {
                    entries.push({
                      provider: routeId,
                      model: m.id,
                      name: m.name || m.id,
                      description: m.description,
                      inputModalities: m.inputModalities,
                      contextWindow: m.contextWindow,
                      maxTokens: m.maxTokens
                    })
                  }
                }
              }
            }
          }
        }
      } catch {}
      if (entries.length > 0 || successfulLists > 0 || (llm && providers.length === 0)) {
        this.cachedModelEntries = entries
      }
    } catch {}
    return this.cachedModelEntries ?? []
  }

  async openModelPicker() {
    try {
      const allEntries = await this.getModelCatalog(true)
      if (!allEntries || allEntries.length === 0) {
        this.log('error', 'no models listed by providers', '/model')
        this.scheduleRender()
        return
      }
      const current = currentModelSelection(this.agent, this.activeModel) ?? this.ctx.agentDefaultModel?.currentSelection?.() ?? {}
      let selected = allEntries.findIndex((entry) => entry.provider === current.provider && entry.model === current.model)
      if (selected === -1) selected = 0
      this.modelPicker = { allEntries, entries: allEntries, selected, query: '' }
      this.scheduleRender()
    } catch (error) {
      this.log('error', error instanceof Error ? error.message : String(error), '/model')
      this.scheduleRender()
    }
  }

  updateModelPickerSearch(newQuery) {
    if (!this.modelPicker) return
    this.modelPicker.query = newQuery
    const filtered = filterModelEntries(this.modelPicker.allEntries, newQuery)
    this.modelPicker.entries = filtered
    if (this.modelPicker.selected >= filtered.length) {
      this.modelPicker.selected = Math.max(0, filtered.length - 1)
    }
    if (filtered.length > 0 && this.modelPicker.selected < 0) {
      this.modelPicker.selected = 0
    }
  }

  async configureVisionRoute(line) {
    const target = line.replace(/^\/vision\s*/i, '').trim()
    if (!target) {
      await this.showVisionModels()
      return
    }
    const separator = target.indexOf('/')
    const provider = separator > 0 ? target.slice(0, separator).trim() : ''
    const model = separator > 0 ? target.slice(separator + 1).trim() : ''
    if (!provider || !model) {
      this.log('error', 'usage: /vision <provider>/<model>', '/vision')
      this.scheduleRender()
      return
    }
    try {
      if (!this.settingsScope) throw new Error('settings are not available')
      const info = await this.llmService?.resolveModelInfo?.(provider, model)
      if (Array.isArray(info?.inputModalities) && !info.inputModalities.includes('image')) {
        throw new Error(`${provider}/${model} does not advertise image input support`)
      }
      await this.settingsScope.update({ visionProvider: provider, visionModel: model })
      this.preferences = { ...this.preferences, visionProvider: provider, visionModel: model }
      this.log('ok', `vision route · ${provider}/${model}`, '/vision')
    } catch (error) {
      this.log('error', error instanceof Error ? error.message : String(error), '/vision')
    }
    this.scheduleRender()
  }

  async showVisionModels() {
    try {
      const configured = this.preferences?.visionProvider && this.preferences?.visionModel
        ? `${this.preferences.visionProvider}/${this.preferences.visionModel}`
        : 'not configured'
      const options = new Set(VISION_ROUTE_OPTIONS)
      if (configured !== 'not configured') options.add(configured)
      try {
        const catalog = await this.getModelCatalog(true)
        const selection = currentModelSelection(this.agent, this.activeModel) ?? this.ctx.agentDefaultModel?.currentSelection?.()
        const selected = catalog.find((model) => model.provider === selection?.provider && model.model === selection?.model)
        if (selected && Array.isArray(selected.inputModalities) && selected.inputModalities.includes('image')) {
          options.add(`${selected.provider}/${selected.model}`)
        }
      } catch {}
      const body = [...options].map((model) => `  /vision ${model}`).join('\n')
      this.log('ok', `vision route · ${configured}\nVision route options:\n${body}`, '/vision')
    } catch (error) {
      this.log('error', error instanceof Error ? error.message : String(error), '/vision')
    }
    this.scheduleRender()
  }

  async chooseModel() {
    const picker = this.modelPicker
    const entry = picker?.entries[picker.selected]
    if (!entry) return
    this.modelPicker = undefined
    const { agent, message, activate, isCurrent } = prepareModelSelection(this, 'switching model…')
    activate()
    try {
      const metadata = await this.reasoningMetadata(entry.provider, entry.model)
      if (!isCurrent()) return
      const variants = metadata.entries
      const requestedEffort = typeof agent?.model?.current === 'function'
        ? currentModelSelection(agent)?.reasoningEffort
        : this.reasoningEffort
      const supported = requestedEffort && variants.some((variant) => variant.id.toLowerCase() === requestedEffort.toLowerCase())
      let effectiveEffort
      if (variants.length > 0) {
        effectiveEffort = supported ? requestedEffort : metadata.defaultEffort ?? variants[0].id
      }
      const selection = {
        provider: entry.provider,
        model: entry.model,
        ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {})
      }
      await this.ctx.agentDefaultModel.saveSelection(selection)
      if (!isCurrent()) return
      agent?.model?.select?.(selection)
      this.activeModel = { provider: entry.provider, model: entry.model }
      this.reasoningEffort = effectiveEffort
      this.log('ok', `${entry.provider}/${entry.model} (active now · new sessions default)`, '/model')
      if (variants.length === 0) {
        this.variantPicker = undefined
        return
      }
      let sel = variants.findIndex((v) => v.id.toLowerCase() === (effectiveEffort ?? 'high').toLowerCase())
      if (sel === -1) sel = 0
      this.variantPicker = {
        provider: entry.provider,
        model: entry.model,
        name: entry.name,
        entries: variants,
        selected: sel
      }
    } catch (error) {
      if (isCurrent()) this.log('error', error instanceof Error ? error.message : String(error), '/model')
    } finally {
      if (isCurrent()) {
        if (this.message === message) this.message = ''
        this.scheduleRender()
      }
    }
  }

  async chooseVariant() {
    const picker = this.variantPicker
    if (!picker) return
    const { agent, activate, isCurrent } = prepareModelSelection(this)
    activate()
    const chosen = picker.entries[picker.selected]?.id ?? 'default'
    try {
      await this.ctx.agentDefaultModel.saveSelection({
        provider: picker.provider,
        model: picker.model,
        reasoningEffort: chosen
      })
      if (!isCurrent()) return
      agent?.model?.select?.({ provider: picker.provider, model: picker.model, reasoningEffort: chosen })
      this.variantPicker = undefined
      this.activeModel = { provider: picker.provider, model: picker.model }
      this.reasoningEffort = chosen
      this.log('ok', `effort: ${chosen.toUpperCase()} (new sessions default)`, '/effort')
    } catch (error) {
      if (isCurrent()) this.log('error', error instanceof Error ? error.message : String(error), '/effort')
    }
    if (isCurrent()) this.scheduleRender()
  }

  async chooseEffort(effort) {
    const { agent, canActivate, activate, isCurrent } = prepareModelSelection(this)
    const selection = currentModelSelection(agent, this.activeModel) ?? this.ctx.agentDefaultModel.currentSelection()
    try {
      const metadata = await this.reasoningMetadata(selection.provider, selection.model)
      if (!canActivate()) return
      const current = currentModelSelection(agent, this.activeModel) ?? this.ctx.agentDefaultModel.currentSelection()
      if (current.provider !== selection.provider || current.model !== selection.model) return
      const chosen = metadata.entries.find((entry) => entry.id.toLowerCase() === String(effort).toLowerCase())?.id
      if (!chosen) {
        const identity = `${selection.provider}/${selection.model}`
        if (metadata.capability === 'unavailable') {
          throw new Error(`unable to resolve reasoning efforts for ${identity}: ${metadata.error}`)
        }
        if (metadata.capability === 'undeclared') {
          throw new Error(`${identity} does not declare models[].reasoningEfforts; using the provider default`)
        }
        throw new Error(`${effort} is not supported by ${identity}; available: ${metadata.entries.map((entry) => entry.id).join(', ')}`)
      }
      activate()
      await this.ctx.agentDefaultModel.saveSelection({
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: chosen
      })
      if (!isCurrent()) return
      agent?.model?.select?.({ provider: selection.provider, model: selection.model, reasoningEffort: chosen })
      this.effortPicker = undefined
      this.reasoningEffort = chosen
      this.log('ok', `${this.reasoningEffort} (new sessions default)`, '/effort')
    } catch (error) {
      if (canActivate()) this.log('error', error instanceof Error ? error.message : String(error), '/effort')
    }
    if (isCurrent()) this.scheduleRender()
  }

  async openProviderPanel(isCurrent = () => true) {
    try {
      const llm = this.llmService
      const providersList = llm?.listProviders?.() ?? []
      const resultProviders = []
      const credentials = this.ctx.get?.('credentials')
      const hasCredential = async (ref) => credentials?.describe
        ? (await credentials.describe(ref)).configured
        : Boolean(process.env[ref])

      let customProvidersMap = {}
      try {
        if (this.ctx.settings?.describe) {
          const piAiNs = this.settingsNamespace('llm-pi-ai')
          if (piAiNs?.value?.providers) {
            customProvidersMap = piAiNs.value.providers
          }
        }
      } catch {}
      let directoryById = new Map()
      try {
        const directory = typeof llm?.listConfigurableProviders === 'function'
          ? llm.listConfigurableProviders()
          : []
        for (const entry of directory ?? []) {
          if (entry?.provider) directoryById.set(entry.provider, entry)
        }
      } catch {}

      for (const p of providersList) {
        let models = []
        try {
          models = (await llm.listModels(p.id)) ?? []
        } catch {
          models = []
        }
        const customEntry = customProvidersMap[p.id]
        const directoryEntry = directoryById.get(p.id)
        // DSH's directory marks hand-declared gateways (`declared: true`);
        // installed catalog routes keep catalog-managed endpoint and protocol.
        const catalogBacked = directoryEntry
          ? directoryEntry.declared !== true
          : !(customEntry?.baseURL || (Array.isArray(customEntry?.models) && customEntry.models.length > 0))
        const nativeKeyEnvs = directoryEntry?.nativeAuth?.env ?? []
        let hasKey
        if (customEntry?.apiKeyEnv) {
          hasKey = await hasCredential(customEntry.apiKeyEnv)
        } else {
          let nativeAvailable = false
          for (const ref of nativeKeyEnvs) {
            if (ref && await hasCredential(ref)) {
              nativeAvailable = true
              break
            }
          }
          hasKey = Boolean(p.configured !== false && (p.id.includes('deepseek') || !!p.hasKey || nativeAvailable))
        }
        resultProviders.push({
          id: p.id,
          name: p.name || customEntry?.displayName || p.id,
          catalog: catalogBacked,
          catalogBaseURL: directoryEntry?.defaultBaseURL || '',
          nativeKeyEnvs: [...nativeKeyEnvs],
          custom: !!p.custom || !!p.declared || !!customEntry || !catalogBacked,
          configured: p.configured !== false,
          hasKey,
          apiKeyEnv: customEntry?.apiKeyEnv,
          api: normalizeProviderProtocol(p.api || customEntry?.api || (p.id.includes('deepseek') ? 'deepseek' : 'openai-completions')),
          baseURL: p.baseURL || customEntry?.baseURL || '',
          rawProfile: customEntry ? JSON.parse(JSON.stringify(customEntry)) : undefined,
          modelsCount: models.length || (customEntry?.models?.length ?? 0),
          models: models.map((m) => ({ id: m.id || m.name, name: m.name, contextWindow: m.contextWindow, maxTokens: m.maxTokens }))
        })
      }

      for (const [routeId, prof] of Object.entries(customProvidersMap)) {
        if (!resultProviders.some((p) => p.id === routeId)) {
          const mList = Array.isArray(prof.models) ? prof.models : []
          resultProviders.push({
            id: routeId,
            name: prof.displayName || routeId,
            catalog: false,
            custom: true,
            configured: true,
            hasKey: prof.apiKeyEnv ? await hasCredential(prof.apiKeyEnv) : false,
            apiKeyEnv: prof.apiKeyEnv,
            api: normalizeProviderProtocol(prof.api || 'openai-completions'),
            baseURL: prof.baseURL || '',
            rawProfile: JSON.parse(JSON.stringify(prof)),
            modelsCount: mList.length,
            models: mList
          })
        }
      }

      if (resultProviders.length === 0) {
        resultProviders.push({
          id: 'deepseek-official',
          name: 'DeepSeek Official',
          custom: false,
          configured: true,
          hasKey: true,
          api: 'deepseek',
          modelsCount: 2,
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }]
        })
      }

      const existingIds = new Set(resultProviders.map((p) => p.id))
      const presetCandidates = PRESET_PROVIDERS.filter((p) => !existingIds.has(p.id))

      if (!isCurrent()) return
      this.providerPanel = {
        view: 'list',
        providers: resultProviders,
        selected: 0,
        presetCandidates,
        editingProvider: undefined,
        catalogMode: false,
        originalRawProfile: undefined,
        originalDisplayName: '',
        formDraft: { id: '', displayName: '', baseURL: '', api: PROVIDER_PROTOCOLS[0], apiKey: '', models: [], modelsMode: 'custom', modelsDirty: false },
        formField: 0,
        formError: '',
        modelSelected: 0,
        modelInput: undefined,
        modelQuery: '',
        modelFilterEditing: false,
        catalogBaseURL: '',
        catalogNativeKeyEnvs: [],
        catalogKnownIds: new Set(),
        catalogKnownComplete: false,
        discoverReturnView: 'form',
        discoverQuery: '',
        discoverFilterEditing: false,
        discoveredSource: '',
        discoverError: '',
        discovering: false,
        discoveredCandidates: [],
        candidateSelected: 0,
        pickedCandidates: new Set(),
        deleteTarget: undefined,
        protocols: [...PROVIDER_PROTOCOLS]
      }
      this.scheduleRender()
    } catch (error) {
      this.log('error', error instanceof Error ? error.message : String(error), '/provider')
      this.scheduleRender()
    }
  }

  openCustomProviderForm() {
    if (!this.providerPanel) return
    const panel = this.providerPanel
    panel.view = 'form'
    panel.editingProvider = undefined
    panel.catalogMode = false
    panel.originalRawProfile = undefined
    panel.originalDisplayName = ''
    panel.catalogBaseURL = ''
    panel.catalogNativeKeyEnvs = []
    panel.catalogKnownIds = new Set()
    panel.catalogKnownComplete = false
    panel.formDraft = {
      id: '',
      displayName: '',
      baseURL: '',
      api: PROVIDER_PROTOCOLS[0],
      apiKey: '',
      hasStoredKey: false,
      models: [],
      modelsMode: 'custom',
      modelsDirty: false
    }
    panel.formField = 0
    panel.modelSelected = 0
    panel.modelInput = undefined
    panel.formError = ''
    this.scheduleRender()
  }

  openEditProviderForm(target) {
    if (!this.providerPanel) return
    const panel = this.providerPanel
    const catalogMode = Boolean(target.catalog)
    const rawProfile = target.rawProfile ? JSON.parse(JSON.stringify(target.rawProfile)) : undefined
    const hasExplicitModels = catalogMode && Array.isArray(rawProfile?.models) && rawProfile.models.length > 0
    const targetModels = Array.isArray(target.models) ? target.models : []
    let models = []
    if (hasExplicitModels) {
      models = rawProfile.models.map((m) => typeof m === 'string' ? { id: m } : JSON.parse(JSON.stringify(m)))
    } else if (catalogMode) {
      models = targetModels
        .map((m) => {
          const id = m.id || m.name
          return id ? { id, ...(m.name && m.name !== id ? { name: m.name } : {}) } : undefined
        })
        .filter(Boolean)
    } else if (Array.isArray(rawProfile?.models)) {
      // A custom route's stored list is authoritative even when no credential
      // currently resolves (listModels then returns an empty advisory list).
      models = rawProfile.models.map((m) => typeof m === 'string' ? { id: m } : JSON.parse(JSON.stringify(m))).filter((m) => m?.id)
    } else {
      models = targetModels.map((m) => JSON.parse(JSON.stringify(m))).filter((m) => m?.id || m?.name)
    }
    const knownIds = new Set(targetModels.map((m) => m.id || m.name).filter(Boolean))
    panel.view = 'form'
    panel.editingProvider = target
    panel.catalogMode = catalogMode
    panel.originalRawProfile = rawProfile
    panel.originalDisplayName = target.name || rawProfile?.displayName || target.id
    panel.catalogBaseURL = target.catalogBaseURL || ''
    panel.catalogNativeKeyEnvs = Array.isArray(target.nativeKeyEnvs) ? [...target.nativeKeyEnvs] : []
    panel.catalogKnownIds = knownIds
    panel.catalogKnownComplete = catalogMode && !hasExplicitModels && knownIds.size > 0
    panel.formDraft = {
      id: target.id,
      displayName: target.name || rawProfile?.displayName || target.id,
      baseURL: target.baseURL || rawProfile?.baseURL || '',
      api: normalizeProviderProtocol(target.api || rawProfile?.api || PROVIDER_PROTOCOLS[0]),
      apiKey: '',
      hasStoredKey: Boolean(target.hasKey || target.apiKeyEnv || rawProfile?.apiKeyEnv),
      existingKeyRef: target.apiKeyEnv || rawProfile?.apiKeyEnv,
      models,
      modelsMode: catalogMode ? (hasExplicitModels ? 'custom' : 'inherit') : 'custom',
      modelsDirty: false
    }
    panel.formField = catalogMode ? 4 : 0
    panel.modelSelected = 0
    panel.modelInput = undefined
    panel.formError = ''
    this.scheduleRender()
  }

  openProviderModels(add = false) {
    const panel = this.providerPanel
    if (!panel) return
    const models = panel.formDraft?.models ?? []
    panel.view = 'models'
    panel.modelInput = add ? { index: models.length, value: '', isNew: true } : undefined
    panel.modelQuery = ''
    panel.modelFilterEditing = false
    panel.modelSelected = add
      ? models.length
      : Math.min(Math.max(0, panel.modelSelected ?? 0), Math.max(0, models.length - 1))
    panel.formError = ''
    this.scheduleRender()
  }

  editSelectedProviderModel() {
    const panel = this.providerPanel
    if (!panel) return
    const models = panel.formDraft?.models ?? []
    if (models.length === 0) return this.openProviderModels(true)
    const visible = filteredProviderModelEntries(panel)
    if (visible.length === 0) {
      panel.formError = '当前筛选没有匹配的模型 ID'
      this.scheduleRender()
      return
    }
    const current = visible.find((entry) => entry.index === panel.modelSelected) ?? visible[0]
    panel.modelSelected = current.index
    panel.modelInput = { index: current.index, value: String(current.model?.id ?? ''), isNew: false }
    panel.formError = ''
    this.scheduleRender()
  }

  commitProviderModelInput() {
    const panel = this.providerPanel
    const draft = panel?.formDraft
    const input = panel?.modelInput
    if (!draft || !input) return false
    const id = String(input.value ?? '').trim()
    if (!id) {
      panel.formError = '模型 ID 不能为空'
      this.scheduleRender()
      return false
    }
    if (/\s/.test(id)) {
      panel.formError = '模型 ID 不能包含空白字符'
      this.scheduleRender()
      return false
    }
    const models = Array.isArray(draft.models) ? draft.models : []
    const index = input.isNew ? models.length : input.index
    if (models.some((model, i) => i !== index && String(model?.id ?? '') === id)) {
      panel.formError = `模型 ID 已存在: ${id}`
      this.scheduleRender()
      return false
    }
    if (input.isNew) {
      models.push({ id })
    } else if (models[index]) {
      if (String(models[index].id ?? '') !== id) models[index] = { id }
    } else {
      panel.formError = '模型条目不存在，请取消后重试'
      this.scheduleRender()
      return false
    }
    draft.models = models
    draft.modelsMode = 'custom'
    draft.modelsDirty = true
    panel.modelSelected = Math.min(index, models.length - 1)
    panel.modelInput = undefined
    panel.modelQuery = ''
    panel.modelFilterEditing = false
    panel.formError = ''
    this.scheduleRender()
    return true
  }

  deleteSelectedProviderModel() {
    const panel = this.providerPanel
    const draft = panel?.formDraft
    const models = draft?.models
    if (!Array.isArray(models) || models.length === 0) return
    const visible = filteredProviderModelEntries(panel)
    if (visible.length === 0) {
      panel.formError = '当前筛选没有匹配的模型 ID'
      this.scheduleRender()
      return
    }
    const current = visible.find((entry) => entry.index === panel.modelSelected) ?? visible[0]
    const index = current.index
    models.splice(index, 1)
    draft.modelsMode = 'custom'
    draft.modelsDirty = true
    panel.modelSelected = Math.min(index, Math.max(0, models.length - 1))
    panel.modelInput = undefined
    panel.formError = ''
    this.scheduleRender()
  }

  resetCatalogProviderModels() {
    const panel = this.providerPanel
    if (!panel?.catalogMode) return
    panel.formDraft.models = []
    panel.formDraft.modelsMode = 'inherit'
    panel.formDraft.modelsDirty = true
    panel.modelSelected = 0
    panel.modelInput = undefined
    panel.modelQuery = ''
    panel.modelFilterEditing = false
    panel.formError = ''
    this.scheduleRender()
  }

  openAddPresetPicker() {
    if (!this.providerPanel) return
    const existingIds = new Set((this.providerPanel.providers || []).map((p) => p.id))
    this.providerPanel.presetCandidates = PRESET_PROVIDERS.filter((p) => !existingIds.has(p.id))
    this.providerPanel.view = 'add-preset'
    this.providerPanel.selected = 0
    this.scheduleRender()
  }

  async saveCatalogProvider(id, newKeyVal, defaultKeyRef, isCurrent) {
    const panel = this.providerPanel
    const draft = panel.formDraft
    const credService = this.ctx.get('credentials')
    if (newKeyVal && !credService?.set) {
      panel.formError = '凭据服务 (credentials) 不可用，无法持久保存 API Key'
      this.message = ''
      this.scheduleRender()
      return
    }

    let previousProfile = undefined
    try {
      const piAiNs = typeof this.settingsNamespace === 'function' ? this.settingsNamespace('llm-pi-ai') : undefined
      if (piAiNs?.value?.providers?.[id]) {
        previousProfile = JSON.parse(JSON.stringify(piAiNs.value.providers[id]))
      }
    } catch {}
    if (!previousProfile && panel.originalRawProfile) {
      previousProfile = JSON.parse(JSON.stringify(panel.originalRawProfile))
    }
    if (!previousProfile && draft.existingKeyRef) {
      panel.formError = '无法读取原始 Provider 配置，已中止保存以防止丢失配置'
      this.message = ''
      this.scheduleRender()
      return
    }

    const baseProfile = previousProfile ? JSON.parse(JSON.stringify(previousProfile)) : {}
    const profile = { ...baseProfile }
    const keyRef = draft.existingKeyRef || baseProfile.apiKeyEnv || defaultKeyRef
    let settingsChanged = false

    const nextDisplayName = String(draft.displayName ?? '').trim()
    if (nextDisplayName !== (panel.originalDisplayName ?? '').trim()) {
      if (nextDisplayName) profile.displayName = nextDisplayName
      else delete profile.displayName
      settingsChanged = true
    }
    if (newKeyVal && profile.apiKeyEnv !== keyRef) {
      profile.apiKeyEnv = keyRef
      settingsChanged = true
    }

    if (draft.modelsDirty) {
      if (draft.modelsMode === 'inherit') {
        if ('models' in profile) {
          delete profile.models
          settingsChanged = true
        }
      } else {
        const rows = []
        const seen = new Set()
        for (const entry of draft.models ?? []) {
          const mid = String(typeof entry === 'string' ? entry : entry?.id ?? '').trim()
          if (!mid) {
            panel.formError = '模型 ID 不能为空'
            this.message = ''
            this.scheduleRender()
            return
          }
          if (/\s/.test(mid)) {
            panel.formError = '模型 ID 不能包含空白字符'
            this.message = ''
            this.scheduleRender()
            return
          }
          if (seen.has(mid)) {
            panel.formError = `模型 ID 重复: ${mid}`
            this.message = ''
            this.scheduleRender()
            return
          }
          seen.add(mid)
          rows.push(mid)
        }
        if (rows.length === 0) {
          panel.formError = '显式模型列表至少需要 1 个模型 ID'
          this.message = ''
          this.scheduleRender()
          return
        }
        const previousModels = new Map((baseProfile.models || []).map((m) => [m.id, m]))
        const merged = rows.map((mid) => {
          const existing = previousModels.get(mid)
          return existing ? JSON.parse(JSON.stringify(existing)) : { id: mid }
        })
        if (JSON.stringify(baseProfile.models ?? []) !== JSON.stringify(merged)) {
          profile.models = merged
          settingsChanged = true
        }
      }
    }

    if (settingsChanged && !this.ctx.settings?.mutate) {
      panel.formError = '设置服务不可用，无法保存 Provider 配置'
      this.message = ''
      this.scheduleRender()
      return
    }
    if (settingsChanged) {
      await TuiApp.prototype.mutateSettings.call(this, 'llm-pi-ai', [{ op: 'set', path: ['providers', id], value: profile }])
    }
    if (newKeyVal) {
      try {
        await credService.set(keyRef, newKeyVal)
      } catch (credErr) {
        if (settingsChanged) {
          const rollbackOp = previousProfile
            ? { op: 'set', path: ['providers', id], value: previousProfile }
            : { op: 'unset', path: ['providers', id] }
          await TuiApp.prototype.mutateSettings.call(this, 'llm-pi-ai', [rollbackOp]).catch(() => {})
        }
        throw credErr
      }
    }

    this.log('ok', `provider "${id}" updated · catalog defaults preserved where not overridden`, '/provider')
    if (isCurrent()) await this.openProviderPanel(isCurrent)
  }

  async saveProviderForm() {
    const panel = this.providerPanel
    const draft = panel?.formDraft
    if (!draft || this.providerMutationInFlight) return
    const id = (draft.id || '').trim().toLowerCase()
    if (!id || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) {
      panel.formError = 'Provider ID 格式错误 (需小写字母开头，支持小写字母/数字/短横线)'
      this.scheduleRender()
      return
    }
    const catalogMode = Boolean(panel.catalogMode)
    const baseURL = (draft.baseURL || '').trim()
    const models = draft.models || []
    if (!catalogMode) {
      if (!baseURL) {
        panel.formError = 'Base URL 不能为空 (如: http://localhost:11434/v1)'
        this.scheduleRender()
        return
      }
      if (models.length === 0) {
        panel.formError = '至少需要配置 1 个模型 ID (在 Models 中手动添加，或按 [F] 从官方拉取)'
        this.scheduleRender()
        return
      }
    }

    const view = panel.view
    const isCurrent = () => this.providerPanel === panel && panel.view === view && panel.formDraft === draft
    const progress = `saving provider ${id}…`
    this.providerMutationInFlight = true

    try {
      this.message = progress
      panel.formError = ''
      this.scheduleRender()
      const defaultKeyRef = `${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
      const newKeyVal = draft.apiKey?.trim()
      if (catalogMode) {
        await TuiApp.prototype.saveCatalogProvider.call(this, id, newKeyVal, defaultKeyRef, isCurrent)
        return
      }
      if (typeof this.ctx.settings?.mutate !== 'function') {
        throw new Error('设置服务不可用，无法保存 Provider 配置')
      }
      const isNewKey = Boolean(newKeyVal)
      const existingKeyRef = draft.existingKeyRef || (draft.hasStoredKey ? defaultKeyRef : undefined)
      const finalKeyRef = isNewKey ? defaultKeyRef : existingKeyRef

      // Validate credentials service capability if a new key is provided
      if (isNewKey) {
        const credService = this.ctx.get('credentials')
        if (!credService?.set) {
          panel.formError = '凭据服务 (credentials) 不可用，无法持久保存 API Key'
          this.message = ''
          this.scheduleRender()
          return
        }
      }

      let previousProfile = undefined
      if (this.ctx.settings?.describe) {
        try {
          const piAiNs = this.settingsNamespace('llm-pi-ai')
          if (piAiNs?.value?.providers?.[id]) {
            previousProfile = piAiNs.value.providers[id]
          }
        } catch {}
      }
      if (!previousProfile && panel.originalRawProfile && panel.editingProvider?.id === id) {
        previousProfile = panel.originalRawProfile
      }

      const isEditingExisting = Boolean(
        panel.editingProvider?.id === id &&
        (panel.editingProvider.custom || panel.originalRawProfile)
      )
      if (isEditingExisting && !previousProfile) {
        panel.formError = '无法读取原始 Provider 配置，已中止保存以防止丢失配置'
        this.scheduleRender()
        return
      }

      const baseProfile = previousProfile ? JSON.parse(JSON.stringify(previousProfile)) : {}
      const existingModelsMap = new Map((baseProfile.models || []).map((m) => [m.id, m]))

      const mergedModels = models.map((m) => {
        const existingModel = existingModelsMap.get(m.id) || {}
        const merged = { ...existingModel, id: m.id }
        if (m.name) merged.name = m.name
        else delete merged.name
        if (m.contextWindow) merged.contextWindow = m.contextWindow
        else delete merged.contextWindow
        if (m.maxTokens) merged.maxTokens = m.maxTokens
        else delete merged.maxTokens
        return merged
      })

      const profile = {
        ...baseProfile,
        baseURL,
        api: normalizeProviderProtocol(draft.api || baseProfile.api || PROVIDER_PROTOCOLS[0]),
        models: mergedModels
      }

      if (draft.displayName?.trim()) {
        profile.displayName = draft.displayName.trim()
      } else {
        delete profile.displayName
      }

      if (finalKeyRef) {
        profile.apiKeyEnv = finalKeyRef
      } else {
        delete profile.apiKeyEnv
      }

      await TuiApp.prototype.mutateSettings.call(this, 'llm-pi-ai', [{ op: 'set', path: ['providers', id], value: profile }])

      if (isNewKey) {
        const credService = this.ctx.get('credentials')
        try {
          await credService.set(finalKeyRef, newKeyVal)
        } catch (credErr) {
          const rollbackOp = previousProfile
            ? { op: 'set', path: ['providers', id], value: previousProfile }
            : { op: 'unset', path: ['providers', id] }
          await TuiApp.prototype.mutateSettings.call(this, 'llm-pi-ai', [rollbackOp]).catch(() => {})
          throw credErr
        }
      }

      this.log('ok', `provider "${id}" saved (${models.length} models) · ready in /model`, '/provider')
      if (isCurrent()) await this.openProviderPanel(isCurrent)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (isCurrent()) panel.formError = message
      else this.log('error', message, '/provider')
    } finally {
      this.providerMutationInFlight = false
      if (this.message === progress) this.message = ''
      this.scheduleRender()
    }
  }

  async confirmDeleteProvider() {
    const panel = this.providerPanel
    const target = panel?.deleteTarget
    if (!target || this.providerMutationInFlight) return
    const id = target.id
    const view = panel.view
    const isCurrent = () => this.providerPanel === panel && panel.view === view && panel.deleteTarget === target
    const progress = `deleting provider ${id}…`
    this.providerMutationInFlight = true

    try {
      this.message = progress
      this.scheduleRender()
      await TuiApp.prototype.mutateSettings.call(this, 'llm-pi-ai', [{ op: 'unset', path: ['providers', id] }])
      // Harness credentials can be shared across profiles and routes.
      this.log('ok', `provider "${id}" removed`, '/provider')
      if (isCurrent()) await this.openProviderPanel(isCurrent)
    } catch (error) {
      this.log('error', error instanceof Error ? error.message : String(error), '/provider')
      if (isCurrent()) panel.view = 'list'
    } finally {
      this.providerMutationInFlight = false
      if (this.message === progress) this.message = ''
      this.scheduleRender()
    }
  }

  async resolveCredentialValue(ref) {
    if (!ref) return undefined
    try {
      const resolved = await this.ctx?.get?.('credentials')?.resolve?.(ref)
      if (typeof resolved === 'string') return resolved || undefined
      if (typeof resolved?.value === 'string' && resolved.value) return resolved.value
    } catch {}
    return undefined
  }

  async fetchCatalogOfficialModels(panel, draft) {
    const id = draft.id
    const raw = panel.originalRawProfile || {}
    const typedKey = draft.apiKey?.trim()
    const defaultKeyRef = `${String(id).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
    let apiKey = typedKey
    if (!apiKey) {
      const refs = [...new Set([
        draft.existingKeyRef,
        raw.apiKeyEnv,
        ...(Array.isArray(panel.catalogNativeKeyEnvs) ? panel.catalogNativeKeyEnvs : []),
        defaultKeyRef
      ].filter(Boolean))]
      for (const ref of refs) {
        apiKey = await TuiApp.prototype.resolveCredentialValue.call(this, ref)
        if (apiKey) break
      }
    }
    const override = OFFICIAL_MODEL_LIST_OVERRIDES[id]
    if (override) {
      const url = `${override.baseURL.replace(/\/+$/, '')}/models`
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
        },
        signal: AbortSignal.timeout(8000)
      })
      if (!res.ok) {
        throw new Error(`${url} answered ${res.status}${res.status === 401 || res.status === 403 ? '; check the API key' : ''}`)
      }
      const models = parseRemoteModelListing(await res.json())
      if (models.length === 0) throw new Error(`${url} returned no usable chat models`)
      return { models, source: url }
    }

    const baseURL = (draft.baseURL || raw.baseURL || panel.editingProvider?.catalogBaseURL || '').trim()
    if (!baseURL) {
      throw new Error(`provider "${id}" has no public model-list endpoint; use manual model IDs`)
    }
    const llm = this.llmService
    const protocols = raw.api
      ? [normalizeProviderProtocol(raw.api)]
      : ['openai-completions', 'anthropic-messages', 'google-generative-ai']
    let lastError
    for (const api of protocols) {
      if (!llm?.discoverModels) break
      try {
        const discovered = await llm.discoverModels('llm-pi-ai', {
          baseURL,
          api,
          ...(apiKey ? { apiKey } : {})
        })
        const models = parseRemoteModelListing(discovered)
        if (models.length > 0) return { models, source: `${baseURL} · ${api}` }
        lastError = new Error(`${baseURL} returned no chat models for ${api}`)
      } catch (error) {
        lastError = error
      }
    }
    if (lastError) throw lastError
    throw new Error(`provider "${id}" has no remote model discovery path; use manual model IDs`)
  }

  async discoverModels() {
    const panel = this.providerPanel
    const draft = panel?.formDraft
    if (!draft) return
    const catalogMode = Boolean(panel.catalogMode)
    const baseURL = (draft.baseURL || '').trim()
    if (!catalogMode && !baseURL) {
      panel.formError = '请先填写 Base URL 再探测模型'
      this.scheduleRender()
      return
    }

    panel.discoverReturnView = panel.view || 'form'
    panel.discoverError = ''
    panel.discoveredSource = ''
    panel.discovering = true
    panel.view = 'discover'
    this.scheduleRender()

    let models = []
    let source = ''
    let errorText = ''
    if (catalogMode) {
      try {
        const fetched = await TuiApp.prototype.fetchCatalogOfficialModels.call(this, panel, draft)
        models = fetched.models
        source = fetched.source
      } catch (error) {
        errorText = error instanceof Error ? error.message : String(error)
        this.log('error', `model discovery failed: ${errorText}`, '/provider')
      }
    } else {
      const api = normalizeProviderProtocol(draft.api)
      const defaultKeyRef = `${String(draft.id || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
      const keyRef = draft.existingKeyRef || defaultKeyRef
      const apiKey = draft.apiKey?.trim() || await TuiApp.prototype.resolveCredentialValue.call(this, keyRef)
      const llm = this.llmService
      if (llm?.discoverModels) {
        try {
          // Official discovery takes positional arguments and returns the model
          // array directly; a failure here must not skip the endpoint probe below.
          // Omit provider so a catalog id never degrades this into a local catalog read.
          const discovered = await llm.discoverModels('llm-pi-ai', {
            baseURL,
            api,
            ...(apiKey ? { apiKey } : {})
          })
          models = parseRemoteModelListing(discovered)
          if (models.length > 0) source = baseURL
        } catch (err) {
          errorText = err instanceof Error ? err.message : String(err)
          this.log('error', `model discovery failed: ${errorText}`, '/provider')
        }
      }

      if (models.length === 0) {
        try {
          let endpoint = baseURL.replace(/\/+$/, '')
          if (!endpoint.endsWith('/models')) {
            endpoint = endpoint.endsWith('/v1') ? `${endpoint}/models` : `${endpoint}/v1/models`
          }
          const headers = { Accept: 'application/json' }
          if (apiKey) headers.Authorization = `Bearer ${apiKey}`
          const res = await fetch(endpoint, {
            headers,
            signal: AbortSignal.timeout(6000)
          })
          if (res.ok) {
            models = parseRemoteModelListing(await res.json())
            if (models.length > 0) {
              source = endpoint
              errorText = ''
            }
          } else if (!errorText) {
            errorText = `${endpoint} answered ${res.status}`
          }
        } catch (err) {
          const probeError = err instanceof Error ? err.message : String(err)
          if (!errorText) errorText = probeError
          this.log('error', `model endpoint probe failed: ${probeError}`, '/provider')
        }
      }
    }

    if (catalogMode && panel.catalogKnownComplete && panel.catalogKnownIds instanceof Set) {
      models = models.map((model) => ({ ...model, installed: panel.catalogKnownIds.has(model.id) }))
    }
    panel.discovering = false
    panel.discoveredCandidates = models
    panel.discoveredSource = source
    panel.discoverError = models.length === 0 ? (errorText || 'No chat models returned by the endpoint') : ''
    panel.candidateSelected = 0
    panel.discoverQuery = ''
    panel.discoverFilterEditing = false
    if (catalogMode) {
      panel.pickedCandidates = new Set(
        models.filter((model) => model.installed !== false).map((model) => model.id)
      )
    } else {
      const currentIds = new Set(
        (panel.formDraft?.models ?? []).map((model) => String(model?.id ?? model?.name ?? '')).filter(Boolean)
      )
      // Updating an existing custom endpoint keeps its known selections;
      // a brand-new endpoint starts with all fetched models selected.
      panel.pickedCandidates = currentIds.size > 0
        ? new Set(models.filter((model) => currentIds.has(model.id)).map((model) => model.id))
        : new Set(models.map((model) => model.id))
    }
    this.scheduleRender()
  }

  handleProviderInput(value) {
    const panel = this.providerPanel
    if (!panel) return

    if (panel.view === 'list') {
      if (value === '\x1b' || value === '\x03') {
        this.providerPanel = undefined
        this.scheduleRender()
        return
      }
      if (value === 'a' || value === 'A') return void this.openAddPresetPicker()
      if (value === 'c' || value === 'C') return void this.openCustomProviderForm()
      if (value === 'e' || value === 'E') {
        const target = panel.providers[panel.selected]
        if (target) return void this.openEditProviderForm(target)
      }
      if (value === 'd' || value === 'D') {
        const target = panel.providers[panel.selected]
        if (!target) return
        if (target.id === 'deepseek-official') {
          this.log('error', '官方 DeepSeek 提供方不可删除 (可通过 [E] 修改端点与密钥)', '/provider')
          this.scheduleRender()
          return
        }
        panel.deleteTarget = target
        panel.view = 'delete-confirm'
        this.scheduleRender()
        return
      }
      if (value === '\r') {
        const target = panel.providers[panel.selected]
        if (target) return void this.openEditProviderForm(target)
      }
      if (value.startsWith('\x1b[') || value.startsWith('\x1bO')) return this.onEscapeSequence(value)
      return
    }

    if (panel.view === 'add-preset') {
      if (value === '\x1b' || value === '\x03') {
        panel.view = 'list'
        this.scheduleRender()
        return
      }
      if (value === '\r') {
        const chosen = panel.presetCandidates[panel.selected]
        if (chosen) {
          return void this.openEditProviderForm({
            id: chosen.id,
            name: chosen.name,
            baseURL: chosen.baseURL || '',
            api: normalizeProviderProtocol(chosen.api),
            custom: false,
            catalog: false,
            models: []
          })
        }
      }
      if (value.startsWith('\x1b[') || value.startsWith('\x1bO')) return this.onEscapeSequence(value)
      return
    }

    if (panel.view === 'form') {
      if (value === '\x1b' || value === '\x03') {
        panel.view = 'list'
        panel.modelInput = undefined
        this.scheduleRender()
        return
      }
      if (value === '\x13') {
        // Ctrl+S
        return void this.saveProviderForm()
      }
      if (value === '\x04' && panel.editingProvider && panel.editingProvider.id !== 'deepseek-official') {
        // Ctrl+D to delete
        panel.deleteTarget = panel.editingProvider
        panel.view = 'delete-confirm'
        this.scheduleRender()
        return
      }
      const fields = providerFormFieldOrder(panel)
      if (value === '\t' || value === '\r') {
        if (value === '\r' && panel.formField === 5) return void this.openProviderModels()
        const index = fields.indexOf(panel.formField)
        panel.formField = index === -1 ? fields[0] : fields[(index + 1) % fields.length]
        this.scheduleRender()
        return
      }
      if (value === '\x1b[Z') {
        // Shift+Tab
        const index = fields.indexOf(panel.formField)
        panel.formField = index === -1
          ? fields[fields.length - 1]
          : fields[(index - 1 + fields.length) % fields.length]
        this.scheduleRender()
        return
      }
      if (value.startsWith('\x1b[') || value.startsWith('\x1bO')) return this.onEscapeSequence(value)

      // Protocol cycling via space
      if (!panel.catalogMode && panel.formField === 3 && value === ' ') {
        const protos = panel.protocols || PROVIDER_PROTOCOLS
        const curIdx = protos.indexOf(normalizeProviderProtocol(panel.formDraft.api))
        panel.formDraft.api = protos[(curIdx + 1) % protos.length]
        this.scheduleRender()
        return
      }

      // Models shortcuts
      if (panel.formField === 5) {
        if (value === 'f' || value === 'F') return void this.discoverModels()
        if (value === 'm' || value === 'M' || value === '\r') return void this.openProviderModels()
        if (value === '+' || value === 'a' || value === 'A') return void this.openProviderModels(true)
        if ((value === 'r' || value === 'R') && panel.catalogMode) return void this.resetCatalogProviderModels()
        return
      }

      // Text input fields (0: id, 1: displayName, 2: baseURL, 4: apiKey)
      const fieldKeys = ['id', 'displayName', 'baseURL', 'api', 'apiKey', 'models']
      const curKey = fieldKeys[panel.formField]
      if (!curKey || curKey === 'api' || curKey === 'models') return
      if (curKey === 'id' && panel.editingProvider) {
        return // id is locked when editing
      }

      if (value === '\x7f' || value === '\x08') {
        // Backspace
        panel.formDraft[curKey] = dropLastGrapheme(panel.formDraft[curKey] || '')
        this.scheduleRender()
        return
      }
      if (value === '\x15') {
        // Ctrl+U
        panel.formDraft[curKey] = ''
        this.scheduleRender()
        return
      }
      if (!value.startsWith('\x1b') && value >= ' ') {
        panel.formDraft[curKey] = (panel.formDraft[curKey] || '') + value
        this.scheduleRender()
        return
      }
      return
    }

    if (panel.view === 'models') {
      const draft = panel.formDraft
      if (value.startsWith('\x1b[') || value.startsWith('\x1bO')) return this.onEscapeSequence(value)
      if (value === '\x1b' || value === '\x03') {
        if (panel.modelInput) {
          panel.modelInput = undefined
          panel.formError = ''
        } else if (panel.modelFilterEditing) {
          panel.modelFilterEditing = false
          panel.modelQuery = ''
          panel.formError = ''
        } else if (panel.modelQuery) {
          panel.modelQuery = ''
          panel.formError = ''
        } else {
          panel.view = 'form'
          panel.formError = ''
        }
        this.scheduleRender()
        return
      }
      if (value === '\x13' && !panel.modelInput && !panel.modelFilterEditing) return void this.saveProviderForm()
      if (panel.modelFilterEditing) {
        if (value === '\r') {
          panel.modelFilterEditing = false
          this.scheduleRender()
          return
        }
        const current = String(panel.modelQuery ?? '')
        if (value === '\x7f' || value === '\x08') {
          panel.modelQuery = dropLastGrapheme(current)
          selectFirstModelMatch(panel)
          this.scheduleRender()
          return
        }
        if (value === '\x15') {
          panel.modelQuery = ''
          this.scheduleRender()
          return
        }
        if (value && !value.startsWith('\x1b')) {
          const text = String(value).replace(/[\x00-\x1f\x7f]/g, '')
          if (text) {
            panel.modelQuery = current + text
            selectFirstModelMatch(panel)
            this.scheduleRender()
          }
        }
        return
      }
      if (panel.modelInput) {
        if (value === '\r') {
          TuiApp.prototype.commitProviderModelInput.call(this)
          return
        }
        const current = String(panel.modelInput.value ?? '')
        if (value === '\x7f' || value === '\x08') {
          panel.modelInput.value = dropLastGrapheme(current)
          this.scheduleRender()
          return
        }
        if (value === '\x15') {
          panel.modelInput.value = ''
          this.scheduleRender()
          return
        }
        if (value && !value.startsWith('\x1b')) {
          const text = String(value).replace(/[\x00-\x1f\x7f]/g, '')
          if (text) {
            panel.modelInput.value = current + text
            this.scheduleRender()
          }
        }
        return
      }
      if (value === '/') {
        panel.modelFilterEditing = true
        panel.formError = ''
        this.scheduleRender()
        return
      }
      if (value === '\r' || value === 'e' || value === 'E') return void this.editSelectedProviderModel()
      if (value === 'a' || value === 'A' || value === '+') return void this.openProviderModels(true)
      if (value === 'd' || value === 'D') return void this.deleteSelectedProviderModel()
      if (value === 'f' || value === 'F') return void this.discoverModels()
      if ((value === 'r' || value === 'R') && panel.catalogMode && draft) return void this.resetCatalogProviderModels()
      return
    }

    if (panel.view === 'discover') {
      if (value === '\x1b' || value === '\x03') {
        if (panel.discoverFilterEditing) {
          panel.discoverFilterEditing = false
          panel.discoverQuery = ''
          selectFirstDiscoveryMatch(panel)
        } else if (panel.discoverQuery) {
          panel.discoverQuery = ''
          selectFirstDiscoveryMatch(panel)
        } else {
          panel.view = panel.discoverReturnView || 'form'
          panel.discoverReturnView = 'form'
        }
        this.scheduleRender()
        return
      }
      if (panel.discoverFilterEditing) {
        if (value === '\r') {
          panel.discoverFilterEditing = false
          this.scheduleRender()
          return
        }
        const current = String(panel.discoverQuery ?? '')
        if (value === '\x7f' || value === '\x08') {
          panel.discoverQuery = dropLastGrapheme(current)
          selectFirstDiscoveryMatch(panel)
          this.scheduleRender()
          return
        }
        if (value === '\x15') {
          panel.discoverQuery = ''
          selectFirstDiscoveryMatch(panel)
          this.scheduleRender()
          return
        }
        if (value && !value.startsWith('\x1b')) {
          const text = String(value).replace(/[\x00-\x1f\x7f]/g, '')
          if (text) {
            panel.discoverQuery = current + text
            selectFirstDiscoveryMatch(panel)
            this.scheduleRender()
          }
        }
        return
      }
      if (value === '/') {
        panel.discoverFilterEditing = true
        this.scheduleRender()
        return
      }
      const visible = filteredDiscoveryEntries(panel)
      const currentVisible = () => visible.find((entry) => entry.index === panel.candidateSelected)
      if (value === ' ') {
        const entry = currentVisible()
        if (entry) {
          if (panel.pickedCandidates.has(entry.candidate.id)) panel.pickedCandidates.delete(entry.candidate.id)
          else panel.pickedCandidates.add(entry.candidate.id)
          this.scheduleRender()
        }
        return
      }
      if (/^[1-9]$/.test(value)) {
        const entry = visible[Number(value) - 1]
        if (entry) {
          if (panel.pickedCandidates.has(entry.candidate.id)) panel.pickedCandidates.delete(entry.candidate.id)
          else panel.pickedCandidates.add(entry.candidate.id)
          this.scheduleRender()
        }
        return
      }
      if (value === 'a' || value === 'A') {
        const scope = visible.length > 0 ? visible : []
        const allPicked = scope.length > 0 && scope.every((entry) => panel.pickedCandidates.has(entry.candidate.id))
        if (allPicked) {
          for (const entry of scope) panel.pickedCandidates.delete(entry.candidate.id)
        } else {
          for (const entry of scope) panel.pickedCandidates.add(entry.candidate.id)
        }
        this.scheduleRender()
        return
      }
      if (value === '\r') {
        const picked = panel.pickedCandidates
        const cands = panel.discoveredCandidates.filter((c) => picked.has(c.id))
        if (cands.length > 0) {
          panel.formDraft.models = cands.map((c) => ({ id: c.id }))
          panel.formDraft.modelsMode = 'custom'
          panel.formDraft.modelsDirty = true
          panel.modelSelected = 0
          panel.modelQuery = ''
          panel.modelFilterEditing = false
          panel.formError = ''
        }
        panel.discoverQuery = ''
        panel.discoverFilterEditing = false
        panel.view = panel.discoverReturnView === 'models' ? 'models' : 'form'
        panel.discoverReturnView = 'form'
        this.scheduleRender()
        return
      }
      if (value.startsWith('\x1b[') || value.startsWith('\x1bO')) return this.onEscapeSequence(value)
      return
    }

    if (panel.view === 'delete-confirm') {
      if (value === '\x1b' || value === 'n' || value === 'N') {
        panel.deleteTarget = undefined
        panel.view = 'list'
        this.scheduleRender()
        return
      }
      if (value === '\r' || value === 'y' || value === 'Y' || value === 'd' || value === 'D') {
        return void this.confirmDeleteProvider()
      }
    }
  }

  handleProviderEscape(value) {
    const panel = this.providerPanel
    if (!panel) return

    if (panel.view === 'list') {
      if (value === '\x1b[A' || value === '\x1bOA') {
        panel.selected = Math.max(0, panel.selected - 1)
        this.scheduleRender()
      } else if (value === '\x1b[B' || value === '\x1bOB') {
        panel.selected = Math.min(panel.providers.length - 1, panel.selected + 1)
        this.scheduleRender()
      }
      return
    }

    if (panel.view === 'add-preset') {
      if (value === '\x1b[A' || value === '\x1bOA') {
        panel.selected = Math.max(0, panel.selected - 1)
        this.scheduleRender()
      } else if (value === '\x1b[B' || value === '\x1bOB') {
        panel.selected = Math.min(panel.presetCandidates.length - 1, panel.selected + 1)
        this.scheduleRender()
      }
      return
    }

    if (panel.view === 'form') {
      const fields = providerFormFieldOrder(panel)
      const index = fields.indexOf(panel.formField)
      if (value === '\x1b[A' || value === '\x1bOA') {
        panel.formField = index <= 0 ? fields[0] : fields[index - 1]
        this.scheduleRender()
      } else if (value === '\x1b[B' || value === '\x1bOB') {
        panel.formField = index === -1 || index >= fields.length - 1 ? fields[fields.length - 1] : fields[index + 1]
        this.scheduleRender()
      } else if (!panel.catalogMode && panel.formField === 3 && (value === '\x1b[D' || value === '\x1bOD')) {
        const protos = panel.protocols || PROVIDER_PROTOCOLS
        const curIdx = protos.indexOf(normalizeProviderProtocol(panel.formDraft.api))
        panel.formDraft.api = protos[(curIdx - 1 + protos.length) % protos.length]
        this.scheduleRender()
      } else if (!panel.catalogMode && panel.formField === 3 && (value === '\x1b[C' || value === '\x1bOC')) {
        const protos = panel.protocols || PROVIDER_PROTOCOLS
        const curIdx = protos.indexOf(normalizeProviderProtocol(panel.formDraft.api))
        panel.formDraft.api = protos[(curIdx + 1) % protos.length]
        this.scheduleRender()
      }
      return
    }

    if (panel.view === 'models') {
      if (panel.modelInput || panel.modelFilterEditing) return
      const visible = filteredProviderModelEntries(panel)
      if (visible.length === 0) return
      const current = visible.findIndex((entry) => entry.index === panel.modelSelected)
      if (value === '\x1b[A' || value === '\x1bOA') {
        const next = current <= 0 ? 0 : current - 1
        panel.modelSelected = visible[next].index
        this.scheduleRender()
      } else if (value === '\x1b[B' || value === '\x1bOB') {
        const next = current === -1 ? 0 : Math.min(visible.length - 1, current + 1)
        panel.modelSelected = visible[next].index
        this.scheduleRender()
      }
      return
    }

    if (panel.view === 'discover') {
      if (panel.discoverFilterEditing) return
      const visible = filteredDiscoveryEntries(panel)
      if (visible.length === 0) return
      const current = visible.findIndex((entry) => entry.index === panel.candidateSelected)
      if (value === '\x1b[A' || value === '\x1bOA') {
        const next = current <= 0 ? 0 : current - 1
        panel.candidateSelected = visible[next].index
        this.scheduleRender()
      } else if (value === '\x1b[B' || value === '\x1bOB') {
        const next = current === -1 ? 0 : Math.min(visible.length - 1, current + 1)
        panel.candidateSelected = visible[next].index
        this.scheduleRender()
      }
      return
    }
  }

  async openPresetPicker() {
    try {
      const entries = (await this.ctx.agentPresets.list())
        .sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id))
      if (entries.length === 0) {
        this.log('error', 'no agent presets available', '/preset')
        this.scheduleRender()
        return
      }
      const selected = Math.max(0, entries.findIndex((entry) => entry.id === this.presetName))
      this.presetPicker = { entries, selected }
      this.scheduleRender()
    } catch (error) {
      this.log('error', error instanceof Error ? error.message : String(error), '/preset')
      this.scheduleRender()
    }
  }

  sessionHasProduced() {
    return sessionEvents(this.agent?.session).some((event) => ['turn/start', 'user/message', 'assistant/message', 'tool/call'].includes(event.type))
  }

  async choosePreset(id) {
    const agent = this.agent
    if (!id || !agent) return
    this.presetPicker = undefined
    if (this.sessionHasProduced()) {
      // Session is active — show a confirmation panel asking user to start new session
      this.presetConfirm = { requestedId: id, selected: 0 }
      this.scheduleRender()
      return
    }
    return runSessionSwitch(this, '/preset', async () => {
      if (this.agent !== agent) return
      const message = `switching preset · ${id}…`
      this.message = message
      this.scheduleRender()
      try {
        const presets = this.ctx.agentPresets
        let selectedId
        if (typeof presets.select === 'function') {
          selectedId = await presets.select(agent, id)
        } else {
          const preset = await presets.recompose(agent.ctx, id)
          if (this.agent !== agent) return
          selectedId = preset.id
          agent.session.append('agent-preset/selected', { agentPreset: selectedId })
        }
        if (this.agent !== agent) return
        this.presetName = selectedId
        void this.refreshSkills()
        this.log('ok', `agent preset · ${selectedId}`, '/preset')
      } catch (error) {
        if (this.agent === agent) this.log('error', error instanceof Error ? error.message : String(error), '/preset')
      } finally {
        if (this.agent === agent) {
          if (this.message === message) this.message = ''
          this.scheduleRender()
        }
      }
    })
  }

  openNewSessionConfirm() {
    if (!this.agent) return
    this.presetConfirm = {
      kind: 'new-session',
      requestedId: this.presetName ?? this.ctx.agentPresets.defaultId,
      selected: 0
    }
    this.scheduleRender()
  }

  extractReasoningBlocks(events) {
    const blocks = []
    for (const event of events ?? []) {
      if (event.type !== 'assistant/message') continue
      const reasoningText = reasoningOf(event.data?.message?.content)
      if (!reasoningText) continue
      blocks.unshift({
        key: `reason-${event.seq}`,
        seq: event.seq,
        lines: reasoningText.split('\n').length,
        text: reasoningText
      })
    }
    if (blocks.length > 20) blocks.length = 20
    return blocks
  }

  initResumeRecap(sessionEvents = []) {
    if (this.preferences?.autoRecap === false || !Array.isArray(sessionEvents) || sessionEvents.length === 0) return
    const summary = buildSessionRecapSummary(sessionEvents, 0)
    if (!summary) return
    const lastTurnEnd = sessionEvents.findLast?.((e) => e.type === 'turn/end') ?? sessionEvents.filter((e) => e.type === 'turn/end').pop()
    const lastSeq = lastTurnEnd?.seq ?? sessionEvents[sessionEvents.length - 1]?.seq ?? 0
    const fullText = `${safe(summary)} (disable recaps in /settings)`
    if (typeof this.appendLocalLogEntry === 'function') {
      this.appendLocalLogEntry({
        seq: lastSeq,
        time: Date.now(),
        type: 'local/log',
        data: {
          badge: '※ recap',
          text: fullText,
          level: 'ok'
        }
      })
    } else if (Array.isArray(this.localLog)) {
      const localId = (this.localLog.length || 0) + 1
      this.localLog.push({
        localId,
        localKey: `local-log-${localId}`,
        seq: lastSeq,
        time: Date.now(),
        type: 'local/log',
        data: {
          badge: '※ recap',
          text: fullText,
          level: 'ok'
        }
      })
      if (this.localLog.length > 200) this.localLog.shift()
    }
    this.lastRecappedSeq = lastSeq
  }

  commitSessionState({
    handle,
    skillOverrideDisposers,
    presetName,
    reasoningEffort,
    requestOverrideDispose,
    dangerGuardDispose,
    usage,
    permissionName,
    reasoningBlocks = [],
    isResumed = false,
    sessionEvents: restoredEvents = null
  }) {
    for (const controller of this.commandControllers ?? []) controller.abort()
    this.commandControllers?.clear()
    this.submissionTail = undefined
    this.handle = handle
    this.agent = handle.agent
    this.modelSelectionOperation = undefined
    this.variantPicker = undefined
    this.skillOverrideDisposers = skillOverrideDisposers ?? new Map()
    this.presetName = presetName
    this.reasoningEffort = reasoningEffort
    this.activeModel = undefined
    this.requestOverrideDispose = requestOverrideDispose
    this.dangerGuardDispose = dangerGuardDispose
    this.usage = usage
    this.permissionName = permissionName
    this.viewClearedSeq = 0
    this.historyStartIndex = 0
    const events = sessionEvents(handle.agent.session)
    this.lastCommittedSeq = events[events.length - 1]?.seq ?? 0

    this.reasoningBlocks = reasoningBlocks
    this.streaming = { text: '', reasoning: '', tool: undefined }
    this.streamBuffer = ''
    this.streamActionText = ''
    this.streamLoopStopped = false
    this.currentTurnReasoning = null
    this.reasoningAt = undefined
    this.turnStats = { speed: 0, durationMs: 0, active: false }
    this.turnStartTime = undefined
    this.turnStartOutputTokens = 0
    this.turnHeaderCommitted = false
    this.streamHeaderCommitted = false
    this.queuedSubmissions = []
    this.messageQueuePanel = undefined
    this.pendingImages = []
    this.imageReads?.clear()
    this.localLog = []
    this.localEventCounter = 0
    this.lastRecappedSeq = undefined
    this.clearAutoRecapTimer?.()
    // The outgoing session no longer delivers lifecycle events, so its
    // compaction projection, animation timer and in-flight suggestion must be
    // released here or the new session inherits a spinner that never clears.
    clearInterval(this.compactRotationTimer)
    this.compactRotationTimer = undefined
    this.harnessCompaction = undefined
    this.compacting = false
    this.compactState = undefined
    clearTimeout(this.autoCompactTimer)
    this.autoCompactTimer = undefined
    clearInterval(this.animationTimer)
    this.animationTimer = undefined
    this.clearPromptSuggestion?.()
    this.expandedKeys = new Set()
    this.statuslinePlanExpanded = false
    this.statuslinePlanIdentity = undefined
    this.taskPlanCache = undefined
    this.active = false
    this.focusedBlockKey = null
    this.baseTranscriptDocument = undefined
    this.baseTranscriptColumns = undefined
    this.needsLiveProjection = false
    this.transcriptProjectionPending = false
    this.statusRowsCache = undefined
    this.pastedTexts?.clear?.()
    this.pastedTextCounter = 0
    this.tuiShellJobIds?.clear?.()
    this.jobOutputCache?.clear?.()
    this.jobOutputOffsets?.clear()
    this.jobPanel = undefined
    if (this.questionPanel) this.finishQuestion(new Error('user cancelled the question'))
    this.installQuestionHandler?.()
    this.attachSessionJobController?.()

    if (isResumed && restoredEvents) {
      this.restoreImageAttachments?.(restoredEvents)
      if (typeof this.initResumeRecap === 'function') {
        this.initResumeRecap(restoredEvents)
      } else {
        TuiApp.prototype.initResumeRecap.call(this, restoredEvents)
      }
    } else {
      this.imageAttachments?.clear()
    }
    this.refreshContextTokens?.()
    reportTerminalSession(this.agent.session.header?.id)
  }

  async cleanupPreviousSession(previousHandle, previousRequestOverrideDispose, previousSkillOverrideDisposers, previousDangerGuardDispose) {
    try { previousRequestOverrideDispose?.() } catch {}
    try { previousDangerGuardDispose?.() } catch {}
    for (const disposeOverride of previousSkillOverrideDisposers?.values?.() ?? []) {
      try { disposeOverride() } catch {}
    }
    if (!previousHandle) return
    const session = previousHandle.agent.session
    let persisted = false
    try {
      persisted = await withTimeout(this.sessionsService?.flush?.(session), 500) === true
    } catch {}
    if (this.sessionListCache) {
      if (persisted) {
        const record = { header: session.header, live: true, persisted: true }
        this.sessionListCache.records = this.sessionListCache.records
          .filter((entry) => entry.header.id !== session.header.id)
          .concat(record)
      } else {
        // A failed/absent checkpoint cannot establish durable metadata. Let the
        // official listing resolve it next time instead of assuming persistence.
        this.sessionListCache = undefined
      }
    }
    this.sessionTitleCache?.delete(session.header?.id)
    try {
      await withTimeout(previousHandle.dispose?.(), 1000)
    } catch {}
  }

  async applyPresetConfirm(confirm) {
    const request = this.presetConfirm
    const id = request?.requestedId
    const isNewSession = request?.kind === 'new-session'
    this.presetConfirm = undefined
    if (!confirm || !id) {
      if (!confirm && id && isNewSession) {
        this.log('ok', 'New session cancelled.', '/new')
      } else if (!confirm && id) {
        this.log('ok', `Preset change cancelled. Start a new session to use preset "${id}".`, '/preset')
      }
      this.scheduleRender?.()
      return
    }
    if (typeof this.startNewSession === 'function') {
      await this.startNewSession({ presetId: id, source: isNewSession ? '/new' : '/preset' })
    } else {
      await TuiApp.prototype.startNewSession.call(this, { presetId: id, source: isNewSession ? '/new' : '/preset' })
    }
  }

  async startNewSession(options = {}) {
    return runSessionSwitch(this, options.source ?? '/new',
      () => TuiApp.prototype.performSessionSwitch.call(this, options))
  }

  async performSessionSwitch({ presetId, source = '/new' } = {}) {
    const isNewSession = source !== '/preset'
    const id = presetId ?? this.presetName ?? this.ctx.agentPresets.defaultId
    this.message = isNewSession ? 'starting new session…' : `switching preset · ${id}…`
    this.scheduleRender()
    let candidate
    let candidateSkillOverrides
    let candidateRequestOverrideDispose
    let candidateDangerGuardDispose
    try {
      const selection = this.ctx.agentDefaultModel.currentSelection()
      let skillOverrideDisposers
      const { agent, dispose } = await this.ctx.agents.create({
        sessionId: `session-${randomUUID()}`,
        meta: { cwd: process.cwd(), agentPreset: id },
        agentOptions: { ...selection },
        setup: async (agentCtx) => {
          await this.ctx.agentPresets.mount(agentCtx, id)
          skillOverrideDisposers = registerTuiSkillOverrides(agentCtx, this.preferences?.disabledSkills ?? DEFAULT_DISABLED_SKILLS)
        }
      })
      candidate = { agent, dispose }
      candidateSkillOverrides = skillOverrideDisposers ?? new Map()
      if (isNewSession) {
        const service = this.ctx.permissionPresets
        const sourceSession = this.agent?.session ?? this.handle?.agent?.session
        const permissionName = currentPermissionPreset(service, sourceSession) ?? this.permissionName
        // "custom" describes a combination of policies, never a writable preset.
        if (permissionName && permissionName !== 'custom') service.set(agent.session, permissionName)
      }
      const candidatePresetName = this.ctx.agentPresets.composedPreset(agent.ctx) ?? id
      const candidateEvents = await readSessionEvents(agent.session)
      const candidatePermissionName = permissionFromEvents(candidateEvents, currentPermissionPreset(this.ctx.permissionPresets, agent.session))
      const candidateUsage = foldUsage(candidateEvents)
      candidateRequestOverrideDispose = this.createRequestOverride(agent)
      candidateDangerGuardDispose = await this.createDangerGuardDisposer(agent)

      this.stopLocalBackgroundJobs?.()
      const previousHandle = this.handle
      const previousRequestOverrideDispose = this.requestOverrideDispose
      const previousSkillOverrideDisposers = this.skillOverrideDisposers
      const previousDangerGuardDispose = this.dangerGuardDispose

      this.commitSessionState({
        handle: candidate,
        skillOverrideDisposers: candidateSkillOverrides,
        presetName: candidatePresetName,
        reasoningEffort: selection.reasoningEffort,
        requestOverrideDispose: candidateRequestOverrideDispose,
        dangerGuardDispose: candidateDangerGuardDispose,
        usage: candidateUsage,
        permissionName: candidatePermissionName,
        reasoningBlocks: [],
        isResumed: false
      })

      await this.cleanupPreviousSession(previousHandle, previousRequestOverrideDispose, previousSkillOverrideDisposers, previousDangerGuardDispose)

      void this.refreshSkills()
      this.log('ok', isNewSession ? (source === '/clear' ? 'Session cleared. New session started.' : 'New session started.') : `New session started with preset "${id}"`, source)
      try {
        this.repaint(true)
      } catch (error) {
        this.log('error', `session started but failed to render: ${error instanceof Error ? error.message : String(error)}`, source)
      }
    } catch (error) {
      if (candidate && this.handle?.agent !== candidate.agent) {
        try { candidateRequestOverrideDispose?.() } catch {}
        try { candidateDangerGuardDispose?.() } catch {}
        for (const disposeOverride of candidateSkillOverrides?.values?.() ?? []) {
          try { disposeOverride() } catch {}
        }
        try {
          await withTimeout(candidate.dispose?.(), 1000)
        } catch {}
      }
      this.log('error', error instanceof Error ? error.message : String(error), source)
    } finally {
      this.message = ''
      this.scheduleRender()
    }
  }

  attachSessionJobController() {
    // Register under the active Agent scope, including presets without model-side job tools.
    this.agent?.ctx?.get?.('jobs')?.attachController?.('dsh-omc-tui')
  }

  installJobsEvents() {
    const service = this.jobsService
    if (typeof service?.events?.subscribe === 'function') {
      this.attachSessionJobController()
      this.disposers.push(service.events.subscribe({ owners: 'all' }, (event) => {
        const owner = event.owner ?? event.job?.owner
        if (owner !== undefined && owner !== this.agent?.id) return
        if (event.job?.attached === true) return
        if (event.type === 'output') {
          if (this.jobPanel?.outputJobId === event.id && this.selectedJob()?.id === event.id) {
            void this.readSelectedJob()
          }
          return
        }
        if (event.type === 'removed') {
          this.jobOutputCache.delete(event.job.id)
          this.jobOutputOffsets?.delete(event.job.id)
        }
        if (this.jobPanel) void this.refreshJobsPanel()
        else this.scheduleRender()
        this.ensureJobStatusTimer()
      }))
    } else if (typeof service?.onJobsChanged === 'function') {
      this.disposers.push(service.onJobsChanged(() => {
        if (this.jobPanel) void this.refreshJobsPanel().then(() => this.pollOpenShellOutput(true))
        else this.scheduleRender()
        this.ensureJobStatusTimer()
      }))
    }
    if (service) this.ensureJobStatusTimer()
  }

  async refreshJobsPanel() {
    if (!this.jobPanel) return
    try {
      const selectedId = this.jobPanel.view === 'shell'
        ? this.jobPanel.outputJobId
        : this.jobPanel.selectedJobId ?? this.jobPanel.entries[this.jobPanel.selected]?.id
      const entries = this.orderJobEntries(this.jobSnapshots())
      this.jobPanel.entries = entries
      const activity = this.taskActivitySnapshots()
      this.jobPanel.activities = activity.activities
      this.jobPanel.activitiesTruncated = activity.truncated
      const plan = this.taskPlanSnapshots()
      this.jobPanel.tasks = plan.tasks
      this.jobPanel.planUnavailable = plan.seen && !plan.available
      const selectedIndex = selectedId ? entries.findIndex((entry) => entry.id === selectedId) : -1
      this.jobPanel.selected = selectedIndex >= 0
        ? selectedIndex
        : Math.min(this.jobPanel.selected, Math.max(0, entries.length - 1))
      this.jobPanel.selectedJobId = entries[this.jobPanel.selected]?.id
      if (this.jobPanel.outputJobId && !entries.some((entry) => entry.id === this.jobPanel.outputJobId)) {
        this.jobPanel.readRequestId = (this.jobPanel.readRequestId ?? 0) + 1
        this.jobPanel.outputBusy = false
        this.jobPanel.outputJobId = undefined
        this.jobPanel.output = undefined
        this.jobPanel.outputError = undefined
        this.jobPanel.view = 'list'
      }
      if (this.jobPanel.outputJobId) {
        this.jobPanel.output = this.jobOutputCache.get(this.jobPanel.outputJobId) ?? this.jobPanel.output
      }
    } catch {
      this.jobPanel.entries = []
      this.jobPanel.selected = 0
    }
    this.scheduleRender()
  }

  openJobsPanel() {
    this.openTasksPanel('jobs')
  }

  openTasksPanel(tab = 'plan') {
    const snapshots = this.orderJobEntries(this.jobSnapshots())
    const activity = this.taskActivitySnapshots()
    const plan = this.taskPlanSnapshots()
    this.jobPanel = {
      tab,
      view: 'list',
      entries: snapshots,
      activities: activity.activities,
      activitiesTruncated: activity.truncated,
      tasks: plan.tasks,
      planUnavailable: plan.seen && !plan.available,
      selected: 0,
      selectedJobId: snapshots[0]?.id,
      outputJobId: undefined,
      output: undefined,
      outputBusy: false,
      outputError: undefined,
      outputFollow: true,
      outputNewLines: 0,
      outputScroll: 0
    }
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true)
      process.stdin.resume()
    }
    this.scheduleRender(true)
  }

  setTaskPanelTab(tab) {
    if (!this.jobPanel || this.jobPanel.tab === tab) return
    this.jobPanel.tab = tab
    if (tab === 'plan') {
      this.jobPanel.view = 'list'
      const plan = this.taskPlanSnapshots()
      this.jobPanel.tasks = plan.tasks
      this.jobPanel.planUnavailable = plan.seen && !plan.available
      this.scheduleRender()
      return
    }
    void this.refreshJobsPanel()
  }

  normalizeJobSnapshot(job) {
    if (!job || typeof job !== 'object') return undefined
    const id = job.id ?? job.jobId
    if (id === undefined || id === null) return undefined
    const kind = job.kind ?? job.type ?? 'job'
    const label = job.label ?? job.name ?? job.title
    return {
      ...job,
      id: String(id),
      kind: String(kind),
      status: String(job.status ?? 'unknown'),
      ...(label !== undefined ? { label: String(label) } : {}),
      detail: String(job.detail ?? label ?? kind)
    }
  }

  jobSnapshots({ includeAttached = false } = {}) {
    let remote = []
    try {
      const service = this.jobsService
      remote = service?.list?.(jobCaller(service, this.agent)) ?? []
    } catch {}
    const normalizedRemote = (Array.isArray(remote) ? remote : [])
      .filter((job) => includeAttached || job?.attached !== true)
      .map((job) => this.normalizeJobSnapshot(job))
      .filter(Boolean)
    const local = (this.localBackgroundJobs ?? []).map((job) => ({
      id: job.id,
      kind: 'bash',
      label: `$ ${job.command}`,
      status: job.status,
      detail: job.command,
      output: job.output,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      elapsedMs: job.elapsedMs,
      durationMs: job.durationMs,
      local: true
    }))
    return [...normalizedRemote, ...local]
  }

  taskActivitySnapshots() {
    const events = sessionEvents(this.agent?.session)
    const start = Math.max(0, events.length - 240)
    const activities = groupActivitySpans(events.slice(start))
      .filter((item) => item.kind === 'activity' && item.span?.calls?.length > 0)
      .slice(-12)
      .map(({ span }) => ({
        id: span.key,
        kind: 'activity',
        status: span.state === 'live' ? 'running' : span.summary?.errorCount > 0 ? 'failed' : 'completed',
        detail: span.summary?.summaryText ?? 'tool activity',
        startedAt: span.startTime,
        finishedAt: span.state === 'live' ? undefined : span.endTime,
        durationMs: span.summary?.durationMs
      }))
    return { activities, truncated: start > 0 }
  }

  taskPlanSnapshots() {
    const session = this.agent?.session
    const cached = this.taskPlanCache
    const seq = session?.seq
    if (cached && cached.session === session && Number.isInteger(seq) && cached.seq === seq) return cached.plan
    const events = sessionEvents(session)
    const last = events.at(-1)
    if (cached && cached.session === session && cached.length === events.length && cached.lastSeq === last?.seq) return cached.plan
    let plan = { seen: false, available: false, tasks: [] }
    // Harness retains the last checklist through turn/end, then clears it at
    // turn/start. Never revive an older turn via the legacy PTC fallback.
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (event.type === 'turn/start') break
      if (event.type === 'todo/write' && Array.isArray(event.data?.todos)) {
        plan = {
          seen: true,
          available: true,
          tasks: event.data.todos.map((todo) => ({ content: todo.content, status: todo.status }))
        }
        break
      }
      if (plan.seen || event.type !== 'tool/call' || !/^run_?code$/i.test(String(event.data?.name ?? ''))) continue
      const rawArgs = event.data?.arguments ?? event.data?.args
      try {
        const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs
        plan = todoPlanFromRunCode(args?.code ?? args?.script ?? args?.source)
      } catch {
        continue
      }
    }
    this.taskPlanCache = { session, seq, length: events.length, lastSeq: last?.seq, plan }
    return plan
  }

  runningExitJobs() {
    const agentRunning = this.agent?.status === 'running'
    const jobs = this.jobSnapshots({ includeAttached: !agentRunning }).filter(isRunningJob)
    if (agentRunning) {
      jobs.push({
        id: 'current-agent-turn',
        kind: 'agent',
        detail: this.streaming.tool?.name ? `Current tool: ${this.streaming.tool.name}` : 'Current agent turn',
        status: 'running'
      })
    }
    if (this.activeBash && isRunningJob(this.activeBash)) {
      jobs.push({
        id: this.activeBash.id,
        kind: 'bash',
        detail: this.activeBash.command,
        status: this.activeBash.status,
        local: true
      })
    }
    return jobs
  }

  requestQuit(code = 0) {
    if (this.exitConfirm) return
    const runningJobs = this.runningExitJobs()
    if (runningJobs.length === 0) {
      void this.quit(code)
      return
    }
    this.exitConfirm = { code, selected: 0, runningJobs }
    this.scheduleRender()
  }

  applyExitConfirm(action) {
    const request = this.exitConfirm
    this.exitConfirm = undefined
    if (!request || action === 'cancel') {
      this.scheduleRender()
      return
    }
    void this.quit(request.code)
  }

  orderJobEntries(entries) {
    const rank = (status) => {
      if (status === 'running' || status === 'stopping') return 0
      if (status === 'failed' || status === 'killed') return 1
      if (status === 'completed') return 2
      return 3
    }
    return entries
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => rank(a.entry.status) - rank(b.entry.status) || (a.entry.startedAt ?? a.index) - (b.entry.startedAt ?? b.index))
      .map(({ entry }) => entry)
  }

  ensureJobStatusTimer() {
    if (this.statuslineJobTimer) return
    this.statuslineJobTimer = setInterval(() => {
      const running = this.jobSnapshots().some((job) => job.status === 'running' || job.status === 'stopping')
      if (!running) {
        clearInterval(this.statuslineJobTimer)
        this.statuslineJobTimer = undefined
        return
      }
      this.pollOpenShellOutput()
      this.scheduleRender()
    }, 1000)
  }

  signalLocalJob(job, signal) {
    if (!job?.child || !isRunningJob(job)) return
    try {
      if (process.platform !== 'win32' && Number.isInteger(job.child.pid)) process.kill(-job.child.pid, signal)
      else job.child.kill(signal)
    } catch {
      try { job.child.kill(signal) } catch {}
    }
  }

  async stopLocalJob(job) {
    if (!job?.child || !isRunningJob(job)) return
    job.stopRequested = true
    job.status = 'stopping'
    this.signalLocalJob(job, 'SIGTERM')
    try {
      await withTimeout(Promise.resolve(job.done).catch(() => undefined), 1500)
    } catch {}
    if (isRunningJob(job)) {
      this.signalLocalJob(job, 'SIGKILL')
      try {
        await withTimeout(Promise.resolve(job.done).catch(() => undefined), 250)
      } catch {}
    }
  }

  async stopRunningJobs() {
    const localJobs = []
    if (this.activeBash) localJobs.push(this.activeBash)
    localJobs.push(...(this.localBackgroundJobs ?? []))
    const localIds = new Set(localJobs.map((job) => String(job.id)))
    const remoteJobs = this.jobSnapshots({ includeAttached: true })
      .filter((job) => isRunningJob(job) && !localIds.has(String(job.id)))
    const stopLocal = localJobs.map((job) => this.stopLocalJob(job))
    const service = this.jobsService
    const caller = jobCaller(service, this.agent)
    if (remoteJobs.length > 0 && typeof service?.kill !== 'function') {
      throw new Error(`cannot stop ${remoteJobs.length} remote background job${remoteJobs.length === 1 ? '' : 's'}: jobsService.kill is not available`)
    }
    const stopRemote = typeof service?.kill === 'function'
      ? remoteJobs.map(async (job) => {
        await withTimeout(
          service.kill(job.id, caller, 'session exited'),
          5000,
          { rejectOnTimeout: true, errorMessage: `timed out stopping job ${job.id}` }
        )
      })
      : []
    if (this.agent?.status === 'running') {
      try { this.agent.cancel({ kind: 'user' }) } catch {}
    }
    const results = await Promise.allSettled([...stopLocal, ...stopRemote])
    const failed = results.filter((result) => result.status === 'rejected')
    if (failed.length > 0) {
      const reason = failed[0].reason
      throw new Error(`Could not stop ${failed.length} background ${failed.length === 1 ? 'job' : 'jobs'}: ${reason instanceof Error ? reason.message : String(reason)}`)
    }
    this.activeBash = undefined
    this.localBackgroundJobs = []
    this.jobOutputCache?.clear()
    this.jobOutputOffsets?.clear()
  }

  stopLocalBackgroundJobs() {
    const jobs = []
    if (this.activeBash) jobs.push(this.activeBash)
    jobs.push(...(this.localBackgroundJobs ?? []))
    for (const job of jobs) {
      if (!job.child || (job.status !== 'running' && job.status !== 'stopping')) continue
      job.stopRequested = true
      job.status = 'stopping'
      this.signalLocalJob(job, 'SIGTERM')
    }
    this.activeBash = undefined
    this.localBackgroundJobs = []
    this.jobOutputCache?.clear()
    this.jobOutputOffsets?.clear()
  }

  selectJob(index) {
    if (!this.jobPanel) return
    if (this.jobPanel.view === 'shell') return
    const next = Math.max(0, Math.min(index, Math.max(0, this.jobPanel.entries.length - 1)))
    if (next !== this.jobPanel.selected) {
      this.jobPanel.readRequestId = (this.jobPanel.readRequestId ?? 0) + 1
      this.jobPanel.outputBusy = false
      this.jobPanel.selected = next
      this.jobPanel.selectedJobId = this.jobPanel.entries[next]?.id
      const outputJobId = this.jobPanel.selectedJobId
      this.jobPanel.outputJobId = this.jobOutputCache.has(outputJobId) ? outputJobId : undefined
      this.jobPanel.output = outputJobId ? this.jobOutputCache.get(outputJobId) : undefined
      this.jobPanel.outputError = undefined
      this.jobPanel.outputNewLines = 0
      this.jobPanel.outputScroll = 0
    }
    this.scheduleRender()
  }

  selectedJob() {
    if (!this.jobPanel) return undefined
    return this.jobPanel.entries[this.jobPanel.selected]
  }

  inspectSelectedJob() {
    const panel = this.jobPanel
    const entry = this.selectedJob()
    if (!panel || !entry) return
    if (isShellJob(entry)) {
      panel.view = 'shell'
      panel.outputJobId = entry.id
      panel.outputFollow = true
      panel.outputNewLines = 0
      panel.outputScroll = 0
      this.scheduleRender()
      if (typeof this.jobsService?.readAt === 'function' || this.isTuiShellJob(entry)) return this.readSelectedJob()
      return
    }
    return this.readSelectedJob()
  }

  isTuiShellJob(entry) {
    if (!entry) return false
    return this.tuiShellJobIds?.has(String(entry.id)) || (this.localBackgroundJobs ?? []).some((job) => job.id === entry.id)
  }

  pollOpenShellOutput(includeTerminal = false) {
    const panel = this.jobPanel
    const entry = this.selectedJob()
    if (!panel || panel.view !== 'shell' || !panel.outputFollow || panel.outputBusy || !isShellJob(entry) || !this.isTuiShellJob(entry)) return
    if ((this.localBackgroundJobs ?? []).some((job) => job.id === entry.id)) return
    if (!includeTerminal && !isRunningJob(entry)) return
    void this.readSelectedJob()
  }

  jobOutputLines() {
    const panel = this.jobPanel
    if (!panel?.outputJobId) return []
    const columns = Math.max(24, process.stdout.columns || 80)
    const width = panel.view === 'shell'
      ? Math.max(12, columns - 6)
      : Math.max(24, columns - 4)
    const output = safe(panel.output ?? '').replace(/\t/g, '    ')
    if (!output) return []
    const lines = output.split(/\r?\n/)
    if (output.endsWith('\n')) lines.pop()
    return lines.flatMap((line) => wrap(line, width))
  }

  jobOutputPageSize() {
    const rows = process.stdout.rows || 24
    const capacity = Math.max(6, Math.min(16, rows - 7))
    return capacity < 10
      ? Math.max(1, capacity - 5)
      : Math.min(6, Math.max(1, capacity - 9))
  }

  scrollJobOutput(direction) {
    const panel = this.jobPanel
    if (!panel?.outputJobId) return false
    const lineCount = this.jobOutputLines().length
    const pageSize = this.jobOutputPageSize()
    const page = Math.max(1, pageSize - 1)
    const maxStart = Math.max(0, lineCount - pageSize)
    const scroll = Number(panel.outputScroll)
    const current = panel.outputFollow === false
      ? Math.min(maxStart, Number.isFinite(scroll) ? Math.max(0, scroll) : maxStart)
      : maxStart
    const next = direction < 0 ? Math.max(0, current - page) : Math.min(maxStart, current + page)
    panel.outputScroll = next
    panel.outputFollow = next >= maxStart
    panel.outputNewLines = 0
    this.scheduleRender()
    return true
  }

  jobOutputText(result) {
    const output = result?.text ?? result?.output ?? result ?? ''
    if (typeof output === 'string') return output
    if (Array.isArray(output)) return textOf(output)
    try {
      return JSON.stringify(output)
    } catch {
      return String(output)
    }
  }

  appendJobOutput(id, text) {
    if (!(this.jobOutputCache instanceof Map)) this.jobOutputCache = new Map()
    const delta = String(text ?? '')
    if (!delta || delta === '(no new output)') return this.jobOutputCache.get(id) ?? ''
    const previous = this.jobOutputCache.get(id) ?? ''
    const joined = `${previous}${delta}`
    const capped = joined.length > 65536 ? joined.slice(-65536) : joined
    this.jobOutputCache.set(id, capped)
    return capped
  }

  appendLocalBashOutput(job, text) {
    const limit = 32000
    const combined = `${job.output ?? ''}${String(text ?? '')}`
    const dropped = Math.max(0, combined.length - limit)
    job.output = dropped > 0 ? combined.slice(dropped) : combined
    job.outputBaseOffset = (job.outputBaseOffset ?? 0) + dropped
  }

  readLocalBashOutput(job) {
    const output = String(job?.output ?? '')
    const base = Number.isFinite(job?.outputBaseOffset) ? job.outputBaseOffset : 0
    const end = base + output.length
    const requested = Number.isFinite(job?.readOffset) ? job.readOffset : base
    const cursor = Math.max(base, Math.min(requested, end))
    job.readOffset = end
    return output.slice(cursor - base)
  }

  captureLocalBashOutput(job, text) {
    this.appendLocalBashOutput(job, text)
    if (this.activeBash === job) this.scheduleRender()
    job.harnessJob?.append(text)
    if (!job.jobsManaged) this.updateLocalJobOutput(job, text)
  }

  updateLocalJobOutput(job, delta = '') {
    if (!this.jobPanel || this.jobPanel.outputJobId !== job.id) return
    const next = job.output ?? ''
    this.jobOutputCache.set(job.id, next.length > 65536 ? next.slice(-65536) : next)
    this.jobPanel.output = this.jobOutputCache.get(job.id)
    if (this.jobPanel.outputFollow === false) {
      const addedLines = String(delta).split(/\r?\n/).length - 1
      if (addedLines > 0) this.jobPanel.outputNewLines = (this.jobPanel.outputNewLines ?? 0) + addedLines
    }
    this.scheduleRender()
  }

  async readSelectedJob() {
    const panel = this.jobPanel
    const entry = this.selectedJob()
    if (!panel || !entry) return
    if (panel.outputBusy) return
    const agent = this.agent
    const requestId = (panel.readRequestId ?? 0) + 1
    panel.readRequestId = requestId
    const local = (this.localBackgroundJobs ?? []).find((j) => j.id === entry.id)
    if (local) {
      panel.outputJobId = local.id
      const localOutput = local.output || ''
      this.jobOutputCache.set(local.id, localOutput.length > 65536 ? localOutput.slice(-65536) : localOutput)
      panel.output = this.jobOutputCache.get(local.id) || '(no output yet)'
      panel.outputBusy = false
      panel.outputError = undefined
      if (panel.outputFollow !== false) {
        panel.outputNewLines = 0
        panel.outputScroll = 0
      }
      this.scheduleRender()
      return
    }
    const service = this.jobsService
    const canObserve = typeof service?.readAt === 'function'
    if (!canObserve && typeof service?.read !== 'function') {
      const sameOutput = panel.outputJobId === entry.id
      panel.outputJobId = entry.id
      panel.outputError = 'job output reading is not available in this profile'
      if (!sameOutput) panel.output = this.jobOutputCache?.get(entry.id)
      this.scheduleRender()
      return
    }
    const sameOutput = panel.outputJobId === entry.id
    panel.outputJobId = entry.id
    panel.outputBusy = true
    panel.outputError = undefined
    if (!sameOutput) panel.output = undefined
    this.scheduleRender()
    try {
      const caller = jobCaller(service, agent)
      const result = canObserve
        ? service.readAt(entry.id, this.jobOutputOffsets?.get(entry.id) ?? 0, caller)
        : await service.read(entry.id, caller)
      if (this.agent !== agent) return
      const outputText = canObserve
        ? `${result.lossy ? '[Earlier job output is no longer available]\n' : ''}${result.chunks.map(({ text }) => text).join('')}`
        : this.jobOutputText(result)
      const previousOutput = this.jobOutputCache?.get(entry.id) ?? ''
      const snapshot = canObserve ? service.get?.(entry.id, caller) : result?.snapshot ?? result?.job
      const job = snapshot ? this.normalizeJobSnapshot(snapshot) : undefined
      // Producers signal streaming through their own `readOutput` capability,
      // which the snapshot does not expose, so decide by content: a settled
      // stream still returns a consumed delta and a final-output job returns
      // its whole output. Never let a read shrink the cached log.
      const settled = job && !isRunningJob(job)
      const replaceOutput = !canObserve && settled && outputText.length >= previousOutput.length
      let nextOutput
      if (replaceOutput && outputText) {
        if (!this.jobOutputCache) this.jobOutputCache = new Map()
        this.jobOutputCache.set(entry.id, outputText.length > 65536 ? outputText.slice(-65536) : outputText)
        nextOutput = this.jobOutputCache.get(entry.id)
      } else {
        nextOutput = (typeof this.appendJobOutput === 'function'
          ? this.appendJobOutput(entry.id, outputText)
          : outputText) || previousOutput
      }
      if (canObserve) {
        this.jobOutputOffsets ??= new Map()
        this.jobOutputOffsets.set(entry.id, result.next)
      }
      nextOutput ||= '(no output yet)'
      if (this.jobPanel !== panel || panel.readRequestId !== requestId || panel.outputJobId !== entry.id) return
      panel.output = nextOutput
      if (panel.outputFollow === false) {
        const receivedDelta = outputText !== '' && outputText !== '(no new output)'
        const changed = replaceOutput ? nextOutput !== previousOutput : receivedDelta
        const addedLines = outputText.split(/\r?\n/).length - 1
        if (changed && addedLines > 0) panel.outputNewLines = (panel.outputNewLines ?? 0) + addedLines
      } else {
        panel.outputNewLines = 0
        panel.outputScroll = 0
      }
      if (job) panel.entries = panel.entries.map((item) => item.id === job.id ? job : item)
    } catch (error) {
      if (this.jobPanel !== panel || panel.readRequestId !== requestId) return
      panel.outputError = error instanceof Error ? error.message : String(error)
    } finally {
      if (this.jobPanel === panel && panel.readRequestId === requestId) {
        panel.outputBusy = false
        this.scheduleRender()
      }
    }
  }

  async killSelectedJob() {
    const panel = this.jobPanel
    const entry = this.selectedJob()
    if (!panel || !entry) return
    const local = (this.localBackgroundJobs ?? []).find((j) => j.id === entry.id)
    if (local) {
      if (local.child && isRunningJob(local)) {
        void this.stopLocalJob(local)
          .then(() => { if (this.jobPanel === panel) void this.refreshJobsPanel() })
          .catch(() => {})
        panel.entries = this.orderJobEntries(this.jobSnapshots())
        this.log('ok', `Stopping job ${local.id}`, 'k')
      } else {
        this.log('ok', `Job ${local.id} is already finished`, 'k')
      }
      this.scheduleRender()
      return
    }
    const service = this.jobsService
    if (typeof service?.kill !== 'function') {
      const sameOutput = panel.outputJobId === entry.id
      panel.outputJobId = entry.id
      panel.outputError = 'job cancellation is not available in this profile'
      if (!sameOutput) panel.output = this.jobOutputCache?.get(entry.id)
      this.scheduleRender()
      return
    }
    const requestId = (panel.readRequestId ?? 0) + 1
    panel.readRequestId = requestId
    const sameOutput = panel.outputJobId === entry.id
    panel.outputJobId = entry.id
    panel.outputBusy = true
    panel.outputError = undefined
    if (!sameOutput) panel.output = this.jobOutputCache?.get(entry.id)
    this.scheduleRender()
    try {
      const result = await service.kill(entry.id, jobCaller(service, this.agent), 'cancelled from TUI')
      if (this.jobPanel !== panel || panel.readRequestId !== requestId || panel.outputJobId !== entry.id) return
      const outcome = result === 'already-finished' || result?.outcome === 'already-finished'
        ? 'already finished'
        : 'cancellation requested'
      this.log('ok', `${outcome} · ${entry.id}`, 'job')
      const snapshot = result?.snapshot ?? result?.job
      const job = snapshot ? this.normalizeJobSnapshot(snapshot) : undefined
      const entries = job
        ? panel.entries.map((item) => item.id === job.id ? job : item)
        : this.jobSnapshots()
      panel.entries = this.orderJobEntries(entries)
      const selectedIndex = panel.entries.findIndex((item) => item.id === entry.id)
      panel.selected = selectedIndex >= 0 ? selectedIndex : Math.min(panel.selected, Math.max(0, panel.entries.length - 1))
      panel.selectedJobId = panel.entries[panel.selected]?.id
    } catch (error) {
      if (this.jobPanel !== panel || panel.readRequestId !== requestId || panel.outputJobId !== entry.id) return
      panel.outputError = error instanceof Error ? error.message : String(error)
    } finally {
      if (this.jobPanel === panel && panel.readRequestId === requestId) {
        panel.outputBusy = false
        this.scheduleRender()
      }
    }
  }

  recentUsage() {
    const events = sessionEvents(this.agent?.session)
    let start = -1
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index].type === 'turn/start') {
        start = index
        break
      }
    }
    let calls = start >= 0 ? events.slice(start + 1).filter((event) => event.type === 'tool/call') : []
    if (calls.length === 0) {
      calls = events.filter((event) => event.type === 'tool/call').slice(-10)
    }
    const tools = [...new Set(calls.map((event) => String(event.data?.name ?? '').trim()).filter(Boolean))]
    const skills = []
    for (const event of calls) {
      const name = String(event.data?.name ?? '')
      if (!/skill/i.test(name)) continue
      let args = {}
      try {
        const parsed = JSON.parse(event.data?.arguments ?? '{}')
        if (parsed && typeof parsed === 'object') args = parsed
      } catch {
        // The arguments may still be streaming or intentionally opaque.
      }
      const skill = args.name ?? args.skill ?? args.skillName
      skills.push(String(skill ?? name).replace(/^.*tool[-_]/i, ''))
    }
    return {
      tools: tools.slice(-3),
      toolDetails: (() => {
        const describeCall = (call) => {
          const callIndex = events.lastIndexOf(call)
          const callId = toolCallId(call.data)
          const result = events.slice(callIndex + 1).find((event) => {
            if (event.type !== 'tool/result') return false
            const resultId = toolCallId(event.data)
            return callId === undefined || resultId === undefined || resultId === callId
          })
          const isError = result && toolResultFailure(result.data)
          const isPending = !result && this.active
          const rawName = String(call.data?.name ?? 'tool')
          const normalizedName = rawName.toLowerCase()
          let icon = '✓'
          if (isError) icon = '!'
          else if (result && shellResultPromoted(rawName, result.data, this.agent?.session, events)) icon = '→'
          else if (isPending) icon = '◐'
          let action = rawName
          let target = ''
          let args = {}
          try {
            const rawArgs = call.data?.arguments ?? call.data?.args
            const parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed
          } catch {}

          const targetPath = args.TargetFile ?? args.AbsolutePath ?? args.path ?? args.file ?? args.filePath ?? args.filename ?? args.DirectoryPath
          const targetCmd = args.CommandLine ?? args.command ?? args.cmd
          const targetQuery = args.Query ?? args.query ?? args.pattern

          if (normalizedName.includes('replace') || normalizedName.includes('write') || normalizedName.includes('edit')) {
            action = 'Edit'
            if (typeof targetPath === 'string' && targetPath) target = `: ${targetPath.split(/[/\\]/).pop()}`
          } else if (normalizedName.includes('read') || normalizedName.includes('view')) {
            action = 'Read'
            if (typeof targetPath === 'string' && targetPath) target = `: ${targetPath.split(/[/\\]/).pop()}`
          } else if (normalizedName.includes('grep') || normalizedName.includes('search')) {
            action = 'Grep'
            if (targetQuery) target = `: "${String(targetQuery).slice(0, 12)}"`
          } else if (normalizedName === 'pwsh' || /command|bash|exec|run/.test(normalizedName)) {
            action = 'Exec'
            if (targetCmd) target = `: ${String(targetCmd).split(' ')[0]}`
          } else if (normalizedName.includes('skill')) {
            action = 'Skill'
            const sName = args.name ?? args.skill ?? args.skillName
            if (sName) target = `: ${sName}`
          } else {
            action = rawName.replace(/^dsh[-_]/, '').replace(/^tool[-_]/, '')
            if (typeof targetPath === 'string' && targetPath) target = `: ${targetPath.split(/[/\\]/).pop()}`
          }

          return { icon, action, target }
        }

        const grouped = new Map()
        for (const call of calls.slice(-12)) {
          const detail = describeCall(call)
          const existing = grouped.get(detail.action)
          if (!existing) {
            grouped.set(detail.action, { ...detail, count: 1 })
          } else {
            grouped.delete(detail.action)
            grouped.set(detail.action, {
              ...existing,
              icon: detail.icon,
              target: detail.target || existing.target,
              count: existing.count + 1
            })
          }
        }
        return [...grouped.values()].slice(-3).map(({ icon, action, target, count }) =>
          `${icon} ${action}${count > 1 ? ` ×${count}` : ''}${target}${icon === '→' ? ' · background' : ''}`
        )
      })(),
      skills: [...new Set(skills)].slice(-2),
      jobs: this.jobSnapshots().filter((job) => job.status === 'running' || job.status === 'stopping')
    }
  }

  currentEffort() {
    const selection = currentModelSelection(this.agent, this.activeModel) ?? this.ctx?.agentDefaultModel?.currentSelection?.()
    const effort = typeof this.agent?.model?.current === 'function'
      ? selection?.reasoningEffort
      : this.activeModel ? this.reasoningEffort : this.reasoningEffort ?? selection?.reasoningEffort
    return !effort || String(effort).toLowerCase() === 'default' ? 'provider' : String(effort)
  }

  planModeService() {
    return this.agent?.ctx?.get?.('planMode') ?? this.ctx.get?.('planMode')
  }

  async togglePlanMode() {
    try {
      const service = this.planModeService()
      const current = service?.get?.(this.agent) ?? { active: false, pending: undefined }
      const isActive = current.pending ?? current.active
      const next = !isActive
      if (typeof service?.set !== 'function' && typeof service?.toggle !== 'function') {
        throw new Error('plan mode service unavailable')
      }
      if (typeof service.set === 'function') await service.set(this.agent, next)
      else await service.toggle(this.agent)
      const confirmed = service.get?.(this.agent)
      const active = confirmed?.pending ?? confirmed?.active ?? next
      this.log('ok', `switched to ${active ? 'PLAN' : 'BUILD'} mode`, '/plan')
    } catch (error) {
      this.log('error', `failed to switch plan mode: ${error instanceof Error ? error.message : String(error)}`, '/plan')
    }
    this.scheduleRender()
  }

  openSkillsPanel() {
    this.skillsPanel = { selected: 0 }
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true)
      process.stdin.resume()
    }
    this.scheduleRender()
  }

  async toggleSelectedSkill() {
    const skill = this.skills?.[this.skillsPanel?.selected]
    if (!skill || !this.settingsScope) return
    const disabled = new Set(this.preferences.disabledSkills ?? [])
    const isDisabled = disabled.has(skill.name)
    if (isDisabled) disabled.delete(skill.name)
    else disabled.add(skill.name)
    const next = [...disabled].sort()

    if (isDisabled) {
      try {
        await this.settingsScope.update({ disabledSkills: next })
        this.skillOverrideDisposers.get(skill.name)?.()
        this.skillOverrideDisposers.delete(skill.name)
        this.preferences = { ...this.preferences, disabledSkills: next }
        this.log('ok', `skill on · ${skill.name}`, '/skills')
      } catch (error) {
        this.log('error', error instanceof Error ? error.message : String(error), '/skills')
      }
    } else {
      const disposer = registerTuiSkillOverrides(this.agent?.ctx ?? {}, [skill.name]).get(skill.name)
      if (!disposer) {
        this.log('error', `unable to disable skill ${skill.name}`, '/skills')
      } else {
        try {
          await this.settingsScope.update({ disabledSkills: next })
          this.skillOverrideDisposers.set(skill.name, disposer)
          this.preferences = { ...this.preferences, disabledSkills: next }
          this.log('ok', `skill off · ${skill.name}`, '/skills')
        } catch (error) {
          disposer()
          this.log('error', error instanceof Error ? error.message : String(error), '/skills')
        }
      }
    }
    await this.refreshSkills()
  }

  async openPicker() {
    try {
      this.beginResumeTrace?.()
      const listAt = performance.now()
      const records = await TuiApp.prototype.listSessionRecords.call(this)
      this.resumePhase?.('list-sessions', listAt)
      const filterAt = performance.now()
      const cwd = this.agent?.session?.header?.cwd ?? process.cwd()
      const sessions = records
        .filter((record) => {
          if (!record.persisted || record.live || isSubagentSession(record)) return false
          const sessionCwd = record.header?.cwd ?? record.cwd
          return sessionCwd === undefined || sessionCwd === cwd
        })
        .sort((a, b) => (this.mru[b.header.id] ?? b.header.createdAt) - (this.mru[a.header.id] ?? a.header.createdAt))
      this.resumePhase?.('filter-and-sort', filterAt)
      const titleAt = performance.now()
      if (sessions.length === 0) {
        this.log('error', 'no past sessions in this directory', '/resume')
        this.scheduleRender(true)
        return
      }
      // Read durable title projections first. The predecessor-title fallback
      // keeps titles from the immediately previous Harness session format fast.
      const projectionCache = this.ctx.get?.('sessionProjectionCache')
      let cacheHits = 0
      const candidates = sessions.map((record) => {
        let cached = this.sessionTitleCache.get(record.header.id)
        if (cached !== undefined) cacheHits += 1
        if (cached === undefined) {
          try {
            const cache = projectionCache
            let snapshot
            try { snapshot = cache?.cachedSnapshot(record.header, ['title']) } catch {}
            try { snapshot ??= cache?.cachedPredecessorTitle(record.header) } catch {}
            const title = snapshot?.values?.title
            if (title) {
              cached = { title }
              cacheHits += 1
            }
          } catch {}
          if (cached) this.sessionTitleCache.set(record.header.id, cached)
        }
        return {
          header: record.header,
          title: cached
        }
      })
      const uncached = candidates.filter((entry) => !entry.title)
      this.resumePhase?.(
        'cached-titles',
        titleAt,
        `${sessions.length} sessions, ${cacheHits} cached, ${uncached.length} to load, projectionCache=${projectionCache === undefined ? 'absent' : 'present'}`
      )
      this.picker = {
        sessions: candidates.filter((entry) => entry.title),
        selected: 0,
        loaded: false,
        loadingTitles: uncached.length
      }
      const picker = this.picker
      this.scheduleRender(true)
      // Flush here, not inside the title backfill: a fully cached corpus never
      // enters that branch, which is exactly the case that stayed unmeasured.
      this.flushResumeTrace?.('list')
      if (uncached.length > 0) {
        void (async () => {
          if (this.picker !== picker) return
          this.beginResumeTrace?.()
          if (typeof this.ctx.sessionQuery?.readTitleSnapshots === 'function') {
            try {
              const results = await this.ctx.sessionQuery.readTitleSnapshots(uncached.map((entry) => entry.header.id))
              for (let index = 0; index < uncached.length; index++) {
                const title = results[index]?.status === 'fulfilled' ? results[index].value?.title : undefined
                if (title) {
                  this.sessionTitleCache.set(uncached[index].header.id, title)
                  uncached[index].title = title
                }
              }
            } catch {}
          } else {
            await Promise.all(uncached.map(async (entry) => {
              try {
                const title = await this.ctx.sessionQuery?.readTitle(entry.header.id)
                if (title) {
                  this.sessionTitleCache.set(entry.header.id, title)
                  entry.title = title
                }
              } catch {}
            }))
          }
          if (this.picker !== picker) return
          this.resumePhase?.('batch-titles', titleAt)
          const selectedId = picker.sessions[picker.selected]?.header.id
          picker.sessions = candidates.filter((entry) => entry.title)
          picker.selected = Math.max(0, picker.sessions.findIndex((entry) => entry.header.id === selectedId))
          picker.loadingTitles = 0
          if (picker.sessions.length === 0) {
            this.picker = undefined
            this.log('error', 'no past sessions with content in this directory', '/resume')
          }
          this.flushResumeTrace?.('list-titles')
          this.scheduleRender()
        })()
      }
    } catch (error) {
      this.log('error', error instanceof Error ? error.message : String(error), '/resume')
      this.scheduleRender(true)
    }
  }

  async resumeSelected() {
    const picker = this.picker
    if (!picker || picker.loaded) return
    const record = picker.sessions[picker.selected]
    if (!record) return
    picker.loaded = true
    this.picker = undefined
    return runSessionSwitch(this, '/resume',
      () => TuiApp.prototype.performResumeSession.call(this, record))
  }

  async performResumeSession(record) {
    this.input = ''
    this.cursor = 0
    this.message = `resuming ${record.header.id.slice(-4)}…`
    this.scheduleRender()
    let candidate
    let candidateSkillOverrides
    let candidateRequestOverrideDispose
    let candidateDangerGuardDispose
    let committed = false
    try {
      this.beginResumeTrace?.()
      const selection = this.ctx.agentDefaultModel.currentSelection()
      let skillOverrideDisposers
      let requestedPreset = record.header.agentPreset ?? this.ctx.agentPresets.defaultId
      const resumeAt = performance.now()
      const { agent, dispose } = await this.ctx.agents.resume({
        resumeSessionId: record.header.id,
        agentOptions: { ...selection },
        setup: async (agentCtx, agent) => {
          // Harness has already loaded the durable events before setup. A blank
          // session may have selected another preset after its frozen header
          // was created; project those events without a second disk query.
          const presetReadAt = performance.now()
          requestedPreset = currentAgentPreset(agent.session, requestedPreset, await readSessionEvents(agent.session))
          this.resumePhase?.('preset-read', presetReadAt, requestedPreset)
          await this.ctx.agentPresets.mount(agentCtx, requestedPreset)
          skillOverrideDisposers = registerTuiSkillOverrides(agentCtx, this.preferences?.disabledSkills ?? DEFAULT_DISABLED_SKILLS)
        }
      })
      candidate = { agent, dispose }
      candidateSkillOverrides = skillOverrideDisposers ?? new Map()
      const candidatePresetName = this.ctx.agentPresets.composedPreset(agent.ctx) ?? requestedPreset
      const candidateReasoningEffort = currentModelSelection(agent)?.reasoningEffort
      this.resumePhase?.('agents-resume', resumeAt)
      const foldAt = performance.now()
      const candidateEvents = await readSessionEvents(agent.session)
      const candidateUsage = foldUsage(candidateEvents)
      const candidatePermissionName = permissionFromEvents(candidateEvents, currentPermissionPreset(this.ctx.permissionPresets, agent.session))
      const candidateReasoningBlocks = this.extractReasoningBlocks(candidateEvents)
      candidateRequestOverrideDispose = this.createRequestOverride(agent)
      candidateDangerGuardDispose = await this.createDangerGuardDisposer(agent)

      this.stopLocalBackgroundJobs?.()
      const previousHandle = this.handle
      const previousRequestOverrideDispose = this.requestOverrideDispose
      const previousSkillOverrideDisposers = this.skillOverrideDisposers
      const previousDangerGuardDispose = this.dangerGuardDispose

      this.commitSessionState({
        handle: candidate,
        skillOverrideDisposers: candidateSkillOverrides,
        presetName: candidatePresetName,
        reasoningEffort: candidateReasoningEffort,
        requestOverrideDispose: candidateRequestOverrideDispose,
        dangerGuardDispose: candidateDangerGuardDispose,
        usage: candidateUsage,
        permissionName: candidatePermissionName,
        reasoningBlocks: candidateReasoningBlocks,
        isResumed: true,
        sessionEvents: candidateEvents
      })
      this.resumePhase?.('fold-and-commit', foldAt)
      committed = true

      const renderAt = performance.now()
      const previewLimit = candidateEvents.length > 200 ? 200 : undefined
      this.historyStartIndex = previewLimit ? candidateEvents.length - previewLimit : 0
      try {
        this.reprojectDocument(true, previewLimit)
        this.viewport?.scrollToBottom()
        this.scheduleRender(true)
      } catch (error) {
        this.log('error', `session resumed but failed to render: ${error instanceof Error ? error.message : String(error)}`, '/resume')
      }

      this.resumePhase?.('first-paint', renderAt)
      const cleanupAt = performance.now()
      await this.cleanupPreviousSession(previousHandle, previousRequestOverrideDispose, previousSkillOverrideDisposers, previousDangerGuardDispose)
      this.resumePhase?.('previous-cleanup', cleanupAt)
      this.flushResumeTrace?.(`resume-${record.header.id.slice(-8)}`)
      if (this.agent === agent) {
        this.touchMru(record.header.id)
        void this.refreshSkills()
      }
    } catch (error) {
      if (candidate && this.handle?.agent !== candidate.agent) {
        try { candidateRequestOverrideDispose?.() } catch {}
        try { candidateDangerGuardDispose?.() } catch {}
        for (const disposeOverride of candidateSkillOverrides?.values?.() ?? []) {
          try { disposeOverride() } catch {}
        }
        try {
          await withTimeout(candidate.dispose?.(), 1000)
        } catch {}
      }
      this.log('error', error instanceof Error ? error.message : String(error), '/resume')
    } finally {
      if (!committed || this.agent === candidate?.agent) {
        this.message = ''
        this.scheduleRender(true)
      }
    }
  }

  cancelOrQuit() {
    if (this.pendingApproval) {
      this.pendingApproval.settle('rejected')
      this.pendingApproval = undefined
      this.pumpApprovals()
      return
    }
    this.active = false
    this.streaming = { text: '', reasoning: '', tool: undefined }
    this.streamBuffer = ''
    this.reasoningAt = undefined
    this.message = ''
    if (this.animationTimer) {
      clearInterval(this.animationTimer)
      this.animationTimer = undefined
    }
    if (this.agent?.status === 'running') {
      this.agent.cancel({ kind: 'user' })
      this.scheduleRender()
      return
    }
    this.requestQuit(0)
  }

  // ── input editing ──────────────────────────────────────────────────────

  updateMenu() {
    const textBeforeCursor = this.input.slice(0, this.cursor)
    const lastLine = textBeforeCursor.split('\n').pop() ?? ''
    const match = lastLine.match(/^\/([a-zA-Z0-9_-]*)$/)
    if (!match) {
      this.menu = undefined
      return
    }
    const prefix = match[1].toLowerCase()
    const items = this.commandItems().filter((entry) => entry.name.startsWith(prefix) || (prefix === 'q' && entry.name === 'exit'))
    if (items.length === 0) {
      this.menu = undefined
      return
    }
    if (!this.menu || this.menu.prefix !== prefix) {
      this.menu = { items, selected: 0, prefix }
    } else {
      this.menu.items = items
      this.menu.selected = Math.min(this.menu.selected, items.length - 1)
    }
  }

  async refreshSkills() {
    const agent = this.agent
    if (!agent) return
    const cwd = currentWorkingDirectory(agent)
    try {
      const skills = await (this.skillsService?.list?.({
        cwd,
        scope: agent
      }) ?? [])
      // A session or directory switch makes this result belong to an old scope.
      if (this.agent !== agent || currentWorkingDirectory(agent) !== cwd) return
      const disabled = new Set(this.preferences.disabledSkills ?? [])
      this.skills = skills
        .filter((skill) => skill.invocation?.userInvocable !== false || disabled.has(skill.name))
        .map((skill) => ({
          name: skill.name,
          description: skill.description || 'load reusable instructions',
          kind: 'skill',
          enabled: !disabled.has(skill.name)
        }))
    } catch {
      if (this.agent === agent && currentWorkingDirectory(agent) === cwd) this.skills = []
    }
    if (this.agent !== agent || currentWorkingDirectory(agent) !== cwd) return
    if (this.menu) this.updateMenu()
    this.scheduleRender()
  }

  finishBracketing() {
    this.bracketing = false
    this.clearBracketTimeout()
    if (this.bracketLines > 3) this.pasteFolded = { lines: this.bracketLines }
    this.bracketLines = 0
    this.scheduleRender(true)
  }

  scheduleBracketTimeout() {
    clearTimeout(this.bracketTimer)
    this.bracketTimer = setTimeout(() => {
      this.bracketTimer = undefined
      this.finishBracketing()
    }, 400)
  }

  clearBracketTimeout() {
    clearTimeout(this.bracketTimer)
    this.bracketTimer = undefined
  }

  getPastedTagRanges() {
    if (!this.pastedTexts || this.pastedTexts.size === 0 || !this.input) return []
    const ranges = []
    for (const [tag, item] of this.pastedTexts.entries()) {
      let startIndex = 0
      while (startIndex < this.input.length) {
        const found = this.input.indexOf(tag, startIndex)
        if (found === -1) break
        ranges.push({
          tag,
          item,
          start: found,
          end: found + tag.length
        })
        startIndex = found + tag.length
      }
    }
    ranges.sort((a, b) => a.start - b.start)
    return ranges
  }

  findPastedTagInside(index) {
    const ranges = this.getPastedTagRanges()
    for (const r of ranges) {
      if (index > r.start && index < r.end) {
        return r
      }
    }
    return undefined
  }

  findPastedTagAt(index) {
    const ranges = this.getPastedTagRanges()
    for (const r of ranges) {
      if (index >= r.start && index <= r.end) {
        return r
      }
    }
    return undefined
  }

  cleanOrphanedPastedTexts() {
    if (this.pastedTexts && this.pastedTexts.size > 0) {
      for (const tag of Array.from(this.pastedTexts.keys())) {
        if (!this.input.includes(tag)) {
          this.pastedTexts.delete(tag)
        }
      }
    }
    if (!this.pastedTexts || this.pastedTexts.size === 0) {
      this.pastedTextCounter = 0
    }
  }

  insertText(text, { allowFilePicker = true, render = true } = {}) {
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    if (this.bracketing) this.bracketLines += text.split('\n').length - 1
    else this.pasteFolded = undefined
    const align = typeof this.alignCodePoint === 'function' ? (i, d) => this.alignCodePoint(i, d) : (i, d) => alignCodePoint(this.input, i, d)
    if (this.selection) {
      let start = Math.min(this.selection.start, this.selection.end)
      let end = Math.max(this.selection.start, this.selection.end)
      if (this.pastedTexts && this.pastedTexts.size > 0 && typeof this.getPastedTagRanges === 'function') {
        const ranges = this.getPastedTagRanges()
        for (const r of ranges) {
          if ((start > r.start && start < r.end) || (end > r.start && end < r.end) || (start <= r.start && end >= r.end)) {
            start = Math.min(start, r.start)
            end = Math.max(end, r.end)
          }
        }
      }
      start = align(start, 1)
      end = align(end, 1)
      this.input = this.input.slice(0, start) + text + this.input.slice(end)
      this.cursor = start + text.length
      this.selection = undefined
      this.cleanOrphanedPastedTexts?.()
    } else {
      if (this.pastedTexts && this.pastedTexts.size > 0 && typeof this.findPastedTagInside === 'function') {
        const inside = this.findPastedTagInside(this.cursor)
        if (inside) {
          this.cursor = inside.end
        }
      }
      this.input = this.input.slice(0, this.cursor) + text + this.input.slice(this.cursor)
      this.cursor += text.length
      this.cleanOrphanedPastedTexts?.()
    }
    this.help = false
    this.updateMenu()
    this.maybeOpenFilePicker(allowFilePicker && text.includes('@'))
    if (render) this.scheduleRender(true)
  }

  eraseBefore() {
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    this.pasteFolded = undefined
    const align = typeof this.alignCodePoint === 'function' ? (i, d) => this.alignCodePoint(i, d) : (i, d) => alignCodePoint(this.input, i, d)
    if (this.selection) {
      let start = Math.min(this.selection.start, this.selection.end)
      let end = Math.max(this.selection.start, this.selection.end)
      if (this.pastedTexts && this.pastedTexts.size > 0 && typeof this.getPastedTagRanges === 'function') {
        const ranges = this.getPastedTagRanges()
        for (const r of ranges) {
          if ((start > r.start && start < r.end) || (end > r.start && end < r.end) || (start <= r.start && end >= r.end)) {
            start = Math.min(start, r.start)
            end = Math.max(end, r.end)
          }
        }
      }
      start = align(start, 1)
      end = align(end, 1)
      this.input = this.input.slice(0, start) + this.input.slice(end)
      this.cursor = start
      this.selection = undefined
      this.cleanOrphanedPastedTexts?.()
      this.updateMenu()
      this.maybeOpenFilePicker()
      this.scheduleRender(true)
      return
    }
    if (this.pastedTexts && this.pastedTexts.size > 0 && typeof this.getPastedTagRanges === 'function') {
      const ranges = this.getPastedTagRanges()
      for (const r of ranges) {
        if (this.cursor > r.start && this.cursor <= r.end) {
          this.input = this.input.slice(0, r.start) + this.input.slice(r.end)
          this.cursor = r.start
          this.pastedTexts.delete(r.tag)
          this.cleanOrphanedPastedTexts?.()
          this.updateMenu()
          this.maybeOpenFilePicker()
          this.scheduleRender(true)
          return
        }
      }
    }
    if (this.cursor <= 0) {
      if (this.pendingImages.length > 0) {
        this.pendingImages.pop()
        this.scheduleRender(true)
      }
      return
    }
    const cursor = align(this.cursor, -1)
    const start = align(Math.max(0, cursor - 1), -1)
    this.input = this.input.slice(0, start) + this.input.slice(cursor)
    this.cursor = start
    this.cleanOrphanedPastedTexts?.()
    this.updateMenu()
    this.maybeOpenFilePicker()
    this.scheduleRender(true)
  }

  eraseAt() {
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    this.pasteFolded = undefined
    if (this.cursor >= this.input.length) return
    if (this.pastedTexts && this.pastedTexts.size > 0 && typeof this.getPastedTagRanges === 'function') {
      const ranges = this.getPastedTagRanges()
      for (const r of ranges) {
        if (this.cursor >= r.start && this.cursor < r.end) {
          this.input = this.input.slice(0, r.start) + this.input.slice(r.end)
          this.cursor = r.start
          this.pastedTexts.delete(r.tag)
          this.cleanOrphanedPastedTexts?.()
          this.updateMenu()
          this.maybeOpenFilePicker()
          this.scheduleRender(true)
          return
        }
      }
    }
    const align = typeof this.alignCodePoint === 'function' ? (i, d) => this.alignCodePoint(i, d) : (i, d) => alignCodePoint(this.input, i, d)
    const start = align(this.cursor, -1)
    const end = align(start + 1, 1)
    this.input = this.input.slice(0, start) + this.input.slice(end)
    this.cursor = start
    this.cleanOrphanedPastedTexts?.()
    this.updateMenu()
    this.maybeOpenFilePicker()
    this.scheduleRender(true)
  }

  eraseToLineEnd() {
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    const lineEnd = this.input.indexOf('\n', this.cursor)
    const end = lineEnd === -1 ? this.input.length : lineEnd
    if (end === this.cursor) return
    this.input = this.input.slice(0, this.cursor) + this.input.slice(end)
    this.cleanOrphanedPastedTexts?.()
    this.updateMenu()
    this.maybeOpenFilePicker()
    this.scheduleRender(true)
  }

  eraseWordBefore() {
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    this.pasteFolded = undefined
    if (this.selection) {
      this.eraseBefore()
      return
    }
    if (this.pastedTexts && this.pastedTexts.size > 0 && typeof this.getPastedTagRanges === 'function') {
      const ranges = this.getPastedTagRanges()
      for (const r of ranges) {
        if (this.cursor > r.start && this.cursor <= r.end) {
          this.input = this.input.slice(0, r.start) + this.input.slice(r.end)
          this.cursor = r.start
          this.pastedTexts.delete(r.tag)
          this.cleanOrphanedPastedTexts?.()
          this.updateMenu()
          this.maybeOpenFilePicker()
          this.scheduleRender(true)
          return
        }
      }
    }
    const align = typeof this.alignCodePoint === 'function' ? (i, d) => this.alignCodePoint(i, d) : (i, d) => alignCodePoint(this.input, i, d)
    let start = moveWordLeft(this.input, this.cursor)
    start = align(start, -1)
    if (start === this.cursor) return
    this.input = this.input.slice(0, start) + this.input.slice(this.cursor)
    this.cursor = start
    this.cleanOrphanedPastedTexts?.()
    this.updateMenu()
    this.maybeOpenFilePicker()
    this.scheduleRender(true)
  }

  eraseWordAfter() {
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    this.pasteFolded = undefined
    if (this.selection) {
      this.eraseBefore()
      return
    }
    if (this.pastedTexts && this.pastedTexts.size > 0 && typeof this.getPastedTagRanges === 'function') {
      const ranges = this.getPastedTagRanges()
      for (const r of ranges) {
        if (this.cursor >= r.start && this.cursor < r.end) {
          this.input = this.input.slice(0, r.start) + this.input.slice(r.end)
          this.cursor = r.start
          this.pastedTexts.delete(r.tag)
          this.cleanOrphanedPastedTexts?.()
          this.updateMenu()
          this.maybeOpenFilePicker()
          this.scheduleRender(true)
          return
        }
      }
    }
    const align = typeof this.alignCodePoint === 'function' ? (i, d) => this.alignCodePoint(i, d) : (i, d) => alignCodePoint(this.input, i, d)
    let end = moveWordRight(this.input, this.cursor)
    end = align(end, 1)
    if (end === this.cursor) return
    this.input = this.input.slice(0, this.cursor) + this.input.slice(end)
    this.cleanOrphanedPastedTexts?.()
    this.updateMenu()
    this.maybeOpenFilePicker()
    this.scheduleRender(true)
  }

  moveLeft() {
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    this.pasteFolded = undefined
    this.clearSelection()
    const align = typeof this.alignCodePoint === 'function' ? (i, d) => this.alignCodePoint(i, d) : (i, d) => alignCodePoint(this.input, i, d)
    this.cursor = align(this.cursor, -1)
    if (this.cursor > 0) this.cursor = align(this.cursor - 1, -1)
    this.maybeOpenFilePicker()
    this.scheduleRender(true)
  }

  moveRight() {
    if (this.acceptPromptSuggestion?.()) return
    if (this.acceptShellCompletion?.()) return
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    this.pasteFolded = undefined
    this.clearSelection()
    const align = typeof this.alignCodePoint === 'function' ? (i, d) => this.alignCodePoint(i, d) : (i, d) => alignCodePoint(this.input, i, d)
    this.cursor = align(this.cursor, 1)
    if (this.cursor < this.input.length) this.cursor = align(this.cursor + 1, 1)
    this.maybeOpenFilePicker()
    this.scheduleRender(true)
  }

  moveToLineStart() {
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    this.pasteFolded = undefined
    this.clearSelection()
    const align = typeof this.alignCodePoint === 'function' ? (i, d) => this.alignCodePoint(i, d) : (i, d) => alignCodePoint(this.input, i, d)
    const target = this.input.lastIndexOf('\n', this.cursor - 1) + 1
    this.cursor = align(target, -1)
    this.maybeOpenFilePicker()
    this.scheduleRender(true)
  }

  moveToLineEnd() {
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    this.pasteFolded = undefined
    this.clearSelection()
    const align = typeof this.alignCodePoint === 'function' ? (i, d) => this.alignCodePoint(i, d) : (i, d) => alignCodePoint(this.input, i, d)
    const next = this.input.indexOf('\n', this.cursor)
    const target = next === -1 ? this.input.length : next
    this.cursor = align(target, 1)
    this.maybeOpenFilePicker()
    this.scheduleRender(true)
  }

  moveWordLeft() {
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    this.pasteFolded = undefined
    this.clearSelection()
    const align = typeof this.alignCodePoint === 'function' ? (i, d) => this.alignCodePoint(i, d) : (i, d) => alignCodePoint(this.input, i, d)
    const target = moveWordLeft(this.input, this.cursor)
    this.cursor = align(target, -1)
    this.maybeOpenFilePicker()
    this.scheduleRender(true)
  }

  moveWordRight() {
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    this.pasteFolded = undefined
    this.clearSelection()
    const align = typeof this.alignCodePoint === 'function' ? (i, d) => this.alignCodePoint(i, d) : (i, d) => alignCodePoint(this.input, i, d)
    const target = moveWordRight(this.input, this.cursor)
    this.cursor = align(target, 1)
    this.maybeOpenFilePicker()
    this.scheduleRender(true)
  }

  historyNav(direction, cursorAt = 'end') {
    this.clearPromptSuggestion?.()
    this.clearShellCompletion?.()
    this.pasteFolded = undefined
    const entries = this.history
    if (entries.length === 0) return false

    if (this.historyIndex === -1 && direction < 0) {
      this.historyDraft = this.input
      this.historyIndex = entries.length - 1
      this.input = entries[this.historyIndex]
      this.cursor = cursorAt === 'start' ? 0 : this.input.length
      this.closeFilePicker()
      this.scheduleRender(true)
      return true
    }

    if (this.historyIndex !== -1) {
      const nextIndex = this.historyIndex + direction
      if (nextIndex < 0) {
        return false
      }
      if (nextIndex >= entries.length) {
        this.historyIndex = -1
        this.input = this.historyDraft ?? ''
        this.historyDraft = undefined
        this.cursor = cursorAt === 'start' ? 0 : this.input.length
        this.closeFilePicker()
        this.scheduleRender(true)
        return true
      }
      this.historyIndex = nextIndex
      this.input = entries[nextIndex]
      this.cursor = cursorAt === 'start' ? 0 : this.input.length
      this.closeFilePicker()
      this.scheduleRender(true)
      return true
    }

    return false
  }

  wordAt(index) {
    return wordAt(this.input, index)
  }

  colToIndex(lineStart, col) {
    return colToIndex(this.input, lineStart, col)
  }

  writeOsc52(text) {
    const b64 = Buffer.from(text, 'utf8').toString('base64')
    process.stdout.write(`\x1b]52;c;${b64}\x1b\\`)
  }

  copyToClipboard(text) {
    // Some terminals mishandle OSC 52 clipboard writes (UTF-8 bytes decoded
    // as Latin-1, producing "ä½ å¥½"-style mojibake). On macOS write the
    // system pasteboard directly through pbcopy, which is always UTF-8 clean.
    // spawnSync keeps writes ordered: concurrent async pbcopy processes can
    // finish out of order and leave the older selection on the pasteboard.
    if (process.platform === 'darwin') {
      try {
        const result = spawnSync('pbcopy', [], { input: text, stdio: ['pipe', 'ignore', 'ignore'] })
        if (result.status === 0 && !result.error) return
      } catch {
        // fall through to OSC 52
      }
    }
    this.writeOsc52(text)
  }

  alignCodePoint(index, direction) {
    let aligned = alignCodePoint(this.input, index, direction)
    if (this.pastedTexts && this.pastedTexts.size > 0) {
      const ranges = this.getPastedTagRanges()
      for (const r of ranges) {
        if (aligned > r.start && aligned < r.end) {
          if (direction < 0) {
            aligned = r.start
          } else if (direction > 0) {
            aligned = r.end
          } else {
            aligned = (aligned - r.start < r.end - aligned) ? r.start : r.end
          }
        }
      }
    }
    return aligned
  }

  copySelection(keep = false) {
    if (!this.selection) return
    let start = Math.min(this.selection.start, this.selection.end)
    let end = Math.max(this.selection.start, this.selection.end)
    start = this.alignCodePoint(start, 1)
    end = this.alignCodePoint(end, 1)
    const text = this.input.slice(start, end)
    if (!keep) this.selection = undefined
    if (text) this.copyToClipboard(text)
    this.scheduleRender()
  }

  atLineStart() {
    return this.cursor === 0 || this.input[this.cursor - 1] === '\n'
  }

  atLineEnd() {
    return this.cursor === this.input.length || this.input[this.cursor] === '\n'
  }

  inBashMode() {
    return this.input.startsWith('!') && !this.input.startsWith('!!')
  }

  ruleStyle() {
    if (this.inBashMode()) return ANSI.bash
    return this.active && this.input === '' ? ANSI.detail : ANSI.rule
  }

  backgroundBash(job, reason = 'Ctrl+B') {
    if (this.activeBash !== job || !isRunningJob(job)) return
    let registered = false
    try {
      const service = this.jobsService
      const usesOutputRing = typeof service?.readAt === 'function'
      let harnessJob
      const id = service?.start?.({
        kind: 'bash',
        label: job.command,
        owner: jobCaller(service, this.agent),
        run: (handle) => {
          if (usesOutputRing) {
            if (job.output) handle.append(job.output, job.outputBaseOffset > 0 ? { gapBefore: true } : undefined)
            harnessJob = handle
          }
          return {
            cancel: () => { void this.stopLocalJob(job).catch(() => {}) },
            done: job.done,
            ...(!usesOutputRing ? { readOutput: () => this.readLocalBashOutput(job) } : {})
          }
        }
      })
      if (id !== undefined && id !== null) {
        job.id = String(id)
        job.jobsManaged = true
        job.harnessJob = harnessJob
        this.tuiShellJobIds.add(job.id)
        registered = true
      }
    } catch {}
    if (!registered) {
      if (!this.localBackgroundJobs) this.localBackgroundJobs = []
      this.localBackgroundJobs.push(job)
    }
    clearTimeout(job.timeout)
    job.timeout = undefined
    this.ensureJobStatusTimer()
    this.activeBash = undefined
    this.message = ''
    this.log('ok', `Backgrounded ${job.id} ($ ${shorten(job.command, 50)}) · type /jobs to inspect`, reason)
    this.scheduleRender()
  }

  runBash(command) {
    const agent = this.agent
    const cwd = currentWorkingDirectory(agent)
    if (!command) {
      this.log('error', 'usage: ! <shell command>', '!')
      this.scheduleRender()
      return
    }
    if (this.activeBash) this.backgroundBash(this.activeBash, 'new command')
    this.message = 'running command… · Ctrl+B background'
    this.scheduleRender()
    const shell = process.env.SHELL || (process.platform === 'win32' ? (process.env.COMSPEC || 'cmd.exe') : '/bin/bash')
    const shellArgs = process.platform === 'win32' && !process.env.SHELL ? ['/d', '/s', '/c', command] : ['-c', command]
    const child = spawn(shell, shellArgs, { cwd, env: process.env, detached: process.platform !== 'win32' })
    let settleDone
    const active = {
      id: `local-bash-${(this.localJobsCount = this.localJobsCount + 1)}`,
      command,
      child,
      status: 'running',
      output: '',
      outputBaseOffset: 0,
      startedAt: Date.now(),
      readOffset: 0,
      done: new Promise((resolve) => { settleDone = resolve }),
      settleDone,
      stopRequested: false,
      jobsManaged: false,
      timeout: undefined
    }
    this.activeBash = active
    this.lastBashCommand = command
    let ended = false
    const timer = setTimeout(() => {
      if (!ended) this.backgroundBash(active, '60s')
    }, 60_000)
    active.timeout = timer
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8')
      stream.on('data', text => this.captureLocalBashOutput(active, text))
    }
    const finish = ({ code, error } = {}) => {
      if (ended) return
      ended = true
      clearTimeout(timer)
      active.timeout = undefined
      active.finishedAt = Date.now()
      if (error) {
        active.status = 'failed'
        active.error = error.message
      } else {
        active.status = active.stopRequested ? 'killed' : code === 0 ? 'completed' : 'failed'
        active.exitCode = code
      }
      active.settleDone?.({
        status: active.status,
        detail: error?.message ?? (active.stopRequested ? 'cancelled' : code === 0 ? undefined : `exit code: ${code}`),
        output: active.output
      })
      if (this.agent !== agent) return
      if (this.activeBash === active) {
        this.activeBash = undefined
        if (active.stopRequested || this.stopPromise) {
          this.lastBashCommand = undefined
          this.message = ''
          this.scheduleRender()
          return
        }
        this.finishBash(error ? null : code, error ? `\n(spawn failed: ${error.message})` : active.output)
      } else {
        if (error) {
          this.log('error', `Background job ${active.id} failed: ${error.message}`, 'job')
        } else {
          const level = active.status === 'killed' ? 'ok' : code === 0 ? 'ok' : 'error'
          const result = active.status === 'killed' ? 'cancelled' : `finished (exit ${code})`
          this.log(level, `Background job ${active.id} ($ ${shorten(command, 40)}) ${result}`, 'job')
        }
        if (this.jobPanel) void this.refreshJobsPanel()
        this.scheduleRender()
      }
    }
    child.on('close', (code) => finish({ code }))
    child.on('error', (error) => {
      finish({ error })
    })
  }

  finishBash(code, output) {
    this.message = ''
    const cmd = this.lastBashCommand ?? '?'
    this.lastBashCommand = undefined
    this.pendingBashContext = undefined

    const lines = output.trimEnd().split('\n').slice(-30)
    const preview = lines.map((line) => shorten(line, 200)).join('\n')

    // Automatically trigger model thinking and answering on bash output (Claude Code style)
    if (this.agent && typeof this.agent.followup === 'function') {
      const prompt = `! ${cmd}\n${preview || '(no output)'}`
      this.message = 'queued'
      this.scheduleRender()
      void this.submitUserMessage(prompt, [], [], undefined, 'shell')
    } else {
      const label = code === null ? 'spawn failed' : `exit ${code}`
      if (preview) this.log(code === 0 ? 'ok' : 'error', preview, label)
      else this.log('ok', '(no output)', label)
      this.scheduleRender()
    }
  }

  moveCursorLine(delta) {
    this.pasteFolded = undefined
    const next = moveCursorLine(this.input, this.cursor, delta)
    if (next === null) return false
    this.cursor = this.alignCodePoint(next, delta < 0 ? -1 : 1)
    this.clearSelection()
    this.scheduleRender()
    return true
  }

  clearSelection() {
    this.selection = undefined
  }



  // ── input router delegates ─────────────────────────────────────────────

  loadEarlierHistory() {
    const current = this.historyStartIndex ?? 0
    if (!this.agent || current <= 0) return false
    const firstVisibleKey = this.viewport?.blocks?.find((block) => block.kind !== 'welcome')?.key
    const wasAtTop = (this.viewport?.scrollTop ?? 0) <= 2
    this.historyStartIndex = Math.max(0, current - 400)
    try {
      this.reprojectDocument(false)
      if (wasAtTop && firstVisibleKey) {
        const previousFirst = this.viewport.blocks.find((block) => block.key === firstVisibleKey)
        if (previousFirst) {
          this.viewport.scrollTop = Math.min(this.viewport.maxScroll(), previousFirst.startRow)
          this.viewport.followEnd = false
          this.viewport.recordAnchor()
        }
      }
      return true
    } catch (error) {
      this.historyStartIndex = current
      this.log('error', `failed to load earlier history: ${error instanceof Error ? error.message : String(error)}`, '/resume')
      return false
    }
  }

  onMouseWheel(event) {
    if (!this.terminalOpen) return
    if (this.scrollPlanReview?.(event.deltaY)) return
    if (this.questionPanel || this.commandPalette || this.modelPicker || this.variantPicker || this.providerPanel || this.presetPicker || this.settingsPicker || this.jobPanel || this.mcpPanel || this.skillsPanel || this.messageQueuePanel) {
      return
    }
    if (event.deltaY < 0 && this.viewport.scrollTop <= 2) this.loadEarlierHistory()
    this.viewport.scrollBy(event.deltaY)
    this.scheduleRender(true)
  }

  onMouseDown(event) {
    if (!this.terminalOpen) return
    if (event.row < this.viewport.viewportHeight) {
      this.selectionController.handleMouseDown(event, this.viewport)
      this.scheduleRender(true)
    } else if (!this.viewport.followEnd && event.row === this.viewport.viewportHeight) {
      this.viewport.scrollToBottom()
      this.scheduleRender(true)
    }
  }

  onMouseMove(event) {
    if (!this.terminalOpen || !this.selectionController.active) return
    const res = this.selectionController.handleMouseMove(event, this.viewport)
    if (!res.consumed || !res.changed) return

    if (res.scrollDelta) {
      this.viewport.scrollBy(res.scrollDelta)
      this.startEdgeAutoScroll(res.scrollDelta)
    } else {
      this.stopEdgeAutoScroll()
    }
    this.scheduleRender(true)
  }

  onMouseUp(event) {
    if (!this.terminalOpen) return
    this.stopEdgeAutoScroll()
    const hadSelection = this.selectionController.hasSelection()
    if (this.selectionController.active) {
      this.selectionController.handleMouseUp(event, this.viewport, process.stdout)
    }

    if (!hadSelection && event.row < this.viewport.viewportHeight) {
      const info = this.viewport.findBlockAtRow(event.row)
      if (info?.block && (info.block.kind === 'activity' || info.block.kind === 'reasoning')) {
        const key = info.block.key
        if (key === 'active-reasoning') {
          if (this.expandedKeys.has('active-reasoning:collapsed')) {
            this.expandedKeys.delete('active-reasoning:collapsed')
          } else {
            this.expandedKeys.add('active-reasoning:collapsed')
          }
        } else {
          if (this.expandedKeys.has(key)) {
            this.expandedKeys.delete(key)
          } else {
            this.expandedKeys.add(key)
          }
        }
        this.reprojectDocument(false)
        this.scheduleRender(true)
        return
      }
    }
    this.scheduleRender(true)
  }

  onPageUp() {
    if (!this.terminalOpen) return
    if (this.scrollPlanReview?.(-1, true)) return
    if (this.scrollJobOutput?.(-1)) return
    if (this.viewport.scrollTop <= this.viewport.viewportHeight) this.loadEarlierHistory()
    this.viewport.pageUp()
    this.scheduleRender(true)
  }

  onPageDown() {
    if (!this.terminalOpen) return
    if (this.scrollPlanReview?.(1, true)) return
    if (this.scrollJobOutput?.(1)) return
    this.viewport.pageDown()
    this.scheduleRender(true)
  }

  onNavigateUserMessage(direction) {
    if (!this.terminalOpen) return
    const userBlocks = this.viewport.blocks.filter((b) => b.kind === 'user')
    if (userBlocks.length === 0) return
    const currentTop = this.viewport.scrollTop
    if (direction < 0) {
      const prev = [...userBlocks].reverse().find((b) => b.startRow < currentTop - 1)
      if (prev) {
        this.viewport.scrollTop = prev.startRow
        this.viewport.followEnd = false
        this.viewport.recordAnchor()
        this.scheduleRender(true)
      } else {
        this.viewport.scrollToTop()
        this.scheduleRender(true)
      }
    } else {
      const next = userBlocks.find((b) => b.startRow > currentTop + 1)
      if (next) {
        this.viewport.scrollTop = next.startRow
        this.viewport.followEnd = false
        this.viewport.recordAnchor()
        this.scheduleRender(true)
      } else {
        this.viewport.scrollToBottom()
        this.scheduleRender(true)
      }
    }
  }

  insertPastedText(text) {
    if (!text) return
    const lines = text.split('\n')
    if (lines.length > 3) {
      if (!this.pastedTexts) this.pastedTexts = new Map()
      this.pastedTextCounter = (this.pastedTextCounter ?? 0) + 1
      const id = this.pastedTextCounter
      const tag = `[Pasted text #${id} +${lines.length} lines]`
      this.pastedTexts.set(tag, { id, lines: lines.length, text })
      this.insertText(tag, { allowFilePicker: false, render: false })
      this.scheduleRender(true)
      return
    }
    this.insertText(text, { allowFilePicker: false, render: false })
    this.scheduleRender(true)
  }

  handlePaste(content) {
    if (!content) return
    if (this.pendingApproval || this.presetConfirm || this.exitConfirm) return

    const text = content.replace(/\r\n?/g, '\n')
    // Pass only printable text to single-line fields so a paste cannot act
    // as Enter, Tab, or another control key.
    const singleLineText = () => safe(text).replace(/[\n\t]/g, '')

    if (this.exportConfirm) {
      if (this.exportConfirm.focus === 'directory') this.handleToken(singleLineText())
      return
    }
    if (this.messageQueuePanel || this.skillsPanel) return
    if (this.questionPanel) {
      if (this.questionPanel.customEditing) this.insertQuestionText(safe(text))
      return
    }
    if (this.picker) return
    if (this.filePicker || this.commandPalette || this.historySearch) {
      this.handleToken(singleLineText())
      return
    }
    if (this.providerPanel) {
      const { view, formField, modelInput, modelFilterEditing, discoverFilterEditing } = this.providerPanel
      if (view === 'form' && [0, 1, 2, 4].includes(formField)) this.handleToken(singleLineText())
      else if (view === 'models' && (modelInput || modelFilterEditing)) this.handleToken(singleLineText())
      else if (view === 'discover' && discoverFilterEditing) this.handleToken(singleLineText())
      return
    }
    if (this.modelPicker) {
      this.handleToken(singleLineText())
      return
    }
    if (this.variantPicker || this.presetPicker || this.mcpPanel || this.jobPanel || this.settingsPicker || this.effortPicker) return

    this.insertPastedText(text)
  }

  // ── input dispatch ─────────────────────────────────────────────────────

  async handleInput(chunk) {
    if (this.sessionInitPromise) await this.sessionInitPromise
    if (process.stdin.isTTY && !process.stdin.isRaw) {
      this.recoverTerminalInputModes({ enterAltScreen: true, repaint: true })
    }
    const value = this.stdinDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    // One-shot compatibility aid for terminal-specific wheel bugs. It records
    // only a complete control sequence, never ordinary typed or pasted text.
    if (process.env.DSH_TUI_DEBUG_INPUT === '1' && !this.inputRouter.inPaste && /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[\x40-\x7e])$/.test(value)) {
      void appendFile(join(this.stateDir(), 'input-debug.log'), `${new Date().toISOString()} ${JSON.stringify(value)}\n`).catch(() => {})
    }
    const decoded = this.imageParser.busy ? this.handleImageInput(value) : value
    if (decoded) {
      // Record boundaries and routing without persisting typed or pasted text.
      if (process.env.DSH_TUI_TRACE_INPUT === '1') {
        this.traceInputChunkBytes = Buffer.byteLength(decoded)
        void appendFile(join(this.stateDir(), 'input-trace.log'), `${new Date().toISOString()} chunk ${this.traceInputChunkBytes} bytes\n`).catch(() => {})
      }
      // Dispatch every key in order, but paint only the final edit of this read.
      this.batchingInput = true
      try {
        this.inputRouter.processInput(decoded)
      } finally {
        this.batchingInput = false
        if (this.inputRenderRequested) {
          this.inputRenderRequested = false
          this.render({ deferProjection: this.renderPending })
        }
      }
    }
  }

  handleToken(value) {
    if (process.env.DSH_TUI_TRACE_INPUT === '1' && this.traceInputChunkBytes !== undefined) {
      const kind = value.startsWith('\x1b') ? 'escape' : 'input'
      void appendFile(join(this.stateDir(), 'input-trace.log'), `${new Date().toISOString()} ${kind} token ${Buffer.byteLength(value)} bytes <- chunk ${this.traceInputChunkBytes} bytes\n`).catch(() => {})
      this.traceInputChunkBytes = undefined
    }
    if (this.selectionController?.active || this.selectionController?.hasSelection()) {
      this.selectionController.clear()
    }
    if (this.pendingApproval) {
      if (typeof this.approvalChoice !== 'number') {
        this.approvalChoice = 0
      }
      const isUp = value === '\x1b[A' || value === '\x1bOA' || value === '\x1b[D' || value === '\x1bOD' || value === 'k'
      const isDown = value === '\x1b[B' || value === '\x1bOB' || value === '\x1b[C' || value === '\x1bOC' || value === '\t' || value === 'j'
      if (isUp) {
        this.approvalChoice = (this.approvalChoice - 1 + 3) % 3
        this.scheduleRender()
        return
      }
      if (isDown) {
        this.approvalChoice = (this.approvalChoice + 1) % 3
        this.scheduleRender()
        return
      }

      const isShiftTab = value === '\x1b[Z'
      const answer = value.trim().toLowerCase()

      let chosenIndex = this.approvalChoice
      if (value === '\r' || value === ' ') {
        chosenIndex = this.approvalChoice
      } else if (isShiftTab || answer === '2') {
        chosenIndex = 1
      } else if (answer === 'y' || answer === '1') {
        chosenIndex = 0
      } else if (answer === 'n' || answer === '3' || value === '\x1b' || value === '\x03') {
        chosenIndex = 2
      } else {
        return
      }

      if (chosenIndex === 0) {
        this.pendingApproval.settle('allowed-once')
        this.approvalChoice = 0
        this.scheduleRender()
        return
      }
      if (chosenIndex === 1) {
        const pending = this.pendingApproval
        const preset = approvalSandboxMode(pending.request) ?? 'workspace-write'
        const session = pending.request?.agent?.session ?? this.agent?.session
        if (!this.agent?.session || !this.ctx.permissionPresets || typeof this.ctx.permissionPresets.set !== 'function') {
          this.log('error', 'permission presets service unavailable', 'Shift+Tab')
          this.pendingApproval.settle('rejected')
          this.approvalChoice = 0
          this.scheduleRender()
          return
        }
        try {
          this.ctx.permissionPresets.set(session, preset)
          const events = sessionEvents(this.agent.session)
          this.permissionName = permissionFromEvents(
            events,
            currentPermissionPreset(this.ctx.permissionPresets, this.agent.session)
          ) ?? this.permissionName
          pending.settle('allowed-once')
          this.approvalChoice = 0
          this.log('ok', `permission mode · ${preset} (session wide)`, 'Shift+Tab')
        } catch (error) {
          this.log('error', `failed to set ${preset}: ${error instanceof Error ? error.message : String(error)}`, 'Shift+Tab')
          pending.settle('rejected')
          this.approvalChoice = 0
        }
        this.scheduleRender()
        return
      }
      if (chosenIndex === 2) {
        this.pendingApproval.settle('rejected')
        this.approvalChoice = 0
        this.active = false
        this.streaming = { text: '', reasoning: '', tool: undefined }
        this.streamBuffer = ''
        this.reasoningAt = undefined
        this.message = ''
        if (this.animationTimer) {
          clearInterval(this.animationTimer)
          this.animationTimer = undefined
        }
        if (this.agent?.status === 'running') {
          this.agent.cancel({ kind: 'user' })
        }
        this.scheduleRender()
        return
      }
      return
    }

    if (this.presetConfirm) {
      const isUp = value === '\x1b[A' || value === '\x1bOA' || value === '\x1b[D' || value === '\x1bOD'
      const isDown = value === '\x1b[B' || value === '\x1bOB' || value === '\x1b[C' || value === '\x1bOC' || value === '\t'
      if (isUp || isDown) {
        this.presetConfirm.selected = this.presetConfirm.selected === 0 ? 1 : 0
        this.scheduleRender()
        return
      }
      if (value === '\r' || value === ' ') {
        void this.applyPresetConfirm(this.presetConfirm.selected === 0)
        return
      }
      const answer = value.trim().toLowerCase()
      if (answer === 'y' || answer === '1') { void this.applyPresetConfirm(true); return }
      if (answer === 'n' || answer === '2' || value === '\x1b' || value === '\x03') { void this.applyPresetConfirm(false); return }
      return
    }

    if (this.exitConfirm) {
      const isUp = value === '\x1b[A' || value === '\x1bOA' || value === '\x1b[D' || value === '\x1bOD'
      const isDown = value === '\x1b[B' || value === '\x1bOB' || value === '\x1b[C' || value === '\x1bOC' || value === '\t'
      if (isUp) {
        this.exitConfirm.selected = (this.exitConfirm.selected + 1) % 2
        this.scheduleRender()
        return
      }
      if (isDown) {
        this.exitConfirm.selected = (this.exitConfirm.selected + 1) % 2
        this.scheduleRender()
        return
      }
      if (value === '\r' || value === ' ') {
        this.applyExitConfirm(['stop', 'cancel'][this.exitConfirm.selected])
        return
      }
      const answer = value.trim().toLowerCase()
      if (answer === 's') { this.applyExitConfirm('stop'); return }
      if (answer === 'c' || value === '\x1b' || value === '\x03') { this.applyExitConfirm('cancel'); return }
      return
    }

    if (this.exportConfirm) {
      const request = this.exportConfirm
      const focusOrder = ['directory', 'export', 'cancel']
      const moveFocus = (direction) => {
        const index = Math.max(0, focusOrder.indexOf(request.focus))
        request.focus = focusOrder[(index + direction + focusOrder.length) % focusOrder.length]
        this.scheduleRender()
      }
      if (value === '\x1b' || value === '\x03') {
        void this.applyExportConfirm(false)
        return
      }
      if (request.focus === 'directory') {
        if (value === '\r') {
          void this.verifyExportDirectory()
          return
        }
        if (value === '\t' || value === '\x1b[A' || value === '\x1bOA' || value === '\x1b[B' || value === '\x1bOB') {
          moveFocus(value === '\x1b[A' || value === '\x1bOA' ? -1 : 1)
          return
        }
        if (value === '\x1b[D' || value === '\x1bOD') {
          request.directorySelected = false
          request.directoryCursor = alignCodePoint(request.directoryInput, Math.max(0, request.directoryCursor - 1), -1)
          this.scheduleRender()
          return
        }
        if (value === '\x1b[C' || value === '\x1bOC') {
          request.directorySelected = false
          request.directoryCursor = alignCodePoint(request.directoryInput, Math.min(request.directoryInput.length, request.directoryCursor + 1), 1)
          this.scheduleRender()
          return
        }
        if (value === '\x1b[H' || value === '\x1bOH' || value === '\x01') {
          request.directorySelected = false
          request.directoryCursor = 0
          this.scheduleRender()
          return
        }
        if (value === '\x1b[F' || value === '\x1bOF' || value === '\x05') {
          request.directorySelected = false
          request.directoryCursor = request.directoryInput.length
          this.scheduleRender()
          return
        }
        if (value === '\x7f' || value === '\x08') {
          if (request.directorySelected) {
            request.directoryInput = ''
            request.directoryCursor = 0
            request.directorySelected = false
          } else if (request.directoryCursor > 0) {
            const end = alignCodePoint(request.directoryInput, request.directoryCursor, -1)
            const start = alignCodePoint(request.directoryInput, Math.max(0, end - 1), -1)
            request.directoryInput = `${request.directoryInput.slice(0, start)}${request.directoryInput.slice(end)}`
            request.directoryCursor = start
          }
          this.syncExportDirectoryKind(request)
          request.error = undefined
          this.scheduleRender()
          return
        }
        if (PRINTABLE_INPUT.test(value)) {
          const cursor = alignCodePoint(request.directoryInput, request.directoryCursor, -1)
          request.directoryInput = request.directorySelected
            ? value
            : `${request.directoryInput.slice(0, cursor)}${value}${request.directoryInput.slice(cursor)}`
          request.directoryCursor = request.directorySelected ? value.length : cursor + value.length
          request.directorySelected = false
          this.syncExportDirectoryKind(request)
          request.error = undefined
          this.scheduleRender()
          return
        }
        return
      }
      if (value === '\x1b[A' || value === '\x1bOA' || value === '\x1b[D' || value === '\x1bOD') { moveFocus(-1); return }
      if (value === '\x1b[B' || value === '\x1bOB' || value === '\x1b[C' || value === '\x1bOC' || value === '\t') { moveFocus(1); return }
      if (value === '\r' || value === ' ') {
        void this.applyExportConfirm(request.focus === 'export')
        return
      }
      const answer = value.trim().toLowerCase()
      if (answer === 'e' || answer === 'y' || answer === '1') { void this.applyExportConfirm(true); return }
      if (answer === 'c' || answer === 'n' || answer === '2') { void this.applyExportConfirm(false); return }
      return
    }

    if (this.messageQueuePanel) {
      const entries = this.queuedMessageEntries()
      const index = entries.findIndex((entry) => entry.key === this.messageQueuePanel.selectedKey)
      const entry = entries[index]
      if (value === '\x1b' || value === '\x03' || value === 'w') {
        this.messageQueuePanel = undefined
      } else if (['\x1b[A', '\x1bOA', '\x1b[B', '\x1bOB', '\t'].includes(value)) {
        const delta = value === '\x1b[A' || value === '\x1bOA' ? -1 : 1
        this.messageQueuePanel.selectedKey = entries[Math.max(0, Math.min(entries.length - 1, index + delta))]?.key
      } else if (value === '\r' || value === 'e' || value === 'x') {
        if (!entry) {
          this.message = 'message is no longer queued'
          this.messageQueuePanel = undefined
        } else if (value === '\r') {
          if (this.steerQueuedMessage(entry)) this.messageQueuePanel = undefined
        } else if (value === 'e' && entry.submission) {
          if (this.withdrawQueuedSubmission(entry.submission)) this.messageQueuePanel = undefined
        } else if (value === 'x') {
          this.cancelQueuedMessage(entry)
          this.messageQueuePanel.selectedKey = this.queuedMessageEntries()[Math.max(0, index - 1)]?.key
        }
      }
      this.scheduleRender()
      return
    }

    if (this.skillsPanel) {
      if (value === '\x1b' || value === '\x03' || value === 'q') {
        this.skillsPanel = undefined
        this.scheduleRender()
      } else if (value === '\r' || value === ' ') {
        void this.toggleSelectedSkill()
      } else if (value.startsWith('\x1b[') || value.startsWith('\x1bO')) this.onEscapeSequence(value)
      return
    }

    if (this.questionPanel) {
      this.handleQuestionToken(value)
      return
    }

    if (this.picker) {
      if (value === '\r') void this.resumeSelected()
      else if (value === '\x1b' || value === '\x03') {
        this.picker = undefined
        this.scheduleRender()
      } else if (value.startsWith('\x1b[') || value.startsWith('\x1bO')) this.onEscapeSequence(value)
      return
    }

    if (this.filePicker) {
      if (value === '\r' || value === '\t') this.chooseFile()
      else if (value === '\x1b' || value === '\x03') this.goUpFilePicker()
      else if (value.startsWith('\x1b[')) this.onEscapeSequence(value)
      else if (PRINTABLE_INPUT.test(value)) this.insertText(value)
      else if (value === '\x7f' || value === '\x08') {
        const atIndex = this.input.lastIndexOf('@', this.cursor - 1)
        const afterAt = this.input.slice(atIndex + 1, this.cursor)
        if (atIndex === -1 || afterAt === '') {
          this.closeFilePicker()
          this.eraseBefore()
        } else if (afterAt.endsWith('/')) this.goUpFilePicker()
        else this.eraseBefore()
      }
      return
    }

    if (this.commandPalette) {
      if (value === '\r' || value === '\t') this.chooseCommandPalette()
      else if (value === '\x1b' || value === '\x03' || value === '\x10') {
        this.commandPalette = undefined
        this.scheduleRender()
      } else if (value.startsWith('\x1b[')) this.onEscapeSequence(value)
      else if (value === '\x7f' || value === '\x08') {
        this.commandPalette.query = dropLastGrapheme(this.commandPalette.query)
        this.updateCommandPalette()
        this.scheduleRender()
      } else if (PRINTABLE_INPUT.test(value)) {
        this.commandPalette.query += value
        this.updateCommandPalette()
        this.scheduleRender()
      }
      return
    }

    if (this.historySearch) {
      if (value === '\r') this.chooseHistorySearch()
      else if (value === '\x1b' || value === '\x03' || value === '\x06') {
        this.historySearch = undefined
        this.scheduleRender()
      } else if (value.startsWith('\x1b[')) this.onEscapeSequence(value)
      else if (value === '\x7f' || value === '\x08') {
        this.historySearch.query = dropLastGrapheme(this.historySearch.query)
        this.updateHistorySearch()
        this.scheduleRender()
      } else if (PRINTABLE_INPUT.test(value)) {
        this.historySearch.query += value
        this.updateHistorySearch()
        this.scheduleRender()
      }
      return
    }

    if (this.providerPanel) {
      this.handleProviderInput(value)
      return
    }

    if (this.modelPicker) {
      if (value === '\r' || value === '\t') {
        void this.chooseModel()
      } else if (value === '\x1b' || value === '\x03') {
        this.modelPicker = undefined
        this.scheduleRender()
      } else if (value === '\x7f' || value === '\x08') {
        if ((this.modelPicker.query ?? '').length > 0) {
          this.updateModelPickerSearch(dropLastGrapheme(this.modelPicker.query))
          this.scheduleRender()
        }
      } else if (value === '\x15') {
        this.updateModelPickerSearch('')
        this.scheduleRender()
      } else if (value === '\x17') {
        const words = (this.modelPicker.query ?? '').trimEnd().split(/\s+/)
        words.pop()
        this.updateModelPickerSearch(words.join(' '))
        this.scheduleRender()
      } else if (PRINTABLE_INPUT.test(value)) {
        this.updateModelPickerSearch((this.modelPicker.query ?? '') + value)
        this.scheduleRender()
      } else if (value.startsWith('\x1b[') || value.startsWith('\x1bO')) {
        this.onEscapeSequence(value)
      }
      return
    }

    if (this.variantPicker) {
      if (value === '\r' || value === '\t') void this.chooseVariant()
      else if (value === '\x1b' || value === '\x03') {
        this.variantPicker = undefined
        this.scheduleRender()
      } else if (value.startsWith('\x1b[') || value.startsWith('\x1bO')) this.onEscapeSequence(value)
      return
    }

    if (this.presetPicker) {
      if (value === '\r' || value === '\t') void this.choosePreset(this.presetPicker.entries[this.presetPicker.selected]?.id)
      else if (value === '\x1b' || value === '\x03') {
        this.presetPicker = undefined
        this.scheduleRender()
      } else if (/^[1-9]$/.test(value)) {
        const idx = Number(value) - 1
        if (idx < this.presetPicker.entries.length) {
          this.presetPicker.selected = idx
          this.scheduleRender()
        }
      } else if (value.startsWith('\x1b[') || value.startsWith('\x1bO')) this.onEscapeSequence(value)
      return
    }

    if (this.mcpPanel) {
      if (value === '\x1b' || value === '\x03') {
        this.mcpPanel = undefined
        this.scheduleRender()
      } else if (value.startsWith('\x1b[') || value.startsWith('\x1bO')) this.onEscapeSequence(value)
      return
    }

    if (this.jobPanel) {
      if (value === '\x1b' || value === '\x03') {
        if (this.jobPanel.view === 'shell') {
          this.jobPanel.view = 'list'
          this.scheduleRender()
          return
        }
        this.jobPanel = undefined
        this.scheduleRender()
      } else if (this.jobPanel.tab === 'plan') {
        if (value === '\t') this.setTaskPanelTab('jobs')
        else if (value === 'r' || value === 'R') void this.refreshJobsPanel()
        else if (value.startsWith('\x1b[')) this.onEscapeSequence(value)
      } else if (value === '\t' && this.jobPanel.view !== 'shell') {
        this.setTaskPanelTab('plan')
      } else if (this.jobPanel.view === 'shell' && (value === '\r' || value === ' ')) {
        this.jobPanel.view = 'list'
        this.scheduleRender()
      } else if (value === '\r' || value === '\t') {
        void this.inspectSelectedJob()
      } else if (value === 'k' || value === 'K' || value === 'x' || value === 'X') {
        void this.killSelectedJob()
      } else if (value === 'f' || value === 'F') {
        this.jobPanel.outputFollow = this.jobPanel.outputFollow === false
        this.jobPanel.outputNewLines = 0
        if (this.jobPanel.outputFollow) this.jobPanel.outputScroll = 0
        else {
          const lineCount = this.jobOutputLines().length
          this.jobPanel.outputScroll = Math.max(0, lineCount - this.jobOutputPageSize())
        }
        this.scheduleRender()
      } else if (value === 'r' || value === 'R') {
        if (this.jobPanel.view === 'shell') void this.readSelectedJob()
        else void this.refreshJobsPanel()
      } else if (value.startsWith('\x1b[')) this.onEscapeSequence(value)
      return
    }

    if (this.settingsPicker) {
      if (value === '\x1b' || value === '\x03') { this.settingsPicker = undefined; this.scheduleRender() }
      else if (value === '\r' || value === '\t') void this.cycleSetting()
      else if (value.startsWith('\x1b[')) this.onEscapeSequence(value)
      return
    }

    if (this.effortPicker) {
      if (value === '\r' || value === '\t') this.chooseEffort(this.effortPicker.efforts[this.effortPicker.selected])
      else if (value === '\x1b' || value === '\x03') {
        this.effortPicker = undefined
        this.scheduleRender()
      } else if (value.startsWith('\x1b[')) this.onEscapeSequence(value)
      return
    }

    if (value === '\x1b[200~') {
      this.bracketing = true
      this.bracketLines = 0
      if (this.renderTimer) clearTimeout(this.renderTimer)
      this.renderTimer = undefined
      this.renderPending = false
      this.scheduleBracketTimeout()
      return
    }
    if (value === '\x1b[201~') {
      this.finishBracketing()
      return
    }
    if (this.bracketing) {
      // Some terminals omit the closing bracket marker or the pasted buffer
      // is followed immediately by real keystrokes: an escape sequence ends
      // the paste and is handled as a normal key instead of being inserted.
      if (value === '\x1b' || value.startsWith('\x1b[') || value.startsWith('\x1bO')) {
        this.finishBracketing()
      } else {
        // Strip ANSI escape sequences: text copied from the terminal's
        // native selection carries color codes that would render as garbage.
        this.insertText(safe(visibleOf(String(value))).replace(/\r/g, ''), {
          allowFilePicker: false,
          render: false
        })
        this.scheduleBracketTimeout()
        return
      }
    }

    if ((value === '\x03' || value === '\x1b') && this.commandControllers?.size) {
      const controller = Array.from(this.commandControllers).at(-1)
      controller.abort()
      return
    }

    if (value === '\x1b') {
      const isScrolledAwayFromEnd = this.viewport && (
        !this.viewport.followEnd || this.viewport.scrollTop < this.viewport.maxScroll()
      )
      if (this.agent?.status === 'running' && isScrolledAwayFromEnd) {
        this.viewport.scrollToBottom()
        this.scheduleRender(true)
        return
      }
      if (this.selection) {
        this.selection = undefined
        this.scheduleRender()
        return
      }
      if (this.help) {
        this.help = false
        this.scheduleRender()
        return
      }
      if (this.menu) {
        this.menu = undefined
        this.scheduleRender()
        return
      }
      if (this.withdrawQueuedSubmission()) return
      if (this.agent?.status === 'running') {
        this.clearPromptSuggestion()
        this.agent.cancel({ kind: 'user' })
        return
      }
      this.clearPromptSuggestion()
      this.clearShellCompletion()
      if (this.viewport && (!this.viewport.followEnd || this.viewport.scrollTop < this.viewport.maxScroll())) {
        this.viewport.scrollToBottom()
        this.scheduleRender(true)
        return
      }
      if (this.input !== '') this.input = ''
      this.pasteFolded = undefined
      this.cursor = Math.min(this.cursor, this.input.length)
      this.updateMenu()
      this.maybeOpenFilePicker()
      this.scheduleRender()
      return
    }

    if (value === '\x03') {
      if (!(this.agent?.status === 'running')) {
        if (this.selection) return this.copySelection()
      }
      return this.cancelOrQuit()
    }
    if (value === '\x04') {
      if (this.input === '') this.requestQuit(0)
      return
    }
    if (value === '\x02') {
      if (this.activeBash) {
        this.backgroundBash(this.activeBash)
        return
      }
      const toolName = this.streaming.tool?.name ?? ''
      if (this.agent?.status === 'running' && /^(?:bash|shell|pwsh|powershell)$/i.test(String(toolName))) {
        this.log('error', 'Agent Bash is already foreground; rerun with run_in_background: true.', 'Ctrl+B')
        this.scheduleRender()
        return
      }
    }
    if (value === '\x0f') return this.toggleCollapsible()
    if (value === '\x14') return this.toggleStatuslinePlan()
    if (value === '\x01') return this.moveToLineStart()
    if (value === '\x05') return this.moveToLineEnd()
    if (value === '\x06') return this.openHistorySearch()
    if (value === '\x12') return this.openHistorySearch()
    if (value === '\x07') return void this.openExternalEditor()
    if (value === '\x1b\r') return this.insertText('\n')
    if (value === '\x10') return this.openCommandPalette()
    if (value === '\x16') {
      void (async () => {
        const draft = this.pendingImages
        const pasted = await this.tryPasteClipboardImage()
        if (draft !== this.pendingImages) return
        if (!pasted) {
          try {
            const { execFile } = await import('node:child_process')
            const { promisify } = await import('node:util')
            const execFileAsync = promisify(execFile)
            const { stdout } = await execFileAsync(process.platform === 'darwin' ? 'pbpaste' : 'xclip', process.platform === 'darwin' ? [] : ['-selection', 'clipboard', '-o'], { timeout: 2000 })
            if (draft !== this.pendingImages) return
            if (stdout) {
              this.lastClipboardImagePasteError = undefined
              this.handlePaste(stdout)
              return
            }
          } catch {
            // Report the image-read failure below when no text fallback is available.
          }
          this.log('error', this.lastClipboardImagePasteError ?? 'no image or text found in system clipboard', 'Ctrl+V')
          this.scheduleRender()
        }
      })()
      return
    }
    if (value === '\x1bb' || value === '\x1b[1;3D' || value === '\x1b[1;5D' || value === '\x1b[5D' || value === '\x1b\x1b[D') return this.moveWordLeft()
    if (value === '\x1bf' || value === '\x1b[1;3C' || value === '\x1b[1;5C' || value === '\x1b[5C' || value === '\x1b\x1b[C') return this.moveWordRight()
    if (value === '\x17' || value === '\x1b\x7f' || value === '\x1b\x08') return this.eraseWordBefore()
    if (value === '\x1bd' || value === '\x1b[3;3~' || value === '\x1b[3;5~') return this.eraseWordAfter()
    if (value === '\r') return this.submit()
    if (value === '\n') return this.insertText('\n')
    if (value === '\x7f' || value === '\x08') return this.eraseBefore()
    if (value === '\x0b') return this.eraseToLineEnd()
    if (value === '\x15') {
      this.input = ''
      this.cursor = 0
      this.pasteFolded = undefined
      this.pastedTexts?.clear?.()
      this.pastedTextCounter = 0
      this.updateMenu()
      this.scheduleRender()
      return
    }
    if (value === '\x0c') {
      this.clearScreen()
      return
    }
    if (value === '\x1b[Z') return this.cyclePermission()
    if (value === '\t') return this.onTab()
    if (value === '?' && this.input === '') {
      this.help = !this.help
      this.scheduleRender()
      return
    }

    if (value.startsWith('\x1b[')) return this.onEscapeSequence(value)
    if (PRINTABLE_INPUT.test(value)) return this.insertText(value)
  }

  handleImageInput(value, draft = this.pendingImages) {
    if (!this.imageParser.busy) this.imageDraft = draft
    const parsed = this.imageParser.feed(value)
    if (parsed) return this.finishImageInput(parsed)
    clearTimeout(this.imageFlushTimer)
    this.imageFlushTimer = setTimeout(() => {
      this.imageFlushTimer = undefined
      const result = this.imageParser.flushAwait()
      if (result) {
        const remainder = this.finishImageInput(result)
        if (remainder) this.inputRouter.processInput(remainder)
      }
    }, 50)
    return ''
  }

  finishImageInput(result) {
    clearTimeout(this.imageFlushTimer)
    const draft = this.imageDraft
    this.imageDraft = undefined
    if (draft === this.pendingImages) {
      if (result.image) {
        if (result.image.ack) process.stdout.write(result.image.ack)
        const count = draft.length
        const task = this.acceptImage(result.image)
        // A synchronous image is already in the draft before the next key.
        if (draft.length === count) void this.trackImageRead(task)
      } else if (result.error) {
        this.log('error', result.error, 'Cmd+V')
        this.scheduleRender()
      }
    }
    return result.remainder ?? ''
  }

  onEscapeSequence(value) {
    if (this.providerPanel) return this.handleProviderEscape(value)
    if (this.jobPanel?.tab === 'plan' && (value === '\x1b[C' || value === '\x1bOC')) {
      this.setTaskPanelTab('jobs')
      return
    }
    if (this.jobPanel?.tab === 'jobs' && this.jobPanel.view === 'list' && (value === '\x1b[D' || value === '\x1bOD')) {
      this.setTaskPanelTab('plan')
      return
    }
    if (this.jobPanel?.view === 'shell' && (value === '\x1b[D' || value === '\x1bOD')) {
      this.jobPanel.view = 'list'
      this.scheduleRender()
      return
    }
    if (this.jobPanel?.view === 'shell' && (value === '\x1b[A' || value === '\x1bOA')) return this.scrollJobOutput(-1)
    if (this.jobPanel?.view === 'shell' && (value === '\x1b[B' || value === '\x1bOB')) return this.scrollJobOutput(1)
    if (this.jobPanel && this.jobPanel.outputJobId && (value === '\x1b[5~' || value === '\x1b[6~')) {
      return this.scrollJobOutput(value === '\x1b[5~' ? -1 : 1)
    }
    if (this.questionPanel) {
      const isVertical = value === '\x1b[A' || value === '\x1bOA' || value === '\x1b[B' || value === '\x1bOB'
      const isHorizontal = value === '\x1b[C' || value === '\x1bOC' || value === '\x1b[D' || value === '\x1bOD'
      if (isVertical || isHorizontal) {
        const panel = this.questionPanel
        if (isHorizontal && panel.questions.length > 1) {
          this.saveCurrentQuestionAnswer()
          const delta = (value === '\x1b[D' || value === '\x1bOD') ? -1 : 1
          panel.index = (panel.index + delta + panel.questions.length) % panel.questions.length
          this.restoreCurrentQuestionAnswer()
          this.scheduleRender()
          return
        }
        const question = this.currentQuestion()
        const optionCount = Array.isArray(question?.options) ? question.options.length : 0
        const choiceCount = optionCount + 1
        if (panel.customEditing && (value === '\x1b[A' || value === '\x1bOA') && optionCount > 0) {
          panel.customs[panel.index] = this.input
          panel.customEditing = false
          panel.customModes[panel.index] = false
          panel.selected = optionCount - 1
          this.input = ''
          this.cursor = 0
          this.scheduleRender()
          return
        }
        if (choiceCount > 0) {
          const delta = (value === '\x1b[A' || value === '\x1bOA' || value === '\x1b[D' || value === '\x1bOD') ? -1 : 1
          panel.selected = (panel.selected + delta + choiceCount) % choiceCount
          this.scheduleRender()
        }
        return
      }
    }
    if (this.effortPicker && (value === '\x1b[D' || value === '\x1bOD' || value === '\x1b[C' || value === '\x1bOC')) {
      const delta = (value === '\x1b[D' || value === '\x1bOD') ? -1 : 1
      const { efforts } = this.effortPicker
      this.effortPicker.selected = (this.effortPicker.selected + delta + efforts.length) % efforts.length
      this.scheduleRender()
      return
    }
    if (value === '\x1b[A' || value === '\x1bOA') {
      if (this.jobPanel?.tab === 'plan') return
      if (this.picker) {
        this.picker.selected = Math.max(0, this.picker.selected - 1)
        this.scheduleRender()
      } else if (this.filePicker) {
        this.filePicker.selected = Math.max(0, this.filePicker.selected - 1)
        this.scheduleRender()
      } else if (this.historySearch) {
        this.historySearch.selected = Math.max(0, this.historySearch.selected - 1)
        this.scheduleRender()
      } else if (this.commandPalette) {
        this.commandPalette.selected = Math.max(0, this.commandPalette.selected - 1)
        this.scheduleRender()
      } else if (this.modelPicker) {
        this.modelPicker.selected = Math.max(0, this.modelPicker.selected - 1)
        this.scheduleRender()
      } else if (this.variantPicker) {
        this.variantPicker.selected = Math.max(0, this.variantPicker.selected - 1)
        this.scheduleRender()
      } else if (this.presetPicker) {
        this.presetPicker.selected = (this.presetPicker.selected - 1 + this.presetPicker.entries.length) % this.presetPicker.entries.length
        this.scheduleRender()
      } else if (this.jobPanel) {
        this.selectJob(this.jobPanel.selected - 1)
      } else if (this.mcpPanel) {
        this.mcpPanel.selected = Math.max(0, this.mcpPanel.selected - 1)
        this.scheduleRender()
      } else if (this.skillsPanel) {
        this.skillsPanel.selected = Math.max(0, this.skillsPanel.selected - 1)
        this.scheduleRender()
      } else if (this.settingsPicker) {
        this.settingsPicker.selected = Math.max(0, this.settingsPicker.selected - 1); this.scheduleRender()
      } else if (this.menu) {
        this.menu.selected = (this.menu.selected - 1 + this.menu.items.length) % this.menu.items.length
        this.scheduleRender()
      } else if (this.input.includes('\n') && this.moveCursorLine(-1)) {
        // moved within multi-line input
      } else if (this.historyNav(-1, 'end')) {
        // browsed previous history; cursor at end of last line
      } else if (this.input.length > 0 && !this.atLineStart()) {
        this.moveToLineStart()
      }
      return
    }
    if (value === '\x1b[B' || value === '\x1bOB') {
      if (this.jobPanel?.tab === 'plan') return
      if (this.picker) {
        this.picker.selected = Math.min(this.picker.sessions.length - 1, this.picker.selected + 1)
        this.scheduleRender()
      } else if (this.filePicker) {
        this.filePicker.selected = Math.min(this.filePicker.entries.length - 1, this.filePicker.selected + 1)
        this.scheduleRender()
      } else if (this.historySearch) {
        this.historySearch.selected = Math.min(this.historySearch.matches.length - 1, this.historySearch.selected + 1)
        this.scheduleRender()
      } else if (this.commandPalette) {
        this.commandPalette.selected = Math.min(this.commandPalette.items.length - 1, this.commandPalette.selected + 1)
        this.scheduleRender()
      } else if (this.modelPicker) {
        this.modelPicker.selected = Math.min(this.modelPicker.entries.length - 1, this.modelPicker.selected + 1)
        this.scheduleRender()
      } else if (this.variantPicker) {
        this.variantPicker.selected = Math.min(this.variantPicker.entries.length - 1, this.variantPicker.selected + 1)
        this.scheduleRender()
      } else if (this.presetPicker) {
        this.presetPicker.selected = (this.presetPicker.selected + 1) % this.presetPicker.entries.length
        this.scheduleRender()
      } else if (this.jobPanel) {
        this.selectJob(this.jobPanel.selected + 1)
      } else if (this.mcpPanel) {
        this.mcpPanel.selected = Math.min(this.mcpPanel.entries.length - 1, this.mcpPanel.selected + 1)
        this.scheduleRender()
      } else if (this.skillsPanel) {
        this.skillsPanel.selected = Math.min((this.skills?.length ?? 1) - 1, this.skillsPanel.selected + 1)
        this.scheduleRender()
      } else if (this.settingsPicker) {
        this.settingsPicker.selected = Math.min(SETTINGS_KEYS.length - 1, this.settingsPicker.selected + 1); this.scheduleRender()
      } else if (this.menu) {
        this.menu.selected = (this.menu.selected + 1) % this.menu.items.length
        this.scheduleRender()
      } else if (this.input === '' && this.jobSnapshots().some(isRunningJob)) {
        this.openJobsPanel()
      } else if (this.input.includes('\n') && this.moveCursorLine(1)) {
        // moved within multi-line input
      } else if (this.historyNav(1, 'start')) {
        // browsed next history; cursor at start of first line
      } else if (this.input.length > 0 && !this.atLineEnd()) {
        this.moveToLineEnd()
      }
      return
    }
    if (value === '\x1b[D' || value === '\x1bOD') {
      if (this.settingsPicker) return void this.cycleSetting(-1)
      if (this.presetPicker) {
        this.presetPicker.selected = (this.presetPicker.selected - 1 + this.presetPicker.entries.length) % this.presetPicker.entries.length
        return this.scheduleRender()
      }
      return this.moveLeft()
    }
    if (value === '\x1b[C' || value === '\x1bOC') {
      if (this.settingsPicker) return void this.cycleSetting(1)
      if (this.presetPicker) {
        this.presetPicker.selected = (this.presetPicker.selected + 1) % this.presetPicker.entries.length
        return this.scheduleRender()
      }
      return this.moveRight()
    }
    if (value === '\x1b[1;3D' || value === '\x1b[1;5D' || value === '\x1b[5D' || value === '\x1b\x1b[D') return this.moveWordLeft()
    if (value === '\x1b[1;3C' || value === '\x1b[1;5C' || value === '\x1b[5C' || value === '\x1b\x1b[C') return this.moveWordRight()
    if (value === '\x1b[1;5F' || value === '\x1b[4;5~') {
      this.viewport?.scrollToBottom()
      return this.scheduleRender(true)
    }
    if (value === '\x1b[H' || value === '\x1b[1~' || value === '\x1bOH') return this.moveToLineStart()
    if (value === '\x1b[F' || value === '\x1b[4~' || value === '\x1bOF') {
      if (this.cursor === this.input.length && this.viewport && !this.viewport.followEnd) {
        this.viewport.scrollToBottom()
        return this.scheduleRender(true)
      }
      return this.moveToLineEnd()
    }
    if (value === '\x1b[3~') return this.eraseAt()
  }

  onTab() {
    if (this.effortPicker) {
      this.chooseEffort(this.effortPicker.efforts[this.effortPicker.selected])
    } else if (this.menu) {
      this.chooseMenuItem()
    } else if (this.presetPicker) {
      void this.choosePreset(this.presetPicker.entries[this.presetPicker.selected]?.id)
    } else if (this.acceptPromptSuggestion()) {
      return
    } else {
      this.acceptShellCompletion()
    }
  }

  chooseMenuItem() {
    if (!this.menu || this.menu.items.length === 0) return
    const selected = this.menu.items[this.menu.selected]
    if (!selected) return
    this.menu = undefined
    const textBeforeCursor = this.input.slice(0, this.cursor)
    const lines = textBeforeCursor.split('\n')
    const lastLine = lines.pop() ?? ''
    const lineStartPos = textBeforeCursor.length - lastLine.length
    const replaced = lastLine.replace(/^\/[a-zA-Z0-9_-]*/, `/${selected.name} `)
    this.input = this.input.slice(0, lineStartPos) + replaced + this.input.slice(this.cursor)
    this.cursor = lineStartPos + replaced.length
    this.updateMenu()
    this.scheduleRender()
  }

  // ── view model ─────────────────────────────────────────────────────────

  commandItems() {
    const local = LOCAL_COMMANDS
    const remote = this.ctx.commands?.list(this.agent) ?? []
    const merged = new Map()
    for (const entry of local) merged.set(entry.name, { ...entry, kind: 'command' })
    for (const entry of remote) {
      if (entry.name === 'quit') continue
      if (entry.name === 'plan' || !merged.has(entry.name)) {
        merged.set(entry.name, { name: entry.name, description: entry.description, input: entry.input, kind: 'command' })
      }
    }
    for (const entry of this.skills) {
      if (entry.enabled === false) continue
      if (!merged.has(entry.name)) merged.set(entry.name, entry)
    }
    return [...merged.values()]
  }

  commandItemRow(item, marker, columns, query = '') {
    return commandItemRow(item, marker, columns, query, ANSI)
  }

  renderMarkdownRows(text, contentWidth, base) {
    return renderMarkdownRows(text, contentWidth, base, ANSI)
  }

  formatEvents(events, columns) {
    return formatEvents(events, columns, {
      expandedKeys: this.expandedKeys,
      skills: this.skills.filter((skill) => skill.enabled !== false),
      reasoningBlocks: this.reasoningBlocks,
      activeModel: currentModelSelection(this.agent, this.activeModel),
      defaultModel: this.agent?.options?.model ?? '',
      allSessionEvents: this.agent?.session ? sessionEvents(this.agent.session) : events,
      ANSI
    })
  }

  toggleCollapsible() {
    const block = this.viewport.findTargetCollapsibleBlock()
    if (!block) return

    if (block.key === 'active-reasoning') {
      if (this.expandedKeys.has('active-reasoning:collapsed')) {
        this.expandedKeys.delete('active-reasoning:collapsed')
      } else {
        this.expandedKeys.add('active-reasoning:collapsed')
      }
    } else {
      if (this.expandedKeys.has(block.key)) {
        this.expandedKeys.delete(block.key)
      } else {
        this.expandedKeys.add(block.key)
      }
    }

    this.reprojectDocument(false)
    this.scheduleRender(true)
  }

  toggleStatuslinePlan() {
    const plan = this.taskPlanSnapshots()
    if (plan.tasks.length === 0 || plan.tasks.some((task) => task.status !== 'completed')) return
    this.statuslinePlanExpanded = !this.statuslinePlanExpanded
    this.statusRowsCache = undefined
    this.scheduleRender(true)
  }

  // ── rendering ─────────────────────────────────────────────────────────

  startEdgeAutoScroll(delta) {
    this.edgeScrollDelta = delta
    if (!this.edgeScrollTimer) {
      this.edgeScrollTimer = setInterval(() => {
        if (!this.selectionController?.active || !this.edgeScrollDelta || !this.viewport) {
          return this.stopEdgeAutoScroll()
        }
        const prevScroll = this.viewport.scrollTop
        this.viewport.scrollBy(this.edgeScrollDelta)
        if (this.viewport.scrollTop !== prevScroll) {
          const docRow = this.edgeScrollDelta < 0
            ? this.viewport.scrollTop
            : Math.min(this.viewport.allRows.length - 1, this.viewport.scrollTop + this.viewport.viewportHeight - 1)
          this.selectionController.end = resolvePointToBlockOffset(this.viewport, docRow, this.selectionController.end?.col ?? 0)
          this.scheduleRender(true)
        }
      }, 60)
    }
  }

  stopEdgeAutoScroll() {
    if (this.edgeScrollTimer) {
      clearInterval(this.edgeScrollTimer)
      this.edgeScrollTimer = undefined
      this.edgeScrollDelta = 0
    }
  }

  scheduleRender(immediate = false) {
    // Bracketed paste arrives as many PTY chunks. Keep the input buffer and
    // cursor current, but repaint only after the closing marker (or timeout).
    if (this.bracketing) return
    if (this.batchingInput) {
      this.inputRenderRequested = true
      // A synchronous command may also have dirtied the transcript.
      // Keep its timer separate from the paint at the end of the read.
      if (!this.transcriptProjectionPending && !this.needsLiveProjection) return
    }
    if (immediate && !this.active && !this.batchingInput) {
      if (this.renderTimer) {
        clearTimeout(this.renderTimer)
        this.renderTimer = undefined
      }
      this.renderPending = false
      this.render()
      return
    }
    if (this.renderPending) return
    this.renderPending = true
    // Coalesce bursty transport deltas into terminal frames without delaying
    // their content behind a synthetic typewriter animation.
    const delay = this.active ? 32 : 8
    this.renderTimer = setTimeout(() => {
      this.renderPending = false
      this.render()
    }, delay)
  }

  activityPhrase() {
    const now = Date.now()
    if (now - this.activityAt > 3300) {
      let next
      do {
        next = Math.floor(Math.random() * activityWords.length)
      } while (next === this.activityIndex && activityWords.length > 1)
      this.activityIndex = next
      this.activityAt = now
    }
    return activityWords[this.activityIndex] ?? activityWords[0]
  }

  idlePhrase() {
    const now = Date.now()
    if (now - this.idleAt > 3300) {
      let next
      do {
        next = Math.floor(Math.random() * idleWords.length)
      } while (next === this.idleIndex && idleWords.length > 1)
      this.idleIndex = next
      this.idleAt = now
    }
    return idleWords[this.idleIndex] ?? idleWords[0]
  }

  statusRows(columns, options = {}) {
    if (!this.agent) {
      const selection = this.ctx.agentDefaultModel?.currentSelection?.() ?? {}
      const liveModel = selection.model ?? 'deepseek-flash'
      const cwdName = basename(currentWorkingDirectory(this.agent)) || currentWorkingDirectory(this.agent)
      return [
        `  ${ANSI.blueSoft}BUILD${ANSI.reset} | ${ANSI.dim}[${liveModel}]${ANSI.reset} | ${ANSI.dim}${cwdName}${ANSI.reset} | ${ANSI.dim}initializing session…${ANSI.reset}`
      ]
    }
    const density = options.density ?? this.preferences?.statusline ?? 'detailed'
    const selection = currentModelSelection(this.agent, this.activeModel)
    const liveModel = selection?.model ?? 'deepseek'
    const cwdName = basename(currentWorkingDirectory(this.agent)) || currentWorkingDirectory(this.agent)
    const planState = this.planModeService()?.get?.(this.agent) ?? { active: false, pending: undefined }
    const planActive = planState.pending ?? planState.active
    const planPending = planState.pending !== undefined
    const effort = this.currentEffort().toUpperCase()
    const recent = this.recentUsage()
    const hasSystemPrompt = Boolean(this.agent?.ctx?.get?.('systemPrompt'))
    const plan = this.taskPlanSnapshots()
    const planIdentity = plan.tasks.map((task) => `${task.status ?? 'pending'}:${task.content ?? ''}`).join('\x1f')
    if (this.statuslinePlanIdentity !== planIdentity) {
      this.statuslinePlanIdentity = planIdentity
      this.statuslinePlanExpanded = false
    }

    const { rows, cache } = renderStatusRows({
      columns,
      density,
      planActive,
      planPending,
      effort,
      usage: this.usage,
      contextTokens: this.contextTokens,
      active: this.active,
      presetName: this.presetName,
      permissionName: this.permissionName,
      liveModel,
      cwdName,
      sessionEvents: sessionEvents(this.agent.session),
      skills: this.skills.filter((skill) => skill.enabled !== false),
      mcpCount: this.mcpCount,
      hookCount: this.hookCount,
      localBackgroundJobs: this.localBackgroundJobs ?? [],
      recent,
      plan,
      planExpanded: this.statuslinePlanExpanded,
      maxPlanRows: options.maxPlanRows,
      hasSystemPrompt,
      git: this.gitStatus,
      turnStats: this.turnStats,
      hudGit: this.preferences?.hudGit ?? true,
      hudSpeed: this.preferences?.hudSpeed ?? true,
      hudTools: this.preferences?.hudTools ?? true,
      contextMode: this.preferences?.contextMode ?? 'both',
      contextWarnAt: this.preferences?.contextWarnAt ?? 60,
      contextCriticalAt: this.preferences?.contextCriticalAt ?? 80,
      statusRowsCache: this.statusRowsCache,
      ANSI
    })
    this.statusRowsCache = cache
    return rows
  }

  inputFrame(columns) {
    this.caretRow = undefined
    this.caretCol = undefined
    const bashMode = this.inBashMode()
    const promptStyle = this.active && this.input === '' ? `${ANSI.blue}${ANSI.bold}` : ANSI.blue
    const prompt = bashMode ? `${ANSI.bash}!${ANSI.reset} ` : `${promptStyle}❯${ANSI.reset} `
    const prefixWidth = 2
    const draftWidth = Math.max(24, columns - prefixWidth - 1)
    if (!this.agent) {
      this.caretRow = 0
      this.caretCol = prefixWidth
      return [`${prompt}${ANSI.muted}starting session…${ANSI.reset}`]
    }
    if (this.questionPanel) {
      const hint = this.questionPanel.customEditing
        ? 'type your answer · ↑ return to options · Shift+Enter newline · Enter submit'
        : '↑↓ choose · Enter select or type your own answer · Tab next'
      const remaining = this.questionPanel.timeoutSeconds
      const questionHint = remaining === undefined ? hint : `Question expires in ${remaining}s · ${hint}`
      return [`${prompt}${ANSI.muted}${truncateWidth(questionHint, Math.max(10, columns - prefixWidth - 1))}${ANSI.reset}`]
    }
    if (this.commandPalette) {
      const query = this.commandPalette.query
      const suffix = query ? `${ANSI.ink}${shorten(query, Math.max(16, columns - 28))}${ANSI.reset}` : `${ANSI.muted}type to filter${ANSI.reset}`
      this.caretRow = undefined
      this.caretCol = undefined
      return [`${prompt}${ANSI.muted}search commands · ${ANSI.reset}${suffix}`]
    }
    const status = this.active || this.message ? ` ${ANSI.dim}· ${this.message}${ANSI.reset}` : ''

    const plainImageTags = this.pendingImages.length > 0
      ? this.pendingImages.map((_ref, idx) => `[Image #${idx + 1}]`).join(' ')
      : ''
    const imageTagWidth = plainImageTags ? widthOf(plainImageTags) + 1 : 0

    const imageTags = this.pendingImages.length > 0
      ? this.pendingImages.map((_ref, idx) => `${(ANSI.cyan ?? ANSI.teal ?? ANSI.blue)}${ANSI.bold}[Image #${idx + 1}]${ANSI.reset}`).join(' ')
      : undefined

    if (this.pasteFolded && this.input !== '') {
      const hint = `[Pasted ~${this.pasteFolded.lines} lines]`
      const prefix = imageTags ? `${prompt}${imageTags} ` : prompt
      const lines = [
        `${prefix}${ANSI.blueSoft}${hint}${ANSI.reset} ${ANSI.dim}· Enter sends as-is · type to expand${ANSI.reset}${status}`
      ]
      this.caretRow = 0
      this.caretCol = prefixWidth + imageTagWidth + widthOf(hint)
      this.inputRowCount = lines.length
      this.inputWindowStart = 0
      this.inputOffsets = [0]
      return lines
    }

    if (this.input === '') {
      this.inputLayout = undefined
      this.caretRow = 0
      this.caretCol = prefixWidth + imageTagWidth
      this.inputRowCount = 1
      this.inputWindowStart = 0
      this.inputOffsets = [0]
      const emptyHint = this.active
        ? ''
        : `${ANSI.muted}type a message, or / for commands${ANSI.reset}`
      if (imageTags) {
        return [
          `${prompt}${imageTags} ${emptyHint}${status}`
        ]
      }
      if (this.promptSuggestion?.text && this.preferences?.promptSuggestions !== false) {
        const suggestion = truncateWidth(this.promptSuggestion.text, Math.max(10, columns - prefixWidth - 18))
        return [`${prompt}${ANSI.muted}${safe(suggestion)}${ANSI.reset} ${ANSI.dim}· Tab applies${ANSI.reset}`]
      }
      return [`${prompt}${emptyHint}`]
    }

    // In bash mode, the prompt prefix already shows "!", so strip the leading "!" from display
    const displayInput = bashMode && this.input.startsWith('!') ? this.input.slice(1) : this.input
    const displayCursor = bashMode && this.cursor > 0 ? Math.max(0, this.cursor - 1) : this.cursor
    const shellGhost = this.shellCompletionGhost?.() ?? ''

    const firstLineWidth = Math.max(12, draftWidth - imageTagWidth)
    const block = []
    const offsets = []
    let lineStart = 0
    let caretRow = 0
    const previous = this.inputLayout
    this.inputLayout = displayInput.split('\n').map((line, index) => {
      const layout = wrapCachedLine(safe(line), index === 0 ? firstLineWidth : draftWidth, previous?.[index])
      for (const span of layout.spans) {
        const start = lineStart + span.sourceStart
        if (start <= displayCursor) caretRow = block.length
        offsets.push(start)
        block.push(span.text)
      }
      lineStart += line.length + 1
      return layout
    })
    const caretPrefix = block[caretRow].slice(0, displayCursor - offsets[caretRow])

    const slashName = displayInput.match(/^\/([^\s]*)/)?.[1]
    const slashItem = slashName ? this.commandItems().find((item) => item.name === slashName) : undefined
    const slashPrefix = slashName !== undefined ? `/${slashName}` : undefined
    const slashColor = bashMode ? ANSI.bash : slashItem?.kind === 'skill' ? `${ANSI.blue}${ANSI.bold}` : `${ANSI.blueSoft}${ANSI.bold}`
    const fileColor = `${(ANSI.cyan ?? ANSI.teal ?? ANSI.blueSoft)}${ANSI.bold}`
    const urlColor = `${ANSI.blueSoft}${ANSI.bold}`
    const semanticSpans = []
    const addSpan = (start, end, style, priority) => {
      if (end > start) semanticSpans.push({ start, end, style, priority })
    }
    if (slashPrefix) addSpan(0, slashPrefix.length, slashColor, 1)
    for (const match of displayInput.matchAll(/(?:https?|ftp):\/\/[^\s<>()]+/g)) {
      addSpan(match.index, match.index + match[0].length, urlColor, 3)
    }
    for (const match of displayInput.matchAll(/(^|[\s])(@[^\s@]+)/g)) {
      const prefixLength = match[1].length
      addSpan(match.index + prefixLength, match.index + match[0].length, fileColor, 2)
    }
    for (const match of displayInput.matchAll(/\[Pasted text #\d+ \+\d+ lines\]/g)) {
      addSpan(match.index, match.index + match[0].length, `${(ANSI.cyan ?? ANSI.teal ?? ANSI.blueSoft)}${ANSI.bold}`, 2)
    }
    semanticSpans.sort((a, b) => a.start - b.start || b.priority - a.priority)
    const selectionStart = this.selection ? Math.min(this.selection.start, this.selection.end) : undefined
    const selectionEnd = this.selection ? Math.max(this.selection.start, this.selection.end) : undefined

    const formatLineText = (text, offset) => {
      if (bashMode) return `${ANSI.bash}${safe(text)}${ANSI.reset}`
      if (text === '') return ''
      const start = offset
      const end = offset + text.length
      const boundaries = new Set([start, end])
      for (const span of semanticSpans) {
        if (span.end <= start || span.start >= end) continue
        boundaries.add(Math.max(start, span.start))
        boundaries.add(Math.min(end, span.end))
      }
      if (selectionStart !== undefined && selectionEnd !== undefined && selectionEnd > start && selectionStart < end) {
        boundaries.add(Math.max(start, selectionStart))
        boundaries.add(Math.min(end, selectionEnd))
      }
      const points = [...boundaries].sort((a, b) => a - b)
      let output = ''
      for (let index = 0; index < points.length - 1; index++) {
        const partStart = points[index]
        const partEnd = points[index + 1]
        const value = safe(text.slice(partStart - start, partEnd - start))
        if (!value) continue
        const style = semanticSpans
          .filter((span) => span.start <= partStart && span.end >= partEnd)
          .sort((a, b) => b.priority - a.priority)[0]?.style ?? ANSI.ink
        const selected = selectionStart !== undefined && selectionEnd !== undefined && selectionStart < partEnd && selectionEnd > partStart
        output += selected
          ? `${style}\x1b[7m${value}\x1b[27m${ANSI.reset}`
          : `${style}${value}${ANSI.reset}`
      }
      return output
    }

    const limit = this.inputMaxRows ?? block.length
    const total = block.length
    let windowStart = 0
    if (total > limit) {
      windowStart = Math.min(Math.max(0, caretRow - limit + 1), total - limit)
    }
    const out = []
    for (let i = windowStart; i < Math.min(total, windowStart + limit); i++) {
      const prefix = (i === 0) ? (imageTags ? `${prompt}${imageTags} ` : prompt) : '  '
      const isLastInputLine = i === total - 1 && shellGhost && displayCursor === displayInput.length
      const ghostBudget = isLastInputLine ? draftWidth - widthOf(visibleOf(block[i] ?? '')) : 0
      const ghost = isLastInputLine && ghostBudget > 0
        ? `${ANSI.muted}${safe(truncateWidth(shellGhost, ghostBudget))}${ANSI.reset}`
        : ''
      out.push(`${prefix}${formatLineText(block[i], offsets[i] ?? 0)}${ghost}`)
    }
    this.caretRow = caretRow - windowStart
    this.caretCol = prefixWidth + (caretRow === 0 ? imageTagWidth : 0) + widthOf(caretPrefix)
    this.inputRowCount = out.length
    this.inputWindowStart = windowStart
    this.inputOffsets = offsets
    out[out.length - 1] = `${out[out.length - 1]}${status}`
    return out
  }

  clearFooter() {
    if (this.lastFooterHeight > 0) {
      const columns = Math.max(60, process.stdout.columns || 100)
      const up = this.footerCursorRows(columns)
      if (up > 0) {
        process.stdout.write(`\x1b[?25l\r\x1b[${up}A\x1b[J`)
      } else {
        process.stdout.write(`\x1b[?25l\r\x1b[J`)
      }
      this.lastFooterHeight = 0
      this.lastCursorRowInFooter = 0
      this.lastCursorColumnInFooter = 0
      this.lastFooterLines = []
      this.previousFooter = undefined
    }
  }

  footerCursorRows(columns) {
    const lines = this.lastFooterLines
    if (!Array.isArray(lines) || lines.length === 0) return this.lastCursorRowInFooter ?? 0
    const cursorRow = Math.max(0, Math.min(this.lastCursorRowInFooter ?? 0, lines.length - 1))
    const wrappedRows = (line) => Math.max(1, Math.ceil(widthOf(visibleOf(line)) / columns))
    let up = 0
    for (let index = 0; index < cursorRow; index++) up += wrappedRows(lines[index])
    return up + Math.floor(Math.max(0, this.lastCursorColumnInFooter ?? 0) / columns)
  }

  commitToScrollback(lines) {
    if (!lines || lines.length === 0 || !this.terminalOpen) return
    if (this.screenRenderer?.isAltScreen) {
      this.reprojectDocument(true)
      this.render()
      return
    }
    const columns = Math.max(60, process.stdout.columns || 100)
    const rows = Math.max(16, process.stdout.rows || 30)

    let erase = ''
    if (this.lastFooterHeight > 0) {
      const up = this.footerCursorRows(columns)
      erase = up > 0 ? `\x1b[?25l\r\x1b[${up}A\x1b[J` : `\x1b[?25l\r\x1b[J`
    }
    this.lastFooterHeight = 0
    this.lastCursorRowInFooter = 0
    this.lastCursorColumnInFooter = 0
    this.lastFooterLines = []
    this.previousFooter = undefined

    const content = lines.join('\n') + '\n'

    const footerLines = this.buildFooter(columns, rows)
    const renderedFooterLines = footerLines.map((line) => truncateAnsi(line, columns))
    const footerText = renderedFooterLines.map((line) => `${line}\x1b[K`).join('\n')
    this.lastFooterHeight = footerLines.length
    this.lastColumns = columns
    this.lastFooterLines = renderedFooterLines

    let cursorMove = ''
    const hasTypingOverlay = Boolean(this.commandPalette || this.filePicker)
    const hasModalOverlay = (this.pendingApproval || this.questionPanel || this.help || this.menu || this.effortPicker || this.picker || this.historySearch || this.modelPicker || this.variantPicker || this.providerPanel || this.presetPicker || this.jobPanel || this.settingsPicker || this.mcpPanel || this.presetConfirm || this.exitConfirm || this.exportConfirm || this.skillsPanel || this.messageQueuePanel) && !hasTypingOverlay
    const overlayCaret = this.overlayCaretRow !== undefined
    if (overlayCaret || (this.caretRow !== undefined && this.inputTopInFooter !== undefined && !hasModalOverlay)) {
      const rowInFooter = overlayCaret
        ? this.overlayCaretRow
        : this.inputTopInFooter + this.caretRow
      const caretCol = overlayCaret ? this.overlayCaretCol : this.caretCol
      const upLines = (footerLines.length - 1) - rowInFooter
      cursorMove = upLines > 0
        ? `\r\x1b[${upLines}A\x1b[${Math.max(1, (caretCol ?? 0) + 1)}G\x1b[?25h`
        : `\r\x1b[${Math.max(1, (caretCol ?? 0) + 1)}G\x1b[?25h`
      this.lastCursorRowInFooter = rowInFooter
      this.lastCursorColumnInFooter = caretCol ?? 0
    } else {
      cursorMove = '\x1b[?25l'
      this.lastCursorRowInFooter = footerLines.length - 1
      this.lastCursorColumnInFooter = widthOf(visibleOf(renderedFooterLines.at(-1) ?? ''))
    }

    process.stdout.write(`${erase}${content}${footerText}${cursorMove}`)
  }

  async commitToScrollbackChunked(lines) {
    if (!lines || lines.length === 0) return
    const wasOpen = this.terminalOpen
    if (!wasOpen) return
    this.isCommittingScrollback = true
    try {
      this.clearFooter()
      process.stdout.write(lines.join('\n') + '\n')
    } finally {
      this.isCommittingScrollback = false
    }
    this.render()
  }

  buildFooter(columns, rows) {
    const lines = []
    this.overlayCaretRow = undefined
    this.overlayCaretCol = undefined
    if (this.questionPanel?.customEditing) this.questionPanel.inputCursorIndex = this.cursor
    const bashMode = this.inBashMode()
    const topRows = this.topPanelRows(columns, rows)
    const hasCompactProgress = Boolean(this.compactState)
    const hasActiveProgress = this.active && !this.questionPanel && !this.pendingApproval && !this.messageQueuePanel && !this.streaming?.text
    const progressRows = hasCompactProgress
      ? 2 + (this.compactState.phrase ? 1 : 0) + (this.compactState.tip ? 1 : 0)
      : hasActiveProgress ? 3 : 0
    this.inputMaxRows = Math.max(3, Math.min(10, rows - 10))
    let inputLines = this.inputFrame(columns)
    if (this.pendingApproval) {
      // A draft is inactive while permission is pending. Leave room for the
      // approval context and all three choices before spending rows on it.
      inputLines = inputLines.slice(0, Math.max(1, rows - progressRows - 7))
    }
    const approvalRows = Math.max(0, rows - progressRows - inputLines.length - 3)
    const bottomRows = this.bottomPanelRows(columns, rows, approvalRows)
    const queueEntries = this.queuedMessageEntries()
    const queueBudget = Math.max(1, rows - 1 - 3 - progressRows - 1)
    const queueRows = bottomRows.length > 0 || queueEntries.length === 0 ? []
      : queueBudget < 4
        ? [truncateWidth(`  ${ANSI.muted}QUEUED · ${queueEntries.length} · /queue manage${ANSI.reset}`, columns)]
        : renderMessageQueue(queueEntries, undefined, Math.min(rows >= 24 ? 2 : 1, queueBudget - 3), columns, ANSI)
    const statusBudget = Math.max(1, rows - 1 - 3 - progressRows - queueRows.length)
    const preferredDensity = this.preferences?.statusline ?? 'detailed'
    const density = preferredDensity === 'detailed' && statusBudget < 4
      ? (statusBudget >= 2 ? 'compact' : 'minimal')
      : preferredDensity === 'compact' && statusBudget < 2 ? 'minimal' : preferredDensity
    const maxPlanRows = density === 'detailed' ? Math.max(0, statusBudget - 4) : 0
    const statusRows = bottomRows.length > 0
      ? []
      : bashMode
        ? [`  ${ANSI.bash}! for shell mode${ANSI.reset}`]
        : this.statusRows(columns, { density, maxPlanRows })
    
    if (this.compactState) {
      lines.push('')
      const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
      const frame = frames[Math.floor(Date.now() / 80) % frames.length]
      const dots = ['.  ', '.. ', '...', '.. '][Math.floor(Date.now() / 240) % 4]
      const elapsed = this.compactState.startedAt
        ? formatDurationMs(Date.now() - this.compactState.startedAt)
        : '0.1s'

      lines.push(`  ${ANSI.blueSoft}${frame}${ANSI.reset} ${ANSI.bold}Compacting conversation history${dots}${ANSI.reset} ${ANSI.dim}(${elapsed})${ANSI.reset}`)
      if (this.compactState.phrase) {
        lines.push(`    ${ANSI.dim}│ ${this.compactState.phrase}${ANSI.reset}`)
      }
      if (this.compactState.tip) {
        lines.push(`    ${ANSI.dim}└ ${this.compactState.tip}${ANSI.reset}`)
      }
    } else if (hasActiveProgress) {
      lines.push('')
      const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
      const frame = frames[Math.floor(Date.now() / 80) % frames.length]
      const dots = ['.  ', '.. ', '...', '.. '][Math.floor(Date.now() / 240) % 4]
      const elapsedSec = this.turnStartTime
        ? Math.max(1, Math.floor((Date.now() - this.turnStartTime) / 1000))
        : (this.reasoningAt ? Math.max(1, Math.floor((Date.now() - this.reasoningAt) / 1000)) : 1)

      const currentTurnTokens = Math.max(0, (this.usage?.output ?? 0) - (this.turnStartOutputTokens ?? 0))
      const tokStr = currentTurnTokens > 0 ? ` · ↓ ${formatTokens(currentTurnTokens)} tokens` : ''
      const speed = this.turnStats?.speed || 0
      const speedStr = speed > 0 ? ` · ${speed >= 10 ? speed.toFixed(1) : speed.toFixed(2)} tok/s` : ''

      let phrase = 'Ideating'
      let effortSuffix = ''
      let icon = '✻'
      if (this.streaming?.tool) {
        const toolName = this.streaming.tool.name || 'tool'
        phrase = `Calling ${toolName}`
      } else if (this.streaming?.text) {
        phrase = 'Generating response'
      } else if (this.streaming?.reasoning) {
        phrase = this.activityPhrase() || 'Ideating'
        icon = '✦'
        const effort = (this.reasoningEffort && this.reasoningEffort !== 'DEFAULT')
          ? ` · thinking with ${this.reasoningEffort.toLowerCase()} effort`
          : ' · thinking'
        effortSuffix = effort
      } else {
        phrase = this.activityPhrase() || 'Ideating'
      }

      lines.push(`  ${ANSI.peach}${icon} ${phrase}${dots}${ANSI.reset} ${ANSI.dim}(${formatDurationMs(elapsedSec * 1000)}${effortSuffix}${tokStr}${speedStr})${ANSI.reset}`)
      lines.push('')
    }

    // 1. Floating overlay rows (z-index higher layer, floating over messages above input)
    this.floatingRows = topRows
    if (this.inputRouter?.pasteStalled) {
      this.floatingRows = [ANSI.amber + '  Waiting for paste · Ctrl+C to discard' + ANSI.reset]
    } else if (this.activeBash?.output && !topRows.length && !bottomRows.length && !this.pendingApproval && !this.questionPanel) {
      const tail = safe(this.activeBash.output.replace(/\r\n?/g, '\n')).trimEnd().split('\n').slice(-3)
      this.floatingRows = tail.map(line => '  ' + ANSI.dim + truncateWidth(line.replace(/\t/g, '    '), columns - 2) + ANSI.reset)
    }

    // 2. Input box top separator (with History indicator or Scroll-to-bottom indicator)
    let topRule
    const linesBelow = this.viewport ? (this.viewport.maxScroll() - this.viewport.scrollTop) : 0
    if (this.historyIndex !== -1 && this.history.length > 0) {
      const histPos = `${this.historyIndex + 1}/${this.history.length}`
      const badgeText = `─── History ${histPos} `
      const remain = Math.max(2, columns - widthOf(visibleOf(badgeText)))
      topRule = `${this.ruleStyle()}─── ${ANSI.dim}History ${histPos}${ANSI.reset}${this.ruleStyle()} ${'─'.repeat(remain)}${ANSI.reset}`
    } else if (linesBelow > 0 && !this.viewport.followEnd) {
      const jumpText = ` ↓ Jump to bottom (Esc · ${linesBelow} lines below) `
      const jumpWidth = widthOf(jumpText)
      const leftRuleWidth = Math.max(0, Math.floor((columns - jumpWidth) / 2))
      const rightRuleWidth = Math.max(0, columns - jumpWidth - leftRuleWidth)
      topRule = `${this.ruleStyle()}${'─'.repeat(leftRuleWidth)}${ANSI.reset} ${ANSI.blue}${ANSI.bold}↓ Jump to bottom${ANSI.reset} ${ANSI.dim}(Esc · ${linesBelow} lines below)${ANSI.reset} ${this.ruleStyle()}${'─'.repeat(rightRuleWidth)}${ANSI.reset}`
    } else {
      topRule = `${this.ruleStyle()}${'─'.repeat(Math.max(10, columns))}${ANSI.reset}`
    }

    // 3. Input prompt
    lines.push(...queueRows)
    lines.push(topRule)
    this.inputTopInFooter = lines.length
    lines.push(...inputLines)

    // 4. Secondary bottom panel / statusline
    if (bottomRows.length > 0) {
      lines.push(`${this.ruleStyle()}${'─'.repeat(Math.max(10, columns))}${ANSI.reset}`)
      const bottomTopInFooter = lines.length
      lines.push(...bottomRows)
      if (this.questionPanel?.customEditing && this.questionPanel.inputCursor) {
        this.overlayCaretRow = bottomTopInFooter + this.questionPanel.inputCursor.row
        this.overlayCaretCol = this.questionPanel.inputCursor.col
      }
    } else {
      lines.push(`${this.ruleStyle()}${'─'.repeat(Math.max(10, columns))}${ANSI.reset}`)
      lines.push(...statusRows)
    }

    return lines
  }

  topPanelRows(columns, rows) {
    const capacity = 4
    let items = []
    if (this.menu) items = renderMenuPanel(this.menu, capacity, columns, ANSI)
    else if (this.commandPalette) items = renderCommandPalette(this.commandPalette, capacity, columns, ANSI)
    else if (this.filePicker) items = renderFilePicker(this.filePicker, capacity, columns, ANSI)
    else if (this.historySearch) items = renderHistorySearch(this.historySearch, capacity, columns, ANSI)
    if (!items || items.length === 0) return []
    return ['', ...items]
  }

  bottomPanelRows(columns, rows, approvalRows = Math.max(0, rows - 4)) {
    const capacity = Math.max(2, Math.min(8, rows - 10))
    const inlineApproval = this.inlinePanelRows(columns, approvalRows)
    if (inlineApproval.length > 0) return inlineApproval
    if (this.help) return renderHelpPanel(columns, ANSI)
    if (this.mcpPanel) return renderMcpPanel(this.mcpPanel, capacity, ANSI)
    if (this.questionPanel) {
      const question = this.currentQuestion()
      const budget = question?.intent?.kind === 'plan-review' ? approvalRows : rows
      return renderQuestionPanel(this.questionPanel, question, columns, budget, ANSI)
    }
    if (this.presetConfirm) return renderPresetConfirm(this.presetConfirm, ANSI)
    if (this.exitConfirm) return renderExitConfirm(this.exitConfirm, columns, ANSI)
    if (this.exportConfirm) return renderExportConfirm(this.exportConfirm, columns, ANSI)
    if (this.skillsPanel) return renderSkillsPanel(this.skillsPanel, this.skills ?? [], capacity, columns, ANSI)
    if (this.messageQueuePanel) return renderMessageQueue(this.queuedMessageEntries(), this.messageQueuePanel, capacity, columns, ANSI)
    if (this.presetPicker) return renderPresetPicker(this.presetPicker, this.presetName, capacity, columns, ANSI)
    if (this.jobPanel) {
      const jobsCapacity = Math.max(6, Math.min(16, rows - 7))
      return renderJobPanel(this.jobPanel, this.selectedJob(), jobsCapacity, columns, ANSI)
    }
    if (this.settingsPicker) return renderSettingsPicker(this.settingsPicker, this.preferences, ANSI)
    if (this.effortPicker) return renderEffortPicker(this.effortPicker, ANSI)
    if (this.modelPicker) return renderModelPicker(this.modelPicker, currentModelSelection(this.agent, this.activeModel) ?? this.ctx.agentDefaultModel?.currentSelection?.(), capacity, columns, ANSI)
    if (this.variantPicker) return renderVariantPicker(this.variantPicker, this.reasoningEffort ?? 'high', ANSI)
    if (this.providerPanel) {
      const { view } = this.providerPanel
      if (view === 'add-preset') return renderAddPresetPicker(this.providerPanel, capacity, columns, ANSI)
      if (view === 'form') return renderProviderForm(this.providerPanel, columns, ANSI)
      if (view === 'models') return renderProviderModels(this.providerPanel, capacity, columns, ANSI)
      if (view === 'discover') return renderDiscoverModelsModal(this.providerPanel, capacity, columns, ANSI)
      if (view === 'delete-confirm') return renderDeleteConfirmModal(this.providerPanel, ANSI)
      return renderProviderList(this.providerPanel, currentModelSelection(this.agent, this.activeModel) ?? this.ctx.agentDefaultModel?.currentSelection?.(), capacity, columns, ANSI)
    }
    if (this.picker) return renderSessionPicker(this.picker, capacity, columns, ANSI)
    return []
  }

  panelRows(columns, rows) {
    const top = this.topPanelRows(columns, rows)
    if (top.length > 0) return top
    return this.bottomPanelRows(columns, rows)
  }

  inlinePanelRows(columns, maxRows) {
    return renderInlineApproval(this.pendingApproval, this.approvalChoice, (req, cols) => this.approvalDiffLines(req, cols), columns, ANSI, maxRows)
  }

  filePickerRows(columns, capacity = 4) {
    return renderFilePicker(this.filePicker, capacity, columns, ANSI)
  }

  renderInitialization() {
    const columns = Math.max(60, process.stdout.columns || 100)
    const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
    const frame = frames[Math.floor(Date.now() / 80) % frames.length]
    const label = this.initializing.continuing ? 'Restoring previous session…' : 'Starting DSH OMC…'
    const line = `${ANSI.blueSoft}${frame}${ANSI.reset} ${ANSI.muted}${label}${ANSI.reset}`
    process.stdout.write(`\x1b[?25l\r${truncateAnsi(line, columns)}\x1b[K`)
  }

  render({ deferProjection = false } = {}) {
    if (!this.terminalOpen || this.isCommittingScrollback) return
    // Input can reuse the current viewport. Its pending projection timer
    // still owns the stream/durable update, even during continuous typing.
    if (!deferProjection && this.transcriptProjectionPending) {
      this.reprojectDocument(true)
    } else if (!deferProjection && this.needsLiveProjection) {
      this.needsLiveProjection = false
      this.reprojectLiveStream(true)
    }
    if (this.initializing) {
      this.renderInitialization()
      return
    }
    const columns = process.stdout.columns || 80
    const rows = process.stdout.rows || 24
    const footerLines = this.buildFooter(columns, rows)
    const previousFooter = this.lastColumns === columns ? this.previousFooter : undefined
    const renderedFooterLines = footerLines.map((line, index) =>
      previousFooter?.[index] === line ? this.lastFooterLines[index] : truncateAnsi(line, columns))
    this.previousFooter = footerLines

    this.lastFooterHeight = footerLines.length
    this.lastColumns = columns
    this.lastFooterLines = renderedFooterLines

    const viewportHeight = Math.max(1, rows - footerLines.length)
    this.viewport.setDimensions(columns, viewportHeight)

    let visibleRows = this.viewport.getVisibleRows()
    visibleRows = this.selectionController.applySelectionHighlight(visibleRows, this.viewport, ANSI)

    const hasTypingOverlay = Boolean(this.commandPalette || this.filePicker)
    const hasModalOverlay = (this.pendingApproval || this.questionPanel || this.help || this.menu || this.effortPicker || this.picker || this.historySearch || this.modelPicker || this.variantPicker || this.providerPanel || this.presetPicker || this.jobPanel || this.settingsPicker || this.mcpPanel || this.presetConfirm || this.exitConfirm || this.exportConfirm || this.skillsPanel || this.messageQueuePanel) && !hasTypingOverlay
    const overlayCaret = this.overlayCaretRow !== undefined
    let cursorRow = 0
    let cursorCol = 0
    let cursorVisible = true
    if (overlayCaret || (this.caretRow !== undefined && this.inputTopInFooter !== undefined && !hasModalOverlay)) {
      cursorRow = overlayCaret
        ? this.overlayCaretRow
        : this.inputTopInFooter + this.caretRow
      cursorCol = overlayCaret ? this.overlayCaretCol : this.caretCol
      cursorVisible = true
      this.lastCursorRowInFooter = cursorRow
      this.lastCursorColumnInFooter = cursorCol ?? 0
    } else {
      cursorRow = footerLines.length - 1
      cursorCol = widthOf(visibleOf(renderedFooterLines.at(-1) ?? ''))
      cursorVisible = false
      this.lastCursorRowInFooter = cursorRow
      this.lastCursorColumnInFooter = cursorCol
    }

    if (this.screenRenderer?.isAltScreen) {
      const clear = this.clearScreenRequested || false
      this.clearScreenRequested = false
      const floatingLines = (this.floatingRows || []).map((line) => truncateAnsi(line, columns))
      const frame = this.screenRenderer.composeFrame(visibleRows, renderedFooterLines, {
        columns,
        rows,
        cursor: { row: cursorRow, col: cursorCol, visible: cursorVisible },
        floatingRows: floatingLines
      })
      this.screenRenderer.renderFrame(frame, { columns, rows, clearScreen: clear })
      return
    }

    // Fallback for non-alt-screen (e.g. tests)
    const renderedFloatingLines = (this.floatingRows || []).map((line) => truncateAnsi(line, columns))
    const footerText = [...renderedFloatingLines, ...renderedFooterLines].map((line) => `${line}\x1b[K`).join('\n')
    let erase = ''
    if (this.lastFooterHeight > 0) {
      const up = this.footerCursorRows(columns)
      if (up > 0) {
        erase = `\x1b[?25l\r\x1b[${up}A\x1b[J`
      } else {
        erase = `\x1b[?25l\r\x1b[J`
      }
    }
    let cursorMove = ''
    if (cursorVisible) {
      const upLines = (footerLines.length - 1) - cursorRow
      if (upLines > 0) {
        cursorMove = `\r\x1b[${upLines}A\x1b[${Math.max(1, (cursorCol ?? 0) + 1)}G\x1b[?25h`
      } else {
        cursorMove = `\r\x1b[${Math.max(1, (cursorCol ?? 0) + 1)}G\x1b[?25h`
      }
    } else {
      cursorMove = '\x1b[?25l'
    }
    process.stdout.write(`${erase}${footerText}${cursorMove}`)
  }
}

// ── plugin entry ─────────────────────────────────────────────────────────

export function apply(ctx, config) {
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  ctx.systemPrompt?.section?.({
    name: 'tui-execution-discipline',
    order: 109,
    text: 'When working, do not repeat plans, promises, or status lines. Make at most one concise progress statement before a tool call. After verification, either perform the requested action or give a final answer; never keep restating an intended action instead of calling its tool.'
  })
  ctx.systemPrompt?.section?.({
    name: 'tui-background-shell',
    order: 110,
    text: 'Use run_in_background: true only for independent work expected to outlive the next reasoning step: installs, builds, full test suites, dev servers, watchers, and long migrations. Keep a Bash call foreground when its output is needed before the next action. After backgrounding, continue useful work; use job_output only when its result is needed. Do not emulate backgrounding with nohup or a trailing &. The user manages jobs through /jobs.'
  })
  const skillDisposers = registerBundledSkills(ctx)
  const app = new TuiApp(ctx, config)
  const removeVisionRouter = registerVisionRouter(app)
  const removeBrowserLease = registerBrowserLease(ctx)
  void app.start().catch(async (error) => {
    await removeBrowserLease()
    removeVisionRouter()
    await app.stop({ ignoreJobErrors: true })
    for (const dispose of skillDisposers.values()) {
      try { dispose() } catch {}
    }
    process.stderr.write(`dsh-omc-tui: ${error instanceof Error ? error.message : String(error)}\n`)
    ctx.get('appExit')?.(1)
  })
  return async () => {
    await removeBrowserLease()
    removeVisionRouter()
    await app.stop({ ignoreJobErrors: true })
    for (const dispose of skillDisposers.values()) {
      try { dispose() } catch {}
    }
  }
}
