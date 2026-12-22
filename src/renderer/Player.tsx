import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Dialog } from '@base-ui/react/dialog'
import { Slider } from '@base-ui/react/slider'
import type Hls from 'hls.js'
import type { DanmuColorMode, MediaItem, Playback, Quality, Settings, Speed } from '../contract/types'
import type { IconName } from './icons/names'
import { DANMU_AREAS, DANMU_COLOR_MODES, DANMU_MAX_BLOCK_WORD_LENGTH, DANMU_MAX_BLOCK_WORDS, DANMU_SPEEDS, DEFAULT_DANMU, HISTORY_SAVE_SECONDS, OSD_MS, PLAYER_IDLE_MS, QUALITIES, SEARCH_QUERY_MAX, SEEK_STEP_SECONDS, SPEEDS, UNMUTE_VOLUME, VOLUME_STEP } from '../contract/constants'
import { clock, endPosition, episodeHeading, episodeToPlay, nextEpisode, resumePosition, showSkipIntro, speedButtonLabel, speedLabel, startPosition, upNextSeconds, volumeIcon } from '../contract/rules'
import { fmt, t } from '../contract/copy'
import { extra } from '../copy.extra'
import type { Availability, DanmuFetchResult, PlaySources } from '../shared/api'
import type { PlaybackRuntimeRules } from '../shared/api'
import { evaluateSwitch } from '../shared/rules/switch-budget'
import { shouldTakeOver } from '../shared/rules/buffer'
import type { BufferSample, BufferScene, FrameSample, SwitchEvent } from '../shared/rules/types'
import { dataAttr, Icon, IconButton, MediaImage, SelectMenu } from './components'
import { EpisodePicker } from './MobileEpisodes'
import { MobilePlayerPicker } from './MobilePlayerPicker'
import { DanmuOverlay } from './DanmuOverlay'
import { DanmuPicker } from './DanmuPicker'
import { AirPlayCasting, DlnaCasting } from './PlayerCasting'
import { usePlayerGestures } from './player-gestures'
import { playerPointerRatio } from './player-coordinates'
import { useFullscreenLayout } from './fullscreen-layout'
import { countBlockedDanmu } from './danmu-engine'
import { errorText, useCatalogueRevision, useNotify, useRemote, useUser } from './state'
import { back, dismissBackLayer, episodePath, go, useBackHandler } from './router'
import { bufferedRanges, needsStartupSeek, playbackBuffer, playbackHistory, playbackProgress, qualityInfoText, qualityLevelIndex, resolutionQuality } from './player-model'
import { createFrameRateState, sampleFrameRate } from './playback-adaptation'
import { playbackPreferences as sessionPreferences } from './playback-preferences'
import { StartupWatchdog } from './startup-watchdog'
import { beginPlaybackMetric, recordPlaybackMetric } from '../shared/playback-metrics'
import { manualSwitchOffset, scorePlaybackOffsets, videoFrameSample, waitForSeek } from './playback-alignment'
import { isAppleMobile, isMobilePlatform } from './device'
import { checkAbort } from './abort'

/** A source that has shown nothing this long after it was chosen is replaced. */
const START_MS = 15_000
/** A picture that stands still this long while nothing arrives is replaced the same way. */
const STALL_MS = 20_000
// A source that could not be chosen is asked for again by itself before the viewer is told:
// most such failures are a network that stumbled for a moment. Answers that asking again
// cannot change (no source carries the work or the episode) are shown at once.
const RESOLVE_TRIES = 2
const RESOLVE_AGAIN_MS = 800
const AUTO_LINE = '@automatic'
const SPEED_ITEMS = SPEEDS.map(value => ({ value, label: speedLabel(value) }))
const FINAL_ANSWERS: string[] = [extra.sourceUnavailable, extra.drpyAccessDenied, extra.drpyMissingDetail, extra.episodeLoginRequired,
  extra.noEpisode, extra.notFound, extra.invalidInput, extra.unsupportedPlayback, extra.linesExhausted, extra.customRouteNoneEnabled]
const finalAnswer = (error: unknown) => error instanceof Error && FINAL_ANSWERS.includes(error.message)
/** The next episode is prepared when this little of the current one is left. */
const PREPARE_NEXT_SECONDS = 90
const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value))
type ClockState = { position: number; duration: number; buffered: { start: number; end: number }[] }

function PlaybackError({ error, retry, lines, onChangeLine, portalContainer }: {
  error: unknown; retry(): void; lines?: PlaySources; onChangeLine?(key: string): void; portalContainer?: HTMLElement | null
}) {
  const message = lines?.manual ? extra.manualLineFailed : errorText(error)
  const mobile = isMobilePlatform(window.panda.app.platform)
  const alternatives = lines?.list.filter(entry => entry.key !== lines.current) ?? []
  const alternativeItems = alternatives.map(entry => ({ value: entry.key, label: entry.name }))
  if (lines?.manual) alternativeItems.unshift({ value: AUTO_LINE, label: extra.automaticLine })
  const missing = message === extra.sourceUnavailable || message === extra.noEpisode
  return <div className="player__error empty" role="alert">
    {!mobile && <Icon name="alert" size="xl" />}
    <p className="empty__text">{mobile && <Icon name={missing ? 'search-x' : 'alert'} />}{message}</p>
    {mobile ? <div className="player__recovery">
      <button type="button" className="btn btn--primary" onClick={retry}><Icon name="refresh" size="sm" />{t.action.retry}</button>
      {onChangeLine && alternativeItems.length > 0 && (typeof PointerEvent !== 'undefined'
        ? <MobilePlayerPicker className="btn" label={extra.chooseLine} value="" items={alternativeItems} onChange={onChangeLine}>
          {extra.chooseLine}<Icon name="chevron-down" size="sm" />
        </MobilePlayerPicker>
        : <SelectMenu className="btn" label={extra.chooseLine} align="center" value="" portalContainer={portalContainer}
          items={alternativeItems} onChange={onChangeLine}>
          {extra.chooseLine}<Icon name="chevron-down" size="sm" />
        </SelectMenu>)}
    </div> : <button className="btn" onClick={retry}>{t.action.retry}</button>}
  </div>
}

interface LocalDanmuSettings {
  enabled: boolean
  opacity: number
  fontSize: number
  area: number
  speed: number
  colorMode: DanmuColorMode
  blockWords: string[]
}

function localDanmuFrom(settings: Settings): LocalDanmuSettings {
  return {
    enabled: settings.danmuEnabled ?? DEFAULT_DANMU.enabled,
    opacity: settings.danmuOpacity ?? DEFAULT_DANMU.opacity,
    fontSize: settings.danmuFontSize ?? DEFAULT_DANMU.fontSize,
    area: settings.danmuArea ?? DEFAULT_DANMU.area,
    speed: settings.danmuSpeed ?? DEFAULT_DANMU.speed,
    colorMode: (settings.danmuColorMode ?? DEFAULT_DANMU.colorMode) as DanmuColorMode,
    blockWords: settings.danmuBlockWords ? [...settings.danmuBlockWords] : [...DEFAULT_DANMU.blockWords],
  }
}

function mergeLocalDanmu(current: LocalDanmuSettings, patch: Partial<Settings>): LocalDanmuSettings {
  return {
    enabled: patch.danmuEnabled ?? current.enabled,
    opacity: patch.danmuOpacity ?? current.opacity,
    fontSize: patch.danmuFontSize ?? current.fontSize,
    area: patch.danmuArea ?? current.area,
    speed: patch.danmuSpeed ?? current.speed,
    colorMode: patch.danmuColorMode ?? current.colorMode,
    blockWords: patch.danmuBlockWords ?? current.blockWords,
  }
}

function sameLocalDanmu(a: LocalDanmuSettings, b: LocalDanmuSettings): boolean {
  return a.enabled === b.enabled && a.opacity === b.opacity && a.fontSize === b.fontSize &&
    a.area === b.area && a.speed === b.speed && a.colorMode === b.colorMode &&
    a.blockWords.length === b.blockWords.length && a.blockWords.every((word, index) => word === b.blockWords[index])
}

export default function Player({
  id,
  episode: requested,
  requestedKey,
  embedded = false,
  fullscreenLayout,
  manualSelection = false,
  onEpisodeChange,
  onSelectEpisode,
}: {
  id: string
  episode: number
  requestedKey?: string
  embedded?: boolean
  fullscreenLayout?: boolean
  manualSelection?: boolean
  onEpisodeChange?: (episode: number, key?: string) => void
  onSelectEpisode?: (episode: number, key?: string, manual?: boolean) => void
}) {
  const { state } = useUser()
  const notify = useNotify()
  const history = useRef(state.history.find(entry => entry.id === id))
  const preferred = requested || Math.min(history.current?.episode ?? 1, 10000)
  const preferredKey = requested ? requestedKey : history.current?.episodeKey
  const item = useRemote(() => window.panda.data.subject(id), [id])
  const catalogueRevision = useCatalogueRevision(id)
  const availability = useRemote(() => window.panda.data.availability(id, preferred, preferredKey), [id, catalogueRevision, preferred, preferredKey], true)
  const [initial, setInitial] = useState<{ number: number; key?: string; catalogue?: Availability }>()
  useEffect(() => {
    if (initial || (!availability.data && !availability.error)) return
    const catalogue = availability.data
    const number = requested || (catalogue ? episodeToPlay(catalogue, preferred, preferredKey) : preferred)
    const key = requestedKey ?? (catalogue ? catalogue.episodeKeys?.[number - 1] : preferredKey)
    setInitial({ number, key, catalogue })
  }, [initial, requested, requestedKey, preferred, preferredKey, availability.data, availability.error])
  useEffect(() => {
    if (!embedded || !initial || !requested) return
    const key = requestedKey ?? availability.data?.episodeKeys?.[requested - 1]
    if (initial.number === requested && initial.key === key) return
    setInitial({ number: requested, key, catalogue: availability.data ?? initial.catalogue })
  }, [embedded, initial, requested, requestedKey, availability.data])
  const currentNumber = initial?.key && availability.data?.episodeKeys?.includes(initial.key)
    ? episodeToPlay(availability.data, initial.number, initial.key) : initial?.number
  useEffect(() => {
    if (currentNumber) onEpisodeChange?.(currentNumber, initial?.key)
  }, [currentNumber, initial?.key])
  const leaveLoading = () => {
    if (embedded) {
      if (dismissBackLayer()) return
      void window.panda.window.getState().then(s => {
        if (s.fullscreen) void window.panda.window.fullscreen(false).catch(error => notify(errorText(error)))
        else back('/')
      }, () => back('/'))
      return
    }
    back('/detail/' + id)
  }
  if (!item.data || !initial) {
    const Shell = embedded ? 'div' : 'main'
    return <Shell className="player" data-embedded={dataAttr(embedded)} data-mini={dataAttr(embedded && !fullscreenLayout)} aria-busy={!item.error} data-error={dataAttr(item.error)} data-waiting={dataAttr(!item.error)}>
      <header className="player__top"><IconButton name="arrow-left" className="icon-btn--lg" label={fullscreenLayout ? t.player.exitFullscreen : t.action.back} onClick={leaveLoading} /></header>
      <div className="player__center">{item.error ? <PlaybackError error={item.error} retry={item.reload} />
        : <span className="spinner" role="status" aria-label={extra.loading} />}</div>
    </Shell>
  }
  // A refresh can replace the reference line. Keep showing the last known episode when its
  // identity disappears, until the viewer explicitly picks another entry.
  const incompatible = initial.key ? !availability.data?.episodeKeys?.includes(initial.key)
    : initial.catalogue && availability.data?.episodeKeys !== undefined
  const catalogue = incompatible ? initial.catalogue : availability.data
  const media: MediaItem = { ...item.data, ...catalogue, ...(item.data.type === 'variety' ? { unit: '期' as const } : {}) }
  return <PlayerMedia
    key={embedded ? `${media.id}:${initial.number}:${initial.key ?? ''}` : undefined}
    item={media}
    requested={initial.number}
    episodeKey={initial.key}
    catalogueRevision={catalogueRevision}
    embedded={embedded}
    fullscreenLayout={fullscreenLayout}
    manualSelection={manualSelection}
    onSelectEpisode={onSelectEpisode}
  />
}

