import type { MobileDanmuComment } from './danmu-mobile'

// A failed placement stops the rest of that danmu.js tick. Thin bursts of
// centered comments before dispatch, so they can't starve scrolling text.
export function mobileDanmuTimeline(pool: readonly MobileDanmuComment[], fromMs: number, lines: number) {
  const comments: MobileDanmuComment[] = []
  const fixedTimes: number[] = []
  let fixedUntil = 0
  for (const comment of pool) {
    if (comment.at < fromMs) continue
    if (comment.mode !== 'scroll') {
      if (lines < 2 || comment.at < fixedUntil) continue
      fixedTimes.push(comment.at)
      fixedUntil = comment.at + comment.duration
    }
    comment.attached_ = false
    comments.push(comment)
  }
  return { comments, fixedTimes }
}

export interface LaneGuardBullet {
  id: string
  mode: MobileDanmuComment['mode']
  height: number
  random: number
  moveV: number
  el: HTMLElement
  options: { duration: number }
  updateOffset(offset: number): unknown
  channel_id?: [number, number]
  top?: number
}

interface LaneRow {
  queue: Record<LaneGuardBullet['mode'], LaneGuardBullet[]>
  operating: Record<LaneGuardBullet['mode'], boolean>
  bookId: Partial<Record<LaneGuardBullet['mode'], string>>
}

interface ChannelInternals {
  channels: LaneRow[]
  channelHeight: number
  containerPos: DOMRect
  direction: string
  danmu: { player: HTMLVideoElement }
  addBullet(bullet: LaneGuardBullet): { result: LaneGuardBullet | false; message: string }
}

function hasUpcomingFixed(times: readonly number[], now: number, duration: number): boolean {
  let first = 0, end = times.length
  while (first < end) {
    const middle = Math.floor((first + end) / 2)
    if (times[middle]! < now) first = middle + 1
    else end = middle
  }
  return first < times.length && times[first]! < now + duration
}

function scrollingLane(channel: ChannelInternals, bullet: LaneGuardBullet, limit: number): number {
  const { channels, containerPos, channelHeight } = channel
  // Leave half a line of horizontal space, including where a faster, longer
  // comment would catch the one ahead just before it exits the player.
  const gap = Math.ceil(channelHeight / 2)
  for (let lane = 0; lane < limit; lane++) {
    const row = channels[lane]!
    if (row.operating.scroll || (row.bookId.scroll && row.bookId.scroll !== bullet.id)) continue
    const head = row.queue.scroll[0]
    if (!head) return lane
    const right = head.el.getBoundingClientRect().right
    if (right + gap > containerPos.right || !(head.moveV > 0)) continue
    if (bullet.moveV > head.moveV) {
      const exitTime = (right - containerPos.left) / head.moveV
      const offset = exitTime * bullet.moveV + gap - containerPos.width
      if (offset > bullet.random) bullet.updateOffset(offset)
    }
    return lane
  }
  return -1
}

function addBullet(channel: ChannelInternals, bullet: LaneGuardBullet, fixedTimes: readonly number[]): ReturnType<ChannelInternals['addBullet']> {
  const rows = channel.channels
  if (rows.some(row => row.queue[bullet.mode].some(item => item.id === bullet.id))) {
    return { result: false, message: 'already on screen' }
  }
  const fixed = rows.findIndex(row => row.queue.top.length || row.queue.bottom.length)
  let lane: number
  if (bullet.mode === 'scroll') {
    // Keep only the last row free for a fixed comment due during this crossing.
    // An active fixed comment stays put until it expires, even if a row clears.
    const now = channel.danmu.player.currentTime * 1000
    const reserve = rows.length > 1 && hasUpcomingFixed(fixedTimes, now, bullet.options.duration)
    const limit = fixed >= 0 ? fixed : rows.length - Number(reserve)
    lane = scrollingLane(channel, bullet, limit)
  } else {
    if (fixed >= 0) return { result: false, message: 'fixed comment busy' }
    // Keep the first row for scrolling even when a fixed comment arrives first.
    lane = rows.length
    while (lane > 1 && !rows[lane - 1]!.queue.scroll.length) lane--
  }
  if (lane < 0 || lane >= rows.length) return { result: false, message: 'no free lane' }
  const row = rows[lane]!
  // Anchor both fixed modes to the top of the player across fullscreen changes.
  if (bullet.mode === 'bottom') bullet.mode = 'top'
  row.queue[bullet.mode].unshift(bullet)
  bullet.channel_id = [lane, 1]
  bullet.el.setAttribute('data-line-index', String(lane + 1))
  bullet.top = lane * channel.channelHeight
  return { result: bullet, message: 'success' }
}

/** Share a single top-down layout across danmu.js's independent mode queues. */
export function installDanmuLaneGuard(engine: unknown, fixedTimes: () => readonly number[]): () => void {
  const channel = (engine as { main?: { channel?: ChannelInternals } } | undefined)?.main?.channel
  if (!channel || typeof channel.addBullet !== 'function') return () => {}
  const original = channel.addBullet
  const patched = function (this: ChannelInternals, bullet: LaneGuardBullet) {
    if (this.direction !== 'r2l' || !this.channels.length || Math.ceil(bullet.height / this.channelHeight) !== 1) {
      return original.call(this, bullet)
    }
    return addBullet(this, bullet, fixedTimes())
  }
  channel.addBullet = patched
  return () => {
    if (channel.addBullet === patched) channel.addBullet = original
  }
}
