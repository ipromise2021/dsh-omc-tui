import { safe, shorten, truncateWidth } from '../renderer/ansi.js'
import { ANSI as defaultAnsi } from '../renderer/themes.js'

/**
 * Render the main provider management list
 */
export function renderProviderList(providerPanel, currentSelection, capacity, columns, ANSI = defaultAnsi) {
  const providers = providerPanel.providers ?? []
  const currentProviderId = currentSelection?.provider ?? ''
  const slots = Math.max(1, capacity - 2)
  const start = Math.min(Math.max(0, providerPanel.selected - slots + 1), Math.max(0, providers.length - slots))
  const shown = providers.slice(start, start + slots)

  const lines = [
    `  ${ANSI.muted}MODEL PROVIDERS · 提供方管理${ANSI.reset}  ${ANSI.dim}· ${providers.length} registered${ANSI.reset}`,
    ''
  ]

  if (providers.length === 0) {
    lines.push(`  ${ANSI.dim}(no providers available · press [C] to add custom provider)${ANSI.reset}`)
  } else {
    for (let index = 0; index < shown.length; index++) {
      const entry = shown[index]
      const isSelected = index + start === providerPanel.selected
      const marker = isSelected ? `${ANSI.blue}>${ANSI.reset}` : ' '
      const isCurrent = entry.id === currentProviderId
      const isCustom = !!entry.custom
      const hasKey = entry.hasKey === true

      // Status indicator dot
      const dot = hasKey
        ? `${ANSI.bash}●${ANSI.reset}`
        : `${ANSI.amber}○${ANSI.reset}`

      // Tags and badges
      const customTag = isCustom ? ` ${ANSI.coral}[Custom]${ANSI.reset}` : ''
      const currentTag = isCurrent ? ` ${ANSI.bash}✓ active${ANSI.reset}` : ''
      const protocolTag = entry.api ? `${ANSI.dim}(${entry.api})${ANSI.reset}` : ''

      const label = `${entry.name || entry.id}${customTag}`
      const modelsCount = entry.modelsCount !== undefined ? `${entry.modelsCount} models` : ''
      const meta = [entry.id !== entry.name ? entry.id : '', protocolTag, modelsCount].filter(Boolean).join(' · ')

      const rowText = `${marker}  ${dot} ${ANSI.blueSoft}${truncateWidth(safe(label), Math.max(26, columns - 45))}${ANSI.reset}  ${ANSI.dim}${shorten(safe(meta), Math.max(14, columns - 50))}${ANSI.reset}${currentTag}`
      lines.push(rowText)
    }
  }

  const selectedProvider = providers[providerPanel.selected]
  const isSelectedOfficial = selectedProvider?.id === 'deepseek-official'
  const deleteActionText = isSelectedOfficial ? '' : '  ·  [D] Delete'

  lines.push('')
  lines.push(`  ${ANSI.muted}[A] Add Preset  ·  [C] Add Custom  ·  [E/Enter] Edit Provider${deleteActionText}  ·  [Esc] Close${ANSI.reset}`)
  return lines
}

/**
 * Render preset provider selection dialog
 */
export function renderAddPresetPicker(providerPanel, capacity, columns, ANSI = defaultAnsi) {
  const presets = providerPanel.presetCandidates ?? []
  const slots = Math.max(1, capacity - 2)
  const start = Math.min(Math.max(0, providerPanel.selected - slots + 1), Math.max(0, presets.length - slots))
  const shown = presets.slice(start, start + slots)

  return [
    `  ${ANSI.muted}ADD PRESET PROVIDER · 添加预设提供方${ANSI.reset}  ${ANSI.dim}· select a provider to configure${ANSI.reset}`,
    '',
    ...shown.map((item, index) => {
      const marker = index + start === providerPanel.selected ? `${ANSI.blue}>${ANSI.reset}` : ' '
      const desc = item.description ? ` · ${item.description}` : ''
      return `${marker}  ${ANSI.blueSoft}${truncateWidth(safe(item.name || item.id), Math.max(24, columns - 30))}${ANSI.reset}  ${ANSI.dim}${item.id}${desc}${ANSI.reset}`
    }),
    '',
    `  ${ANSI.muted}↑↓ navigate  ·  Enter configure  ·  Esc back${ANSI.reset}`
  ]
}

