import type { CustomSource, RouteRead } from './custom-routes'
import type { CloudDriveProvider, CloudDriveState } from './cloud-drives'
import { extra } from '../copy.extra'

// A cold JS site may initialize, search, then fetch multiple pages of episodes.
export const JS_PLUGIN_CATALOGUE_TIMEOUT_MS = 20_000

export function drpyCatalogueError(error: unknown): string | undefined {
  if (!(error instanceof Error)) return
  if (error.message.includes('站点请求失败（HTTP 403）')) return extra.drpyAccessDenied
  if (error.message.includes('drpy 二级没有返回影片信息')) return extra.drpyMissingDetail
}

export class EpisodeLoginRequiredError extends Error {
  constructor() { super(extra.episodeLoginRequired) }
}

export interface SpiderJarSpec { url: string; md5: string }
export interface TvBoxPlugin {
  kind: 'js' | 'jar'
  scope: string
  siteKey: string
  ext: string
  spec?: SpiderJarSpec
}
export type SpiderCall =
  | { action: 'home'; filter?: boolean }
  | { action: 'category'; id: string; page: string; filter?: boolean; extend?: Record<string, string> }
  | { action: 'search'; keyword: string; page: string; quick?: boolean }
  | { action: 'detail'; id: string }
  | { action: 'player'; flag: string; id: string; flags?: string[] }
  | { action: 'proxy'; params: Record<string, string> }

export interface SpiderResponse {
  text: string
  url: URL
  nativeMedia?: boolean
}
export interface SpiderReview {
  scope: string
  spec: SpiderJarSpec
  sha256: string
  approved: boolean
  shareCloud?: boolean
}
export interface LocalSpiders {
  readonly sniffFallbackDelayMs?: number
  configure?(sources: CustomSource[], signal?: AbortSignal): Promise<void>
  run(source: CustomSource, call: SpiderCall, signal?: AbortSignal): Promise<SpiderResponse>
  review?(scope: string, spec: SpiderJarSpec): Promise<SpiderReview>
  approve?(review: SpiderReview): Promise<void>
  cloudStates?(scopes: string[], signal?: AbortSignal): Promise<Record<string, CloudDriveState[]>>
  cloudAction?(scope: string, specs: SpiderJarSpec[], provider: CloudDriveProvider, action: 'login' | 'save' | 'logout', credential?: string): Promise<void>
  sniff?(url: URL, headers: Record<string, string>, signal?: AbortSignal): Promise<SpiderResponse>
  parse?(source: CustomSource, id: string, flag: string, parserIndex: number, signal?: AbortSignal): Promise<SpiderResponse>
  dispose?(): void
  releaseMemory?(): void
}

export type SpiderTransport = RouteRead
