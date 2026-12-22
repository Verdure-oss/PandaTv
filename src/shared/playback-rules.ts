import type { MediaItem, MediaType, Quality } from '../contract/types'
import { adultShelf } from '../main/adult'
import { REGIONS, REGION_GROUPS } from '../main/data/taxonomy'
import { sha256Hex } from './hash'
import { tvBoxEpisodeNumber } from './tvbox-episodes'

export interface PlaySource {
  key: string
  name: string
  api: string
  enabled: boolean
  priority: number
  adPaths: string[]
  fingerprints: number[][]
  excludedRecordIds?: string[]
}

export interface SourceRules {
  version: number
  verifiedAt: string
  maxDropRatio: number
  foreignBlockMaxSeconds: number
  sources: PlaySource[]
}

export interface RawVod {
  vod_id?: string | number
  vod_name?: string
  vod_year?: string | number
  type_name?: string
  vod_area?: string
  vod_play_from?: string
  vod_play_url?: string
}

export interface Episode {
  title: string
  url: string
  format: 'hls' | 'mp4'
  number?: number
  routePlay?: { flag: string; entry: string }
}

export interface Line {
  name: string
  episodes: Episode[]
}

export interface WorkHints {
  single?: boolean
  aliases?: string[]
  totalEpisodes?: number
}

const LANGUAGE = /(?:国语版?|普通话版?|粤语版?|英语版?|日语版?|韩语版?|泰语版?|中字|双语|高清|完整版|未删减版)$/
const CJK_DIGIT: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
function ordinal(raw: string): number | undefined {
  if (/^\d{1,3}$/.test(raw)) return Number(raw)
  const match = /^(?:([一二两三四五六七八九])?十)?([一二两三四五六七八九])?$/.exec(raw)
  if (!match || !raw) return undefined
  const tens = raw.includes('十') ? (match[1] ? CJK_DIGIT[match[1]]! : 1) * 10 : 0
  return tens + (match[2] ? CJK_DIGIT[match[2]]! : 0) || undefined
}

