import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { fmt, t } from '../contract/copy'
import { EPISODE_RANGE_SIZE } from '../contract/constants'
import { episodeCountText, rangeOf } from '../contract/rules'
import type { MediaItem } from '../contract/types'
import { extra } from '../copy.extra'
import { EpisodeCells, EpisodeRangeBar, Icon } from './components'
import { pagedEpisodeRanges } from './episode-ranges'
import { useBackHandler } from './router'

type EpisodeProps = {
  item: MediaItem
  current?: number
  onSelect(episode: number, key?: string): void
}

function episodeCount(item: MediaItem) {
  const unit = item.unit ?? extra.episodeUnit
  if (item.totalEpisodes) return episodeCountText(item)
  if (item.episodeNumbers) return fmt(extra.availableEpisodes, { n: item.episodeNumbers.length, unit })
  return item.status || fmt(extra.totalEpisodes, { n: item.episodes ?? 0, unit })
}

function pageSize(item: MediaItem) {
  if (item.episodeTitles?.length) return 10
  return (item.episodes ?? 0) > 40 ? EPISODE_RANGE_SIZE : 20
}

// Keep the scroll extent of the entire catalogue, mounting only the nearby links.
function EpisodeStrip({ item, current, onSelect }: EpisodeProps) {
  const ref = useRef<HTMLDivElement>(null)
  const numbers = item.episodeNumbers
  const count = numbers?.length ?? item.episodes ?? 0
  const index = current ? Math.max(0, numbers ? numbers.indexOf(current) : current - 1) : 0
  const gap = 8
  const step = (item.episodeTitles?.length ? 156 : 52) + gap
  const chunkSize = 10
  const [offset, setOffset] = useState(index - 2 * chunkSize)
  const start = Math.max(0, Math.min(count - EPISODE_RANGE_SIZE, offset))
  const end = Math.min(count, start + EPISODE_RANGE_SIZE)
  const updateWindow = (row: HTMLElement) => {
    if (count <= EPISODE_RANGE_SIZE) return
    const firstVisible = Math.floor(row.scrollLeft / step)
    setOffset((Math.round(firstVisible / chunkSize) - 2) * chunkSize)
  }
  useLayoutEffect(() => {
    const row = ref.current
    if (!row) return
    const center = () => {
      const gutter = row.firstElementChild instanceof HTMLElement ? row.firstElementChild.offsetLeft : 0
      row.scrollLeft = gutter + (index + 0.5) * step - (row.clientWidth + gap) / 2
      updateWindow(row)
    }
    center()
    const observer = new ResizeObserver(center)
    observer.observe(row)
    return () => observer.disconnect()
  }, [index, count, step])
  return <div className="episode-strip" ref={ref} onScroll={event => updateWindow(event.currentTarget)}>
    <div className="episode-strip__track" style={{ width: count * step - gap, paddingLeft: start * step, gridAutoColumns: step - gap, gap }}>
      {/* Fixed, overlapping snap areas allow precise positioning inside each group.
          Snapping to the virtual links themselves would reset a fling when they unmount. */}
      {count > EPISODE_RANGE_SIZE && Array.from({ length: Math.ceil(count / chunkSize) }, (_, i) => {
        const left = i * step * chunkSize
        return <span key={i} className="episode-strip__stop" aria-hidden="true" style={{
          left, width: `min(calc(100% + ${step * chunkSize}px), calc(${count * step - gap - left}px + 2 * var(--gutter)))`,
        }} />
      })}
      <EpisodeCells item={item} current={current} from={numbers?.[start] ?? start + 1} to={numbers?.[end - 1] ?? end} onSelect={onSelect} />
    </div>
  </div>
}

