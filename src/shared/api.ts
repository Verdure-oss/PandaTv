import type { DataSource, HistoryEntry, HomeFeed, MediaItem, Page, Person, Playback, Quality, Settings, UserState } from '../contract/types'
import type { AlignInput, AlignmentResult, SourceHealthSnapshot } from './rules/types'
import type { ResolvedAlignmentConfig, ResolvedBudgetConfig, ResolvedBufferConfig } from './rules/config'
import type { DanmuCandidateSummary, DanmuEpisodeOption, DanmuFetchResult, DanmuPlatform, DanmuTuple } from '../main/danmu/types'
import type { CustomRoutesApi } from './custom-routes'
import type { DrpyRoutesApi } from './drpy-routes'
import type { PlaybackMetric } from './playback-metrics'

export type { DanmuCandidateSummary, DanmuEpisodeOption, DanmuFetchResult, DanmuPlatform, DanmuTuple }
export type DesktopPlatform = 'win32' | 'darwin' | 'linux'
export type MobilePlatform = 'ios' | 'ipados' | 'android'
export type AppPlatform = DesktopPlatform | MobilePlatform
export interface DanmuRequestInput {
  id: string
  episode: number
  episodeTitle?: string
  episodeIndex?: number
  keyword?: string
  platform?: DanmuPlatform
  candidateId?: string
  requestKey?: string
}

export type Availability = Pick<MediaItem, 'episodes' | 'episodeNumbers' | 'episodeTitles' | 'episodeKeys'>
/** One of the people on a title's page. With an `id` their works can be listed; `photo` is absent when there is none. */
export type Credit = Person & { id?: string; photo?: string }
/**
 * A title as its detail page shows it. `people` are the few Douban puts on the title's own page
 * (directors, leading actors, heads of other departments), in its order; `cast` are the actors among them.
 */
export type Detail = MediaItem & { people?: Credit[] }
export type PersonInfo = { id: string; name: string; photo?: string }
/** The sources that carry an episode, best first, and the one it is playing from. */
export type PlaySources = { current?: string; manual?: boolean; list: { key: string; name: string }[] }
export type WindowState = { maximized: boolean; fullscreen: boolean }
export type StateAction =
  | { type: 'favorite'; id: string }
  | { type: 'favorite:remove'; id: string }
  | { type: 'history:record'; entry: HistoryEntry }
  | { type: 'history:remove'; id: string }
  | { type: 'history:restore'; entry: HistoryEntry }
  | { type: 'history:clear' }
  | { type: 'search:add'; query: string }
  | { type: 'search:clear' }
  | { type: 'settings'; patch: Partial<Settings> }
export type UpdateResult = { status: 'current' | 'available'; version: string; canOpenReleases?: boolean; canDownload?: boolean } | { status: 'unpublished' }
export type UpdateDownloadProgress = { transferred: number; total: number }
export type AppNotice = { code: string; message: string }
export type LibraryFailure = { id: string; code: string }
export type LibraryPage = Page<MediaItem> & { failures: LibraryFailure[]; pending: string[] }
export type SearchResults = { items: MediaItem[]; warning?: { code: string; message: string } }
export type StateRecovery = { needed: boolean; canRestore: boolean; canExport?: boolean }
export type PlaybackRuntimeRules = { alignment: ResolvedAlignmentConfig; buffer: ResolvedBufferConfig; budget: ResolvedBudgetConfig }
export type CastDevice = { id: string; name: string }
export type CastSession = { id: string; name: string; position: number; paused: boolean; stopped: boolean; resumed?: boolean }
export type CastMedia = Pick<Playback, 'url' | 'format'>
export type MobileCast = {
  kind: 'dlna'
  discover(): Promise<CastDevice[]>
  start(input: CastMedia & { deviceId: string; title: string; position: number }, signal?: AbortSignal): Promise<CastSession>
  control(id: string, action: 'play' | 'pause' | 'seek' | 'status' | 'stop', position?: number): Promise<CastSession>
} | {
  kind: 'airplay'
  prepare(input: CastMedia): Promise<{ id: string; url: string }>
  stop(id: string): Promise<void>
}

