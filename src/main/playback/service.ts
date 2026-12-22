import { createHash } from 'node:crypto'
import type { MediaItem, Playback, Quality } from '../../contract/types'
import type { Availability, PlaySources } from '../../shared/api'
import { episodeToPlay } from '../../contract/rules'
import { getText, openPublic, readLimited, unreachableHere, WorkLimiter } from './network'
import { byteRangeChunks, MediaProxy } from './proxy'
import { clearHead, pictureOf } from './picture'
import { isMp4Head } from './media-head'
import { filterPlaylist } from './filter'
import { hlsDuration, mp4Duration } from './duration'
import {
  classifySourceType, hasEpisodeNumber, matchedLines, matchRecord, parseLines, runOf, titleKey, workTerms,
  type Episode, type Line, type PlaySource, type RawVod, type SourceRules, type WorkHints,
} from '../../shared/playback-rules'
import { EMPTY_SOURCE_RULES } from '../../shared/source-rules'
import { extra } from '../../copy.extra'
import { compareDelivery, compareSourceOrder, playbackMargin, PLAYBACK_HEADROOM, type DeliveryScore, type SourceOrderScore } from './delivery'
import { compareHealthRank } from '../health/rank'
import { hlsChapters } from '../../shared/playback-chapters'
import { hlsAttributes, hlsRangeOffset, requiredAudioPlaylist } from '../../shared/hls'
import { mp4Chapters } from './chapters'
import type { SourceHealthStore } from '../health/store'
import { customLines, needsCustomDetail, readCustomCatalogue, readCustomDetail, resolveCustomEpisode } from '../../shared/custom-catalogue'
import { headersForTarget } from '../../shared/custom-route-address'
import { checkRoutePool, customMediaScope, enabledSources, isCustomSource, type RoutePool } from '../../shared/custom-routes'
import { isBuiltinDrpy, isDrpy } from '../../shared/drpy-manifest'
import type { PlaybackRouteSource } from '../../shared/playback-routes'
import { readRoute } from './custom-routes'
import { drpyCatalogueError, EpisodeLoginRequiredError, JS_PLUGIN_CATALOGUE_TIMEOUT_MS, type LocalSpiders } from '../../shared/local-spiders'
import { beginPlaybackMetric } from '../../shared/playback-metrics'
import { episodeCatalogueNumbers, episodeCatalogueReference } from '../../shared/episode-catalogue'
import { matchesPlaybackLine, playbackLineKey, playbackSourceChoices, playbackSourceKey } from '../../shared/playback-sources'

export {
  classifySourceType, episodeRange, matchesItem, matchRecord, normalizedTitle, parseLines, runOf, searchTerms, titleKey, workTerms,
  type Episode, type EpisodeRange, type Line, type RecordMatch, type TitleKey, type WorkHints,
} from '../../shared/playback-rules'

interface Candidate {
  source: PlaySource; rules: SourceRules; vodId: string; lines: Line[]; dubbed: boolean
  /** Identified on weaker evidence than title, year and category together. */
  weak: boolean
  categoryFallback?: boolean
  metadataMissing?: boolean
  /** Set when the record is the whole serial: how many episodes of it are this work. */
  run?: number
}
interface Cached<T> { value: T; expires: number }
interface CatalogueResult { items: Candidate[]; catalogueError?: Error }
interface Catalogue extends CatalogueResult {
  complete?: Promise<CatalogueResult>
  official?: { ready: Promise<void>; waitUntil: number }
  waitForUpdate?: () => Promise<void>
}
/** An episode reached on a source: see `probe`. */
interface Reached { playback: Playback; whole: Promise<void>; shown?: Quality; margin(): number | undefined; /** Bytes of the first segment so far. */ received(): number }
/** How long a source has to answer with the first bytes of an episode. */
const REACH_MS = 10_000
/** How long the first segment may take in all; it keeps downloading for the player after the choice. */
const FIRST_SEGMENT_MS = 25_000
/**
 * How long the first source to answer is held back for one that delivers a whole first segment.
 * The first bytes say a source is up; a whole segment says it is fast enough to watch.
 */
const FIRST_SEGMENT_GRACE_MS = 3_000
/**
 * How long a source whose picture is smaller than asked for is held back, once its first
 * segment is in, for one that shows a better picture. Sources differ by work: the one that is
 * 1080p for most titles carries a cinema recording of another (measured 2026-11-17).
 */
const BETTER_PICTURE_MS = 1_500
/**
 * How long a source holds one of the three places without delivering its first segment. A
 * segment is a megabyte or two: from a provider that suits the viewer's network it is in within
 * a second (measured 2026-11-17 from mainland China: 0.3 to 1.9 s).
 */
const TURN_MS = 2_500
/** How many sources may be downloading a first segment at once, the slow ones included. */
const LIVE_MAX = 8
/** How long a source that failed or was slow is asked after the others. */
const SET_BACK_MS = 10 * 60_000
/** How much of a first segment is read looking for the size of its picture; it sat in the first kilobyte of every one captured. */
const PICTURE_BYTES = 64 * 1024
/** How long a choice of source for an episode is reused: the detail page and the previous episode ask ahead. */
const RESOLVED_MS = 3 * 60_000
/** Failures that say nothing about the source carrying the episode: worth one more attempt. */
const TRANSIENT = /网络请求失败|请求已取消|请求超时|片源响应超时|（(?:HTTP )?(?:408|429|5\d\d)）|媒体分片不完整|媒体分片为空|timed out|timeout|connection reset/i
/** How long a source may keep failing before a search stops waiting on it for a verdict. */
const SOURCE_GONE_AFTER = 2 * 60000
// Leave capacity for the last fallback source even when several catalogues are slow.
const CATALOGUE_CONCURRENCY = 12
const SEARCH_GRACE_MS = 1_200
const CONFIRMED_CATALOGUE_GRACE_MS = 300
const OFFICIAL_CATALOGUE_WAIT_MS = 9_000
const catalogueLifetime = ({ items, catalogueError }: CatalogueResult) => catalogueError ? 5_000 : items.length ? 5 * 60_000 : 20_000

interface ResolveOptions {
  automatic?: boolean
  episodeKey?: string
  userRetry?: boolean
  tryCooledLast?: boolean
  /** Line addresses the player has already handed to its decoder and seen fail for this episode. */
  failedCandidates?: readonly string[]
}

interface ServiceOptions {
  proxy: MediaProxy
  rules?: SourceRules
  loadDefaultRules?: () => Promise<SourceRules>
  requeryDelayMs?: number
  searchGraceMs?: number
  searchTimeoutMs?: number
  firstSegmentGraceMs?: number
  betterPictureMs?: number
  turnMs?: number
  onSourceFailure?: (source: string, reason: string, ms: number) => void
  onCatalogueUpdate?: (id: string) => void
  health?: SourceHealthStore
  routes?: PlaybackRouteSource
  spiders?: LocalSpiders
}

const COUNTER = /^(?:第)?\d{1,4}(?:集|期|话|回)?$|^(?:EP|E)\d+$/i
/**
 * Episode number → entry. Titles are trusted as numbers only when every entry is
 * numbered, unique and in a plausible range; dated variety issues ("20241019"),
 * mixed lists and unnamed entries are addressed by position instead.
 * `titled` marks a positional list whose every entry has a name of its own (dated issues,
 * named parts): such a list says what each position is. One that mixes counters with other
 * entries ("第12集", "特别篇01") is only an order.
 */
const numberingCache = new WeakMap<Line, { byNumber: Map<number, Episode>; numeric: boolean; titled: boolean; count: number }>()
export function numbering(line: Line) {
  const cached = numberingCache.get(line)
  if (cached) return cached
  const numbers = line.episodes.map(e => e.number)
  const numeric = line.episodes.every(e => hasEpisodeNumber(e, numbers.length)) && new Set(numbers).size === numbers.length
  const byNumber = new Map(line.episodes.map((episode, index) => [numeric ? episode.number! : index + 1, episode]))
  const titles = line.episodes.map(e => e.title)
  const titled = !numeric && new Set(titles).size === titles.length && titles.every(title => title && !COUNTER.test(title))
  const result = { byNumber, numeric, titled, count: Math.max(0, ...byNumber.keys()) }
  numberingCache.set(line, result)
  return result
}

interface Issue { date?: string; rest: string }
const issueCache = new WeakMap<Line, Issue[]>()
/** What an issue of a show is called once the decoration is off: "第20251025期上" and "20251025(上)" are both 20251025 + 上. */
export function issueKey(title: string): Issue {
  const bare = title.replace(/[\s()（）[\]【】\-_.·:：]/g, '')
  const date = /(?:^|\D)(20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))(?!\d)/.exec(bare)?.[1]
  return date ? { date, rest: bare.replace(date, '').replace(/^第?期/, '') } : { rest: bare }
}
function issues(line: Line): Issue[] {
  let known = issueCache.get(line)
  if (!known) { known = line.episodes.map(episode => issueKey(episode.title)); issueCache.set(line, known) }
  return known
}