export function EpisodePreview({ item, current, onSelect, tablet, trigger, onOpen }: EpisodeProps & {
  tablet: boolean; trigger: RefObject<HTMLButtonElement | null>; onOpen(): void
}) {
  const [from, setFrom] = useState<number>()
  useEffect(() => setFrom(undefined), [current])
  if (!item.episodes) return null
  const inline = tablet && item.episodes <= (item.episodeTitles?.length ? 20 : 40)
  const ranges = inline ? pagedEpisodeRanges(item.episodes, pageSize(item), item.episodeNumbers) : []
  const range = rangeOf(ranges, from ?? current)
  return <section className="section watch-eps">
    <header className="section__head">
      <div className="section__title-row">
        <h2 className="section__title">{t.detail.episodes}</h2>
        <span className="watch-eps__count">{episodeCount(item)}</span>
      </div>
      {range ? <EpisodeRangeBar ranges={ranges} activeFrom={range.from} onSelect={setFrom} />
        : <button type="button" className="text-btn watch-eps__all" ref={trigger} onClick={onOpen}>
          {extra.allEpisodes}<Icon name="chevron-right" size="sm" />
        </button>}
    </header>
    {range ? <div className="section__body">
      <div className={`${item.episodeTitles?.length ? 'eplist eplist--cols' : 'eps'} fade-in`} key={range.from}>
        <EpisodeCells item={item} current={current} from={range.from} to={range.to} onSelect={onSelect} />
      </div>
    </div> : <EpisodeStrip item={item} current={current} onSelect={onSelect} />}
  </section>
}

function EpisodeJump({ item, onSelect, onClose }: Pick<EpisodeProps, 'item' | 'onSelect'> & { onClose(): void }) {
  const [value, setValue] = useState('')
  const max = item.episodes ?? 0
  const number = Number(value)
  const error = !/^\d+$/.test(value) || number < 1 || number > max
    ? fmt(extra.episodeOutOfRange, { n: max })
    : item.episodeNumbers && !item.episodeNumbers.includes(number) ? extra.noEpisode : ''
  const label = fmt(extra.enterEpisode, { unit: item.unit ?? extra.episodeUnit })
  useBackHandler(true, onClose)
  return <form className="episode-jump fade-in" onSubmit={event => {
    event.preventDefault()
    if (!error) onSelect(number, item.episodeKeys?.[number - 1])
  }} onKeyDown={event => {
    if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); onClose() }
  }}>
    <input className="field__input" inputMode="numeric" autoComplete="off" autoFocus placeholder={label} aria-label={label}
      aria-invalid={Boolean(value && error)} value={value} onChange={event => setValue(event.target.value.trim())} />
    <button type="submit" disabled={Boolean(error)} className="btn">{t.action.play}</button>
    {value && error && <span role="status">{error}</span>}
  </form>
}

export function EpisodePicker({ item, current, onSelect, title, close }: EpisodeProps & { title: ReactNode; close: ReactNode }) {
  const [from, setFrom] = useState<number>()
  const [jump, setJump] = useState(false)
  const body = useRef<HTMLDivElement>(null)
  const size = pageSize(item)
  const ranges = useMemo(() => pagedEpisodeRanges(item.episodes ?? 0, size, item.episodeNumbers), [item.episodes, item.episodeNumbers, size])
  const range = ranges.find(entry => entry.from === from) ?? rangeOf(ranges, current)
  useLayoutEffect(() => {
    const list = body.current
    if (!list) return
    const reveal = () => {
      const active = list.querySelector<HTMLElement>('[data-current]')
      list.scrollTop = active ? active.offsetTop - (list.clientHeight - active.offsetHeight) / 2 : 0
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    return () => observer.disconnect()
  }, [range?.from, current])
  return <>
    <header className="episode-picker__head">
      {title}
      <span className="watch-eps__count">{episodeCount(item)}</span>
      {(item.episodes ?? 0) > 40 && <button className="text-btn" type="button" aria-expanded={jump} onClick={() => setJump(value => !value)}>
        {jump ? t.action.cancel : <><Icon name="search" size="sm" />{fmt(extra.jumpEpisode, { unit: item.unit ?? extra.episodeUnit })}</>}
      </button>}
      {close}
    </header>
    {jump && <EpisodeJump item={item} onSelect={onSelect} onClose={() => setJump(false)} />}
    {range && <EpisodeRangeBar ranges={ranges} activeFrom={range.from} onSelect={next => { setJump(false); setFrom(next) }} />}
    <div className="episode-picker__body" ref={body}>
      {range && <div className={`${item.episodeTitles?.length ? 'eplist' : 'eps'} fade-in`} key={range.from}>
        <EpisodeCells item={item} current={current} from={range.from} to={range.to} onSelect={onSelect} />
      </div>}
    </div>
  </>
}
