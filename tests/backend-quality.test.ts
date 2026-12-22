import { expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { DoubanHttp, DataError } from '../src/main/data/http'
import { DoubanDataSource } from '../src/main/data/douban'
import { WorkLimiter, isPublicAddress, validatePublicUrl } from '../src/main/playback/network'
import { filterPlaylist } from '../src/main/playback/filter'
import { loadSourceRules } from '../scripts/local-source-rules'
import { initialQuery, suggestedSubjectIds, titleSearchScore, TitleSearchIndex, type InitialsDictionary } from '../src/shared/title-search'

const endpoint = 'https://m.douban.com/rexxar/api/v2/movie/41'
it('keeps verified hot searches when one chart is down and reports a total outage', async () => {
  const source = new DoubanDataSource({ imageUrl: url => url, fetch: async input => {
    if (String(input).endsWith('tab=movie')) return new Response('{}', { status: 404 })
    const entry = { title: '三体', Sa: 'fyb_teleplay', hotScore: { value: 100, desc: '热搜指数' } }
    return Response.json({ success: true, data: { cards: [{ component: 'tabImgInfoList', content: [{ content: [entry] }] }] } })
  } })
  expect(await source.hotSearches()).toEqual(['三体'])
  const offline = new DoubanDataSource({ imageUrl: url => url, fetch: async () => new Response('{}', { status: 404 }) })
  await expect(offline.hotSearches()).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

it('reports missing search pages per request and recovers on retry without duplicating titles', async () => {
  let missing = true
  const source = new DoubanDataSource({ imageUrl: url => url, onWarning: () => {}, fetch: async input => {
    const offset = new URL(String(input)).searchParams.get('start')
    const item = { id: '41', title: '浮生', type: 'movie' }
    if (offset === '0') return Response.json({ total: 52, items: [item, item] })
    if (missing) return new Response('{}', { status: 404 })
    return Response.json({ total: 52, items: [item, { ...item, id: '42' }] })
  } })
  const partial = await source.searchResults('浮生')
  expect(partial.items.map(item => item.id)).toEqual(['db-41'])
  expect(partial.warning).toBeDefined()
  missing = false
  const complete = await source.searchResults('浮生')
  expect(complete.items.map(item => item.id)).toEqual(['db-41', 'db-42'])
  expect(complete.warning).toBeUndefined()
  expect((await source.suggest('浮生')).map(item => item.id)).toEqual(['db-41'])
})

it('keeps the first usable TV shelf when the new-movie collection is missing on a cold start', async () => {
  const item = { id: '41', title: '浮生', type: 'tv', genres: ['剧情'], cover_url: 'https://img1.doubanio.com/view/41.jpg' }
  const source = new DoubanDataSource({ imageUrl: url => url, homeRetryMs: [], fetch: async input => {
    if (String(input).includes('/movie_latest/')) return new Response('{}', { status: 404 })
    return Response.json({ total: 1, count: 1, items: [item], subject_collection_items: [item] })
  } })
  const feed = await source.home()
  expect(feed.hero.map(item => item.id)).toContain('db-41')
  expect(feed.shelves.some(shelf => shelf.id === 'hot-tv')).toBe(true)
  expect(feed.shelves.some(shelf => shelf.id === 'new-movie')).toBe(false)
})
it('accepts stable warm Douban listings that omit a few filtered titles and enriches hero movie backdrops', async () => {
  const tvRows = Array.from({ length: 27 }, (_, i) => ({
    id: String(100 + i), title: `剧集${i}`, type: 'tv', genres: ['剧情'],
    cover_url: `https://img1.doubanio.com/view/tv-${i}.jpg`,
    photos: [`https://img1.doubanio.com/view/tv-still-${i}.jpg`],
  }))
  const movieRows = Array.from({ length: 3 }, (_, i) => ({
    id: String(200 + i), title: `电影${i}`, type: 'movie', genres: ['剧情'],
    cover_url: `https://img1.doubanio.com/view/mv-${i}.jpg`,
  }))
  const source = new DoubanDataSource({
    imageUrl: url => url,
    homeRetryMs: [],
    partialWaitMs: 0,
    fetch: async input => {
      const url = String(input)
      if (url.includes('/movie/200/photos')) {
        return Response.json({
          photos: [{ image: { large: { url: 'https://img1.doubanio.com/view/mv-200-wide.jpg', width: 1920, height: 1080 } } }],
        })
      }
      if (url.includes('/movie_latest/')) {
        return Response.json({ total: 20, count: 20, subject_collection_items: movieRows })
      }
      if (url.includes('/subject_collection/')) {
        return Response.json({ total: 1, count: 1, subject_collection_items: [tvRows[0]] })
      }
      // Simulates Douban warm filter returning 27/30 items on a total=500 listing
      return Response.json({ total: 500, count: 30, items: tvRows })
    },
  })
  const feed = await source.home()
  expect(feed.shelves.some(shelf => shelf.id === 'hot-tv')).toBe(true)
  expect(feed.hero.length).toBeGreaterThanOrEqual(4)
  const heroMovie = feed.hero.find(h => h.id === 'db-200')
  expect(heroMovie?.backdrop).toBe('https://img1.doubanio.com/view/mv-200-wide.jpg')
})
it('keeps channel cursors reusable across multiple lanes when one lane reaches the final offset', async () => {
  const source = new DoubanDataSource({ imageUrl: url => url, fetch: async input => {
    const url = new URL(String(input))
    const start = Number(url.searchParams.get('start'))
    const type = url.pathname.endsWith('/movie/recommend') ? 'movie' : 'tv'
    const items = Array.from({ length: 30 }, (_, index) => ({ id: String(start + index + 1), title: String(index), type, genres: ['动画'] }))
    return Response.json({ items, total: 20000, count: 30 })
  } })
  const cursor = (offsets: number[], done: boolean[]) => Buffer.from(JSON.stringify({
    fingerprint: JSON.stringify(['anime', 'hot', '', '', '']), offsets, done,
  })).toString('base64url')
  const first = await source.channel('anime', { sort: 'hot' }, cursor([9990, 0], [false, false]))
  expect(first.items).toHaveLength(60)
  const second = await source.channel('anime', { sort: 'hot' }, first.next!)
  expect(second.items).toHaveLength(30)
  expect(second.items[0].id).toBe('db-31')
  await expect(source.channel('anime', { sort: 'hot' }, cursor([-1, 0], [false, false]))).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(source.channel('anime', { sort: 'hot' }, cursor([0, 0], [false]))).rejects.toMatchObject({ code: 'INVALID_INPUT' })
})

it('secondary channels retry patient timeouts, keep partial filtered pages, and fall back to subject_collection when recommend times out', async () => {
  const movieRows = Array.from({ length: 17 }, (_, i) => ({
    id: String(300 + i), title: `动作片${i}`, type: 'movie', genres: ['动作'],
    cover_url: `https://img1.doubanio.com/view/act-${i}.jpg`,
  }))
  let recommendAttempts = 0
  // 1) Filtered query returning 17/30 after 1 transient timeout still succeeds without split-storm timeout
  const partialSource = new DoubanDataSource({
    imageUrl: url => url,
    partialWaitMs: 0,
    fetch: async input => {
      const url = String(input)
      if (url.includes('/movie/recommend')) {
        recommendAttempts++
        if (recommendAttempts === 1) throw new DOMException('Timed out', 'TimeoutError')
        return Response.json({ total: 126, count: 30, items: movieRows })
      }
      return Response.json({ items: [], total: 0, count: 0 })
    },
  })
  const filtered = await partialSource.channel('movie', { sort: 'hot', genre: '动作' })
  expect(filtered.items.length).toBe(17)
  expect(filtered.items[0]?.id).toBe('db-300')

  // 2) Default unfiltered channel falls back to fast subject_collection when recommend completely times out
  const fallbackSource = new DoubanDataSource({
    imageUrl: url => url,
    partialWaitMs: 0,
    fetch: async input => {
      const url = String(input)
      if (url.includes('/movie/recommend')) throw new DOMException('Timed out', 'TimeoutError')
      if (url.includes('/subject_collection/movie_hot_gaia/')) {
        return Response.json({ total: 324, count: 30, subject_collection_items: movieRows })
      }
      return new Response('{}', { status: 404 })
    },
  })
  const recovered = await fallbackSource.channel('movie', { sort: 'hot' })
  expect(recovered.items.length).toBe(17)
  expect(recovered.items[0]?.id).toBe('db-300')
  expect(fallbackSource.getWarnings().some(w => w.operation === 'channel:movie:fallback')).toBe(true)

  // 3) Filtered query with completely dead recommend still surfaces TIMEOUT instead of substituting unfiltered movies
  await expect(fallbackSource.channel('movie', { sort: 'hot', genre: '动作' })).rejects.toMatchObject({ code: 'TIMEOUT' })
})
const rows = (value: unknown) => {
  const data = value as { items?: unknown }
  if (!Array.isArray(data.items)) throw new DataError('INVALID_RESPONSE', 'Missing array')
  return data.items as number[]
}
it('one canceled reader cannot abort another reader of shared metadata, and cached results are isolated', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let signal: AbortSignal | null | undefined
  const fetcher = vi.fn(async (_input: unknown, options?: RequestInit) => {
    signal = options?.signal
    await gate
    signal?.throwIfAborted()
    return new Response('{"items":[1,2]}')
  })
  const client = new DoubanHttp({ fetch: fetcher as typeof fetch, intervalMs: 0, retries: 0 })
  const canceled = new AbortController()
  const first = client.json(endpoint, 60000, rows, false, 60000, canceled.signal)
  const kept = client.json(endpoint, 60000, rows)
  canceled.abort()
  await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  expect(signal?.aborted).toBe(false)
  release()
  const result = await kept
  result.push(999)
  expect(await client.json(endpoint, 60000, rows)).toEqual([1, 2])
  expect(fetcher).toHaveBeenCalledTimes(1)
})
it('a malformed metadata response is not cached and a later valid response can recover', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response('{"items":"wrong"}')).mockResolvedValueOnce(new Response('{"items":[3]}'))
  const client = new DoubanHttp({ fetch: fetcher, retries: 0, intervalMs: 0 })
  await expect(client.json(endpoint, 60000, rows)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  expect(await client.json(endpoint, 60000, rows)).toEqual([3])
  expect(fetcher).toHaveBeenCalledTimes(2)
})
it('metadata timeouts remain typed failures and do not poison the next request', async () => {
  let calls = 0
  const fetcher: typeof fetch = async (_url, options) => {
    if (++calls > 1) return new Response('{"items":[4]}')
    return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true }))
  }
  const client = new DoubanHttp({ fetch: fetcher, retries: 0, intervalMs: 0, timeoutMs: 30 })
  await expect(client.json(endpoint, 60000, rows)).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true })
  expect(await client.json(endpoint, 60000, rows)).toEqual([4])
})
it('network concurrency remains bounded through a burst of queued requests', async () => {
  const limiter = new WorkLimiter(2)
  let active = 0, maximum = 0
  const order: number[] = []
  const result = await Promise.all(Array.from({ length: 30 }, (_, i) => limiter.run(async () => {
    active++; maximum = Math.max(maximum, active); order.push(i)
    await Promise.resolve(); await Promise.resolve()
    active--; return i
  })))
  expect(maximum).toBe(2)
  expect(order).toEqual(result)
  expect(active).toBe(0)
})
it('cancels queued network work without starting it or losing the occupied slot', async () => {
  const limiter = new WorkLimiter(1)
  let release!: () => void
  const held = limiter.run(() => new Promise<void>(resolve => { release = resolve }))
  const controller = new AbortController()
  let cancelledRan = false, nextRan = false
  const cancelled = limiter.run(async () => { cancelledRan = true }, controller.signal)
  const rejected = expect(cancelled).rejects.toThrow('search expired')
  const next = limiter.run(async () => { nextRan = true })
  controller.abort(new Error('search expired'))
  await rejected
  expect(cancelledRan).toBe(false)
  expect(nextRan).toBe(false)
  release()
  await Promise.all([held, next])
  expect(nextRan).toBe(true)
  expect(await limiter.run(async () => 'reused')).toBe('reused')
})
it('public media URL validation keeps local, credential-bearing and reserved destinations out of the source pool', () => {
  for (const url of ['http://127.0.0.1/movie.mp4', 'http://[::1]/movie.mp4', 'https://name:password@example.org/movie.mp4', 'https://example.org:22/movie.mp4']) expect(() => validatePublicUrl(url)).toThrow()
  expect(isPublicAddress('198.18.0.1')).toBe(false)
  expect(isPublicAddress('::ffff:192.168.1.2')).toBe(false)
  expect(validatePublicUrl('https://media.example.org:18443/movie.mp4').hostname).toBe('media.example.org')
})
it('ad removal preserves every programme segment and refuses changes that would break encryption or tracks', () => {
  const config = loadSourceRules()
  const source = { key: 'fixture', name: 'Fixture catalogue', api: 'https://catalog.example.org/api', enabled: true, priority: 1, adPaths: ['/insert/ads/'], fingerprints: [] }
  const programme = Array.from({ length: 100 }, (_, i) => `#EXTINF:10,\nhttps://media.example.org/show/${i}.ts\n`)
  const insert = '#EXT-X-DISCONTINUITY\n#EXTINF:5,\nhttps://media.example.org/insert/ads/1.ts\n#EXTINF:5,\nhttps://media.example.org/insert/ads/2.ts\n#EXT-X-DISCONTINUITY\n'
  const body = '#EXTM3U\n#EXT-X-TARGETDURATION:10\n' + programme.slice(0, 50).join('') + insert + programme.slice(50).join('') + '#EXT-X-ENDLIST\n'
  const filtered = filterPlaylist(body, new URL('https://media.example.org/show/index.m3u8'), source, config)
  expect(filtered.removedSegments).toBe(2)
  for (let i = 0; i < 100; i++) expect(filtered.text).toContain(`/show/${i}.ts`)
  expect(filtered.text).not.toContain('/insert/ads/')
  const encrypted = body.replace('#EXTM3U', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://media.example.org/key.bin"')
  expect(filterPlaylist(encrypted, new URL('https://media.example.org/show/index.m3u8'), source, config).text).toBe(encrypted)
  expect(filterPlaylist(body, new URL('https://media.example.org/show/index.m3u8'), source, config, true).text).toBe(body)
})
it('initials are real query hints with correct Chinese numeric and polyphonic matching, never invented film records', () => {
  const dictionary = JSON.parse(readFileSync('resources/search-initials.json', 'utf8')) as InitialsDictionary
  expect(initialQuery('Ｓ Ｔ')).toBe('st')
  expect(initialQuery('S<script>')).toBeUndefined()
  expect(titleSearchScore('三体', 'ST', dictionary)).toBe(0)
  expect(titleSearchScore('S/T', 'ST', dictionary)).toBeLessThan(titleSearchScore('三体', 'ST', dictionary))
  expect(titleSearchScore('St. Luke’s', 'ST', dictionary)).toBeGreaterThan(titleSearchScore('三体', 'ST', dictionary))
  expect(titleSearchScore('Ghost', 'ST', dictionary)).toBeGreaterThan(titleSearchScore('三体', 'ST', dictionary))
  expect(titleSearchScore('流浪地球2', 'LLDQ2', dictionary)).toBe(0)
  expect(Number.isFinite(titleSearchScore('重庆森林', 'CQSL', dictionary))).toBe(true)
  expect(Number.isFinite(titleSearchScore('重庆森林', 'ZQSL', dictionary))).toBe(true)
  expect(titleSearchScore('三体', '三体', dictionary)).toBeLessThan(titleSearchScore('三体', 'ST', dictionary))
  const index = new TitleSearchIndex(dictionary, readFileSync('resources/search-titles.tsv', 'utf8'))
  for (const [input, title] of [['LBXX', '蜡笔小新'], ['la bi xiao xin', '蜡笔小新'], ['zhenhuanzhuan', '甄嬛传'],
    ['chongqingsenlin', '重庆森林'], ['changandelizhi', '长安的荔枝'], ['lvdeshui', '驴得水'], ['nüerguo', '女儿国'],
    ['ELEWNDOL', '二〇二五年的欧陆'], ['erlingerwuniandeoulu', '二〇二五年的欧陆'],
    ['liulangdiqiu2', '流浪地球2'], ['nihaolihuanying', '你好李焕英'], ['mingzhentankenanbaiwanmeiyuandewulengxing', '名侦探柯南百万美元的五棱星']]) {
    expect(index.hints(input)[0]).toBe(title)
    expect(index.score(title, input)).toBeLessThan(index.score(title + '剧场版', input))
  }
  expect(index.hints('Interstellar')).toEqual([])
  expect(suggestedSubjectIds([
    { id: '41', type: 'movie', url: 'https://movie.douban.com/subject/41/' },
    { id: '41', type: 'movie', url: 'https://movie.douban.com/subject/41/' },
    { id: '42', type: 'movie', url: 'https://movie.douban.com.attacker.example/subject/42/' },
    { id: '43', type: 'book', url: 'https://book.douban.com/subject/43/' },
  ])).toEqual(['41'])
})