/**
 * Render custom provider / edit provider form wizard
 */
export function renderProviderForm(providerPanel, columns, ANSI = defaultAnsi) {
  const form = providerPanel.formDraft ?? {}
  const activeFieldIndex = providerPanel.formField ?? 0
  const isNew = !providerPanel.editingProvider

  if (providerPanel.catalogMode) {
    const id = form.id || providerPanel.editingProvider?.id || ''
    const nameFocused = activeFieldIndex === 1
    const keyFocused = activeFieldIndex === 4
    const modelsFocused = activeFieldIndex === 5
    const cursor = `${ANSI.blue}█${ANSI.reset}`
    const nameValue = form.displayName ?? ''
    const nameDisplay = nameFocused
      ? `${ANSI.blueSoft}${safe(nameValue)}${cursor}`
      : nameValue
        ? `${ANSI.dim}${safe(nameValue)}${ANSI.reset}`
        : `${ANSI.dim}(empty)${ANSI.reset}`
    const typed = form.apiKey ?? ''
    const keyValue = typed
      ? `${ANSI.blueSoft}${'•'.repeat(Math.min(18, typed.length))}${ANSI.blue}█${ANSI.reset}`
      : form.hasStoredKey
        ? `${ANSI.dim}(configured · type to replace)${ANSI.reset}${keyFocused ? cursor : ''}`
        : `${ANSI.dim}(not configured)${ANSI.reset}${keyFocused ? cursor : ''}`
    const models = form.models || []
    const inherited = form.modelsMode === 'inherit'
    const source = inherited
      ? models.length > 0
        ? `${ANSI.bash}DSH 内置目录${ANSI.reset} ${ANSI.dim}(inherited · ${models.length} models)${ANSI.reset}`
        : `${ANSI.bash}DSH 内置目录${ANSI.reset} ${ANSI.dim}(default · applied after save)${ANSI.reset}`
      : `${ANSI.bash}${models.length} model IDs${ANSI.reset} ${ANSI.dim}(explicit list)${ANSI.reset}`
    const endpoint = form.baseURL || providerPanel.editingProvider?.catalogBaseURL || ''
    const lines = [
      `  ${ANSI.muted}EDIT PROVIDER · 配置内置提供方: ${ANSI.blueSoft}${safe(id)}${ANSI.reset}`,
      `  ${ANSI.dim}${'─'.repeat(Math.max(20, Math.min(76, columns - 4)))}${ANSI.reset}`,
      `  ${ANSI.ink}${ANSI.bold}${'Provider ID (Route)'.padEnd(22)}${ANSI.reset} : ${ANSI.dim}${safe(id)}${ANSI.reset}`,
      `  ${ANSI.ink}${ANSI.bold}${'Endpoint / Protocol'.padEnd(22)}${ANSI.reset} : ${ANSI.dim}${endpoint ? `${safe(endpoint)} (preserved)` : 'managed by installed catalog (preserved)'}${ANSI.reset}`,
      `${nameFocused ? `${ANSI.blue}>${ANSI.reset} ` : '  '}${ANSI.ink}${ANSI.bold}${'Display Name'.padEnd(22)}${ANSI.reset} : ${nameDisplay}`
    ]
    if (nameFocused) lines.push(`     ${ANSI.dim}展示名称；留空表示使用 Provider ID${ANSI.reset}`)
    lines.push(`${keyFocused ? `${ANSI.blue}>${ANSI.reset} ` : '  '}${ANSI.ink}${ANSI.bold}${'API Key'.padEnd(22)}${ANSI.reset} : ${keyValue}`)
    if (keyFocused) lines.push(`     ${ANSI.dim}留空保留现有 Key；输入会替换官方凭据服务中保存的凭据${ANSI.reset}`)
    lines.push(`${modelsFocused ? `${ANSI.blue}>${ANSI.reset} ` : '  '}${ANSI.ink}${ANSI.bold}${'Models Catalog'.padEnd(22)}${ANSI.reset} : ${source}`)
    if (models.length > 0) {
      const preview = models.slice(0, 3).map((m) => m.id || m.name).join(', ')
      const more = models.length > 3 ? ` ... (+${models.length - 3} more)` : ''
      lines.push(`     ${ANSI.dim}IDs: ${safe(preview)}${more}${ANSI.reset}`)
    }
    if (modelsFocused) {
      lines.push(`     ${ANSI.dim}[Enter/M] 管理模型 ID · [F] 从官方拉取最新列表 · [R] 恢复内置默认${ANSI.reset}`)
    }
    if (providerPanel.formError) {
      lines.push('', `  ${ANSI.coral}⚠ ${providerPanel.formError}${ANSI.reset}`)
    }
    const deleteHint = id !== 'deepseek-official' ? '  ·  [Ctrl+D] Delete' : ''
    lines.push('', `  ${ANSI.muted}↑↓/Tab 切换字段  ·  Enter 下一字段 / 在 Models 上管理模型  ·  [Ctrl+S] Save${deleteHint}  ·  [Esc] Cancel${ANSI.reset}`)
    return lines
  }

  const fields = [
    { key: 'id', label: 'Provider ID (Route)', desc: '小写英文字母与数字，如: ollama, vllm, deepseek-local', readonly: !isNew },
    { key: 'displayName', label: 'Display Name', desc: '在界面中展示的名称，如: Ollama Local Server' },
    { key: 'baseURL', label: 'Base URL', desc: 'API 端点基础地址，如: http://localhost:11434/v1' },
    { key: 'api', label: 'API Protocol', desc: 'DSH 线协议 (< / > 或 Space 切换)', isSelect: true },
    { key: 'apiKey', label: 'API Key', desc: '端点密钥 (留空表示无需鉴权/本地端点)', isSecret: true },
    { key: 'modelsSection', label: 'Models Catalog', desc: '模型 ID 列表 (增删改或从官方拉取)', isModels: true }
  ]

  const title = isNew
    ? `  ${ANSI.muted}ADD CUSTOM PROVIDER · 新建自定义模型提供方${ANSI.reset}`
    : `  ${ANSI.muted}EDIT PROVIDER · 配置提供方: ${ANSI.blueSoft}${form.id || ''}${ANSI.reset}`

  const lines = [
    title,
    `  ${ANSI.dim}${'─'.repeat(Math.max(20, Math.min(76, columns - 4)))}${ANSI.reset}`
  ]

  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]
    const isFocused = i === activeFieldIndex
    const prefix = isFocused ? `${ANSI.blue}>${ANSI.reset} ` : '  '

    if (f.isSelect) {
      const protocols = providerPanel.protocols || ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']
      const currentProto = form.api || protocols[0] || 'openai-completions'
      const valStr = isFocused ? `${ANSI.blue}‹ ${currentProto} ›${ANSI.reset}` : `${ANSI.dim}‹ ${currentProto} ›${ANSI.reset}`
      lines.push(`${prefix}${ANSI.ink}${ANSI.bold}${f.label.padEnd(22)}${ANSI.reset} : ${valStr}`)
      if (isFocused) lines.push(`     ${ANSI.dim}${f.desc}${ANSI.reset}`)
      continue
    }

    if (f.isModels) {
      const models = form.models || []
      const countStr = models.length > 0 ? `${ANSI.bash}${models.length} configured${ANSI.reset}` : `${ANSI.amber}0 models (needs ≥ 1)${ANSI.reset}`
      lines.push(`${prefix}${ANSI.ink}${ANSI.bold}${f.label.padEnd(22)}${ANSI.reset} : ${countStr}`)

      // Show first 3 models preview
      if (models.length > 0) {
        const preview = models.slice(0, 3).map(m => m.id || m.name).join(', ')
        const more = models.length > 3 ? ` ... (+${models.length - 3} more)` : ''
        lines.push(`     ${ANSI.dim}IDs: ${safe(preview)}${more}${ANSI.reset}`)
      }

      if (isFocused) {
        lines.push(`     ${ANSI.dim}[Enter/M] 管理模型 ID (增/改/删)  ·  [F] 从官方拉取最新列表${ANSI.reset}`)
      }
      continue
    }

    let val = form[f.key] ?? ''
    if (f.isSecret) {
      val = val ? '•'.repeat(Math.min(18, val.length)) : (form.hasStoredKey ? `${ANSI.dim}(configured · type to replace)${ANSI.reset}` : `${ANSI.dim}(none / optional)${ANSI.reset}`)
    } else if (!val) {
      val = f.readonly ? `${ANSI.dim}(locked)${ANSI.reset}` : `${ANSI.dim}(empty)${ANSI.reset}`
    }

    const displayVal = isFocused ? `${ANSI.blueSoft}${val}${ANSI.blue}█${ANSI.reset}` : `${ANSI.dim}${val}${ANSI.reset}`
    lines.push(`${prefix}${ANSI.ink}${ANSI.bold}${f.label.padEnd(22)}${ANSI.reset} : ${displayVal}`)
    if (isFocused && f.desc) {
      lines.push(`     ${ANSI.dim}${f.desc}${ANSI.reset}`)
    }
  }

  if (providerPanel.formError) {
    lines.push('')
    lines.push(`  ${ANSI.coral}⚠ ${providerPanel.formError}${ANSI.reset}`)
  }

  const deleteHint = !isNew && form.id !== 'deepseek-official' ? '  ·  [Ctrl+D] Delete' : ''
  lines.push('')
  lines.push(`  ${ANSI.muted}↑↓/Tab navigate fields  ·  Type to edit  ·  Enter/Tab next${deleteHint}  ·  [Ctrl+S] Save  ·  [Esc] Cancel${ANSI.reset}`)
  return lines
}