const INVISIBLE = /[​-‏‪-‮⁠﻿]/g
const squash = (raw: string) =>
  raw.normalize('NFKC').toLowerCase().replace(INVISIBLE, '').replace(/[\s·・:：!！?？,，。.'"“”‘’《》【】\[\]（）()_\-—~△]/g, '')

export function normalizedTitle(raw: string): string {
  return squash(raw).replace(LANGUAGE, '')
}

export interface TitleKey {
  base: string
  season: number
  dubbed: boolean
}

export function titleKey(raw: string): TitleKey {
  const flat = squash(raw)
  const plain = flat.replace(LANGUAGE, '')
  const season =
    /^(.+?)第([一二两三四五六七八九十\d]{1,3})季$/.exec(plain) ??
    /^(.+?)season(\d{1,2})$/.exec(plain) ??
    /^(.*\D)(\d{1,2})$/.exec(plain)
  const number = season ? ordinal(season[2]!) : undefined
  return season && number
    ? { base: season[1]!, season: number, dubbed: plain !== flat }
    : { base: plain, season: 1, dubbed: plain !== flat }
}

export function classifySourceType(raw: string): MediaType | undefined {
  if (/动漫|动画/.test(raw)) return 'anime'
  if (/纪录|记录/.test(raw)) return 'doc'
  if (/综艺|晚会|脱口秀|真人秀/.test(raw)) return 'variety'
  if (/片$|电影/.test(raw)) return 'movie'
  if (/剧$|剧集|电视|连续剧|短剧/.test(raw)) return 'tv'
  return undefined
}

export interface EpisodeRange {
  name: string
  first: number
  last: number
}

export function episodeRange(alias: string): EpisodeRange | undefined {
  const match = /^(.+?)\s*第?\s*(\d{1,4})\s*[-—~至]\s*(\d{1,4})\s*[集话]$/.exec(alias.normalize('NFKC').trim())
  if (!match || match[1] === '第') return undefined
  const first = Number(match[2])
  const last = Number(match[3])
  return first >= 1 && last >= first ? { name: match[1]!.trim(), first, last } : undefined
}

export function runOf(line: Line, range: EpisodeRange): Line | undefined {
  const numbered = line.episodes.filter(episode => episode.number != null && episode.number >= 1)
  if (numbered.length < line.episodes.length * 0.9 || !numbered.length) return undefined
  if (Math.max(...numbered.map(episode => episode.number!)) > line.episodes.length * 3 + 10) return undefined
  const times = new Map<number, number>()
  for (const episode of numbered) times.set(episode.number!, (times.get(episode.number!) ?? 0) + 1)
  const episodes = numbered
    .filter(episode => times.get(episode.number!) === 1 && episode.number! >= range.first && episode.number! <= range.last)
    .map(episode => ({ ...episode, number: episode.number! - range.first + 1 }))
  return episodes.length ? { name: line.name, episodes } : undefined
}

const NOT_FEATURE = /预告|解说|花絮|幕后|速看|精彩片段/
const COUNTRY_NAMES = new Set(REGIONS.tv.filter(value => !REGION_GROUPS.includes(value)))
const COUNTRY_ALIASES: Record<string, string> = { 大陆: '中国大陆', 内地: '中国大陆', 中国: '中国大陆', 香港: '中国香港', 台湾: '中国台湾' }
function countries(raw: string | undefined): string[] {
  return (typeof raw === 'string' ? raw : '')
    .normalize('NFKC')
    .split(/[\s/,，、;；|]+/)
    .map(value => COUNTRY_ALIASES[value] ?? value)
    .filter(value => COUNTRY_NAMES.has(value))
}

const REGION_NOTE = /\s*[（(][^（()）]{1,8}[)）]$/

export interface RecordMatch {
  range?: EpisodeRange
  weak?: boolean
  /** A catalogue summary may omit the URLs. Verify this match after resolving the detail. */
  requiresEpisodes?: boolean
}

export function matchRecord(item: MediaItem, raw: RawVod, hints: WorkHints = {}): RecordMatch | undefined {
  if (!raw.vod_name || NOT_FEATURE.test(raw.vod_name) || NOT_FEATURE.test(String(raw.type_name ?? '')) || adultShelf(String(raw.type_name ?? ''))) {
    return undefined
  }
  const year = Number.parseInt(String(raw.vod_year ?? ''), 10)
  const type = classifySourceType(String(raw.type_name ?? ''))
  const wantedCountries = countries(item.region)
  const sourceCountries = countries(raw.vod_area)
  if (wantedCountries.length && sourceCountries.length && !wantedCountries.some(value => sourceCountries.includes(value))) {
    return undefined
  }
  const plain = squash(raw.vod_name).replace(LANGUAGE, '')
  const keys = [raw.vod_name, ...(year > 1800 && plain.endsWith(String(year)) ? [plain.slice(0, -4)] : [])]
    .map(titleKey)
    .filter(key => key.base)
  const named = (title: string) => {
    const wanted = titleKey(title)
    return keys.some(key => key.base === wanted.base && key.season === wanted.season)
  }
  const aliases = hints.aliases ?? []

  const range = aliases.flatMap(alias => episodeRange(alias) ?? []).find(value => named(value.name))
  if (range && type === item.type && !(item.year && year && (range.first === 1 ? year !== item.year : year > item.year))) {
    const last = Math.max(range.last, hints.totalEpisodes ? range.first + hints.totalEpisodes - 1 : 0)
    return { range: { ...range, last } }
  }

  if (named(item.title)) {
    if (item.year && year && item.year !== year) return Math.abs(item.year - year) === 1 && type === item.type ? { weak: true } : undefined
    if (type !== item.type && !hints.single && (item.type === 'tv' || item.type === 'anime')) {
      if (/剧场版/.test(String(raw.type_name ?? '')) && !item.title.includes('剧场版')) return undefined
      if (!type && year) return { requiresEpisodes: true }
      return { weak: true, requiresEpisodes: true }
    }
    if (type && type !== item.type) {
      const sameYear = Boolean(item.year && year && item.year === year)
      const shelves: Partial<Record<MediaType, MediaType[]>> = { doc: ['variety', 'tv', 'movie'], variety: ['doc'] }
      if (!sameYear || !shelves[item.type]?.includes(type)) return undefined
    }
    if (!type && !year) return undefined
    return {}
  }

  const alias = aliases.some(value => !episodeRange(value) && named(value.replace(REGION_NOTE, '')))
  return alias && item.year && item.year === year && type === item.type ? { weak: true } : undefined
}

export function matchesItem(item: MediaItem, raw: RawVod, hints?: WorkHints): boolean {
  return Boolean(matchRecord(item, raw, hints))
}

export function searchTerms(title: string): string[] {
  const whole = title.replace(INVISIBLE, '').trim()
  const seasonless = whole.replace(/\s*(?:第[一二两三四五六七八九十\d]{1,3}季|season\s*\d{1,2})$|(\D)\d{1,2}$/i, '$1').trim()
  const chunks = seasonless.split(/[\s·・:：!！?？,，。'"“”‘’《》【】\[\]（）()_\-—~△]+/).filter(Boolean)
  const longest = chunks.reduce((best, chunk) => (chunk.length > best.length ? chunk : best), '')
  const distinctive = /[㐀-鿿]/.test(longest) ? longest.length >= 2 : longest.length >= 4
  return [...new Set([...(distinctive ? [longest] : []), seasonless, whole].filter(Boolean))]
}

export function workTerms(title: string, aliases: string[] = []): string[] {
  const serials = aliases.flatMap(alias => episodeRange(alias)?.name ?? [])
  const others = aliases
    .filter(alias => !episodeRange(alias) && /[㐀-鿿]/.test(alias))
    .map(alias => alias.replace(REGION_NOTE, ''))
    .slice(0, 2)
  return [...new Set([...searchTerms(title), ...serials.flatMap(searchTerms), ...others.map(alias => searchTerms(alias)[0]!).filter(Boolean)])]
}

export function hasEpisodeNumber(episode: Episode, entries: number) {
  const n = episode.number
  return (
    n != null &&
    n >= 1 &&
    n <= 10000 &&
    (n <= entries * 3 + 10 || /^(?:(?:第)?\d+(?:集|话|回)(?:已?完结|大结局|完)?|(?:EP|E)\d+)$/i.test(episode.title))
  )
}

/** Keep only unambiguous, playable episodes when category metadata is missing or disagrees. */
export function matchedLines(match: RecordMatch, lines: Line[], totalEpisodes?: number): Line[] {
  const { range } = match
  if (range) return lines.flatMap(line => runOf(line, range) ?? [])
  if (!match.requiresEpisodes) return lines
  return lines.flatMap(line => {
    // Exact-year feeds without a category can use named episodes or a mixed finale.
    if (!match.weak && line.episodes.length > 1) return [line]
    const episodes = line.episodes.filter(episode => hasEpisodeNumber(episode, line.episodes.length) &&
      (!totalEpisodes || episode.number! <= totalEpisodes) && !/剧场版/.test(episode.title))
    if (!episodes.length || new Set(episodes.map(episode => episode.number)).size !== episodes.length) return []
    return [{ ...line, episodes }]
  })
}

export type PlayEntry = Pick<Episode, 'url' | 'format' | 'routePlay'>

function directEntry(raw: string): PlayEntry | undefined {
  let url: URL
  try { url = new URL(raw.startsWith('//') ? 'https:' + raw : raw) } catch { return undefined }
  if (!['https:', 'http:'].includes(url.protocol)) return undefined
  const format = /\.m3u8$/i.test(url.pathname) ? 'hls' : /\.mp4$/i.test(url.pathname) ? 'mp4' : undefined
  return format ? { url: url.href, format } : undefined
}

export function parseLines(from: string, value: string, customEntry?: (raw: string, flag: string) => PlayEntry | undefined): Line[] {
  const names = from.split('$$$')
  return value.split('$$$').flatMap((blob, index) => {
    const name = names[index] ?? `线路 ${index + 1}`
    if (!customEntry && /yun/i.test(name)) return []
    const episodes: Episode[] = []
    for (const entry of blob.split('#')) {
      const separator = entry.indexOf('$')
      const title = separator >= 0 ? entry.slice(0, separator).trim() : ''
      const raw = (separator >= 0 ? entry.slice(separator + 1) : entry).trim().replaceAll('&amp;', '&')
      const target = customEntry ? customEntry(raw, name) : directEntry(raw)
      if (!target) continue
      if (title && /预告|先导片(?=[.\s【（(]|$)|片头|片尾|花絮|特辑|解说|彩蛋|幕后|速看|速读|\d+\s*分钟看完|品[《〈]|剧情梗概|整体评价|有声(?:书|小说)|影评|书评|精彩片段/.test(title)) continue
      const numberMatch = /^(?:第)?0*(\d+)(?:集|期|话|回)?(?:已?完结|大结局|完)?$/.exec(title) ?? /^(?:EP|E)0*(\d+)$/i.exec(title)
      const number = numberMatch ? Number(numberMatch[1]) : customEntry ? tvBoxEpisodeNumber(title) : undefined
      episodes.push({ title, ...target, ...(number !== undefined ? { number } : {}) })
    }
    if (!episodes.length) return []
    const numbered = episodes.every(episode => hasEpisodeNumber(episode, episodes.length))
    if (!numbered) return [{ name, episodes }]
    const mirrors: Array<Map<number, Episode>> = []
    const seen = new Set<string>()
    for (const episode of episodes) {
      const key = episode.number + ':' + episode.url
      if (seen.has(key)) continue
      seen.add(key)
      const mirror = mirrors.find(line => !line.has(episode.number!))
      if (mirror) mirror.set(episode.number!, episode)
      else mirrors.push(new Map([[episode.number!, episode]]))
    }
    return mirrors.map(mirror => ({ name, episodes: [...mirror.values()] }))
  })
}

const COUNTER = /^(?:第)?\d{1,4}(?:集|期|话|回)?$|^(?:EP|E)\d+$/i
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

interface Issue {
  date?: string
  rest: string
}
const issueCache = new WeakMap<Line, Issue[]>()

export function issueKey(title: string): Issue {
  const bare = title.replace(/[\s()（）[\]【】\-_.·:：]/g, '')
  const date = /(?:^|\D)(20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))(?!\d)/.exec(bare)?.[1]
  return date ? { date, rest: bare.replace(date, '').replace(/^第?期/, '') } : { rest: bare }
}

function issues(line: Line): Issue[] {
  let known = issueCache.get(line)
  if (!known) {
    known = line.episodes.map(episode => issueKey(episode.title))
    issueCache.set(line, known)
  }
  return known
}

const keyCache = new WeakMap<Line, string[]>()

export function positionalKeys(line: Line): string[] {
  const cached = keyCache.get(line)
  if (cached) return cached
  const labels = issues(line).map(({ date, rest }) => (date || rest ? (date ?? '') + ':' + rest : ''))
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const label of labels) {
    if (seen.has(label)) duplicates.add(label)
    seen.add(label)
  }
  const keys = line.episodes.map((entry, index) => {
    const label = labels[index]
    const identity = label && !duplicates.has(label) ? 'title:' + label : 'media:' + entry.url
    return sha256Hex(identity)
  })
  keyCache.set(line, keys)
  return keys
}

export function sameIssue(wanted: Episode, reference: Line, other: Line): Episode | undefined {
  const index = reference.episodes.indexOf(wanted)
  if (index < 0) return undefined
  const mine = issues(reference)
  const theirs = issues(other)
  const key = mine[index]!
  const once = (list: Issue[], test: (issue: Issue) => boolean) => {
    const hits = list.flatMap((issue, at) => (test(issue) ? [at] : []))
    return hits.length === 1 ? hits[0] : undefined
  }
  const pair = (test: (issue: Issue) => boolean) => (once(mine, test) === index ? once(theirs, test) : undefined)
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

export const qualityFor = (width: number, height: number): Quality | undefined =>
  width >= 3800 || height >= 2100
    ? '4K'
    : width >= 1900 || height >= 1000
      ? '1080P'
      : width >= 1200 || height >= 700
        ? '720P'
        : width >= 600 || height >= 400
          ? '480P'
          : undefined

export const qualityRank: Record<Quality, number> = { '4K': 4, '1080P': 3, '720P': 2, '480P': 1 }

export function manifestVariants(text: string, base: URL): Array<{ url: string; quality?: Quality; bandwidth: number }> {
  const lines = text.split(/\r?\n/).map(l => l.trim())
  return lines.flatMap((line, index) => {
    if (!line.startsWith('#EXT-X-STREAM-INF:') || !lines[index + 1] || lines[index + 1]!.startsWith('#')) return []
    let url: URL
    try {
      url = new URL(lines[index + 1]!, base)
    } catch {
      return []
    }
    if (!['http:', 'https:'].includes(url.protocol)) return []
    const size = /RESOLUTION=(\d+)x(\d+)/.exec(line)
    return [
      {
        url: url.href,
        quality: size ? qualityFor(Number(size[1]), Number(size[2])) : undefined,
        bandwidth: Number(/(?:^|[,:])BANDWIDTH=(\d+)/.exec(line)?.[1] ?? 0),
      },
    ]
  })
}

export function referenceLine(lines: Line[]): Line | undefined {
  const reliable = lines.filter(line => numbering(line).numeric || numbering(line).titled)
  return (reliable.length ? reliable : lines).reduce<Line | undefined>(
    (best, line) => (!best || numbering(line).count > numbering(best).count ? line : best),
    undefined,
  )
}

export function hlsPlaylistDuration(text: string): { duration?: number; fingerprint: string } {
  const lines = text.split(/\r?\n/).map(l => l.trim())
  let total = 0
  let count = 0
  const sig: string[] = []
  for (const line of lines) {
    if (!line.startsWith('#EXTINF:')) continue
    const sec = Number.parseFloat(line.slice(8).split(',')[0] ?? '')
    if (Number.isFinite(sec) && sec > 0) {
      total += sec
      count++
      sig.push(sec.toFixed(2))
    }
  }
  return {
    duration: count > 0 ? Math.round(total * 100) / 100 : undefined,
    fingerprint: sha256Hex(sig.join(',')),
  }
}
