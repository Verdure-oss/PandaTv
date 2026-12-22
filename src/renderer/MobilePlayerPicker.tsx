import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { t } from '../contract/copy'
import { dataAttr, Icon } from './components'
import { isPlayerRotated } from './player-coordinates'
import { useBackHandler } from './router'

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/**
 * Base UI's floating positioner assumes viewport coordinates, while Android
 * fullscreen rotates `.app` in place. A drawer portaled into `.app` uses the
 * same local coordinate space as the rest of the player, stays on the right
 * in every orientation, and gives the list its own scrollable viewport.
 */
export function MobilePlayerPicker<Value extends string | number>({
  items,
  value,
  onChange,
  children,
  className = 'btn btn--ghost',
  label,
  compact = false,
  anchored = false,
  disabled = false,
  onOpenChange,
}: {
  items: readonly { value: Value; label: string }[]
  value: Value
  onChange(value: Value): void
  children: ReactNode
  className?: string
  label: string
  compact?: boolean
  anchored?: boolean
  disabled?: boolean
  onOpenChange?(open: boolean): void
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const scrollThumb = useRef<HTMLSpanElement>(null)
  const selected = useRef<HTMLButtonElement>(null)
  const offset = useRef(0)
  const measurements = useRef<{
    scroller: HTMLDivElement
    trackElement: HTMLDivElement
    paddingTop: number
    viewport: number
    max: number
    thumbHeight: number
    thumbTravel: number
  } | null>(null)
  const moveFrame = useRef(0)
  const flingFrame = useRef(0)
  const drag = useRef<{
    pointerId: number
    startX: number
    pointerX: number
    startOffset: number
    lastX: number
    lastTime: number
    velocity: number
    moved: boolean
  } | null>(null)
  const suppressClick = useRef(false)
  const openChange = useRef(onOpenChange)
  openChange.current = onOpenChange

  const changeOpen = (next: boolean) => {
    setOpen(next)
    openChange.current?.(next)
  }

  const stopAnimation = () => {
    if (moveFrame.current) {
      cancelAnimationFrame(moveFrame.current)
      moveFrame.current = 0
    }
    if (flingFrame.current) {
      cancelAnimationFrame(flingFrame.current)
      flingFrame.current = 0
    }
  }

  const measure = () => {
    const scroller = list.current
    const trackElement = track.current
    if (!scroller || !trackElement) return null
    const style = getComputedStyle(scroller)
    const paddingTop = parseFloat(style.paddingTop) || 0
    const paddingBottom = parseFloat(style.paddingBottom) || 0
    const viewport = Math.max(0, scroller.clientHeight - paddingTop - paddingBottom)
    const max = Math.max(0, trackElement.offsetHeight - viewport)
    const ratio = trackElement.offsetHeight ? viewport / trackElement.offsetHeight : 1
    const thumbHeight = Math.max(24, Math.min(viewport, viewport * ratio))
    const next = {
      scroller,
      trackElement,
      paddingTop,
      viewport,
      max,
      thumbHeight,
      thumbTravel: Math.max(0, viewport - thumbHeight),
    }
    measurements.current = next
    const thumb = scrollThumb.current
    if (thumb) {
      thumb.style.height = `${thumbHeight}px`
      thumb.style.opacity = max > 0 ? '1' : '0'
    }
    return next
  }

  const applyOffset = (next: number) => {
    const metrics = measurements.current ?? measure()
    if (!metrics) return 0
    const value = clamp(next, 0, metrics.max)
    offset.current = value
    // Compositor-only movement: no row layout or paint is needed per frame.
    metrics.trackElement.style.transform = `translate3d(0, ${-value}px, 0)`
    const thumb = scrollThumb.current
    if (thumb) thumb.style.transform = `translate3d(0, ${metrics.max ? value / metrics.max * metrics.thumbTravel : 0}px, 0)`
    return value
  }

  const startFling = (initialVelocity: number) => {
    if (Math.abs(initialVelocity) < 0.08) return
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    let velocity = clamp(initialVelocity, -3.2, 3.2)
    let previous = performance.now()
    const tick = (now: number) => {
      flingFrame.current = 0
      const dt = Math.min(32, Math.max(1, now - previous))
      previous = now
      if (!measurements.current && !measure()) return
      const desired = offset.current + velocity * dt
      const actual = applyOffset(desired)
      if (actual !== desired) velocity = 0
      else velocity *= Math.pow(0.94, dt / 16.667)
      if (Math.abs(velocity) * 16.667 > 0.3) flingFrame.current = requestAnimationFrame(tick)
    }
    flingFrame.current = requestAnimationFrame(tick)
  }

  const revealFocusedOption = (option: HTMLButtonElement) => {
    const metrics = measurements.current ?? measure()
    if (!metrics || !isPlayerRotated(metrics.scroller)) return
    stopAnimation()
    const top = option.offsetTop
    const bottom = top + option.offsetHeight
    let target = offset.current
    if (top < target) target = top
    else if (bottom > target + metrics.viewport) target = bottom - metrics.viewport
    applyOffset(target)
  }

  useBackHandler(open, () => changeOpen(false))

  useLayoutEffect(() => {
    if (!open) return
    const scroller = list.current
    const trackElement = track.current
    const active = selected.current
    const anchor = trigger.current
    if (anchored && anchor && scroller) {
      const place = () => {
        const rect = anchor.getBoundingClientRect()
        scroller.style.right = clamp(innerWidth - rect.right, 8, innerWidth - scroller.offsetWidth - 8) + 'px'
        scroller.style.setProperty('--anchor-y', (rect.top + rect.bottom) / 2 + 'px')
      }
      place()
      active?.focus({ preventScroll: true })
      active?.scrollIntoView({ block: 'nearest' })
      window.addEventListener('resize', place)
      return () => {
        window.removeEventListener('resize', place)
        if (anchor.isConnected) anchor.focus({ preventScroll: true })
      }
    }
    if (scroller && trackElement) {
      offset.current = 0
      const metrics = measure()
      if (isPlayerRotated(scroller)) {
        if (active && metrics) {
          const target = active.offsetTop + metrics.paddingTop - (scroller.clientHeight - active.offsetHeight) / 2
          applyOffset(target)
        } else {
          applyOffset(0)
        }
      } else if (active) {
        scroller.scrollTop = Math.max(0, active.offsetTop - (scroller.clientHeight - active.offsetHeight) / 2)
      }
    }
    active?.focus({ preventScroll: true })
    if (!active) closeButton.current?.focus({ preventScroll: true })

    const observer = typeof ResizeObserver === 'undefined' || !scroller || !trackElement
      ? undefined
      : new ResizeObserver(() => {
        if (!isPlayerRotated(scroller)) return
        measure()
        applyOffset(offset.current)
      })
    if (observer && scroller && trackElement) {
      observer.observe(scroller)
      observer.observe(trackElement)
    }
    return () => {
      observer?.disconnect()
      stopAnimation()
      measurements.current = null
      drag.current = null
      if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true })
    }
  }, [open, anchored])

  const host = trigger.current?.closest<HTMLElement>('.app')
    ?? document.querySelector<HTMLElement>('.app')
    ?? document.body

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      changeOpen(false)
      return
    }
    const options = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])
    if (!options.length) return
    const current = options.indexOf(document.activeElement as HTMLButtonElement)
    let next = -1
    if (event.key === 'ArrowDown') next = current >= 0 && current < options.length - 1 ? current + 1 : 0
    else if (event.key === 'ArrowUp') next = current > 0 ? current - 1 : options.length - 1
    else if (anchored && event.key === 'Tab') next = (current + (event.shiftKey ? -1 : 1) + options.length) % options.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = options.length - 1
    const option = options[next]
    if (!option) return
    event.preventDefault()
    option.focus({ preventScroll: !anchored })
    revealFocusedOption(option)
  }

  // Chromium does not pan a vertical scroller inside an ancestor rotated by
  // CSS (`rotate(90deg)`). Map the physical horizontal drag to a transform on
  // the track, coalesced to one update per animation frame, and add momentum
  // on release. Normal orientations keep native scrolling.
  const onListPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const scroller = list.current
    if (!scroller || !event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0) || !isPlayerRotated(scroller)) return
    stopAnimation()
    measure()
    suppressClick.current = false
    const now = performance.now()
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      pointerX: event.clientX,
      startOffset: offset.current,
      lastX: event.clientX,
      lastTime: now,
      velocity: 0,
      moved: false,
    }
  }

  const onListPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    const now = performance.now()
    const dt = Math.max(1, now - current.lastTime)
    const step = event.clientX - current.lastX
    const sample = step / dt
    current.velocity = current.moved ? current.velocity * 0.7 + sample * 0.3 : sample
    current.lastX = event.clientX
    current.lastTime = now
    if (!current.moved) {
      if (Math.abs(event.clientX - current.startX) < 6) return
      current.moved = true
      event.currentTarget.setPointerCapture(event.pointerId)
    }
    current.pointerX = event.clientX
    if (!moveFrame.current) {
      moveFrame.current = requestAnimationFrame(() => {
        moveFrame.current = 0
        const latest = drag.current
        if (!latest?.moved) return
        applyOffset(latest.startOffset + latest.pointerX - latest.startX)
      })
    }
  }

  const finishListPointer = (event: PointerEvent<HTMLDivElement>, cancelled = false) => {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    if (moveFrame.current) {
      cancelAnimationFrame(moveFrame.current)
      moveFrame.current = 0
    }
    const scroller = list.current
    if (current.moved && !cancelled) applyOffset(current.startOffset + event.clientX - current.startX)
    const idle = performance.now() - current.lastTime
    const velocity = idle <= 80 ? current.velocity : 0
    drag.current = null
    if (scroller?.hasPointerCapture(event.pointerId)) scroller.releasePointerCapture(event.pointerId)
    if (current.moved) {
      suppressClick.current = true
      setTimeout(() => { suppressClick.current = false }, 0)
      if (!cancelled) startFling(velocity)
    }
  }

  const options = open && items.map(item => {
    const active = item.value === value
    return <button ref={active ? selected : undefined} type="button" role="menuitemradio"
      aria-checked={active} className={anchored ? 'menu__item' : 'line-sheet__item'} key={item.value}
      data-checked={dataAttr(active)} onClick={() => {
        changeOpen(false)
        onChange(item.value)
      }}>
      <span className="line-sheet__label">{item.label}</span>
      {active && <span className="line-sheet__check"><Icon name="check" size="sm" /></span>}
    </button>
  })
  return <>
    <button ref={trigger} type="button" className={className} aria-label={label} aria-haspopup={anchored ? 'menu' : 'dialog'}
      aria-expanded={open} data-popup-open={dataAttr(open)} disabled={disabled} onClick={() => changeOpen(!open)}>{children}</button>
    {open && anchored && createPortal(<>
      <div className="line-sheet__scrim settings-menu-scrim" aria-hidden="true" onClick={() => changeOpen(false)} />
      <div ref={list} className="menu settings-menu" role="menu" aria-label={label} onKeyDown={onKeyDown}>{options}</div>
    </>, host)}
    {open && !anchored && createPortal(<>
      <div className="line-sheet__scrim" aria-hidden="true" onClick={() => changeOpen(false)} />
      <section className="line-sheet" data-compact={dataAttr(compact)} role="dialog" aria-modal="true" aria-label={label} onKeyDown={onKeyDown}>
        <header className="line-sheet__head">
          <h2 className="line-sheet__title">{label}</h2>
          <button ref={closeButton} type="button" className="icon-btn line-sheet__close" aria-label={t.action.close}
            onClick={() => changeOpen(false)}><Icon name="close" size="sm" /></button>
        </header>
        <div className="line-sheet__viewport">
          <div ref={list} className="line-sheet__body" role="menu" aria-label={label}
            onPointerDown={onListPointerDown} onPointerMove={onListPointerMove}
            onPointerUp={event => finishListPointer(event)}
            onPointerCancel={event => finishListPointer(event, true)}
            onClickCapture={event => {
              if (!suppressClick.current) return
              suppressClick.current = false
              event.preventDefault()
              event.stopPropagation()
            }}>
            <div ref={track} className="line-sheet__track">{options}</div>
          </div>
          <span className="line-sheet__scrollbar" aria-hidden="true"><span ref={scrollThumb} /></span>
        </div>
      </section>
    </>, host)}
  </>
}