/**
 * Render the model-ID manager for manual editing and official-list imports.
 */
export function renderProviderModels(providerPanel, capacity, columns, ANSI = defaultAnsi) {
  const form = providerPanel.formDraft ?? {}
  const models = Array.isArray(form.models) ? form.models : []
  const catalogMode = Boolean(providerPanel.catalogMode)
  const inherited = catalogMode && form.modelsMode === 'inherit'
  const id = form.id || providerPanel.editingProvider?.id || ''
  const source = inherited
    ? models.length > 0
      ? `DSH 内置目录（默认继承 · ${models.length} models；修改后保存为显式列表）`
      : 'DSH 内置目录（默认继承；保存后加载）'
    : `${models.length} 个显式模型 ID${catalogMode ? '（保存后覆盖内置目录）' : ''}`
  const input = providerPanel.modelInput
  const filterEditing = Boolean(providerPanel.modelFilterEditing)
  const query = String(providerPanel.modelQuery ?? '')
  const normalizedQuery = query.trim().toLowerCase()
  const entries = models
    .map((model, index) => ({ model, index, id: String(model?.id ?? model?.name ?? '') }))
    .filter((entry) => !normalizedQuery || entry.id.toLowerCase().includes(normalizedQuery))
  const selectedIndex = providerPanel.modelSelected ?? 0
  const selectedVisible = entries.findIndex((entry) => entry.index === selectedIndex)
  // The bottom panel passes a small capacity (capped at 8). Reserve only the
  // header/source/footer chrome so several model rows stay visible.
  const extraRows = (input || filterEditing) ? 2 : (query ? 1 : 0)
  const slots = Math.max(3, capacity - 3 - extraRows)
  const start = Math.min(Math.max(0, selectedVisible - slots + 1), Math.max(0, entries.length - slots))
  const shown = entries.slice(start, start + slots)
  const lines = [
    `  ${ANSI.muted}MODELS · 模型列表管理${ANSI.reset}  ${ANSI.dim}· ${safe(id)}${ANSI.reset}`,
    `  ${ANSI.dim}Source:${ANSI.reset} ${source}`
  ]
  if (filterEditing) {
    lines.push(`  ${ANSI.blue}Filter ❯ ${ANSI.blueSoft}${safe(query)}${ANSI.blue}█${ANSI.reset}`)
  } else if (query) {
    lines.push(`  ${ANSI.dim}Filter: "${safe(query)}" (${entries.length}/${models.length})${ANSI.reset}`)
  }
  lines.push('')

  if (models.length === 0) {
    lines.push(inherited
      ? `  ${ANSI.dim}保持 DSH 内置目录继承；可按 [A] 手动添加 ID 或 [F] 从官方拉取。${ANSI.reset}`
      : `  ${ANSI.amber}还没有模型 ID${ANSI.reset}${ANSI.dim} · press [A] to add or [F] to fetch the official list${ANSI.reset}`)
  } else if (entries.length === 0) {
    lines.push(`  ${ANSI.amber}没有匹配 "${safe(query)}" 的模型 ID${ANSI.reset}${ANSI.dim} · Esc 清除筛选${ANSI.reset}`)
  } else {
    for (let i = 0; i < shown.length; i++) {
      const entry = shown[i]
      const modelId = entry.id
      const marker = entry.index === selectedIndex ? `${ANSI.blue}>${ANSI.reset}` : ' '
      const unknown = catalogMode && providerPanel.catalogKnownComplete && providerPanel.catalogKnownIds instanceof Set && !providerPanel.catalogKnownIds.has(modelId)
      const badge = unknown ? ` ${ANSI.amber}[not in installed catalog]${ANSI.reset}` : ''
      lines.push(`${marker}  ${ANSI.blueSoft}${truncateWidth(safe(modelId), Math.max(24, columns - 38))}${ANSI.reset}${badge}`)
    }
  }

  if (input) {
    const label = input.isNew ? 'New model ID' : 'Edit model ID'
    lines.push(
      '',
      `  ${ANSI.blue}${label} ❯ ${ANSI.blueSoft}${safe(input.value ?? '')}${ANSI.blue}█${ANSI.reset}`,
      `  ${ANSI.dim}Enter 确认 · [Ctrl+U] 清空 · Backspace 删除字符 · Esc 取消${ANSI.reset}`
    )
  } else if (filterEditing) {
    lines.push('', `  ${ANSI.muted}Type to filter  ·  Backspace 删除字符  ·  [Ctrl+U] 清空  ·  Enter 确认  ·  Esc 清除筛选${ANSI.reset}`)
  } else {
    const actions = catalogMode
      ? '[A] 新增 ID · [Enter/E] 编辑 ID · [D] 删除 · [F] 从官方拉取最新列表 · [R] 恢复内置默认'
      : '[A] 新增 ID · [Enter/E] 编辑 ID · [D] 删除 · [F] 从官方拉取最新列表'
    lines.push('', `  ${ANSI.muted}↑↓ 选择 · [/] 搜索 · ${actions} · [Ctrl+S] Save · [Esc] ${query ? '清除筛选' : '返回'}${ANSI.reset}`)
  }
  if (providerPanel.formError) {
    lines.push('', `  ${ANSI.coral}⚠ ${providerPanel.formError}${ANSI.reset}`)
  }
  return lines
}

