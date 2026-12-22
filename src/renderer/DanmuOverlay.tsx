import { lazy, memo, Suspense, useEffect, useRef } from 'react'
import { DanmuEngine } from './danmu-engine'
import { emptyViewport, renderOptions, type DanmuOverlayProps } from './danmu-layout'
import { isPlayerRotated } from './player-coordinates'

const MobileDanmuOverlay = lazy(() => import('./MobileDanmuOverlay').then(module => ({ default: module.MobileDanmuOverlay })))

/**
 * Single-canvas high-FPS danmu overlay.
 * Stops requestAnimationFrame completely when disabled, paused, or backgrounded,
 * and releases backing GPU buffers immediately on unmount or disable.
 */
const DesktopDanmuOverlay = memo(function DesktopDanmuOverlay({ videoRef, comments = [], enabled, options, mobile, mini, avoidNotice = false }: DanmuOverlayProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const engineRef = useRef<DanmuEngine | null>(null)
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null)
  const viewportRef = useRef(emptyViewport)
  const optionsRef = useRef(options)
  optionsRef.current = options
  const avoidNoticeRef = useRef(avoidNotice)
  avoidNoticeRef.current = avoidNotice
  const resizeRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    const engine = new DanmuEngine()
    engineRef.current = engine
    return () => {
      engine.dispose()
      engineRef.current = null
      const canvas = canvasRef.current
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
      }
    }
  }, [])

  useEffect(() => {
    const engine = engineRef.current
    const video = videoRef.current
    if (!engine) return
    engine.setComments(comments, video?.currentTime ?? 0)
  }, [comments, videoRef])

  useEffect(() => {
    const canvas = canvasRef.current
    const video = videoRef.current
    const engine = engineRef.current
    if (!canvas || !video || !engine) return

    if (!enabled) {
      ctxRef.current = null
      viewportRef.current = emptyViewport
      canvas.width = 0
      canvas.height = 0
      return
    }

    const ctx = canvas.getContext('2d', { alpha: true })
    if (!ctx) return
    ctxRef.current = ctx

    let rafId = 0

    const surface = mobile ? video : canvas
    const player = mobile ? video.parentElement : null
    const topControls = player?.querySelector<HTMLElement>('.player__top')
    const bottomControls = player?.querySelector<HTMLElement>('.player__bottom')
    const resize = () => {
      const rect = surface.getBoundingClientRect()
      const rotated = mobile && isPlayerRotated(surface)
      // CSS rotation swaps the axis-aligned client rect. Use the logical
      // picture bounds so the canvas and lanes match the upright player.
      const surfaceWidth = rotated ? rect.height : rect.width
      const surfaceHeight = rotated ? rect.width : rect.height
      let viewport = { ...emptyViewport, width: Math.floor(surfaceWidth), height: Math.floor(surfaceHeight) }
      if (mobile) {
        // Keep the picture width and use the vertical black bars for comments.
        const scale = video.videoWidth && video.videoHeight
          ? Math.min(surfaceWidth / video.videoWidth, surfaceHeight / video.videoHeight)
          : 0
        const topStyle = topControls ? getComputedStyle(topControls) : null
        const bottomStyle = bottomControls ? getComputedStyle(bottomControls) : null
        viewport = {
          width: Math.floor(video.videoWidth * scale),
          height: scale ? Math.floor(surfaceHeight) : 0,
          portraitInline: mini && window.innerHeight > window.innerWidth,
          // Keep the comment lanes stable while controls fade in/out; otherwise every tap
          // reflows the canvas and makes the danmu jump vertically.
          topControls: topControls?.offsetHeight ?? 0,
          bottomControls: bottomControls?.offsetHeight ?? 0,
          safeTop: parseFloat(topStyle?.paddingTop ?? '0'),
          safeBottom: parseFloat(bottomStyle?.paddingBottom ?? '0'),
        }
        canvas.style.width = `${viewport.width}px`
        canvas.style.height = `${viewport.height}px`
        // Keep engine lanes fixed below the controls, then slide the whole layer up
        // while controls are hidden so no permanent gap remains above the danmu.
        canvas.style.setProperty('--danmu-top-shift', `${viewport.portraitInline ? viewport.topControls : Math.max(viewport.topControls, viewport.safeTop)}px`)
      }
      if (avoidNoticeRef.current && viewport.height > 0) {
        const notice = video.parentElement?.querySelector<HTMLElement>('.player__source-notice')
        if (notice) {
          const noticeRect = notice.getBoundingClientRect()
          const canvasRect = mobile ? canvas.getBoundingClientRect() : rect
          const logical = (box: DOMRect, element: Element) => {
            if (!rotated) return { top: box.top, bottom: box.bottom }
            const appRect = element.closest<HTMLElement>('.app')?.getBoundingClientRect()
            return appRect ? { top: appRect.right - box.right, bottom: appRect.right - box.left } : { top: box.top, bottom: box.bottom }
          }
          const noticeBounds = logical(noticeRect, notice)
          const canvasBounds = logical(canvasRect, canvas)
          if (noticeBounds.bottom > noticeBounds.top && canvasBounds.bottom > canvasBounds.top) {
            const top = Math.max(0, noticeBounds.top - canvasBounds.top - 4)
            const bottom = Math.min(viewport.height, noticeBounds.bottom - canvasBounds.top + 4)
            if (bottom > top) viewport.avoidBand = { top, bottom }
          }
        }
      }
      viewportRef.current = viewport
      const { width, height } = viewport
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const targetW = Math.round(width * dpr)
      const targetH = Math.round(height * dpr)
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW
        canvas.height = targetH
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      engine.refreshOptions(ctx, width, height, renderOptions(optionsRef.current, viewport, mobile, mini))
    }

    let smoothTime = 0
    let lastFrameAt = 0
    let lastMediaTime = 0
    let smoothReady = false
    const frameTime = (now: number) => {
      const actual = video.currentTime || 0
      if (!smoothReady || !lastFrameAt || video.seeking || Math.abs(actual - lastMediaTime) > 0.35) {
        smoothTime = actual
        lastMediaTime = actual
        smoothReady = true
        lastFrameAt = now
        return smoothTime
      }
      const elapsed = Math.min(0.1, Math.max(0, (now - lastFrameAt) / 1000))
      lastFrameAt = now
      lastMediaTime = actual
      // Advance from rAF time so coarse media-clock updates do not leak into motion,
      // then gently reconcile with the real media clock to avoid long-term drift.
      smoothTime += elapsed * (video.playbackRate || 1)
      const drift = actual - smoothTime
      if (Math.abs(drift) > 0.25) smoothTime = actual
      else smoothTime += drift * 0.04
      return smoothTime
    }

    const stopLoop = () => {
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      smoothReady = false
      lastFrameAt = 0
    }

    const tick = (now: number) => {
      rafId = 0
      if (!enabled || document.hidden || video.paused || video.ended || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return
      const { width, height } = viewportRef.current
      if (width > 0 && height > 0) {
        engine.draw(ctx, frameTime(now), width, height, renderOptions(optionsRef.current, viewportRef.current, mobile, mini))
      }
      rafId = requestAnimationFrame(tick)
    }

    const startLoop = () => {
      if (rafId || !enabled || document.hidden || video.paused || video.ended) return
      rafId = requestAnimationFrame(tick)
    }

    const onSeeked = () => {
      engine.reset(video.currentTime || 0)
      smoothReady = false
      lastFrameAt = 0
      const { width, height } = viewportRef.current
      if (width > 0 && height > 0) {
        ctx.clearRect(0, 0, width, height)
        if (!video.paused) startLoop()
      }
    }

    const onVisibility = () => {
      if (document.hidden) stopLoop()
      else startLoop()
    }

    const observer = new ResizeObserver(resize)
    observer.observe(surface)
    if (topControls) observer.observe(topControls)
    if (bottomControls) observer.observe(bottomControls)
    resizeRef.current = resize
    resize()

    if (mobile) {
      video.addEventListener('loadedmetadata', resize)
      video.addEventListener('resize', resize)
      video.addEventListener('emptied', resize)
    }
    video.addEventListener('waiting', stopLoop)
    video.addEventListener('canplay', startLoop)
    video.addEventListener('playing', startLoop)
    video.addEventListener('pause', stopLoop)
    video.addEventListener('ended', stopLoop)
    video.addEventListener('seeked', onSeeked)
    document.addEventListener('visibilitychange', onVisibility)

    if (!video.paused && !video.ended && !document.hidden) startLoop()

    return () => {
      resizeRef.current = null
      stopLoop()
      observer.disconnect()
      ctxRef.current = null
      video.removeEventListener('loadedmetadata', resize)
      video.removeEventListener('resize', resize)
      video.removeEventListener('emptied', resize)
      video.removeEventListener('waiting', stopLoop)
      video.removeEventListener('canplay', startLoop)
      video.removeEventListener('playing', startLoop)
      video.removeEventListener('pause', stopLoop)
      video.removeEventListener('ended', stopLoop)
      video.removeEventListener('seeked', onSeeked)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled, comments, mobile, mini, videoRef])

  useEffect(() => {
    resizeRef.current?.()
  }, [avoidNotice])

  // Repaint immediately when a setting changes while the video is paused.
  useEffect(() => {
    const engine = engineRef.current
    const ctx = ctxRef.current
    const video = videoRef.current
    const viewport = viewportRef.current
    const { width, height } = viewport
    if (!enabled || !engine || !ctx || !video || width <= 0 || height <= 0) return
    if (video.paused || video.ended) {
      engine.refreshOptions(ctx, width, height, renderOptions(optionsRef.current, viewport, mobile, mini))
    }
  }, [enabled, mobile, mini, options.opacity, options.fontSize, options.area, options.speed, options.colorMode, options.blockWords, videoRef])

  return <canvas className="player__danmu" ref={canvasRef} aria-hidden="true" data-enabled={enabled ? '' : undefined} />
})

export const DanmuOverlay = memo(function DanmuOverlay(props: DanmuOverlayProps) {
  if (!props.mobile) return <DesktopDanmuOverlay {...props} />
  const placeholder = <div className="player__danmu" aria-hidden="true" data-enabled={props.enabled ? '' : undefined} data-engine="danmujs" />
  if (!props.enabled) return placeholder
  return <Suspense fallback={placeholder}>
    <MobileDanmuOverlay {...props} />
  </Suspense>
})
