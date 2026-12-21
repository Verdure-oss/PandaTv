import type { MediaType } from '../../contract/types'
import { normalizeAndThinDanmu } from './codec'
import { pickEpisodeLink, sanitizeSearchKeyword, scoreCandidate, stripNonTitleChars, stripSeasonSuffix } from './matcher'
import type { DanmuRange } from './segments'
import { fetchBilibiliComments, getBilibiliEpisodes, searchBilibili } from './sources/bilibili'
import { fetchIqiyiComments, getIqiyiEpisodes, searchIqiyi } from './sources/iqiyi'
import { fetchMangoComments, getMangoEpisodes, searchMango } from './sources/mango'
import { fetchTencentComments, getTencentEpisodes, searchTencent } from './sources/tencent'
import { fetchYoukuComments, getYoukuEpisodes, searchYouku } from './sources/youku'
import {
  MAX_COMMENTS_PER_EPISODE,
  type DanmuCandidate,
  type DanmuCandidateSummary,
  type DanmuEpisodeOption,
  type DanmuEpisodeLink,
  type DanmuFetchRequest,
  type DanmuFetchResult,
  type DanmuPlatform,
  type RawDanmuComment,
} from './types'

interface ProviderAdapter {
  platform: DanmuPlatform
  search: (keyword: string, signal?: AbortSignal) => Promise<DanmuCandidate[]>
  episodes: (candidate: DanmuCandidate, signal?: AbortSignal) => Promise<DanmuEpisodeLink[]>
  comments: (episodeUrl: string, signal?: AbortSignal, range?: DanmuRange) => Promise<RawDanmuComment[]>
}

interface EpisodeHint {
  candidateId: string
  platform: DanmuPlatform
  platformLabel: string
  matchedTitle: string
  episodeOptions: DanmuEpisodeOption[]
  selectedEpisodeIndex?: number
}

const DEFAULT_ADAPTERS: Record<DanmuPlatform, ProviderAdapter> = {
  tencent: { platform: 'tencent', search: searchTencent, episodes: getTencentEpisodes, comments: fetchTencentComments },
  iqiyi: { platform: 'iqiyi', search: searchIqiyi, episodes: getIqiyiEpisodes, comments: fetchIqiyiComments },
  youku: { platform: 'youku', search: searchYouku, episodes: getYoukuEpisodes, comments: fetchYoukuComments },
  mango: { platform: 'mango', search: searchMango, episodes: getMangoEpisodes, comments: fetchMangoComments },
  bilibili: { platform: 'bilibili', search: searchBilibili, episodes: getBilibiliEpisodes, comments: fetchBilibiliComments },
}

const MAX_EPISODE_CACHE = 8
const MAX_SEARCH_CACHE = 24
const MAX_EPISODE_LIST_CACHE = 24
const CACHE_TTL_MS = 15 * 60_000
const TV_SEARCH_BUDGET_MS = 7_000
const TV_CANDIDATE_BUDGET_MS = 15_000

interface CacheEntry<T> {
  value: T
  expiresAt: number
}

function lruGet<T>(map: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const entry = map.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    map.delete(key)
    return undefined
  }
  map.delete(key)
  map.set(key, entry)
  return entry.value
}

function lruSet<T>(map: Map<string, CacheEntry<T>>, key: string, value: T, maxSize: number, ttlMs = CACHE_TTL_MS): void {
  map.delete(key)
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs })
}

function platformOrderFor(type?: MediaType, preferred?: DanmuPlatform): DanmuPlatform[] {
  const base: DanmuPlatform[] = type === 'anime' || type === 'doc'
    ? ['bilibili', 'tencent', 'iqiyi', 'youku', 'mango']
    : type === 'variety'
      ? ['mango', 'tencent', 'iqiyi', 'youku', 'bilibili']
      : ['tencent', 'iqiyi', 'youku', 'mango', 'bilibili']
  return preferred ? [preferred, ...base.filter(p => p !== preferred)] : base
}