const keyCache = new WeakMap<Line, string[]>()
export function positionalKeys(line: Line): string[] {
  const cached = keyCache.get(line)
  if (cached) return cached
  const labels = issues(line).map(({ date, rest }) => date || rest ? (date ?? '') + ':' + rest : '')
  const seen = new Set<string>(), duplicates = new Set<string>()
  for (const label of labels) { if (seen.has(label)) duplicates.add(label); seen.add(label) }
  const keys = line.episodes.map((entry, index) => {
    const label = labels[index]
    const identity = label && !duplicates.has(label) ? 'title:' + label : 'media:' + entry.url
    return createHash('sha256').update(identity).digest('hex')
  })
  keyCache.set(line, keys)
  return keys
}
/**
 * The entry of another positional line that is the same issue as `wanted` of the reference line.
 * Sources spell issues differently and list them in different orders, so position says nothing.
 * Two entries are the same issue only when what identifies them occurs once in each list:
 * the same date and name; the same date where one name contains the other ("送机篇", "送机篇第1期",
 * or no name at all); or the same name where only one of the lists dates its issues.
 * Anything ambiguous is no match: playing another issue is worse than trying one source fewer.
 */
export function sameIssue(wanted: Episode, reference: Line, other: Line): Episode | undefined {
  const index = reference.episodes.indexOf(wanted)
  if (index < 0) return undefined
  const mine = issues(reference), theirs = issues(other), key = mine[index]!
  const once = (list: Issue[], test: (issue: Issue) => boolean) => { const hits = list.flatMap((issue, at) => test(issue) ? [at] : []); return hits.length === 1 ? hits[0] : undefined }
  const pair = (test: (issue: Issue) => boolean) => once(mine, test) === index ? once(theirs, test) : undefined
  const named = key.rest.length >= 2
  let hit: number | undefined
  if (key.date || named) hit = pair(issue => issue.date === key.date && issue.rest === key.rest)
  if (hit === undefined && key.date) {
    hit = pair(issue => issue.date === key.date)
    if (hit !== undefined && !(theirs[hit]!.rest.includes(key.rest) || key.rest.includes(theirs[hit]!.rest))) hit = undefined
  }
  if (hit === undefined && named) {
    hit = pair(issue => issue.rest === key.rest)
    if (hit !== undefined && theirs[hit]!.date && key.date) hit = undefined
  }
  return hit === undefined ? undefined : other.episodes[hit]
}

const qualityFor = (width: number, height: number): Quality | undefined => width >= 3800 || height >= 2100 ? '4K' : width >= 1900 || height >= 1000 ? '1080P' : width >= 1200 || height >= 700 ? '720P' : width >= 600 || height >= 400 ? '480P' : undefined
const qualityRank: Record<Quality, number> = { '4K': 4, '1080P': 3, '720P': 2, '480P': 1 }

export function manifestVariants(text: string, base: URL): Array<{ url: string; quality?: Quality; bandwidth: number; audioGroup?: string }> {
  const lines = text.split(/\r?\n/).map(l => l.trim())
  return lines.flatMap((line, index) => {
    if (!line.startsWith('#EXT-X-STREAM-INF:') || !lines[index + 1] || lines[index + 1]!.startsWith('#')) return []
    let url: URL
    try { url = new URL(lines[index + 1]!, base) } catch { return [] }
    if (!['http:', 'https:'].includes(url.protocol)) return []
    const size = /RESOLUTION=(\d+)x(\d+)/.exec(line)
    const audioGroup = hlsAttributes(line).get('AUDIO')
    return [{ url: url.href, quality: size ? qualityFor(Number(size[1]), Number(size[2])) : undefined,
      bandwidth: Number(/(?:^|[,:])BANDWIDTH=(\d+)/.exec(line)?.[1] ?? 0), audioGroup }]
  })
}

/**
 * The line every episode number refers to: the most complete one, best-ranked source first.
 * A list that is only an order (episodes with specials mixed in) counts its extras as episodes,
 * so it is the reference only when no line says which entry is which.
 */
export function referenceLine(lines: Line[]): Line | undefined {
  const reliable = lines.filter(line => numbering(line).numeric || numbering(line).titled)
  return (reliable.length ? reliable : lines).reduce<Line | undefined>((best, line) => !best || numbering(line).count > numbering(best).count ? line : best, undefined)
}

/** For the main-process log only: an error with the system error behind it. */
const reason = (error: unknown) => error instanceof Error ? [error.message, (error.cause as NodeJS.ErrnoException | undefined)?.code ?? (error.cause as Error | undefined)?.message].filter(Boolean).join(' / ') : String(error)

export class PlaybackService {
  private readonly cache = new Map<string, Cached<Catalogue>>()
  private readonly inflight = new Map<string, Promise<Catalogue>>()
  // A large imported pool must leave room for built-in requests when their manifest arrives.
  private readonly limiter = new WorkLimiter(CATALOGUE_CONCURRENCY)
  private readonly customLimiter = new WorkLimiter(CATALOGUE_CONCURRENCY)
  private readonly resolved = new Map<string, Cached<Promise<Playback>>>()
  /** Sources whose last request failed: how often in a row, since when, and until when they are left alone. */
  private readonly failures = new Map<string, { count: number; until: number; since: number }>()
  private readonly selected = new Map<string, string>()
  private readonly selectedLines = new Map<string, string>()
  private readonly confirmedLines = new Map<string, string>()
  /** Work → the source its viewer asked for; the next episodes start there too. */
  private readonly preferred = new Map<string, string>()
  private readonly preferenceRevisions = new Map<string, number>()
  private readonly manualIntents = new Map<string, number>()
  private readonly selectionIntents = new Map<string, { intent: number; key: string }>()
  private readonly proposals = new Map<string, { id: number; accept: () => boolean }>()
  private revisionClock = 0
  /** Work → the last source that won; used only to break a tie in the next episode's race. */
  private readonly winners = new Map<string, string>()
  /** Work + source → until when it is asked after the others: it failed or was slow for this work. */
  private readonly behind = new Map<string, number>()
  private sourcePool?: RoutePool
  constructor(private readonly options: ServiceOptions) {}

  private async loadDefaultRules(): Promise<SourceRules> {
    return this.options.loadDefaultRules?.() ?? this.options.rules ?? EMPTY_SOURCE_RULES
  }

  refreshDefaultCatalogues() {
    this.cache.clear()
    this.inflight.clear()
    this.resolved.clear()
  }

  async builtInSources(): Promise<string[]> {
    return enabledSources((await this.loadDefaultRules()).sources).map(source => source.name)
  }

  private async updateSourcePool() {
    if (!this.options.routes) return undefined
    const pool = await this.options.routes.pool()
    checkRoutePool(pool)
    if (pool.signal === this.sourcePool?.signal) return this.sourcePool
    this.sourcePool = pool
    for (const cache of [this.cache, this.inflight, this.resolved, this.selected, this.selectedLines, this.confirmedLines, this.winners, this.preferred, this.proposals,
      this.selectionIntents, this.preferenceRevisions, this.manualIntents, this.failures, this.behind]) cache.clear()
    return pool
  }

  private primary(candidates: Candidate[]): Line | undefined {
    return episodeCatalogueReference(candidates)
  }

  private keyAt(candidates: Candidate[], episode: number, single: boolean): string | undefined {
    const line = !single && this.primary(candidates)
    return line && !numbering(line).numeric ? positionalKeys(line)[episode - 1] : undefined
  }

  private workKey(item: MediaItem, hints: WorkHints): string {
    return [item.id, item.title, item.year ?? '', item.type, item.region ?? '', hints.single ?? '', hints.totalEpisodes ?? '', ...(hints.aliases ?? [])].join('|')
  }

  private forgetPrepared(work: string) {
    for (const key of this.resolved.keys()) if (key.startsWith(work + '|')) this.resolved.delete(key)
  }

  private revision(work: string): number {
    const value = this.preferenceRevisions.get(work) ?? ++this.revisionClock
    this.preferenceRevisions.delete(work)
    this.preferenceRevisions.set(work, value)
    this.trimRevisions()
    return value
  }

  private trimRevisions() {
    while (this.preferenceRevisions.size > 512) {
      const old = this.preferenceRevisions.keys().next().value!
      this.preferenceRevisions.delete(old); this.manualIntents.delete(old); this.forgetPrepared(old)
    }
  }

  private prefer(work: string, source?: string) {
    this.confirmedLines.delete(work)
    if (source && !this.preferred.has(work) && this.preferred.size >= 256) {
      const old = this.preferred.keys().next().value!
      this.preferred.delete(old); this.preferenceRevisions.set(old, ++this.revisionClock); this.forgetPrepared(old)
    }
    if (source) this.preferred.set(work, source)
    else this.preferred.delete(work)
    this.preferenceRevisions.set(work, ++this.revisionClock)
    this.trimRevisions()
    this.forgetPrepared(work)
    for (const key of this.selected.keys()) if (key.startsWith(work + ':')) this.selected.delete(key)
    for (const key of this.selectedLines.keys()) if (key.startsWith(work + ':')) this.selectedLines.delete(key)
  }

