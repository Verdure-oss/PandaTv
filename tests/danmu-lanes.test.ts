import { describe, expect, it } from 'vitest'
import { installDanmuLaneGuard, mobileDanmuTimeline, type LaneGuardBullet } from '../src/renderer/danmu-lanes'
import { buildMobileDanmuComments } from '../src/renderer/danmu-mobile'

function player(lanes: number, fixedTimes: number[] = []) {
  const rows = Array.from({ length: lanes }, () => ({
    queue: { scroll: [] as LaneGuardBullet[], top: [] as LaneGuardBullet[], bottom: [] as LaneGuardBullet[] },
    operating: { scroll: false, top: false, bottom: false },
    bookId: {},
  }))
  const video = { currentTime: 0, playbackRate: 1 }
  const channel = {
    channels: rows,
    channelHeight: 28,
    containerPos: { left: 16, right: 701, width: 685 },
    direction: 'r2l',
    danmu: { player: video },
    addBullet: (_bullet: LaneGuardBullet) => ({ result: false, message: 'original' }),
  }
  const uninstall = installDanmuLaneGuard({ main: { channel } }, () => fixedTimes)
  return { rows, video, channel, uninstall }
}

function bullet(id: string, mode: LaneGuardBullet['mode'] = 'scroll', right = 701): LaneGuardBullet {
  const element = { setAttribute() {}, getBoundingClientRect: () => ({ right }) }
  return {
    id, mode, height: 24, random: 0, moveV: 100, el: element as unknown as HTMLElement,
    options: { duration: mode === 'scroll' ? 8500 : 4000 },
    updateOffset(value: number) { this.random = value },
  }
}

describe('mobile danmu fixed/scroll lane guard', () => {
  it('keeps scrolls during bursts of fixed comments and starts fresh after a seek', () => {
    const pool = buildMobileDanmuComments([
      [0, 5, 0xffffff, 'first'], [0.5, 4, 0xffffff, 'second'], [1, 5, 0xffffff, 'third'],
      [1, 1, 0xffffff, 'scroll'], [4, 4, 0xffffff, 'fourth'],
    ], { fontSize: 20, area: 0.5, speed: 1, opacity: 1 }, 20)
    const initial = mobileDanmuTimeline(pool, 0, 7)
    expect(initial.fixedTimes).toEqual([0, 4000])
    expect(initial.comments.map(item => item.txt)).toEqual(['first', 'scroll', 'fourth'])
    initial.comments[1]!.attached_ = true
    const seeked = mobileDanmuTimeline(pool, 500, 7)
    expect(seeked.comments.map(item => item.txt)).toEqual(['second', 'scroll'])
    expect(seeked.comments.every(item => !item.attached_)).toBe(true)
    expect(mobileDanmuTimeline(pool, 0, 1).comments.map(item => item.txt)).toEqual(['scroll'])
  })

  it.each(['top', 'bottom'] as const)('puts a %s comment directly below scrolling text on a sparse tablet', mode => {
    const { channel, rows } = player(7, [0])
    const fixed = bullet('fixed', mode)
    const scroll = bullet('scroll')
    expect(channel.addBullet(fixed).result).toBe(fixed)
    expect(channel.addBullet(scroll).result).toBe(scroll)
    expect(scroll.top).toBe(0)
    expect(fixed.top).toBe(28)
    expect(channel.addBullet(bullet('duplicate', 'bottom')).result).toBe(false)
    expect(channel.addBullet(bullet('overflow')).result).toBe(false)
    rows[1]!.queue.top = []
    const next = bullet('next')
    expect(channel.addBullet(next).result).toBe(next)
    expect(next.top).toBe(28)
  })

  it('fills a seven-row tablet from the top and leaves just the last lane for an imminent fixed comment', () => {
    const { channel, video } = player(7, [1000, 5500, 10500])
    for (let i = 0; i < 6; i++) {
      const scroll = bullet('scroll-' + i)
      expect(channel.addBullet(scroll).result).toBe(scroll)
      expect(scroll.channel_id).toEqual([i, 1])
    }
    expect(channel.addBullet(bullet('overflow')).result).toBe(false)
    video.currentTime = 1
    const fixed = bullet('fixed', 'top')
    expect(channel.addBullet(fixed).result).toBe(fixed)
    expect(fixed.channel_id).toEqual([6, 1])
  })

  it('reuses upper lanes horizontally, leaving space for faster comments to pass without catching up', () => {
    const { channel } = player(7)
    channel.addBullet(bullet('first', 'scroll', 615))
    const fast = bullet('fast')
    fast.moveV = 150
    expect(channel.addBullet(fast).result).toBe(fast)
    expect(fast.top).toBe(0)
    expect(685 + fast.random - (615 - 16) / 100 * fast.moveV).toBeGreaterThanOrEqual(14)
    const fixed = bullet('fixed', 'top')
    channel.addBullet(fixed)
    expect(fixed.top).toBe(28)
  })

  it('keeps the fixed comment below the last busy scroll even when an earlier row opens up', () => {
    const { channel, rows } = player(7)
    channel.addBullet(bullet('first', 'scroll', 698))
    channel.addBullet(bullet('second'))
    rows[0]!.queue.scroll = []
    const fixed = bullet('fixed', 'top')
    channel.addBullet(fixed)
    expect(fixed.top).toBe(56)
    const next = bullet('next')
    channel.addBullet(next)
    expect(next.top).toBe(0)
  })

  it('releases the last row outside fixed windows and respects the configured scroll duration at 2x', () => {
    const { channel, video } = player(2, [10000])
    video.playbackRate = 2
    video.currentTime = 2
    channel.addBullet(bullet('first'))
    expect(channel.addBullet(bullet('crosses')).result).toBe(false)
    const short = bullet('short')
    short.options.duration = 6000
    expect(channel.addBullet(short).result).toBe(short)
    expect(short.top).toBe(28)
  })

  it('keeps scrolling available on a one-row phone and restores the engine on teardown', () => {
    const { channel, uninstall } = player(1, [0])
    expect(channel.addBullet(bullet('fixed', 'top')).result).toBe(false)
    const scroll = bullet('scroll')
    expect(channel.addBullet(scroll).result).toBe(scroll)
    expect(scroll.top).toBe(0)
    expect(channel.addBullet(scroll).result).toBe(false)
    uninstall()
    expect(channel.addBullet(bullet('later')).message).toBe('original')
  })
})