function toSummary(c: DanmuCandidate): DanmuCandidateSummary {
  return {
    id: c.id,
    platform: c.platform,
    platformLabel: c.platformLabel,
    title: c.title,
    year: c.year,
    type: c.type,
    episodeCount: c.episodeCount,
  }
}

function isStrongMatch(
  candidate: DanmuCandidate,
  queryTitle: string,
  aliases: string[],
  year?: number,
  type?: MediaType,
  preferredPlatform?: DanmuPlatform,
): boolean {
  const candidateTitle = stripNonTitleChars(candidate.title)
  if (!candidateTitle) return false
  const exactTitle = [queryTitle, ...aliases]
    .map(stripNonTitleChars)
    .some(query => query.length > 0 && query === candidateTitle)
  if (!exactTitle) return false
  if (year && candidate.year && candidate.year !== year) return false
  if (type === 'movie' && candidate.type && !candidate.type.includes('电影')) return false
  if (type && type !== 'movie' && candidate.type?.includes('电影')) return false
  return scoreCandidate(candidate, queryTitle, aliases, year, type, preferredPlatform) >= 110
}

export class DanmuService {
  private readonly episodeCache = new Map<string, CacheEntry<DanmuFetchResult>>()
  private readonly searchCache = new Map<string, CacheEntry<DanmuCandidate[]>>()
  private readonly episodeListCache = new Map<string, CacheEntry<DanmuEpisodeLink[]>>()
  private readonly candidateIndex = new Map<string, CacheEntry<DanmuCandidate>>()
  private readonly inflight = new Map<string, AbortController>()
  private readonly adapters: Record<DanmuPlatform, ProviderAdapter>
  private readonly maxComments: number

  constructor(options?: {
    adapters?: Partial<Record<DanmuPlatform, ProviderAdapter>>
    maxComments?: number
  }) {
    this.adapters = { ...DEFAULT_ADAPTERS, ...options?.adapters }
    this.maxComments = options?.maxComments ?? MAX_COMMENTS_PER_EPISODE
  }

  cancel(requestKey = 'default'): void {
    const existing = this.inflight.get(requestKey)
    if (existing) {
      existing.abort()
      this.inflight.delete(requestKey)
    }
  }

  clear(): void {
    for (const controller of this.inflight.values()) controller.abort()
    this.inflight.clear()
    this.releaseMemory()
  }

  releaseMemory(): void {
    this.episodeCache.clear()
    this.searchCache.clear()
    this.episodeListCache.clear()
    this.candidateIndex.clear()
  }

  cacheStats(): { episodes: number; searches: number; episodeLists: number } {
    return {
      episodes: this.episodeCache.size,
      searches: this.searchCache.size,
      episodeLists: this.episodeListCache.size,
    }
  }

  async searchCandidates(
    keyword: string,
    type?: MediaType,
    preferredPlatform?: DanmuPlatform,
    signal?: AbortSignal,
  ): Promise<DanmuCandidate[]> {
    const clean = sanitizeSearchKeyword(keyword)
    if (!clean) return []

    const order = platformOrderFor(type, preferredPlatform)
    const cacheKey = `${clean}|${order.join(',')}`
    const cached = lruGet(this.searchCache, cacheKey)
    if (cached) return cached

    const settled = await Promise.allSettled(
      order.map(platform => this.adapters[platform].search(clean, signal)),
    )
    if (signal?.aborted) return []

    const all: DanmuCandidate[] = []
    for (const res of settled) {
      if (res.status === 'fulfilled' && Array.isArray(res.value)) {
        for (const cand of res.value) {
          lruSet(this.candidateIndex, cand.id, cand, 128)
          all.push(cand)
        }
      }
    }
    if (all.length) lruSet(this.searchCache, cacheKey, all, MAX_SEARCH_CACHE)
    return all
  }

