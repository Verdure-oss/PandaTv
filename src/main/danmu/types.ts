import type { MediaType } from '../../contract/types'

export type DanmuPlatform = 'tencent' | 'iqiyi' | 'youku' | 'mango' | 'bilibili'

/**
 * Compact danmu tuple to minimize IPC serialization and renderer heap usage:
 * [timeSeconds, mode (1=scroll, 4=bottom, 5=top), rgbColorInt, text]
 */
export type DanmuTuple = readonly [number, 1 | 4 | 5, number, string]

export interface RawDanmuComment {
  time: number
  mode: 1 | 4 | 5
  color: number
  text: string
  likes?: number
}

export interface DanmuCandidate {
  id: string
  platform: DanmuPlatform
  platformLabel: string
  title: string
  year?: number
  type?: string
  episodeCount?: number
  mediaId: string
  aliases?: string[]
  extra?: unknown
}

export interface DanmuEpisodeLink {
  number: number | null
  title: string
  url: string
}

export interface DanmuEpisodeOption {
  index: number
  number: number | null
  title: string
}

export interface DanmuFetchRequest {
  workId?: string
  title: string
  originalTitle?: string
  aliases?: string[]
  year?: number
  type?: MediaType
  episode: number
  episodeTitle?: string
  episodeIndex?: number
  keyword?: string
  platform?: DanmuPlatform
  candidateId?: string
  requestKey?: string
}

export interface DanmuCandidateSummary {
  id: string
  platform: DanmuPlatform
  platformLabel: string
  title: string
  year?: number
  type?: string
  episodeCount?: number
}

export interface DanmuFetchResult {
  comments: DanmuTuple[]
  platform?: DanmuPlatform
  platformLabel?: string
  matchedTitle?: string
  candidateId?: string
  candidates: DanmuCandidateSummary[]
  episodeOptions?: DanmuEpisodeOption[]
  selectedEpisodeIndex?: number
  totalRaw: number
}

export const PLATFORM_LABELS: Record<DanmuPlatform, string> = {
  tencent: '腾讯视频',
  iqiyi: '爱奇艺',
  youku: '优酷',
  mango: '芒果TV',
  bilibili: '哔哩哔哩',
}

export const MAX_COMMENTS_PER_EPISODE = 10000
export const MAX_SEGMENTS_PER_EPISODE = 180
export const MAX_COMMENT_TEXT_LENGTH = 80