  async availability(item: MediaItem, hints: WorkHints = {}, preferredEpisode?: number, episodeKey?: string): Promise<Availability> {
    const pool = await this.updateSourcePool()
    const single = hints.single ?? item.type === 'movie'
    const catalogue = await this.candidates(item, hints, pool)
    checkRoutePool(pool)
    const availabilityOf = (entries: Candidate[], pending: boolean) =>
      entries.length ? this.catalogueAvailability(entries, single, hints.totalEpisodes, pending) : {}
    let available = availabilityOf(catalogue.items, Boolean(catalogue.complete))
    const incomplete = () => episodeKey ? !available.episodeKeys?.includes(episodeKey)
      : preferredEpisode !== undefined ? episodeToPlay(available, preferredEpisode) !== preferredEpisode
      : !single && !available.episodes && !available.episodeTitles?.length && !available.episodeKeys?.length
    while (catalogue.waitForUpdate && incomplete()) {
      await catalogue.waitForUpdate()
      checkRoutePool(pool)
      available = availabilityOf(catalogue.items, Boolean(catalogue.complete))
    }
    if (!catalogue.items.length) throw catalogue.catalogueError ?? new Error(extra.sourceUnavailable)
    if (catalogue.catalogueError && (preferredEpisode !== undefined || episodeKey !== undefined) &&
      !this.episodeAttempts(catalogue.items, preferredEpisode ?? 1, single, episodeKey).length) throw catalogue.catalogueError
    return available
  }

  private catalogueAvailability(candidates: Candidate[], single: boolean, totalEpisodes?: number, pending = false): Availability {
    const line = this.primary(candidates)
    if (!line) throw new Error(extra.sourceUnavailable)
    const plan = numbering(line)
    if (single) return {}
    if (!plan.numeric) return { episodeKeys: positionalKeys(line), ...(plan.count > 0 ? { episodes: plan.count } : {}), ...(plan.titled ? { episodeTitles: line.episodes.map(e => e.title) } : {}) }
    const numbers = episodeCatalogueNumbers(candidates, totalEpisodes, pending)
    const count = Math.max(0, ...numbers)
    return { episodes: count || undefined, ...(numbers.length < count ? { episodeNumbers: numbers } : {}) }
  }

  /**
   * A playable address for an episode. The choice is reused for a few minutes, so asking ahead
   * (the detail page, the episode before) makes pressing play immediate; `retry` always chooses
   * anew, and so does `from`, which names the one source the viewer asked for.
   */
  async resolve(item: MediaItem, episode: number, quality?: Quality, retry = false, hints: WorkHints = {}, from?: string, retryFailure?: 'probe' | 'stall', propose = false, options: ResolveOptions = {}): Promise<Playback> {
    const pool = await this.updateSourcePool()
    checkRoutePool(pool)
    if (!Number.isInteger(episode) || episode < 1 || episode > 10000) throw new Error('集数无效')
    const revision = this.revision(item.id)
    const intent = from || options.automatic ? ++this.revisionClock : undefined
    if (intent !== undefined) this.manualIntents.set(item.id, intent)
    const work = this.workKey(item, hints)
    const single = hints.single ?? item.type === 'movie'
    const catalogue = this.cache.get(work)
    if (options.userRetry && catalogue?.value.catalogueError && !catalogue.value.items.length) this.cache.delete(work)
    const fresh = catalogue && catalogue.expires > Date.now()
    const identity = options.episodeKey ?? episode
    const cacheIdentity = options.episodeKey ?? (fresh ? this.keyAt(catalogue.value.items, episode, single) : undefined) ?? episode
    const key = [work, cacheIdentity, quality ?? '', revision].join('|')
    const selectionKey = item.id + ':' + identity
    const known = this.resolved.get(key)
    if ((single || options.episodeKey || fresh) && !propose && !retry && intent === undefined && known && known.expires > Date.now() && this.selectionIntents.get(selectionKey)?.key === key) {
      const selected = this.selected.get(selectionKey)
      const recheckOfficial = selected && catalogue && !this.preferred.has(item.id) && !this.confirmedLines.has(item.id) &&
        pool?.sources.some(isBuiltinDrpy) && !pool.sources.some(source => source.key === selected && isBuiltinDrpy(source)) &&
        this.episodeAttempts(catalogue.value.items, episode, single, options.episodeKey).some(({ source }) => isBuiltinDrpy(source))
      if (!recheckOfficial && (!selected || !this.options.health?.rankFor(selected, item.id).cooled)) {
        const result = await known.value
        checkRoutePool(pool)
        return result
      }
    }
    const selectionIntent = ++this.revisionClock
    this.proposals.delete(selectionKey)
    this.selectionIntents.delete(selectionKey)
    this.selectionIntents.set(selectionKey, { intent: selectionIntent, key })
    while (this.selectionIntents.size > 512) this.selectionIntents.delete(this.selectionIntents.keys().next().value!)
    const isCurrent = () => !pool?.signal.aborted && this.selectionIntents.get(selectionKey)?.intent === selectionIntent &&
      (intent !== undefined ? this.manualIntents.get(item.id) === intent : this.preferenceRevisions.get(item.id) === revision)
    const select = (candidate: Playback) => {
      if (intent !== undefined) this.prefer(item.id, from)
      this.select(item.id, identity, candidate.sourceKey!, candidate.lineKey)
    }
    const task = this.choose(item, episode, quality, retry, hints, from, retryFailure, isCurrent, options, pool)
      .then(result => { checkRoutePool(pool); return result }, error => { checkRoutePool(pool); throw error })
    if (propose) {
      const candidate = await task
      if (isCurrent()) {
        if (this.proposals.size >= 512) this.proposals.delete(this.proposals.keys().next().value!)
        this.proposals.set(selectionKey, { id: selectionIntent, accept: () => {
          if (!isCurrent()) return false
          select(candidate)
          const current = [work, cacheIdentity, quality ?? '', this.revision(item.id)].join('|')
          this.cachePlayback(current, task)
          this.selectionIntents.set(selectionKey, { intent: selectionIntent, key: current })
          return true
        } })
      }
      return { ...candidate, selectionId: selectionIntent }
    }
    const chosen = task.then(candidate => {
      if (isCurrent()) select(candidate)
      return candidate
    })
    this.cachePlayback(key, chosen)
    if (intent !== undefined) void chosen.then(() => {
      if (!isCurrent() || this.preferred.get(item.id) !== from) return
      const current = [work, cacheIdentity, quality ?? '', this.revision(item.id)].join('|')
      this.cachePlayback(current, chosen)
      this.selectionIntents.set(selectionKey, { intent: selectionIntent, key: current })
    }, () => {})
    chosen.catch(() => { if (this.resolved.get(key)?.value === chosen) this.resolved.delete(key) })
    return chosen
  }

  acceptSwitch(work: string, episode: number, id: number, episodeKey?: string): boolean {
    const key = work + ':' + (episodeKey ?? episode)
    const proposal = this.proposals.get(key)
    if (proposal?.id !== id) return false
    this.proposals.delete(key)
    return proposal.accept()
  }

  confirmPlayback(work: string, episode: number, line: string, episodeKey?: string) {
    if (this.preferred.has(work) || this.selectedLines.get(work + ':' + (episodeKey ?? episode)) !== line || this.confirmedLines.get(work) === line) return
    if (this.confirmedLines.size >= 256) this.confirmedLines.delete(this.confirmedLines.keys().next().value!)
    this.confirmedLines.set(work, line)
    // Discard any prefetch that picked a different line before the first decoded frame.
    this.preferenceRevisions.set(work, ++this.revisionClock)
    this.trimRevisions()
    this.forgetPrepared(work)
  }

  private select(work: string, episode: number | string, source: string, line?: string) {
    if (this.selected.size > 512) this.selected.delete(this.selected.keys().next().value!)
    this.selected.set(work + ':' + episode, source)
    if (this.selectedLines.size > 512) this.selectedLines.delete(this.selectedLines.keys().next().value!)
    if (line) this.selectedLines.set(work + ':' + episode, line)
    else this.selectedLines.delete(work + ':' + episode)
    if (this.winners.size > 256) this.winners.delete(this.winners.keys().next().value!)
    this.winners.set(work, source)
  }

  private cachePlayback(key: string, task: Promise<Playback>) {
    this.resolved.delete(key)
    if (this.resolved.size >= 64) this.resolved.delete(this.resolved.keys().next().value!)
    this.resolved.set(key, { value: task, expires: Date.now() + RESOLVED_MS })
  }

  /** The sources that carry an episode, best first, and the one it is playing from. */
  async sources(item: MediaItem, episode: number, hints: WorkHints = {}, episodeKey?: string): Promise<PlaySources> {
    const pool = await this.updateSourcePool()
    const single = hints.single ?? item.type === 'movie'
    const result = await this.candidates(item, hints, pool)
    let attempts = this.episodeAttempts(result.items, episode, single, episodeKey)
    while (!attempts.length && result.waitForUpdate) {
      await result.waitForUpdate()
      checkRoutePool(pool)
      attempts = this.episodeAttempts(result.items, episode, single, episodeKey)
    }
    checkRoutePool(pool)
    if (!attempts.length && this.preferred.has(item.id)) return { list: [], manual: true }
    if (!attempts.length) throw result.catalogueError ?? new Error(extra.noEpisode)
    const key = episodeKey ?? this.keyAt(result.items, episode, single)
    const current = (key ? this.selected.get(item.id + ':' + key) : undefined) ?? this.selected.get(item.id + ':' + episode)
    const currentLine = (key ? this.selectedLines.get(item.id + ':' + key) : undefined) ?? this.selectedLines.get(item.id + ':' + episode)
    const choices = playbackSourceChoices(attempts, current, currentLine)
    return this.preferred.has(item.id) ? { ...choices, manual: true } : choices
  }