  /**
   * TV range fetches need a usable candidate before the slowest source replies.
   * A title/year/type-exact hit ends the search immediately. Ambiguous results
   * and retries after an unusable hit wait for the bounded platform window.
   */
  private async searchCandidatesFast(
    keyword: string,
    aliases: string[],
    year: number | undefined,
    type: MediaType | undefined,
    preferredPlatform: DanmuPlatform | undefined,
    signal?: AbortSignal,
    stopOnStrongMatch = true,
  ): Promise<DanmuCandidate[]> {
    const clean = sanitizeSearchKeyword(keyword)
    if (!clean || signal?.aborted) return []
    const order = platformOrderFor(type, preferredPlatform)
    const cacheKey = `${clean}|${order.join(',')}`
    const cached = lruGet(this.searchCache, cacheKey)
    if (cached) return cached

    return new Promise(resolve => {
      const controllers = new Map<DanmuPlatform, AbortController>()
      const timers = new Map<DanmuPlatform, ReturnType<typeof setTimeout>>()
      const done = new Set<DanmuPlatform>()
      const results: DanmuCandidate[] = []
      let remaining = order.length
      let failures = 0
      let finished = false

      const abortAll = () => {
        for (const controller of controllers.values()) controller.abort()
      }
      const finish = (cacheFullSearch: boolean) => {
        if (finished) return
        finished = true
        signal?.removeEventListener('abort', abortPending)
        for (const timer of timers.values()) clearTimeout(timer)
        abortAll()
        if (cacheFullSearch && results.length) lruSet(this.searchCache, cacheKey, results, MAX_SEARCH_CACHE)
        resolve(results.slice())
      }
      const abortPending = () => finish(false)

      const complete = (platform: DanmuPlatform, candidates: DanmuCandidate[], failed = false) => {
        if (finished || done.has(platform)) return
        done.add(platform)
        const pendingTimer = timers.get(platform)
        if (pendingTimer) clearTimeout(pendingTimer)
        timers.delete(platform)
        if (failed) failures++
        if (Array.isArray(candidates)) {
          for (const candidate of candidates) {
            lruSet(this.candidateIndex, candidate.id, candidate, 128)
            results.push(candidate)
          }
          if (stopOnStrongMatch && candidates.some(candidate => isStrongMatch(candidate, clean, aliases, year, type, preferredPlatform))) {
            finish(false)
            return
          }
        }
        remaining--
        if (remaining <= 0) finish(failures === 0)
      }

      if (signal?.aborted) {
        finished = true
        resolve([])
        return
      }
      signal?.addEventListener('abort', abortPending, { once: true })

      for (const platform of order) {
        const controller = new AbortController()
        controllers.set(platform, controller)
        const timer = setTimeout(() => {
          controller.abort()
          complete(platform, [], true)
        }, TV_SEARCH_BUDGET_MS)
        timers.set(platform, timer)
        Promise.resolve()
          .then(() => this.adapters[platform].search(clean, controller.signal))
          .then(candidates => complete(platform, candidates), () => complete(platform, [], true))
      }
    })
  }

  private async getCandidateEpisodes(candidate: DanmuCandidate, signal?: AbortSignal): Promise<DanmuEpisodeLink[]> {
    const cached = lruGet(this.episodeListCache, candidate.id)
    if (cached) return cached
    const links = await this.adapters[candidate.platform].episodes(candidate, signal)
    if (!signal?.aborted && links.length) {
      lruSet(this.episodeListCache, candidate.id, links, MAX_EPISODE_LIST_CACHE)
    }
    return links
  }

