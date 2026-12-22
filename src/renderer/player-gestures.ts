import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react'
import { SPEEDS } from '../contract/constants'
import { isPlayerRotated } from './player-coordinates'

const HOLD_MS = 400
const BOOST_HINT_MS = 500
const MOVE_THRESHOLD = 12
const DOUBLE_TAP_MS = 280
const HOLD_RATE = SPEEDS[SPEEDS.length - 1]

type Contact = {
  pointer: number
  element: HTMLVideoElement
  bounds: DOMRect
  rotated: boolean
  startedPaused: boolean
  x: number
  y: number
  start: number
  time: number
  hold?: ReturnType<typeof setTimeout>
  restoreRate?: number
  target?: number
}

type Options = {
  video: RefObject<HTMLVideoElement | null>
  enabled: boolean
  idle: boolean
  onReveal(): void
  onHide(): void
  onToggle(): void
  onSeek(position: number): void
}

export function usePlayerGestures({ video, enabled, idle, onReveal, onHide, onToggle, onSeek }: Options) {
  const contact = useRef<Contact>(undefined)
  const lastTap = useRef<{ time: number; x: number; y: number; timer?: ReturnType<typeof setTimeout> }>(undefined)
  const [boostPhase, setBoostPhase] = useState<'idle' | 'hint' | 'sustained'>('idle')
  const [preview, setPreview] = useState<{ position: number; delta: number }>()

  const clearTap = () => {
    clearTimeout(lastTap.current?.timer)
    lastTap.current = undefined
  }

  const cancel = () => {
    clearTap()
    const current = contact.current
    if (!current) return
    contact.current = undefined
    clearTimeout(current.hold)
    if (current.restoreRate !== undefined) {
      current.element.playbackRate = current.restoreRate
      setBoostPhase('idle')
    }
    if (current.target !== undefined) setPreview(undefined)
  }

  useEffect(() => {
    const element = video.current
    if (!enabled || !element) return
    const interrupt = (event: globalThis.PointerEvent) => {
      if (!event.isPrimary || event.target !== element) cancel()
    }
    const onPause = () => {
      // pause() updates the flag before the queued event. Keep a swipe begun in between.
      if (!contact.current?.startedPaused) cancel()
    }
    document.addEventListener('pointerdown', interrupt, true)
    document.addEventListener('visibilitychange', cancel)
    window.addEventListener('pagehide', cancel)
    window.addEventListener('blur', cancel)
    window.addEventListener('resize', cancel)
    element.addEventListener('pause', onPause)
    element.addEventListener('emptied', cancel)
    return () => {
      cancel()
      document.removeEventListener('pointerdown', interrupt, true)
      document.removeEventListener('visibilitychange', cancel)
      window.removeEventListener('pagehide', cancel)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('resize', cancel)
      element.removeEventListener('pause', onPause)
      element.removeEventListener('emptied', cancel)
    }
  }, [enabled, video])

  const onPointerDown = (event: PointerEvent<HTMLVideoElement>) => {
    if (!enabled || !event.isPrimary || event.button !== 0) return
    const element = event.currentTarget
    clearTimeout(lastTap.current?.timer)
    const current: Contact = {
      element, pointer: event.pointerId, bounds: element.getBoundingClientRect(),
      rotated: isPlayerRotated(element), startedPaused: element.paused,
      x: event.clientX, y: event.clientY, start: element.currentTime, time: Date.now(),
    }
    contact.current = current
    element.setPointerCapture(event.pointerId)
    if (element.paused || element.playbackRate >= HOLD_RATE) return
    current.hold = setTimeout(() => {
      if (element.paused || element.ended || element.seeking || element.readyState < 2) return
      clearTap()
      // Only override the live element. Saved speed and adaptive speed stay independent.
      current.restoreRate = element.playbackRate
      element.playbackRate = HOLD_RATE
      setBoostPhase('hint')
      current.hold = setTimeout(() => setBoostPhase('sustained'), BOOST_HINT_MS)
    }, HOLD_MS)
  }

  const onPointerMove = (event: PointerEvent<HTMLVideoElement>) => {
    const current = contact.current
    if (!current || current.pointer !== event.pointerId) return
    const { bounds, element } = current
    const { clientX: x, clientY: y } = event
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return cancel()
    if (current.restoreRate !== undefined) return
    const dx = current.rotated ? y - current.y : x - current.x
    const dy = current.rotated ? current.x - x : y - current.y
    if (current.target === undefined) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < MOVE_THRESHOLD) return
      if (Math.abs(dx) < Math.abs(dy) * 1.4 || !Number.isFinite(element.duration) || element.duration <= 0) return cancel()
      clearTimeout(current.hold)
      clearTap()
    }
    // A full swipe covers at most two minutes, and never more than the clip itself.
    const width = current.rotated ? bounds.height : bounds.width
    const offset = Math.round(dx / width * Math.min(120, element.duration))
    const position = Math.max(0, Math.min(current.start + offset, element.duration - 0.1))
    if (position === current.target) return
    current.target = position
    setPreview({ position, delta: Math.round(position - current.start) })
  }

  const onPointerUp = (event: PointerEvent<HTMLVideoElement>) => {
    const current = contact.current
    if (!current || current.pointer !== event.pointerId) return
    const previous = lastTap.current
    cancel()
    if (!enabled || current.restoreRate !== undefined) return
    if (current.target !== undefined) {
      if (current.target !== current.start) onSeek(current.target)
      return
    }
    const now = Date.now()
    if (now - current.time >= HOLD_MS) return
    if (previous && now - previous.time < DOUBLE_TAP_MS && Math.hypot(previous.x - current.x, previous.y - current.y) < 44) {
      onToggle()
      return
    }
    if (idle) onReveal()
    lastTap.current = {
      time: now, x: current.x, y: current.y,
      timer: idle ? undefined : setTimeout(onHide, DOUBLE_TAP_MS),
    }
  }

  return {
    boosting: boostPhase !== 'idle', showBoostHint: boostPhase === 'hint',
    preview, holdRate: HOLD_RATE,
    handlers: {
      onPointerDown, onPointerMove, onPointerUp, onPointerCancel: cancel,
      onLostPointerCapture: () => { if (contact.current) cancel() },
    },
  }
}
