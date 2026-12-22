import type Hls from 'hls.js'
import type { Playback } from '../contract/types'
import { similarity } from '../shared/rules/alignment'
import type { ResolvedAlignmentConfig } from '../shared/rules/config'
import type { AlignmentResult, FrameSample, ScoredSample } from '../shared/rules/types'
import { abortReason, checkAbort } from './abort'
import { beginPlaybackMetric } from '../shared/playback-metrics'

function luminance(pixels: Uint8ClampedArray, i: number): number {
  return pixels[i]! * 0.299 + pixels[i + 1]! * 0.587 + pixels[i + 2]! * 0.114
}

export function frameSample(pixels: Uint8ClampedArray): FrameSample {
  let hash = ''
  let nibble = 0
  let bits = 0
  let min = Infinity, max = -Infinity
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const index = (y * 9 + x) * 4
      const left = luminance(pixels, index), right = luminance(pixels, index + 4)
      min = Math.min(min, left, right)
      max = Math.max(max, left, right)
      nibble = (nibble << 1) | Number(left > right)
      if (++bits === 4) {
        hash += nibble.toString(16)
        nibble = 0
        bits = 0
      }
    }
  }
  // Near-flat frames, including slightly noisy encodes of black, carry no reliable anchor.
  return max - min >= 4 ? { valid: true, hash } : { valid: false, hash: '' }
}

export function videoFrameSample(video: HTMLVideoElement, unavailable?: (reason: string) => void): FrameSample {
  if (video.seeking || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.videoWidth < 1 || video.videoHeight < 1) {
    unavailable?.(video.seeking ? 'seeking' : 'media-not-ready')
    return { valid: false, hash: '' }
  }
  const canvas = document.createElement('canvas')
  try {
    canvas.width = 9
    canvas.height = 8
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) { unavailable?.('canvas-unavailable'); return { valid: false, hash: '' } }
    context.imageSmoothingQuality = 'high'
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    const frame = frameSample(context.getImageData(0, 0, canvas.width, canvas.height).data)
    if (!frame.valid) unavailable?.('empty-frame')
    return frame
  } catch (error) {
    unavailable?.(error instanceof DOMException && error.name === 'SecurityError' ? 'canvas-security' : 'canvas-unavailable')
    return { valid: false, hash: '' }
  } finally {
    canvas.width = 0
    canvas.height = 0
  }
}

function waitForMedia(video: HTMLVideoElement, name: 'loadedmetadata' | 'loadeddata' | 'seeked', signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    checkAbort(signal)
    const done = () => { cleanup(); resolve() }
    const stop = () => { cleanup(); reject(abortReason(signal)) }
    const cleanup = () => {
      video.removeEventListener(name, done)
      signal.removeEventListener('abort', stop)
    }
    video.addEventListener(name, done, { once: true })
    signal.addEventListener('abort', stop, { once: true })
  })
}

export function waitForSeek(video: HTMLVideoElement, signal: AbortSignal): Promise<void> {
  return waitForMedia(video, 'seeked', signal)
}

export function switchOffset(
  verdict: Pick<AlignmentResult, 'verified' | 'layer' | 'reason' | 'offsetSeconds'>,
  manualBuiltin: boolean, fromDuration: number | undefined, decodedDuration: number | undefined,
  config: ResolvedAlignmentConfig,
): number | undefined {
  if (verdict.verified || verdict.layer === 'offset-cache') return verdict.offsetSeconds
  if (!manualBuiltin || verdict.reason !== 'no-match' || fromDuration === undefined || decodedDuration === undefined ||
      !Number.isFinite(fromDuration) || !Number.isFinite(decodedDuration) || fromDuration <= 0 || decodedDuration <= 0) return
  const difference = Math.abs(fromDuration - decodedDuration)
  if (difference <= Math.min(config.absoluteToleranceSec, fromDuration * config.ratioTolerance)) return 0
}