  private async tryCandidate(
    candidate: DanmuCandidate,
    request: DanmuFetchRequest,
    range: DanmuRange | undefined,
    signal: AbortSignal,
    onEpisodeHint?: (hint: EpisodeHint) => void,
  ): Promise<DanmuFetchResult | null> {
    try {
      if (signal.aborted) return null
      const episodes = await this.getCandidateEpisodes(candidate, signal)
      if (signal.aborted) return null
      const episodeOptions = episodes.map((item, index) => ({ index, number: item.number, title: item.title }))
      const link = request.episodeIndex === undefined
        ? pickEpisodeLink(episodes, request.episode, request.episodeTitle, request.type === 'movie')
        : Number.isInteger(request.episodeIndex) ? episodes[request.episodeIndex] : undefined
      if (episodeOptions.length) {
        onEpisodeHint?.({
          candidateId: candidate.id,
          platform: candidate.platform,
          platformLabel: candidate.platformLabel,
          matchedTitle: candidate.title,
          episodeOptions,
          selectedEpisodeIndex: link ? episodes.indexOf(link) : undefined,
        })
      }
      if (!link) return null
      let raw = await this.adapters[candidate.platform].comments(link.url, signal, range)
      if (signal.aborted) return null
      if (range) raw = raw.filter(item => {
        const ms = Math.round(item.time * 100) * 10
        return ms >= range.startMs && ms < range.endMs
      })
      if (!raw.length) return null
      const { comments, totalRaw } = normalizeAndThinDanmu(raw, this.maxComments)
      if (!comments.length) return null
      return {
        comments,
        platform: candidate.platform,
        platformLabel: candidate.platformLabel,
        matchedTitle: candidate.title,
        candidateId: candidate.id,
        candidates: [],
        episodeOptions,
        selectedEpisodeIndex: episodes.indexOf(link),
        totalRaw,
      }
    } catch {
      return null
    }
  }

  private async firstCandidate(
    candidates: DanmuCandidate[],
    request: DanmuFetchRequest,
    range: DanmuRange,
    signal: AbortSignal,
    onEpisodeHint?: (hint: EpisodeHint) => void,
  ): Promise<DanmuFetchResult | null> {
    if (candidates.length === 1) return this.tryCandidate(candidates[0]!, request, range, signal, onEpisodeHint)
    if (signal.aborted) return null

    return new Promise(resolve => {
      const controllers: AbortController[] = []
      let remaining = candidates.length
      let finished = false
      const deadline = setTimeout(() => finish(null), TV_CANDIDATE_BUDGET_MS)
      const abortPending = () => finish(null)

      const finish = (result: DanmuFetchResult | null) => {
        if (finished) return
        finished = true
        clearTimeout(deadline)
        signal.removeEventListener('abort', abortPending)
        for (const controller of controllers) controller.abort()
        resolve(result)
      }

      signal.addEventListener('abort', abortPending, { once: true })
      for (const candidate of candidates) {
        const controller = new AbortController()
        controllers.push(controller)
        this.tryCandidate(candidate, request, range, controller.signal, onEpisodeHint).then(result => {
          if (finished) return
          if (result) {
            finish(result)
            return
          }
          remaining--
          if (remaining <= 0) finish(null)
        })
      }
    })
  }

