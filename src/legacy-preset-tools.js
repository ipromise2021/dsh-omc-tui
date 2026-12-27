import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'

export const inject = ['tools']

export function apply(ctx, { hideListAgents = false } = {}) {
  const require = createRequire(realpathSync(process.argv[1]))
  const base = require('@deepseek-ai/dsh-base/package.json')
  const deny = []
  if (base.dependencies?.['@deepseek-ai/dsh-tool-workflow']) deny.push('workflow')
  if (hideListAgents) {
    try {
      require.resolve('@deepseek-ai/dsh-tool-subagent-control/list-agents')
      deny.push('list_agents')
    } catch (error) {
      if (error?.code !== 'MODULE_NOT_FOUND' && error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error
    }
  }
  // Older Base bundles register these globally. Keep the reduced presets scoped.
  if (deny.length) ctx.tools.restrict({ deny })
}