/** Offset for an explicit line switch, keeping the clock when the rules judge the runtimes compatible. */
export function manualSwitchOffset(
  verdict: Pick<AlignmentResult, 'verified' | 'layer' | 'reason' | 'offsetSeconds' | 'durationJudge'>,
  manualBuiltin: boolean, manualSwitch: boolean, fromDuration: number | undefined, decodedDuration: number | undefined,
  config: ResolvedAlignmentConfig,
): number | undefined {
  const aligned = switchOffset(verdict, manualBuiltin, fromDuration, decodedDuration, config)
  if (aligned !== undefined) return aligned
  return manualSwitch && verdict.reason === 'no-match' && verdict.durationJudge?.verdict === 'consistent' ? 0 : undefined
}

function waitForDecodedFrame(video: HTMLVideoElement, signal: AbortSignal): Promise<void> {
  if (!video.requestVideoFrameCallback) {
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  }
  return new Promise((resolve, reject) => {
    checkAbort(signal)
    const stop = () => { video.cancelVideoFrameCallback(handle); signal.removeEventListener('abort', stop); reject(abortReason(signal)) }
    const handle = video.requestVideoFrameCallback(() => { signal.removeEventListener('abort', stop); resolve() })
    signal.addEventListener('abort', stop, { once: true })
  })
}

