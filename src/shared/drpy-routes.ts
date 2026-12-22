import { extra } from '../copy.extra'
import { BUNDLED_DRPY_JS_API } from './bundled-spiders'
import { routeUrl } from './custom-route-address'
import { MAX_ROUTE_BYTES, MAX_ROUTE_NAME } from './custom-route-constants'
import { MAX_SITES, parseDrpyRoute, type CustomSource, type ParsedDrpyRoute, type RoutePool, type RouteRead } from './custom-routes'
import { bundledDrpyManifest, DRPY_BUILTIN_ID, parseDrpyManifest, type DrpyManifest } from './drpy-manifest'
import { inspectDrpyScript } from './drpy-script'
import { sha256Hex } from './hash'
import { RemoteManifest, type ManifestStorage } from './source-rules'

export interface DrpySiteSummary {
  id: string
  key: string
  name: string
  host: string
  enabled: boolean
  sourceKey: string
}
export interface DrpyGroupSummary {
  id: string
  name: string
  kind: 'builtin' | 'local' | 'remote'
  url?: string
  enabled: boolean
  sites: DrpySiteSummary[]
}
export interface DrpyRoutesSnapshot {
  enabled: boolean
  groups: DrpyGroupSummary[]
  totalSites: number
  enabledSites: number
}
export interface DrpyRoutesApi {
  get(): Promise<DrpyRoutesSnapshot>
  config(groupId: string): Promise<string>
  setEnabled(enabled: boolean): Promise<DrpyRoutesSnapshot>
  setGroupEnabled(groupId: string, enabled: boolean): Promise<DrpyRoutesSnapshot>
  setSiteEnabled(siteId: string, enabled: boolean): Promise<DrpyRoutesSnapshot>
  upload(name: string, input: string): Promise<DrpyRoutesSnapshot>
  refresh(groupId: string): Promise<DrpyRoutesSnapshot>
  remove(groupId: string): Promise<DrpyRoutesSnapshot>
}
export interface DrpyRoutesOptions {
  maxSavedBytes?: number
}

interface DrpyStorage {
  read(): Promise<string | null> | string | null
  write(text: string): Promise<void> | void
}
interface StoredDrpyGroup {
  id: string
  name: string
  kind: 'local' | 'remote'
  url?: string
  baseUrl?: string
  configText: string
  enabled: boolean
  disabledSites: string[]
}
interface SavedDrpyRoutes {
  version: 2
  enabled: boolean
  disabledSites: string[]
  groups: StoredDrpyGroup[]
}
interface RuntimeDrpySite {
  id: string
  key: string
  name: string
  host: string
  enabled: boolean
  source: CustomSource
}
interface RuntimeDrpyGroup {
  id: string
  name: string
  kind: 'builtin' | 'local' | 'remote'
  url?: string
  enabled: boolean
  sites: RuntimeDrpySite[]
}

const MAX_GROUPS = 20
const MAX_SAVED_BYTES = 16 * 1024 * 1024
const GROUP_ID = /^[a-f0-9]{24}$/
const SITE_ID = /^drpy-[a-f0-9]{24}$/
const SCRIPT_KEY = 'panda-local-script'

function routeConfig(input: string, name: string, requireScript = false): string {
  if (input.length > MAX_ROUTE_BYTES || new TextEncoder().encode(input).byteLength > MAX_ROUTE_BYTES) {
    throw new Error(extra.drpyStorageLimit)
  }
  const rule = inspectDrpyScript(input)
  if (!rule) {
    if (requireScript) throw new Error(extra.drpyScriptFormat)
    return input
  }
  const title = (rule.title || name.trim() || extra.customRouteImported).slice(0, MAX_ROUTE_NAME)
  const config = JSON.stringify({ key: SCRIPT_KEY, name: title, type: 3, api: BUNDLED_DRPY_JS_API, ext: { script: input } })
  if (new TextEncoder().encode(config).byteLength > MAX_ROUTE_BYTES) throw new Error(extra.drpyStorageLimit)
  return config
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((entry): entry is string => typeof entry === 'string'))] : []
}

function emptyState(): SavedDrpyRoutes {
  return { version: 2, enabled: true, disabledSites: [], groups: [] }
}

