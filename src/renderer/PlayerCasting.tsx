import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Dialog } from '@base-ui/react/dialog'
import { Slider } from '@base-ui/react/slider'
import type { CastDevice, CastMedia, CastSession, MobileCast } from '../shared/api'
import { t, fmt } from '../contract/copy'
import { clock } from '../contract/rules'
import { SEEK_STEP_SECONDS } from '../contract/constants'
import { extra } from '../copy.extra'
import { Icon } from './components'
import { useBackHandler } from './router'

type Dlna = Extract<MobileCast, { kind: 'dlna' }>
type AirPlay = Extract<MobileCast, { kind: 'airplay' }>
type AirPlayVideo = HTMLVideoElement & {
  webkitShowPlaybackTargetPicker?: () => void
  webkitCurrentPlaybackTargetIsWireless?: boolean
}
type CastingProps = {
  media: CastMedia
  video: RefObject<HTMLVideoElement | null>
  player: RefObject<HTMLDivElement | null>
  enabled: boolean
  notify(message: string): void
}

function CastDialog({ open, onOpenChange, busy, enabled, active, container, children }: {
  open: boolean; onOpenChange(value: boolean): void; busy?: boolean; enabled: boolean; active?: boolean
  container: HTMLElement | null | undefined; children: ReactNode
}) {
  useBackHandler(open, () => { if (!busy) onOpenChange(false) })

  return <Dialog.Root open={open} onOpenChange={value => { if (!busy) onOpenChange(value) }}>
    <Dialog.Trigger className="icon-btn icon-btn--lg player__cast" aria-label={extra.cast} disabled={!enabled} data-active={active ? '' : undefined}>
      <Icon name="cast" /><span className="player__cast-label">{extra.cast}</span>
    </Dialog.Trigger>
    <Dialog.Portal container={container}>
      <Dialog.Backdrop className="dialog-backdrop" />
      <Dialog.Viewport className="dialog-viewport cast-dialog__viewport">
        <Dialog.Popup className="dialog cast-dialog">
          <div className="cast-dialog__heading">
            <Dialog.Title className="dialog__title">{extra.cast}</Dialog.Title>
            <Dialog.Close className="icon-btn" disabled={busy} aria-label={t.action.close}><Icon name="close" /></Dialog.Close>
          </div>
          {children}
        </Dialog.Popup>
      </Dialog.Viewport>
    </Dialog.Portal>
  </Dialog.Root>
}

function CastProgress({ children }: { children: string }) {
  return <p className="dialog__desc cast-dialog__progress" role="status"><span className="spinner spinner--sm" aria-hidden="true" />{children}</p>
}

function CastControls({ player, status, duration, position, paused, busy, action, onAction, onToggle, onSeek }: {
  player: HTMLDivElement | null; status: string; duration: number; position: number; paused: boolean; busy?: boolean
  action: string; onAction(): void; onToggle(): void; onSeek(position: number): void
}) {
  const [draft, setDraft] = useState<number | null>(null)
  const limit = Number.isFinite(duration) && duration > 0 ? duration : 0
  const elapsed = Math.min(limit, Math.max(0, draft ?? position))
  const toggleLabel = paused ? t.player.play : t.player.pause

  return player && createPortal(<section className="player__remote" aria-label={extra.cast}>
    <div className="player__remote-controls">
      <div className="player__remote-device">
        <div className="player__cast-status" role="status"><Icon name="cast" /><span>{status}</span></div>
        <button className="btn" type="button" disabled={busy} onClick={onAction}>{action}</button>
      </div>
      <div className="player__remote-actions">
        <button className="icon-btn" type="button" aria-label={fmt(extra.castRewind, { n: SEEK_STEP_SECONDS })}
          disabled={busy || elapsed <= 0} onClick={() => onSeek(Math.max(0, elapsed - SEEK_STEP_SECONDS))}><Icon name="rewind" /></button>
        <button className="icon-btn player__remote-play" type="button" aria-label={toggleLabel} disabled={busy} onClick={onToggle}><Icon name={paused ? 'play' : 'pause'} /></button>
        <button className="icon-btn" type="button" aria-label={fmt(extra.castForward, { n: SEEK_STEP_SECONDS })}
          disabled={busy || elapsed >= limit} onClick={() => onSeek(Math.min(limit, elapsed + SEEK_STEP_SECONDS))}><Icon name="forward" /></button>
      </div>
      <div className="player__remote-timeline">
        <time>{clock(elapsed)}</time>
        <Slider.Root className="slider player__remote-seek" min={0} max={Math.ceil(limit) || 1} value={Math.floor(elapsed)} disabled={busy || !limit}
          onValueChange={value => setDraft(value)} onValueCommitted={(value, details) => {
            setDraft(null)
            if (!details.event.type.endsWith('cancel')) onSeek(Math.min(value, limit))
          }}>
          <Slider.Control className="slider__control">
            <Slider.Track className="slider__track">
              <Slider.Indicator className="slider__range" />
              <Slider.Thumb className="slider__thumb" aria-label={t.player.seek} aria-valuetext={clock(elapsed)} />
            </Slider.Track>
          </Slider.Control>
        </Slider.Root>
        <time>{clock(limit)}</time>
      </div>
    </div>
  </section>, player)
}

