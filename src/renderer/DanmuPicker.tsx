import type { ReactNode } from 'react'
import { fmt } from '../contract/copy'
import { extra } from '../copy.extra'
import type { DanmuFetchResult } from '../shared/api'

type DanmuPickerProps = {
  data: DanmuFetchResult | null
  loading: boolean
  keyword: string
  selectedIndex?: number
  onKeyword(value: string): void
  onSearch(): void
  onCandidate(candidateId: string): void
  onEpisode(index: number | undefined): void
  title: ReactNode
  close: ReactNode
}

function episodeLabel(option: NonNullable<DanmuFetchResult['episodeOptions']>[number]): string {
  if (option.title) return option.title
  return option.number === null ? `#${option.index + 1}` : `第 ${option.number} 集`
}

export function DanmuPicker({ data, loading, keyword, selectedIndex, onKeyword, onSearch, onCandidate, onEpisode, title, close }: DanmuPickerProps) {
  const candidates = data?.candidates.slice(0, 6) ?? []
  const episodes = data?.episodeOptions ?? []
  const matched = data?.selectedEpisodeIndex === undefined ? undefined : episodes[data.selectedEpisodeIndex]

  return <>
    <header className="episode-picker__head">
      {title}
      {data && data.comments.length > 0 && <span className="watch-eps__count">{fmt(extra.danmuCount, { n: data.comments.length })}</span>}
      {close}
    </header>
    <div className="danmu-picker__body">
      <form className="danmu-pop__search" onSubmit={event => { event.preventDefault(); onSearch() }}>
        <input className="danmu-pop__input" type="text" value={keyword} maxLength={100} placeholder={extra.danmuSearchPlaceholder} aria-label={extra.danmuSearchPlaceholder} onChange={event => onKeyword(event.target.value)} />
        <button type="submit" className="btn btn--sm btn--primary">{extra.danmuRematch}</button>
      </form>
      {loading && <p className="danmu-picker__note" role="status">{extra.danmuLoading}</p>}
      {!loading && data?.platformLabel && <p className="danmu-picker__summary">{data.platformLabel} · {data.matchedTitle}{matched ? ` · ${matched.title || episodeLabel(matched)}` : ''}</p>}
      {!loading && data && data.comments.length === 0 && <p className="danmu-picker__note">{episodes.length > 0 ? extra.danmuEpisodeEmpty : extra.danmuEmpty}</p>}
      {!loading && data && data.comments.length > 0 && <p className="danmu-picker__note">{fmt(extra.danmuCount, { n: data.comments.length })}</p>}

      {candidates.length > 0 && <section className="danmu-picker__section">
        <h3 className="danmu-picker__heading">{extra.danmuSource}</h3>
        <div className="danmu-pop__sources">{candidates.map(candidate => (
          <button key={candidate.id} type="button" className="chip" aria-pressed={data?.candidateId === candidate.id} onClick={() => onCandidate(candidate.id)}>
            <span title={candidate.title}>{candidate.platformLabel} · {candidate.title}{candidate.year ? ` (${candidate.year})` : ''}</span>
          </button>
        ))}</div>
      </section>}

      {episodes.length > 0 && <section className="danmu-picker__section">
        <div className="danmu-picker__section-head">
          <h3 className="danmu-picker__heading">{extra.danmuEpisode}</h3>
          <span className="danmu-picker__meta">{fmt(extra.danmuEpisodeCount, { n: episodes.length })}</span>
        </div>
        <div className="danmu-pop__sources">
          <button type="button" className="chip danmu-picker__episode" aria-pressed={selectedIndex === undefined} onClick={() => onEpisode(undefined)}>{extra.danmuEpisodeAuto}</button>
          {episodes.map(option => <button key={option.index} type="button" className="chip danmu-picker__episode" aria-pressed={selectedIndex === option.index} onClick={() => onEpisode(option.index)}>{episodeLabel(option)}</button>)}
        </div>
      </section>}
    </div>
  </>
}