  private episodeAttempts(candidates: Candidate[], episode: number, single: boolean, episodeKey?: string) {
    let primary = this.primary(candidates)
    if (episodeKey) {
      const carries = (line: Line) => !numbering(line).numeric && positionalKeys(line).includes(episodeKey)
      if (!primary || !carries(primary)) primary = candidates.flatMap(c => c.lines).find(carries)
      if (!primary) return []
      episode = positionalKeys(primary).indexOf(episodeKey) + 1
    }
    const plan = primary && numbering(primary)
    const wanted = plan?.byNumber.get(episode)
    return candidates.flatMap(c => c.lines.flatMap(line => {
      const other = numbering(line)
      // A film is its first entry on any line. Otherwise numbered lines agree by number, and a
      // positional line is only interchangeable where it lists the same issue (see sameIssue).
      let target: Episode | undefined
      if (single) target = episode === 1 ? line.episodes[0] : undefined
      else if (plan?.numeric) target = other.numeric ? other.byNumber.get(episode) : undefined
      else if (line === primary) target = wanted
      else if (primary && wanted && !other.numeric) {
        const key = episodeKey ?? positionalKeys(primary)[episode - 1]!
        const index = positionalKeys(line).indexOf(key)
        target = index >= 0 ? line.episodes[index] : sameIssue(wanted, primary, line)
      }
      if (!target) return []
      // A stable identity for one line address: mirrors of the same source list the same
      // episode under different addresses, and each has to be tried on its own.
      const candidateId = createHash('sha256').update(c.source.key + '\n' + target.url +
        (target.routePlay ? '\n' + target.routePlay.flag : '')).digest('hex')
      return [{ ...c, line, lineName: line.name, target, candidateId }]
    }))
  }