export function DlnaCasting({ bridge, media, video, player, title, enabled, notify, onConnecting, onStart, onPosition, onEnd }: CastingProps & {
  bridge: Dlna; title: string; onConnecting(value: boolean): void
  onStart(position: number): void; onPosition(position: number): void; onEnd(position: number): void
}) {
  const [open, setOpen] = useState(false)
  const [operation, setOperation] = useState<'discover' | 'start' | 'control'>()
  const [devices, setDevices] = useState<CastDevice[]>([])
  const [session, setSession] = useState<CastSession>()
  const [failure, setFailure] = useState('')
  const active = useRef<CastSession>(undefined)
  const connecting = useRef<AbortController>(undefined)
  const controlling = useRef(false)
  const mounted = useRef(false)
  const callbacks = useRef({ onConnecting, onStart, onPosition, onEnd, notify })
  callbacks.current = { onConnecting, onStart, onPosition, onEnd, notify }

  const finish = (remote: CastSession) => {
    active.current = undefined
    setSession(undefined)
    setOpen(false)
    callbacks.current.onEnd(remote.position)
  }

  const cancelConnection = () => {
    if (!connecting.current) return
    connecting.current.abort()
    connecting.current = undefined
    callbacks.current.onConnecting(false)
    setOperation(undefined)
  }

  useEffect(() => {
    mounted.current = true
    const stop = () => {
      cancelConnection()
      setOpen(false)
      const current = active.current
      if (!current) return
      finish(current)
      void bridge.control(current.id, 'stop').catch(() => {})
    }
    window.addEventListener('pagehide', stop)
    return () => {
      mounted.current = false
      window.removeEventListener('pagehide', stop)
      stop()
    }
  }, [bridge])

  useEffect(() => {
    if (!session?.id || operation === 'control') return
    let live = true
    let failures = 0
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      const update = await bridge.control(session.id, 'status').catch(() => undefined)
      if (!live || controlling.current || active.current?.id !== session.id) return
      failures = update ? 0 : failures + 1
      if (update?.stopped || failures >= 2) {
        if (!update) void bridge.control(session.id, 'stop').catch(() => {})
        finish(update ?? active.current)
        callbacks.current.notify(extra.castEnded)
        return
      }
      if (update) {
        active.current = update
        callbacks.current.onPosition(update.position)
        setSession(update)
      }
      timer = setTimeout(() => void poll(), 3500)
    }
    timer = setTimeout(() => void poll(), 3500)
    return () => { live = false; clearTimeout(timer) }
  }, [bridge, session?.id, operation])

  const discover = async () => {
    setOperation('discover')
    setFailure('')
    setDevices([])
    try {
      const found = await bridge.discover()
      if (mounted.current) setDevices(found)
    } catch {
      if (mounted.current) setFailure(extra.castFailed)
    } finally {
      if (mounted.current) setOperation(undefined)
    }
  }

  const connect = async (deviceId: string) => {
    if (operation || connecting.current || !enabled) return
    const controller = new AbortController()
    connecting.current = controller
    setOperation('start')
    setFailure('')
    const position = video.current?.currentTime ?? 0
    callbacks.current.onConnecting(true)
    try {
      const remote = await bridge.start({ url: media.url, format: media.format, deviceId, title, position }, controller.signal)
      if (controller.signal.aborted) return
      active.current = remote
      setSession(remote)
      callbacks.current.onStart(remote.position)
      if (remote.resumed === false) callbacks.current.notify(extra.castFromStart)
      setOpen(false)
    } catch {
      if (!controller.signal.aborted) setFailure(extra.castFailed)
    } finally {
      if (!controller.signal.aborted) {
        connecting.current = undefined
        callbacks.current.onConnecting(false)
        setOperation(undefined)
      }
    }
  }

  const control = async (action: 'play' | 'pause' | 'seek' | 'stop', position?: number) => {
    if (!session || operation || controlling.current) return
    controlling.current = true
    setOperation('control')
    setFailure('')
    // Hold the new thumb position while waiting for the receiver's reply.
    if (position !== undefined) setSession({ ...session, position })
    try {
      const remote = await bridge.control(session.id, action, position)
      if (!mounted.current || active.current?.id !== session.id) return
      if (remote.stopped) finish(remote)
      else {
        active.current = remote
        callbacks.current.onPosition(remote.position)
        setSession(remote)
      }
    } catch {
      if (mounted.current && active.current?.id === session.id) {
        setSession(active.current)
        if (open) setFailure(extra.castControlFailed)
        else notify(extra.castControlFailed)
      }
    } finally {
      controlling.current = false
      if (mounted.current) setOperation(undefined)
    }
  }

  const status = session && fmt(extra.castPlayingOn, { name: session.name })
  return <>
    <CastDialog open={open} enabled={enabled || Boolean(session)} active={Boolean(session)} busy={operation === 'control'} container={player.current?.closest<HTMLElement>('.app')} onOpenChange={value => {
      setOpen(value)
      if (!value) cancelConnection()
      if (value && !session && !operation) void discover()
    }}>
      {session ? <>
        <Dialog.Description className="dialog__desc">{status}</Dialog.Description>
        <div className="dialog__actions">
          <button className="btn" type="button" disabled={Boolean(operation)} onClick={() => void control(session.paused ? 'play' : 'pause')}>{session.paused ? t.player.play : t.player.pause}</button>
          <button className="btn btn--primary" type="button" disabled={Boolean(operation)} onClick={() => void control('stop')}>{extra.castStop}</button>
        </div>
      </> : <>
        {operation === 'discover' && <CastProgress>{extra.castSearching}</CastProgress>}
        {operation === 'start' && <CastProgress>{extra.castConnecting}</CastProgress>}
        {!operation && !failure && !devices.length && <>
          <p role="status">{extra.castNoDevices}</p>
          <Dialog.Description className="dialog__desc">{extra.castNetwork}</Dialog.Description>
        </>}
        {devices.length > 0 && <div className="cast-dialog__devices">{devices.map(device => <button key={device.id} className="btn" type="button" disabled={Boolean(operation) || !enabled} onClick={() => void connect(device.id)}><Icon name="tv" /><span>{device.name}</span></button>)}</div>}
        <div className="dialog__actions"><button className="btn" type="button" disabled={Boolean(operation)} onClick={() => void discover()}>{extra.castScanAgain}</button></div>
      </>}
      {failure && <p className="dialog__desc" role="alert">{failure}</p>}
    </CastDialog>
    {session && status && <CastControls player={player.current} status={status} duration={video.current?.duration ?? 0} position={session.position}
      paused={session.paused} busy={operation === 'control'} action={extra.castStop} onAction={() => void control('stop')}
      onToggle={() => void control(session.paused ? 'play' : 'pause')} onSeek={position => void control('seek', position)} />}
  </>
}