/** The same abort signal covers attachment, metadata, play(), seeking and decoded frames. */
export async function scorePlaybackOffsets(
  playback: Playback, position: number, offsets: readonly number[], reference: FrameSample,
  budgetMs: number, prepareBudgetMs: number, parent?: AbortSignal, preferNativeHls = false, stopSimilarity?: number,
): Promise<{ samples: ScoredSample[]; elapsedMs: number; decodedDuration?: number }> {
  if (!offsets.length || budgetMs <= 0) return { samples: [], elapsedMs: 0 }
  if (parent) checkAbort(parent)
  const controller = new AbortController()
  const signal = controller.signal
  let failure: unknown
  const abort = (reason: unknown) => {
    if (signal.aborted) return
    failure = reason
    controller.abort()
  }
  let timeout = setTimeout(() => abort(new Error('alignment-prepare-timeout')), prepareBudgetMs)
  const finishPrepare = beginPlaybackMetric('alignment-prepare', { sourceKey: playback.sourceKey, format: playback.format })
  let finishSampling: ReturnType<typeof beginPlaybackMetric> | undefined
  const cancel = () => abort(parent && abortReason(parent))
  parent?.addEventListener('abort', cancel, { once: true })
  const video = document.createElement('video')
  video.crossOrigin = 'anonymous'
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'
  // WebKit does not reliably expose decoded pixels from an unattached video.
  video.setAttribute('aria-hidden', 'true')
  video.tabIndex = -1
  Object.assign(video.style, { position: 'fixed', top: '0', left: '0', width: '160px', height: '90px', opacity: '0', pointerEvents: 'none' })
  document.body.appendChild(video)
  const unavailable = () => abort(new Error('alignment-media-unavailable'))
  const mediaError = () => { if (video.error) unavailable() }
  video.addEventListener('error', mediaError)
  let hls: Hls | undefined
  const sample = async () => {
    if (playback.format === 'hls' && !preferNativeHls) {
      const { default: Hls } = await import('hls.js')
      checkAbort(signal)
      if (Hls.isSupported()) {
        hls = new Hls({ enableWorker: false, startPosition: position, maxBufferLength: 4, maxMaxBufferLength: 4 })
        hls.on(Hls.Events.ERROR, (_event, data) => { if (data.fatal) unavailable() })
        hls.loadSource(playback.url)
        hls.attachMedia(video)
      }
    }
    if (!hls) {
      video.src = playback.url
    }
    if (video.readyState < HTMLMediaElement.HAVE_METADATA) await waitForMedia(video, 'loadedmetadata', signal)
    const sampleScale = Math.min(1, 160 / Math.max(1, video.videoWidth), 90 / Math.max(1, video.videoHeight))
    video.style.width = Math.max(16, Math.round(video.videoWidth * sampleScale)) + 'px'
    video.style.height = Math.max(9, Math.round(video.videoHeight * sampleScale)) + 'px'
    const initialTarget = offsets.map(offset => position + offset).find(target => target >= 0 && target < video.duration)
    if (initialTarget !== undefined && Math.abs(video.currentTime - initialTarget) > 0.001) {
      // Decode the target while paused. Starting playback here advances the clock,
      // and WebKit may never report another frame for the short seek back to it.
      const decoded = typeof video.requestVideoFrameCallback === 'function' ? waitForDecodedFrame(video, signal) : undefined
      const seeked = waitForMedia(video, 'seeked', signal)
      video.currentTime = initialTarget
      if (decoded) await Promise.all([seeked, decoded])
      else { await seeked; await waitForDecodedFrame(video, signal) }
    } else if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      await waitForMedia(video, 'loadeddata', signal)
    }
    checkAbort(signal)
    // Decode every candidate position while the media is prepared. An HLS seek has to
    // fetch a segment before a frame exists, so charging that wait to the 1200 ms frame
    // comparison budget rejected every cross-line switch on a real connection.
    video.pause()
    const frames: Array<{ offsetSeconds: number; frame: FrameSample }> = []
    let unavailableReason: string | undefined
    const capture = async (offsetSeconds: number) => {
      const duration = Number.isFinite(video.duration) ? video.duration : playback.duration ?? Infinity
      const target = position + offsetSeconds
      if (target < 0 || target >= duration) return undefined
      if (Math.abs(video.currentTime - target) > 0.001) {
        // A paused seek can present its only frame before seeked fires. Register
        // the frame callback first, and keep the clock paused at the sample target.
        const decoded = typeof video.requestVideoFrameCallback === 'function' ? waitForDecodedFrame(video, signal) : undefined
        const seeked = waitForMedia(video, 'seeked', signal)
        video.currentTime = target
        if (decoded) await Promise.all([seeked, decoded])
        else { await seeked; await waitForDecodedFrame(video, signal) }
      }
      checkAbort(signal)
      return videoFrameSample(video, reason => { unavailableReason = reason })
    }
    for (const offsetSeconds of offsets) {
      const frame = await capture(offsetSeconds)
      if (!frame) continue
      frames.push({ offsetSeconds, frame })
      // A verified match ends the search; mirrored offsets only matter when this one misses.
      if (reference.valid && frame.valid && stopSimilarity !== undefined && similarity(reference, frame) >= stopSimilarity) break
    }
    clearTimeout(timeout)
    finishPrepare('ready')
    const samplingStart = performance.now()
    finishSampling = beginPlaybackMetric('alignment', { sourceKey: playback.sourceKey, format: playback.format })
    timeout = setTimeout(() => abort(new Error('alignment-budget-exceeded')), budgetMs)
    const scored: ScoredSample[] = []
    for (const { offsetSeconds, frame } of frames) {
      checkAbort(signal)
      const sample = { offsetSeconds, similarity: similarity(reference, frame), valid: reference.valid && frame.valid }
      scored.push(sample)
      if (sample.valid && stopSimilarity !== undefined && sample.similarity >= stopSimilarity) break
    }
    const elapsedMs = performance.now() - samplingStart
    finishSampling('ready', { similarity: Math.max(...scored.filter(row => row.valid).map(row => row.similarity), 0), reason: unavailableReason })
    const decodedDuration = frames.length && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0 ? video.duration : undefined
    return { samples: scored, elapsedMs, decodedDuration }
  }
  try {
    const aborted = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(failure ?? abortReason(signal)), { once: true }))
    return await Promise.race([aborted, sample()])
  } catch (error) {
    const outcome = parent?.aborted ? 'cancelled' : 'failed'
    const reason = error instanceof Error ? error.message : undefined
    finishPrepare(outcome, { reason })
    finishSampling?.(outcome, { reason })
    throw error
  } finally {
    clearTimeout(timeout)
    parent?.removeEventListener('abort', cancel)
    video.removeEventListener('error', mediaError)
    video.pause()
    hls?.destroy()
    video.removeAttribute('src')
    video.load()
    video.remove()
  }
}