  private async choose(item: MediaItem, episode: number, quality: Quality | undefined, retry: boolean, hints: WorkHints, from: string | undefined, retryFailure: 'probe' | 'stall' | undefined, isCurrent: () => boolean, options: ResolveOptions, pool?: RoutePool): Promise<Playback> {
    const selectionKey = item.id + ':' + (options.episodeKey ?? episode)
    const previous = this.selected.get(selectionKey)
    // The player asks again when what it was given did not play.
    if (retry && previous) {
      this.setBack(item.id, previous)
      if (retryFailure) this.options.health?.recordFailure(previous, retryFailure, item.id, episode)
    }
    const back = (key: string) => Number((this.behind.get(this.behindKey(item.id, key)) ?? 0) > Date.now())
    const winner = this.winners.get(item.id)
    const single = hints.single ?? item.type === 'movie'
    const asked = options.automatic ? undefined : from ?? this.preferred.get(item.id)
    const keep = asked || options.automatic || options.userRetry ? undefined
      : retryFailure && options.failedCandidates ? this.selectedLines.get(selectionKey) : this.confirmedLines.get(item.id)
    const result = await this.candidates(item, hints, pool)
    if (!asked && !keep && result.official) {
      await this.waitForOfficial(result.official, pool)
      checkRoutePool(pool)
    }
    let episodeKey = options.episodeKey ?? this.keyAt(result.items, episode, single)
    let candidates = this.episodeAttempts(result.items, episode, single, episodeKey)
    while (result.waitForUpdate && (!candidates.length || asked && !candidates.some(attempt => matchesPlaybackLine(attempt, asked)) ||
      keep && !result.items.some(item => item.source.key === playbackSourceKey(keep)))) {
      await result.waitForUpdate()
      checkRoutePool(pool)
      episodeKey = options.episodeKey ?? this.keyAt(result.items, episode, single)
      candidates = this.episodeAttempts(result.items, episode, single, episodeKey)
    }
    let examined = result.items
    checkRoutePool(pool)
    if (!candidates.length) throw result.catalogueError ?? new Error(extra.noEpisode)
    const healthRanks = new Map(candidates.map(attempt => [
      attempt,
      this.options.health?.rankFor(attempt.source.key, item.id) ?? { cooled: false, rank: 0.5 },
    ]))
    // A line address the player saw fail is not offered again; the rest of the same source's
    // addresses stay eligible.
    const excluded = new Set(retry && !from && !options.userRetry ? options.failedCandidates : undefined)
    const recovering = excluded.size > 0 || (retryFailure !== undefined && options.failedCandidates !== undefined)
    const bypassCooldown = (attempt: typeof candidates[number]) =>
      (asked && matchesPlaybackLine(attempt, asked)) || (keep && matchesPlaybackLine(attempt, keep)) || isBuiltinDrpy(attempt.source)
    const attempts = candidates.filter(attempt => !excluded.has(attempt.candidateId) && (bypassCooldown(attempt) || !healthRanks.get(attempt)!.cooled))
    attempts.sort((a, b) => {
      const score = (attempt: typeof a): SourceOrderScore => ({
        behind: Boolean(back(attempt.source.key)) || (healthRanks.get(attempt)?.cooled ?? false),
        previous: attempt.source.key === previous,
        winner: attempt.source.key === winner,
      })
      const order = compareSourceOrder(score(a), score(b), retry)
      if (order) return order
      return compareHealthRank(healthRanks.get(a)!, healthRanks.get(b)!)
    })
    const deferPrevious = (attempt: typeof attempts[number]) =>
      retry && attempt.source.key === previous && !((recovering || options.userRetry) && isBuiltinDrpy(attempt.source))
    // The source the viewer asked for is not raced against the others: it plays if it can.
    const own = asked ? attempts.filter(attempt => matchesPlaybackLine(attempt, asked)) : []
    const sameLine = keep ? attempts.filter(attempt => matchesPlaybackLine(attempt, keep)) : []
    const others = asked ? [] : attempts.filter(attempt => !sameLine.includes(attempt))
    const rest = others.filter(attempt => !deferPrevious(attempt))
    const lastChance = others.filter(deferPrevious)
    const failed = new Map<typeof attempts[number], unknown>()
    const loginRequired = new Set<string>()
    // The picture that is enough: the one asked for, and nothing waits for more than 1080P.
    const enough = Math.min(qualityRank[quality ?? '1080P'], qualityRank['1080P'])
    // A picture that could not be read ranks between 480P and 720P: it does not win outright,
    // and it does not lose to one known to be small.
    const worth = (shown: Quality | undefined) => shown ? Math.min(qualityRank[shown], enough) : 1.5
    // Three sources are asked at a time. The next one starts the moment one drops out, or has
    // had its turn without delivering: one slow or dead provider cannot hold up another
    // provider's first picture, and which providers are slow depends on where the viewer is.
    const contest = (list: typeof attempts) => new Promise<Playback>((resolve, reject) => {
      const grace = this.options.firstSegmentGraceMs ?? FIRST_SEGMENT_GRACE_MS
      const turn = this.options.turnMs ?? TURN_MS
      const live = new Map<typeof list[number], { controller: AbortController; started: number; reached?: Reached }>()
      const startedAt = new Map<typeof list[number], number>()
      /** Sources whose first segment is in but whose picture is smaller than asked for, in the order they came in. */
      const held: Array<{ attempt: typeof list[number]; playback: Playback; score: DeliveryScore }> = []
      const timers = new Set<ReturnType<typeof setTimeout>>()
      const pending = [...list]
      let over = false, settling = false, waiting = false
      const later = (work: () => void, ms: number) => {
        const timer = setTimeout(() => { timers.delete(timer); if (!over) work() }, ms)
        timers.add(timer)
      }
      const stop = (keep?: typeof list[number]) => {
        over = true
        pool?.signal.removeEventListener('abort', cancel)
        for (const timer of timers) clearTimeout(timer)
        for (const [attempt, entry] of live) {
          if (attempt === keep) continue
          // A full turn without a whole segment: slow from here, whatever it is elsewhere.
          if (attempt.source.key !== keep?.source.key && !pool?.signal.aborted && !loginRequired.has(attempt.source.key) && Date.now() - entry.started >= turn) {
            this.setBack(item.id, attempt.source.key)
            this.options.health?.recordFailure(
              attempt.source.key,
              entry.reached ? 'first-segment' : 'probe',
              item.id,
              episode,
              Date.now(),
            )
          }
          if (attempt !== keep) entry.controller.abort()
        }
      }
      const cancel = () => { stop(); reject(new Error(extra.customRouteChanged)) }
      if (pool?.signal.aborted) return cancel()
      pool?.signal.addEventListener('abort', cancel, { once: true })
      // A source wins by delivering its whole first segment with the picture asked for. One
      // with a smaller picture gives up its place to the next source and wins when nothing
      // better has come in a moment later.
      const win = (attempt: typeof list[number], playback: Playback) => {
        if (over) return
        stop(attempt)
        const finished = Date.now()
        const started = startedAt.get(attempt) ?? finished
        if (isCurrent()) this.options.health?.recordSuccess(attempt.source.key, item.id, episode, finished, Math.max(0, finished - started) / 1000, playback.quality)
        resolve({ ...playback, candidateId: attempt.candidateId, lineKey: playbackLineKey(attempt.source.key, attempt.lineName),
          builtIn: !isCustomSource(attempt.source), builtinDrpy: isBuiltinDrpy(attempt.source), drpy: isDrpy(attempt.source) })
      }
      /** The best picture among those held; the earliest of equals. */
      const settleNow = () => { const best = held.reduce((a, b) => compareDelivery(b.score, a.score) > 0 ? b : a); win(best.attempt, best.playback) }
      // A picture below 720P is visibly poor: while another source's segment is on its way in,
      // it is given the same moment once more.
      let extended = false
      const settle = () => {
        const poor = held.every(entry => entry.score.picture < qualityRank['720P'])
        if (poor && !extended && [...live.values()].some(entry => entry.reached)) { extended = true; later(settleNow, this.options.betterPictureMs ?? BETTER_PICTURE_MS); return }
        settleNow()
      }
      const delivered = (attempt: typeof list[number], reached: Reached) => {
        if (over) return
        const margin = reached.margin()
        if (margin !== undefined && margin < PLAYBACK_HEADROOM) this.setBack(item.id, attempt.source.key)
        else this.behind.delete(this.behindKey(item.id, attempt.source.key))
        const value = worth(reached.shown)
        if (isDrpy(attempt.source) && reached.playback.format === 'mp4') return win(attempt, reached.playback)
        if (value >= enough && margin !== undefined && margin >= PLAYBACK_HEADROOM) return win(attempt, reached.playback)
        live.delete(attempt)
        held.push({ attempt, playback: reached.playback, score: { picture: value, margin } })
        if (!settling) { settling = true; later(settle, this.options.betterPictureMs ?? BETTER_PICTURE_MS) }
        start()
        if (!live.size) settleNow()
      }
      const lose = (attempt: typeof list[number], error: unknown) => {
        const entry = live.get(attempt)
        live.delete(attempt)
        if (over) return
        if (error instanceof EpisodeLoginRequiredError) loginRequired.add(attempt.source.key)
        else {
          this.setBack(item.id, attempt.source.key)
          this.options.health?.recordFailure(
            attempt.source.key,
            entry?.reached ? 'first-segment' : 'probe',
            item.id,
            episode,
            Date.now(),
          )
        }
        failed.set(attempt, error)
        start()
        if (live.size) return
        if (held.length) settleNow(); else { stop(); reject(new Error('片源暂时无法连接，请重试')) }
      }
      // When none has delivered a segment by the time the last one to start has had as long as
      // the first, the one whose download is coming in fastest plays.
      const patient = () => {
        waiting = false
        if (!live.size) return
        const wait = Math.max(...[...live.values()].map(entry => entry.started)) + grace - Date.now()
        if (wait > 0) { waiting = true; later(patient, wait); return }
        // One that delivered is waiting for a better picture; that wait ends by itself.
        if (held.length) return
        const answered = [...live].filter(([, entry]) => entry.reached)
        // Nobody has answered yet; each gives up on its own (REACH_MS).
        if (!answered.length) { waiting = true; later(patient, 100); return }
        const score = (entry: { reached?: Reached }): DeliveryScore => ({ picture: worth(entry.reached!.shown), margin: entry.reached!.margin() })
        const rate = (entry: { started: number; reached?: Reached }) => entry.reached!.received() / Math.max(1, Date.now() - entry.started)
        const [attempt, entry] = answered.reduce((a, b) => { const compared = compareDelivery(score(b[1]), score(a[1])); return (compared > 0 || (compared === 0 && rate(b[1]) > rate(a[1]))) ? b : a })
        const margin = entry.reached!.margin()
        if (margin !== undefined && margin < PLAYBACK_HEADROOM) this.setBack(item.id, attempt.source.key)
        win(attempt, entry.reached!.playback)
      }
      const start = () => {
        if (over) return
        const fresh = () => [...live.values()].filter(entry => Date.now() - entry.started < turn).length
        while (pending.length && fresh() < 3 && live.size < LIVE_MAX) {
          // Mirrors of one DRPY site share its JS runtime and must not time out in its queue.
          const index = pending.findIndex(candidate => !isDrpy(candidate.source) ||
            ![...live.keys()].some(active => active.source.key === candidate.source.key))
          if (index < 0) break
          const attempt = pending.splice(index, 1)[0]!, asked = Date.now()
          if (loginRequired.has(attempt.source.key)) continue
          const finishProbe = beginPlaybackMetric('probe', { workId: item.id, episode, sourceKey: attempt.source.key })
          const entry: { controller: AbortController; started: number; reached?: Reached } = { controller: new AbortController(), started: asked }
          live.set(attempt, entry)
          startedAt.set(attempt, asked)
          // After its turn it keeps downloading, and no longer holds back the next source.
          later(start, turn + 5)
          this.probe(attempt.target, attempt.source, quality, entry.controller.signal, attempt.rules).then(reached => {
            finishProbe(over ? 'cancelled' : 'ready', { format: reached.playback.format })
            if (over) return
            const finishSegment = beginPlaybackMetric('first-segment', { workId: item.id, episode, sourceKey: attempt.source.key, format: reached.playback.format })
            entry.reached = reached
            if (reached.playback.duration !== undefined) this.options.health?.observeDuration(item.id, episode, attempt.source.key, reached.playback.duration)
            reached.whole.then(() => { finishSegment(over ? 'cancelled' : 'ready'); delivered(attempt, reached) },
              error => { finishSegment(over ? 'cancelled' : 'failed'); lose(attempt, error) })
          }, error => {
            finishProbe(over ? 'cancelled' : 'failed')
            if (!over) this.options.onSourceFailure?.(attempt.source.key, 'probe: ' + reason(error), Date.now() - asked)
            lose(attempt, error)
          })
        }
        if (!waiting && live.size) { waiting = true; later(patient, grace) }
      }
      start()
      if (!live.size) reject(new Error('片源暂时无法连接，请重试'))
    })
    const eligible = (attempt: typeof attempts[number]) => bypassCooldown(attempt) || !this.options.health?.rankFor(attempt.source.key, item.id).cooled
    const byRoute = (list: typeof attempts) => [
      list.filter(attempt => isBuiltinDrpy(attempt.source)),
      list.filter(attempt => !isBuiltinDrpy(attempt.source)),
    ]
    if (sameLine.length) {
      try { return await contest(sameLine) } catch { checkRoutePool(pool) }
      const transient = sameLine.filter(attempt => TRANSIENT.test(reason(failed.get(attempt))))
      if (transient.length) { try { return await contest(transient) } catch { checkRoutePool(pool) } }
    }
    for (const group of [own, ...byRoute(rest), lastChance]) {
      const list = group.filter(eligible)
      if (list.length) { try { return await contest(list) } catch { /* Continue with the remaining candidates. */ } }
    }
    // An early catalogue can list a broken address while a usable one is still answering.
    const tried = new Set([...failed.keys()].map(attempt => attempt.candidateId))
    let all = candidates
    const untried = (attempt: typeof candidates[number]) => (!asked || matchesPlaybackLine(attempt, asked)) &&
      !excluded.has(attempt.candidateId) && !tried.has(attempt.candidateId)
    while (!asked && (examined !== result.items || result.waitForUpdate)) {
      if (examined === result.items) await result.waitForUpdate?.()
      checkRoutePool(pool)
      examined = result.items
      all = this.episodeAttempts(examined, episode, single, episodeKey)
      const late = all.filter(attempt => untried(attempt) && eligible(attempt))
      for (const group of byRoute(late)) {
        if (!group.length) continue
        for (const attempt of group) tried.add(attempt.candidateId)
        try { return await contest(group) } catch { checkRoutePool(pool) }
      }
    }
    checkRoutePool(pool)
    // Automatic recovery reaches the addresses that health ranking has set back, too: a line
    // that actually failed in the player has to be used up before the player is told so.
    const allowCooled = options.userRetry || options.tryCooledLast || recovering
    const cooled = all.filter(attempt => untried(attempt) && !eligible(attempt) && (allowCooled || isDrpy(attempt.source)))
    for (const group of byRoute(cooled)) {
      if (group.length) { try { return await contest(group) } catch { checkRoutePool(pool) } }
    }
    if (asked && !own.length && !all.some(attempt => matchesPlaybackLine(attempt, asked))) {
      if (result.catalogueError && !pool?.sources.some(source => source.key === playbackSourceKey(asked))) throw result.catalogueError
      throw new Error(extra.noEpisode)
    }
    // A reset connection or a deadline says nothing about the episode. Before telling the viewer
    // that it cannot be played, ask once more those that failed that way.
    const again = [...failed.keys()].filter(attempt => !sameLine.includes(attempt) && (eligible(attempt) || isDrpy(attempt.source)) &&
      TRANSIENT.test(reason(failed.get(attempt)))).slice(0, 3)
    for (const group of byRoute(again)) {
      if (group.length) { try { return await contest(group) } catch { checkRoutePool(pool) } }
    }
    if (loginRequired.size) throw new EpisodeLoginRequiredError()
    if (recovering || all.every(attempt => isDrpy(attempt.source))) throw new Error(extra.linesExhausted)
    throw new Error('片源暂时无法连接，请重试')
  }

