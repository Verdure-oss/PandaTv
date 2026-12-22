import type { MediaItem, Playback, Quality } from '../contract/types'
import { episodeToPlay } from '../contract/rules'
import { extra } from '../copy.extra'
import type { Availability, PlaybackRuntimeRules, PlaySources } from '../shared/api'
import { customLines, needsCustomDetail, readCustomCatalogue, readCustomDetail, resolveCustomEpisode } from '../shared/custom-catalogue'
import { headersForTarget } from '../shared/custom-route-address'
import { checkRoutePool, enabledSources, isCustomSource, routeUrl, type RoutePool } from '../shared/custom-routes'
import type { PlaybackRouteSource } from '../shared/playback-routes'
import { hlsChapters } from '../shared/playback-chapters'
import { hlsAttributes, hlsFirstByteRange, hlsRangeOffset } from '../shared/hls'
import { sha256Hex } from '../shared/hash'
import { EMPTY_SOURCE_RULES } from '../shared/source-rules'
import {
  hasEpisodeNumber,
  classifySourceType,
  hlsPlaylistDuration,
  manifestVariants,
  matchRecord,
  numbering,
  parseLines,
  positionalKeys,
  qualityRank,
  matchedLines,
  sameIssue,
  workTerms,
  type Episode,
  type Line,
  type PlaySource,
  type RawVod,
  type SourceRules,
  type WorkHints,
} from '../shared/playback-rules'
import { filterPlaylist, rewritePlaylist } from '../main/playback/filter'
import { compareDelivery, playbackMargin, PLAYBACK_HEADROOM, type DeliveryScore } from '../main/playback/delivery'
import { isMp4Head } from '../main/playback/media-head'
import { align } from '../shared/rules/switch-alignment'
import type { AlignInput, AlignmentResult, FailureKind, SourceHealthSnapshot } from '../shared/rules/types'
import { resolveAlignmentConfig, resolveBudgetConfig, resolveBufferConfig, resolveHealthConfig,
  type AlignmentConfig, type BudgetConfig, type BufferConfig, type HealthConfig } from '../shared/rules/config'
import { createMediaProxy, getNativeConfigSync, proxyFetch, registerPlaylist } from './native-bridge'
import { nativeMediaUrl } from '../shared/tvbox-service'
import { readRoute } from './custom-routes'
import { drpyCatalogueError, EpisodeLoginRequiredError, JS_PLUGIN_CATALOGUE_TIMEOUT_MS, type LocalSpiders } from '../shared/local-spiders'
import { mobileSourceRules } from './source-rules'
import { checkAbort, consume, deadline } from './cancellation'
import { jsonBytes, MemoryCache } from './memory-cache'
import type { MobileDoubanService } from './douban'
import { MobilePlaybackState, type MobilePlaybackCalibration } from './playback-state'
import { beginPlaybackMetric } from '../shared/playback-metrics'
import { episodeCatalogueNumbers, episodeCatalogueReference } from '../shared/episode-catalogue'
import { matchesPlaybackLine, playbackLineKey, playbackSourceChoices, playbackSourceKey } from '../shared/playback-sources'
import { isBuiltinDrpy, isDrpy } from '../shared/drpy-manifest'

interface Candidate {
  source: PlaySource
  rules: SourceRules
  vodId: string
  lines: Line[]
  dubbed: boolean
  weak: boolean
  categoryFallback?: boolean
  metadataMissing: boolean
}

interface CatalogueResult {
  items: Candidate[]
  single: boolean
  failed: boolean
  catalogueError?: Error
  totalEpisodes?: number
}

interface Catalogue extends CatalogueResult {
  complete?: Promise<CatalogueResult>
  builtinDrpy?: { ready: Promise<Catalogue>; waitUntil: number }
}

interface ResolvedOption {
  source: PlaySource
  rules: SourceRules
  episode: Episode
  candidateId: string
  lineName: string
}

interface PreparedOption {
  firstMedia: string
  mediaRange?: ReturnType<typeof hlsFirstByteRange>
  mediaSeconds?: number
  format: Playback['format']
  shown?: Quality
  publish(signal: AbortSignal): Promise<Playback>
}

interface ResolveOptions {
  quality: Quality
  retry?: boolean
  userRetry?: boolean
  tryCooledLast?: boolean
  failure?: 'probe' | 'stall'
  from?: string
  automatic?: boolean
  episodeKey?: string
  failedCandidates?: string[]
}

interface CalibrationFile {
  alignment: AlignmentConfig
  buffer: BufferConfig
  budget: BudgetConfig
  health: HealthConfig
}

const CATALOGUE_TTL = 5 * 60_000
const CATALOGUE_VERIFIED_BATCH_MS = 300
const CATALOGUE_GRACE_MS = 1_200
const CATALOGUE_WEAK_GRACE_MS = 2_500
const CATALOGUE_UPDATE_MS = 250
const CATALOGUE_TIMEOUT_MS = 9_000
const CATALOGUE_CONCURRENCY = 6
// The built-in DRPY spider performs several sequential requests (search, detail, session, play)
// on a phone connection; a tight budget made it lose the priority race to third-party lines.
const BUILTIN_DRPY_CATALOGUE_WAIT_MS = 12_000
const BUILTIN_DRPY_PROBE_MS = 12_000
const BUILTIN_DRPY_CANDIDATE_PROBE_MS = 10_000
const STARTUP_PROBE_MS = 9_000
const CANDIDATE_PROBE_MS = 6_500
const JS_PLUGIN_STARTUP_PROBE_MS = 20_000
const JS_PLUGIN_CANDIDATE_PROBE_MS = 10_000
const NATIVE_STARTUP_PROBE_MS = 30_000
const NATIVE_CANDIDATE_PROBE_MS = 20_000
const STARTUP_PICTURE_WAIT_MS = 600
const OPTIONAL_TRACK_TIMEOUT_MS = 1_000
const PLAYBACK_TTL = 45_000
const selectionKey = (id: string, episode: number, episodeKey?: string) => [id, episodeKey ?? episode].join(':')
const PLAYBACK_HEADERS = {
  Accept: '*/*',
  'User-Agent':
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
}

function needsNativePlugin(source: PlaySource) {
  return isCustomSource(source) && (source.custom.plugin?.kind === 'jar' || Boolean(source.custom.parserJar))
}

function needsLongProbe(source: PlaySource) {
  return needsNativePlugin(source) || (isCustomSource(source) && Boolean(source.custom.parses?.some(parser => parser.type === 0)))
}

function isJsPluginSource(source: PlaySource) {
  return isCustomSource(source) && source.custom.plugin?.kind === 'js'
}

function candidateProbeMs(source: PlaySource) {
  if (needsLongProbe(source)) return NATIVE_CANDIDATE_PROBE_MS
  return isJsPluginSource(source) ? JS_PLUGIN_CANDIDATE_PROBE_MS : CANDIDATE_PROBE_MS
}

function startupProbeMs(sources: readonly PlaySource[]) {
  if (sources.some(needsLongProbe)) return NATIVE_STARTUP_PROBE_MS
  return sources.some(isJsPluginSource) ? JS_PLUGIN_STARTUP_PROBE_MS : STARTUP_PROBE_MS
}

function numberedLine(line: Line) {
  return numbering(line).numeric
}

function uniqueNumberedEpisode(line: Line, number: number): Episode | undefined {
  const info = numbering(line)
  if (info.numeric) return info.byNumber.get(number)
  const matches = line.episodes.filter(entry => entry.number === number && hasEpisodeNumber(entry, line.episodes.length))
  return matches.length === 1 ? matches[0] : undefined
}

function matchesByNumber(line: Line | undefined, episode: number): boolean {
  return Boolean(line && (numberedLine(line) || uniqueNumberedEpisode(line, episode)))
}

function hasDistinctTitles(line: Line) {
  const titles = line.episodes.map(entry => entry.title)
  return titles.every(Boolean) && new Set(titles).size === titles.length
}

function referenceCatalogue(candidates: Candidate[]) {
  return episodeCatalogueReference(candidates)
}

/** Keep explicit episode numbers in their display slots and fill the gaps with named entries in source order. */
function orderMixedEpisodes(line: Line): Line {
  const entries = line.episodes
  if (numberedLine(line)) return line
  const slots = new Map<number, Episode | undefined>()
  for (const entry of entries) {
    if (hasEpisodeNumber(entry, entries.length) && entry.number! <= entries.length) {
      slots.set(entry.number!, slots.has(entry.number!) ? undefined : entry)
    }
  }
  if (!slots.size) return line
  const fixed = new Set(slots.values())
  const remaining = entries.filter(entry => !fixed.has(entry))
  let next = 0
  return { ...line, episodes: entries.map((_, i) => slots.get(i + 1) ?? remaining[next++]!) }
}

const HLS_RENDITION_TYPES = ['AUDIO', 'SUBTITLES', 'CLOSED-CAPTIONS', 'VIDEO']

class TransientMediaProbeError extends Error {
  constructor() { super(extra.sourceUnavailable) }
}

