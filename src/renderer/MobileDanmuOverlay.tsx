import { memo, useEffect, useRef } from 'react'
import DanmuJs from 'danmu.js'
import type { DanmuOverlayProps, DanmuViewport } from './danmu-layout'
import {
  emptyViewport,
  measureDanmuAvoidBand,
  measureMobileDanmuViewport,
  nativeRect,
  renderOptions,
} from './danmu-layout'
import {
  buildMobileDanmuComments,
  mobileDanmuPlacement,
  MOBILE_DANMU_SCHEDULE_LEAD_MS,
  type MobileDanmuPlacement,
} from './danmu-mobile'
import { installDanmuLaneGuard, mobileDanmuTimeline } from './danmu-lanes'
import { isPlayerRotated } from './player-coordinates'

const emptyComments: NonNullable<DanmuOverlayProps['comments']> = []

export const MobileDanmuOverlay = memo(function MobileDanmuOverlay({
  videoRef,
  comments = emptyComments,
  enabled,
  options,
  mini,
  avoidNotice = false,
}: DanmuOverlayProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const optionsRef = useRef(options)
  optionsRef.current = options
  const miniRef = useRef(mini)
  miniRef.current = mini
  const avoidNoticeRef = useRef(avoidNotice)
  avoidNoticeRef.current = avoidNotice
  const viewportRef = useRef<DanmuViewport>(emptyViewport)
  const layoutApiRef = useRef<{ layout(): void } | null>(null)
  const blockKey = (options.blockWords ?? []).join('\u0000')

  useEffect(() => {
    const video = videoRef.current
    const host = hostRef.current
    const stage = stageRef.current
    if (!video || !host || !stage) return

    if (!enabled) {
      layoutApiRef.current = null
      viewportRef.current = emptyViewport
      host.style.width = '0px'
      host.style.height = '0px'
      stage.innerHTML = ''
      stage.style.opacity = ''
      return
    }

    let disposed = false
    let rotated = isPlayerRotated(video)

    // danmu.js measures containers and bullets with getBoundingClientRect().
    // Android fullscreen is a CSS 90-degree rotation of .app, so those rects
    // swap axes. Translate measurements back into the player's logical space
    // while the rotated ancestor is active.
    const logicalRect = function (this: Element): DOMRect {
      const rect = nativeRect(this)
      if (!rotated) return rect
      const app = host.closest<HTMLElement>('.app')
      if (!app) return rect
      const appRect = nativeRect(app)
      const left = rect.top - appRect.top
      const top = appRect.right - rect.right
      const right = rect.bottom - appRect.top
      const bottom = appRect.right - rect.left
      const width = rect.height
      const height = rect.width
      return {
        x: left, y: top, left, top, right, bottom, width, height,
        toJSON() { return { x: left, y: top, left, top, right, bottom, width, height } },
      } as DOMRect
    }

    const ownRect = Object.getOwnPropertyDescriptor(stage, 'getBoundingClientRect')
    const ownAppend = Object.getOwnPropertyDescriptor(stage, 'appendChild')
    const originalAppend = stage.appendChild
    ;(stage as unknown as { getBoundingClientRect: typeof logicalRect }).getBoundingClientRect = logicalRect
    stage.appendChild = function <T extends Node>(node: T): T {
      if (node instanceof HTMLElement) {
        (node as unknown as { getBoundingClientRect: typeof logicalRect }).getBoundingClientRect = logicalRect
      }
      return originalAppend.call(stage, node) as T
    }

    const player = video.parentElement
    const topControls = player?.querySelector<HTMLElement>('.player__top') ?? null
    const heading = topControls?.querySelector<HTMLElement>('.player__heading')
    const measure = (): { viewport: DanmuViewport; placement: MobileDanmuPlacement } => {
      rotated = isPlayerRotated(video)
      const base = measureMobileDanmuViewport(video, miniRef.current)
      host.style.width = `${base.width}px`
      host.style.height = `${base.height}px`
      const avoidBand = avoidNoticeRef.current ? measureDanmuAvoidBand(host, video, base.height) : undefined
      const viewport = avoidBand ? { ...base, avoidBand } : base
      // Compute the base band without folding the notice into its padding. The
      // avoid-band pass may fall back to the full band when no clear lane fits.
      const rendered = renderOptions(optionsRef.current, base, true, miniRef.current)
      const placement = mobileDanmuPlacement(base, rendered, optionsRef.current, avoidBand)
      // danmu.js repositions active comments relative to zero on font changes. Put the
      // inset on the stage so existing and newly added comments share the same origin.
      stage.style.top = `${placement.area.start * base.height}px`
      stage.style.height = `${placement.area.lines * placement.channelSize}px`
      if (!miniRef.current && topControls && heading && base.width) {
        // The picture may be narrower than the player. Measure both edges in
        // unrotated coordinates, without including control fade transforms.
        const cast = topControls.querySelector<HTMLElement>('.player__cast')
        const left = heading.offsetLeft + heading.offsetWidth + 8 - host.offsetLeft
        const right = cast ? cast.offsetLeft - host.offsetLeft : base.width
        const fade = Math.min(placement.fontSize * 2.5, Math.max(0, (right - left) / 3))
        // Fade over a few glyphs on each side. The lower mask restores the full
        // width starting at the first lane clear of the title and cast icon.
        const start = placement.area.start * base.height
        const lanes = Math.max(0, Math.ceil((base.topControls + 2 - start) / placement.channelSize))
        const depth = start + lanes * placement.channelSize
        const edges = `linear-gradient(to right, transparent ${left}px, #000 ${left + fade}px, ${cast ? `#000 ${right - fade}px, transparent ${right}px` : '#000 100%'})`
        const lower = `linear-gradient(to bottom, transparent ${depth - 4}px, #000 ${depth + 4}px)`
        host.style.setProperty('--danmu-controls', `${edges}, ${lower}`)
      } else host.style.removeProperty('--danmu-controls')
      return { viewport, placement }
    }

    let initial = measure()
    viewportRef.current = initial.viewport
    const pool = buildMobileDanmuComments(comments, optionsRef.current, initial.placement.fontSize)
    let appliedLines = initial.placement.area.lines
    const freshTimeline = () => mobileDanmuTimeline(pool, Math.max(0, Math.round(video.currentTime * 1000) - 50), appliedLines)
    let timeline = freshTimeline()

    const engine = new DanmuJs({
      container: stage,
      player: video,
      comments: timeline.comments,
      defaultOff: true,
      needResizeObserver: false,
      chaseEffect: true,
      highScorePriority: true,
      bulletOffset: 0,
      interval: MOBILE_DANMU_SCHEDULE_LEAD_MS,
      area: { start: 0, end: 1, lines: initial.placement.area.lines },
      channelSize: initial.placement.channelSize,
    })
    const uninstallLanes = installDanmuLaneGuard(engine, () => timeline.fixedTimes)

    let appliedFontSize = initial.placement.fontSize
    let appliedChannelSize = initial.placement.channelSize
    let appliedOpacity = initial.placement.opacity
    let appliedScrollDuration = initial.placement.scrollDuration
    let appliedWidth = initial.viewport.width
    let appliedHeight = initial.viewport.height

    const applyPlacement = (next: MobileDanmuPlacement, viewport: DanmuViewport) => {
      const lanesChanged = next.area.lines !== appliedLines
      const fixedAllowedChanged = (next.area.lines >= 2) !== (appliedLines >= 2)
      appliedLines = next.area.lines
      const fontChanged = next.fontSize !== appliedFontSize || next.channelSize !== appliedChannelSize
      if (fontChanged) {
        for (const comment of pool) comment.style.fontSize = `${next.fontSize}px`
        engine.setFontSize(next.fontSize, next.channelSize, { reflow: false })
        appliedFontSize = next.fontSize
        appliedChannelSize = next.channelSize
      }
      if (lanesChanged || fontChanged) engine.setArea({ start: 0, end: 1, lines: next.area.lines })
      if (fixedAllowedChanged) {
        timeline = freshTimeline()
        engine.updateComments(timeline.comments, true)
      }
      if (next.opacity !== appliedOpacity) {
        engine.setOpacity(next.opacity)
        appliedOpacity = next.opacity
      }
      if (next.scrollDuration !== appliedScrollDuration) {
        for (const comment of pool) {
          if (comment.mode === 'scroll') comment.duration = next.scrollDuration
        }
        engine.setAllDuration('scroll', next.scrollDuration, false)
        appliedScrollDuration = next.scrollDuration
      }
      stage.style.fontSize = `${next.fontSize}px`
      const sizeChanged = viewport.width !== appliedWidth || viewport.height !== appliedHeight
      if (sizeChanged && !lanesChanged && !fontChanged) engine.resize()
      appliedWidth = viewport.width
      appliedHeight = viewport.height
    }

    const layout = () => {
      if (disposed) return
      const next = measure()
      viewportRef.current = next.viewport
      applyPlacement(next.placement, next.viewport)
    }

    stage.style.fontSize = `${initial.placement.fontSize}px`
    stage.style.opacity = String(initial.placement.opacity)
    engine.setPlayRate('scroll', video.playbackRate || 1)
    layoutApiRef.current = { layout }

    const pauseEngine = () => {
      if (engine.status === 'playing') engine.pause()
    }
    const startEngine = () => {
      if (disposed || document.hidden || video.paused || video.ended || video.seeking || video.readyState < 2) return
      if (engine.status === 'playing') return
      if (engine.status === 'paused') engine.play()
      else engine.start()
    }
    const resetTimeline = () => {
      pauseEngine()
      engine.stop()
      timeline = freshTimeline()
      engine.updateComments(timeline.comments, true)
      layout()
      startEngine()
    }
    const onPlay = () => startEngine()
    const onPlaying = () => startEngine()
    const onPause = () => pauseEngine()
    const onWaiting = () => pauseEngine()
    const onStalled = () => { if (video.readyState < 3) pauseEngine() }
    let lastPosition = video.currentTime
    const onTimeUpdate = () => {
      if (video.currentTime > lastPosition && engine.status !== 'playing') startEngine()
      lastPosition = video.currentTime
    }
    const onEnded = () => pauseEngine()
    const onSeeking = () => pauseEngine()
    const onSeeked = () => resetTimeline()
    const onLoadedMetadata = () => resetTimeline()
    const onRateChange = () => engine.setPlayRate('scroll', video.playbackRate || 1)
    const onVisibility = () => {
      if (document.hidden) pauseEngine()
      else if (!video.paused && !video.ended) startEngine()
    }

    let layoutFrame = 0
    const scheduleLayout = () => {
      rotated = isPlayerRotated(video)
      if (layoutFrame || disposed) return
      layoutFrame = requestAnimationFrame(() => {
        layoutFrame = 0
        layout()
      })
    }

    const bottomControls = player?.querySelector<HTMLElement>('.player__bottom') ?? null
    const observer = new ResizeObserver(scheduleLayout)
    observer.observe(video)
    if (topControls) observer.observe(topControls)
    if (heading) observer.observe(heading)
    if (bottomControls) observer.observe(bottomControls)
    window.addEventListener('resize', scheduleLayout)
    window.addEventListener('orientationchange', scheduleLayout)
    const app = host.closest<HTMLElement>('.app')
    const attributes = app ? new MutationObserver(scheduleLayout) : null
    attributes?.observe(app!, { attributes: true, attributeFilter: ['data-fullscreen'] })
    if (topControls) attributes?.observe(topControls, { childList: true })

    video.addEventListener('play', onPlay)
    video.addEventListener('playing', onPlaying)
    video.addEventListener('pause', onPause)
    video.addEventListener('waiting', onWaiting)
    video.addEventListener('stalled', onStalled)
    video.addEventListener('timeupdate', onTimeUpdate)
    video.addEventListener('ended', onEnded)
    video.addEventListener('seeking', onSeeking)
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('loadedmetadata', onLoadedMetadata)
    video.addEventListener('ratechange', onRateChange)
    document.addEventListener('visibilitychange', onVisibility)

    initial = measure()
    viewportRef.current = initial.viewport
    applyPlacement(initial.placement, initial.viewport)
    startEngine()

    return () => {
      disposed = true
      if (layoutFrame) cancelAnimationFrame(layoutFrame)
      observer.disconnect()
      attributes?.disconnect()
      window.removeEventListener('resize', scheduleLayout)
      window.removeEventListener('orientationchange', scheduleLayout)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('playing', onPlaying)
      video.removeEventListener('pause', onPause)
      video.removeEventListener('waiting', onWaiting)
      video.removeEventListener('stalled', onStalled)
      video.removeEventListener('timeupdate', onTimeUpdate)
      video.removeEventListener('ended', onEnded)
      video.removeEventListener('seeking', onSeeking)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('loadedmetadata', onLoadedMetadata)
      video.removeEventListener('ratechange', onRateChange)
      document.removeEventListener('visibilitychange', onVisibility)
      layoutApiRef.current = null
      viewportRef.current = emptyViewport
      uninstallLanes()
      engine.destroy()
      stage.innerHTML = ''
      stage.style.opacity = ''
      stage.style.fontSize = ''
      stage.style.top = ''
      stage.style.height = ''
      if (ownRect) Object.defineProperty(stage, 'getBoundingClientRect', ownRect)
      else delete (stage as unknown as { getBoundingClientRect?: unknown }).getBoundingClientRect
      if (ownAppend) Object.defineProperty(stage, 'appendChild', ownAppend)
      else delete (stage as unknown as { appendChild?: unknown }).appendChild
    }
  }, [blockKey, comments, enabled, options.colorMode, videoRef])

  useEffect(() => {
    layoutApiRef.current?.layout()
  }, [
    avoidNotice,
    enabled,
    mini,
    options.area,
    options.fontSize,
    options.opacity,
    options.speed,
    videoRef,
  ])

  return (
    <div className="player__danmu" ref={hostRef} aria-hidden="true" data-enabled={enabled ? '' : undefined} data-engine="danmujs">
      <div className="player__danmu-stage" ref={stageRef} />
    </div>
  )
})