  private async waitForOfficial(official: { ready: Promise<void>; waitUntil: number }, pool?: RoutePool) {
    const waitMs = official.waitUntil - Date.now()
    if (waitMs <= 0) return
    await new Promise<void>(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        if (timer) clearTimeout(timer)
        pool?.signal.removeEventListener('abort', finish)
        resolve()
      }
      if (pool?.signal.aborted) return finish()
      timer = setTimeout(finish, waitMs)
      pool?.signal.addEventListener('abort', finish, { once: true })
      void official.ready.then(finish, finish)
    })
  }

  /** A source that failed or was slow just now is asked after the others for this work. */
  private setBack(itemId: string, source: string) {
    const now = Date.now()
    if (this.behind.size >= 1024) {
      for (const [key, until] of this.behind) if (until <= now) this.behind.delete(key)
      if (this.behind.size >= 1024) this.behind.delete(this.behind.keys().next().value!)
    }
    this.behind.set(this.behindKey(itemId, source), now + SET_BACK_MS)
  }
  private behindKey(itemId: string, source: string) { return `${itemId}:${source}` }

  /**
   * Reaches an episode on one source. Resolves when the start of its first segment has arrived
   * and the size of its picture has been read from it (`shown`; undefined when it cannot be
   * read); `whole` settles when that segment has been read to the end. What was read — the
   * playlists, the key and that segment — is handed to the proxy, so the player's first
   * requests are answered from memory instead of being sent to the source a second time.
   */
  private async probe(episode: Episode, configuredSource: PlaySource, quality: Quality | undefined, cancel: AbortSignal, rules: SourceRules): Promise<Reached> {
    const own = new AbortController()
    const reach = AbortSignal.any([cancel, own.signal, AbortSignal.timeout(REACH_MS)])
    const body = AbortSignal.any([cancel, own.signal, AbortSignal.timeout(FIRST_SEGMENT_MS)])
    const within = <T>(work: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
      const late = () => reject(new Error('片源响应超时'))
      if (reach.aborted) return late()
      reach.addEventListener('abort', late, { once: true })
      work.then(resolve, reject).finally(() => reach.removeEventListener('abort', late))
    })
    try {
      const custom = isCustomSource(configuredSource) ? configuredSource : undefined
      const resolved = custom ? await resolveCustomEpisode(custom, episode, readRoute, reach, this.options.spiders ?? this.options.routes?.spiders) : undefined
      if (resolved) episode = resolved
      const headers = resolved?.headers
      const source = custom && headers ? { ...custom, custom: { ...custom.custom, headers } } : configuredSource
      const headerOrigin = custom ? new URL(episode.url).origin : undefined
      const scopedHeaders = (address: string | URL) => headers && headerOrigin ? headersForTarget(headerOrigin, address, headers) : headers
      const scope = customMediaScope(source, headerOrigin)
      if (episode.format === 'mp4') {
        const { response } = await openPublic(episode.url, { headers: { ...headers, Range: 'bytes=0-16383' }, signal: reach })
        let head = Buffer.alloc(0)
        try {
          if (![200, 206].includes(response.statusCode ?? 0)) throw new Error('媒体不可用（' + response.statusCode + '）')
          if (/text\/html|application\/(?:json|xml)|\+(?:json|xml)(?:[;\s]|$)/i.test(String(response.headers['content-type']))) throw new Error('媒体不可用')
          head = await within((async () => {
            const parts: Buffer[] = []
            let size = 0
            for await (const chunk of response) {
              const part = Buffer.from(chunk).subarray(0, 16384 - size)
              parts.push(part); size += part.length
              const prefix = Buffer.concat(parts)
              if (isMp4Head(prefix) || size >= 16384) return prefix
            }
            return Buffer.concat(parts)
          })())
          if (!isMp4Head(head)) throw new Error('媒体不可用')
        } finally { response.destroy() }
        const reading = mp4Duration(head)
        // A fresh address each time: Chromium can retain a native media read that failed even
        // for a no-store response, so reusing the same proxy URL would replay that failure.
        const url = this.options.proxy.registerMedia(episode.url, source, { fresh: true, rules, headerOrigin })
        return { playback: { url, format: 'mp4', sourceKey: source.key, duration: reading.seconds ?? undefined, durationSource: reading.source, ...mp4Chapters(head, reading.seconds) }, whole: Promise.resolve(), margin: () => undefined, received: () => head.length }
      }
      let current = episode.url; let selected: Quality | undefined; let qualities: Quality[] | undefined; let preserveTimeline = false
      for (let depth = 0; depth < 4; depth++) {
        const { text, url } = await getText(current, { signal: reach, headers: scopedHeaders(current) }, 4 * 1024 * 1024)
        if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('播放清单无效')
        if (/#EXT-X-MEDIA:.*TYPE=(?:AUDIO|SUBTITLES)/.test(text)) preserveTimeline = true
        const variants = manifestVariants(text, url)
        // A playlist that is complete will read the same when the player asks for it; a live one will not.
        if (variants.length || /#EXT-X-ENDLIST/.test(text)) this.options.proxy.warm(current, url, Buffer.from(text), 'application/vnd.apple.mpegurl', scope)
        if (variants.length) {
          qualities = [...new Set(variants.flatMap(v => v.quality ? [v.quality] : []))].sort((a, b) => qualityRank[b] - qualityRank[a])
          const desired = qualityRank[quality ?? '1080P']
          const variant = variants.sort((a, b) => Math.abs((a.quality ? qualityRank[a.quality] : desired) - desired) - Math.abs((b.quality ? qualityRank[b.quality] : desired) - desired) || b.bandwidth - a.bandwidth)[0]!
          const audio = variant.audioGroup && requiredAudioPlaylist(text, variant.audioGroup, url)
          if (audio) {
            preserveTimeline = true
            const track = await getText(audio, { signal: reach, headers: scopedHeaders(audio) })
            if (!track.text.trimStart().startsWith('#EXTM3U') || !/^\s*#EXTINF:/m.test(track.text)) throw new Error('音轨清单无效')
            if (track.text.includes('#EXT-X-ENDLIST')) {
              this.options.proxy.warm(audio.href, track.url, Buffer.from(track.text), 'application/vnd.apple.mpegurl', scope)
            }
          }
          selected = variant.quality; current = variant.url; continue
        }
        // The segment the player will ask for first: the first one left after ad removal.
        const filtered = preserveTimeline ? text : filterPlaylist(text, url, source, rules).text
        const reading = hlsDuration(filtered)
        const first = /#EXTINF:/.test(text) ? this.options.proxy.firstSegment(text, url, source, preserveTimeline, rules) : undefined
        if (!first) throw new Error('播放清单没有媒体分片')
        const segment = first.url
        // Nothing plays without the key, so a source that cannot hand it over has not been reached.
        const secret = first.cipher ? within(this.key(first.cipher.key, reach, scopedHeaders(first.cipher.key), scope)) : undefined
        secret?.catch(() => {})
        const segmentStarted = Date.now()
        const range = first.range
        const segmentHeaders = scopedHeaders(segment)
        const requestHeaders = range ? { ...segmentHeaders, Range: range.header } : segmentHeaders
        const { response } = await within(openPublic(segment, { signal: body, headers: requestHeaders }))
        const length = response.headers['content-encoding'] ? NaN : Number(response.headers['content-length'])
        let stream: AsyncIterable<Buffer> = response
        try {
          if (/text\/html/i.test(String(response.headers['content-type']))) throw new Error('媒体分片不可用')
          if (range) {
            const skip = hlsRangeOffset(range, response.statusCode ?? 0, response.headers['content-range'], length)
            if (response.statusCode === 200) stream = byteRangeChunks(response, skip, range.length)
          } else if (response.statusCode !== 200) throw new Error('媒体分片不可用')
        } catch (cause) {
          response.destroy()
          throw new Error(`媒体分片不可用（${response.statusCode}）`, { cause })
        }
        // Need at least actual bytes, not merely a successful HTTP response.
        const chunks = stream[Symbol.asyncIterator]()
        const opening = await within(chunks.next()).catch(error => { response.destroy(); throw error })
        if (opening.done || !opening.value.length) { response.destroy(); throw new Error('媒体分片为空') }
        const declared = range?.length ?? length
        // A partial resource must never occupy the whole-resource cache key.
        const shared = range ? undefined : this.options.proxy.share(segment, String(response.headers['content-type'] ?? ''), declared > 0 ? declared : undefined, scope)
        shared?.write(opening.value)
        let size = opening.value.length, ended = false, complete = false, measuredUntil: number | undefined
        let shown: Quality | undefined
        try {
          // What the segment holds, rather than what its playlist says about it.
          const key = await secret
          const head = [opening.value]
          const clear = () => { const bytes = Buffer.concat(head); return first.cipher ? clearHead(bytes, key!, first.cipher.iv) : bytes }
          let start = first.sealed ? undefined : clear()
          let picture = start && pictureOf(start)
          // Only a transport stream is read further, and not far: a slow source is not kept
          // waiting for something its segment may not hold.
          while (!picture && start && (start.length < 188 || start[0] === 0x47) && size < PICTURE_BYTES) {
            const next = await within(chunks.next())
            if (next.done) { ended = true; break }
            size += next.value.length; head.push(next.value); shared?.write(next.value)
            start = clear(); picture = pictureOf(start)
          }
          shown = picture && qualityFor(picture.width, picture.height)
        } catch (error) { response.destroy(); shared?.fail(); throw error }
        const whole = (async () => {
          try {
            for (let next = ended ? { done: true as const, value: undefined } : await chunks.next(); !next.done; next = await chunks.next()) {
              size += next.value.length
              // Too large to keep and nobody reading along: it has shown its speed.
              if (shared?.write(next.value) === false) { measuredUntil = Date.now(); response.destroy(); return }
            }
            if (declared > 0 && declared !== size) throw new Error('媒体分片不完整')
            complete = true; measuredUntil = Date.now()
            shared?.end()
          } catch (error) { shared?.fail(); throw error }
        })()
        whole.catch(() => {})
        // Multi-track manifests retain their master so HLS.js sees synchronized audio/subtitles.
        const target = preserveTimeline ? episode.url : current
        // Where the source offers several pictures the viewer chooses among them by their names;
        // where it offers one, its name is the picture that was read.
        const several = Boolean(qualities && qualities.length > 1)
        const label = several ? selected : shown ?? selected
        const durationFields = reading.seconds !== null
          ? { duration: reading.seconds, durationSource: reading.source, ...(reading.fingerprint ? { manifestFingerprint: reading.fingerprint } : {}) }
          : { durationSource: 'missing' as const }
        return { playback: { url: this.options.proxy.registerMedia(target, source, { preserveTimeline, rules, headerOrigin }), format: 'hls', sourceKey: source.key, ...durationFields, ...hlsChapters(filtered), ...(!preserveTimeline && label ? { quality: label } : {}), ...(!preserveTimeline && several ? { qualities } : {}) }, whole, shown: shown ?? selected, margin: () => playbackMargin(first.seconds, declared > 0 ? declared : undefined, size, (measuredUntil ?? Date.now()) - segmentStarted, complete), received: () => size }
      }
      throw new Error('播放清单嵌套过深')
    } catch (error) { own.abort(); throw error }
  }

  /** The key of an AES-128 playlist, kept for the player's own request for it. */
  private async key(address: URL, signal: AbortSignal, headers?: Record<string, string>, scope?: string): Promise<Buffer> {
    const { response, url } = await openPublic(address, { signal, headers })
    if (response.statusCode !== 200) { response.destroy(); throw new Error(`播放密钥不可用（${response.statusCode}）`) }
    const key = await readLimited(response, 4096)
    if (key.length !== 16) throw new Error('播放密钥无效')
    this.options.proxy.warm(address.href, url, key, String(response.headers['content-type'] ?? 'application/octet-stream'), scope)
    return key
  }

  private async candidates(item: MediaItem, hints: WorkHints, pool?: RoutePool): Promise<Catalogue> {
    checkRoutePool(pool)
    const key = this.workKey(item, hints)
    const cached = this.cache.get(key)
    if (cached && cached.expires > Date.now()) return cached.value
    const active = this.inflight.get(key); if (active) return active
    let latestItems: Candidate[] | undefined
    let current: Catalogue | undefined
    let update: Promise<void> | undefined
    let wake: (() => void) | undefined
    const publish = () => {
      update = undefined
      wake?.()
      wake = undefined
    }
    const onUpdate = (items: Candidate[]) => {
      latestItems = items
      if (!current || pool?.signal.aborted) return
      current.items = items
      publish()
      if (this.cache.get(key)?.value === current) this.options.onCatalogueUpdate?.(item.id)
    }
    const task = this.searchCandidates(item, hints, pool, onUpdate).then(catalogue => {
      checkRoutePool(pool)
      current = catalogue
      if (latestItems) catalogue.items = latestItems
      if (this.inflight.get(key) === task) {
        if (this.cache.size >= 128 && !this.cache.has(key)) this.cache.delete(this.cache.keys().next().value!)
        this.cache.set(key, { value: catalogue, expires: Date.now() + catalogueLifetime(catalogue) })
      }
      if (!catalogue.complete) return catalogue
      pool?.signal.addEventListener('abort', publish, { once: true })
      catalogue.waitForUpdate = () => {
        checkRoutePool(pool)
        return update ??= new Promise<void>(resolve => { wake = resolve })
      }
      const finish = () => {
        pool?.signal.removeEventListener('abort', publish)
        catalogue.waitForUpdate = undefined
        catalogue.complete = undefined
        catalogue.official = undefined
        publish()
      }
      void catalogue.complete.then(result => {
        catalogue.items = result.items
        catalogue.catalogueError = result.catalogueError
        finish()
        const entry = this.cache.get(key)
        if (pool?.signal.aborted || entry?.value !== catalogue) return
        entry.expires = Date.now() + catalogueLifetime(result)
        this.options.onCatalogueUpdate?.(item.id)
      }, () => {
        if (this.cache.get(key)?.value === catalogue) this.cache.delete(key)
        finish()
      })
      return catalogue
    }).finally(() => { if (this.inflight.get(key) === task) this.inflight.delete(key) })
    this.inflight.set(key, task); return task
  }

  /**
   * The records of the work in every catalogue. Catalogues answer in a few hundred milliseconds
   * as a rule, and now and then one takes its whole nine seconds (measured from Beijing,
   * 2026-11-17 14:17: one of nine did so for a third of the titles). Once the work has been
   * found, the first result is available after the grace period; remaining replies complete the same catalogue.
   */
  private async searchCandidates(item: MediaItem, hints: WorkHints, pool: RoutePool | undefined, onUpdate: (items: Candidate[]) => void): Promise<Catalogue> {
    let successes = 0
    let catalogueError: Error | undefined
    type SearchSource = { source: PlaySource; rules: SourceRules }
    const ask = ({ source, rules }: SearchSource, queuedSignal?: AbortSignal) => (isCustomSource(source) ? this.customLimiter : this.limiter).run(async () => {
      checkRoutePool(pool)
      const jsSite = isCustomSource(source) && source.custom.plugin?.kind === 'js'
      const timeout = AbortSignal.timeout(this.options.searchTimeoutMs ?? (jsSite ? JS_PLUGIN_CATALOGUE_TIMEOUT_MS : 9000))
      const signal = queuedSignal ? AbortSignal.any([timeout, queuedSignal]) : timeout
      const circuit = this.failures.get(source.key)
      if (circuit && circuit.until > Date.now()) throw new Error('片源冷却中')
      const asked = Date.now()
      try {
        const found: Candidate[] = []
        let detailFailure: unknown
        const seen = new Set<string>()
        search: for (const term of workTerms(item.title, hints.aliases)) {
          for (let page = 1; page <= 2; page++) {
            const payload = isCustomSource(source) ? await readCustomCatalogue(source, readRoute, { wd: term, pg: String(page) }, signal, this.options.spiders ?? this.options.routes?.spiders)
              : await (async () => {
                const url = new URL(source.api); url.searchParams.set('ac', 'videolist'); url.searchParams.set('wd', term); url.searchParams.set('pg', String(page))
                return JSON.parse((await getText(url, { signal })).text) as { list?: RawVod[]; pagecount?: number }
              })()
            if (!Array.isArray(payload.list)) throw new Error('片源数据格式无效')
            successes++
            const matches = payload.list.filter(row => !source.excludedRecordIds?.includes(String(row.vod_id)) &&
              (matchRecord(item, row, hints) || (isCustomSource(source) && needsCustomDetail(item, row, hints.aliases))))
            for (const raw of matches.slice(0, 4)) {
              if (raw.vod_id == null || seen.has(String(raw.vod_id))) continue
              const id = String(raw.vod_id); seen.add(id)
              // List rows of some sources omit play URLs; the record itself is authoritative.
              let exact: RawVod | undefined = raw.vod_play_url ? raw : undefined
              if (isCustomSource(source)) {
                if (!exact || needsCustomDetail(item, raw, hints.aliases)) {
                  exact = await readCustomDetail(source, readRoute, raw, signal, this.options.spiders ?? this.options.routes?.spiders).catch(error => {
                    if (isDrpy(source) && (drpyCatalogueError(error) || TRANSIENT.test(reason(error)))) detailFailure = error
                    return undefined
                  })
                }
              } else if (!exact) {
                const detailUrl = new URL(source.api); detailUrl.searchParams.set('ac', 'videolist'); detailUrl.searchParams.set('ids', id)
                const detail = JSON.parse((await getText(detailUrl, { signal })).text) as { list?: RawVod[] }
                exact = detail.list?.find(row => String(row.vod_id) === id)
              }
              const match = exact && matchRecord(item, exact, hints)
              if (!exact || !match) continue
              const { range } = match
              const parsed = isCustomSource(source) ? customLines(source, exact) : parseLines(String(exact.vod_play_from ?? ''), String(exact.vod_play_url ?? ''))
              const lines = matchedLines(match, parsed, hints.totalEpisodes)
              if (lines.length) found.push({ source, rules, vodId: id, lines, dubbed: titleKey(String(exact.vod_name)).dubbed,
                categoryFallback: match.requiresEpisodes,
                weak: Boolean(match.weak) || isCustomSource(source) && !Number.parseInt(String(exact.vod_year ?? ''), 10),
                metadataMissing: isCustomSource(source) && (!Number.parseInt(String(exact.vod_year ?? ''), 10) || !classifySourceType(exact.type_name ?? '')),
                ...(range ? { run: range.last - range.first + 1 } : {}) })
            }
            if (found.length) break search
            if (page >= Number(payload.pagecount ?? 1)) break
          }
        }
        checkRoutePool(pool)
        if (!found.length && detailFailure) throw detailFailure
        this.failures.delete(source.key)
        return found
      } catch (error) {
        checkRoutePool(pool)
        if (isDrpy(source) && drpyCatalogueError(error)) throw error
        const before = this.failures.get(source.key)
        const count = (before?.count ?? 0) + 1
        // A source this network cannot reach has been gone all along: it is not waited for.
        this.failures.set(source.key, { count, until: count >= 3 ? Date.now() + 30000 : 0, since: unreachableHere(error) ? 0 : before?.since ?? Date.now() })
        this.options.onSourceFailure?.(source.key, 'search: ' + reason(error), Date.now() - asked)
        throw error
      }
    }, queuedSignal)
    const query = (sources: SearchSource[]) => {
      // Built-in catalogues share a short deadline. Imported repositories give each site
      // its full turn after acquiring a slot; changing routes cancels the waiting work.
      const timeout = AbortSignal.timeout(this.options.searchTimeoutMs ?? 9000)
      const signal = pool ? AbortSignal.any([timeout, pool.signal]) : timeout
      return sources.map(entry => ask(entry, isCustomSource(entry.source) && !isBuiltinDrpy(entry.source) ? pool?.signal : signal))
    }
    const flat = (results: PromiseSettledResult<Candidate[]>[]) => results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
    const poolSources = enabledSources([], pool)
    const officialSources = poolSources.filter(isBuiltinDrpy)
    const officialWaitUntil = Date.now() + Math.min(this.options.searchTimeoutMs ?? OFFICIAL_CATALOGUE_WAIT_MS, OFFICIAL_CATALOGUE_WAIT_MS)
    const pendingOfficial = new Set(officialSources)
    let resolveOfficial: (() => void) | undefined
    const officialReady = officialSources.length ? new Promise<void>(resolve => { resolveOfficial = resolve }) : undefined
    const got: Candidate[] = []
    let first: Candidate[] | undefined
    let publishHead!: (items: Candidate[]) => void
    const head = new Promise<Candidate[]>(resolve => { publishHead = resolve })
    let timer: ReturnType<typeof setTimeout> | undefined
    let loadingDefaults = pool?.builtInEnabled !== false
    // A catalogue whose last search failed is not waited for at all once the work is found.
    const awaited = new Set<PlaySource>()
    let publishAt = Infinity
    const publish = () => {
      if (first || !got.length) return
      if (timer) { clearTimeout(timer); timer = undefined }
      first = rank([...got])
      publishHead(first)
    }
    const record = (value: Candidate[], source: PlaySource) => {
      if (!value.length) return
      got.push(...value)
      if (!first) {
        if (isBuiltinDrpy(source) && value.some(candidate => !candidate.weak)) {
          publish()
          return
        }
        const verified = value.filter(candidate => !candidate.weak)
        if (verified.length) {
          const single = hints.single ?? item.type === 'movie'
          const confirmed = !isCustomSource(source) && (single || verified.some(candidate =>
            candidate.lines.some(line => numbering(line).numeric) && episodeCatalogueNumbers([candidate], hints.totalEpisodes, true).length > 0))
          const delay = this.options.searchGraceMs ?? (confirmed ? CONFIRMED_CATALOGUE_GRACE_MS : SEARCH_GRACE_MS)
          const target = performance.now() + delay
          if (target >= publishAt) return
          publishAt = target
          if (timer) clearTimeout(timer)
          timer = setTimeout(publish, delay)
        }
        return
      }
      const previous = first
      const updated = rank([...got])
      if (updated.length === previous.length && updated.every((entry, index) => entry === previous[index])) return
      first = updated
      onUpdate(updated)
    }
    const settled = (source: PlaySource) => {
      awaited.delete(source)
      if (pendingOfficial.delete(source) && !pendingOfficial.size) resolveOfficial?.()
      if (!loadingDefaults && !awaited.size) publish()
    }
    const search = (sources: PlaySource[], rules: SourceRules) => {
      const requests = sources.sort((a, b) => b.priority - a.priority).map(source => ({ source, rules }))
      for (const { source } of requests) if (!this.failures.has(source.key)) awaited.add(source)
      const asks = query(requests).map((answer, requestIndex) => answer.then(value => {
        record(value, requests[requestIndex]!.source)
        settled(requests[requestIndex]!.source)
        return value
      }, error => { settled(requests[requestIndex]!.source); throw error }))
      return Promise.allSettled(asks).then(results => results.map((result, requestIndex) => ({ ...requests[requestIndex]!, result })))
    }
    const searchDefault = async () => {
      if (!loadingDefaults) return []
      const rules = await this.loadDefaultRules().catch(error => {
        catalogueError = error instanceof Error ? error : new Error(extra.defaultSourcesUnavailable)
        return EMPTY_SOURCE_RULES
      })
      checkRoutePool(pool)
      loadingDefaults = false
      const answers = search(enabledSources(rules.sources), rules)
      if (!awaited.size) publish()
      return answers
    }
    const complete = Promise.all([search(poolSources, EMPTY_SOURCE_RULES), searchDefault()]).then(async groups => {
      checkRoutePool(pool)
      const answers = groups.flat()
      let found = flat(answers.map(({ result }) => result))
      if (found.length) return { items: rank(found), catalogueError }

      // A catalogue can carry the only copy of the work. Give recent failures a second chance.
      let silent = answers.filter(({ result }) => result.status === 'rejected')
      const stumbled = silent.filter(({ source, result }) => {
        if (result.status === 'rejected' && drpyCatalogueError(result.reason)) return false
        const failure = this.failures.get(source.key)
        return (failure?.count ?? 0) < 3 && failure?.since !== 0
      })
      if (stumbled.length) {
        await new Promise(resolve => setTimeout(resolve, this.options.requeryDelayMs ?? 1000))
        checkRoutePool(pool)
        const again = await Promise.allSettled(query(stumbled))
        checkRoutePool(pool)
        found = flat(again)
        silent = silent.filter(answer => { const at = stumbled.indexOf(answer); return at < 0 || again[at]!.status === 'rejected' })
      }
      if (!found.length) {
        if (catalogueError) throw catalogueError
        // Availability, playback and the picker share this short-lived verdict.
        const issues = answers.map(({ result }) => result.status === 'rejected' ? drpyCatalogueError(result.reason) : undefined)
        if (issues.length && issues.every(issue => issue && issue === issues[0])) {
          return { items: [], catalogueError: new Error(issues[0]) }
        }
        if (!answers.length) throw new Error(pool?.builtInEnabled === false ? extra.customRouteNoneEnabled : extra.sourceUnavailable)
        // A recently silent catalogue may carry the work. Wait for it again on the next lookup.
        const unanswered = silent.some(({ source }) => { const failure = this.failures.get(source.key); return !failure || Date.now() - failure.since < SOURCE_GONE_AFTER })
        if (!successes || unanswered) throw new Error(extra.unavailable)
      }
      return { items: rank(found), catalogueError }
    }).finally(() => clearTimeout(timer))
    return Promise.race([
      head.then((items): Catalogue => ({
        items,
        complete,
        ...(officialReady ? { official: { ready: officialReady, waitUntil: officialWaitUntil } } : {}),
      })),
      complete,
    ])
  }
}

/**
 * The records that describe one work consistently, best first.
 * Exported for tests.
 */
export function rank<T extends { lines: Line[]; dubbed: boolean; weak: boolean; categoryFallback?: boolean; run?: number; source: { priority: number } }>(found: T[]): T[] {
  // Where the work was found as a run of its serial, the metadata source has said which
  // episodes it is. A record under the work's own title can list more (catalogues file the
  // next run with it), so it is cut to the same extent; a list without numbers cannot be compared.
  const run = Math.max(0, ...found.map(candidate => candidate.run ?? 0))
  const aligned = !run ? found : found.flatMap(candidate => {
    if (candidate.run) return candidate
    const lines = candidate.lines.flatMap(line => runOf(line, { name: '', first: 1, last: run }) ?? [])
    return lines.length ? { ...candidate, lines } : []
  })
  // A weakly identified record can be another cut of the work (an arc of the run under an alias)
  // or, rarely, another work of the same name, so it only stands in when nothing else was found.
  const candidates = aligned.some(candidate => !candidate.weak) ? aligned.filter(candidate => !candidate.weak || candidate.categoryFallback) : aligned
  // Records named exactly like the work outrank alternative-language dubs of it.
  return candidates.sort((a, b) => Number(a.weak) - Number(b.weak) || Number(a.dubbed) - Number(b.dubbed) || b.source.priority - a.source.priority)
}
