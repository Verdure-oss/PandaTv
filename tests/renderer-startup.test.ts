import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { StartupWatchdog } from '../src/renderer/startup-watchdog'
import { needsStartupSeek, playbackHistory, playbackProgress, qualityInfoText } from '../src/renderer/player-model'

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }))
afterEach(() => vi.useRealTimers())

it('accepts the first decodable desktop MP4 frame after zero without weakening resume or replacement seeks', () => {
  const initial = { initial: true, appleMobile: false, paused: false, reattaching: false }
  expect(needsStartupSeek(1.4, 0, 'mp4', initial)).toBe(false)
  expect(needsStartupSeek(1.4, 234, 'mp4', initial)).toBe(true)
  expect(needsStartupSeek(1.4, 0, 'hls', initial)).toBe(true)
  expect(needsStartupSeek(1.4, 0, 'mp4', { ...initial, initial: false })).toBe(true)
  expect(needsStartupSeek(1.4, 0, 'mp4', { ...initial, appleMobile: true })).toBe(true)
  expect(needsStartupSeek(0.5, 0, 'mp4', { ...initial, reattaching: true, paused: true })).toBe(true)
})

it('keeps the exact frame when a line switch happens while paused', () => {
  const pausedSwitch = { initial: false, appleMobile: false, reattaching: false, paused: true }
  expect(needsStartupSeek(0, 1.4, 'mp4', pausedSwitch)).toBe(true)
  expect(needsStartupSeek(0, 0.94, 'mp4', pausedSwitch)).toBe(true)
  expect(needsStartupSeek(0.9, 0.94, 'mp4', pausedSwitch)).toBe(false)
  expect(needsStartupSeek(0, 1.4, 'mp4', { ...pausedSwitch, paused: false })).toBe(true)
})

it('excludes a long pause from startup and resumes with the remaining active deadline', async () => {
  const fail = vi.fn(), watch = new StartupWatchdog(15000, fail)
  watch.setEnabled(true)
  await vi.advanceTimersByTimeAsync(4000)
  watch.setEnabled(false)
  await vi.advanceTimersByTimeAsync(120000)
  expect(fail).not.toHaveBeenCalled()
  watch.setEnabled(true)
  await vi.advanceTimersByTimeAsync(10999)
  expect(fail).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(fail).toHaveBeenCalledTimes(1)
})

it('does not reset or duplicate the deadline on repeated play signals', async () => {
  const fail = vi.fn(), watch = new StartupWatchdog(15000, fail)
  watch.setEnabled(true)
  await vi.advanceTimersByTimeAsync(10000)
  watch.setEnabled(true)
  await vi.advanceTimersByTimeAsync(5000)
  expect(fail).toHaveBeenCalledTimes(1)
  watch.setEnabled(false); watch.setEnabled(true)
  await vi.advanceTimersByTimeAsync(30000)
  expect(fail).toHaveBeenCalledTimes(1)
})

it('cleans up both a completed startup and a destroyed player', async () => {
  const fail = vi.fn()
  for (let i = 0; i < 20; i++) {
    const watch = new StartupWatchdog(15000, fail)
    watch.setEnabled(true)
    await vi.advanceTimersByTimeAsync(100)
    watch.finish(); watch.setEnabled(true)
  }
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(30000)
  expect(fail).not.toHaveBeenCalled()
})

it('keeps the current episode and resume position when playback exits before the end', () => {
  expect(playbackHistory('db-1', 3, 37.9, 120, true, 1)).toEqual({ id: 'db-1', episode: 3, position: 37, duration: 120, at: 1 })
  expect(playbackHistory('db-1', 3, 119.9, 120, true, 1)).toEqual({ id: 'db-1', episode: 4, position: 0, duration: 0, at: 1 })
  expect(playbackHistory('db-1', 3, 5, 0, true)).toBeNull()
  expect(playbackProgress(50, 50, false)).toBeUndefined()
  expect(playbackProgress(50, 51, true)).toBeUndefined()
  expect(playbackProgress(50, 51, false)).toBe(51)
})

it('formats the quality actually playing from the facts the player has', () => {
  expect(qualityInfoText({ quality: '1080P', width: 1920, height: 1080, bitrate: 2_400_000 })).toBe('1080P · 1920×1080 · 2.4 Mbps')
  expect(qualityInfoText({ quality: '720P', bitrate: 1_000_000 })).toBe('720P · 1 Mbps')
  expect(qualityInfoText({ width: 1280, height: 720 })).toBe('1280×720')
  expect(qualityInfoText({ width: 0, height: -1, bitrate: Number.NaN })).toBe('')
  expect(qualityInfoText({})).toBe('')
})