function PlayerMedia({
  item,
  requested,
  episodeKey,
  catalogueRevision,
  embedded = false,
  fullscreenLayout,
  manualSelection,
  onSelectEpisode,
}: {
  item: MediaItem
  requested: number
  episodeKey?: string
  catalogueRevision: number
  embedded?: boolean
  fullscreenLayout?: boolean
  manualSelection: boolean
  onSelectEpisode?: (episode: number, key?: string, manual?: boolean) => void
}) {
  const episode = episodeKey ? episodeToPlay(item, requested, episodeKey) : requested
  const { state, dispatch } = useUser()

  const notify = useNotify()
  const root = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const seekBar = useRef<HTMLDivElement>(null)
  const currentTimeLabel = useRef<HTMLTimeElement>(null)
  const seekDragging = useRef(false)
  const seekDragFrame = useRef(0)
  const seekDragPending = useRef<{ ratio: number; position: number } | null>(null)
  const inlinePress = useRef(false)
  const handoff = useRef<HTMLImageElement>(null)
  const handoffPending = useRef(false)
  const bridgeActive = useRef(false)
  // Keep the last source that showed a picture until a replacement shows one too.
  const activeSource = useRef<Playback | null>(null)
  const sourceHealthy = useRef(false)
  const playRequested = useRef(true)
  const notifiedSwitchFailure = useRef<number | null>(null)
  const requestedSpeed = useRef<Speed>(sessionPreferences.speed ?? state.settings.speed)
  const activeSpeed = useRef<Speed>(sessionPreferences.activeSpeed ?? requestedSpeed.current)
  const panel = useRef<HTMLDivElement>(null)
  const panelClose = useRef<HTMLButtonElement>(null)
  const hls = useRef<Hls | null>(null)
  const initialHistory = useRef(state.history.find(entry => entry.id === item.id))
  // Requested playhead on the last presented source's timeline during a handoff.
  const retryPosition = useRef<number | null>(null)
  const prepared = useRef<number | undefined>(undefined)
  const started = useRef(false)
  const savingAt = useRef(0)
  const switchEvents = useRef<SwitchEvent[]>([])
  const bufferSamples = useRef<BufferSample[]>([])
  const detachMedia = useRef<(() => void) | undefined>(undefined)
  const installed = useRef<{ source: Playback; offset: number; targetPosition: number; positionTries: number } | undefined>(undefined)
  /** Addresses rejected during the current recovery, until a replacement plays steadily. */
  const failedCandidates = useRef(new Set<string>())
  /** The last frame a healthy source showed, for aligning a switch away from a dead one. */
  const lastFrame = useRef<{ source: Playback; position: number; frame: FrameSample } | undefined>(undefined)
  /** Replaces the attached source's playback after it fails; set while a source is installed. */
  const failCurrent = useRef<(() => void) | undefined>(undefined)
  const [currentMedia, setCurrentMedia] = useState<Playback>()
  const noticeKey = JSON.stringify([item.id, episodeKey ?? requested])
  const lastNotice = useRef<string>(undefined)
  const [sourceNotice, setSourceNotice] = useState<string>()
  const cast = window.panda.cast
  const dlnaActive = useRef(false)
  const dlnaConnecting = useRef(false)
  const dlnaPosition = useRef<number | undefined>(undefined)
  const [casting, setCasting] = useState(false)
  const [airPlayFailed, setAirPlayFailed] = useState(false)
  const changeAirPlayAddress = useRef<(source: string, url?: string) => boolean>(undefined)
  const seekRevision = useRef(0)
  const pendingSwitch = useRef<AbortController | undefined>(undefined)
  const bufferScene = useRef<BufferScene>('playing')
  const playbackRules = useRef<PlaybackRuntimeRules | undefined>(undefined)
  const autoAdvanced = useRef(false)
  const mounted = useRef(true)
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const osdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const volumeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const handoffTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const startupWatch = useRef<StartupWatchdog | null>(null)
  const [quality, setQuality] = useState<Quality>(sessionPreferences.quality ?? state.settings.quality)
  const [speed, setSpeed] = useState<Speed>(activeSpeed.current)
  const [volume, setVolumeState] = useState(state.settings.volume)
  const [muted, setMuted] = useState(state.settings.muted)
  const [request, setRequest] = useState<{
    revision: number
    retry: boolean
    manualSelection?: boolean
    retainCurrent?: boolean
    userRetry?: boolean
    retryFailure?: 'probe' | 'stall'
    from?: string
    failedCandidates?: string[]
  }>({ revision: 0, retry: false, manualSelection })
  const requestMetric = useRef<ReturnType<typeof beginPlaybackMetric> | undefined>(undefined)
  const seekMetric = useRef<ReturnType<typeof beginPlaybackMetric> | undefined>(undefined)
  const playback = useRemote(() => {
    requestMetric.current?.('cancelled')
    const finish = beginPlaybackMetric(installed.current ? 'switch' : 'startup', { workId: item.id, episode: requested })
    requestMetric.current = finish
    const tryCooledLast = request.manualSelection && request.revision === 0
    const result = installed.current || request.revision > 0 || tryCooledLast ? window.panda.data.prepareSwitch(item.id, requested, {
      quality, episodeKey, from: request.from === AUTO_LINE ? undefined : request.from, automatic: request.from === AUTO_LINE,
      retry: request.retry, userRetry: request.retry && request.userRetry, failure: request.retry ? request.retryFailure : undefined,
      tryCooledLast, failedCandidates: request.failedCandidates,
    }) : window.panda.data.playback(item.id, requested, quality, episodeKey)
    return result.catch(error => { finish('failed'); throw error })
  }, [item.id, requested, episodeKey, quality, request.revision], true, request.revision)
  const [lines, setLines] = useState<PlaySources>()
  const [pendingLine, setPendingLine] = useState<string>()
  const [rejectedSwitch, setRejectedSwitch] = useState<{ revision: number; error: Error }>()
  const [resolveTries, setResolveTries] = useState(0)
  // The same cached error can recur in a later request. Track the request that triggered the retry.
  const [askedAgain, setAskedAgain] = useState<number | null>(null)
  const retryingRequest = askedAgain === request.revision
  // A failed manual choice is the viewer's answer, not a failure to ask again by itself.
  const manualFailed = Boolean(request.from && playback.error)
  const resolvingAgain = !manualFailed && Boolean(playback.error) && (retryingRequest || (!finalAnswer(playback.error) && resolveTries < RESOLVE_TRIES))
  useEffect(() => { sessionPreferences.observeDefaults(state.settings) }, [state.settings])
  useEffect(() => {
    let active = true
    void window.panda.data.playbackRules().then(value => { if (active) playbackRules.current = value }, () => {})
    return () => { active = false }
  }, [])
  useEffect(() => { setResolveTries(0); setPendingLine(undefined) }, [item.id, episode])
  useEffect(() => { if (playback.data) setResolveTries(0) }, [playback.data])
  useEffect(() => {
    if (!resolvingAgain || retryingRequest) return
    const timer = setTimeout(() => { setAskedAgain(request.revision); setResolveTries(value => value + 1); setRequest(value => ({ ...value, userRetry: false, retryFailure: undefined, revision: value.revision + 1 })) }, RESOLVE_AGAIN_MS)
    return () => clearTimeout(timer)
  }, [resolvingAgain, playback.error, request.revision, retryingRequest])
  const [paused, setPaused] = useState(false)
  const [waiting, setWaiting] = useState(true)
  const [ready, setReady] = useState(false)
  const [time, setTime] = useState<ClockState>({ position: 0, duration: 0, buffered: [] })
  const [dragPosition, setDragPosition] = useState<number | null>(null)
  const [hover, setHover] = useState(0)
  const [panelOpen, setPanelOpen] = useState(false)
  const [panelTab, setPanelTab] = useState<'episodes' | 'danmu'>('episodes')
  const legacyPicker = typeof WeakRef === 'undefined'
  const pickerButton = useRef<HTMLButtonElement>(null)
  const [danmuOpen, setDanmuOpen] = useState(false)
  const [danmuLoading, setDanmuLoading] = useState(false)
  const [danmuData, setDanmuData] = useState<DanmuFetchResult | null>(null)
  const [danmuKeyword, setDanmuKeyword] = useState('')
  const [danmuBlockInput, setDanmuBlockInput] = useState('')
  const [danmuQuery, setDanmuQuery] = useState<{ keyword?: string; candidateId?: string; episodeIndex?: number; revision: number }>({ revision: 0 })
  const [cancelled, setCancelled] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const fullscreenView = useFullscreenLayout(fullscreen, fullscreenLayout)
  const [idle, setIdle] = useState(false)
  const [osd, setOsd] = useState<{ name: IconName; text: string } | null>(null)
  const [levels, setLevels] = useState<{ quality: Quality; index: number; bitrate: number; width: number; height: number }[]>([])
  const [actualQuality, setActualQuality] = useState<Quality | undefined>()
  const [playedLevel, setPlayedLevel] = useState<{ width: number; height: number; bitrate: number }>()
  const [videoSize, setVideoSize] = useState<{ width: number; height: number }>()
  const hasAlternative = !lines?.manual && (lines?.list.length ?? 0) > 1
  const bridgingActiveLine = Boolean(bridgeActive.current && sourceHealthy.current && activeSource.current && started.current && video.current)
  const upcoming = nextEpisode(item, episode)
  const hasNext = upcoming !== undefined
  const switchError = rejectedSwitch?.revision === request.revision ? rejectedSwitch.error : undefined
  const error = resolvingAgain || bridgingActiveLine || (manualFailed && sourceHealthy.current) ? null : switchError ?? playback.error
  const busy = (!bridgingActiveLine && playback.loading) || waiting || (resolvingAgain && !bridgingActiveLine)
  const reconnecting = request.retry && !request.userRetry && handoffPending.current
  const hideControls = idle && !error && (!busy || reconnecting) && !casting
  const latest = useRef({ item, episode, settings: state.settings, panelOpen, danmuOpen, dragPosition, error, cancelled, volume, muted, hasAlternative, fullscreen, casting })
  latest.current = { item, episode, settings: state.settings, panelOpen, danmuOpen, dragPosition, error, cancelled, volume, muted, hasAlternative, fullscreen, casting }
  const [danmuLocal, setDanmuLocal] = useState<LocalDanmuSettings>(() => localDanmuFrom(state.settings))
  const danmuPending = useRef<Partial<Settings>>({})
  const danmuSaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    if (danmuSaveTimer.current !== undefined || Object.keys(danmuPending.current).length) return
    const next = localDanmuFrom(state.settings)
    setDanmuLocal(current => sameLocalDanmu(current, next) ? current : next)
  }, [state.settings])
  useEffect(() => () => {
    clearTimeout(danmuSaveTimer.current)
    danmuSaveTimer.current = undefined
    const patch = danmuPending.current
    danmuPending.current = {}
    if (Object.keys(patch).length) void dispatch({ type: 'settings', patch }).catch(() => {})
  }, [dispatch])
  const danmuEnabled = danmuLocal.enabled
  const danmuOpacity = danmuLocal.opacity
  const danmuFontSize = danmuLocal.fontSize
  const danmuArea = danmuLocal.area
  const danmuSpeed = danmuLocal.speed
  const danmuColorMode = danmuLocal.colorMode
  const danmuBlockWords = danmuLocal.blockWords
  const mini = Boolean(embedded && !fullscreenView)
  const platform = window.panda?.app.platform ?? 'win32'
  const mobile = isMobilePlatform(platform)
  const mobileWatch = embedded && mobile
  const mobileFullscreen = Boolean(mobileWatch && fullscreenView)
  const showExitFullscreen = fullscreen || mobileFullscreen
  const activeFullscreenGestures = mobileFullscreen && fullscreen
  const appleMobile = isAppleMobile(platform)
  useEffect(() => {
    const v = video.current
    if (!v || hideControls) return
    let raf = 0
    let lastSecond = -1
    const sync = () => {
      if (latest.current.dragPosition !== null) return
      const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0
      if (duration <= 0) return
      const ratio = Math.max(0, Math.min(1, (v.currentTime || 0) / duration))
      seekBar.current?.style.setProperty('--p-ratio', String(ratio))
      seekBar.current?.style.setProperty('--p', `${ratio * 100}%`)
      if (currentTimeLabel.current) currentTimeLabel.current.textContent = clock(v.currentTime || 0)
      lastSecond = Math.floor(v.currentTime || 0)
    }
    const stop = () => {
      if (raf) {
        cancelAnimationFrame(raf)
        raf = 0
      }
    }
    if (hideControls) {
      stop()
      return
    }
    const paint = () => {
      raf = 0
      if (document.hidden) return
      if (!v.paused && !v.ended && !v.seeking && latest.current.dragPosition === null) {
        const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0
        if (duration > 0) {
          const ratio = Math.max(0, Math.min(1, (v.currentTime || 0) / duration))
          seekBar.current?.style.setProperty('--p-ratio', String(ratio))
          seekBar.current?.style.setProperty('--p', `${ratio * 100}%`)
          const second = Math.floor(v.currentTime || 0)
          if (second !== lastSecond && currentTimeLabel.current) {
            lastSecond = second
            currentTimeLabel.current.textContent = clock(v.currentTime || 0)
          }
        }
      }
      raf = requestAnimationFrame(paint)
    }
    const start = () => {
      if (!raf && !document.hidden) {
        lastSecond = -1
        raf = requestAnimationFrame(paint)
      }
    }
    const onPause = () => { stop(); sync() }
    const onSeeked = () => sync()
    const onVisibility = () => {
      if (document.hidden) stop()
      else {
        sync()
        if (!v.paused && !v.ended && v.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) start()
      }
    }
    v.addEventListener('waiting', stop)
    v.addEventListener('playing', start)
    v.addEventListener('pause', onPause)
    v.addEventListener('ended', onPause)
    v.addEventListener('seeked', onSeeked)
    document.addEventListener('visibilitychange', onVisibility)
    sync()
    if (!v.paused && !v.ended && v.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) start()
    return () => {
      stop()
      v.removeEventListener('waiting', stop)
      v.removeEventListener('playing', start)
      v.removeEventListener('pause', onPause)
      v.removeEventListener('ended', onPause)
      v.removeEventListener('seeked', onSeeked)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [hideControls])
  const danmuOptions = useMemo(() => ({
    opacity: danmuOpacity,
    fontSize: danmuFontSize,
    area: danmuArea,
    speed: danmuSpeed,
    colorMode: danmuColorMode,
    blockWords: danmuBlockWords,
  }), [danmuOpacity, danmuFontSize, danmuArea, danmuSpeed, danmuColorMode, danmuBlockWords])
  const blockedDanmuCount = useMemo(() => countBlockedDanmu(danmuData?.comments ?? [], danmuBlockWords), [danmuData?.comments, danmuBlockWords])
  const episodeTitle = item.episodeTitles?.[episode - 1]
  const end = endPosition(currentMedia ?? {}, time.duration, state.settings)
  const upNext = !casting && time.duration > 0 ? upNextSeconds(time.position, end, { hasNext, autoNext: state.settings.autoNext, cancelled }) : null
  const choices = levels.length > 1 ? QUALITIES.filter(q => levels.some(level => level.quality === q)) : currentMedia?.qualities ?? []
  const shownQuality = actualQuality ?? currentMedia?.quality ?? (videoSize ? resolutionQuality(videoSize.width, videoSize.height) : undefined)
  const qualityInfo = qualityInfoText({ quality: shownQuality, width: playedLevel?.width ?? videoSize?.width, height: playedLevel?.height ?? videoSize?.height, bitrate: playedLevel?.bitrate })
  const level = muted ? 0 : volume

  const wake = () => {
    if (!mounted.current) return
    setIdle(false)
    clearTimeout(idleTimer.current)
    if (latest.current.casting) return
    idleTimer.current = setTimeout(() => {
      const current = latest.current
      const hovered = !mobile && Boolean(root.current?.querySelector('.player__top:hover, .player__bottom:hover, .danmu-pop:hover, :focus-visible'))
      const occupied = video.current?.paused || video.current?.seeking || current.panelOpen || current.danmuOpen || current.dragPosition !== null || current.error || document.querySelector('.menu, .cast-dialog, .line-sheet') || hovered
      if (occupied) wake()
      else setIdle(true)
    }, PLAYER_IDLE_MS)
  }
  const showOsd = (name: IconName, text: string) => {
    setOsd({ name, text }); clearTimeout(osdTimer.current)
    osdTimer.current = setTimeout(() => setOsd(null), OSD_MS)
  }
  const save = async (v = video.current, positionOverride?: number) => {
    if (!v || !started.current) return
    const current = latest.current
    const entry = playbackHistory(item.id, current.episode, dlnaPosition.current ?? positionOverride ?? v.currentTime, v.duration, nextEpisode(current.item, current.episode), Date.now(), current.item.episodeKeys)
    if (!entry) return
    if (episodeKey && entry.episode === current.episode) entry.episodeKey = episodeKey
    savingAt.current = Date.now()
    try { await dispatch({ type: 'history:record', entry }) }
    catch (error) { if (mounted.current) notify(errorText(error)) }
  }
  const saveVolume = async () => {
    clearTimeout(volumeTimer.current)
    try { await dispatch({ type: 'settings', patch: { volume: latest.current.volume, muted: latest.current.muted } }) }
    catch (error) { notify(errorText(error)) }
  }
  const setVolume = (next: number, show = false, mute = false) => {
    const value = clamp(next)
    latest.current.volume = value; latest.current.muted = mute
    setVolumeState(value); setMuted(mute)
    if (video.current) { video.current.volume = value; video.current.muted = mute }
    clearTimeout(volumeTimer.current)
    volumeTimer.current = setTimeout(() => void saveVolume(), 200)
    if (show) showOsd(volumeIcon(value, mute), Math.round((mute ? 0 : value) * 100) + '%')
    wake()
  }
  const mute = () => {
    const current = latest.current
    const off = !current.muted && current.volume > 0
    const value = current.volume === 0 && !off ? UNMUTE_VOLUME : current.volume
    setVolume(value, false, off)
    showOsd(volumeIcon(value, off), off ? t.player.mute : Math.round(value * 100) + '%')
  }
  /** Keeps a frame from the source that is playing, to align the next one against. */
  const captureFrame = (v = video.current) => {
    const source = activeSource.current
    if (!v || !source || !sourceHealthy.current) return
    const frame = videoFrameSample(v)
    if (frame.valid) lastFrame.current = { source, position: v.currentTime, frame }
  }
  const seekTo = (seconds: number) => {
    if (dlnaActive.current || dlnaConnecting.current) return
    const v = video.current
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return
    captureFrame(v)
    seekRevision.current++
    seekMetric.current?.('cancelled')
    seekMetric.current = beginPlaybackMetric('seek', { workId: item.id, episode, sourceKey: activeSource.current?.sourceKey })
    // A seek can arrive after metadata but before the candidate has shown its first frame.
    const position = clamp(seconds, 0, v.duration)
    const media = installed.current
    if (media) { media.targetPosition = position; media.positionTries = 0 }
    v.currentTime = position
    const offset = media && media.source !== activeSource.current ? media.offset : 0
    retryPosition.current = Math.max(0, position - offset)
    setTime(value => ({ ...value, position }))
    autoAdvanced.current = false
    wake()
  }
  const play = () => {
    if (dlnaActive.current || dlnaConnecting.current) return
    const v = video.current
    if (!v || error) return
    if (!ready) {
      playRequested.current = !playRequested.current
      setPaused(!playRequested.current)
      startupWatch.current?.setEnabled(playRequested.current)
      if (!playRequested.current) v.pause()
      wake()
      return
    }
    if (v.ended) seekTo(0)
    if (v.paused) {
      playRequested.current = true
      const fail = failCurrent.current
      void v.play().catch(reason => {
        if (reason.name !== 'NotAllowedError' && reason.name !== 'AbortError') fail?.()
      })
    } else {
      playRequested.current = false
      v.pause()
    }
    wake()
  }
  const startCast = (position: number) => {
    dlnaActive.current = true
    dlnaPosition.current = position
    setCasting(true)
    playRequested.current = false
    video.current?.pause()
    wake()
  }
  const endCast = (position: number) => {
    dlnaActive.current = false
    dlnaConnecting.current = false
    dlnaPosition.current = undefined
    if (!mounted.current) return
    setCasting(false)
    seekTo(position)
    void save(video.current, position)
  }
  const advanceEpisode = (manual: boolean) => {
    if (dlnaActive.current || dlnaConnecting.current) return
    const current = latest.current
    const target = nextEpisode(current.item, current.episode)
    if (target === undefined || autoAdvanced.current) return
    autoAdvanced.current = true
    void save()
    const nextKey = current.item.episodeKeys?.[target - 1]
    if (onSelectEpisode) onSelectEpisode(target, nextKey, manual)
    else go(episodePath(item.id, target, nextKey), { replace: true })
  }
  const next = () => advanceEpisode(true)
  // Where the next source takes over: where this one got to, or where it was meant to start
  // when it never showed a picture.
  const keepPosition = () => {
    const v = video.current
    if (v && sourceHealthy.current) retryPosition.current = v.currentTime
  }
  // An automatic retry after a real failure is not spending a switch budget: every line
  // address still has to be tried. Only the preventive low-buffer switch is rate-limited.
  const retry = (automatic = false, failure?: 'probe' | 'stall', failed?: Playback) => {
    setPendingLine(undefined)
    if (!automatic) failedCandidates.current.clear()
    // A second failure before sustained progress excludes the address. On the
    // first one let the resolver refresh the original line before falling back.
    const reconnect = failed?.candidateId && failure && (started.current || failed.drpy) && !failedCandidates.current.has(failed.candidateId)
    if (failed?.candidateId) failedCandidates.current.add(failed.candidateId)
    pendingSwitch.current?.abort()
    keepPosition()
    void save()
    const canBridge = Boolean(sourceHealthy.current && activeSource.current && started.current && video.current && video.current.readyState >= 2)
    // A failed candidate may have no decoded frames. Keep the snapshot from the last good line.
    handoffPending.current ||= Boolean(started.current && video.current && video.current.readyState >= 2)
    bridgeActive.current = canBridge
    setWaiting(!canBridge); setReady(canBridge)
    if (!automatic) setIdle(false)
    if (!automatic) setResolveTries(0)
    const rejected = failed?.candidateId ? [...failedCandidates.current].filter(id => !reconnect || id !== failed.candidateId) : undefined
    setRequest(value => ({ revision: value.revision + 1, retry: true, retainCurrent: automatic && canBridge && !failed,
      userRetry: !automatic, retryFailure: failure, failedCandidates: rejected }))
  }
  const changeLine = (key: string) => {
    const selected = lines?.manual ? lines.current : AUTO_LINE
    if ((key === selected && !error && !pendingLine) || key === pendingLine) return
    failedCandidates.current.clear()
    pendingSwitch.current?.abort()
    bufferSamples.current = []
    keepPosition()
    void save()
    if (sourceHealthy.current && video.current) playRequested.current = !video.current.paused
    const canBridge = Boolean(sourceHealthy.current && activeSource.current && started.current && video.current && video.current.readyState >= 2)
    handoffPending.current = canBridge
    bridgeActive.current = canBridge
    setWaiting(!canBridge); setReady(canBridge); setIdle(false)
    setResolveTries(0)
    setPendingLine(key)
    setRequest(value => ({ revision: value.revision + 1, retry: false, from: key }))
  }
  const changeQuality = (value: Quality) => {
    pendingSwitch.current?.abort()
    sessionPreferences.quality = value
    const target = qualityLevelIndex(levels, value)
    setRequest(request => ({ revision: request.revision, retry: false }))
    if (hls.current && target !== undefined && levels.length > 1) {
      const next = levels.find(level => level.index === target)
      hls.current.currentLevel = target; hls.current.autoLevelCapping = target; setActualQuality(value); setQuality(value)
      if (next) setPlayedLevel({ width: next.width, height: next.height, bitrate: next.bitrate })
      return
    }
    keepPosition()
    setQuality(value)
  }
  const changeSpeed = (value: Speed) => {
    sessionPreferences.speed = value
    sessionPreferences.activeSpeed = value
    requestedSpeed.current = value
    activeSpeed.current = value
    setSpeed(value)
    if (video.current) { video.current.defaultPlaybackRate = value; video.current.playbackRate = value }
  }
  const toggleFullscreen = () => {
    void window.panda.window.fullscreen(!showExitFullscreen).catch(error => notify(errorText(error)))
  }
  const flushDanmuSettings = () => {
    clearTimeout(danmuSaveTimer.current)
    danmuSaveTimer.current = undefined
    const patch = danmuPending.current
    danmuPending.current = {}
    if (Object.keys(patch).length) {
      void dispatch({ type: 'settings', patch }).catch(error => { if (mounted.current) notify(errorText(error)) })
    }
  }
  const updateDanmuSetting = (patch: Partial<Settings>) => {
    setDanmuLocal(current => mergeLocalDanmu(current, patch))
    danmuPending.current = { ...danmuPending.current, ...patch }
    clearTimeout(danmuSaveTimer.current)
    danmuSaveTimer.current = setTimeout(() => {
      danmuSaveTimer.current = undefined
      flushDanmuSettings()
    }, 300)
  }
  const addDanmuBlockWords = (raw: string) => {
    const incoming = raw
      .split(/[,，\n]+/)
      .map(part => part.trim().slice(0, DANMU_MAX_BLOCK_WORD_LENGTH))
      .filter(Boolean)
    if (!incoming.length) return
    const next = [...danmuBlockWords]
    const seen = new Set(next.map(w => w.toLowerCase()))
    let overflow = false
    for (const word of incoming) {
      const key = word.toLowerCase()
      if (seen.has(key)) continue
      if (next.length >= DANMU_MAX_BLOCK_WORDS) { overflow = true; break }
      seen.add(key)
      next.push(word)
    }
    if (overflow) notify(fmt(extra.danmuBlockLimit, { n: DANMU_MAX_BLOCK_WORDS }))
    if (next.length !== danmuBlockWords.length) updateDanmuSetting({ danmuBlockWords: next })
    setDanmuBlockInput('')
  }
  const removeDanmuBlockWord = (word: string) => {
    const target = word.toLowerCase()
    updateDanmuSetting({ danmuBlockWords: danmuBlockWords.filter(w => w.toLowerCase() !== target) })
  }
  const clearDanmuBlockWords = () => {
    if (danmuBlockWords.length) updateDanmuSetting({ danmuBlockWords: [] })
  }
  const toggleDanmu = () => {
    const nextEnabled = !danmuEnabled
    updateDanmuSetting({ danmuEnabled: nextEnabled })
    showOsd('subtitles', nextEnabled ? extra.danmuOn : extra.danmuOff)
    if (!nextEnabled) {
      setDanmuOpen(false)
      setDanmuQuery(query => ({ ...query, revision: 0 }))
    }
    wake()
  }
  const leave = () => {
    if (embedded && dismissBackLayer()) return
    if (embedded && latest.current.fullscreen) {
      void window.panda.window.fullscreen(false).catch(error => notify(errorText(error)))
      return
    }
    pendingSwitch.current?.abort()
    void window.panda.danmu?.cancel('player').catch(() => {})
    void save()
    void window.panda.window.fullscreen(false).catch(error => notify(errorText(error)))
    back(embedded ? '/' : '/detail/' + item.id)
  }
  const pip = async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture()
      else if (video.current && ready) await video.current.requestPictureInPicture()
    } catch { notify(extra.unavailable) }
  }
  const controls = useRef({ save, saveVolume, play, seekTo, mute, next, leave, toggleFullscreen, toggleDanmu, setVolume, wake })
  controls.current = { save, saveVolume, play, seekTo, mute, next, leave, toggleFullscreen, toggleDanmu, setVolume, wake }

  useEffect(() => {
    if (!playback.error || resolvingAgain) return
    if (notifiedSwitchFailure.current === request.revision) return
    if (!bridgingActiveLine && !request.from) return
    notifiedSwitchFailure.current = request.revision
    handoffPending.current = false
    bridgeActive.current = false
    setPendingLine(undefined)
    setWaiting(false)
    if (!sourceHealthy.current) return
    setReady(true)
    if (request.from) notify(extra.lineSwitchFailed)
  }, [bridgingActiveLine, playback.error, resolvingAgain, request.from, request.revision, notify])

  useEffect(() => {
    mounted.current = true
    const playerRoot = root.current
    const removeFlush = window.panda.app.onBeforeClose(async () => { await controls.current.save(); await controls.current.saveVolume() })
    const removeWindow = window.panda.window.subscribe(value => setFullscreen(value.fullscreen))
    void window.panda.window.getState().then(value => setFullscreen(value.fullscreen)).catch(error => notify(errorText(error)))
    let lastXY = ''
    const move = (event: globalThis.PointerEvent) => {
      if (mobile && event.pointerType !== 'mouse') return
      const xy = event.clientX + ':' + event.clientY
      if (xy !== lastXY) { lastXY = xy; controls.current.wake() }
    }
    const keyboard = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || latest.current.panelOpen || document.querySelector('.menu[data-open], .cast-dialog, .episode-sheet, .line-sheet')) return
      const target = event.target as HTMLElement
      if (event.key !== 'Escape' && target.closest('.danmu-pop')) return
      const onSlider = Boolean(target.closest('.slider'))
      if (!onSlider && target.matches('input,textarea,[contenteditable=true]') && !(event.key === 'Escape' && latest.current.danmuOpen)) return
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key
      if (key !== 'Escape' && (dlnaActive.current || dlnaConnecting.current || (latest.current.casting && ![' ', 'k', 'ArrowLeft', 'ArrowRight'].includes(key)))) return
      if (key === ' ' && target.closest('button,a')) return
      if (event.repeat && [' ', 'k', 'm', 'd', 'f', 'n', 'Escape'].includes(key)) {
        event.preventDefault()
        return
      }
      const actions = controls.current
      actions.wake()
      if (key === ' ' || key === 'k') actions.play()
      else if (onSlider && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(key)) return
      else if (key === 'ArrowLeft' || key === 'ArrowRight') {
        const forward = key === 'ArrowRight'
        actions.seekTo((video.current?.currentTime ?? 0) + (forward ? 1 : -1) * SEEK_STEP_SECONDS)
        showOsd(forward ? 'forward' : 'rewind', fmt(t.player.seconds, { n: SEEK_STEP_SECONDS }))
      } else if (key === 'ArrowUp' || key === 'ArrowDown') actions.setVolume((latest.current.muted ? 0 : latest.current.volume) + (key === 'ArrowUp' ? VOLUME_STEP : -VOLUME_STEP), true)
      else if (key === 'm') actions.mute()
      else if (key === 'd') actions.toggleDanmu()
      else if (key === 'f') actions.toggleFullscreen()
      else if (key === 'n') actions.next()
      else if (key === 'Escape') {
        if (latest.current.danmuOpen) {
          setDanmuOpen(false)
          playerRoot?.querySelector<HTMLButtonElement>('.player__danmu-cfg')?.focus({ preventScroll: true })
          event.preventDefault()
          return
        }
        void window.panda.window.getState().then(value => {
          if (!value.fullscreen) actions.leave()
          else return window.panda.window.fullscreen(false)
        }).catch(error => notify(errorText(error)))
      }
      else return
      event.preventDefault()
    }
    document.addEventListener('keydown', keyboard)
    playerRoot?.addEventListener('pointermove', move)
    controls.current.wake()
    return () => {
      mounted.current = false
      removeFlush(); removeWindow()
      document.removeEventListener('keydown', keyboard)
      playerRoot?.removeEventListener('pointermove', move)
      clearTimeout(idleTimer.current); clearTimeout(osdTimer.current); clearTimeout(volumeTimer.current); clearTimeout(handoffTimer.current)
      void controls.current.saveVolume()
      if (!embedded && !location.hash.startsWith('#/play/')) void window.panda.window.fullscreen(false)
    }
  }, [])

  useBackHandler(fullscreen && !mobileWatch, () => {
    void window.panda.window.fullscreen(false).catch(error => notify(errorText(error)))
  })
  useBackHandler(danmuOpen, () => setDanmuOpen(false))
  useBackHandler(panelOpen, () => setPanelOpen(false))

  useEffect(() => {
    if (!panelOpen || !legacyPicker) return
    const current = panel.current?.querySelector<HTMLElement>('[data-current]') ?? panelClose.current
    current?.focus()
    return () => pickerButton.current?.focus()
  }, [panelOpen, legacyPicker])

  useEffect(() => {
    if (casting) {
      setDanmuOpen(false)
      setSourceNotice(undefined)
    }
    wake()
  }, [panelOpen, danmuOpen, casting, fullscreen])

  useEffect(() => {
    setDanmuData(null)
    setDanmuKeyword('')
    setDanmuQuery({ revision: 0 })
  }, [item.id, episode])

  useEffect(() => {
    if ((!danmuEnabled && !danmuQuery.revision) || !window.panda?.danmu) {
      setDanmuLoading(false)
      void window.panda?.danmu?.cancel('player').catch(() => {})
      return
    }
    let active = true
    setDanmuLoading(true)
    void window.panda.danmu.fetch({
      id: item.id,
      episode,
      episodeTitle,
      episodeIndex: danmuQuery.episodeIndex,
      keyword: danmuQuery.keyword,
      candidateId: danmuQuery.candidateId,
      requestKey: 'player',
    }).then(result => {
      if (active) setDanmuData(result)
    }, () => {
      if (active) setDanmuData({ comments: [], candidates: [], totalRaw: 0 })
    }).finally(() => {
      if (active) setDanmuLoading(false)
    })
    return () => {
      active = false
      void window.panda?.danmu?.cancel('player').catch(() => {})
    }
  }, [danmuEnabled, item.id, episode, episodeTitle, danmuQuery.keyword, danmuQuery.candidateId, danmuQuery.episodeIndex, danmuQuery.revision])

  useEffect(() => () => {
    pendingSwitch.current?.abort()
    detachMedia.current?.()
    detachMedia.current = undefined
    installed.current = undefined
    activeSource.current = null
  }, [])

  useEffect(() => {
    const v = video.current
    const source = playback.data
    if (!v || !source || playback.loading || playback.error || source === installed.current?.source) return
    const controller = new AbortController()
    pendingSwitch.current = controller
    const { signal } = controller
    const initialize = async () => {
      const nativeHls = appleMobile && Boolean(v.canPlayType('application/vnd.apple.mpegurl'))
      const origin = activeSource.current
      const fromKey = origin?.sourceKey
      const originAttached = origin === installed.current?.source
      let offset = 0
      // A dead source can keep its clock but no longer seek: align against the last frame it
      // actually decoded. A source that never showed a picture has no anchor to check.
      if (origin && fromKey && source.sourceKey && fromKey !== source.sourceKey) {
        const rules = playbackRules.current ?? await window.panda.data.playbackRules()
        // A manual switch to or from the built-in DRPY route, or between built-in
        // routes, trusts matching durations when frame verification finds no match.
        // Imported third-party routes otherwise rejected every switch between
        // different encodes of the same episode.
        const manualBuiltin = Boolean(pendingLine && request.from === pendingLine && originAttached &&
          (source.builtinDrpy || origin.builtinDrpy || (source.builtIn && origin.builtIn)))
        const measuredFrom = originAttached && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : undefined
        const fromDuration = measuredFrom ?? origin.duration
        const endpoint = (sourceKey: string, duration: number | undefined, declared: Playback['durationSource'], fingerprint?: string) => {
          const measured = duration !== undefined && Number.isFinite(duration) && duration > 0
          const durationSource: 'hls-extinf' | 'mp4-moov' | 'media-element' | 'missing' =
            measured && (declared === 'hls-extinf' || declared === 'mp4-moov') ? declared
              : measured ? 'media-element' : 'missing'
          return { sourceKey, ...(measured ? { duration } : {}), durationSource, fingerprint }
        }
        const from = endpoint(fromKey, fromDuration, origin.durationSource, origin.manifestFingerprint)
        // A seek during frame verification invalidates the old anchor. The old media
        // stays attached and retains its clock, event handlers and playback intent.
        alignment: for (;;) {
          checkAbort(signal)
          if (v.seeking && sourceHealthy.current) await waitForSeek(v, signal)
          // Only a source that is still healthy can be sampled now; a failed one supplies
          // the frame it decoded last, together with the position that frame belongs to.
          const anchor = !sourceHealthy.current && lastFrame.current?.source === origin ? lastFrame.current : undefined
          const revision = seekRevision.current
          const position = anchor?.position ?? (originAttached ? v.currentTime : retryPosition.current ?? 0)
          let toDuration = source.duration
          let toSource = source.durationSource
          let decodedDuration: number | undefined
          for (let pass = 0; ; pass++) {
            const input = {
              workId: item.id, episode, position,
              from,
              to: endpoint(source.sourceKey, toDuration, toSource, source.manifestFingerprint),
              capability: 'frames' as const,
              elapsedMs: 0,
            }
            let verdict = await window.panda.data.align(input)
            checkAbort(signal)
            if (revision !== seekRevision.current) continue alignment
            if (verdict.candidateOffsets?.length) {
              const frame = anchor?.frame ?? (originAttached ? videoFrameSample(v) : undefined)
              if (!frame || (!frame.valid && !manualBuiltin)) throw new Error('frames-unavailable')
              const samplePosition = anchor?.position ?? v.currentTime
              const measured = await scorePlaybackOffsets(source, samplePosition,
                verdict.candidateOffsets.slice(0, rules.alignment.sampleLimit), frame, rules.alignment.frameBudgetMs, START_MS, signal, nativeHls,
                rules.alignment.similarityThreshold)
              checkAbort(signal)
              if (revision !== seekRevision.current) continue alignment
              decodedDuration = measured.decodedDuration
              verdict = await window.panda.data.align({ ...input, position: samplePosition, samples: measured.samples, elapsedMs: measured.elapsedMs })
            }
            // A line without a declared duration (usually MP4) only reveals its length
            // after sampling. Retry once with that measurement so a duration-derived
            // offset (for example an ad-prefixed third-party cut) is sampled too.
            if (pass === 0 && verdict.reason === 'no-match' && (toDuration === undefined || toSource === 'missing') &&
                decodedDuration !== undefined && Number.isFinite(decodedDuration) && decodedDuration > 0 && from.duration !== undefined) {
              toDuration = decodedDuration
              toSource = 'media-element'
              continue
            }
            checkAbort(signal)
            if (revision !== seekRevision.current) continue alignment
            const manualSwitch = Boolean(pendingLine && request.from === pendingLine && originAttached)
            // An explicit line switch keeps the clock when the rules judged both durations
            // consistent but frame samples found no match (watermarks, inserted ads or
            // re-encoded cuts). Different-length cuts still fail the duration judge.
            const accepted = manualSwitchOffset(verdict, manualBuiltin, manualSwitch, fromDuration, decodedDuration, rules.alignment)
            recordPlaybackMetric({ stage: 'alignment', outcome: accepted !== undefined ? 'ready' : 'rejected',
              at: Date.now(), elapsedMs: verdict.elapsedMs, workId: item.id, episode, sourceKey: source.sourceKey,
              reason: accepted === undefined ? verdict.reason : undefined, offsetSeconds: accepted, fromDuration, toDuration: decodedDuration ?? toDuration })
            if (accepted === undefined) throw new Error(verdict.reason ?? 'no-match')
            offset = accepted
            break alignment
          }
        }
      }
      const Hls = source.format === 'hls' && !nativeHls ? (await import('hls.js')).default : undefined
      checkAbort(signal)
      if (source.selectionId !== undefined && !await window.panda.data.acceptSwitch(item.id, requested, source.selectionId, episodeKey)) throw new Error(extra.lineSwitchFailed)
      checkAbort(signal)
      if (request.retainCurrent && sourceHealthy.current && origin?.candidateId && origin.candidateId === source.candidateId) {
        handoffPending.current = false
        bridgeActive.current = false
        setReady(true)
        setWaiting(!v.paused && v.readyState < HTMLMediaElement.HAVE_FUTURE_DATA)
        return
      }
      if (sourceHealthy.current) { captureFrame(v); keepPosition() }
      const position = retryPosition.current
      const startAt = position === null ? resumePosition(initialHistory.current, episode, episodeKey) || startPosition(source, latest.current.settings)
        : Math.max(0, position + offset)
      retryPosition.current ??= startAt
      detachMedia.current?.()
      const media = { source, offset, targetPosition: startAt, positionTries: 0 }
      installed.current = media
      const finishRequest = requestMetric.current
      const finishFrame = beginPlaybackMetric('first-frame', { workId: item.id, episode, sourceKey: source.sourceKey, format: source.format })
      let finishStall: ReturnType<typeof beginPlaybackMetric> | undefined
      setCurrentMedia(source)
      if (!source.builtIn) setSourceNotice(undefined)
      started.current = false
      sourceHealthy.current = false
      setWaiting(true); setReady(false); setPaused(!playRequested.current); setLevels([]); setActualQuality(source.quality); setPlayedLevel(undefined); setVideoSize(undefined)
      v.volume = latest.current.volume; v.muted = latest.current.muted
      v.defaultPlaybackRate = activeSpeed.current; v.playbackRate = activeSpeed.current
      let active = true, failed = false, recovered = false, positioned = false, sourceStarted = false, progressAt = Date.now()
      bufferScene.current = 'playing'
      let frameState = createFrameRateState()
      let lastPosition = -1
      let recoveryProgressFrom: number | undefined
      let lastHealthAt = Date.now()
      let lastHealthPosition = v.currentTime
      let waitingAt: number | undefined
      let nextHealthFlush = Date.now() + 5000
      let healthPlaySeconds = 0
      let healthStallSeconds = 0
      bufferSamples.current = [{ at: Date.now(), ahead: 0, position: v.currentTime }]
      const alive = () => { progressAt = Date.now() }
      const listeners: Array<[string, EventListener]> = []
      const on = (name: string, listener: () => void) => { v.addEventListener(name, listener); listeners.push([name, listener]) }
      let address = source.url
      let reattaching = false
      let reattachTimeout: ReturnType<typeof setTimeout> | undefined
      // Both a new AirPlay URL and a decoder reset can emit a synthetic pause
      // and reset the element clock. Keep the requested position until a frame arrives.
      const beginReattach = () => {
        reattaching = true
        positioned = false
        sourceStarted = false
        media.positionTries = 0
        setReady(false)
        setWaiting(true)
        alive()
        clearTimeout(reattachTimeout)
        reattachTimeout = setTimeout(() => fail(), START_MS)
      }
      const changeAddress = (mediaUrl: string, url = mediaUrl) => {
        if (!active || failed || source.url !== mediaUrl) return false
        if (address === url) return true
        if (!reattaching) {
          media.targetPosition = v.currentTime
          playRequested.current = !v.paused
        }
        beginReattach()
        address = url
        setAirPlayFailed(false)
        v.src = url
        return true
      }
      if (appleMobile && !Hls) changeAirPlayAddress.current = changeAddress
      const refresh = () => {
        if (!active || reattaching) return
        const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0
        if (handoffPending.current && !sourceStarted) return
        setTime({ position: v.currentTime || 0, duration, buffered: bufferedRanges(v.buffered, duration) })
      }
      const fail = () => {
        if (!active || failed) return
        if (dlnaActive.current || dlnaConnecting.current) return
        if (address !== source.url) {
          changeAddress(source.url)
          setAirPlayFailed(true)
          return
        }
        failed = true
        finishRequest?.('failed', { sourceKey: source.sourceKey, format: source.format })
        finishFrame('failed')
        setSourceNotice(undefined)
        captureFrame(v)
        keepPosition()
        sourceHealthy.current = false
        v.pause()
        retry(true, started.current ? 'stall' : 'probe', source)
      }
      const recoverHls = () => {
        if (!active || failed || dlnaActive.current || dlnaConnecting.current) return
        const instance = hls.current
        if (!instance || recovered) return fail()
        recovered = true
        // Reattaching the decoder already retries this address. A second failure
        // before playback stabilizes should move on to the next candidate.
        if (source.candidateId) failedCandidates.current.add(source.candidateId)
        if (sourceStarted) {
          captureFrame(v)
          keepPosition()
          void save()
          media.targetPosition = v.currentTime
          sourceHealthy.current = false
        }
        beginReattach()
        try { instance.recoverMediaError() } catch { fail() }
      }
      failCurrent.current = fail
      const startup = new StartupWatchdog(START_MS, () => { if (active && !sourceStarted && playRequested.current) fail() })
      startupWatch.current = startup
      const advance = () => {
        if (dlnaActive.current || dlnaConnecting.current) return
        const current = latest.current
        if (current.settings.autoNext && !current.cancelled) advanceEpisode(false)
        else v.pause()
        void save()
      }
      on('loadedmetadata', () => {
        if (v.videoWidth > 0 && v.videoHeight > 0) setVideoSize({ width: v.videoWidth, height: v.videoHeight })
        if (!Number.isFinite(v.duration) || v.duration <= 0) return fail()
        v.defaultPlaybackRate = activeSpeed.current; v.playbackRate = activeSpeed.current
        setSpeed(activeSpeed.current)
        if (!reattaching) setReady(true)
        if (!positioned) {
          positioned = true
          // hls.js has already started there; a file is moved to it here.
          const target = clamp(media.targetPosition, 0, Math.max(0, v.duration - 0.1))
          if (target > 0 && (reattaching || Math.abs(v.currentTime - target) > (v.paused ? 0.1 : 1))) v.currentTime = target
        }
        refresh()
        if (playRequested.current) void v.play().catch(error => {
          if (error.name === 'NotAllowedError') {
            if (!reattaching) sourceStarted = true
            setPaused(true); setWaiting(false)
          } else if (error.name !== 'AbortError') fail()
        })
      })
      on('resize', () => { if (v.videoWidth > 0 && v.videoHeight > 0) setVideoSize({ width: v.videoWidth, height: v.videoHeight }) })
      on('durationchange', refresh); on('progress', refresh)
      on('play', () => {
        if (v.paused) return
        startup.setEnabled(playRequested.current); setPaused(false)
        if (!handoffPending.current || !request.retry || request.userRetry) wake()
      })
      const takeOver = () => {
        if (!active || failed || !positioned || v.seeking || v.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return false
        const target = clamp(media.targetPosition, 0, Math.max(0, v.duration - 0.1))
        if (!sourceStarted && needsStartupSeek(v.currentTime, target, source.format, { initial: !origin, appleMobile, reattaching, paused: v.paused })) {
          // WebKit can emit seeked with the old clock while loading a paused replacement.
          // Confirm its timeline before releasing the last source's frame or reporting success.
          if (++media.positionTries > 3) fail()
          else v.currentTime = target
          return false
        }
        if (reattaching) {
          clearTimeout(reattachTimeout)
          reattaching = false
          setReady(true)
          setPaused(v.paused)
          refresh()
        }
        finishFrame('ready')
        finishRequest?.('ready', { sourceKey: source.sourceKey, format: source.format })
        if (!started.current && !signal.aborted && pendingLine && request.from === pendingLine) {
          setPendingLine(undefined)
          showOsd('check', extra.lineSwitched)
        }
        startup.finish()
        if (!started.current && source.lineKey) {
          void window.panda.data.confirmPlayback(item.id, requested, source.lineKey, episodeKey).catch(() => {})
        }
        sourceStarted = true; started.current = true; activeSource.current = source; sourceHealthy.current = true
        captureFrame(v)
        bufferScene.current = 'playing'; bufferSamples.current = []
        handoffPending.current = false
        bridgeActive.current = false
        if (handoff.current?.hasAttribute('data-visible')) {
          handoff.current?.removeAttribute('data-visible')
          clearTimeout(handoffTimer.current)
          handoffTimer.current = setTimeout(() => { if (!handoff.current?.hasAttribute('data-visible')) handoff.current?.removeAttribute('src') }, 240)
        }
        return true
      }
      const finishBuffering = () => {
        finishStall?.('ready'); finishStall = undefined
        waitingAt = undefined
        setWaiting(false)
      }
      on('playing', () => {
        const reconnected = !sourceStarted && request.retry && !request.userRetry && handoffPending.current
        if (!takeOver()) return
        finishBuffering()
        alive()
        if (!failed && source.builtIn && lastNotice.current !== noticeKey) {
          lastNotice.current = noticeKey
          setSourceNotice(noticeKey)
        }
        try {
          const quality = v.getVideoPlaybackQuality()
          frameState = createFrameRateState()
          frameState = sampleFrameRate(frameState, { at: Date.now(), totalFrames: quality.totalVideoFrames, droppedFrames: quality.droppedVideoFrames }, activeSpeed.current, requestedSpeed.current).state
        } catch { frameState = createFrameRateState() }
        setPaused(false); refresh()
        if (!reconnected) wake()
      })
      on('pause', () => {
        if (reattaching || failed) return
        recoveryProgressFrom = undefined
        startup.setEnabled(false); frameState = createFrameRateState(); setPaused(true); setWaiting(false); setIdle(false); refresh(); void save()
      })
      on('waiting', () => {
        finishStall ??= beginPlaybackMetric('stall', { workId: item.id, episode, sourceKey: source.sourceKey })
        recoveryProgressFrom = undefined
        frameState = createFrameRateState(); waitingAt = v.currentTime; if (!v.paused) setWaiting(true)
      })
      on('seeking', () => {
        recoveryProgressFrom = undefined
        seekRevision.current++; frameState = createFrameRateState(); bufferSamples.current = []; alive(); setWaiting(reattaching || !v.paused); refresh()
      })
      on('seeked', () => {
        // A playing event can arrive during the initial seek; finish takeover once it settles.
        if (!sourceStarted) takeOver()
        if (reattaching) return
        seekMetric.current?.('ready'); seekMetric.current = undefined
        frameState = createFrameRateState(); finishBuffering(); bufferScene.current = 'seek'; refresh(); void save()
      })
      on('canplay', () => {
        if (!sourceStarted) takeOver()
        if (reattaching) return
        frameState = createFrameRateState(); setWaiting(false); refresh()
        if (!playRequested.current && !v.seeking) setPaused(true)
      })
      on('timeupdate', () => {
        if (reattaching) return
        // WebKit can resume after a rate change without a matching playing event.
        // Confirm forward progress on the decoded source before hiding the spinner.
        if (waitingAt !== undefined && sourceStarted && !v.paused && !v.seeking &&
          v.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && v.currentTime > waitingAt + 0.05) finishBuffering()
        refresh()
        const current = latest.current
        // The next episode's source is chosen before this one ends, so it starts without a wait.
        const following = nextEpisode(current.item, current.episode)
        if (following !== undefined && prepared.current !== following && v.duration > 0 && v.duration - v.currentTime <= PREPARE_NEXT_SECONDS) {
          prepared.current = following
          void window.panda.data.playback(item.id, following, sessionPreferences.wantedQuality(current.settings), current.item.episodeKeys?.[following - 1]).catch(() => {})
        }
        if (!v.paused && current.settings.skipIntro && source.intro && v.currentTime >= source.intro.start && v.currentTime < source.intro.end) v.currentTime = Math.min(source.intro.end, v.duration)
        if (started.current && Date.now() - savingAt.current >= HISTORY_SAVE_SECONDS * 1000) { captureFrame(v); void save() }
        if (!v.paused && !v.seeking && current.settings.skipIntro && source.outro !== undefined && v.currentTime >= source.outro && v.currentTime < v.duration) {
          if (current.settings.autoNext && !current.cancelled && following !== undefined) advanceEpisode(false)
          else v.currentTime = v.duration
        }
      })
      on('ended', () => { setSourceNotice(undefined); advance() })
      // Android WebView can dispatch an error while attaching a cached episode
      // even though the current resource has no MediaError and starts normally.
      on('error', () => {
        if (!v.error) return
        if (!hls.current) fail()
        // A buffered HLS stream can stop with only a native decode error and pause.
        else if (v.error.code === v.error.MEDIA_ERR_DECODE) recoverHls()
      })
      if (Hls?.isSupported()) {
        // Fill the forward buffer during playback and cap retained media behind the playhead.
        // Failed fragments retry briefly, then the player watchdog can move to another source.
        const instance = new Hls({
          enableWorker: true,
          capLevelToPlayerSize: true,
          startFragPrefetch: true,
          maxBufferLength: mobile ? 45 : 90,
          maxMaxBufferLength: mobile ? 90 : 180,
          maxBufferSize: (mobile ? 48 : 96) * 1000 * 1000,
          maxBufferHole: 0.2,
          backBufferLength: mobile ? 15 : 30,
          manifestLoadPolicy: {
            default: {
              maxTimeToFirstByteMs: 8_000,
              maxLoadTimeMs: 15_000,
              timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 },
              errorRetry: { maxNumRetry: 2, retryDelayMs: 500, maxRetryDelayMs: 4_000 },
            },
          },
          playlistLoadPolicy: {
            default: {
              maxTimeToFirstByteMs: 8_000,
              maxLoadTimeMs: 15_000,
              timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 },
              errorRetry: { maxNumRetry: 3, retryDelayMs: 500, maxRetryDelayMs: 4_000 },
            },
          },
          fragLoadPolicy: {
            default: {
              maxTimeToFirstByteMs: 10_000,
              maxLoadTimeMs: 45_000,
              timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 },
              errorRetry: { maxNumRetry: 3, retryDelayMs: 500, maxRetryDelayMs: 8_000 },
            },
          },
          startPosition: position !== null || startAt > 0 ? startAt : -1,
        })
        hls.current = instance
        instance.on(Hls.Events.MANIFEST_PARSED, (_event, manifest) => {
          const actual = manifest.levels.flatMap((level, index) => { const quality = resolutionQuality(level.width, level.height); return quality ? [{ quality, index, bitrate: level.bitrate, width: level.width, height: level.height }] : [] })
          setLevels(actual)
          const preferred = qualityLevelIndex(actual, sessionPreferences.quality ?? quality)
          if (preferred !== undefined) { instance.currentLevel = preferred; instance.autoLevelCapping = preferred }
        })
        instance.on(Hls.Events.LEVEL_SWITCHED, (_event, event) => {
          const level = instance.levels[event.level]
          if (level) { setActualQuality(resolutionQuality(level.width, level.height)); setPlayedLevel({ width: level.width, height: level.height, bitrate: level.bitrate }) }
        })
        instance.on(Hls.Events.ERROR, (_event, error) => {
          if (!error.fatal || !active) return
          if (error.type === Hls.ErrorTypes.MEDIA_ERROR) recoverHls()
          else fail()
        })
        instance.loadSource(source.url); instance.attachMedia(v)
      } else if (source.format === 'mp4' || v.canPlayType('application/vnd.apple.mpegurl')) v.src = source.url
      else fail()
      startup.setEnabled(playRequested.current)
      // A source can die in the middle of an episode without ever reporting an error.
      const watchdog = setInterval(() => {
        const now = Date.now()
        const elapsed = Math.min(5, Math.max(0, (now - lastHealthAt) / 1000))
        lastHealthAt = now
        if (sourceStarted && !v.paused && !v.ended && !v.seeking) {
          if (Math.abs(v.currentTime - lastHealthPosition) < 0.05) healthStallSeconds += elapsed
          else healthPlaySeconds += elapsed
        }
        lastHealthPosition = v.currentTime
        if (sourceStarted && source.sourceKey && now >= nextHealthFlush) {
          nextHealthFlush = now + 5000
          const play = healthPlaySeconds, stall = healthStallSeconds
          healthPlaySeconds = 0; healthStallSeconds = 0
          void window.panda.sources.observe(source.sourceKey, play, stall).catch(() => {})
        }
        if (v.paused || v.ended || v.seeking || latest.current.error) {
          recoveryProgressFrom = undefined
          bufferSamples.current = []
          lastPosition = v.currentTime; alive(); return
        }
        const previousPosition = lastPosition
        const advanced = playbackProgress(previousPosition, v.currentTime, v.seeking)
        if (advanced !== undefined) { lastPosition = advanced; alive() }
        const rules = playbackRules.current
        // A decoded frame alone does not finish recovery: the replacement must keep advancing.
        if ((recovered || failedCandidates.current.size) && sourceHealthy.current && waitingAt === undefined && lastPosition > previousPosition) {
          recoveryProgressFrom ??= lastPosition
          if (lastPosition - recoveryProgressFrom >= (rules?.buffer.playingRiseWindowSec ?? 5)) {
            recovered = false
            failedCandidates.current.clear()
          }
        } else recoveryProgressFrom = undefined
        if (rules) {
          const sample = { at: now, position: v.currentTime, ...playbackBuffer(v.buffered, v.currentTime, v.duration) }
          bufferSamples.current = [...bufferSamples.current.filter(value => now - value.at <= 30_000), sample]
          const scene = sourceStarted ? bufferScene.current : 'startup'
          bufferScene.current = 'playing'
          const verdict = shouldTakeOver(scene, bufferSamples.current, rules.buffer)
          // A short HLS buffer can keep decoding at full speed. Give a waiting
          // playhead time to refill before spending an automatic switch.
          if (verdict.reason === 'stalled') { fail(); return }
          const waitingForRefill = waitingAt !== undefined && latest.current.hasAlternative &&
            now - progressAt >= rules.buffer.playingRiseWindowSec * 1000
          // This is the one preventive switch that stays on a budget: the picture still
          // advances, and moving too eagerly would only make the player flap between sources.
          if (!source.drpy && address === source.url && verdict.reason === 'low-buffer' && waitingForRefill && !failedCandidates.current.size && sourceHealthy.current && v.readyState >= 2 &&
            (playbackRules.current ? evaluateSwitch(switchEvents.current, now, playbackRules.current.budget).allowed : switchEvents.current.length < 2)) {
            switchEvents.current.push({ at: now, mode: 'auto' })
            retry(true)
            return
          }
        }
        if (sourceStarted && now - progressAt > (rules?.buffer.stallPositionSec ?? STALL_MS / 1000) * 1000) { alive(); fail() }
      }, 1000)
      const frameMonitor = setInterval(() => {
        if (!active || address !== source.url || v.playbackRate !== activeSpeed.current || v.paused || v.ended || v.seeking || v.readyState < 2) { frameState = createFrameRateState(); return }
        try {
          const quality = v.getVideoPlaybackQuality()
          const result = sampleFrameRate(frameState, { at: Date.now(), totalFrames: quality.totalVideoFrames, droppedFrames: quality.droppedVideoFrames }, activeSpeed.current, requestedSpeed.current)
          frameState = result.state
          if (result.rate === activeSpeed.current) return
          const reduced = result.rate < activeSpeed.current
          activeSpeed.current = result.rate
          sessionPreferences.activeSpeed = result.rate
          v.defaultPlaybackRate = result.rate; v.playbackRate = result.rate
          setSpeed(result.rate)
          notify(fmt(reduced ? extra.speedReduced : extra.speedRestored, { speed: result.rate }))
          frameState = createFrameRateState()
        } catch { frameState = createFrameRateState() }
      }, 2000)
      detachMedia.current = () => {
        finishFrame('cancelled'); finishStall?.('cancelled')
        active = false; startup.finish(); clearInterval(watchdog); clearInterval(frameMonitor)
        clearTimeout(reattachTimeout)
        if (changeAirPlayAddress.current === changeAddress) changeAirPlayAddress.current = undefined
        if (failCurrent.current === fail) failCurrent.current = undefined
        if (source.sourceKey && (healthPlaySeconds > 0 || healthStallSeconds > 0)) {
          void window.panda.sources.observe(source.sourceKey, healthPlaySeconds, healthStallSeconds).catch(() => {})
        }
        if (startupWatch.current === startup) startupWatch.current = null
        void save(v)
        if (handoffPending.current && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0 && handoff.current) {
          clearTimeout(handoffTimer.current)
          const canvas = document.createElement('canvas')
          try {
            const maxW = mobile ? 640 : 1280
            const maxH = mobile ? 360 : 720
            const scale = Math.min(1, maxW / v.videoWidth, maxH / v.videoHeight)
            canvas.width = Math.max(1, Math.floor(v.videoWidth * scale))
            canvas.height = Math.max(1, Math.floor(v.videoHeight * scale))
            canvas.getContext('2d')?.drawImage(v, 0, 0, canvas.width, canvas.height)
            handoff.current.src = canvas.toDataURL('image/jpeg', 0.78)
            handoff.current.setAttribute('data-visible', '')
          } catch { /* Some streams forbid snapshots; a failed capture does not interrupt playback. */ }
          finally {
            canvas.width = 0
            canvas.height = 0
          }
        }
        listeners.forEach(([name, listener]) => v.removeEventListener(name, listener))
        hls.current?.destroy(); hls.current = null
        v.pause(); v.removeAttribute('src'); v.load()
      }
    }
    void initialize().catch(error => {
      if (signal.aborted) return
      const reason = error instanceof Error ? error.message : ''
      requestMetric.current?.('rejected', { sourceKey: source.sourceKey, format: source.format, reason })
      if (source.sourceKey && ['frames-unavailable', 'alignment-media-unavailable', 'alignment-budget-exceeded',
        'alignment-prepare-timeout',
        'duration-suspect', 'history-inconsistent', 'no-match', 'over-budget'].includes(reason)) {
        console.info('[alignment]', source.sourceKey, reason)
      }
      handoffPending.current = false
      bridgeActive.current = false
      setWaiting(false)
      if (sourceHealthy.current) {
        setPendingLine(undefined); setReady(true)
        if (request.from) notify(extra.lineSwitchFailed)
      }
      else if (request.from) {
        setPendingLine(undefined)
        setRejectedSwitch({ revision: request.revision, error: new Error(extra.manualLineFailed) })
      }
      // This line could not take over (its picture could not be verified, for one); keep
      // it out of the next automatic attempt and let the player try the remaining lines.
      else retry(true, undefined, source)
    })
    return () => controller.abort()
  }, [playback.data, playback.loading, playback.error])

  useEffect(() => {
    let active = true
    // Also asked when the first playback failed, so the error page can still offer the
    // other lines instead of only a retry of the same unavailable choice.
    void window.panda.data.sources(item.id, requested, episodeKey).then(value => { if (active) setLines(value) }, () => {})
    return () => { active = false }
  }, [item.id, requested, episodeKey, catalogueRevision, currentMedia, error])

  useEffect(() => {
    const v = video.current
    if (v && appleMobile) v.setAttribute('webkit-playsinline', 'true')
  }, [appleMobile])

  const hide = () => {
    clearTimeout(idleTimer.current)
    setIdle(true)
  }
  const gestures = usePlayerGestures({
    video, idle: hideControls, enabled: activeFullscreenGestures && ready && !casting && !danmuOpen && !panelOpen && !error,
    onToggle: play, onSeek: seekTo, onReveal: wake, onHide: hide,
  })
  useEffect(() => {
    if (!mobileFullscreen) return
    const onFocus = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      const inputType = target instanceof HTMLInputElement ? target.type : ''
      const needsKeyboard = target.tagName === 'TEXTAREA' || target.isContentEditable ||
        (target.tagName === 'INPUT' && ['text', 'search', 'email', 'url', 'tel', 'password'].includes(inputType))
      if (needsKeyboard) void window.panda.window.requestNativeFullscreenOrientation?.().catch(() => {})
    }
    document.addEventListener('focusin', onFocus)
    return () => document.removeEventListener('focusin', onFocus)
  }, [mobileFullscreen])
  const legacyTouch = mobile && typeof window.PointerEvent === 'undefined'
  const onVideoClick = (event: React.MouseEvent<HTMLVideoElement>) => {
    // Releasing a fullscreen hold after Back can still synthesize a click on
    // the same video element, now inline. Only accept a tap begun inline.
    const inlineTap = inlinePress.current || event.detail === 0
    inlinePress.current = false
    if (danmuOpen) setDanmuOpen(false)
    else if (!mobile) play()
    else if ((legacyTouch || (inlineTap && mini)) && !casting && !busy && !error) {
      if (hideControls) wake()
      else hide()
    }
  }
  const position = gestures.preview?.position ?? dragPosition ?? time.position

  const ratio = (event: React.MouseEvent<HTMLElement>) => {
    return clamp(playerPointerRatio(event.currentTarget, event.clientX, event.clientY))
  }
  const Shell = embedded ? 'div' : 'main'
  const danmuPanel = danmuOpen ? <div className="danmu-pop" role="region" aria-label={extra.danmuSettings} data-embedded={dataAttr(embedded)} data-fullscreen={dataAttr(fullscreenView)}>
    <div className="danmu-pop__head">
      <span className="danmu-pop__title">{extra.danmuSettings}</span>
      <span className="danmu-pop__status">
        {danmuLoading ? extra.danmuLoading : danmuData?.comments.length
          ? [danmuData.platformLabel, fmt(extra.danmuCount, { n: danmuData.comments.length })].filter(Boolean).join(mobile ? ' ' : ' · ')
          : extra.danmuEmpty}
      </span>
      {mobile && <button type="button" className="icon-btn danmu-pop__close" aria-label={t.action.close} onClick={() => setDanmuOpen(false)}><Icon name="close" size="sm" /></button>}
    </div>
    <div className="danmu-pop__row">
      <span className="danmu-pop__label">{extra.danmuOpacity}</span>
      <input className="danmu-pop__range" type="range" min={20} max={100} step={5} value={Math.round(danmuOpacity * 100)} aria-label={extra.danmuOpacity} onChange={e => updateDanmuSetting({ danmuOpacity: Number(e.target.value) / 100 })} />
      <span className="danmu-pop__val">{Math.round(danmuOpacity * 100)}%</span>
    </div>
    <div className="danmu-pop__row">
      <span className="danmu-pop__label">{extra.danmuFontSize}</span>
      <div className="danmu-pop__chips">{[16, 20, 22, 26, 30].map(sz => <button key={sz} type="button" className="chip" aria-pressed={danmuFontSize === sz} onClick={() => updateDanmuSetting({ danmuFontSize: sz })}>{sz}</button>)}</div>
    </div>
    <div className="danmu-pop__row">
      <span className="danmu-pop__label">{extra.danmuArea}</span>
      <div className="danmu-pop__chips">{DANMU_AREAS.map(area => <button key={area} type="button" className="chip" aria-pressed={danmuArea === area} onClick={() => updateDanmuSetting({ danmuArea: area })}>{area === 0.25 ? extra.danmuAreaQuarter : area === 0.5 ? extra.danmuAreaHalf : area === 0.75 ? extra.danmuAreaThreeQuarter : extra.danmuAreaFull}</button>)}</div>
    </div>
    <div className="danmu-pop__row">
      <span className="danmu-pop__label">{extra.danmuSpeed}</span>
      <div className="danmu-pop__chips">{DANMU_SPEEDS.map(sp => <button key={sp} type="button" className="chip" aria-pressed={danmuSpeed === sp} onClick={() => updateDanmuSetting({ danmuSpeed: sp })}>{sp}×</button>)}</div>
    </div>
    <div className="danmu-pop__row">
      <span className="danmu-pop__label">{extra.danmuColor}</span>
      <div className="danmu-pop__chips">{DANMU_COLOR_MODES.map(mode => (
        <button key={mode} type="button" className="chip" aria-pressed={danmuColorMode === mode} onClick={() => updateDanmuSetting({ danmuColorMode: mode })}>
          {mode === 'colorful' && <span className="danmu-pop__swatch danmu-pop__swatch--colorful" aria-hidden="true" />}
          {mode === 'colorful' ? extra.danmuColorColorful : mode === 'original' ? extra.danmuColorOriginal : extra.danmuColorWhite}
        </button>
      ))}</div>
    </div>
    <div className="danmu-pop__row danmu-pop__row--col">
      <div className="danmu-pop__subhead">
        <span className="danmu-pop__label">{extra.danmuBlockWords}</span>
        <div className="danmu-pop__subhead-right">
          {blockedDanmuCount > 0 && <span className="danmu-pop__meta">{fmt(extra.danmuBlockedCount, { n: blockedDanmuCount })}</span>}
          {danmuBlockWords.length > 0 && <button type="button" className="danmu-pop__clear" onClick={clearDanmuBlockWords}>{extra.danmuBlockClear}</button>}
        </div>
      </div>
      <form className="danmu-pop__search" onSubmit={e => { e.preventDefault(); addDanmuBlockWords(danmuBlockInput) }}>
        <input className="danmu-pop__input" type="text" value={danmuBlockInput} maxLength={DANMU_MAX_BLOCK_WORD_LENGTH * 3} placeholder={extra.danmuBlockPlaceholder} aria-label={extra.danmuBlockWords} onChange={e => setDanmuBlockInput(e.target.value)} />
        <button type="submit" className="btn btn--sm">{extra.danmuBlockAdd}</button>
      </form>
      {danmuBlockWords.length > 0 && <div className="danmu-pop__tags">{danmuBlockWords.map(word => (
        <button key={word} type="button" className="chip danmu-pop__tag" aria-label={fmt(extra.danmuBlockRemove, { word })} onClick={() => removeDanmuBlockWord(word)}>
          <span>{word}</span>
          <span className="danmu-pop__tag-x" aria-hidden="true">×</span>
        </button>
      ))}</div>}
    </div>
    {danmuData && danmuData.candidates.length > 0 && <div className="danmu-pop__row danmu-pop__row--col">
      <span className="danmu-pop__label">{extra.danmuSource}</span>
      <div className="danmu-pop__sources">{danmuData.candidates.map(cand => (
        <button key={cand.id} type="button" className="chip" aria-pressed={danmuData.candidateId === cand.id} onClick={() => setDanmuQuery(q => ({ ...q, candidateId: cand.id, episodeIndex: undefined, revision: q.revision + 1 }))}>
          <span title={cand.title}>{mobile
            ? [cand.platformLabel, cand.title, cand.year].filter(Boolean).join(' ')
            : `${cand.platformLabel} · ${cand.title}${cand.year ? ` (${cand.year})` : ''}`}</span>
        </button>
      ))}</div>
    </div>}
    {danmuData?.episodeOptions && danmuData.episodeOptions.length > 1 && <div className="danmu-pop__row">
      <span className="danmu-pop__label">{extra.danmuEpisode}</span>
      <select className="danmu-pop__input" aria-label={extra.danmuEpisode}
        value={danmuQuery.episodeIndex ?? danmuData.selectedEpisodeIndex ?? ''}
        onChange={e => {
          const episodeIndex = e.target.value === '' ? undefined : Number(e.target.value)
          setDanmuQuery(q => ({ ...q, candidateId: danmuData.candidateId ?? q.candidateId, episodeIndex, revision: q.revision + 1 }))
        }}>
        <option value="">{extra.danmuEpisodeAuto}</option>
        {danmuData.episodeOptions.map(option => <option key={option.index} value={option.index}>{option.title || (option.number === null ? `#${option.index + 1}` : `第 ${option.number} 集`)}</option>)}
      </select>
    </div>}
    <form className="danmu-pop__search" onSubmit={e => { e.preventDefault(); const kw = danmuKeyword.trim(); if (kw) setDanmuQuery(q => ({ keyword: kw, candidateId: undefined, episodeIndex: undefined, revision: q.revision + 1 })) }}>
      <input className="danmu-pop__input" type="text" value={danmuKeyword} maxLength={SEARCH_QUERY_MAX} placeholder={extra.danmuSearchPlaceholder} aria-label={extra.danmuSearchPlaceholder} onChange={e => setDanmuKeyword(e.target.value)} />
      <button type="submit" className="btn btn--sm btn--primary">{extra.danmuRematch}</button>
    </form>
  </div> : null
  const appHost = embedded ? ((root.current?.closest('.app') as HTMLElement | null) ?? document.body) : null
  const lineItems = lines?.list.map(entry => ({ value: entry.key, label: entry.name })) ?? []
  const currentLine = lines?.list.find(entry => entry.key === lines.current)
  const autoLabel = currentLine && !lines?.manual ? extra.automaticLine + ' · ' + currentLine.name : extra.automaticLine
  lineItems.unshift({ value: AUTO_LINE, label: autoLabel })
  const lineValue = lines?.manual ? lines.current ?? '' : AUTO_LINE
  const feedback = pendingLine ? { name: 'refresh' as const, text: extra.switchingLine } : osd
  const onPickerOpenChange = (open: boolean) => {
    if (open) setDanmuOpen(false)
    wake()
  }
  const currentQuality = actualQuality ?? currentMedia?.quality
  const qualityItems = choices.map(value => ({ value, label: value }))
  const qualityPicker = choices.length > 1 && (mobileFullscreen && !legacyTouch
    ? <MobilePlayerPicker compact label={t.player.quality} value={currentQuality ?? quality} items={qualityItems}
      onChange={changeQuality} onOpenChange={onPickerOpenChange}>{currentQuality ?? t.player.quality}</MobilePlayerPicker>
    : <SelectMenu className="btn btn--ghost" label={t.player.quality} side="top" portalContainer={appHost}
      value={currentQuality ?? quality} items={qualityItems} onChange={changeQuality}>{currentQuality ?? t.player.quality}</SelectMenu>)
  const speedPicker = mobileFullscreen
    ? <MobilePlayerPicker compact label={t.player.speed} value={speed} items={SPEED_ITEMS}
      onChange={changeSpeed} onOpenChange={onPickerOpenChange}>{speedButtonLabel(speed)}</MobilePlayerPicker>
    : <SelectMenu className="btn btn--ghost" label={t.player.speed} side="top" portalContainer={appHost}
      value={speed} items={SPEED_ITEMS} onChange={changeSpeed}>{speedButtonLabel(speed)}</SelectMenu>
  const linePicker = lines && (lines.manual || lines.list.length > 0) ? (mobile && !legacyTouch
    ? <MobilePlayerPicker label={extra.line} value={lineValue} items={lineItems}
      onChange={changeLine} onOpenChange={onPickerOpenChange}>{extra.line}</MobilePlayerPicker>
    : <SelectMenu className="btn btn--ghost" label={extra.line} side="top" portalContainer={appHost}
      value={lineValue} items={lineItems} onChange={changeLine}>{extra.line}</SelectMenu>) : null
  const shade = <div className="player__shade" />
  const showingSourceNotice = sourceNotice === noticeKey && !error && !casting
  const mobileError = mobile && Boolean(error)
  const pickEpisode = (ep: number, key?: string) => {
    setPanelOpen(false)
    if (embedded && onSelectEpisode) onSelectEpisode(ep, key)
    else if (ep !== episode || key !== episodeKey) go(episodePath(item.id, ep, key), { replace: true })
  }
  const panelTabs = <div className="player__panel-tabs" role="group">
    <button type="button" aria-pressed={panelTab === 'episodes'} className="player__panel-tab" onClick={() => setPanelTab('episodes')}>{t.player.episodes}</button>
    <button type="button" aria-pressed={panelTab === 'danmu'} className="player__panel-tab" onClick={() => setPanelTab('danmu')}>{extra.danmu}</button>
  </div>
  const renderDanmuPicker = (title: ReactNode, close: ReactNode) => <DanmuPicker
    data={danmuData}
    loading={danmuLoading}
    keyword={danmuKeyword}
    selectedIndex={danmuQuery.episodeIndex}
    onKeyword={setDanmuKeyword}
    onSearch={() => { const kw = danmuKeyword.trim(); if (kw) setDanmuQuery(q => ({ keyword: kw, candidateId: undefined, episodeIndex: undefined, revision: q.revision + 1 })) }}
    onCandidate={candidateId => setDanmuQuery(q => ({ ...q, candidateId, episodeIndex: undefined, revision: q.revision + 1 }))}
    onEpisode={episodeIndex => setDanmuQuery(q => ({ ...q, candidateId: danmuData?.candidateId ?? q.candidateId, episodeIndex, revision: q.revision + 1 }))}
    title={title}
    close={close}
  />
  return <Dialog.Root open={!legacyPicker && panelOpen} onOpenChange={legacyPicker ? undefined : setPanelOpen}><Shell className="player" ref={root} data-embedded={dataAttr(embedded)} data-mini={dataAttr(mini)} data-paused={dataAttr(paused)} data-waiting={dataAttr(busy && !error)} data-error={dataAttr(error)} data-casting={dataAttr(casting)} data-idle={dataAttr(hideControls)}
    data-up-next={dataAttr(mini && upNext !== null && !panelOpen)}
    data-choosing-episode={dataAttr(mobile && panelOpen)} data-gesturing={dataAttr(mobile && (gestures.boosting || gestures.preview || dragPosition !== null))}
    onPointerDown={mobile ? undefined : wake} onFocus={wake} onKeyDown={wake}>
    <video className="player__video" ref={video} playsInline preload="auto" crossOrigin="anonymous" poster={embedded ? undefined : (item.backdrop ?? undefined)}
      onPointerDownCapture={() => { inlinePress.current = mini }}
      {...(activeFullscreenGestures ? gestures.handlers : {})} onContextMenu={mobile ? event => event.preventDefault() : undefined}
      onClick={onVideoClick} onDoubleClick={mobile ? undefined : toggleFullscreen} />
    <img className="player__handoff" ref={handoff} alt="" aria-hidden="true" />
    {mobileError && <MediaImage className="player__error-art" src={item.backdrop ?? item.poster} />}
    {mobile && shade}
    <DanmuOverlay videoRef={video} comments={danmuData?.comments} enabled={danmuEnabled && !error && !casting} options={danmuOptions} mobile={mobile} mini={mini} avoidNotice={showingSourceNotice} />
    {!mobile && shade}
    {showingSourceNotice && <div className="player__source-notice" role="status" key={sourceNotice}>
      <div className="player__source-notice-track" onAnimationEnd={() => setSourceNotice(undefined)}>
        <div className="player__source-notice-pill">
          <span className="player__source-notice-icon"><Icon name="alert" size="sm" /></span>
          <span>{mobile ? extra.compactSourceAdNotice : extra.sourceAdNotice}</span>
        </div>
      </div>
    </div>}
    <header className="player__top" inert={hideControls} onPointerDown={mobile ? wake : undefined}>
      <IconButton name="arrow-left" className="icon-btn--lg" label={fullscreen && embedded ? t.player.exitFullscreen : t.action.back} shortcut={mobileFullscreen ? undefined : 'Esc'} onClick={leave} />
      <div className="player__heading"><span className="player__title" role="heading" aria-level={1} title={item.title}>{item.title}</span>{episodeHeading(item, episode) && <span className="player__ep">{episodeHeading(item, episode)}</span>}{qualityInfo && <span className="player__quality-info" title={qualityInfo}>{qualityInfo}</span>}</div>
      {cast?.kind === 'dlna' && currentMedia && <DlnaCasting key={`${episode}:${currentMedia.url}`} bridge={cast} media={currentMedia} video={video} player={root} enabled={ready && !error} title={[item.title, episodeHeading(item, episode)].filter(Boolean).join(' · ')} notify={notify}
        onConnecting={value => { dlnaConnecting.current = value }} onStart={startCast} onPosition={value => {
          dlnaPosition.current = value
          if (Date.now() - savingAt.current >= HISTORY_SAVE_SECONDS * 1000) void save()
        }} onEnd={endCast} />}
      {cast?.kind === 'airplay' && currentMedia && <AirPlayCasting key={`${episode}:${currentMedia.url}`} bridge={cast} media={currentMedia} video={video} player={root} enabled={ready && !error && Boolean(changeAirPlayAddress.current)} notify={notify}
        position={time.position} duration={time.duration} paused={paused} failed={airPlayFailed || Boolean(error)}
        onActive={setCasting} onUrl={(source, url) => changeAirPlayAddress.current?.(source, url) ?? false}
        onToggle={play} onSeek={seekTo} />}
    </header>
    {!casting && !gestures.preview && <div className="player__center">
      <button className="player__bigplay" aria-label={t.player.play} tabIndex={-1} onClick={play} disabled={!ready}><Icon name="play" /></button>
      {busy && !error && <span className="spinner" role="status" aria-label={extra.loading} />}
      {error ? <PlaybackError error={error} retry={() => retry()} lines={lines} onChangeLine={changeLine} portalContainer={appHost} /> : null}
    </div>}
    {gestures.showBoostHint || gestures.preview ? <div className="player__gesture" data-speed={dataAttr(gestures.showBoostHint)} role="status">
      {gestures.preview ? <>
        <Icon name={gestures.preview.delta < 0 ? 'rewind' : 'forward'} />
        <time>{clock(position)}</time>
        <span>{gestures.preview.delta > 0 ? '+' : ''}{fmt(t.player.seconds, { n: gestures.preview.delta })}</span>
      </> : <><Icon name="forward" /><span>{fmt(extra.holdSpeed, { speed: gestures.holdRate })}</span></>}
    </div> : <div className="osd" role="status" data-open={dataAttr(feedback)}>{feedback && <><Icon name={feedback.name} /><span>{feedback.text}</span></>}</div>}
    <button className="btn btn--glass player__skip" data-open={dataAttr(!casting && showSkipIntro(time.position, currentMedia ?? {}, state.settings) && upNext === null && !panelOpen)} onClick={() => { if (currentMedia?.intro) seekTo(currentMedia.intro.end) }}>{t.player.skipIntro}</button>
    <div className="upnext" data-open={dataAttr(upNext !== null && !panelOpen)}><div className="upnext__label">{upNext !== null && fmt(t.player.upNext, { n: upNext })}</div><div className="upnext__title">{upcoming !== undefined && episodeHeading(item, upcoming)}</div><div className="upnext__actions"><button className="btn btn--primary btn--sm" onClick={next}>{t.player.playNow}</button><button className="btn btn--ghost btn--sm" onClick={() => setCancelled(true)}>{t.action.cancel}</button></div></div>
    <div className="player__bottom" data-has-next={dataAttr(mobileFullscreen && hasNext)} hidden={casting || mobileError} inert={casting || hideControls || mobileError} onPointerDown={mobile ? wake : undefined}>
      <div className="seek" ref={seekBar} role="slider" tabIndex={ready ? 0 : -1} aria-label={t.player.seek} aria-disabled={!ready} aria-valuemin={0} aria-valuemax={time.duration} aria-valuenow={Math.floor(position)} aria-valuetext={clock(position)} data-dragging={dataAttr(dragPosition !== null)}
        style={{ '--p-ratio': time.duration ? position / time.duration : 0, '--p': time.duration ? 100 * position / time.duration + '%' : '0%', '--h': hover * 100 + '%' } as CSSProperties}
        onClick={legacyTouch && ready ? event => seekTo(ratio(event) * time.duration) : undefined}
        onPointerDown={event => {
          if (!ready || !event.isPrimary || event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          seekDragging.current = true
          const p = ratio(event)
          setHover(p)
          setDragPosition(p * time.duration)
        }}
        onPointerMove={event => {
          if (!event.isPrimary) return
          const p = ratio(event)
          seekDragPending.current = { ratio: p, position: p * time.duration }
          if (seekDragFrame.current) return
          seekDragFrame.current = requestAnimationFrame(() => {
            seekDragFrame.current = 0
            const pending = seekDragPending.current
            seekDragPending.current = null
            if (!pending) return
            setHover(pending.ratio)
            if (seekDragging.current) setDragPosition(pending.position)
          })
        }}
        onPointerUp={event => {
          if (!event.isPrimary || !event.currentTarget.hasPointerCapture(event.pointerId)) return
          seekDragging.current = false
          if (seekDragFrame.current) { cancelAnimationFrame(seekDragFrame.current); seekDragFrame.current = 0 }
          seekDragPending.current = null
          if (ready) seekTo(ratio(event) * time.duration)
          setDragPosition(null)
        }}
        onPointerCancel={() => { seekDragging.current = false; setDragPosition(null) }}
        onLostPointerCapture={() => { seekDragging.current = false; setDragPosition(null) }}
        onKeyDown={event => {
          if (!ready || event.ctrlKey || event.metaKey || event.altKey) return
          const step = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? SEEK_STEP_SECONDS
            : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -SEEK_STEP_SECONDS
              : event.key === 'PageUp' ? SEEK_STEP_SECONDS * 6 : event.key === 'PageDown' ? -SEEK_STEP_SECONDS * 6 : 0
          if (!step && event.key !== 'Home' && event.key !== 'End') return
          event.preventDefault()
          seekTo(event.key === 'Home' ? 0 : event.key === 'End' ? time.duration : (video.current?.currentTime ?? time.position) + step)
          if (step) showOsd(step > 0 ? 'forward' : 'rewind', fmt(t.player.seconds, { n: Math.abs(step) }))
        }}>
        <div className="seek__track">{time.buffered.map((range, i) => <i className="seek__buffer" key={i} style={{ left: range.start / time.duration * 100 + '%', width: (range.end - range.start) / time.duration * 100 + '%' }} />)}<i className="seek__played" /></div><i className="seek__thumb" /><span className="seek__tip">{clock(hover * time.duration)}</span>
      </div>
      <div className="player__bar"><div className="player__group">
        <IconButton name={paused ? 'play' : 'pause'} className="player__play" label={paused ? t.player.play : t.player.pause} shortcut="Space" onClick={play} disabled={Boolean(error)} side="top" />
        {hasNext && !mini && <IconButton name="next" label={t.player.next} shortcut="N" onClick={next} side="top" />}
        <div className="player__volume"><IconButton name={volumeIcon(volume, muted)} label={level ? t.player.mute : t.player.unmute} shortcut="M" onClick={mute} side="top" />
          <Slider.Root className="slider" min={0} max={100} step={1} value={Math.round(level * 100)} onValueChange={value => setVolume(Number(value) / 100)} onValueCommitted={() => void saveVolume()}>
            <Slider.Control className="slider__control"><Slider.Track className="slider__track"><Slider.Indicator className="slider__range" /><Slider.Thumb className="slider__thumb" aria-label={t.player.volume} onKeyDown={event => {
              // Design steps: arrows move the volume by VOLUME_STEP; up/down also show the level.
              const direction = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 0
              if (!direction || event.ctrlKey || event.metaKey || event.altKey) return
              event.preventDefault() // Base UI skips its own 1% step for prevented events
              setVolume(level + direction * VOLUME_STEP, event.key === 'ArrowUp' || event.key === 'ArrowDown')
            }} /></Slider.Track></Slider.Control>
          </Slider.Root>
        </div><div className="player__time"><time ref={currentTimeLabel}>{clock(position)}</time>{time.duration > 0 && <span><span className="player__time-divider"> / </span><time>{clock(time.duration)}</time></span>}</div>
      </div><div className="player__group">
        {mini && <div className="player__mini-actions">
          {speedPicker}
          {qualityPicker}
          {linePicker}
        </div>}
        <div className="player__danmu-wrap">
          <IconButton name="subtitles" className={`player__danmu-btn${danmuEnabled ? ' player__danmu-btn--on' : ''}`} label={danmuEnabled ? extra.danmuDisable : extra.danmuEnable} shortcut="D" onClick={toggleDanmu} side="top" />
          <button type="button" className="btn btn--ghost player__danmu-cfg" aria-label={extra.danmuSettings} aria-expanded={danmuOpen} onClick={() => setDanmuOpen(v => !v)}>{extra.danmu}</button>
          {!embedded && danmuPanel}
        </div>
        {!mini && item.episodes && (legacyPicker
          ? <button ref={pickerButton} className="btn btn--ghost player__episodes" aria-expanded={panelOpen} onClick={() => { setPanelTab('episodes'); setPanelOpen(true) }}>{t.player.episodes}</button>
          : <Dialog.Trigger className="btn btn--ghost player__episodes" onClick={() => setPanelTab('episodes')}>{t.player.episodes}</Dialog.Trigger>)}
        {!mini && speedPicker}
        {!mini && qualityPicker}
        {!mini && linePicker}
        {!embedded && document.pictureInPictureEnabled && <IconButton name="pip" label={t.player.pip} onClick={() => void pip()} disabled={!ready} side="top" />}
        <IconButton className="player__fullscreen" name={showExitFullscreen ? 'fullscreen-exit' : 'fullscreen'}
          label={showExitFullscreen ? t.player.exitFullscreen : t.player.fullscreen} shortcut="F" onClick={toggleFullscreen} side="top" />
      </div></div>
    </div>
    {embedded && danmuPanel && appHost && createPortal(<>
      {fullscreenView && <div className="danmu-sheet__scrim" onClick={() => setDanmuOpen(false)} />}
      {danmuPanel}
    </>, appHost)}
    {item.episodes && legacyPicker && panelOpen && <>
      <div className="player__panel-scrim" onClick={() => setPanelOpen(false)} />
      <div className="player__panel player__panel--dialog" data-open="" ref={panel} role="dialog" aria-label={t.player.episodes}
        onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); setPanelOpen(false) } }}>
        {panelTabs}
        {panelTab === 'episodes'
          ? <EpisodePicker item={item} current={episode} onSelect={pickEpisode}
            title={<h2 className="player__panel-title">{t.player.episodes}</h2>}
            close={<button ref={panelClose} className="icon-btn" aria-label={t.action.close} onClick={() => setPanelOpen(false)}><Icon name="close" /></button>} />
          : renderDanmuPicker(
            <h2 className="player__panel-title">{extra.danmu}</h2>,
            <button ref={panelClose} className="icon-btn" aria-label={t.action.close} onClick={() => setPanelOpen(false)}><Icon name="close" /></button>,
          )}
      </div>
    </>}
    {item.episodes && !legacyPicker && <Dialog.Portal container={root}>
      <Dialog.Backdrop className="player__panel-scrim" />
      <Dialog.Popup className="player__panel player__panel--dialog" ref={panel} initialFocus={() => {
        const current = panel.current?.querySelector<HTMLElement>('[data-current]')
        if (!embedded) current?.scrollIntoView({ block: 'center' })
        return current ?? panelClose.current ?? true
      }}>
        {panelTabs}
        {panelTab === 'episodes'
          ? <EpisodePicker item={item} current={episode}
            title={<Dialog.Title className="player__panel-title">{t.player.episodes}</Dialog.Title>}
            close={<Dialog.Close ref={panelClose} className="icon-btn" aria-label={t.action.close}><Icon name="close" /></Dialog.Close>}
            onSelect={pickEpisode} />
          : renderDanmuPicker(
            <Dialog.Title className="player__panel-title">{extra.danmu}</Dialog.Title>,
            <Dialog.Close ref={panelClose} className="icon-btn" aria-label={t.action.close}><Icon name="close" /></Dialog.Close>,
          )}
      </Dialog.Popup>
    </Dialog.Portal>}
  </Shell></Dialog.Root>
}