  async fetch(request: DanmuFetchRequest, range?: DanmuRange): Promise<DanmuFetchResult> {
    const slot = request.requestKey || 'default'
    this.cancel(slot)
    const controller = new AbortController()
    this.inflight.set(slot, controller)
    const { signal } = controller

    try {
      const queryTitle = sanitizeSearchKeyword(request.keyword || request.title)
      if (!queryTitle) return { comments: [], candidates: [], totalRaw: 0 }

      const cacheKey = [
        request.workId ?? queryTitle,
        request.keyword ?? '',
        request.episode,
        request.episodeTitle ?? '',
        request.episodeIndex ?? '',
        request.platform ?? '',
        request.candidateId ?? '',
        range?.startMs ?? '',
        range?.endMs ?? '',
      ].join('|')

      const cached = lruGet(this.episodeCache, cacheKey)
      if (cached) return cached

      const aliases = [
        ...(request.originalTitle ? [request.originalTitle] : []),
        ...(request.aliases ?? []),
      ].filter(Boolean)

      const order = platformOrderFor(request.type, request.platform)

      // If caller selected a specific candidate already in memory, prioritize it first.
      const explicitCandidate = request.candidateId ? lruGet(this.candidateIndex, request.candidateId) : undefined

      const primarySearch = range && explicitCandidate ? [explicitCandidate]
        : range
          ? await this.searchCandidatesFast(queryTitle, aliases, request.year, request.type, request.platform, signal)
          : await this.searchCandidates(queryTitle, request.type, request.platform, signal)
      if (signal.aborted) return { comments: [], candidates: [], totalRaw: 0 }

      let pool = primarySearch
      let searchTitle = queryTitle
      const seasonless = stripSeasonSuffix(queryTitle)
      if (!pool.length && seasonless && seasonless !== queryTitle) {
        searchTitle = seasonless
        pool = range
          ? await this.searchCandidatesFast(seasonless, aliases, request.year, request.type, request.platform, signal)
          : await this.searchCandidates(seasonless, request.type, request.platform, signal)
        if (signal.aborted) return { comments: [], candidates: [], totalRaw: 0 }
      }

      const rankCandidates = (values: DanmuCandidate[]): DanmuCandidate[] => {
        const scored = values
          .map(cand => ({
            cand,
            score: scoreCandidate(cand, queryTitle, aliases, request.year, request.type, request.platform),
            orderIndex: order.indexOf(cand.platform),
          }))
          .filter(entry => entry.score >= 0)
          .sort((a, b) => b.score - a.score || a.orderIndex - b.orderIndex)

        // Deduplicate keeping top candidates across platforms (max 15 shown to user).
        const candidates: DanmuCandidate[] = []
        const seenIds = new Set<string>()
        if (explicitCandidate) {
          candidates.push(explicitCandidate)
          seenIds.add(explicitCandidate.id)
        }
        for (const entry of scored) {
          if (seenIds.has(entry.cand.id)) continue
          seenIds.add(entry.cand.id)
          candidates.push(entry.cand)
          if (candidates.length >= 15) break
        }
        return candidates
      }
      const preferredFirst = (candidates: DanmuCandidate[]) => request.platform
        ? candidates.filter(c => c.platform === request.platform).concat(candidates.filter(c => c.platform !== request.platform))
        : candidates
      const tried = new Set<string>()
      let episodeHint: EpisodeHint | undefined
      const rememberEpisodeHint = (hint: EpisodeHint) => {
        if (!episodeHint) episodeHint = hint
      }
      const attempt = async (candidates: DanmuCandidate[]): Promise<DanmuFetchResult | null> => {
        for (const candidate of candidates) tried.add(candidate.id)
        if (range && !explicitCandidate && candidates.length > 1) return this.firstCandidate(candidates, request, range, signal, rememberEpisodeHint)
        for (const candidate of candidates) {
          if (signal.aborted) return null
          const found = await this.tryCandidate(candidate, request, range, signal, rememberEpisodeHint)
          if (found) return found
        }
        return null
      }

      let uniqueCandidates = rankCandidates(pool)
      let found = await attempt(explicitCandidate ? [explicitCandidate] : preferredFirst(uniqueCandidates).slice(0, 3))
      if (!found && range && tried.size && !signal.aborted) {
        // An exact title does not guarantee comments. Restore cancelled searches without
        // selecting the same unusable hit again, and keep the normal search deadline.
        const fallback = await this.searchCandidatesFast(searchTitle, aliases, request.year, request.type, request.platform, signal, false)
        uniqueCandidates = rankCandidates([...pool, ...fallback])
        const alternatives = preferredFirst(uniqueCandidates).filter(candidate => !tried.has(candidate.id))
        found = await attempt(alternatives.slice(0, 3))
      }
      const summaries = uniqueCandidates.map(toSummary)
      if (signal.aborted) return { comments: [], candidates: summaries, totalRaw: 0 }
      if (found) {
        const result = { ...found, candidates: summaries }
        lruSet(this.episodeCache, cacheKey, result, MAX_EPISODE_CACHE)
        return result
      }

      // Empty provider responses also represent temporary outages. Let a rematch read them again.
      return { comments: [], candidates: summaries, totalRaw: 0, ...episodeHint }
    } finally {
      if (this.inflight.get(slot) === controller) this.inflight.delete(slot)
    }
  }
}
