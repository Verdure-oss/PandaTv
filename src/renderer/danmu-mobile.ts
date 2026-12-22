import type { DanmuColorMode } from '../contract/types'
import type { DanmuTuple } from '../shared/api'
import {
  DANMU_PALETTE,
  isDanmuBlocked,
  normalizeBlockWords,
  resolveDanmuColor,
  type DanmuAvoidBand,
  type DanmuRenderOptions,
} from './danmu-engine'
import type { DanmuViewport } from './danmu-layout'

export const MOBILE_DANMU_SCROLL_DURATION_MS = 8_500
export const MOBILE_DANMU_FIXED_DURATION_MS = 4_000
// danmu.js checks comments in [start - interval, start + interval] on each 250 ms
// tick. Shifting stored starts by the lead keeps them from appearing before their
// timestamp while still leaving room for a late tick at 2x playback.
export const MOBILE_DANMU_SCHEDULE_LEAD_MS = 500
export const MOBILE_DANMU_FONT_FAMILY = '"Inter Variable","Noto Sans SC Variable","PingFang SC","Microsoft YaHei UI",sans-serif'

export interface MobileDanmuComment {
  id: string
  at: number
  start: number
  txt: string
  mode: 'scroll' | 'top' | 'bottom'
  score: number
  duration: number
  attached_?: boolean
  style: Record<string, string | number>
}

export interface MobileDanmuPlacement {
  fontSize: number
  channelSize: number
  area: { start: number; end: number; lines: number }
  opacity: number
  scrollDuration: number
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))

function paletteColor(index: number, text: string): string {
  const hash = (index * 7 + text.length) % DANMU_PALETTE.length
  return DANMU_PALETTE[hash]!
}

export function buildMobileDanmuComments(
  comments: readonly DanmuTuple[],
  options: DanmuRenderOptions,
  fontSize: number,
): MobileDanmuComment[] {
  const blocks = normalizeBlockWords(options.blockWords)
  const colorMode: DanmuColorMode = options.colorMode ?? 'colorful'
  const speed = clamp(options.speed, 0.5, 2)
  const scrollDuration = Math.round(MOBILE_DANMU_SCROLL_DURATION_MS / speed)
  const out: MobileDanmuComment[] = []

  for (let index = 0; index < comments.length; index++) {
    const [time, rawMode, rawColor, text] = comments[index]!
    if (!Number.isFinite(time) || !text || isDanmuBlocked(text, blocks)) continue
    const mode: MobileDanmuComment['mode'] = rawMode === 5 ? 'top' : rawMode === 4 ? 'bottom' : 'scroll'
    const at = Math.max(0, Math.round(time * 1000))
    out.push({
      id: `panda-${index}`,
      at,
      start: at + MOBILE_DANMU_SCHEDULE_LEAD_MS,
      txt: text,
      mode,
      // A full scrolling row ends the engine's dispatch tick. Place the single
      // fixed comment first so a burst of scrolling text cannot starve it.
      score: mode === 'scroll' ? 0 : 1,
      duration: mode === 'scroll' ? scrollDuration : MOBILE_DANMU_FIXED_DURATION_MS,
      style: {
        color: resolveDanmuColor(rawColor, paletteColor(index, text), colorMode),
        fontSize: `${fontSize}px`,
        fontFamily: MOBILE_DANMU_FONT_FAMILY,
        fontWeight: 500,
        lineHeight: 1.2,
        textShadow: '0 1px 1px rgba(0, 0, 0, 0.64), 0 0 2px rgba(0, 0, 0, 0.42)',
      },
    })
  }
  return out
}

/**
 * Converts the shared settings into the vertical band and channel metrics used
 * by danmu.js. The area preference limits the usable lanes from the top, matching
 * the lane-count semantics of the canvas engine.
 */
export function mobileDanmuPlacement(
  viewport: DanmuViewport,
  rendered: DanmuRenderOptions,
  options: DanmuRenderOptions,
  avoidBand?: DanmuAvoidBand,
): MobileDanmuPlacement {
  const height = Math.max(1, viewport.height)
  const fontSize = clamp(rendered.fontSize, 12, 36)
  const channelSize = Math.max(20, Math.round(fontSize * 1.38))
  let start = clamp((rendered.topPadding ?? 0) / height, 0, 1)
  let boundary = clamp(1 - (rendered.bottomPadding ?? 0) / height, start, 1)
  const areaPreference = clamp(options.area, 0.2, 1)

  const notice = avoidBand ?? rendered.avoidBand
  if (notice && notice.bottom > notice.top) {
    const above = Math.min(boundary, notice.top / height)
    const below = Math.max(start, (notice.bottom + 4) / height)
    // Keep the top lane when it fits; a brief notice shouldn't push the whole
    // fullscreen band down. On tiny players fall back to the original band.
    if ((above - start) * height >= channelSize) boundary = above
    else if ((boundary - below) * height * areaPreference >= channelSize) start = below
  }

  const usableHeight = Math.max(0, (boundary - start) * height)
  const lanes = usableHeight >= channelSize ? Math.max(1, Math.floor((usableHeight * areaPreference) / channelSize)) : 0
  const bandHeight = Math.min(usableHeight, lanes * channelSize)
  const end = clamp(start + bandHeight / height, start, 1)

  return {
    fontSize,
    channelSize,
    area: { start, end, lines: lanes },
    opacity: clamp(options.opacity, 0.2, 1),
    scrollDuration: Math.round(MOBILE_DANMU_SCROLL_DURATION_MS / clamp(options.speed, 0.5, 2)),
  }
}
