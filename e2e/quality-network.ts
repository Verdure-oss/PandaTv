import { createHash } from 'node:crypto'
import { createServer, type ServerResponse } from 'node:http'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import bundledRules from '../resources/play-sources.json'
import drpyRules from '../resources/drpy/official-routes.json'

type Source = 'a' | 'b' | 'c'
type Behaviour = 'normal' | 'json' | 'empty' | 'offline'
export type NetworkCall = { host: string; path: string; q?: string; start?: string; range?: string; status: number }
const installer = Buffer.from('Panda update download fixture\n')
const installerVersion = '9.9.0'
const installerNames = [
  `Panda-${installerVersion}-Setup.exe`,
  `Panda-${installerVersion}-mac-arm64.dmg`,
  `Panda-${installerVersion}-mac-x64.dmg`,
  `Panda-${installerVersion}-linux-x86_64.AppImage`,
  `Panda-${installerVersion}-linux-amd64.deb`,
]
const installerUrls = new Map(installerNames.map(name => [
  `https://github.com/7788dev/PandaTv/releases/download/v${installerVersion}/${name}`,
  name,
]))
export const fixtureSourceRules = {
  version: bundledRules.version + 1, verifiedAt: '2026-11-24T00:00:00Z', maxDropRatio: .15, foreignBlockMaxSeconds: 45,
  sources: ['a', 'b', 'c'].map((key, i) => ({
    key, name: `线路${['甲', '乙', '丙'][i]}`, api: `https://${key}.catalog.qa.example.org/api`,
    enabled: true, priority: 20 - i, adPaths: [], fingerprints: [],
  })),
}
export function card(id: number, type = 'movie', genre = '剧情', totalEpisodes = 3) {
  const first = id % 1000 === 1
  const title = type === 'tv' ? first ? '回归剧集' : id % 1000 === 2 ? '回归剧集 第二季' : `遥控与键盘回归剧集 第${id % 1000}部`
    : first ? '回归影片' : `中文与数字混排的布局回归影片 第${id % 1000}部`
  return { id: String(id), title, type, year: '2023', genres: [genre], countries: ['中国大陆'],
    rating: { value: 8.6 }, card_subtitle: `2023 / 中国大陆 / ${genre} / 回归导演`,
    cover: { url: `https://img1.doubanio.com/quality/${id}.png` }, pic: { large: `https://img1.doubanio.com/quality/${id}.png` },
    episodes_count: type === 'tv' ? totalEpisodes : undefined, durations: type === 'movie' ? ['2分钟'] : undefined,
    intro: '用于真实前端回归的网络响应：中文、数字 2023、长标题和分页都由应用本身渲染。' }
}
export async function qualityNetwork() {
  const media = resolve('.tmp/quality-fixtures/media')
  if (!statSync(join(media, '720/playback.mp4')).isFile()) throw new Error('Run scripts/generate-fixture-hls.py before fixture E2E')
  const calls: NetworkCall[] = []
  const state = {
    metadataOffline: false, metadataDelayMs: 0, searchUnavailable: false, sources: { a: 'json', b: 'normal', c: 'normal' } as Record<Source, Behaviour>,
    holdPlayback: false, shortPlaylist: '', segmentDelayMs: 0, extendedCatalogue: '', chapters: false,
    episodeNumbers: undefined as number[] | undefined, totalEpisodes: 3, undecodableSources: 0, damagedSegments: [] as string[],
    drpyHost: 'https://a.catalog.qa.example.org', failNextPlayback: false,
  }
  const held = new Set<() => void>()
  let segmentsAfterFirst: Promise<void> | undefined
  const probeGates = new Map<string, Promise<void>>()
  const catalogueGates = new Map<Source, Promise<void>>()
  const json = (res: ServerResponse, value: unknown, status = 200) => { const body = Buffer.from(JSON.stringify(value)); res.writeHead(status, { 'content-type': 'application/json', 'content-length': body.length }); res.end(body) }
  const server = createServer(async (req, res) => {
    const host = String(req.headers.host).split(':')[0]
    const url = new URL(req.url ?? '/', 'https://' + host)
    const record: NetworkCall = { host, path: url.pathname, q: url.searchParams.get('q') ?? url.searchParams.get('wd') ?? undefined,
      start: url.searchParams.get('start') ?? undefined, range: req.headers.range, status: 200 }
    calls.push(record)
    if (host === 'cdn.jsdelivr.net' && url.pathname === '/gh/7788dev/PandaTv@master/resources/play-sources.json') {
      json(res, fixtureSourceRules)
      return
    }
    if (host === 'cdn.jsdelivr.net' && url.pathname === '/gh/7788dev/PandaTv@master/resources/drpy/official-routes.json') {
      json(res, { ...drpyRules, version: drpyRules.version + 1 })
      return
    }
    if (host === 'api.github.com' && url.pathname === '/repos/7788dev/PandaTv/releases') {
      const digest = `sha256:${createHash('sha256').update(installer).digest('hex')}`
      json(res, [{ draft: false, prerelease: false, tag_name: `v${installerVersion}`, assets: [
        { name: 'Panda-TV-8.0.0.apk', state: 'uploaded', size: 100 },
        ...installerNames.map(name => ({
          name,
          state: 'uploaded',
          size: installer.length,
          browser_download_url: `https://github.com/7788dev/PandaTv/releases/download/v${installerVersion}/${name}`,
          digest,
        })),
      ] }])
      return
    }
    if (host === 'gh-proxy.com' && installerUrls.has(url.pathname.slice(1))) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': installer.length })
      res.end(installer)
      return
    }
    if (host === 'pbaccess.video.qq.com') {
      if (url.pathname.includes('MbSearch')) {
        json(res, {
          ret: 0,
          data: {
            areaBoxList: [{
              boxId: 'MainNeed',
              itemList: [{
                doc: { id: 'cid_fixture_1' },
                videoInfo: {
                  title: '回归剧集', year: 2023, typeName: '电视剧',
                  playSites: [{ enName: 'qq' }], subjectDoc: { videoNum: 3 },
                },
              }, {
                doc: { id: 'cid_fixture_movie' },
                videoInfo: {
                  title: '回归影片', year: 2023, typeName: '电影',
                  playSites: [{ enName: 'qq' }],
                },
              }],
            }],
          },
        })
        return
      }
      json(res, {
        ret: 0,
        data: {
          module_list_datas: [{
            module_datas: [{
              item_data_lists: {
                item_datas: [
                  { item_params: { vid: 'vid_fixture_ep1', title: '1', play_title: '回归剧集 第1集', is_trailer: '0' } },
                  { item_params: { vid: 'vid_fixture_ep2', title: '2', play_title: '回归剧集 第2集', is_trailer: '0' } },
                ],
              },
            }],
          }],
        },
      })
      return
    }
    if (host === 'dm.video.qq.com') {
      if (url.pathname.startsWith('/barrage/base/')) {
        json(res, { segment_index: { '0': { segment_name: '0/30000', segment_start: 0 } } })
        return
      }
      json(res, {
        barrage_list: [
          { time_offset: 500, content: '前方高能，名场面来了！', content_style: JSON.stringify({ color: '#79d4a1' }), up_count: 12 },
          { time_offset: 1200, content: '顶部弹幕 · 桌面端原生 Canvas 渲染', content_style: JSON.stringify({ color: '#f4bd62', position: 2 }), up_count: 25 },
          { time_offset: 1800, content: '画质真清晰，完全不卡顿', content_style: JSON.stringify({ color: '#ffffff' }), up_count: 8 },
          { time_offset: 2200, content: 'Panda 桌面版弹幕支持 Win / Linux / macOS', content_style: JSON.stringify({ color: '#a5e6bf' }), up_count: 19 },
          { time_offset: 2600, content: '666666 终于有弹幕了！', content_style: JSON.stringify({ color: '#79d4a1' }), up_count: 10 },
          { time_offset: 3200, content: '低内存占用，丝滑流畅', content_style: JSON.stringify({ color: '#ffffff' }), up_count: 5 },
        ],
      })
      return
    }
    if (['mesh.if.iqiyi.com', 'www.iqiyi.com', 'pcw-api.iq.com', 'pcw-api.iqiyi.com', 'cmts.iqiyi.com',
      'search.youku.com', 'openapi.youku.com', 'acs.youku.com',
      'mobileso.bz.mgtv.com', 'pcweb.api.mgtv.com', 'galaxy.bz.mgtv.com', 'api.bilibili.com'].includes(host)) {
      json(res, { code: 0, data: {} })
      return
    }
    if (host.includes('.catalog.qa.')) {
      const source = host[0] as Source
      if (url.pathname === '/drpy.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
        res.end(`var rule = { title: '远程站点', host: '${state.drpyHost}' };`)
        return
      }
      if (url.pathname === '/routes.json') {
        json(res, { urls: [{ name: 'XML 子仓', url: '/xml.json' }, { name: '暂不可用子仓', url: '/missing.json' }] })
        return
      }
      if (url.pathname === '/mixed-routes.json') {
        json(res, { urls: [{ name: '无点播子仓', url: '/no-vod.json' }, { name: 'XML 子仓', url: '/xml.json' },
          { name: 'JSON 子仓', url: '/single-route.json' }] })
        return
      }
      if (url.pathname === '/no-vod.json' || url.pathname === '/single-route.json') {
        json(res, {
          lives: [{ name: '直播', url: '/live.m3u' }], parses: [{ name: '解析', url: '/parser' }], spider: '/spider.jar',
          sites: [
            { name: '推送', type: 3, api: '/push' },
            { name: '关闭搜索', type: 1, api: '/no-search', searchable: 0 },
            { name: '频道列表', type: 1, api: '/channels' },
            ...(url.pathname === '/single-route.json' ? [{ name: '仓库 JSON 采集站', type: 1, api: '/repo-vod' }] : []),
          ],
        })
        return
      }
      if (url.pathname === '/channels') {
        json(res, { list: [{ id: 1, name: '频道', url: 'https://b.media.qa.example.org/live.m3u8' }] })
        return
      }
      if (url.pathname === '/api.php/provide') {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<!doctype html><title>采集资源站</title>')
        return
      }
      if (url.pathname === '/missing.json') { json(res, {}, 503); return }
      if (url.pathname === '/xml.json') {
        json(res, { sites: [{ name: '回归 XML 采集站', type: 0, api: '/xml-vod' }, { name: '插件站点', type: 3, api: 'csp_fixture' }] })
        return
      }
      if (url.pathname === '/xml-vod') {
        const episodes = [1, 2, 3].map(n => `第${n}集$https://b.media.qa.example.org/episode-${n}.m3u8$fixture`).join('#')
        const title = url.searchParams.get('wd') === '回归剧集' || url.searchParams.has('ids') ? '回归剧集' : '其他剧'
        const list = `<video><id>1</id><name>${title}</name><year>2023</year><type>电视剧</type><dl><dd flag="hls"><![CDATA[${episodes}]]></dd></dl></video>`
        res.writeHead(200, { 'content-type': 'application/xml' })
        res.end(`<?xml version="1.0" encoding="UTF-8"?><rss><list pagecount="1">${list}</list></rss>`)
        return
      }
      await catalogueGates.get(source)
      if (res.destroyed) return
      const title = url.searchParams.get('wd') || '回归影片'
      const tv = title.includes('剧集')
      const format = tv ? 'm3u8' : 'mp4'
      const titled = title.includes('第二季')
      const numbers = !tv ? [1] : state.extendedCatalogue === source ? [1, 2, 3, 4, 5] : state.episodeNumbers ?? [1, 2, 3]
      const episodes = numbers.map(n => `${titled ? ['序章', '转折', '回家'][n - 1] : `第${n}集`}$https://${source}.media.qa.example.org/episode-${n}.${format}`)
      if (titled && source === state.extendedCatalogue) {
        episodes.splice(3)
        episodes.unshift(`前情$https://${source}.media.qa.example.org/episode-4.${format}`)
      }
      if (tv && !titled) episodes.unshift(`彩蛋$https://${source}.media.qa.example.org/bonus.mp4`, episodes[0])
      const remake = { vod_id: 2, vod_name: title, vod_year: '2023', vod_area: '美国', type_name: '欧美剧', vod_play_from: format,
        vod_play_url: Array.from({ length: 8 }, (_, i) => `第${i + 1}集$https://${source}.media.qa.example.org/episode-9.${format}`).join('#') }
      json(res, { list: [...(tv ? [remake] : []), { vod_id: 1, vod_name: title, vod_year: '2023', vod_area: '中国大陆', type_name: tv ? '电视剧' : '电影', vod_play_from: format,
        vod_play_url: episodes.join('#') }], pagecount: 1 })
      return
    }
    if (host.includes('.media.qa.')) {
      const source = host[0] as Source, behaviour = state.sources[source]
      if (req.headers.range === 'bytes=0-16383') await probeGates.get(source)
      if (behaviour === 'offline') { record.status = 503; json(res, { error: 'Injected media failure' }, 503); return }
      if (behaviour === 'json') { json(res, { error: 'Successful HTTP response without media' }); return }
      if (behaviour === 'empty') { res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 0 }); res.end(); return }
      const quality = source === 'c' ? '1080' : source === 'b' ? '720' : '480'
      if (/episode-\d+\.m3u8$/.test(url.pathname)) {
        const body = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=854x480\n480/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1600000,RESOLUTION=1280x720\n720/index.m3u8\n' + (source === 'c' ? '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\n1080/index.m3u8\n' : '')
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); res.end(body); return
      }
      const relative = url.pathname.endsWith('.mp4') ? `${quality}/playback.mp4` : url.pathname.replace(/^\//, '')
      // These sources pass the 16 KiB file-head probe, but the decoder receives nothing it
      // can open. This is the failure a probe cannot predict that the player has to recover from.
      if ((state.failNextPlayback || 'abc'.indexOf(source) < state.undecodableSources) && relative.endsWith('.mp4') && req.headers.range !== 'bytes=0-16383') {
        state.failNextPlayback = false
        record.status = 200
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 0 })
        res.end()
        return
      }
      if (/segment-(?!000)\d+\.ts$/.test(relative)) {
        if (segmentsAfterFirst) await segmentsAfterFirst
        if (state.segmentDelayMs) await new Promise(resolve => setTimeout(resolve, state.segmentDelayMs))
        if (res.destroyed) return
      }
      const file = join(media, relative)
      if (!file.startsWith(media + '\\') && !file.startsWith(media + '/')) throw new Error('Invalid media fixture path')
      let body: Buffer
      try { body = readFileSync(file) } catch { record.status = 404; json(res, { error: 'Missing transport fixture' }, 404); return }
      if (state.damagedSegments.length && relative.endsWith('/' + state.damagedSegments[0])) {
        // Keep the TS container readable but make the first keyframe undecodable.
        const keyframe = body.indexOf(Buffer.from([0, 0, 1, 0x65]))
        if (keyframe < 0) throw new Error('Missing fixture keyframe')
        body.fill(0xff, keyframe + 4, keyframe + 12)
        state.damagedSegments.shift()
      }
      if (relative.endsWith('.m3u8')) {
        if (state.chapters) body = Buffer.from(body.toString().replace('#EXTINF:', [
          '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z',
          '#EXT-X-DATERANGE:ID="op",CLASS="opening",START-DATE="2026-01-01T00:00:00Z",DURATION=4',
          '#EXT-X-DATERANGE:ID="ed",CLASS="credits",START-DATE="2026-01-01T00:00:08Z"',
          '#EXTINF:',
        ].join('\n')))
        if (source === state.shortPlaylist) body = Buffer.from('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment-000.ts\n#EXT-X-ENDLIST\n')
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); res.end(body); return
      }
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
      const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1
      if (start >= body.length) { record.status = 416; res.writeHead(416, { 'content-range': `bytes */${body.length}` }); res.end(); return }
      const selected = body.subarray(start, end + 1)
      const headers: Record<string, string | number> = { 'content-type': relative.endsWith('.mp4') ? 'video/mp4' : 'video/mp2t', 'content-length': selected.length, 'accept-ranges': 'bytes' }
      if (range) headers['content-range'] = `bytes ${start}-${end}/${body.length}`
      record.status = range ? 206 : 200
      res.writeHead(record.status, headers)
      if (state.holdPlayback && relative.endsWith('.mp4') && req.headers.range !== 'bytes=0-16383' && start === 0) {
        let at = 0
        while (at + 8 <= body.length && body.toString('ascii', at + 4, at + 8) !== 'mdat') { const size = body.readUInt32BE(at); if (size < 8) break; at += size }
        const prefix = Math.min(selected.length, at + 4096)
        res.write(selected.subarray(0, prefix))
        let cursor = prefix
        // Keep the transport alive while the decoder still lacks a complete
        // first sample. These are original file bytes, never inserted padding.
        const pulse = setInterval(() => { if (!res.destroyed && cursor < selected.length) res.write(selected.subarray(cursor, ++cursor)) }, 1000)
        const release = () => { clearInterval(pulse); held.delete(release); if (!res.destroyed) res.end(selected.subarray(cursor)) }
        held.add(release); res.once('close', () => { clearInterval(pulse); held.delete(release) })
      } else res.end(selected)
      return
    }
    if (host === 'img1.doubanio.com') { const body = readFileSync(join(media, 'poster.png')); res.writeHead(200, { 'content-type': 'image/png', 'content-length': body.length }); res.end(body); return }
    if (state.metadataDelayMs) await new Promise(resolve => setTimeout(resolve, state.metadataDelayMs))
    if (res.destroyed) return
    if (state.metadataOffline) { record.status = 503; json(res, { error: 'Injected metadata outage' }, 503); return }
    if (host === 'movie.douban.com' && url.pathname === '/j/subject_suggest') {
      json(res, [2001, 1001].map(id => ({ id: String(id), title: card(id, id === 2001 ? 'tv' : 'movie').title, type: 'movie', url: `https://movie.douban.com/subject/${id}/` }))); return
    }
    if (host === 'www.douban.com' && url.pathname === '/j/search_suggest') {
      json(res, { cards: [2001, 1001].map(id => ({ id: String(id), type: 'movie', url: `https://movie.douban.com/subject/${id}/` })) }); return
    }
    const path = url.pathname.replace(/^\/(?:rexxar\/)?api\/v2\//, '')
    const type = /(?:^|[_/])tv|animation|variety|documentary/.test(path) ? 'tv' : 'movie'
    // The production channel loader filters by each record's own genre. Give
    // thematic shelves distinct IDs so they cannot reclassify the main titles.
    const tags = url.searchParams.get('tags')?.split(',') ?? []
    const themes = ['综艺', '动画', '纪录片']
    const category = themes.findIndex(tag => tags.includes(tag))
    const genre = themes[category] ?? (tags.includes('动作') ? '动作' : '剧情')
    const offset = (category + 1) * 3000
    const base = (type === 'tv' ? 2001 : 1001) + offset
    const start = Number(url.searchParams.get('start') ?? 0), count = Number(url.searchParams.get('count') ?? 30)
    const rows = Array.from({ length: Math.max(0, Math.min(count, 60 - start)) }, (_, i) => card(base + start + i, type, genre, state.totalEpisodes))
    if (/^celebrity\/\d+\/works$/.test(path)) { json(res, { total: 60, count, works: rows.map(work => ({ work })) }); return }
    if (/^celebrity\/\d+$/.test(path)) { json(res, { title: '回归影人', cover: { normal: { url: 'https://img1.doubanio.com/quality/person.png' } } }); return }
    if (/\/(?:credits)$/.test(path)) { json(res, { items: [{ id: '1001', name: '回归影人', category: '演员', simple_character: '饰 主角', avatar: { normal: 'https://img1.doubanio.com/quality/person.png' } }] }); return }
    if (/\/photos$/.test(path)) { json(res, { photos: [{ image: { large: { width: 854, height: 480, url: 'https://img1.doubanio.com/quality/backdrop.png' } } }] }); return }
    if (/\/recommendations$/.test(path)) { json(res, rows); return }
    const subject = /^(movie|tv)\/(\d+)$/.exec(path)
    if (subject) { const id = Number(subject[2]); json(res, card(id, id >= 2000 && id < 3000 ? 'tv' : 'movie', '剧情', state.totalEpisodes)); return }
    if (state.searchUnavailable && path === 'search/movie') { record.status = 404; json(res, {}, 404); return }
    if (/search|suggest/.test(path)) { json(res, { total: 2, count: 50, items: [card(2001, 'tv'), card(1001)] }); return }
    if (host === 'top.baidu.com') { json(res, { success: true, data: { cards: [] } }); return }
    json(res, { total: 60, count, items: rows, subjects: rows, subject_collection_items: rows })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return { origin: `http://127.0.0.1:${port}`, state, calls,
    holdCatalogue: (source: Source) => {
      let release!: () => void
      catalogueGates.set(source, new Promise<void>(resolve => { release = resolve }))
      return () => { catalogueGates.delete(source); release() }
    },
    holdProbe: (source: string) => {
      let release!: () => void
      probeGates.set(source, new Promise<void>(resolve => { release = resolve }))
      return () => { probeGates.delete(source); release() }
    },
    holdSegmentsAfterFirst: () => {
      let release!: () => void
      segmentsAfterFirst = new Promise<void>(resolve => { release = resolve })
      return () => { segmentsAfterFirst = undefined; release() }
    },
    releasePlayback: () => { state.holdPlayback = false; for (const release of [...held]) release() },
    close: async () => { for (const release of [...held]) release(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}
