declare module 'danmu.js' {
  export interface DanmuJsComment {
    id?: string
    start?: number
    txt?: string
    mode?: 'scroll' | 'top' | 'bottom'
    score?: number
    duration?: number
    style?: Record<string, string | number>
    attached_?: boolean
  }

  export interface DanmuJsArea {
    start: number
    end: number
    lines?: number
    reflow?: boolean
  }

  export interface DanmuJsOptions {
    container: HTMLElement
    player?: HTMLMediaElement
    comments?: DanmuJsComment[]
    defaultOff?: boolean
    area?: DanmuJsArea
    channelSize?: number
    needResizeObserver?: boolean
    dropStaleComments?: boolean
    maxCommentsLength?: number
    bulletOffset?: number
    interval?: number
    chaseEffect?: boolean
    highScorePriority?: boolean
    live?: boolean
    direction?: 'r2l' | 'b2t'
    [key: string]: unknown
  }

  export default class DanmuJs {
    readonly status: string
    constructor(options: DanmuJsOptions)
    start(): void
    stop(): void
    pause(): void
    play(): void
    clear(): void
    destroy(): void
    updateComments(comments: DanmuJsComment[], isClear?: boolean): void
    setPlayRate(mode?: 'scroll' | 'top' | 'bottom', value?: number): void
    setAllDuration(mode?: 'scroll' | 'top' | 'bottom', duration?: number, force?: boolean): void
    setOpacity(opacity: number): void
    setFontSize(size: number, channelSize?: number, options?: { reflow?: boolean }): void
    setArea(area: DanmuJsArea): void
    resize(): void
  }
}
