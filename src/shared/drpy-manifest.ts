import bundled from '../../resources/drpy/official-routes.json'
import { extra } from '../copy.extra'
import { BUNDLED_DRPY_JS_API } from './bundled-spiders'
import { configRow, validatePublicPort } from './custom-route-address'
import { MAX_ROUTE_BYTES, MAX_ROUTE_NAME } from './custom-route-constants'
import { isCustomSource, MAX_SITES, parseDrpyRoute, type ParsedDrpyRoute } from './custom-routes'
import type { PlaySource } from './playback-rules'
import { SOURCE_RULES_BASE } from './source-rules'

export const DRPY_RULES_URL = SOURCE_RULES_BASE + 'drpy/official-routes.json'
export const DRPY_RULES_CACHE = 'default-drpy-v1'
export const DRPY_BUILTIN_ID = /^official-[a-z0-9-]{1,32}$/

interface BuiltinDrpyGroup {
  id: string
  parsed: ParsedDrpyRoute
  priority: number
}

export interface DrpyManifest {
  version: number
  groups: BuiltinDrpyGroup[]
}

export function parseDrpyManifest(text: string): DrpyManifest {
  if (new TextEncoder().encode(text).byteLength > MAX_ROUTE_BYTES) throw new Error(extra.drpyFormat)
  const { version, sites, spider } = configRow(JSON.parse(text.replace(/^\uFEFF/, '')))
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 ||
    !Array.isArray(sites) || sites.length > MAX_SITES || spider != null) throw new Error(extra.drpyFormat)
  const keys = new Set<string>()
  const ids = new Set<string>()
  const groups: BuiltinDrpyGroup[] = []
  for (const entry of sites) {
    const { groupId, groupName, enabled = true, priority = 0, scriptFile, ...site } = configRow(entry)
    const { key, name } = site
    const id = groupId ?? 'official-' + key
    const label = groupName ?? name
    if (typeof key !== 'string' || !/^[a-z0-9-]{1,64}$/.test(key) || typeof id !== 'string' || !DRPY_BUILTIN_ID.test(id) ||
      typeof name !== 'string' || !name.trim() || name.length > MAX_ROUTE_NAME ||
      typeof label !== 'string' || !label.trim() || label.length > MAX_ROUTE_NAME ||
      typeof enabled !== 'boolean' || typeof priority !== 'number' || !Number.isFinite(priority)) throw new Error(extra.drpyFormat)
    if (keys.has(key) || ids.has(id)) throw new Error(extra.drpyDuplicate)
    keys.add(key)
    ids.add(id)
    const parsed = parseDrpyRoute(JSON.stringify({ name: label, sites: [site] }), 'official')
    const api = new URL(parsed.sites[0].source.api)
    if (api.protocol === 'https:') validatePublicPort(api)
    else if (api.protocol !== 'assets:') throw new Error(extra.drpyUnsupported)
    if (enabled) groups.push({ id, parsed, priority })
  }
  return { version, groups: groups.sort((left, right) => right.priority - left.priority) }
}

export function isBuiltinDrpy(source: PlaySource): boolean {
  return isCustomSource(source) && source.custom.plugin?.scope === 'official'
}

export function isDrpy(source: PlaySource): boolean {
  return source.api === BUNDLED_DRPY_JS_API || isBuiltinDrpy(source)
}

export const bundledDrpyManifest = JSON.stringify(bundled)