function restore(input: string | null): SavedDrpyRoutes {
  if (input === null) return emptyState()
  try {
    const raw = JSON.parse(input) as Record<string, unknown>
    if (!raw || (raw.version !== 1 && raw.version !== 2) || typeof raw.enabled !== 'boolean' || !Array.isArray(raw.groups) || raw.groups.length > MAX_GROUPS) {
      throw new Error(extra.drpyRead)
    }
    const groups: StoredDrpyGroup[] = raw.groups.map(value => {
      const group = value as Record<string, unknown>
      if (!group || typeof group.id !== 'string' || !GROUP_ID.test(group.id) || typeof group.name !== 'string' ||
        !group.name.trim() || group.name.length > MAX_ROUTE_NAME || (group.kind !== 'local' && group.kind !== 'remote') ||
        typeof group.configText !== 'string' || !group.configText.trim() || group.configText.length > MAX_ROUTE_BYTES ||
        typeof group.enabled !== 'boolean') throw new Error(extra.drpyRead)
      const url = typeof group.url === 'string' ? routeUrl(group.url).href : undefined
      if (group.kind === 'remote' && !url) throw new Error(extra.drpyRead)
      const baseUrl = group.kind === 'remote' && typeof group.baseUrl === 'string' && group.baseUrl.trim()
        ? routeUrl(group.baseUrl).href : undefined
      const disabledSites = strings(group.disabledSites).filter(id => SITE_ID.test(id))
      return { id: group.id, name: group.name.trim(), kind: group.kind, ...(url ? { url } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        configText: group.configText, enabled: group.enabled && !(raw.version === 1 && !raw.enabled), disabledSites }
    })
    return { version: 2, enabled: raw.enabled, disabledSites: strings(raw.disabledSites).filter(id => SITE_ID.test(id)), groups }
  } catch {
    throw new Error(extra.drpyRead)
  }
}

function sameSource(left: readonly CustomSource[], right: readonly CustomSource[]): boolean {
  return left.length === right.length && left.every((source, index) => source.key === right[index].key &&
    source.name === right[index].name && source.custom.searchable === right[index].custom.searchable)
}
function sourceIdentity(source: CustomSource): string {
  return JSON.stringify([source.custom.plugin?.siteKey, source.api, source.custom.headers, source.custom.plugin?.ext])
}

export class DrpyRoutes implements DrpyRoutesApi {
  private saved?: SavedDrpyRoutes
  private loading?: Promise<SavedDrpyRoutes>
  private queue: Promise<unknown> = Promise.resolve()
  private poolLifetime = new AbortController()
  private groups: RuntimeDrpyGroup[] = []
  private sources: CustomSource[] = []
  private builtins: DrpyManifest
  private readonly manifest?: RemoteManifest<DrpyManifest>
  private readonly maxSavedBytes: number

  constructor(private readonly storage: DrpyStorage, private readonly readUrl: RouteRead, io?: ManifestStorage,
    options: DrpyRoutesOptions = {}) {
    this.builtins = parseDrpyManifest(bundledDrpyManifest)
    this.maxSavedBytes = options.maxSavedBytes ?? MAX_SAVED_BYTES
    if (io) this.manifest = new RemoteManifest({ ...io, bundled: async () => bundledDrpyManifest }, parseDrpyManifest)
  }

  private async syncBuiltins(wait: boolean) {
    if (!this.manifest || !this.saved) return
    const next = await (wait ? this.manifest.latest() : this.manifest.load())
    if (next === this.builtins || next.version < this.builtins.version) return
    this.builtins = next
    this.install(this.saved)
  }

  private compile(state: SavedDrpyRoutes): RuntimeDrpyGroup[] {
    const build = (id: string, name: string, kind: RuntimeDrpyGroup['kind'], url: string | undefined,
      enabled: boolean, disabledSites: string[], parsed: ParsedDrpyRoute): RuntimeDrpyGroup => ({
      id, name, kind, ...(url ? { url } : {}), enabled,
      sites: parsed.sites.map(site => ({ id: site.id, key: site.key, name: site.name, host: site.host,
        enabled: !disabledSites.includes(site.id), source: site.source })),
    })
    const groups = this.builtins.groups.map(source => build(source.id, source.parsed.name, 'builtin', undefined,
      state.enabled, state.disabledSites, source.parsed))
    for (const group of state.groups) {
      let parsed: ParsedDrpyRoute
      try { parsed = parseDrpyRoute(group.configText, group.id, group.baseUrl ?? group.url) }
      catch { throw new Error(extra.drpyRead) }
      groups.push(build(group.id, group.name, group.kind, group.url, group.enabled, group.disabledSites, parsed))
    }
    return groups
  }

  private install(next: SavedDrpyRoutes): void {
    const groups = this.compile(next)
    const candidates = groups.flatMap(group => group.enabled ? group.sites.filter(site => site.enabled).map(site => site.source) : [])
    const seen = new Set<string>()
    const sources = candidates.filter(source => {
      const identity = sourceIdentity(source)
      if (seen.has(identity)) return false
      seen.add(identity)
      return true
    }).map((source, index) => ({ ...source, priority: MAX_SITES * 2 - index }))
    const changed = this.saved === undefined || !sameSource(sources, this.sources)
    this.saved = next
    this.groups = groups
    if (changed) {
      this.sources = sources
      const previous = this.poolLifetime
      this.poolLifetime = new AbortController()
      previous.abort()
    }
  }

  private load(): Promise<SavedDrpyRoutes> {
    if (this.saved) return Promise.resolve(this.saved)
    this.loading ??= Promise.all([Promise.resolve().then(() => this.storage.read()), this.manifest?.loadLocal()]).then(([value, local]) => {
      const saved = restore(value)
      if (local) this.builtins = local
      this.install(saved)
      return saved
    }).catch(() => { throw new Error(extra.drpyRead) }).finally(() => { this.loading = undefined })
    return this.loading
  }

  private change(update: (state: SavedDrpyRoutes) => SavedDrpyRoutes): Promise<DrpyRoutesSnapshot> {
    const operation = this.queue.then(async () => {
      const previous = await this.load()
      const next = update(previous)
      if (next !== previous) {
        const encoded = JSON.stringify(next)
        if (new TextEncoder().encode(encoded).byteLength > this.maxSavedBytes) throw new Error(extra.drpyStorageLimit)
        this.compile(next)
        try { await this.storage.write(encoded) }
        catch { throw new Error(extra.saveError) }
        this.install(next)
      }
      return this.snapshot()
    })
    this.queue = operation.catch(() => {})
    return operation
  }

  private snapshot(): DrpyRoutesSnapshot {
    const state = this.saved!
    const groups: DrpyGroupSummary[] = this.groups.map(group => ({
      id: group.id, name: group.name, kind: group.kind, ...(group.url ? { url: group.url } : {}),
      enabled: group.enabled,
      sites: group.sites.map(site => ({ id: site.id, key: site.key, name: site.name, host: site.host,
        enabled: site.enabled, sourceKey: site.source.key })),
    }))
    const totalSites = groups.reduce((total, group) => total + group.sites.length, 0)
    const enabledSites = groups.reduce((total, group) => total + (group.enabled
      ? group.sites.filter(site => site.enabled).length : 0), 0)
    return { enabled: state.enabled, groups, totalSites, enabledSites }
  }

  async get(): Promise<DrpyRoutesSnapshot> {
    await this.queue
    await this.load()
    await this.syncBuiltins(true)
    return this.snapshot()
  }

  async config(groupId: string): Promise<string> {
    await this.queue
    const state = await this.load()
    const group = state.groups.find(entry => entry.id === groupId)
    if (!group) throw new Error(extra.drpyMissing)
    try {
      const site = JSON.parse(group.configText)
      if (site.key === SCRIPT_KEY && site.api === BUNDLED_DRPY_JS_API && typeof site.ext?.script === 'string') {
        return site.ext.script
      }
    } catch { /* Older configurations may contain comments or be Base64 encoded. */ }
    return group.configText
  }

  setEnabled(enabled: boolean): Promise<DrpyRoutesSnapshot> {
    return this.change(state => state.enabled === enabled ? state : { ...state, enabled, disabledSites: [] })
  }

  setGroupEnabled(groupId: string, enabled: boolean): Promise<DrpyRoutesSnapshot> {
    return this.change(state => {
      const group = state.groups.find(entry => entry.id === groupId)
      if (!group) throw new Error(extra.drpyMissing)
      if (group.enabled === enabled) return state
      return { ...state, groups: state.groups.map(entry => entry.id === groupId ? { ...entry, enabled } : entry) }
    })
  }

  setSiteEnabled(siteId: string, enabled: boolean): Promise<DrpyRoutesSnapshot> {
    return this.change(state => {
      const owner = this.groups.find(group => group.sites.some(site => site.id === siteId))
      if (!owner) throw new Error(extra.drpyMissing)
      if (owner.kind === 'builtin') {
        const disabledSites = enabled ? state.disabledSites.filter(id => id !== siteId) : [...new Set([...state.disabledSites, siteId])]
        if (disabledSites.length === state.disabledSites.length && disabledSites.every((id, index) => id === state.disabledSites[index])) return state
        return { ...state, disabledSites }
      }
      const group = state.groups.find(entry => entry.id === owner.id)
      if (!group) throw new Error(extra.drpyMissing)
      const disabledSites = enabled ? group.disabledSites.filter(id => id !== siteId) : [...new Set([...group.disabledSites, siteId])]
      if (disabledSites.length === group.disabledSites.length && disabledSites.every((id, index) => id === group.disabledSites[index])) return state
      return { ...state, groups: state.groups.map(entry => entry.id === group.id ? { ...entry, disabledSites } : entry) }
    })
  }

  private async download(url: URL, id: string, name: string, requireScript = false) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 18_000)
    let response
    try { response = await this.readUrl(url, { signal: controller.signal }) }
    catch { throw new Error(extra.drpyNetwork) }
    finally { clearTimeout(timer) }
    const baseUrl = response.url.href
    const config = routeConfig(response.text, name || url.hostname, requireScript || /\.js$/i.test(url.pathname))
    return { baseUrl, config, parsed: parseDrpyRoute(config, id, baseUrl) }
  }

  async upload(name: string, input: string): Promise<DrpyRoutesSnapshot> {
    if (typeof name !== 'string' || name.length > MAX_ROUTE_NAME || typeof input !== 'string' ||
      !input.trim() || input.length > MAX_ROUTE_BYTES) {
      throw new Error(extra.drpyFormat)
    }
    const value = input.trim()
    const urlLine = !/\s/.test(value) && /^https?:\/\//i.test(value)
    if (urlLine) {
      let url: URL
      try { url = routeUrl(value) } catch { throw new Error(extra.customRouteAddress) }
      const id = sha256Hex('drpy-remote\n' + url.href).slice(0, 24)
      const { baseUrl, config, parsed } = await this.download(url, id, name.trim())
      const label = name.trim() || parsed.name || url.hostname
      return this.change(state => this.upsert(state, id, label, 'remote', url.href, baseUrl, config, parsed))
    }
    const config = routeConfig(input, name)
    let draft: ParsedDrpyRoute
    try { draft = parseDrpyRoute(config, 'draft') }
    catch (error) { throw error instanceof Error ? error : new Error(extra.drpyFormat) }
    const label = name.trim() || draft.name || extra.customRouteImported
    const id = sha256Hex('drpy-local\n' + label.toLowerCase()).slice(0, 24)
    let parsed: ParsedDrpyRoute
    try { parsed = parseDrpyRoute(config, id) }
    catch (error) { throw error instanceof Error ? error : new Error(extra.drpyFormat) }
    return this.change(state => this.upsert(state, id, label, 'local', undefined, undefined, config, parsed))
  }

  private upsert(state: SavedDrpyRoutes, id: string, name: string, kind: 'local' | 'remote', url: string | undefined,
    baseUrl: string | undefined, configText: string, parsed: ParsedDrpyRoute): SavedDrpyRoutes {
    const previous = state.groups.find(group => group.id === id)
    if (!previous && state.groups.length >= MAX_GROUPS) throw new Error(extra.drpyLimit)
    const siteIds = new Set(parsed.sites.map(site => site.id))
    const group: StoredDrpyGroup = {
      id, name: name.slice(0, MAX_ROUTE_NAME), kind, ...(url ? { url } : {}), ...(baseUrl ? { baseUrl } : {}), configText,
      enabled: previous?.enabled ?? true,
      disabledSites: (previous?.disabledSites ?? []).filter(siteId => siteIds.has(siteId)),
    }
    return { ...state, groups: previous
      ? state.groups.map(entry => entry.id === id ? group : entry)
      : [...state.groups, group] }
  }

  async refresh(groupId: string): Promise<DrpyRoutesSnapshot> {
    const initial = await this.load()
    const group = initial.groups.find(entry => entry.id === groupId)
    if (!group) throw new Error(extra.drpyMissing)
    if (group.kind !== 'remote' || !group.url) throw new Error(extra.drpyNoRemote)
    const script = this.groups.find(entry => entry.id === groupId)?.sites[0]?.key === SCRIPT_KEY
    const { baseUrl, config, parsed } = await this.download(new URL(group.url), group.id, group.name, script)
    return this.change(state => {
      const latest = state.groups.find(entry => entry.id === groupId)
      if (!latest) throw new Error(extra.drpyMissing)
      if (latest.url !== group.url) throw new Error(extra.customRouteChanged)
      return this.upsert(state, groupId, latest.name, 'remote', latest.url, baseUrl, config, parsed)
    })
  }

  remove(groupId: string): Promise<DrpyRoutesSnapshot> {
    if (DRPY_BUILTIN_ID.test(groupId) || groupId === 'official') return Promise.reject(new Error(extra.drpyBuiltInLocked))
    return this.change(state => {
      if (!state.groups.some(group => group.id === groupId)) throw new Error(extra.drpyMissing)
      return { ...state, groups: state.groups.filter(group => group.id !== groupId) }
    })
  }

  async pool(): Promise<RoutePool> {
    const state = await this.load().catch(() => undefined)
    if (state?.enabled) await this.syncBuiltins(false)
    return { builtInEnabled: true, sources: this.sources, signal: this.poolLifetime.signal }
  }
}