/**
 * Render discover models modal (candidate picker)
 */
export function renderDiscoverModelsModal(providerPanel, capacity, columns, ANSI = defaultAnsi) {
  if (providerPanel.discovering) {
    const source = providerPanel.catalogMode
      ? (providerPanel.formDraft?.id || 'provider') + ' official model list'
      : (providerPanel.formDraft?.baseURL || 'endpoint')
    return [
      `  ${ANSI.muted}DISCOVERING MODELS · 从官方拉取模型列表中…${ANSI.reset}`,
      '',
      `  ${ANSI.amber}⏳ Connecting to ${safe(source)} and querying model catalog...${ANSI.reset}`,
      '',
      `  ${ANSI.dim}Please wait while the endpoint responds...${ANSI.reset}`
    ]
  }

  const candidates = providerPanel.discoveredCandidates ?? []
  const picked = providerPanel.pickedCandidates ?? new Set()
  const hasNew = candidates.some((cand) => cand.installed === false)
  const filterEditing = Boolean(providerPanel.discoverFilterEditing)
  const query = String(providerPanel.discoverQuery ?? '')
  const normalizedQuery = query.trim().toLowerCase()
  const entries = candidates
    .map((candidate, index) => ({ candidate, index, id: String(candidate?.id ?? '') }))
    .filter((entry) => !normalizedQuery
      || entry.id.toLowerCase().includes(normalizedQuery)
      || String(entry.candidate?.name ?? '').toLowerCase().includes(normalizedQuery))
  const selectedVisible = entries.findIndex((entry) => entry.index === providerPanel.candidateSelected)
  const extras = (providerPanel.discoveredSource ? 1 : 0)
    + (hasNew ? 1 : 0)
    + ((query || filterEditing) ? 1 : 0)
    + (filterEditing ? 1 : 0)
  const slots = Math.max(3, capacity - 2 - extras)
  const start = Math.min(Math.max(0, selectedVisible - slots + 1), Math.max(0, entries.length - slots))
  const shown = entries.slice(start, start + slots)

  const lines = [
    `  ${ANSI.muted}CHOOSE MODELS TO ADOPT · 选择要导入的模型${ANSI.reset}  ${ANSI.dim}· ${picked.size}/${candidates.length} selected${ANSI.reset}`
  ]
  if (providerPanel.discoveredSource) {
    lines.push(`  ${ANSI.dim}Source: ${shorten(safe(providerPanel.discoveredSource), Math.max(20, columns - 12))}${ANSI.reset}`)
  }
  if (filterEditing) {
    lines.push(`  ${ANSI.blue}Filter ❯ ${ANSI.blueSoft}${safe(query)}${ANSI.blue}█${ANSI.reset}`)
  } else if (query) {
    lines.push(`  ${ANSI.dim}Filter: "${safe(query)}" (${entries.length}/${candidates.length})${ANSI.reset}`)
  }
  lines.push('')

  if (candidates.length === 0) {
    const message = providerPanel.discoverError || 'No models returned by provider endpoint. Please add model IDs manually.'
    lines.push(`  ${ANSI.coral}${safe(message)}${ANSI.reset}`)
  } else if (entries.length === 0) {
    lines.push(`  ${ANSI.amber}没有匹配 "${safe(query)}" 的候选模型${ANSI.reset}${ANSI.dim} · Esc 清除筛选${ANSI.reset}`)
  } else {
    for (let i = 0; i < shown.length; i++) {
      const entry = shown[i]
      const cand = entry.candidate
      const isSelected = entry.index === providerPanel.candidateSelected
      const isChecked = picked.has(cand.id)
      const marker = isSelected ? `${ANSI.blue}>${ANSI.reset}` : ' '
      const checkbox = isChecked ? `${ANSI.bash}[✓]${ANSI.reset}` : `${ANSI.dim}[ ]${ANSI.reset}`
      const context = cand.contextWindow
        ? ` ${ANSI.dim}(${cand.contextWindow >= 1000000 ? `${Math.round(cand.contextWindow / 100000) / 10}M` : `${Math.round(cand.contextWindow / 1000)}K`} ctx)${ANSI.reset}`
        : ''
      const badge = cand.installed === false ? ` ${ANSI.amber}[new]${ANSI.reset}` : ''
      lines.push(`${marker}  ${checkbox} ${ANSI.blueSoft}${truncateWidth(safe(cand.id), Math.max(24, columns - 42))}${ANSI.reset}${badge}${context}`)
    }
  }

  if (hasNew) {
    lines.push(`  ${ANSI.amber}[new] = 未包含在当前 DSH 内置目录；内置 Provider 可能需要更新 DSH 后才能使用${ANSI.reset}`)
  }
  lines.push('')
  if (filterEditing) {
    lines.push(`  ${ANSI.muted}Type to filter  ·  Backspace 删除字符  ·  [Ctrl+U] 清空  ·  Enter 确认  ·  Esc 清除筛选${ANSI.reset}`)
  } else {
    lines.push(`  ${ANSI.muted}↑↓ 选择 · Space/1-9 toggle · [/] 搜索 · [A] 选择/取消${query ? '筛选结果' : '全部'} · Enter 导入并替换列表 · Esc 返回${ANSI.reset}`)
  }
  return lines
}

/**
 * Render delete confirmation modal
 */
export function renderDeleteConfirmModal(providerPanel, ANSI = defaultAnsi) {
  const target = providerPanel.deleteTarget
  const id = target?.id || target?.provider || 'unknown'
  const name = target?.name || target?.displayName || id

  return [
    `  ${ANSI.coral}${ANSI.bold}DELETE PROVIDER · 删除提供方${ANSI.reset}`,
    '',
    `  Are you sure you want to delete ${ANSI.ink}${ANSI.bold}"${name}"${ANSI.reset} (${id})?`,
    `  ${ANSI.dim}Removes the provider configuration and keeps the stored API key.${ANSI.reset}`,
    '',
    `  ${ANSI.coral}❯ Press [Enter] / [Y] / [D] to Confirm Delete${ANSI.reset}`,
    `    ${ANSI.dim}Press [Esc] / [N] to Cancel${ANSI.reset}`,
    ''
  ]
}
