import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const runtime = createRequire(resolve(process.env.DSH_RUNTIME_DIR ?? '.', 'package.json'))
const load = (name) => import(runtime.resolve(`@deepseek-ai/${name}`))
const definitions = await load('dsh-session')
const split = !definitions.Session?.create
const store = split ? await load('dsh-session-store') : definitions
const SessionData = split ? (await load('dsh-session-data-persisted')).default : undefined
const { default: SessionProjections } = await load('dsh-session-projection')

export const { canonicalHeader } = store

export async function installSessions(ctx) {
  await ctx.plugin(store.SessionStore)
  if (SessionData) await ctx.plugin(SessionData)
  await ctx.plugin(SessionProjections)
}

// Keep the real Session fold for both live projections and replayed logs.
export async function createSession(ctx, id, seed) {
  if (!split) return seed ? store.Session.create(id, seed) : ctx.sessions.create(id)
  const data = await ctx.sessionData.create(id, {}, { seed })
  const session = ctx.sessions.prepare(data, { mode: seed ? 'restore' : 'create' })
  ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return session
}