export interface PandaBridge {
  cast?: MobileCast
  routes: CustomRoutesApi
  drpy: DrpyRoutesApi
  data: Omit<DataSource, 'detail'> & {
    detail(id: string): Promise<Detail>
    /** Primary verified metadata, without waiting for optional credits and photos. */
    subject(id: string): Promise<MediaItem>
    libraryPage(ids: string[], cursor?: string, request?: string, cachedOnly?: boolean): Promise<LibraryPage>
    cancelLibrary(request: string): Promise<void>
    searchResults?(query: string): Promise<SearchResults>
    /** Catalogue-derived search terms for local initials completion; no film metadata. */
    titleHints(query: string): Promise<string[]>
    person(id: string): Promise<PersonInfo>
    /** Everything the person worked on, best rated first, a page at a time. */
    personWorks(id: string, cursor?: string): Promise<Page<MediaItem>>
    availability(id: string, preferredEpisode?: number, episodeKey?: string): Promise<Availability>
    retryPlayback(id: string, episode: number, quality?: Quality, failure?: 'probe' | 'stall'): Promise<Playback>
    /** Which sources carry the episode; the player offers them when there is more than one. */
    sources(id: string, episode: number, episodeKey?: string): Promise<PlaySources>
    playbackRules(): Promise<PlaybackRuntimeRules>
    prepareSwitch(id: string, episode: number, options: { quality: Quality; retry?: boolean; userRetry?: boolean; tryCooledLast?: boolean; failure?: 'probe' | 'stall'; from?: string; automatic?: boolean; episodeKey?: string; failedCandidates?: string[] }): Promise<Playback>
    acceptSwitch(id: string, episode: number, selectionId: number, episodeKey?: string): Promise<boolean>
    confirmPlayback(id: string, episode: number, lineKey: string, episodeKey?: string): Promise<void>
    /** Layered time alignment for a source switch. The renderer supplies frame scores, never thresholds. */
    align(input: AlignInput): Promise<AlignmentResult>
    /** The episode from the one source the viewer picked. */
    playbackFrom(id: string, episode: number, source: string, quality?: Quality): Promise<Playback>
    /** A home feed read after the one `home()` answered with, when it differs. */
    onHome(listener: (feed: HomeFeed) => void): () => void
    onCatalogueUpdate(listener: (id: string) => void): () => void
  }
  sources: {
    /** Read-only source health snapshot; no addresses, cookies or samples. */
    health(workId?: string): Promise<SourceHealthSnapshot>
    metrics(workId?: string): Promise<{ generatedAt: number; events: PlaybackMetric[] }>
    observe(sourceKey: string, playSeconds: number, stallSeconds: number): Promise<void>
  }
  danmu: {
    fetch(input: DanmuRequestInput): Promise<DanmuFetchResult>
    cancel(requestKey?: string): Promise<void>
  }
  user: {
    get(): Promise<UserState>
    dispatch(action: StateAction): Promise<UserState>
    subscribe(listener: (state: UserState) => void): () => void
    recovery(): Promise<StateRecovery>
    recover(restoreBackup: boolean): Promise<UserState>
    exportRecovery(): Promise<{ status: 'saved' | 'cancelled' }>
  }
  window: {
    minimize(): Promise<void>
    maximize(): Promise<void>
    close(): Promise<void>
    fullscreen(value: boolean): Promise<void>
    /** Android phones hand layout back to the native rotation when a text field needs the system IME. */
    requestNativeFullscreenOrientation?(): Promise<void>
    getState(): Promise<WindowState>
    subscribe(listener: (state: WindowState) => void): () => void
  }
  app: {
    platform: AppPlatform
    info(): Promise<{ version: string; platform: AppPlatform; arch: string }>
    checkUpdate(): Promise<UpdateResult>
    downloadUpdate(): Promise<boolean>
    installUpdate(): Promise<void>
    onUpdateProgress(listener: (progress: UpdateDownloadProgress) => void): () => void
    openReleases(): Promise<void>
    subscribe(listener: (notice: AppNotice) => void): () => void
    onBeforeClose(listener: () => void | Promise<void>): () => void
  }
}
declare global {
  interface Window {
    panda: PandaBridge
    __pandaHandleBack?: () => 'handled' | 'back' | 'exit' | 'default'
  }
}