export function AirPlayCasting({ bridge, media, video, player, enabled, notify, position, duration, paused, failed, onActive, onUrl, onToggle, onSeek }: CastingProps & {
  bridge: AirPlay; position: number; duration: number; paused: boolean; failed: boolean
  onActive(active: boolean): void; onUrl(source: string, url?: string): boolean
  onToggle(): void; onSeek(position: number): void
}) {
  const [open, setOpen] = useState(false)
  const [phase, setPhase] = useState<'preparing' | 'ready' | 'failed'>('preparing')
  const [wireless, setWireless] = useState(false)
  const relay = useRef<{ id: string; url: string }>(undefined)
  const preparing = useRef(false)
  const panelOpen = useRef(false)
  const attached = useRef(false)
  const active = useRef(false)
  const mounted = useRef(false)
  const callbacks = useRef({ onActive, onUrl })
  callbacks.current = { onActive, onUrl }
  const pickerTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const release = useCallback((restore: boolean) => {
    clearTimeout(pickerTimeout.current)
    const current = relay.current
    relay.current = undefined
    if (attached.current && restore) callbacks.current.onUrl(media.url)
    attached.current = false
    if (current) void bridge.stop(current.id).catch(() => {})
  }, [bridge, media.url])

  useEffect(() => {
    mounted.current = true
    const element = video.current as AirPlayVideo | null
    const onWirelessChange = () => {
      const connected = attached.current && Boolean(element?.webkitCurrentPlaybackTargetIsWireless)
      if (active.current === connected) return
      clearTimeout(pickerTimeout.current)
      active.current = connected
      panelOpen.current = false
      setOpen(false)
      setWireless(connected)
      callbacks.current.onActive(connected)
      if (!connected) release(true)
    }
    const hide = () => {
      panelOpen.current = false
      setOpen(false)
      active.current = false
      setWireless(false)
      callbacks.current.onActive(false)
      release(true)
    }
    element?.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', onWirelessChange)
    window.addEventListener('pagehide', hide)
    return () => {
      mounted.current = false
      window.removeEventListener('pagehide', hide)
      element?.removeEventListener('webkitcurrentplaybacktargetiswirelesschanged', onWirelessChange)
      if (active.current) {
        active.current = false
        callbacks.current.onActive(false)
      }
      release(false)
    }
  }, [video, release])

  useEffect(() => {
    if (!failed || !attached.current) return
    release(false)
    setPhase('failed')
    if (active.current) {
      active.current = false
      setWireless(false)
      callbacks.current.onActive(false)
    }
    notify(extra.castAirPlayFailed)
  }, [failed, release, notify])

  const prepare = async () => {
    if (preparing.current || relay.current) return
    preparing.current = true
    setPhase('preparing')
    try {
      const next = await bridge.prepare({ url: media.url, format: media.format })
      if (!mounted.current || !panelOpen.current) {
        void bridge.stop(next.id).catch(() => {})
        return
      }
      relay.current = next
      setPhase('ready')
    } catch {
      if (mounted.current && panelOpen.current) setPhase('failed')
    } finally {
      preparing.current = false
    }
  }

  const showPicker = () => {
    const element = video.current as AirPlayVideo | null
    const current = relay.current
    if (!element?.webkitShowPlaybackTargetPicker || !current) return
    if (!attached.current) {
      // The receiver can only play the LAN relay. Keep the existing local URL
      // throughout discovery, then open the picker within this tap's gesture.
      if (!onUrl(media.url, current.url)) { release(false); setPhase('failed'); return }
      attached.current = true
    }
    // The system picker may be dismissed without a wireless-change event.
    // Keep the dialog dismissible and release an unused relay on timeout.
    if (!active.current) {
      clearTimeout(pickerTimeout.current)
      pickerTimeout.current = setTimeout(() => {
        panelOpen.current = false
        setOpen(false)
        release(true)
      }, 120_000)
    } else {
      panelOpen.current = false
      setOpen(false)
    }
    try {
      element.webkitShowPlaybackTargetPicker()
    } catch {
      if (active.current) notify(extra.castControlFailed)
      else { release(true); setPhase('failed') }
    }
  }

  if (!(video.current as AirPlayVideo | null)?.webkitShowPlaybackTargetPicker) return null
  return <>
    <CastDialog open={open} enabled={enabled || wireless} active={wireless} container={player.current?.closest<HTMLElement>('.app')} onOpenChange={value => {
      panelOpen.current = value
      setOpen(value)
      if (value && !relay.current) void prepare()
      else if (!value && !active.current) release(true)
    }}>
      <Dialog.Description className="dialog__desc">{wireless ? extra.castAirPlayActive : phase === 'failed' ? extra.castAirPlayFailed : extra.castNetwork}</Dialog.Description>
      {!wireless && phase === 'preparing' && <CastProgress>{extra.castAirPlayPreparing}</CastProgress>}
      <div className="dialog__actions">
        {phase === 'failed' ? <button className="btn" type="button" onClick={() => void prepare()}>{t.action.retry}</button>
          : <button className="btn btn--primary" type="button" disabled={phase !== 'ready'} onClick={showPicker}>{extra.castAirPlay}</button>}
      </div>
    </CastDialog>
    {wireless && <CastControls player={player.current} status={extra.castAirPlayActive} position={position} paused={paused} duration={duration} busy={!enabled}
      action={extra.castAirPlayDevices} onAction={showPicker} onSeek={onSeek} onToggle={onToggle} />}
  </>
}