function transientFailure(error: unknown) {
  return error instanceof TransientMediaProbeError || (error instanceof Error &&
    /网络请求失败|请求超时|片源响应超时|HTTP (?:408|429|5\d\d)|Failed to fetch|timed out|timeout|connection reset|network (?:error|request failed)/i.test(error.message))
}

async function probeMedia(option: PreparedOption, signal: AbortSignal) {
  const limit = option.format === 'mp4' ? 16 * 1024 : 128 * 1024
  const started = performance.now()
  const range = option.mediaRange
  const response = await fetch(option.firstMedia, { headers: { Range: range?.header ?? 'bytes=0-' + (limit - 1) }, signal })
  const reader = response.body?.getReader()
  const head = new Uint8Array(16 * 1024)
  let received = 0
  let complete = false
  try {
    if (!response.ok || !reader) {
      if (response.status === 408 || response.status === 429 || response.status >= 500) throw new TransientMediaProbeError()
      throw new Error(extra.sourceUnavailable)
    }
    const length = response.headers.has('Content-Encoding') ? NaN : Number(response.headers.get('Content-Length') ?? NaN)
    let skip = range ? hlsRangeOffset(range, response.status, response.headers.get('Content-Range'), length) : 0
    const bodyLength = Number.isFinite(length) && length >= 0 ? length : limit
    const wanted = Math.min(limit, range?.length ?? bodyLength)
    while (received < wanted) {
      const chunk = await reader.read()
      if (chunk.done) {
        if (range) throw new Error(extra.sourceUnavailable)
        complete = response.status === 200
        break
      }
      const start = Math.min(skip, chunk.value.length)
      skip -= start
      const count = Math.min(chunk.value.length - start, wanted - received)
      if (received < head.length) head.set(chunk.value.subarray(start, start + Math.min(count, head.length - received)), received)
      received += count
      if (!range && option.format === 'mp4' && isMp4Head(head.subarray(0, received))) break
    }
    complete ||= response.status === 200 && Number.isFinite(length) && received >= length
  } finally { void reader?.cancel().catch(() => {}) }
  const prefix = head.subarray(0, received)
  const invalid = option.format === 'mp4' ? !isMp4Head(prefix) : received < 16 ||
    /^(?:<\s*[!?a-z]|\{\s*"|\[\s*\{|#EXTM3U)/i.test(new TextDecoder().decode(prefix.subarray(0, 128)).trimStart())
  if (invalid) throw new Error(extra.sourceUnavailable)
  const total = range?.length ?? Number(response.headers.get('Content-Range')?.match(/\/(\d+)$/)?.[1] ??
    (response.status === 200 ? response.headers.get('Content-Length') : undefined))
  return playbackMargin(option.mediaSeconds, total, received, performance.now() - started, complete || received === range?.length)
}

function hlsTag(name: string, attributes: Map<string, string>): string {
  return '#EXT-X-' + name + ':' + [...attributes].map(([key, value]) => key + '=' + value).join(',')
}

function selectedMaster(manifest: { text: string; url: URL }, picked: { url: string; bandwidth: number; quality?: Quality }) {
  const lines = manifest.text.split(/\r?\n/).map(line => line.trim())
  const streamLine = lines.find((line, index) => line.startsWith('#EXT-X-STREAM-INF:') &&
    manifestVariants([line, lines[index + 1] ?? ''].join('\n'), manifest.url)
      .some(variant => variant.url === picked.url && variant.bandwidth === picked.bandwidth && variant.quality === picked.quality))
  if (!streamLine) return undefined
  const stream = hlsAttributes(streamLine)
  const renditions = lines.flatMap(line => {
    if (!line.startsWith('#EXT-X-MEDIA:')) return []
    const attributes = hlsAttributes(line)
    const type = attributes.get('TYPE') ?? ''
    const group = attributes.get('GROUP-ID')
    if (!HLS_RENDITION_TYPES.includes(type) || !group || stream.get(type) !== group) return []
    return [{ attributes, type, uri: attributes.get('URI')?.slice(1, -1) }]
  })
  if (!renditions.length) return undefined
  return { base: manifest.url, stream, renditions, headers: lines.filter(line =>
    /^#EXT-X-(?:VERSION:|INDEPENDENT-SEGMENTS$|START:|SESSION-KEY:)/.test(line)) }
}

export class MobilePlaybackService {
  private readonly sourceRules = mobileSourceRules(() => this.clearCatalogues())
  private runtimeRulesFlight?: Promise<MobilePlaybackCalibration>
  private stateFlight?: Promise<MobilePlaybackState>
  private playbackState?: MobilePlaybackState
  private closed = false
  private readonly catalogues = new MemoryCache<Catalogue>(48, 8 * 1024 * 1024)
  private readonly catalogueFlights = new Map<string, Promise<Catalogue>>()
  private readonly playbacks = new MemoryCache<{ playback: Playback; playlistRevision?: number }>(48, 512 * 1024)
  private readonly playbackFlights = new Map<string, { result: Promise<Playback>; manual: boolean }>()
  private readonly selected = new MemoryCache<{ source: string; line?: string; preference?: string }>(512, 256 * 1024)
  private readonly confirmedLines = new MemoryCache<string>(256, 128 * 1024)
  private readonly preferred = new MemoryCache<string>(256, 128 * 1024)
  private readonly pendingSelections = new Map<string, {
    id: number; workId: string; sourceKey?: string; lineKey?: string; from?: string; automatic?: boolean
  }>()
  private readonly catalogueListeners = new Set<(id: string) => void>()
  private poolSignal?: AbortSignal
  private nextSelectionId = 1
  private playlistRevision = 0
  private playlistPublishes = Promise.resolve()
  private readonly registeredAt = new WeakMap<Playback, number>()

  constructor(private readonly douban: MobileDoubanService, private readonly routes: PlaybackRouteSource, private readonly spiders: LocalSpiders | undefined = routes.spiders) {}

  private clearCatalogues() {
    this.catalogues.clear()
    this.catalogueFlights.clear()
    this.playbacks.clear()
    this.playbackFlights.clear()
  }

  private async updateSourcePool(): Promise<RoutePool> {
    const pool = await this.routes.pool()
    checkRoutePool(pool)
    if (this.poolSignal !== pool.signal) {
      this.poolSignal = pool.signal
      this.clearCatalogues()
      this.selected.clear()
      this.confirmedLines.clear()
      this.preferred.clear()
      this.pendingSelections.clear()
    }
    return pool
  }

  onCatalogueUpdate(listener: (id: string) => void): () => void {
    this.catalogueListeners.add(listener)
    return () => { this.catalogueListeners.delete(listener) }
  }

  async builtInSources(): Promise<string[]> {
    return enabledSources((await this.sourceRules.load()).sources).map(source => source.name)
  }

  private calibration(): Promise<MobilePlaybackCalibration> {
    this.runtimeRulesFlight ??= fetch('./resources/rule-calibration.json').then(async response => {
      if (!response.ok) throw new Error(extra.sourceUnavailable)
      const raw = await response.json() as CalibrationFile
      return { health: resolveHealthConfig(raw.health), alignment: resolveAlignmentConfig(raw.alignment),
        buffer: resolveBufferConfig(raw.buffer), budget: resolveBudgetConfig(raw.budget) }
    }).catch(error => {
      this.runtimeRulesFlight = undefined
      throw error
    })
    return this.runtimeRulesFlight
  }

  private loadState(): Promise<MobilePlaybackState> {
    this.stateFlight ??= this.calibration().then(calibration => MobilePlaybackState.load(calibration)).then(state => {
      this.playbackState = state
      return state
    }).catch(error => { this.stateFlight = undefined; throw error })
    return this.stateFlight
  }

  async playbackRules(): Promise<PlaybackRuntimeRules> {
    const { alignment, buffer, budget } = await this.calibration()
    return { alignment, buffer, budget }
  }

  private scoreSource(source: PlaySource, mixed: boolean, workId: string): number {
    // Built-in priorities and imported site order use different scales. DRPY uses its own
    // 256+ band so official sites stay ahead of ordinary sources even when third-party is on.
    const drpy = isCustomSource(source) && source.priority > 256 ? (source.priority - 256) * 3 : 0
    const base = mixed ? 100 + drpy : 100 + source.priority * (isCustomSource(source) ? 3 : -3)
    return base + (this.playbackState?.health.rankFor(source.key, workId).rank ?? 0.5) * 40
  }

  private async querySource(source: PlaySource, rules: SourceRules, item: MediaItem, hints: WorkHints, term: string, signal: AbortSignal) {
    const finish = beginPlaybackMetric('catalogue', { workId: item.id, sourceKey: source.key })
    const excluded = new Set(source.excludedRecordIds ?? [])
    const matched: Candidate[] = []
    const seenVod = new Set<string>()
    let failed = false
    let transient = false
    let issue: string | undefined

    const readBuiltin = async (param: 'wd' | 'ids', value: string) => {
      const url = new URL(source.api)
      url.searchParams.set('ac', 'detail')
      url.searchParams.set(param, value)
      const res = await proxyFetch(url.href, { headers: PLAYBACK_HEADERS, timeoutMs: 6500, publicOnly: true, signal })
      if (res.status < 200 || res.status >= 300) throw new Error(extra.sourceUnavailable)
      return JSON.parse(res.text) as { list?: RawVod[] }
    }
    try {
      const parsed = isCustomSource(source)
        ? await readCustomCatalogue(source, readRoute, { wd: term, pg: '1' }, signal, this.spiders)
        : await readBuiltin('wd', term)
      if (!Array.isArray(parsed.list)) throw new Error(extra.sourceUnavailable)
      let detailRequests = 0
      for (let raw of parsed.list) {
        const vodId = String(raw.vod_id ?? '')
        if (!vodId || seenVod.has(vodId) || excluded.has(vodId)) continue
        let hit = matchRecord(item, raw, hints)
        const missingDetail = hit && !raw.vod_play_url
        if ((missingDetail || isCustomSource(source) && needsCustomDetail(item, raw, hints.aliases)) && detailRequests++ < 4) {
          const detail = isCustomSource(source)
            ? readCustomDetail(source, readRoute, raw, signal, this.spiders)
            : readBuiltin('ids', vodId).then(result => result.list?.find(row => String(row.vod_id) === vodId))
          const exact = await detail.catch(error => {
            failed = true
            transient ||= transientFailure(error)
            issue ??= drpyCatalogueError(error)
            return undefined
          })
          if (!exact) continue
          raw = exact
          hit = matchRecord(item, raw, hints)
        }
        if (!hit) continue
        const rawLines = isCustomSource(source) ? customLines(source, raw)
          : parseLines(String(raw.vod_play_from ?? ''), String(raw.vod_play_url ?? ''))
        const lines = matchedLines(hit, rawLines, hints.totalEpisodes)
        if (!lines.length) continue
        seenVod.add(vodId)
        matched.push({
          source,
          rules,
          vodId,
          lines: lines.map(orderMixedEpisodes),
          dubbed: /(?:国语|粤语|英语|日语|韩语)/.test(String(raw.vod_name ?? '')),
          categoryFallback: hit.requiresEpisodes,
          weak: Boolean(hit.weak) || isCustomSource(source) && !isBuiltinDrpy(source) && !Number.parseInt(String(raw.vod_year ?? ''), 10),
          metadataMissing: isCustomSource(source) && (!Number.parseInt(String(raw.vod_year ?? ''), 10) || !classifySourceType(raw.type_name ?? '')),
        })
      }
    } catch (error) {
      failed = true
      transient ||= transientFailure(error)
      issue ??= drpyCatalogueError(error)
    }
    finish(signal.aborted ? 'cancelled' : failed ? 'failed' : matched.length ? 'ready' : 'rejected',
      { reason: failed ? 'catalogue-unavailable' : matched.length ? undefined : 'no-match' })
    return { items: matched, failed: failed || signal.aborted, transient, issue }
  }

  private async searchSources(sources: PlaySource[], rules: SourceRules, item: MediaItem, hints: WorkHints, pool: RoutePool, onAnswer: (items: Candidate[]) => void) {
    checkRoutePool(pool)
    const terms = workTerms(item.title, hints.aliases).slice(0, 3)
    if (!terms.length || !sources.length) return { items: [], failed: false, issues: [] }
    const custom = sources.some(isCustomSource)
    const expires = performance.now() + CATALOGUE_TIMEOUT_MS
    const budget = custom ? undefined : deadline(pool.signal, CATALOGUE_TIMEOUT_MS)
    const signal = budget?.signal ?? pool.signal
    const queue = sources.map(source => ({ source, term: 0 }))
    const found = new Map<PlaySource, Candidate[]>()
    const catalogueFailures = new Set<PlaySource>()
    let next = 0, failed = false
    const issues: string[] = []
    const worker = async () => {
      while (next < queue.length && !signal.aborted) {
        const index = next++
        const { source, term } = queue[index]!
        // Leave time for the remaining default catalogues even if every active request hangs.
        const waves = Math.ceil((sources.length - index) / CATALOGUE_CONCURRENCY)
        const siteBudget = isJsPluginSource(source) ? JS_PLUGIN_CATALOGUE_TIMEOUT_MS : CATALOGUE_TIMEOUT_MS
        const slice = custom ? deadline(signal, siteBudget) : rules.sources.length && waves > 1
          ? deadline(signal, Math.max(1, Math.floor((expires - performance.now()) / waves))) : undefined
        try {
          const requestSignal = slice?.signal ?? signal
          let result = await this.querySource(source, rules, item, hints, terms[term]!, requestSignal)
          if (isDrpy(source) && !result.items.length && result.transient && !result.issue && !requestSignal.aborted) {
            result = await this.querySource(source, rules, item, hints, terms[term]!, requestSignal)
          }
          failed ||= result.failed
          if (result.failed && !signal.aborted) catalogueFailures.add(source)
          if (result.items.length) {
            found.set(source, result.items)
            onAnswer(result.items)
          } else if (result.issue) {
            issues.push(result.issue)
          } else if (term + 1 < terms.length) {
            queue.push({ source, term: term + 1 })
          }
        } finally { slice?.dispose() }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(sources.length, CATALOGUE_CONCURRENCY) }, worker))
      // A failed detail or an earlier alias does not invalidate this source's matched records.
      if (!signal.aborted && !this.closed) for (const source of catalogueFailures) {
        if (!found.has(source)) this.playbackState?.health.recordFailure(source.key, 'catalogue', item.id, 1)
      }
      return { items: sources.flatMap(source => found.get(source) ?? []), failed: signal.aborted || failed, issues }
    } finally {
      budget?.dispose()
    }
  }

  private async catalogue(id: string, pool: RoutePool, retry = false): Promise<Catalogue> {
    checkRoutePool(pool)
    if (!pool.builtInEnabled && !pool.sources.length) throw new Error(extra.customRouteNoneEnabled)
    const cached = this.catalogues.get(id)
    const staleRules = pool.builtInEnabled && this.sourceRules.usingFallback
    if (cached && (!retry || (!cached.failed && !cached.complete && !staleRules))) return cached
    if (retry) this.catalogues.delete(id)
    const inflight = this.catalogueFlights.get(id)
    if (inflight) return inflight

    const task = Promise.resolve().then(async (): Promise<Catalogue> => {
      let catalogueError: Error | undefined
      const defaultRules = pool.builtInEnabled ? this.sourceRules.load(retry).catch(error => {
        catalogueError = error instanceof Error ? error : new Error(extra.defaultSourcesUnavailable)
        return EMPTY_SOURCE_RULES
      }) : Promise.resolve(EMPTY_SOURCE_RULES)
      const [item] = await Promise.all([this.douban.subject(id), this.loadState()])
      const meta = this.douban.getMetadata(id)
      const single = item.type === 'movie'
      const hints: WorkHints = {
        single,
        aliases: meta?.aliases,
        totalEpisodes: meta?.totalEpisodes,
      }
      checkRoutePool(pool)
      const mixed = pool.builtInEnabled && pool.sources.length > 0
      const compareSource = (a: PlaySource, b: PlaySource) => {
        const cooled = Number(this.playbackState?.health.rankFor(a.key, id).cooled) - Number(this.playbackState?.health.rankFor(b.key, id).cooled)
        if (cooled) return cooled
        const builtin = Number(isBuiltinDrpy(b)) - Number(isBuiltinDrpy(a))
        if (builtin) return builtin
        if (isBuiltinDrpy(a) && isBuiltinDrpy(b) && a.priority !== b.priority) return b.priority - a.priority
        return this.scoreSource(b, mixed, id) - this.scoreSource(a, mixed, id)
      }
      const rank = (items: Candidate[]) => {
        // A nearby release year or alias can describe another adaptation. Missing
        // category metadata does not invalidate an exact title and release year.
        const candidates = items.some(candidate => !candidate.weak) ? items.filter(candidate => !candidate.weak || candidate.categoryFallback) : [...items]
        return candidates.sort((a, b) => Number(a.weak) - Number(b.weak) || Number(isBuiltinDrpy(b.source)) - Number(isBuiltinDrpy(a.source)) ||
          Number(a.dubbed) - Number(b.dubbed) || compareSource(a.source, b.source))
      }
      const got: Candidate[] = []
      let first: Candidate[] | undefined
      let currentCatalogue: Catalogue | undefined
      const remember = (entry: Catalogue) => {
        const bytes = jsonBytes(entry.items.map(({ source, lines, vodId }) => [source.key, lines, vodId]))
        // An unrelated failed provider must not repeatedly evict matched catalogues.
        // Explicit retry still refreshes a partial result through its failed flag.
        const ttl = entry.complete ? CATALOGUE_TTL : pool.builtInEnabled && this.sourceRules.usingFallback ? 5_000
          : entry.items.length ? CATALOGUE_TTL : entry.failed ? 5_000 : 20_000
        this.catalogues.set(id, entry, bytes, ttl)
      }
      let publish!: (result: CatalogueResult) => void
      const early = new Promise<CatalogueResult>(resolve => { publish = resolve })
      let timer: ReturnType<typeof setTimeout> | undefined
      let updateTimer: ReturnType<typeof setTimeout> | undefined
      let publishAt = Infinity
      const sameItems = (left: Candidate[], right: Candidate[]) => left.length === right.length && left.every((item, index) => item === right[index])
      const publishEarly = () => {
        if (first || !got.length) return
        if (timer) clearTimeout(timer)
        timer = undefined
        first = rank(got)
        publish({ items: first, single, failed: false, totalEpisodes: meta?.totalEpisodes })
      }
      const schedulePublish = (delay: number) => {
        const target = performance.now() + delay
        if (target >= publishAt) return
        publishAt = target
        if (timer) clearTimeout(timer)
        timer = setTimeout(publishEarly, delay)
      }
      const updatePublished = () => {
        const current = currentCatalogue
        if (this.closed || pool.signal.aborted || !current) return undefined
        const ranked = rank(got)
        const items = sameItems(ranked, current.items) ? current.items : ranked
        if (items === current.items) return current
        currentCatalogue = { ...current, items }
        if (this.catalogues.get(id) !== current) return currentCatalogue
        remember(currentCatalogue)
        for (const listener of this.catalogueListeners) listener(id)
        return currentCatalogue
      }
      const scheduleUpdate = (delay = CATALOGUE_UPDATE_MS) => {
        updateTimer ??= setTimeout(() => {
          updateTimer = undefined
          updatePublished()
        }, delay)
      }
      const onAnswer = (items: Candidate[]) => {
        if (!items.length) return
        got.push(...items)
        if (first) {
          // Publish new matches in small batches rather than waiting for every
          // unrelated site in a large repository to finish or time out.
          scheduleUpdate()
          return
        }
        // TVBox guard spiders often omit year/type metadata; waiting for a strong
        // result would stall behind the rest of a large custom repository.
        const verified = items.filter(candidate => !candidate.weak && !candidate.metadataMissing)
        const fast = verified.some(candidate => !isCustomSource(candidate.source) &&
          (single || candidate.lines.some(numberedLine) && episodeCatalogueNumbers([candidate], hints.totalEpisodes, true).length > 0))
        schedulePublish(fast ? CATALOGUE_VERIFIED_BATCH_MS : verified.length ? CATALOGUE_GRACE_MS : CATALOGUE_WEAK_GRACE_MS)
      }
      const poolSources = enabledSources([], pool)
      const officialSources = poolSources.filter(isBuiltinDrpy).sort(compareSource)
      const otherSources = poolSources.filter(source => !isBuiltinDrpy(source)).sort(compareSource)
      const officialWaitUntil = performance.now() + BUILTIN_DRPY_CATALOGUE_WAIT_MS
      let officialSettled = officialSources.length === 0
      let resolveOfficial!: (catalogue: Catalogue) => void
      const officialReady = officialSources.length
        ? new Promise<Catalogue>(resolve => { resolveOfficial = resolve })
        : undefined
      const onOfficialAnswer = (items: Candidate[]) => {
        if (!items.length) return
        got.push(...items)
        if (!first) {
          publishEarly()
          return
        }
        if (currentCatalogue) {
          if (updateTimer) clearTimeout(updateTimer)
          updateTimer = undefined
          updatePublished()
          return
        }
        // The early result is about to be cached; refresh once it is available.
        if (updateTimer) clearTimeout(updateTimer)
        updateTimer = undefined
        scheduleUpdate(0)
      }
      const finishOfficial = () => {
        if (officialSettled) return
        officialSettled = true
        if (currentCatalogue) resolveOfficial?.(updatePublished() ?? currentCatalogue)
      }
      const official = officialSources.length
        ? this.searchSources(officialSources, EMPTY_SOURCE_RULES, item, hints, pool, onOfficialAnswer)
        : Promise.resolve({ items: [], failed: false, issues: [] })
      if (officialSources.length) void official.then(finishOfficial, finishOfficial)
      const custom = this.searchSources(otherSources, EMPTY_SOURCE_RULES, item, hints, pool, onAnswer)
      const builtIn = defaultRules.then(rules =>
        this.searchSources(enabledSources(rules.sources).sort(compareSource), rules, item, hints, pool, onAnswer))
      const complete = Promise.all([builtIn, custom, official]).then(groups => {
        checkRoutePool(pool)
        const items = groups.flatMap(group => group.items)
        const issues = groups.flatMap(group => group.issues)
        if (!pool.builtInEnabled && issues.length === pool.sources.length && issues.every(issue => issue === issues[0])) {
          catalogueError = new Error(issues[0])
        }
        return { items: first?.length === items.length ? first : rank(items), single,
          failed: groups.some(group => group.failed) || Boolean(catalogueError), catalogueError, totalEpisodes: meta?.totalEpisodes }
      }).finally(() => { clearTimeout(timer); clearTimeout(updateTimer) })
      void complete.catch(() => {})
      const result = await Promise.race([early, complete])
      checkRoutePool(pool)
      const catalogue: Catalogue = { ...result, ...(first ? { complete } : {}),
        ...(officialReady ? { builtinDrpy: { ready: officialReady, waitUntil: officialWaitUntil } } : {})}
      currentCatalogue = catalogue
      if (this.catalogueFlights.get(id) === task) {
        remember(catalogue)
        for (const listener of this.catalogueListeners) listener(id)
      }
      if (officialSettled) resolveOfficial?.(updatePublished() ?? currentCatalogue)
      void catalogue.complete?.then(result => {
        const current = currentCatalogue
        if (this.closed || pool.signal.aborted || !current || this.catalogues.get(id) !== current) return
        const changed = current.items !== result.items || current.failed !== result.failed || Boolean(current.complete)
        remember(result)
        if (changed) for (const listener of this.catalogueListeners) listener(id)
      }, () => { if (this.catalogues.get(id) === currentCatalogue) this.catalogues.delete(id) })
      return catalogue
    }).finally(() => {
      if (this.catalogueFlights.get(id) === task) this.catalogueFlights.delete(id)
    })

    this.catalogueFlights.set(id, task)
    return task
  }

  private async nextCatalogue(id: string, current: Catalogue, signal: AbortSignal): Promise<Catalogue> {
    if (!current.complete) return current
    let publish!: (result: Catalogue) => void
    const updated = new Promise<Catalogue>(resolve => { publish = resolve })
    const read = () => {
      const cached = this.catalogues.get(id)
      if (cached && cached.items !== current.items) publish(cached)
    }
    const unsubscribe = this.onCatalogueUpdate(workId => { if (workId === id) read() })
    try {
      read()
      return await consume(Promise.race([current.complete, updated]), signal)
    } finally { unsubscribe() }
  }

  async availability(id: string, preferredEpisode?: number, episodeKey?: string): Promise<Availability> {
    const pool = await this.updateSourcePool()
    const catalogue = await this.catalogue(id, pool)
    checkRoutePool(pool)
    let result: Catalogue = catalogue
    let available = this.catalogueAvailability(result)
    const incomplete = () => episodeKey ? !available.episodeKeys?.includes(episodeKey)
      : preferredEpisode !== undefined ? episodeToPlay(available, preferredEpisode) !== preferredEpisode
      : !result.single && !available.episodes && !available.episodeTitles?.length && !available.episodeKeys?.length
    while (result.complete && incomplete()) {
      result = await this.nextCatalogue(id, result, pool.signal)
      checkRoutePool(pool)
      available = this.catalogueAvailability(result)
    }
    if (result.catalogueError && (!result.items.length || (preferredEpisode !== undefined || episodeKey !== undefined) &&
      !this.optionsForEpisode(result, preferredEpisode ?? 1, episodeKey).length)) throw result.catalogueError
    return available
  }

  private catalogueAvailability({ items: candidates, single, totalEpisodes, complete }: Catalogue): Availability {
    if (single) return {}
    const ref = referenceCatalogue(candidates)
    if (!ref) return {}
    const info = numbering(ref)
    if (numberedLine(ref)) {
      const numbers = episodeCatalogueNumbers(candidates, totalEpisodes, Boolean(complete))
      const count = Math.max(0, ...numbers)
      if (count < 1) return {}
      return {
        episodes: count,
        ...(numbers.length < count ? { episodeNumbers: numbers } : {}),
      }
    }
    return {
      episodes: ref.episodes.length,
      ...(hasDistinctTitles(ref) ? { episodeTitles: ref.episodes.map(e => e.title) } : {}),
      episodeKeys: positionalKeys(ref),
    }
  }

  private optionsForEpisode({ items: candidates, single }: CatalogueResult, episode: number, episodeKey?: string, numbered = false): ResolvedOption[] {
    const allLines = candidates.flatMap(c => c.lines)
    let ref = referenceCatalogue(candidates)
    if (episodeKey) {
      const carries = (line: Line) => !numberedLine(line) && positionalKeys(line).includes(episodeKey)
      if (!ref || !carries(ref)) ref = allLines.find(carries)
      if (!ref) return []
    }
    let wantedRefEpisode: Episode | undefined
    if (ref && !numberedLine(ref)) wantedRefEpisode = ref.episodes[episodeKey ? positionalKeys(ref).indexOf(episodeKey) : episode - 1]
    const byNumber = numbered || (!episodeKey && matchesByNumber(ref, episode))

    const out: ResolvedOption[] = []
    const seenUrl = new Set<string>()
    for (const candidate of candidates) {
      for (const line of candidate.lines) {
        let match: Episode | undefined
        if (single) {
          match = episode === 1 ? line.episodes[0] : undefined
        } else if (byNumber) {
          match = uniqueNumberedEpisode(line, episode)
        } else if (ref && wantedRefEpisode) {
          if (!numberedLine(line)) {
            const key = episodeKey ?? positionalKeys(ref)[episode - 1]
            const index = key ? positionalKeys(line).indexOf(key) : -1
            match = line === ref ? wantedRefEpisode : line.episodes[index] ?? sameIssue(wantedRefEpisode, ref, line)
          }
          if (!match && hasEpisodeNumber(wantedRefEpisode, ref.episodes.length) &&
              uniqueNumberedEpisode(ref, wantedRefEpisode.number!) === wantedRefEpisode) {
            match = uniqueNumberedEpisode(line, wantedRefEpisode.number!)
          }
        }
        if (!match) continue
        const key = JSON.stringify([candidate.source.key, line.name, match.url, match.routePlay?.flag])
        if (seenUrl.has(key)) continue
        seenUrl.add(key)
        out.push({
          source: candidate.source,
          rules: candidate.rules,
          episode: match,
          candidateId: isCustomSource(candidate.source) ? sha256Hex(key) : `${candidate.source.key}:${match.url}`,
          lineName: line.name,
        })
      }
    }
    return out
  }

  async sources(id: string, episode: number, episodeKey?: string): Promise<PlaySources> {
    const pool = await this.updateSourcePool()
    const catalogue = await this.catalogue(id, pool)
    let result: Catalogue = catalogue
    let options = this.optionsForEpisode(result, episode, episodeKey)
    while (!options.length && result.complete) {
      result = await this.nextCatalogue(id, result, pool.signal)
      options = this.optionsForEpisode(result, episode, episodeKey)
    }
    checkRoutePool(pool)
    const selKey = selectionKey(id, episode, episodeKey)
    const preferred = this.preferred.get(id)
    if (!preferred && !options.length && result.catalogueError) throw result.catalogueError
    const last = this.selected.get(selKey)
    const selected = last?.preference === preferred ? last : undefined
    const choices = playbackSourceChoices(options, selected?.source, selected?.line)
    return preferred ? { ...choices, manual: true } : choices
  }

  private async prepareOption(opt: ResolvedOption, quality: Quality, pool: RoutePool, signal = pool.signal): Promise<PreparedOption> {
    const custom = isCustomSource(opt.source) ? opt.source : undefined
    const sourceFields = {
      sourceKey: opt.source.key, candidateId: opt.candidateId, builtIn: !custom,
      builtinDrpy: isBuiltinDrpy(opt.source), drpy: isDrpy(opt.source), lineKey: playbackLineKey(opt.source.key, opt.lineName),
    }
    const resolved = custom ? await resolveCustomEpisode(custom, opt.episode, readRoute, signal, this.spiders) : undefined
    const target = resolved ?? opt.episode
    checkRoutePool(pool)
    const headers = resolved?.headers
    const nativeBase = resolved?.nativeMedia ? target.url : undefined
    const mediaAddress = (raw: string, base?: string) => nativeBase
      ? nativeMediaUrl(new URL(raw, base ?? nativeBase).href, nativeBase) : routeUrl(raw, base)
    const referer = headers?.referer ?? new URL(custom?.custom.type === 3 ? target.url : opt.source.api).origin + '/'
    const requestHeaders = { accept: PLAYBACK_HEADERS.Accept, 'user-agent': PLAYBACK_HEADERS['User-Agent'], referer, ...headers }
    const scopedHeaders = (address: URL | string) => headersForTarget(target.url, address, requestHeaders)
    // Reuse encoded headers across adjacent segments, never across origins.
    let proxy: { origin: string; wrap: ReturnType<typeof createMediaProxy> } | undefined
    const wrapMedia = (url: URL) => {
      const address = mediaAddress(url.href)
      if (proxy?.origin !== address.origin) {
        proxy = {
          origin: address.origin,
          wrap: createMediaProxy(referer, scopedHeaders(address), nativeBase, target.format),
        }
      }
      return proxy.wrap(address.href)
    }
    if (target.format === 'mp4') {
      const url = wrapMedia(new URL(target.url))
      return {
        firstMedia: url,
        format: 'mp4',
        publish: async () => ({ ...sourceFields, url, format: 'mp4', quality, durationSource: 'missing' }),
      }
    }

    const readManifest = async (address: string, requestSignal = signal) => {
      const url = mediaAddress(address).href
      const res = await proxyFetch(url, {
        headers: scopedHeaders(url),
        timeoutMs: 9000,
        signal: requestSignal,
        publicOnly: !nativeBase,
      })
      // Older WebViews can complete a fetch after its signal has been aborted.
      checkAbort(requestSignal)
      if (res.status === 408 || res.status === 429 || res.status >= 500) throw new TransientMediaProbeError()
      if (res.status < 200 || res.status >= 300 || !res.text.trimStart().startsWith('#EXTM3U')) throw new Error(extra.sourceUnavailable)
      return { text: res.text, url: mediaAddress(res.url || url) }
    }
    let manifest = await readManifest(target.url)
    let chosenQuality: Quality | undefined
    let qualities: Quality[] | undefined
    const masters: NonNullable<ReturnType<typeof selectedMaster>>[] = []

    for (let depth = 0; depth < 4; depth++) {
      const variants = manifestVariants(manifest.text, manifest.url)
      if (!variants.length) break
      if (depth === 3) throw new Error(extra.sourceUnavailable)
      const sorted = [...variants].sort((a, b) => {
        const ra = a.quality ? qualityRank[a.quality] : 0
        const rb = b.quality ? qualityRank[b.quality] : 0
        if (ra !== rb) return rb - ra
        return b.bandwidth - a.bandwidth
      })
      const availableQualities = [...new Set(sorted.map(v => v.quality).filter((q): q is Quality => Boolean(q)))]
      if (!qualities && availableQualities.length > 1) qualities = availableQualities
      const wantedRank = qualityRank[quality]
      const picked =
        sorted.find(v => v.quality && qualityRank[v.quality] <= wantedRank) ??
        sorted[sorted.length - 1] ??
        sorted[0]!
      chosenQuality = picked.quality ?? chosenQuality
      if (manifest.text.includes('#EXT-X-MEDIA:')) {
        const master = selectedMaster(manifest, picked)
        if (master) masters.push(master)
      }
      manifest = await readManifest(picked.url)
    }

    const filtered = filterPlaylist(manifest.text, manifest.url, opt.source, opt.rules, masters.length > 0)
    const mediaPlaylist = (text: string) => {
      if (/^\s*#EXT-X-STREAM-INF:/m.test(text)) throw new Error(extra.sourceUnavailable)
      return text.replace(/^[\t ]*#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF|IMAGE-STREAM-INF|RENDITION-REPORT|CONTENT-STEERING|SESSION-DATA):[^\r\n]*/gm, '')
    }
    const media = mediaPlaylist(filtered.text)

    // The native hosts retain 32 playlists. Reserve one slot for the video and
    // one for each master before registering distinct alternate playlists.
    const tracks = new Map<string, Promise<{ text: string; local?: Promise<string> } | undefined>>()
    const readTrack = async (uri: string, base: URL, publishSignal: AbortSignal, optional: boolean) => {
      let address: string
      try { address = mediaAddress(uri, base.href).href } catch { return undefined }
      let task = tracks.get(address)
      if (!task && tracks.size + masters.length + 1 < 32) {
        const limit = optional ? deadline(publishSignal, OPTIONAL_TRACK_TIMEOUT_MS) : undefined
        task = readManifest(address, limit?.signal ?? publishSignal)
          .then(track => ({ text: rewritePlaylist(mediaPlaylist(track.text), track.url, wrapMedia) }))
          .catch(() => undefined)
          .finally(() => limit?.dispose())
        tracks.set(address, task)
      }
      return task
    }
    // Racing full playlist rewrites can exhaust the probe deadline on older WebViews.
    // Probe the first segment after filtering; only publish the winning timeline.
    const lines = media.split(/\r?\n/).map(line => line.trim())
    const first = lines.findIndex(line => line && !line.startsWith('#'))
    if (first < 0) throw new Error(extra.sourceUnavailable)
    const tags = lines.slice(0, first)
    const duration = tags.find(line => line.startsWith('#EXTINF:'))?.slice(8).split(',')[0]
    const range = tags.find(line => line.startsWith('#EXT-X-BYTERANGE:'))
    return {
      firstMedia: wrapMedia(new URL(lines[first]!, manifest.url)),
      mediaRange: range ? hlsFirstByteRange(range.slice('#EXT-X-BYTERANGE:'.length)) : undefined,
      mediaSeconds: duration ? Number(duration) : undefined,
      format: 'hls',
      shown: chosenQuality,
      publish: async publishSignal => {
        const rewritten = rewritePlaylist(media, manifest.url, wrapMedia)
        const meta = hlsPlaylistDuration(filtered.text)
        const selected = await Promise.all(masters.map(async master => ({
          ...master,
          renditions: await Promise.all(master.renditions.map(async rendition => ({
            ...rendition,
            track: rendition.uri
              ? await readTrack(rendition.uri, master.base, publishSignal, rendition.type !== 'AUDIO' && rendition.type !== 'VIDEO')
              : undefined,
          }))),
        })))
        checkAbort(publishSignal)

        let localPlaylistUrl = await registerPlaylist(rewritten, publishSignal)
        for (const master of selected.reverse()) {
          const available = master.renditions.filter(rendition => !rendition.uri || rendition.track)
          for (const type of HLS_RENDITION_TYPES) {
            if (!master.renditions.some(rendition => rendition.type === type) || available.some(rendition => rendition.type === type)) continue
            if (type === 'AUDIO' || type === 'VIDEO') throw new Error(extra.sourceUnavailable)
            master.stream.delete(type)
          }
          if (!available.length) continue
          const trackLines = await Promise.all(available.map(async ({ attributes, track }) => {
            if (track) {
              track.local ??= registerPlaylist(track.text, publishSignal)
              attributes.set('URI', `"${await track.local}"`)
            }
            return hlsTag('MEDIA', attributes)
          }))
          const header = rewritePlaylist(master.headers.join('\n'), master.base, wrapMedia)
          localPlaylistUrl = await registerPlaylist(['#EXTM3U', header, ...trackLines, hlsTag('STREAM-INF', master.stream), localPlaylistUrl].join('\n'), publishSignal)
        }

        return {
          url: localPlaylistUrl,
          ...sourceFields,
          format: 'hls',
          quality: chosenQuality ?? quality,
          ...(qualities ? { qualities } : {}),
          duration: meta.duration,
          durationSource: meta.duration !== undefined ? 'hls-extinf' : 'missing',
          manifestFingerprint: meta.fingerprint,
          ...hlsChapters(filtered.text),
        }
      },
    }
  }

  private recordResult(sourceKey: string, ok: boolean, workId: string, episode: number,
    playback?: Playback, startupMs?: number, kind: FailureKind = 'probe'): void {
    if (this.closed) return
    const health = this.playbackState?.health
    if (!ok) health?.recordFailure(sourceKey, kind, workId, episode)
    else {
      health?.recordSuccess(sourceKey, workId, episode, undefined,
        startupMs === undefined ? undefined : startupMs / 1000, playback?.quality)
      if (playback?.duration !== undefined) health?.observeDuration(workId, episode, sourceKey, playback.duration)
    }
  }

  private publishOption(option: PreparedOption, signal: AbortSignal): Promise<Playback> {
    if (option.format !== 'hls') return option.publish(signal)
    // Native playlist stores are bounded. Keep each batch contiguous so its
    // master cannot point to renditions evicted by another batch.
    const task = this.playlistPublishes.then(async () => {
      checkAbort(signal)
      const revision = ++this.playlistRevision
      const playback = await option.publish(signal)
      this.registeredAt.set(playback, revision)
      return playback
    })
    this.playlistPublishes = task.then(() => {}, () => {})
    return consume(task, signal)
  }

  private async probeStartup(options: ResolvedOption[], quality: Quality, pool: RoutePool, signal: AbortSignal,
    workId: string, episode: number, loginRequired: Set<string>, onCatalogue?: (catalogue: Catalogue) => ResolvedOption[],
    config: { preferSourcePriority?: boolean; budgetMs?: number } = {}): Promise<Playback | undefined> {
    const preferSourcePriority = config.preferSourcePriority ?? false
    const budgetMs = config.budgetMs ?? startupProbeMs(onCatalogue ? pool.sources : options.map(option => option.source))
    if (budgetMs <= 0) return undefined
    const budget = deadline(signal, budgetMs)
    let betterPicture: ReturnType<typeof setTimeout> | undefined
    let signalReady: (() => void) | undefined
    let changeVersion = 0
    let changeWake: (() => void) | undefined
    const notifyChange = () => {
      changeVersion++
      const wake = changeWake
      changeWake = undefined
      wake?.()
    }
    const waitChange = (seen: number) => changeVersion !== seen ? Promise.resolve()
      : new Promise<void>(resolve => { changeWake = resolve })
    const ready: Array<{ source: PlaySource; prepared: PreparedOption; score: DeliveryScore; elapsed: number }> = []
    const enough = Math.min(qualityRank[quality], qualityRank['1080P'])
    const probeCandidate = async (candidate: ResolvedOption) => {
      const timeout = preferSourcePriority
        ? Math.min(candidateProbeMs(candidate.source), BUILTIN_DRPY_CANDIDATE_PROBE_MS)
        : candidateProbeMs(candidate.source)
      let attempt = deadline(budget.signal, timeout)
      const started = performance.now()
      try {
        for (let trial = 0; trial < 2; trial++) {
          const finishProbe = beginPlaybackMetric('probe', { workId, episode, sourceKey: candidate.source.key })
          let finishSegment: ReturnType<typeof beginPlaybackMetric> | undefined
          let failureKind: FailureKind = 'probe'
          try {
            checkAbort(attempt.signal)
            const prepared = await this.prepareOption(candidate, quality, pool, attempt.signal)
            checkAbort(attempt.signal)
            finishProbe('ready', { format: prepared.format })
            finishSegment = beginPlaybackMetric('first-segment', { workId, episode, sourceKey: candidate.source.key, format: prepared.format })
            failureKind = 'first-segment'
            const margin = await probeMedia(prepared, attempt.signal)
            checkAbort(attempt.signal)
            finishSegment('ready')
            const picture = prepared.shown ? Math.min(qualityRank[prepared.shown], enough) : 1.5
            ready.push({ source: candidate.source, prepared, score: { picture, margin }, elapsed: performance.now() - started })
            signalReady?.()
            notifyChange()
            break
          } catch (error) {
            const outcome = budget.signal.aborted ? 'cancelled' : 'failed'
            finishProbe(outcome)
            finishSegment?.(outcome)
            if (error instanceof EpisodeLoginRequiredError) {
              loginRequired.add(candidate.source.key)
              break
            }
            const retryable = attempt.signal.aborted ? !preferSourcePriority && options.length === 1 : transientFailure(error)
            if (trial === 0 && !budget.signal.aborted && isDrpy(candidate.source) && retryable) {
              attempt.dispose()
              attempt = deadline(budget.signal, timeout)
              continue
            }
            if (!budget.signal.aborted && !attempt.signal.aborted) this.recordResult(candidate.source.key, false, workId, episode, undefined, undefined, failureKind)
            // A native capability can expire while its first segment is requested. Resolve it
            // once more within this same deadline before cooling the line for later requests.
            if (trial > 0 || attempt.signal.aborted || !needsNativePlugin(candidate.source) || !(error instanceof TransientMediaProbeError)) break
          }
        }
      } finally {
        attempt.dispose()
      }
    }
    // A JS site has one VM. Waiting lines should occupy neither a probe slot
    // nor their own timeout while other sites finish loading their catalogues.
    const pending = preferSourcePriority
      ? [...options].sort((a, b) => b.source.priority - a.source.priority)
      : [...options]
    const busy = new Set<string>()
    const running = new Set<Promise<void>>()
    const runningPriority = new Map<Promise<void>, number>()
    const fillSlots = () => {
      while (running.size < 3 && !budget.signal.aborted) {
        const index = pending.findIndex(option => !busy.has(option.source.key) && !loginRequired.has(option.source.key))
        if (index < 0) break
        const candidate = pending.splice(index, 1)[0]!
        const key = candidate.source.key
        if (isJsPluginSource(candidate.source)) busy.add(key)
        const task = probeCandidate(candidate).finally(() => {
          // Direct files are ready to publish. Avoid starting another visitor
          // session on the same site during the picture-quality grace period.
          if (!ready.some(row => row.source.key === key && row.prepared.format === 'mp4')) busy.delete(key)
          running.delete(task)
          runningPriority.delete(task)
          notifyChange()
        })
        running.add(task)
        runningPriority.set(task, candidate.source.priority)
      }
    }
    const runProbes = async () => {
      const enqueueMatches = (id: string) => {
        if (!onCatalogue || id !== workId || budget.signal.aborted) return
        const updated = this.catalogues.get(id)
        if (updated) pending.push(...onCatalogue(updated))
        fillSlots()
      }
      const unsubscribe = onCatalogue && this.onCatalogueUpdate(enqueueMatches)
      try {
        if (onCatalogue) enqueueMatches(workId)
        else fillSlots()
        while (running.size) {
          await Promise.race(running)
          fillSlots()
        }
      } finally {
        unsubscribe?.()
        notifyChange()
      }
    }
    const probes = runProbes()
    if (preferSourcePriority) void probes.catch(() => {})
    const waitForReady = () => Promise.race([new Promise<void>(resolve => { signalReady = resolve }), probes])
    try {
      if (preferSourcePriority) {
        let lastError: unknown
        let seen = changeVersion
        while (!budget.signal.aborted) {
          checkRoutePool(pool)
          ready.sort((a, b) => b.source.priority - a.source.priority || compareDelivery(b.score, a.score) || a.elapsed - b.elapsed)
          const top = ready[0]
          if (top) {
            const higherPending = pending.some(option => !loginRequired.has(option.source.key) && option.source.priority > top.source.priority)
            const higherRunning = [...runningPriority.values()].some(priority => priority > top.source.priority)
            if (!higherPending && !higherRunning) {
              ready.shift()
              try {
                const playback = await this.publishOption(top.prepared, budget.signal)
                checkRoutePool(pool)
                this.recordResult(top.source.key, true, workId, episode, playback, top.elapsed)
                return playback
              } catch (error) {
                checkRoutePool(pool)
                this.recordResult(top.source.key, false, workId, episode)
                lastError = error
              }
              continue
            }
          }
          if (!running.size && !pending.some(option => !loginRequired.has(option.source.key))) break
          if (changeVersion === seen) await consume(waitChange(seen), budget.signal)
          seen = changeVersion
        }
        checkRoutePool(pool)
        if (lastError) throw lastError
        return undefined
      }
      await consume(waitForReady(), budget.signal)
      if (ready.length && !ready.some(({ score }) => score.picture >= enough && (score.margin ?? 0) >= PLAYBACK_HEADROOM)) {
        const grace = new Promise<void>(resolve => { betterPicture = setTimeout(resolve, STARTUP_PICTURE_WAIT_MS) })
        await consume(Promise.race([grace, probes]), budget.signal)
      }
      let lastError: unknown
      while (ready.length) {
        checkRoutePool(pool)
        ready.sort((a, b) => compareDelivery(b.score, a.score) || a.elapsed - b.elapsed)
        const { source, prepared, elapsed } = ready.shift()!
        try {
          const playback = await this.publishOption(prepared, budget.signal)
          checkRoutePool(pool)
          this.recordResult(source.key, true, workId, episode, playback, elapsed)
          return playback
        } catch (error) {
          checkRoutePool(pool)
          this.recordResult(source.key, false, workId, episode)
          lastError = error
        }
        if (!ready.length) await consume(waitForReady(), budget.signal)
      }
      checkRoutePool(pool)
      if (lastError) throw lastError
      return undefined
    } finally {
      budget.dispose()
      clearTimeout(betterPicture)
    }
  }

  async playback(id: string, episode: number, quality: Quality = '1080P', episodeKey?: string): Promise<Playback> {
    return this.selectEpisode(id, episode, { quality, episodeKey })
  }

  async retryPlayback(id: string, episode: number, quality: Quality = '1080P', failure?: 'probe' | 'stall'): Promise<Playback> {
    return this.selectEpisode(id, episode, { quality, retry: true, userRetry: true, failure })
  }

  async playbackFrom(id: string, episode: number, source: string, quality: Quality = '1080P'): Promise<Playback> {
    return this.selectEpisode(id, episode, { quality, from: source })
  }

  private async selectEpisode(
    id: string, episode: number, options: ResolveOptions,
  ): Promise<Playback> {
    const { selectionId, ...playback } = await this.prepareSwitch(id, episode, options)
    await this.acceptSwitch(id, episode, selectionId, options.episodeKey)
    return playback
  }

  async prepareSwitch(
    id: string,
    episode: number,
    options: ResolveOptions,
  ): Promise<Playback & { selectionId: number }> {
    const [pool, state] = await Promise.all([this.updateSourcePool(), this.loadState()])
    checkRoutePool(pool)
    const selectionId = this.nextSelectionId++
    const finish = beginPlaybackMetric('resolve', { workId: id, episode })
    const key = selectionKey(id, episode, options.episodeKey)
    const preferred = options.automatic ? undefined : this.preferred.get(id)
    const previous = this.selected.get(key)
    if (options.retry && previous && previous.preference === preferred && options.failure) {
      state.health.recordFailure(previous.source, options.failure, id, episode)
    }
    this.pendingSelections.delete(key)
    this.pendingSelections.set(key, { id: selectionId, workId: id, from: options.from, automatic: options.automatic })
    while (this.pendingSelections.size > 512) this.pendingSelections.delete(this.pendingSelections.keys().next().value!)
    try {
      const result = await this.resolveCachedEpisode(id, episode, options, pool, preferred)
      finish('ready', { sourceKey: result.sourceKey, format: result.format })
      checkRoutePool(pool)
      const current = this.pendingSelections.get(key)
      if (current?.id === selectionId) { current.sourceKey = result.sourceKey; current.lineKey = result.lineKey }
      return { ...result, selectionId }
    } catch (error) {
      finish('failed')
      if (this.pendingSelections.get(key)?.id === selectionId) this.pendingSelections.delete(key)
      throw error
    }
  }

  async acceptSwitch(id: string, episode: number, selectionId: number, episodeKey?: string): Promise<boolean> {
    await this.updateSourcePool()
    const key = selectionKey(id, episode, episodeKey)
    const pending = this.pendingSelections.get(key)
    if (pending?.id !== selectionId || !pending.sourceKey) return false
    this.pendingSelections.delete(key)
    if (pending.from || pending.automatic) {
      this.confirmedLines.delete(id)
      if (pending.from) this.preferred.set(id, pending.from, jsonBytes([id, pending.from]))
      else this.preferred.delete(id)
      // A prefetch started before this choice must not publish its old winner later.
      for (const [other, proposal] of this.pendingSelections) {
        if (proposal.workId === id && (proposal.id < selectionId || (!proposal.from && !proposal.automatic))) {
          this.pendingSelections.delete(other)
        }
      }
    }
    const selected = { source: pending.sourceKey, line: pending.lineKey, preference: this.preferred.get(id) }
    this.selected.set(key, selected, jsonBytes([key, selected]))
    return true
  }

  async confirmPlayback(id: string, episode: number, line: string, episodeKey?: string) {
    await this.updateSourcePool()
    if (this.preferred.get(id) || this.selected.get(selectionKey(id, episode, episodeKey))?.line !== line || this.confirmedLines.get(id) === line) return
    this.confirmedLines.set(id, line, jsonBytes([id, line]))
    for (const [key, proposal] of this.pendingSelections) {
      if (proposal.workId === id && !proposal.from && !proposal.automatic) this.pendingSelections.delete(key)
    }
  }

  private resolveCachedEpisode(id: string, episode: number, options: ResolveOptions, pool: RoutePool, preferred?: string): Promise<Playback> {
    const requested = options.from ?? preferred
    const keep = requested || options.automatic || options.userRetry ? undefined
      : options.failure && options.failedCandidates ? this.selected.get(selectionKey(id, episode, options.episodeKey))?.line : this.confirmedLines.get(id)
    const key = JSON.stringify([id, options.episodeKey ?? episode, options.quality, preferred, keep])
    const resolve = () => this.resolveEpisode(id, episode, { ...options, from: requested }, pool, keep)
    const cached = this.playbacks.get(key)
    const cachedSourceCooled = Boolean(cached?.playback.sourceKey && options.tryCooledLast &&
      this.playbackState?.health.rankFor(cached.playback.sourceKey, id).cooled)
    if (options.from || options.automatic || options.retry || options.failedCandidates?.length || cachedSourceCooled) {
      this.playbacks.delete(key)
      this.playbackFlights.delete(key)
      return resolve()
    }
    if (cached && (cached.playlistRevision === undefined || cached.playlistRevision === this.playlistRevision)) {
      // An earlier prefetch may have fallen back before the official catalogue
      // arrived, or while its media was temporarily unavailable.
      const catalogue = this.catalogues.get(id)
      const recheckOfficial = !preferred && !keep && !cached.playback.builtinDrpy && pool.sources.some(isBuiltinDrpy) &&
        (!catalogue || this.optionsForEpisode(catalogue, episode, options.episodeKey).some(opt => isBuiltinDrpy(opt.source)))
      if (!recheckOfficial) return Promise.resolve(cached.playback)
      this.playbacks.delete(key)
    }
    const pending = this.playbackFlights.get(key)
    const manual = Boolean(options.tryCooledLast)
    if (pending && (!manual || pending.manual)) return pending.result
    // A tap can arrive during the next-episode prefetch. Reuse a successful
    // prefetch, but give the new selection its own attempt if that prefetch fails.
    const attempt = pending ? pending.result.catch(error => {
      if (pool.signal.aborted || this.playbackFlights.get(key)?.result !== task) throw error
      return resolve()
    }) : resolve()
    const task: Promise<Playback> = attempt.then(playback => {
      if (this.playbackFlights.get(key)?.result === task && !pool.signal.aborted) {
        const playlistRevision = this.registeredAt.get(playback)
        this.playbacks.set(key, { playback, playlistRevision }, jsonBytes([key, playback]), PLAYBACK_TTL)
      }
      return playback
    }).finally(() => { if (this.playbackFlights.get(key)?.result === task) this.playbackFlights.delete(key) })
    this.playbackFlights.set(key, { result: task, manual })
    return task
  }

  private async resolveEpisode(id: string, episode: number, options: ResolveOptions, pool: RoutePool, keep?: string): Promise<Playback> {
    const resolvedAt = performance.now()
    let catalogue = await this.catalogue(id, pool, options.userRetry)
    checkRoutePool(pool)
    const { from, quality } = options
    // A failed address is excluded below. Other DRPY mirrors still get first refusal.
    const eligibleSource = (source: PlaySource) => options.userRetry || isBuiltinDrpy(source) ||
      !this.playbackState?.health.rankFor(source.key, id).cooled
    while (keep && catalogue.complete && !catalogue.items.some(item => item.source.key === playbackSourceKey(keep))) {
      catalogue = await this.nextCatalogue(id, catalogue, pool.signal)
      checkRoutePool(pool)
    }
    if (!from && !keep && catalogue.builtinDrpy && pool.sources.some(source => isBuiltinDrpy(source) && eligibleSource(source))) {
      const waitUntil = Math.min(catalogue.builtinDrpy.waitUntil, resolvedAt + BUILTIN_DRPY_CATALOGUE_WAIT_MS + BUILTIN_DRPY_PROBE_MS)
      const waitMs = waitUntil - performance.now()
      if (waitMs > 0) {
        const wait = deadline(pool.signal, waitMs)
        try {
          const snapshot = await consume(catalogue.builtinDrpy.ready, wait.signal)
          const latest = this.catalogues.get(id)
          catalogue = latest && latest.items.length >= snapshot.items.length ? latest
            : { ...catalogue, items: snapshot.items, failed: catalogue.failed || snapshot.failed }
        } catch {
          checkRoutePool(pool)
          const latest = this.catalogues.get(id)
          if (latest) catalogue = latest
        } finally {
          wait.dispose()
        }
        checkRoutePool(pool)
      }
    }
    const initialItems = catalogue.items
    const reference = referenceCatalogue(initialItems)
    const numbered = !options.episodeKey && matchesByNumber(reference, episode)
    const episodeKey = options.episodeKey ?? (reference && !numbered ? positionalKeys(reference)[episode - 1] : undefined)
    const forEpisode = (result: CatalogueResult) => this.optionsForEpisode(result, episode, episodeKey, numbered)
      .filter(option => !from || matchesPlaybackLine(option, from))
    const failed = new Set(options.failedCandidates ?? [])
    const tried = new Set<string>()
    // A site can require a session for this episode and still play earlier ones.
    const loginRequired = new Set<string>()
    const probe = !from && getNativeConfigSync().token
    const budget = deadline(pool.signal, startupProbeMs(pool.sources))

    let lastError: unknown
    let result: Catalogue = catalogue
    const tryOptions = async (list: ResolvedOption[], allowCooled = false, limitMs?: number) => {
      const untried = (candidates: ResolvedOption[]) => candidates.filter(opt => !tried.has(opt.candidateId) && !loginRequired.has(opt.source.key) &&
        !failed.has(opt.candidateId) &&
        (from || allowCooled || eligibleSource(opt.source)))
      const eligible = untried(list)
      if (!eligible.length) return
      const priority = !from && !allowCooled ? eligible.filter(opt => isBuiltinDrpy(opt.source)) : []
      if (probe) {
        const runProbe = async (candidates: ResolvedOption[], preferSourcePriority = false, budgetMs?: number) => {
          if (!candidates.length) return
          for (const opt of candidates) tried.add(opt.candidateId)
          const onCatalogue = result.complete && !preferSourcePriority && !allowCooled ? (updated: Catalogue) => {
            const added = untried(forEpisode(updated))
            for (const opt of added) tried.add(opt.candidateId)
            return added
          } : undefined
          try {
            return await this.probeStartup(candidates, quality, pool, budget.signal, id, episode, loginRequired, onCatalogue,
              { preferSourcePriority, budgetMs: budgetMs ?? limitMs })
          } catch (error) {
            checkRoutePool(pool)
            if (!budget.signal.aborted) lastError = error
          }
        }
        if (priority.length) {
          const found = await runProbe(priority, true, BUILTIN_DRPY_PROBE_MS)
          if (found) return found
        }
        const rest = untried(list)
        if (!rest.length) return
        return await runProbe(rest)
      }
      priority.sort((a, b) => b.source.priority - a.source.priority)
      const ordered = priority.length
        ? [...priority, ...eligible.filter(opt => !priority.includes(opt))]
        : eligible
      for (const opt of ordered) {
        if (budget.signal.aborted) break
        if (loginRequired.has(opt.source.key)) continue
        tried.add(opt.candidateId)
        const attempt = deadline(budget.signal, candidateProbeMs(opt.source))
        const started = performance.now()
        try {
          const prepared = await this.prepareOption(opt, quality, pool, attempt.signal)
          const playback = await this.publishOption(prepared, attempt.signal)
          checkRoutePool(pool)
          this.recordResult(opt.source.key, true, id, episode, playback, performance.now() - started)
          return playback
        } catch (error) {
          checkRoutePool(pool)
          if (error instanceof EpisodeLoginRequiredError) {
            loginRequired.add(opt.source.key)
            continue
          }
          if (!attempt.signal.aborted) {
            this.recordResult(opt.source.key, false, id, episode)
            lastError = error
          }
        } finally {
          attempt.dispose()
        }
      }
    }

    try {
      let list = forEpisode(result)
      if (keep) {
        const preferred = list.filter(option => matchesPlaybackLine(option, keep))
        const sameLine = await tryOptions(preferred, true, preferred.length < list.length ? BUILTIN_DRPY_PROBE_MS : undefined)
        if (sameLine) return sameLine
      }
      const early = await tryOptions(list)
      if (early) return early
      while (result.complete && !budget.signal.aborted) {
        const previous = result
        result = await this.nextCatalogue(id, result, budget.signal)
        checkRoutePool(pool)
        if (result.items !== previous.items) {
          list = forEpisode(result)
          const late = await tryOptions(list)
          if (late) return late
        }
      }
      // A failed player address does not rule out the provider's other mirrors.
      // Recovery reaches untried cooled addresses after the healthier alternatives.
      if (!budget.signal.aborted) {
        const recovering = failed.size > 0 || (options.failure !== undefined && options.failedCandidates !== undefined)
        const fallback = recovering || options.tryCooledLast ? list : list.filter(option => isDrpy(option.source))
        const recovered = await tryOptions(fallback, true)
        if (recovered) return recovered
      }
      checkRoutePool(pool)
      if (!tried.size) {
        if (list.length) throw new Error(extra.linesExhausted)
        if (from && !this.optionsForEpisode(result, episode, episodeKey, numbered).some(option => matchesPlaybackLine(option, from))) {
          throw new Error(extra.noEpisode)
        }
        if (result.catalogueError && (!from || !pool.sources.some(source => source.key === playbackSourceKey(from)))) throw result.catalogueError
        throw new Error(result.failed || !result.items.length ? extra.sourceUnavailable : extra.noEpisode)
      }
      if (loginRequired.size) throw new EpisodeLoginRequiredError()
      if (!from && tried.size && pool.sources.some(needsNativePlugin)) {
        throw new Error('TVBox 插件尚未返回可播放的媒体，请稍后重试')
      }
      throw lastError instanceof Error ? lastError : new Error(extra.sourceUnavailable)
    } catch (error) {
      checkRoutePool(pool)
      if (budget.signal.aborted) {
        throw new Error(pool.sources.some(needsNativePlugin) ? 'TVBox 插件响应超时，请稍后重试' : extra.sourceUnavailable)
      }
      throw error
    } finally {
      budget.dispose()
    }
  }

  async align(input: AlignInput): Promise<AlignmentResult> {
    const state = await this.loadState(), rules = await this.playbackRules()
    const result = align({ ...input, history: state.health.durationHistory(input.workId, input.episode,
      input.from.sourceKey, input.to.sourceKey) }, { config: rules.alignment, offsets: state.offsets })
    if (result.layer === 'rejected') state.health.recordFailure(input.to.sourceKey, 'alignment', input.workId, input.episode)
    if (result.verified) {
      if (input.from.duration !== undefined) state.health.observeDuration(input.workId, input.episode, input.from.sourceKey, input.from.duration)
      if (input.to.duration !== undefined) state.health.observeDuration(input.workId, input.episode, input.to.sourceKey, input.to.duration)
    }
    return result
  }

  async health(workId?: string): Promise<SourceHealthSnapshot> {
    return (await this.loadState()).health.snapshot(workId)
  }

  async observe(sourceKey: string, playSeconds: number, stallSeconds: number): Promise<void> {
    if (!this.closed) (await this.loadState()).health.updateLive(sourceKey, { playSeconds, stallSeconds })
  }

  async flush(): Promise<void> { await this.stateFlight?.then(state => state.flush()) }

  releaseMemory(): void {
    this.clearCatalogues()
    this.selected.clear()
    this.confirmedLines.clear()
    this.preferred.clear()
    this.spiders?.releaseMemory?.()
  }

  async close(): Promise<void> {
    this.closed = true
    await this.stateFlight?.then(state => state.close())
    this.spiders?.dispose?.()
  }
}
