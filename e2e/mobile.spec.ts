import { expect, test, type Page } from '@playwright/test'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { fmt } from '../src/contract/copy'
import { extra } from '../src/copy.extra'
import { initialUserState } from '../src/shared/user-state'
import bundledRules from '../resources/play-sources.json'
import drpyRules from '../resources/drpy/official-routes.json'
import { CLOUD_DRIVE_PROVIDERS } from '../src/shared/cloud-drives'

const origin = 'http://127.0.0.1:29693'
const work = 'db-1001'
const primary = 'user-state'
const backup = 'user-state-backup'
const mobileBundle = process.env.PANDA_E2E_MOBILE_BUNDLE || 'dist-mobile'

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { open, wait }
}

async function touchSwipe(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  const session = await page.context().newCDPSession(page)
  try {
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] })
    for (let step = 1; step <= 12; step++) {
      await page.waitForTimeout(16)
      await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{
        x: from.x + (to.x - from.x) * step / 12,
        y: from.y + (to.y - from.y) * step / 12,
      }] })
    }
    // Release a stationary finger so a fling cannot consume the next tap.
    await page.waitForTimeout(250)
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  } finally {
    await session.detach()
  }
}

async function mobileFixture(page: Page, platform: 'android' | 'ios' | 'ipados', fixtureOrigin = origin) {
  const origin = fixtureOrigin
  const files = new Map<string, string>()
  const failures = { read: false, write: false, sourceManifest: false, bundledManifest: false }
  const customCatalogue = { empty: false }
  const writes: string[] = []
  const sources = ['a', 'b', 'c'].map((key, i) => ({
    key, name: key, api: 'https://' + key + '.fixture.example.org/vod', enabled: true, priority: i + 1,
    adPaths: [], fingerprints: [],
  }))
  const playlist = { beforeRead: async () => {}, contents: '', manifests: new Map<string, string>() }
  const registeredPlaylists = new Map<string, string>()
  const subject = { beforeRead: async () => {} }
  const requests: string[] = []
  const contentRequests: string[] = []
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname
    if (path === '/resources/play-sources.json' && failures.bundledManifest) return route.fulfill({ status: 404 })
    if (path === '/__panda/config.json') {
      return route.fulfill({ json: { token: 'test-token', platform, origin, version: '1.2.5' } })
    }
    if (path.startsWith('/__panda/storage/')) {
      const key = decodeURIComponent(path.substring('/__panda/storage/'.length))
      if (request.method() === 'GET') {
        if (key === primary && failures.read) return route.fulfill({ status: 500 })
        const body = files.get(key)
        return body === undefined ? route.fulfill({ status: 404 }) : route.fulfill({ body })
      }
      const body = request.postData()
      if (body === null) throw new Error('Missing file contents')
      if (key === primary && failures.write) return route.fulfill({ status: 500 })
      writes.push(key)
      files.set(key, body)
      return route.fulfill({ status: 204 })
    }
    if (path === '/__panda/fetch') {
      const payload = request.postDataJSON() as { url: string; publicOnly?: boolean; followRedirects?: boolean; headers?: Record<string, string> }
      const upstream = new URL(payload.url)
      requests.push(upstream.host)
      if (upstream.href === 'https://cdn.jsdelivr.net/gh/7788dev/PandaTv@master/resources/drpy/official-routes.json') {
        if (!payload.publicOnly || payload.followRedirects !== false) return route.fulfill({ status: 403 })
        if (failures.sourceManifest) return route.fulfill({ status: 503 })
        return route.fulfill({ json: { ...drpyRules, version: drpyRules.version + 1 } })
      }
      if (upstream.href === 'https://cdn.jsdelivr.net/gh/7788dev/PandaTv@master/resources/play-sources.json') {
        if (!payload.publicOnly || payload.followRedirects !== false) return route.fulfill({ status: 403 })
        if (failures.sourceManifest) return route.fulfill({ status: 503 })
        return route.fulfill({ json: { version: bundledRules.version + 1, verifiedAt: '2026-11-24', maxDropRatio: 0.15, foreignBlockMaxSeconds: 60, sources } })
      }
      contentRequests.push(upstream.host)
      if (upstream.hostname === 'top.baidu.com') {
        const board = upstream.searchParams.get('tab') === 'teleplay' ? 'teleplay' : 'movie'
        return route.fulfill({ json: { success: true, data: { cards: [{ component: 'tabImgInfoList', content: [{ content: Array.from({ length: 6 }, (_, i) => ({
          title: `热搜${i + 1}`, hotScore: { value: 1000 - i, desc: '热搜指数' }, Sa: 'fyb_' + board,
        })) }] }] } } })
      }
      if (upstream.pathname.includes('/search/movie')) {
        return route.fulfill({ json: { items: [
          { id: '1001', title: '回归影片', type: 'movie', genres: ['剧情'], card_subtitle: '2023 / 中国大陆 / 剧情', pic: { normal: 'https://img1.doubanio.com/view/photo/s_ratio_poster/public/p1001.jpg' }, rating: { value: 8.2 }, year: 2023 },
          { id: '1002', title: '回归影片 第二部', type: 'movie', genres: ['剧情'], card_subtitle: '2024 / 中国大陆 / 剧情', pic: { normal: 'https://img1.doubanio.com/view/photo/s_ratio_poster/public/p1002.jpg' }, rating: { value: 8.0 }, year: 2024 },
        ] } })
      }
      if (upstream.pathname.endsWith('/movie/1001')) {
        await subject.beforeRead()
        return route.fulfill({ json: {
          id: '1001', type: 'movie', title: '回归影片', year: '2023', durations: ['40分钟'],
        } })
      }
      if (upstream.pathname.endsWith('/movie/recommend')) {
        const items = Array.from({ length: 36 }, (_, i) => ({
          id: String(i + 1100), title: '频道影片 ' + (i + 1), type: 'movie',
          genres: ['剧情'], card_subtitle: '2023 / 中国大陆 / 剧情', rating: { value: 8 }, year: 2023,
        }))
        return route.fulfill({ json: { items, total: items.length, count: items.length } })
      }
      const source = sources.find(entry => new URL(entry.api).host === upstream.host)
      if (source && upstream.pathname === '/vod') {
        return route.fulfill({ json: { list: [{
          vod_id: '1', vod_name: '回归影片', vod_year: '2023', type_name: '电影', vod_play_from: 'fixture',
          vod_play_url: '正片$https://media.fixture.example.org/' + source.key + (source.key === 'b' ? '.m3u8' : '.mp4'),
        }] } })
      }
      const manifest = playlist.manifests.get(upstream.href)
      if (manifest !== undefined) return route.fulfill({ body: manifest })
      if (upstream.pathname === '/b.m3u8') {
        await playlist.beforeRead()
        return route.fulfill({ body: '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nsegment.ts\n#EXT-X-ENDLIST\n' })
      }
      if (upstream.hostname === 'portal.example.org') {
        const link = upstream.pathname === '/index.php/help.html'
          ? '<a href="https://xml.example.org/api.php/seaxml/vod/at/xml/">XML 接口</a>'
          : '<a href="/index.php/help.html">采集帮助</a>'
        return route.fulfill({ body: '<!doctype html>' + link })
      }
      if (upstream.hostname === 'xml.example.org' && payload.publicOnly) {
        const path = upstream.pathname
        if (path === '/api.php/seaxml/vod/at/xml/') {
          return route.fulfill({ contentType: 'application/xml', body: `<rss version="5.1"><list pagecount="1">
            <video><id>1</id><name>回归影片</name><year>2023</year><type>电影</type>
            <dl><dd flag="stream"><![CDATA[正片$https://xml.example.org/stream.m3u8$player]]></dd></dl></video></list></rss>` })
        }
        if (path === '/stream.m3u8') {
          return route.fulfill({ body: '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nvideo.ts\n#EXT-X-ENDLIST\n' })
        }
      }
      if (upstream.hostname === 'custom.catalog.example.org') {
        if (!payload.publicOnly) return route.fulfill({ status: 403 })
        if (upstream.pathname === '/drpy.js') {
          return route.fulfill({ contentType: 'text/javascript', body: "var rule = { title: '远程测试线路', host: 'https://video.example.org' };" })
        }
        if (upstream.pathname === '/repo.json') {
          return route.fulfill({ json: { sites: [{ name: '仓库 HTTP 片源', type: 4, api: '/vod' }], lives: [{ url: '/live.m3u' }] } })
        }
        if (upstream.searchParams.has('play')) {
          const file = upstream.searchParams.get('play') === 'split-11' ? 'master.m3u8' : 'index.m3u8'
          return route.fulfill({ json: { url: 'https://custom.catalog.example.org/stream/' + file, header: {
            Referer: 'https://player.example.org/', 'User-Agent': 'PandaFixture/2.0', Accept: 'video/*',
          } } })
        }
        if (upstream.pathname.startsWith('/stream/')) {
          if (payload.headers?.referer !== 'https://player.example.org/' || payload.headers['user-agent'] !== 'PandaFixture/2.0' ||
              payload.headers.accept !== 'video/*') return route.fulfill({ status: 403 })
          const media = (segment: string) => ['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXTINF:10,', segment, '#EXT-X-ENDLIST'].join('\n')
          switch (upstream.pathname) {
            case '/stream/index.m3u8':
              return route.fulfill({ body: '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:10,\nvideo.ts\n#EXT-X-ENDLIST\n' })
            case '/stream/master.m3u8':
              return route.fulfill({ body: [
                '#EXTM3U',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="普通话, 立体声",DEFAULT=YES,URI="audio/list.m3u8"',
                '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="中文字幕",URI="subtitles.m3u8"',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="other",NAME="其他",URI="other.m3u8"',
                '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080,AUDIO="a",SUBTITLES="s"',
                'video/list.m3u8',
              ].join('\n') })
            case '/stream/video/list.m3u8': return route.fulfill({ body: media('video.m4s') })
            case '/stream/audio/list.m3u8': return route.fulfill({ body: media('audio.aac') })
            case '/stream/subtitles.m3u8': return route.fulfill({ body: media('captions.vtt') })
            default: return route.fulfill({ status: 404 })
          }
        }
        if (customCatalogue.empty) return route.fulfill({ json: { list: [] } })
        const row = { vod_id: '11', vod_name: '回归影片' }
        return route.fulfill({ json: { list: [upstream.searchParams.has('ids') ? {
          ...row, vod_year: '2023', type_name: '电影', vod_play_from: 'fixture',
          vod_play_url: upstream.pathname === '/split-vod' ? '正片$split-11' : '正片$play-11',
        } : row] } })
      }
      return route.fulfill({ status: 404 })
    }
    if (path === '/__panda/playlist') {
      playlist.contents = request.postData() ?? ''
      const id = String(registeredPlaylists.size + 1)
      registeredPlaylists.set(id, playlist.contents)
      return route.fulfill({ json: { id } })
    }
    const registered = /^\/__panda\/playlist\/test-token\/(\d+)\.m3u8$/.exec(path)
    if (registered) {
      const body = registeredPlaylists.get(registered[1]!)
      return body === undefined ? route.fulfill({ status: 404 }) : route.fulfill({ body, contentType: 'application/vnd.apple.mpegurl' })
    }
    if (path.startsWith('/__panda/native/')) return route.fulfill({ status: 204 })
    if (path.startsWith('/__panda/img/')) return route.fulfill({ status: 404 })
    if (path.startsWith('/__panda/seg/')) return route.fulfill({ body: castVideo, contentType: 'video/mp4' })
    const file = path === '/' ? 'index.html' : path.substring(1)
    return route.fulfill({ path: join(mobileBundle, file) })
  })
  return { files, failures, writes, playlist, subject, requests, contentRequests, sources, customCatalogue }
}

// A generated, silent 30-second clip for exercising real media loads and seeks.
const castVideo = readFileSync(join('e2e', 'fixtures', 'cast.mp4'))

async function videoHost(media = castVideo, beforeResponse?: (url: URL) => Promise<boolean>) {
  const server = createServer(async (request, response) => {
    // Match the native shells' per-request connection lifecycle.
    const headers = { Connection: 'close', 'Access-Control-Allow-Origin': '*' }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, { ...headers, 'Access-Control-Allow-Headers': 'Range' }).end()
      return
    }
    if (beforeResponse && !await beforeResponse(new URL(request.url!, 'http://127.0.0.1'))) {
      response.writeHead(503, headers).end()
      return
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
    const start = range ? Number(range[1]) : 0
    const end = range?.[2] ? Math.min(Number(range[2]), media.length - 1) : media.length - 1
    response.writeHead(range ? 206 : 200, {
      ...headers, 'Content-Type': 'video/mp4', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${media.length}` } : {}),
    }).end(media.subarray(start, end + 1))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Video fixture did not bind TCP')
  return { origin: `http://127.0.0.1:${address.port}`, close: () => { server.close(); server.closeAllConnections() } }
}

async function openInlinePlayer(page: Page, base = origin) {
  await page.goto(`${base}/#/detail/${work}`)
  await expect(page.locator('.player__video')).toBeAttached({ timeout: 15_000 })
}

async function useLegacyBundle(page: Page, base: string) {
  const html = readFileSync(join(mobileBundle, 'index.html'), 'utf8')
    .replaceAll('type="module"', 'type="text/plain"').replaceAll('<script nomodule', '<script')
  await page.route(base + '/', route => route.fulfill({ contentType: 'text/html', body: html }))
  await page.addInitScript(() => {
    for (const key of ['PointerEvent', 'WeakRef', 'ResizeObserver', 'AbortController', 'AbortSignal']) Reflect.deleteProperty(window, key)
    if (typeof Request === 'function') Reflect.deleteProperty(Request.prototype, 'signal')
    Reflect.deleteProperty(Node.prototype, 'getRootNode')
  })
}

test('legacy Android WebView bundle opens the tablet player, seeks and switches lines', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android WebView runtime')
  const host = await videoHost(readFileSync(join('e2e', 'fixtures', 'alignment.mp4')))
  page.once('close', host.close)
  const { sources } = await mobileFixture(page, 'android', host.origin)
  sources.splice(1, 1)
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
  await page.setViewportSize({ width: 800, height: 1280 })
  // Load the packaged nomodule entry and exercise the missing APIs on WebView 52.
  await useLegacyBundle(page, host.origin)

  await openInlinePlayer(page, host.origin)
  const video = page.locator('.player__video')
  const position = () => video.evaluate((v: HTMLVideoElement) => v.currentTime)
  await expect.poll(position).toBeGreaterThan(0.5)
  await page.locator('.player__play').tap()
  await expect(video).toHaveJSProperty('paused', true)
  await page.locator('.seek').tap()
  await expect.poll(position).toBeCloseTo(15, 0)
  await expect(video).toHaveJSProperty('seeking', false)

  const current = () => page.evaluate(async id => (await window.panda.data.sources(id, 1)).current, work)
  const target = await current() === 'a' ? 'c' : 'a'
  await page.getByRole('combobox', { name: extra.line, exact: true }).selectOption({ label: target })
  await expect.poll(current).toBe(target)
  await expect.poll(position).toBeCloseTo(15, 0)
  await expect(video).toHaveJSProperty('paused', true)
  await page.locator('.player__bigplay').tap()
  await expect.poll(position).toBeGreaterThan(15.5)
})

for (const pause of [false, true]) test(`mobile startup preserves a user seek before its first frame (${pause ? 'paused' : 'playing'})`, async ({ page, browserName }, info) => {
  const host = await videoHost(readFileSync(join('e2e', 'fixtures', 'alignment.mp4')))
  page.once('close', host.close)
  const { files, sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', host.origin)
  sources.splice(1)
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
  const user = initialUserState()
  user.settings.skipIntro = false
  user.settings.muted = true
  user.history = [{ id: work, episode: 1, position: 5, duration: 30, at: Date.now() }]
  files.set(primary, JSON.stringify(user))
  // Send input through the player's real keyboard handler while its initial seek is pending.
  await page.addInitScript(({ pause }) => {
    const probe = window as typeof window & {
      pandaStartupSeek?: { before: number; target: number; paused?: boolean }
      pandaStartupEvents?: { type: string; time: number; seeking: boolean; paused: boolean; readyState: number }[]
    }
    probe.pandaStartupEvents = []
    for (const type of ['loadedmetadata', 'loadeddata', 'seeking', 'seeked', 'canplay', 'play', 'playing', 'pause', 'timeupdate']) {
      document.addEventListener(type, event => {
        const video = event.target as HTMLVideoElement
        if (video.classList?.contains('player__video')) probe.pandaStartupEvents!.push({
          type, time: video.currentTime, seeking: video.seeking, paused: video.paused, readyState: video.readyState,
        })
      }, true)
    }
    document.addEventListener('seeking', event => {
      const video = event.target as HTMLVideoElement
      if (!video.classList?.contains('player__video') || probe.pandaStartupSeek) return
      const before = video.currentTime
      probe.pandaStartupSeek = { before, target: Math.min(before + 10, video.duration) }
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      if (pause) {
        probe.pandaStartupSeek.paused = true
        if (!video.paused) document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }))
      }
    }, true)
  }, { pause })
  await page.goto(`${host.origin}/#/detail/${work}`)
  const video = page.locator('.player__video')
  await expect(video).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => page.evaluate(async () => (await window.panda.sources.metrics()).events.some(event =>
    event.stage === 'startup' && event.outcome === 'ready')), { timeout: 12000 }).toBe(true).catch(async error => {
    await info.attach('startup-state', { contentType: 'application/json', body: JSON.stringify(await page.evaluate(() => ({
      seek: (window as typeof window & { pandaStartupSeek?: unknown }).pandaStartupSeek,
      events: (window as typeof window & { pandaStartupEvents?: unknown }).pandaStartupEvents,
    }))) })
    throw error
  })
  const target = await page.evaluate(() => (window as typeof window & { pandaStartupSeek?: { target: number } }).pandaStartupSeek?.target)
  expect(target).toBeGreaterThanOrEqual(10)
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(target! - 0.5)
  await expect(video).toHaveJSProperty('paused', pause)
  if (pause) expect(await video.evaluate((v: HTMLVideoElement, target) => Math.abs(v.currentTime - target), target!)).toBeLessThan(0.5)
  await expect(page.locator('.player')).not.toHaveAttribute('data-error', '')
})

test('mobile playback keeps a valid catalogue record when another detail fails', async ({ page, browserName }) => {
  await mobileFixture(page, 'android')
  let detailFailures = 0
  await page.route(`${origin}/__panda/fetch`, async route => {
    const upstream = new URL((route.request().postDataJSON() as { url: string }).url)
    if (upstream.hostname !== 'partial.fixture.example.org') return route.fallback()
    if (upstream.searchParams.has('ids')) { detailFailures++; return route.fulfill({ status: 503 }) }
    return route.fulfill({ json: { list: [
      { vod_id: 'good', vod_name: '回归影片', vod_year: '2023', type_name: '电影',
        vod_play_from: 'main', vod_play_url: '正片$https://media.fixture.example.org/a.mp4' },
      { vod_id: 'needs-detail', vod_name: '回归影片', vod_year: '2023', type_name: '电影' },
    ] } })
  })
  await page.goto(`${origin}/#/settings`)
  await expect(page.locator('.app')).toBeVisible()
  const result = await page.evaluate(async id => {
    const { routes: [route] } = await window.panda.routes.add!('partial', JSON.stringify({ sites: [
      { key: 'partial', type: 4, api: 'https://partial.fixture.example.org/vod' },
    ] }))
    await window.panda.routes.setEnabled(route!.id, true)
    await window.panda.routes.setEnabled(null, false)
    const playback = await window.panda.data.playback(id, 1)
    return { playback, health: await window.panda.sources.health(id) }
  }, work)
  expect(result.playback.format).toBe('mp4')
  expect(detailFailures).toBe(1)
  expect(result.health.globals.find(row => row.sourceKey === result.playback.sourceKey))
    .toMatchObject({ cooled: false, success: 1, failure: { catalogue: 0 } })
})

test('mobile home defers playback and spider capabilities until a work is opened', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const manifest = JSON.parse(readFileSync(join(mobileBundle, 'bundle-manifest.json'), 'utf8')) as Record<string, { file: string }>
  const requests: string[] = []
  page.on('request', request => { requests.push(new URL(request.url()).pathname.substring(1)) })
  await page.goto(origin)
  await expect(page.locator('.app')).toBeVisible()
  const deferred = Object.entries(manifest).filter(([key]) => /(?:playback\.ts|js-spider|tvbox-page\.ts)/.test(key)).map(([, chunk]) => chunk.file)
  expect(deferred.length).toBeGreaterThanOrEqual(3)
  expect(requests.filter(path => deferred.includes(path))).toEqual([])
  await page.goto(`${origin}/#/detail/${work}`)
  await expect(page.locator('.player__video')).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => requests.some(path => path === Object.entries(manifest).find(([key]) => /(?:^|\/)playback\.ts$/.test(key))![1].file)).toBe(true)
})

test('mobile health and verified offsets survive reload and an explicit retry can bypass cooldown', async ({ page, browserName }) => {
  const { files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await openSettings(page)
  const first = await page.evaluate(async workId => {
    const input = { workId, episode: 1, position: 10, capability: 'frames' as const, elapsedMs: 20,
      from: { sourceKey: 'a', duration: 1200, durationSource: 'hls-extinf' as const },
      to: { sourceKey: 'b', duration: 1200, durationSource: 'hls-extinf' as const, fingerprint: 'same-cut' },
      samples: [{ offsetSeconds: 0, valid: true, similarity: 1 }] }
    const verdict = await window.panda.data.align(input)
    await window.panda.sources.observe('a', 30, 5)
    await window.panda.data.align({ ...input, to: { ...input.to, sourceKey: 'c', duration: 2400 } })
    dispatchEvent(new Event('pagehide'))
    return verdict.verified
  }, work)
  expect(first).toBe(true)
  await expect.poll(() => files.has('source-health-v1') && files.has('align-offsets-v1')).toBe(true)
  await page.reload()
  await expect(page.locator('.app')).toBeVisible()
  const restored = await page.evaluate(async workId => ({
    verdict: await window.panda.data.align({ workId, episode: 1, position: 10, capability: 'no-frames', elapsedMs: 0,
      from: { sourceKey: 'a', duration: 1200, durationSource: 'hls-extinf' },
      to: { sourceKey: 'b', duration: 1200, durationSource: 'hls-extinf', fingerprint: 'same-cut' } }),
    health: await window.panda.sources.health(workId),
    manual: (await window.panda.data.playbackFrom(workId, 1, 'c')).sourceKey,
  }), work)
  expect(restored.verdict).toMatchObject({ layer: 'offset-cache', offsetSeconds: 0, verified: true })
  expect(restored.health.globals.find(row => row.sourceKey === 'a')).toMatchObject({ playSeconds: 30, stallSeconds: 5 })
  expect(restored.health.globals.find(row => row.sourceKey === 'c')).toMatchObject({ cooled: true, lastFailureKind: 'alignment' })
  expect(restored.manual).toBe('c')
})

test('mobile frame alignment allows bounded metadata preparation beyond the sampling budget', async ({ page, browserName }) => {
  let delayed = false, switching = false
  const host = await videoHost(readFileSync(join('e2e', 'fixtures', 'alignment.mp4')), async url => {
    const encoded = url.searchParams.get('u')
    const upstream = encoded ? Buffer.from(encoded, 'base64url').toString() : ''
    if (upstream.endsWith('/c.mp4')) {
      if (!switching) return false
      if (!delayed) { delayed = true; await new Promise(resolve => setTimeout(resolve, 1600)) }
    }
    return true
  })
  page.once('close', host.close)
  const { sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', host.origin)
  sources.splice(1, 1)
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
  // Warm the production playback cache so this scenario isolates candidate frame preparation.
  await page.goto(`${host.origin}/#/settings`)
  await expect(page.locator('.app')).toBeVisible()
  await page.evaluate(id => window.panda.data.playback(id, 1), work)
  await openInlinePlayer(page, host.origin)
  const video = page.locator('.player__video')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 15000 }).toBeGreaterThanOrEqual(2)
  if (await video.evaluate((v: HTMLVideoElement) => v.paused)) await page.locator('.player__bigplay').tap()
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime > 0.5 && !v.paused)).toBe(true)
  switching = true
  await page.locator('.player__play').tap()
  await expect(video).toHaveJSProperty('paused', true)
  // Freeze the reference clock and wait for its decoded seek frame before comparing candidates.
  await video.evaluate(async (v: HTMLVideoElement) => {
    const seeked = new Promise<void>(resolve => v.addEventListener('seeked', () => resolve(), { once: true }))
    const decoded = typeof v.requestVideoFrameCallback === 'function'
      ? new Promise<void>(resolve => v.requestVideoFrameCallback(() => resolve())) : Promise.resolve()
    v.currentTime = 8
    await Promise.all([seeked, decoded])
  })
  await expect(video).toHaveJSProperty('seeking', false)
  await page.getByRole('button', { name: extra.line, exact: true }).tap()
  await page.getByRole('menuitemradio', { name: 'c', exact: true }).tap()
  await expect.poll(() => page.evaluate(async id => (await window.panda.data.sources(id, 1)).current, work), { timeout: 12000 }).toBe('c')
  await expect.poll(() => page.evaluate(async () => (await window.panda.sources.metrics()).events.some(event =>
    event.stage === 'switch' && event.outcome === 'ready' && event.sourceKey === 'c')), { timeout: 15000 }).toBe(true)
  await expect(video).toHaveJSProperty('paused', true)
  expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(7)
  expect(delayed).toBe(true)
  const events = await page.evaluate(async () => (await window.panda.sources.metrics()).events)
  expect(events.some(event => event.stage === 'alignment-prepare' && event.outcome === 'ready' && event.elapsedMs > 1200)).toBe(true)
  expect(events.some(event => event.stage === 'alignment' && event.outcome === 'ready' && event.elapsedMs <= 1200)).toBe(true)
  expect(events.filter(event => event.outcome === 'rejected')).toEqual([])
})

test.afterEach(async ({ page, browserName }, info) => {
  const metrics = await page.evaluate(async () => {
    if (!window.panda?.sources?.metrics) return undefined
    return { context: { platform: window.panda.app.platform, device: navigator.userAgent, network: 'offline-fixture', mode: 'fixture' },
      events: (await window.panda.sources.metrics()).events }
  }).catch(() => undefined)
  if (metrics) {
    const name = info.title.replace(/[^a-z0-9]/gi, '-').slice(0, 100)
    const path = join('.tmp', 'playback-samples', browserName,
      `${name}-repeat-${info.repeatEachIndex}-retry-${info.retry}-${Date.now()}.json`)
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const { dirname } = await import('node:path')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ ...metrics, test: {
      title: info.title, project: info.project.name, repeat: info.repeatEachIndex, retry: info.retry, status: info.status,
    } }, null, 2))
    await info.attach('playback-metrics', { path, contentType: 'application/json' })
  }
})

test('mobile details auto-start inline playback and can resume a paused clip near its end', async ({ page, browserName }) => {
  const host = await videoHost()
  page.once('close', host.close)
  const { files, sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', host.origin)
  sources.splice(1)
  const user = initialUserState()
  user.settings.muted = true
  files.set(primary, JSON.stringify(user))
  let mediaRequests = 0
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => { mediaRequests++; return route.continue() })
  const nativeRequests: string[] = []
  await page.route(`${host.origin}/__panda/native/*`, route => {
    nativeRequests.push(new URL(route.request().url()).pathname)
    return route.fulfill({ status: 204 })
  })
  await page.goto(`${host.origin}/#/search?q=${encodeURIComponent('回归影片')}`)
  await page.locator('.feature__actions').getByRole('link', { name: '详情', exact: true }).tap()
  await expect(page.getByRole('heading', { name: '回归影片', exact: true })).toBeVisible()
  await expect(page.locator('.mobile-watch__preview')).toHaveCount(0)
  await expect(page.locator('.mobile-watch')).not.toHaveAttribute('data-fullscreen', '')
  const video = page.locator('.player__video')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
  await expect(page.locator('.player__top').getByText('预缓冲', { exact: true })).toHaveCount(0)
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) =>
    v.currentTime > 0.5 && !v.paused && v.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA,
  ), { timeout: 15_000 }).toBe(true)
  expect(mediaRequests).toBeGreaterThan(0)
  expect(nativeRequests).not.toContain('/__panda/native/fullscreen')

  await page.locator('.player__play').tap()
  await expect(video).toHaveJSProperty('paused', true)
  await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 24 })
  await expect(video).toHaveJSProperty('seeking', false)
  await expect(video).toHaveJSProperty('paused', true)
  await page.locator('.player__bigplay').tap()
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 18000 }).toBeGreaterThan(24.5)
})

test('mobile continue-watching cards open inline and auto-play without fullscreen', async ({ page, browserName }) => {
  const host = await videoHost()
  page.once('close', host.close)
  const { files, sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', host.origin)
  sources.splice(1)
  const user = initialUserState()
  user.settings.muted = true
  user.history = [{ id: work, episode: 1, position: 6, duration: 30, at: Date.now() }]
  files.set(primary, JSON.stringify(user))
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
  const nativeRequests: string[] = []
  await page.route(`${host.origin}/__panda/native/*`, route => {
    nativeRequests.push(new URL(route.request().url()).pathname)
    return route.fulfill({ status: 204 })
  })

  await page.goto(`${host.origin}/#/me/history`)
  const card = page.locator(`[data-id="${work}"] .card__link`)
  await expect(card).toBeVisible()
  await expect(card).toHaveAttribute('href', `#/detail/${work}`)
  await card.tap()

  await expect(page.locator('.mobile-watch')).toBeVisible()
  await expect(page.locator('.mobile-watch')).not.toHaveAttribute('data-fullscreen', '')
  await expect(page.locator('.mobile-watch__preview')).toHaveCount(0)
  expect(await page.evaluate(() => location.hash)).toBe(`#/detail/${work}`)
  const video = page.locator('.player__video')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 15_000 }).toBeGreaterThan(5.5)
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true)
  expect(nativeRequests).not.toContain('/__panda/native/fullscreen')
})

test('mobile loading stays animated while the player waits for media', async ({ page, browserName }) => {
  const { sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  sources.splice(1)
  const held = gate()
  await page.route(`${origin}/__panda/seg/test-token?*`, async route => {
    await held.wait
    return route.fulfill({ body: castVideo, contentType: 'video/mp4' })
  })
  try {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await openInlinePlayer(page)
    const spinner = page.locator('.player:has(video) .player__center .spinner')
    await expect(spinner).toBeVisible()
    await expect(spinner).toHaveCSS('animation-iteration-count', 'infinite')
    const initial = await spinner.evaluate(el => getComputedStyle(el).transform)
    await expect.poll(() => spinner.evaluate(el => getComputedStyle(el).transform)).not.toBe(initial)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect(spinner).toHaveCSS('transform', 'none')
    await expect(spinner).toHaveCSS('animation-iteration-count', 'infinite')
    await expect.poll(() => spinner.evaluate(el => Number(getComputedStyle(el).opacity))).toBeLessThan(0.95)
  } finally { held.open() }
})

for (const legacy of [false, true]) test(`long mobile series keep the current episode in view and support swiping, jumping and the fullscreen picker${legacy ? ' without WeakRef' : ''}`, async ({ page, browserName }) => {
  test.skip(legacy && browserName !== 'chromium', 'Android WebView')
  test.setTimeout(45_000)
  const host = await videoHost()
  page.once('close', host.close)
  const { files, sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', host.origin)
  sources.splice(1)
  const state = initialUserState()
  state.history = [{ id: work, episode: 308, position: 2, duration: 30, at: Date.now() }]
  state.settings.muted = true
  files.set(primary, JSON.stringify(state))
  const entries = Array.from({ length: 873 }, (_, index) => index + 1)
    .filter(number => number !== 421)
    .map(number => `第${number}集$https://media.fixture.example.org/${number}.mp4`)
  if (legacy) await useLegacyBundle(page, host.origin)
  await page.route(`${host.origin}/__panda/fetch`, route => {
    const upstream = new URL(route.request().postDataJSON().url)
    if (/\/(tv|movie)\/1001$/.test(upstream.pathname)) {
      return route.fulfill({ json: { id: '1001', title: '回归影片', type: 'tv', episodes_count: 873, year: '2023' } })
    }
    if (upstream.hostname === 'a.fixture.example.org') return route.fulfill({ json: { list: [{
      vod_id: '10', vod_name: '回归影片', type_name: '国产剧', vod_year: '2023', vod_play_from: 'fixture', vod_play_url: entries.join('#'),
    }] } })
    return route.fallback()
  })
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
  await page.goto(`${host.origin}/#/detail/${work}`)
  const strip = page.locator('.episode-strip')
  await expect(strip.locator('[data-current]')).toHaveText('308')
  await expect(strip.locator('[data-current]')).toBeInViewport({ ratio: 1 })
  await expect(strip.locator('.ep')).toHaveCount(50)
  if (browserName === 'chromium') {
    const box = (await strip.boundingBox())!
    const left = { x: 36, y: box.y + box.height / 2 }
    const right = { x: 354, y: left.y }
    const original = await strip.evaluate(el => el.scrollLeft)
    await touchSwipe(page, right, left)
    await expect.poll(() => strip.evaluate(el => el.scrollLeft)).toBeGreaterThan(original + 150)
    await touchSwipe(page, left, right)
    await expect(strip.locator('[data-current]')).toBeInViewport({ ratio: 1 })
  }
  const frames = () => page.evaluate(async id => (await window.panda.sources.metrics(id)).events
    .filter(event => event.stage === 'first-frame').map(event => [event.episode, event.outcome]), work)
  await expect.poll(frames, { timeout: 15_000 }).toEqual([[308, 'ready']])
  await strip.getByRole('link', { name: '第309集' }).tap()
  const video = page.locator('video')
  const heading = page.locator('.player__ep')
  await expect(heading).toHaveText('第309集')
  await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.readyState), { timeout: 15000 }).toBeGreaterThanOrEqual(2)
  // The short clip preloads 310 immediately. Verify the cached sources actually
  // start in both directions, including the player's own first-frame verdict.
  await expect.poll(() => page.evaluate(async id => (await window.panda.sources.metrics(id)).events.some(event =>
    event.episode === 310 && event.stage === 'resolve' && event.outcome === 'ready'), work)).toBe(true)
  const expected = [[308, 'ready'], [309, 'ready']]
  await expect.poll(frames).toEqual(expected)
  for (const number of [310, 309]) {
    await strip.getByRole('link', { name: `第${number}集`, exact: true }).tap()
    await expect(heading).toHaveText(`第${number}集`)
    await expect.poll(() => video.evaluate((node: HTMLVideoElement) => !node.paused && node.currentTime > 0.1)).toBe(true)
    await expect(page.locator('.player__error')).toBeHidden()
    expected.push([number, 'ready'])
    await expect.poll(frames).toEqual(expected)
  }
  const sheet = page.locator('.episode-sheet')
  await page.getByRole('button', { name: extra.allEpisodes }).tap()
  await expect(sheet.getByRole('tab', { selected: true })).toHaveText('301-350')
  await expect(sheet.locator('.ep')).toHaveCount(50)
  await expect(sheet.locator('[data-current]')).toBeInViewport({ ratio: 1 })
  const picture = (await video.boundingBox())!
  await expect.poll(async () => (await sheet.boundingBox())!.y).toBeCloseTo(picture.y + picture.height, 0)
  await sheet.getByRole('tab', { name: '401-450' }).tap()
  await expect(sheet.locator('.ep')).toHaveCount(49)
  await expect(heading).toHaveText('第309集')
  await sheet.getByRole('button', { name: '跳集' }).tap()
  const input = sheet.getByRole('textbox')
  const play = sheet.getByRole('button', { name: '播放' })
  for (const invalid of ['0', '874', '3.5', '421']) {
    await input.fill(invalid)
    await expect(play).toBeDisabled()
    await expect(sheet.getByRole('status')).toBeVisible()
  }
  await input.fill('873')
  await play.tap()
  await expect(sheet).toBeHidden()
  await expect(heading).toHaveText('第873集')
  await expect(strip.locator('[data-current]')).toBeInViewport({ ratio: 0.99 })
  await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.readyState), { timeout: 15000 }).toBeGreaterThanOrEqual(2)
  await page.getByRole('button', { name: '全屏', exact: true }).tap()
  await page.setViewportSize({ width: 844, height: 390 })
  await page.locator('.player__episodes').tap()
  const drawer = page.locator('.player__panel')
  await expect(drawer.getByRole('tab', { selected: true })).toHaveText('851-873')
  await expect(drawer.locator('.ep')).toHaveCount(23)
  await expect(drawer.locator('[data-current]')).toBeInViewport({ ratio: 0.99 })
  await drawer.getByRole('tab', { name: '351-400' }).tap()
  await drawer.getByRole('link', { name: '第400集' }).tap()
  await expect(heading).toHaveText('第400集')
  await expect(drawer).toBeHidden()
  await expect(page.locator('.mobile-watch')).toHaveAttribute('data-fullscreen', '')
})

test('mobile video gestures only operate in fullscreen and restore the chosen rate on exit', async ({ page, browserName }) => {
  test.setTimeout(45_000)
  const host = await videoHost()
  page.once('close', host.close)
  const { sources, files } = await mobileFixture(page, browserName === 'chromium' ? 'android' : 'ios', host.origin)
  sources.splice(1)
  const user = initialUserState()
  user.settings.muted = true
  user.settings.speed = 1.25
  files.set(primary, JSON.stringify(user))
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
  await openInlinePlayer(page, host.origin)
  const video = page.locator('video.player__video')
  const gesture = page.locator('.player__gesture')
  const currentTime = () => video.evaluate((v: HTMLVideoElement) => v.currentTime)
  await expect.poll(currentTime, { timeout: 12000 }).toBeGreaterThan(0.3)
  await expect(video).toHaveJSProperty('playbackRate', 1.25)
  const session = browserName === 'chromium' ? await page.context().newCDPSession(page) : undefined
  const press = async (x: number) => {
    if (session) return session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: 104 }] })
    await page.mouse.move(x, 104)
    await page.mouse.down()
  }
  const move = (x: number, y = 104) => session
    ? session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] })
    : page.mouse.move(x, y)
  const release = () => session ? session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }) : page.mouse.up()
  const doubleTap = async () => {
    await page.touchscreen.tap(66, 104)
    await page.touchscreen.tap(66, 104)
  }
  const watch = page.locator('.mobile-watch')
  const controls = watch.locator('.player__bottom')
  const assertOverlay = async () => {
    const picture = (await video.boundingBox())!
    const timeline = (await controls.locator('.seek').boundingBox())!
    const buttons = (await controls.locator('.player__bar').boundingBox())!
    const body = (await watch.locator('.mobile-watch__body').boundingBox())!
    expect(picture.height).toBeCloseTo(picture.width * 9 / 16, 0)
    expect(timeline.y).toBeGreaterThan(picture.y)
    expect(timeline.y + timeline.height).toBeLessThanOrEqual(buttons.y + 1)
    expect(buttons.y + buttons.height).toBeLessThanOrEqual(picture.y + picture.height + 1)
    expect(body.y).toBeCloseTo(picture.y + picture.height, 0)
    expect(await controls.locator('.player__bar').evaluate(bar => bar.scrollWidth - bar.clientWidth)).toBe(0)
    const clocks = controls.locator('.player__time time')
    const elapsed = (await clocks.first().boundingBox())!
    expect(elapsed.x + elapsed.width).toBeLessThan(timeline.x)
    expect((await clocks.last().boundingBox())!.x).toBeGreaterThan(timeline.x + timeline.width)
  }
  const reveal = async () => {
    if (await controls.evaluate(el => el.hasAttribute('inert'))) await page.touchscreen.tap(66, 90)
    await expect(controls).toHaveCSS('opacity', '1')
  }
  await reveal()
  await assertOverlay()
  await press(250)
  await page.waitForTimeout(550)
  await expect(video).toHaveJSProperty('playbackRate', 1.25)
  await release()
  await doubleTap()
  await expect(video).toHaveJSProperty('paused', false)
  await reveal()
  await controls.locator('.player__play').tap()
  await expect(video).toHaveJSProperty('paused', true)
  const inlinePosition = await currentTime()
  if (session) await touchSwipe(page, { x: 64, y: 104 }, { x: 220, y: 104 })
  else {
    await press(64)
    await move(220)
    await expect(gesture).toHaveCount(0)
    await release()
  }
  expect(await currentTime()).toBeCloseTo(inlinePosition, 1)
  await reveal()
  await controls.locator('.player__play').tap()
  await expect(video).toHaveJSProperty('paused', false)
  await controls.getByRole('button', { name: '全屏', exact: true }).tap()
  await expect(watch).toHaveAttribute('data-fullscreen', '')
  await page.setViewportSize({ width: 780, height: 390 })
  await expect(video).toHaveJSProperty('clientWidth', 780)
  await expect(watch.locator('.player')).not.toHaveAttribute('data-mini', '')
  await press(250)
  await expect(gesture).toContainText('2×')
  await expect(gesture).toBeHidden({ timeout: 1200 })
  await expect(video).toHaveJSProperty('playbackRate', 2)
  await release()
  await expect(video).toHaveJSProperty('playbackRate', 1.25)
  await press(100)
  await expect(gesture).toContainText('2×')
  await expect(video).toHaveJSProperty('playbackRate', 2)
  await move(100, 420)
  await expect(video).toHaveJSProperty('playbackRate', 1.25)
  await expect(gesture).toBeHidden()
  await release()
  await doubleTap()
  await expect(video).toHaveJSProperty('paused', true)
  const before = await currentTime()
  await press(64)
  await move(376)
  await expect(gesture).toContainText('+12')
  expect(await currentTime()).toBeCloseTo(before, 1)
  await release()
  await expect.poll(currentTime).toBeCloseTo(before + 12, 1)
  await expect(video).toHaveJSProperty('paused', true)
  await press(432)
  await move(224)
  await expect(gesture).toContainText('-8')
  await release()
  await expect.poll(currentTime).toBeCloseTo(before + 4, 1)
  await doubleTap()
  await expect(video).toHaveJSProperty('paused', false)
  await expect(video).toHaveJSProperty('playbackRate', 1.25)
  await press(250)
  await expect(video).toHaveJSProperty('playbackRate', 2)
  expect(await page.evaluate(() => window.__pandaHandleBack?.())).toBe('handled')
  await expect(watch).not.toHaveAttribute('data-fullscreen')
  await expect(video).toHaveJSProperty('playbackRate', 1.25)
  await expect(gesture).toHaveCount(0)
  await release()
  await page.setViewportSize({ width: 320, height: 600 })
  await expect(video).toHaveJSProperty('clientWidth', 320)
  const returnedAt = await currentTime()
  await expect.poll(() => video.evaluate((v: HTMLVideoElement, start) => ({
    advancing: v.currentTime > start + 0.25,
    seeking: v.seeking,
    paused: v.paused,
    waiting: v.closest('.player')?.hasAttribute('data-waiting'),
  }), returnedAt)).toEqual({ advancing: true, seeking: false, paused: false, waiting: false })
  await expect(controls).not.toHaveAttribute('inert', '')
  await expect(controls).toHaveCSS('opacity', '1')
  await assertOverlay()
  await video.tap({ position: { x: 66, y: 90 } })
  await expect(controls).toHaveCSS('opacity', '0')
  await reveal()
  await doubleTap()
  await expect(video).toHaveJSProperty('paused', false)
  await session?.detach()
})

test('the DLNA player stays local on rejection and hands playback back at the TV position', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android WebView runtime')
  const host = await videoHost()
  const origin = host.origin
  page.once('close', host.close)
  const { sources } = await mobileFixture(page, 'android', origin)
  sources.splice(1)
  await page.route(`${origin}/__panda/seg/test-token?*`, route => route.continue())
  const commands: string[] = []
  let starts = 0
  let held = gate()
  let paused = false
  let position = 5
  let rejectSeek = true
  await page.route(`${origin}/__panda/cast/*`, async route => {
    const request = route.request()
    const action = new URL(request.url()).pathname.split('/').pop()!
    commands.push(action)
    expect(request.headers()['x-panda-token']).toBe('test-token')
    const payload = request.postDataJSON()
    if (action === 'discover') return route.fulfill({ json: { devices: [{ id: 'tv', name: '客厅电视' }] } })
    if (action === 'start') {
      expect(payload).toMatchObject({ deviceId: 'tv', title: '回归影片', format: 'mp4' })
      expect(payload.url).toContain(`${origin}/__panda/seg/test-token?`)
      expect(payload.position).toBeGreaterThanOrEqual(5)
      starts++
      await held.wait
      if (starts === 1) return route.fulfill({ status: 502 })
    } else expect(payload.id).toBe('session')
    if (action === 'pause') paused = true
    if (action === 'play') paused = false
    if (action === 'seek') {
      if (rejectSeek) return route.fulfill({ status: 502 })
      position = payload.position
    }
    return route.fulfill({ json: { id: 'session', name: '客厅电视', position, paused, stopped: action === 'stop' } })
  })
  await openInlinePlayer(page, origin)
  const video = page.locator('.player__video')
  const cast = page.getByRole('button', { name: extra.cast, exact: true })
  const dialog = page.getByRole('dialog', { name: extra.cast })
  await expect(cast).toBeEnabled()
  await expect(cast.getByText(extra.cast, { exact: true })).toBeHidden()
  await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 5 })
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false)
  await cast.click()
  await dialog.getByRole('button', { name: '客厅电视' }).click()
  await expect(dialog.getByRole('status')).toHaveText(extra.castConnecting)
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false)
  held.open()
  await expect(dialog.getByRole('alert')).toHaveText(extra.castFailed)
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false)

  held = gate()
  await dialog.getByRole('button', { name: '客厅电视' }).click()
  held.open()
  await expect(page.locator('.player__cast-status')).toContainText('客厅电视')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true)
  const remote = page.locator('.player__remote')
  await expect(page.locator('.player__bottom')).toBeHidden()
  await remote.getByRole('button', { name: '暂停', exact: true }).tap()
  await expect(remote.getByRole('button', { name: '播放', exact: true })).toBeEnabled()
  await remote.getByRole('button', { name: '快进 10 秒' }).tap()
  await expect(page.getByText(extra.castControlFailed)).toBeVisible()
  await expect(remote.locator('time').first()).toHaveText('00:05')
  rejectSeek = false
  const track = (await remote.locator('.slider__track').boundingBox())!
  const y = track.y + track.height / 2
  await touchSwipe(page, { x: track.x + track.width / 6, y }, { x: track.x + track.width / 2, y })
  await expect.poll(() => position).toBe(15)
  await expect(remote.locator('time').first()).toHaveText('00:15')
  await expect(video).toHaveJSProperty('paused', true)
  await remote.getByRole('button', { name: '播放', exact: true }).tap()
  await remote.getByRole('button', { name: extra.castStop }).tap()
  await expect(page.locator('.player__cast-status')).toHaveCount(0)
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(15, 1)
  expect(commands.filter(action => action !== 'status')).toEqual(['discover', 'start', 'start', 'pause', 'seek', 'seek', 'play', 'stop'])
})

test('cancelling a pending Android cast releases the late session and permits a retry', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android WebView runtime')
  const host = await videoHost()
  page.once('close', host.close)
  const { sources } = await mobileFixture(page, 'android', host.origin)
  sources.splice(1)
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
  const held = gate()
  const starts: string[] = []
  const stops: string[] = []
  await page.route(`${host.origin}/__panda/cast/*`, async route => {
    const action = new URL(route.request().url()).pathname.split('/').pop()
    const { id } = route.request().postDataJSON()
    if (action === 'discover') return route.fulfill({ json: { devices: [{ id: 'tv', name: '客厅电视' }] } })
    if (action === 'start') {
      starts.push(id)
      if (starts.length === 1) await held.wait
    }
    if (action === 'stop') stops.push(id)
    return route.fulfill({ json: { id, name: '客厅电视', position: 7, paused: false, stopped: action === 'stop' || action === 'status' } })
  })
  await openInlinePlayer(page, host.origin)
  const cast = page.getByRole('button', { name: extra.cast, exact: true })
  const dialog = page.locator('.cast-dialog')
  await cast.tap()
  await dialog.getByText('客厅电视').tap()
  await expect.poll(() => starts.length).toBe(1)
  await dialog.getByRole('button', { name: '关闭' }).tap()
  await expect.poll(() => stops).toEqual([starts[0]])
  await expect(dialog).toBeHidden()
  await cast.tap()
  await dialog.getByText('客厅电视').tap()
  await expect(page.locator('.player__remote')).toBeVisible()
  expect(starts[0]).not.toBe(starts[1])
  held.open()
  await expect(page.locator('.player__remote')).toBeHidden({ timeout: 8000 })
  await expect(page.getByText(extra.castEnded)).toBeVisible()
  await expect.poll(() => page.locator('video.player__video').evaluate(v => (v as HTMLVideoElement).currentTime)).toBeCloseTo(7, 1)
  expect(stops).toEqual([starts[0]])
})

const fullscreenDevices = [
  { name: 'Android phone', platform: 'android', browser: 'chromium', portrait: { width: 390, height: 844 }, formFactor: 'phone' },
  { name: 'Android tablet', platform: 'android', browser: 'chromium', portrait: { width: 820, height: 1180 }, formFactor: 'tablet' },
  { name: 'iPhone', platform: 'ios', browser: 'webkit', portrait: { width: 390, height: 844 }, formFactor: 'phone' },
  { name: 'iPad', platform: 'ipados', browser: 'webkit', portrait: { width: 820, height: 1180 }, formFactor: 'tablet' },
] as const

type RotationSample = { x: number; y: number; width: number; height: number }

async function firstRotationLayout(page: Page, viewport: { width: number; height: number }): Promise<RotationSample> {
  await page.evaluate(() => {
    const target = window as Window & { __pandaFirstRotation?: RotationSample }
    delete target.__pandaFirstRotation
    window.addEventListener('resize', () => {
      const { x, y, width, height } = document.querySelector('.mobile-watch__player')!.getBoundingClientRect()
      target.__pandaFirstRotation = { x, y, width, height }
    }, { once: true, capture: true })
  })
  await page.setViewportSize(viewport)
  await expect.poll(() => page.evaluate(() => Boolean((window as Window & { __pandaFirstRotation?: RotationSample }).__pandaFirstRotation))).toBe(true)
  return page.evaluate(() => {
    const sample = (window as Window & { __pandaFirstRotation?: RotationSample }).__pandaFirstRotation
    if (!sample) throw new Error('The first rotation layout was not captured')
    return sample
  })
}

async function logicalBox(page: Page, selector: string) {
  return page.evaluate(selector => {
    const element = document.querySelector<HTMLElement>(selector)!
    const app = element.closest<HTMLElement>('.app')!
    const transform = getComputedStyle(app).transform
    const matrix = transform === 'none' ? new DOMMatrixReadOnly() : new DOMMatrixReadOnly(transform)
    const inverse = matrix.inverse()
    const box = element.getBoundingClientRect()
    const corners = [
      new DOMPoint(box.left, box.top).matrixTransform(inverse),
      new DOMPoint(box.right, box.top).matrixTransform(inverse),
      new DOMPoint(box.right, box.bottom).matrixTransform(inverse),
      new DOMPoint(box.left, box.bottom).matrixTransform(inverse),
    ]
    const xs = corners.map(point => point.x)
    const ys = corners.map(point => point.y)
    return {
      left: Math.min(...xs),
      right: Math.max(...xs),
      top: Math.min(...ys),
      bottom: Math.max(...ys),
      appWidth: app.clientWidth,
      appHeight: app.clientHeight,
    }
  }, selector)
}

async function selectFullscreenSpeed(page: Page) {
  await page.getByRole('button', { name: '倍速', exact: true }).tap()
  const speedMenu = page.getByRole('menu', { name: '倍速' })
  await expect(speedMenu).toBeVisible()
  const bounds = await logicalBox(page, '[role="menu"][aria-label="倍速"]')
  expect(bounds.left).toBeGreaterThan(bounds.appWidth / 2)
  expect(bounds.right).toBeCloseTo(bounds.appWidth, 0)
  await expect(speedMenu.getByRole('menuitemradio', { name: '1.0×' })).toHaveAttribute('aria-checked', 'true')
  await speedMenu.getByRole('menuitemradio', { name: '1.25×' }).tap()
  await expect(speedMenu).toBeHidden()
  await expect(page.locator('video.player__video')).toHaveJSProperty('playbackRate', 1.25)
}

async function lineSheetScroll(page: Page) {
  return page.evaluate(() => {
    const list = document.querySelector<HTMLElement>('.line-sheet__body')!
    const track = document.querySelector<HTMLElement>('.line-sheet__track')!
    const style = getComputedStyle(list)
    const paddingTop = parseFloat(style.paddingTop) || 0
    const paddingBottom = parseFloat(style.paddingBottom) || 0
    const viewport = Math.max(0, list.clientHeight - paddingTop - paddingBottom)
    const transform = getComputedStyle(track).transform
    const matrix = transform === 'none' ? new DOMMatrixReadOnly() : new DOMMatrixReadOnly(transform)
    return {
      offset: -matrix.m42,
      scrollTop: list.scrollTop,
      max: Math.max(0, track.offsetHeight - viewport),
      viewport,
      trackHeight: track.offsetHeight,
    }
  })
}

test('a rejected native fullscreen request rolls back state and allows the next request', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const requests: boolean[] = []
  await page.route(origin + '/__panda/native/fullscreen', route => {
    requests.push(route.request().postDataJSON().enabled)
    return route.fulfill({ status: requests.length === 1 ? 503 : 204 })
  })
  await page.goto(origin + '/#/settings')
  await expect(page.getByRole('button', { name: extra.routeManage, exact: true })).toBeVisible()
  const result = await page.evaluate(async () => {
    let rejected = false
    try { await window.panda.window.fullscreen(true) } catch { rejected = true }
    const restored = await window.panda.window.getState()
    await window.panda.window.fullscreen(true)
    const entered = await window.panda.window.getState()
    await window.panda.window.fullscreen(false)
    return { rejected, restored: restored.fullscreen, entered: entered.fullscreen, exited: (await window.panda.window.getState()).fullscreen }
  })
  expect(result).toEqual({ rejected: true, restored: false, entered: true, exited: false })
  expect(requests).toEqual([true, true, false])
})

for (const device of fullscreenDevices) {
  test(`${device.name} keeps playing through fullscreen rotation`, async ({ page, browserName }) => {
    test.skip(browserName !== device.browser, `${device.name} WebView runtime`)
    await page.setViewportSize(device.portrait)
    const host = await videoHost()
    page.once('close', host.close)
    const { sources } = await mobileFixture(page, device.platform, host.origin)
    sources.splice(1)
    await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
    const requests: { path: string; payload: unknown }[] = []
    const enterResponse = gate()
    await page.route(`${host.origin}/__panda/native/*`, async route => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      const payload = request.postDataJSON() as { enabled?: boolean }
      requests.push({ path, payload })
      if (payload.enabled) await enterResponse.wait
      return route.fulfill({ status: 204 })
    })

    try {
      await openInlinePlayer(page, host.origin)
      const app = page.locator('.app')
      const watch = page.locator('.mobile-watch')
      const video = watch.locator('.player__video')
      await expect(app).toHaveAttribute('data-form-factor', device.formFactor)
      // Resolve and decode have their own production budgets. Measure clock progress
      // only after the real video has decoded data, before testing the rotation.
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0)
      const original = await video.elementHandle()
      const startTime = await video.evaluate((element: HTMLVideoElement) => element.currentTime)
      const inlineScroll = await watch.locator('.mobile-watch__body').evaluate(element => {
        element.scrollTop = 100
        return element.scrollTop
      })
      const enter = watch.getByRole('button', { name: '全屏', exact: true })
      const back = watch.locator('.player__top').getByRole('button', { name: '退出全屏', exact: true })
      await enter.tap()
      await expect(watch).toHaveAttribute('data-fullscreen', '')
      await expect(watch.locator('.mobile-watch__info')).toBeHidden()
      const path = '/__panda/native/fullscreen'
      await expect.poll(() => requests).toEqual([{ path, payload: { enabled: true } }])

      const landscape = { width: device.portrait.height, height: device.portrait.width }
      if (device.formFactor === 'phone') {
        const first = await firstRotationLayout(page, landscape)
        expect(first.x).toBeCloseTo(0)
        expect(first.y).toBeCloseTo(0)
        expect(first.width).toBeCloseTo(landscape.width)
        expect(first.height).toBeCloseTo(landscape.height)
      } else await page.setViewportSize(landscape)
      await expect(app).toHaveAttribute('data-form-factor', device.formFactor)
      await expect(watch).toHaveAttribute('data-fullscreen-view', '')
      expect(await video.evaluate((element, previous) => element === previous, original)).toBe(true)
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(startTime)

      const controls = watch.locator('.player__bar')
      const pause = await controls.getByRole('button', { name: '暂停', exact: true }).boundingBox()
      const speed = await controls.getByRole('button', { name: '倍速', exact: true }).boundingBox()
      const midpoint = await page.evaluate(() => innerWidth / 2)
      expect(pause!.x + pause!.width / 2).toBeLessThan(midpoint)
      expect(speed!.x + speed!.width / 2).toBeGreaterThan(midpoint)
      await selectFullscreenSpeed(page)
      const exit = controls.getByRole('button', { name: '退出全屏', exact: true })
      await expect(exit).toBeInViewport({ ratio: 1 })
      await expect(exit.locator('use')).toHaveAttribute('href', /#fullscreen-exit$/)
      const button = await logicalBox(page, '.player__fullscreen')
      expect(button.right).toBeCloseTo((await logicalBox(page, '.player__bar')).right, 0)
      await expect(back).toBeVisible()
      if (device.formFactor === 'tablet') await exit.tap()
      else if (device.platform === 'android') {
        expect(await page.evaluate(() => window.__pandaHandleBack?.())).toBe('handled')
      } else await back.tap()
      await expect(watch).not.toHaveAttribute('data-fullscreen', '')
      expect(requests).toEqual([{ path, payload: { enabled: true } }])
      enterResponse.open()
      await expect.poll(() => requests).toEqual([{ path, payload: { enabled: true } }, { path, payload: { enabled: false } }])
      if (device.formFactor === 'phone') {
        const first = await firstRotationLayout(page, device.portrait)
        expect(first.width).toBeCloseTo(device.portrait.width)
        expect(first.height).toBeCloseTo(device.portrait.width * 9 / 16)
      } else await page.setViewportSize(device.portrait)
      await expect(watch.locator('.mobile-watch__info')).toBeVisible()
      await expect(watch.locator('.player')).toHaveAttribute('data-mini', '')
      await expect(enter).toBeInViewport()
      expect(await watch.locator('.mobile-watch__body').evaluate(element => element.scrollTop)).toBeCloseTo(inlineScroll)
      expect(await video.evaluate((element, previous) => element === previous, original)).toBe(true)
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(startTime)
    } finally {
      enterResponse.open()
    }
  })
}

test('mobile route picker opens from the right and scrolls through every line', async ({ page, browserName }) => {
  const host = await videoHost()
  page.once('close', host.close)
  const { sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', host.origin)
  sources.splice(1)
  sources.push(...Array.from({ length: 18 }, (_, index) => {
    const number = String(index + 1).padStart(2, '0')
    return {
      key: `route-${number}`,
      name: `自定义片源 ${number}`,
      api: `https://route-${number}.fixture.example.org/vod`,
      enabled: true,
      priority: index + 10,
      adPaths: [],
      fingerprints: [],
    }
  }))
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())

  await openInlinePlayer(page, host.origin)
  const video = page.locator('video.player__video')
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)

  await page.getByRole('button', { name: extra.line, exact: true }).tap()
  const sheet = page.locator('.line-sheet')
  await expect(sheet).toBeVisible()
  expect(await sheet.evaluate(element => Boolean(element.closest('.app')))).toBe(true)

  const geometry = await logicalBox(page, '.line-sheet')
  expect(geometry.right).toBeCloseTo(geometry.appWidth, 0)
  expect((geometry.left + geometry.right) / 2).toBeGreaterThan(geometry.appWidth / 2)
  expect(geometry.top).toBeCloseTo(0, 0)
  expect(geometry.bottom).toBeCloseTo(geometry.appHeight, 0)

  const list = sheet.locator('.line-sheet__body')
  expect(await list.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true)
  await expect(list).toHaveCSS('overflow-y', 'auto')
  await list.evaluate(element => { element.scrollTop = 0 })
  if (browserName === 'chromium') {
    const box = (await list.boundingBox())!
    await touchSwipe(page,
      { x: box.x + box.width / 2, y: box.y + box.height * 0.8 },
      { x: box.x + box.width / 2, y: box.y + box.height * 0.2 },
    )
    await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeGreaterThan(100)
  }
  await list.evaluate(element => { element.scrollTop = element.scrollHeight })
  const last = page.getByRole('menuitemradio').last()
  await expect(last).toHaveAccessibleName('自定义片源 18')
  await expect(last).toBeInViewport({ ratio: 1 })
  await last.tap()
  await expect(sheet).toBeHidden()
  await expect.poll(() => page.evaluate(async id => {
    if ((await window.panda.data.sources(id, 1)).current === 'route-18') return true
    return (await window.panda.sources.metrics()).events.some(event => event.stage === 'switch' && event.sourceKey === 'route-18')
  }, work)).toBe(true)
})

test('Android fullscreen route picker stays on the right and scrolls by touch after rotation', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android phone rotation runtime')
  const portrait = { width: 390, height: 844 }
  await page.setViewportSize(portrait)
  const host = await videoHost()
  page.once('close', host.close)
  const { sources } = await mobileFixture(page, 'android', host.origin)
  sources.splice(1)
  sources.push(...Array.from({ length: 18 }, (_, index) => {
    const number = String(index + 1).padStart(2, '0')
    return {
      key: `route-${number}`,
      name: `自定义片源 ${number}`,
      api: `https://route-${number}.fixture.example.org/vod`,
      enabled: true,
      priority: index + 10,
      adPaths: [],
      fingerprints: [],
    }
  }))
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
  await page.route(`${host.origin}/__panda/native/*`, route => route.fulfill({ status: 204 }))

  try {
    await openInlinePlayer(page, host.origin)
    const watch = page.locator('.mobile-watch')
    const video = watch.locator('.player__video')
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
    await watch.getByRole('button', { name: '全屏', exact: true }).tap()
    await expect(watch).toHaveAttribute('data-fullscreen', '')
    await expect(watch).toHaveAttribute('data-fullscreen-view', '')
    await expect.poll(() => page.locator('.app').evaluate(element => getComputedStyle(element).transform))
      .not.toBe('none')

    await watch.getByRole('button', { name: extra.line, exact: true }).tap()
    const sheet = page.locator('.line-sheet')
    await expect(sheet).toBeVisible()
    expect(await sheet.evaluate(element => Boolean(element.closest('.app')))).toBe(true)
    const geometry = await logicalBox(page, '.line-sheet')
    expect(geometry.right).toBeCloseTo(geometry.appWidth, 0)
    expect(geometry.left).toBeGreaterThan(geometry.appWidth / 2)
    expect(geometry.top).toBeCloseTo(0, 0)
    expect(geometry.bottom).toBeCloseTo(geometry.appHeight, 0)

    const list = sheet.locator('.line-sheet__body')
    await expect(list).toHaveCSS('overflow-y', 'hidden')
    await expect(sheet.locator('.line-sheet__track')).toHaveCSS('will-change', 'transform')
    const initial = await lineSheetScroll(page)
    expect(initial.trackHeight).toBeGreaterThan(initial.viewport)
    const box = (await list.boundingBox())!
    // `.app` is rotated clockwise in the portrait window; moving a finger
    // right in the window scrolls the drawer downwards in its upright frame.
    for (let step = 0; step < 12; step++) {
      await touchSwipe(page,
        { x: box.x + box.width * 0.85, y: box.y + box.height / 2 },
        { x: box.x + box.width * 0.15, y: box.y + box.height / 2 },
      )
      if ((await lineSheetScroll(page)).offset <= 1) break
    }
    const top = await lineSheetScroll(page)
    expect(top.offset).toBeLessThanOrEqual(1)
    expect(top.scrollTop).toBe(0)
    for (let step = 0; step < 20; step++) {
      await touchSwipe(page,
        { x: box.x + box.width * 0.15, y: box.y + box.height / 2 },
        { x: box.x + box.width * 0.85, y: box.y + box.height / 2 },
      )
      const state = await lineSheetScroll(page)
      if (state.offset >= state.max - 1) break
    }
    const bottom = await lineSheetScroll(page)
    expect(bottom.offset).toBeGreaterThan(top.max - 2)
    expect(bottom.scrollTop).toBe(0)
    await touchSwipe(page,
      { x: box.x + box.width * 0.85, y: box.y + box.height / 2 },
      { x: box.x + box.width * 0.15, y: box.y + box.height / 2 },
    )
    await expect.poll(async () => (await lineSheetScroll(page)).offset).toBeLessThan(bottom.offset)
    for (let step = 0; step < 20; step++) {
      await touchSwipe(page,
        { x: box.x + box.width * 0.15, y: box.y + box.height / 2 },
        { x: box.x + box.width * 0.85, y: box.y + box.height / 2 },
      )
      const state = await lineSheetScroll(page)
      if (state.offset >= state.max - 1) break
    }
    const last = page.getByRole('menuitemradio').last()
    await expect(last).toHaveAccessibleName('自定义片源 18')
    await expect(last).toBeInViewport({ ratio: 1 })
    await last.tap()
    await expect(sheet).toBeHidden()
    await expect.poll(() => page.evaluate(async id => {
      if ((await window.panda.data.sources(id, 1)).current === 'route-18') return true
      return (await window.panda.sources.metrics()).events.some(event => event.stage === 'switch' && event.sourceKey === 'route-18')
    }, work)).toBe(true)
  } finally {
    await page.setViewportSize(portrait)
  }
})

test('Android fullscreen danmu spans the upright player bounds after rotation', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android phone rotation runtime')
  const portrait = { width: 390, height: 844 }
  await page.setViewportSize(portrait)
  const host = await videoHost()
  page.once('close', host.close)
  await mobileFixture(page, 'android', host.origin)
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
  await page.route(`${host.origin}/__panda/native/*`, route => route.fulfill({ status: 204 }))

  try {
    await page.goto(host.origin + '/#/settings')
    await expect(page.locator('.app')).toBeVisible()
    await page.evaluate(() => {
      const comments: Array<[number, 1, number, string]> = Array.from({ length: 8 }, (_, index) => [
        0.1 + index * 0.15, 1, index % 2 ? 0x79d4a1 : 0xffffff, `全屏弹幕 ${index + 1}`,
      ])
      window.panda.danmu!.fetch = async () => ({ comments, candidates: [], totalRaw: comments.length })
    })
    await page.evaluate(id => { location.hash = '#/detail/' + id }, work)
    const watch = page.locator('.mobile-watch')
    const video = watch.locator('.player__video')
    const layer = watch.locator('.player__danmu[data-engine="danmujs"]')
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0.4)
    await expect(layer).toHaveAttribute('data-enabled', '')

    await watch.getByRole('button', { name: '全屏', exact: true }).tap()
    await expect(watch).toHaveAttribute('data-fullscreen', '')
    await expect.poll(() => page.locator('.app').evaluate(element => getComputedStyle(element).transform)).not.toBe('none')
    const expected = await page.evaluate(() => {
      const app = document.querySelector<HTMLElement>('.app')!
      const video = document.querySelector<HTMLVideoElement>('.player__video')!
      const scale = Math.min(app.clientWidth / video.videoWidth, app.clientHeight / video.videoHeight)
      return { width: app.clientWidth, height: app.clientHeight, pictureWidth: Math.floor(video.videoWidth * scale) }
    })
    await expect.poll(() => layer.evaluate(element => ({
      width: Math.round(parseFloat(element.style.width)),
      height: Math.round(parseFloat(element.style.height)),
    }))).toEqual({ width: expected.width, height: expected.height })
    expect(expected.width).toBeGreaterThan(expected.height)
    // Pillarboxed pictures keep the full player width so comments are not clipped at the picture edge.
    expect(expected.pictureWidth).toBeLessThan(expected.width)
    const bullets = layer.locator('.player__danmu-stage > div')
    const scrolling = bullets.filter({ hasText: '全屏弹幕' }).first()
    await expect(scrolling).toBeVisible({ timeout: 5_000 })
    // In the rotated Android window the physical right edge is the top.
    const topLane = () => bullets.evaluateAll(elements => Math.min(...elements
      .filter(element => getComputedStyle(element).opacity !== '0')
      .map(element => innerWidth - Element.prototype.getBoundingClientRect.call(element).right)))
    await expect.poll(topLane).toBeLessThanOrEqual(3)
    expect(await topLane()).toBeGreaterThanOrEqual(0)
    await expect(layer).toHaveCSS('mask-image', /linear-gradient.*linear-gradient/)
    const handle = await scrolling.elementHandle()
    const before = (await handle!.boundingBox())!
    await watch.locator('.player').evaluate(element => { element.setAttribute('data-idle', '') })
    await expect(layer).toHaveCSS('mask-image', 'none')
    await page.waitForTimeout(350)
    const after = (await handle!.boundingBox())!
    expect(before.width).toBeGreaterThan(0)
    expect(before.height).toBeGreaterThan(0)
    expect(after.x).toBeCloseTo(before.x, 0)
    expect(after.y).toBeLessThan(before.y - 3)
    await watch.locator('.player').evaluate(element => { element.removeAttribute('data-idle') })
    await expect(layer).toHaveCSS('mask-image', /linear-gradient.*linear-gradient/)
    expect((await handle!.boundingBox())!.x).toBeCloseTo(before.x, 0)
  } finally {
    await page.setViewportSize(portrait)
  }
})

test('mobile danmu scrolls from the first row above fixed comments in rotated fullscreen', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android phone rotation runtime')
  const portrait = { width: 390, height: 844 }
  await page.setViewportSize(portrait)
  const host = await videoHost()
  page.once('close', host.close)
  await mobileFixture(page, 'android', host.origin)
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
  await page.route(`${host.origin}/__panda/native/*`, route => route.fulfill({ status: 204 }))

  try {
    await page.goto(host.origin + '/#/settings')
    await expect(page.locator('.app')).toBeVisible()
    await page.evaluate(() => {
      const comments: Array<[number, 1 | 4 | 5, number, string]> = []
      for (let index = 0; index < 250; index++) {
        comments.push([2.5 + index * 0.1, 1, index % 2 ? 0x79d4a1 : 0xffffff, `滚动弹幕 ${index + 1}`])
      }
      for (let index = 0; index < 48; index++) {
        comments.push([3 + index * 0.5, 5, 0xffd302, `固定顶部 ${index + 1}`])
      }
      comments.sort((left, right) => left[0] - right[0])
      window.panda.danmu!.fetch = async () => ({ comments, candidates: [], totalRaw: comments.length })
    })
    await page.evaluate(id => { location.hash = '#/detail/' + id }, work)
    const watch = page.locator('.mobile-watch')
    const video = watch.locator('.player__video')
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0.4)
    await watch.getByRole('button', { name: '全屏', exact: true }).tap()
    await expect(watch).toHaveAttribute('data-fullscreen', '')
    await expect.poll(() => page.locator('.app').evaluate(element => getComputedStyle(element).transform)).not.toBe('none')
    // The built-in source notice reserves the upper band for 13s; remove it so the
    // rotated fullscreen player keeps its normal multi-lane danmu area.
    await page.evaluate(() => {
      document.querySelector('.player__source-notice')?.remove()
      window.dispatchEvent(new Event('resize'))
    })
    await page.waitForTimeout(300)

    const report = await page.evaluate(async () => {
      const violations: Array<{ fixed: string; scroll: string; overlapX: number; overlapY: number }> = []
      let scrollSeen = 0, fixedSeen = 0, samples = 0, together = 0
      let firstRowUsed = false
      const stage = document.querySelector<HTMLElement>('.player__danmu-stage')!
      const until = performance.now() + 6_000
      while (performance.now() < until) {
        const bounds = stage.getBoundingClientRect()
        const items = Array.from(stage.querySelectorAll<HTMLElement>('[data-line-index]'))
          .filter(element => element.style.top && element.style.opacity !== '0' && getComputedStyle(element).visibility === 'visible')
          .map(element => ({ text: element.textContent ?? '', rect: element.getBoundingClientRect() }))
          .filter(({ rect }) => rect.right > bounds.left && rect.left < bounds.right && rect.top < bounds.bottom)
        const fixed = items.filter(item => item.text.startsWith('固定'))
        const scroll = items.filter(item => item.text.startsWith('滚动'))
        scrollSeen += scroll.length
        fixedSeen += fixed.length
        if (fixed.length && scroll.length) together++
        if (scroll.some(item => Math.abs(item.rect.top - bounds.top) < 1)) firstRowUsed = true
        samples++
        for (const left of fixed) {
          for (const right of scroll) {
            const overlapX = Math.min(left.rect.right, right.rect.right) - Math.max(left.rect.left, right.rect.left)
            const overlapY = Math.min(left.rect.bottom, right.rect.bottom) - Math.max(left.rect.top, right.rect.top)
            if (right.rect.bottom > left.rect.top + 1) violations.push({ fixed: left.text, scroll: right.text, overlapX, overlapY })
          }
        }
        await new Promise(resolve => setTimeout(resolve, 120))
      }
      return { scrollSeen, fixedSeen, samples, together, firstRowUsed, violations: violations.slice(0, 8) }
    })
    expect(report.samples).toBeGreaterThan(10)
    expect(report.scrollSeen).toBeGreaterThan(0)
    expect(report.fixedSeen).toBeGreaterThan(0)
    expect(report.together).toBeGreaterThan(0)
    expect(report.firstRowUsed).toBe(true)
    expect(report.violations).toEqual([])
  } finally {
    await page.setViewportSize(portrait)
  }
})

test('a narrow phone keeps the reduced-motion source warning on one line and out of the controls', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 320, height: 685 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const host = await videoHost()
  page.once('close', host.close)
  const { sources, files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', host.origin)
  sources.splice(1)
  const user = initialUserState()
  user.settings.muted = true
  files.set(primary, JSON.stringify(user))
  await page.route(host.origin + '/__panda/seg/test-token?*', route => route.continue())
  await openInlinePlayer(page, host.origin)
  const notice = page.locator('.player__source-notice-pill')
  await expect(notice).toBeVisible({ timeout: 15_000 })
  await expect(notice).toHaveText(extra.compactSourceAdNotice)
  const bounds = (await notice.boundingBox())!
  expect(bounds.x).toBeGreaterThanOrEqual(0)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(320)
  expect(bounds.height).toBeLessThanOrEqual(24)
  await page.locator('.player__video').tap()
  await expect(page.locator('.player__play')).toBeVisible()
  await expect(notice).toHaveCSS('visibility', 'hidden')
  await expect(page.locator('.player__source-notice-track')).toHaveCSS('animation-play-state', 'paused')
})

test('mobile danmu runs through danmu.js and follows playback, pause, and seek', async ({ page }) => {
  const portrait = { width: 320, height: 685 }
  await page.setViewportSize(portrait)
  const host = await videoHost()
  page.once('close', host.close)
  const { sources } = await mobileFixture(page, 'ios', host.origin)
  sources.splice(1)
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
  await page.route(`${host.origin}/__panda/native/*`, route => route.fulfill({ status: 204 }))

  try {
    await page.goto(host.origin + '/#/settings')
    await expect(page.locator('.app')).toBeVisible()
    await page.evaluate(() => {
      const comments: Array<[number, 1 | 4 | 5, number, string]> = Array.from({ length: 140 }, (_, index) => [
        0.1 + index * 0.2,
        index === 20 ? 5 : index === 40 ? 4 : 1,
        index % 2 ? 0x79d4a1 : 0xffffff,
        index === 20 || index === 40 ? `固定弹幕 ${index + 1}` : `移动端弹幕 ${index + 1}`,
      ])
      window.panda.danmu!.fetch = async () => ({ comments, candidates: [], totalRaw: comments.length })
    })
    await page.evaluate(id => { location.hash = '#/detail/' + id }, work)
    await expect(page.locator('.mobile-watch .player__video')).toBeAttached({ timeout: 15_000 })
    const watch = page.locator('.mobile-watch')
    const video = watch.locator('.player__video')
    const layer = watch.locator('.player__danmu[data-engine="danmujs"]')
    const bullets = layer.locator('.player__danmu-stage > div')
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime), { timeout: 15_000 }).toBeGreaterThan(0.25)
    await expect(layer).toHaveAttribute('data-enabled', '')
    await expect(watch.locator('canvas.player__danmu')).toHaveCount(0)
    await expect.poll(() => bullets.count(), { timeout: 8_000 }).toBeGreaterThan(0)
    await expect.poll(async () => (await bullets.allTextContents()).some(text => /^移动端弹幕 \d+$/.test(text)), { timeout: 8_000 }).toBe(true)

    const moving = bullets.filter({ hasText: '移动端弹幕' }).first()
    await expect(moving).toBeVisible()
    const before = (await moving.boundingBox())!
    const header = (await watch.locator('.player__top').boundingBox())!
    const title = (await watch.locator('.player__heading').boundingBox())!
    expect(before.y).toBeGreaterThanOrEqual(title.y + title.height)
    expect(before.y).toBeLessThan(header.y + header.height)
    const play = (await watch.locator('.player__bigplay').boundingBox())!
    expect(before.y + before.height).toBeLessThanOrEqual(play.y)
    await page.waitForTimeout(350)
    const after = (await moving.boundingBox())!
    expect(after.x).toBeLessThan(before.x - 4)

    await watch.locator('.player__danmu-cfg').tap()
    const panel = page.locator('.danmu-pop')
    await expect(panel).toBeVisible()
    const font = panel.getByRole('button', { name: '26', exact: true })
    const target = (await font.boundingBox())!
    expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(40)
    await font.tap()
    await expect.poll(() => moving.evaluate(element => element.style.fontSize)).toBe('17px')
    await panel.locator('.danmu-pop__close').tap()
    const layerBeforeIdle = await layer.boundingBox()
    const laneBeforeIdle = (await moving.boundingBox())!.y
    await watch.locator('.player').evaluate(element => { element.setAttribute('data-idle', '') })
    const notice = (await watch.locator('.player__source-notice-pill').boundingBox())!
    expect(notice.height).toBeLessThanOrEqual(24)
    expect(notice.y + notice.height).toBeLessThanOrEqual(laneBeforeIdle)
    expect(await layer.evaluate(element => getComputedStyle(element).transform)).toBe('none')
    const layerWhileIdle = await layer.boundingBox()
    expect(Math.abs(layerWhileIdle!.y - layerBeforeIdle!.y)).toBeLessThan(1)
    expect((await moving.boundingBox())!.y).toBeCloseTo(laneBeforeIdle, 0)
    await watch.locator('.player').evaluate(element => { element.removeAttribute('data-idle') })

    await watch.locator('.player__play').tap()
    await expect(video).toHaveJSProperty('paused', true)
    const pausedAt = await moving.boundingBox()
    await page.waitForTimeout(350)
    const stillPaused = await moving.boundingBox()
    expect(pausedAt).not.toBeNull()
    expect(stillPaused).not.toBeNull()
    expect(Math.abs(stillPaused!.x - pausedAt!.x)).toBeLessThan(2)

    await video.evaluate((element: HTMLVideoElement) => { element.currentTime = 12 })
    await expect(video).toHaveJSProperty('seeking', false)
    await expect.poll(() => bullets.count()).toBe(0)
    await watch.locator('.player__play').tap()
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(12)
    await expect.poll(() => bullets.count(), { timeout: 8_000 }).toBeGreaterThan(0)
    await expect.poll(async () => (await bullets.allTextContents()).some(text => {
      const match = text.match(/^移动端弹幕 (\d+)$/)
      return Boolean(match && Number(match[1]) >= 55)
    }), { timeout: 8_000 }).toBe(true)
  } finally {
    await page.setViewportSize(portrait)
  }
})

test('Android phone turns the app in place so fullscreen does not wait for a window rotation', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android WebView runtime')
  const portrait = { width: 390, height: 844 }
  await page.setViewportSize(portrait)
  const host = await videoHost()
  page.once('close', host.close)
  const { sources } = await mobileFixture(page, 'android', host.origin)
  sources.splice(1)
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
  const requests: string[] = []
  await page.route(`${host.origin}/__panda/native/*`, route => {
    requests.push(new URL(route.request().url()).pathname)
    return route.fulfill({ status: 204 })
  })
  try {
    await openInlinePlayer(page, host.origin)
    const watch = page.locator('.mobile-watch')
    const video = watch.locator('.player__video')
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0)
    const original = await video.elementHandle()
    const scrolled = await watch.locator('.mobile-watch__body').evaluate(element => {
      element.scrollTop = 100
      return element.scrollTop
    })
    await watch.getByRole('button', { name: '全屏', exact: true }).tap()
    await expect(watch).toHaveAttribute('data-fullscreen', '')
    await expect(watch).toHaveAttribute('data-fullscreen-view', '')
    await expect(watch.locator('.mobile-watch__info')).toBeHidden()
    expect(requests).toEqual(['/__panda/native/fullscreen'])
    const enteredAt = await video.evaluate((element: HTMLVideoElement) => element.currentTime)
    const geometry = await page.evaluate(() => {
      const app = document.querySelector<HTMLElement>('.app')!
      const matrix = new DOMMatrixReadOnly(getComputedStyle(app).transform)
      const rect = (selector: string) => {
        const box = document.querySelector(selector)!.getBoundingClientRect()
        return [box.x, box.y, box.width, box.height]
      }
      return {
        viewport: [innerWidth, innerHeight],
        matrix: [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f],
        app: rect('.app'),
        player: rect('.mobile-watch__player'),
      }
    })
    expect(geometry.viewport).toEqual([portrait.width, portrait.height])
    expect(geometry.matrix).toEqual([0, 1, -1, 0, portrait.width, 0])
    expect(geometry.app).toEqual([0, 0, portrait.width, portrait.height])
    expect(geometry.player[0]).toBeCloseTo(0)
    expect(geometry.player[1]).toBeCloseTo(0)
    expect(geometry.player[2]).toBeCloseTo(portrait.width)
    expect(geometry.player[3]).toBeCloseTo(portrait.height)
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(enteredAt)
    expect(await video.evaluate((element, previous) => element === previous, original)).toBe(true)

    await watch.getByRole('button', { name: '暂停', exact: true }).tap()
    await expect(video).toHaveJSProperty('paused', true)
    const beforeSwipe = await video.evaluate((element: HTMLVideoElement) => element.currentTime)
    const picture = (await video.boundingBox())!
    const swipeX = picture.x + picture.width / 2
    await touchSwipe(page,
      { x: swipeX, y: picture.y + picture.height * 0.25 },
      { x: swipeX, y: picture.y + picture.height * 0.45 },
    )
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(beforeSwipe + 6, 1)
    const timeline = watch.getByRole('slider', { name: '播放进度', exact: true })
    const track = (await timeline.boundingBox())!
    await timeline.tap({ position: { x: track.width / 2, y: track.height * 0.75 } })
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(22.5, 1)
    await watch.locator('.player__play').tap()
    await expect(video).toHaveJSProperty('paused', false)

    await selectFullscreenSpeed(page)
    await watch.locator('.player__danmu-cfg').tap()
    const danmuPanel = page.locator('.danmu-pop')
    await expect(danmuPanel).toBeVisible()
    expect(await danmuPanel.evaluate(element => Boolean(element.closest('.app')))).toBe(true)
    await danmuPanel.locator('input[type="text"]').first().focus()
    await expect.poll(() => requests).toContain('/__panda/native/fullscreen-orientation')
    await danmuPanel.locator('.danmu-pop__close').tap()
    await expect(danmuPanel).toBeHidden()

    const exitAt = await video.evaluate((element: HTMLVideoElement) => element.currentTime)
    await watch.locator('.player__bar').getByRole('button', { name: '退出全屏', exact: true }).tap()
    await expect(watch).not.toHaveAttribute('data-fullscreen', '')
    await expect(watch).not.toHaveAttribute('data-fullscreen-view', '')
    await expect(watch.locator('.mobile-watch__info')).toBeVisible()
    await expect(watch.locator('.player')).toHaveAttribute('data-mini', '')
    expect(await page.locator('.app').evaluate(element => getComputedStyle(element).transform)).toBe('none')
    expect(requests).toEqual(['/__panda/native/fullscreen', '/__panda/native/fullscreen-orientation', '/__panda/native/fullscreen'])
    expect(await video.evaluate((element, previous) => element === previous, original)).toBe(true)
    expect(await watch.locator('.mobile-watch__body').evaluate(element => element.scrollTop)).toBeCloseTo(scrolled)
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(exitAt)
  } finally {
    await page.setViewportSize(portrait)
  }
})

test('Android tablet keeps the DLNA picker and session across rotation', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android WebView runtime')
  const portrait = { width: 820, height: 1180 }
  const landscape = { width: 1180, height: 820 }
  await page.setViewportSize(portrait)
  const host = await videoHost()
  const origin = host.origin
  page.once('close', host.close)
  const { sources } = await mobileFixture(page, 'android', origin)
  sources.splice(1)
  await page.route(`${origin}/__panda/seg/test-token?*`, route => route.continue())
  const commands: string[] = []
  await page.route(`${origin}/__panda/cast/*`, async route => {
    const request = route.request()
    const action = new URL(request.url()).pathname.split('/').pop()!
    commands.push(action)
    if (action === 'discover') return route.fulfill({ json: { devices: [{ id: 'tv', name: '客厅电视' }] } })
    if (action === 'start') expect(request.postDataJSON()).toMatchObject({ deviceId: 'tv', format: 'mp4' })
    else expect(request.postDataJSON()).toEqual({ id: 'session' })
    return route.fulfill({ json: { id: 'session', name: '客厅电视', position: 14, paused: false, stopped: action === 'stop' } })
  })

  await openInlinePlayer(page, origin)
  const app = page.locator('.app')
  const video = page.locator('.player__video')
  const cast = page.getByRole('button', { name: extra.cast, exact: true })
  const label = cast.getByText(extra.cast, { exact: true })
  const dialog = page.getByRole('dialog', { name: extra.cast })
  const device = dialog.getByRole('button', { name: '客厅电视' })
  await expect(app).toHaveAttribute('data-form-factor', 'tablet')
  await expect(label).toBeVisible()
  await cast.tap()
  await expect(device).toBeVisible()
  await page.setViewportSize(landscape)
  await expect(app).toHaveAttribute('data-form-factor', 'tablet')
  await device.tap()
  await expect(cast).toHaveAttribute('data-active', '')
  await expect(label).toBeVisible()
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true)

  await page.setViewportSize(portrait)
  await expect(cast).toHaveAttribute('data-active', '')
  await cast.tap()
  await expect(dialog.getByText(/正在投屏至 客厅电视/)).toBeVisible()
  await dialog.getByRole('button', { name: extra.castStop }).tap()
  await expect(dialog).toBeHidden()
  await expect(cast).not.toHaveAttribute('data-active', '')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBe(14)
  expect(commands.filter(action => action !== 'status')).toEqual(['discover', 'start', 'stop'])
})

test('iPhone keeps local playback when AirPlay is dismissed or the relay fails', async ({ page, browserName }) => {
  test.skip(browserName !== 'webkit', 'iPhone WebKit runtime')
  const host = await videoHost()
  const receiver = await videoHost(castVideo, async () => false)
  page.once('close', () => { host.close(); receiver.close() })
  await page.addInitScript(() => {
    Object.defineProperty(HTMLMediaElement.prototype, 'webkitShowPlaybackTargetPicker', { configurable: true, value() {} })
  })
  const { sources } = await mobileFixture(page, 'ios', host.origin)
  sources.splice(1)
  await page.route(`${host.origin}/__panda/seg/test-token?*`, route => route.continue())
  await page.route(`${receiver.origin}/play/*`, route => route.continue())
  const released: string[] = []
  let preparations = 0
  await page.route(`${host.origin}/__panda/cast/*`, route => {
    if (route.request().url().endsWith('/prepare')) {
      const id = String(++preparations)
      return route.fulfill({ json: { id, url: `${receiver.origin}/play/${id}.mp4` } })
    }
    released.push(route.request().postDataJSON().id)
    return route.fulfill({ json: {} })
  })
  await openInlinePlayer(page, host.origin)
  const video = page.locator('.player__video')
  const cast = page.getByRole('button', { name: extra.cast, exact: true })
  const dialog = page.locator('.cast-dialog')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 12_000 }).toBeGreaterThan(0)
  await page.locator('.player__play').tap()
  await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 12 })
  await expect(video).toHaveJSProperty('seeking', false)
  const local = await video.getAttribute('src')
  await cast.tap()
  await expect(dialog.getByRole('button', { name: extra.castAirPlay })).toBeEnabled()
  await dialog.getByRole('button', { name: '关闭', exact: true }).tap()
  await expect.poll(() => released).toEqual(['1'])
  await expect(video).toHaveAttribute('src', local!)
  await expect(video).toHaveJSProperty('paused', true)
  await cast.tap()
  await dialog.getByRole('button', { name: extra.castAirPlay }).tap()
  await expect(dialog.getByRole('button', { name: '重试' })).toBeVisible({ timeout: 17_000 })
  await expect.poll(() => released).toEqual(['1', '2'])
  await expect(video).toHaveAttribute('src', local!)
  await expect(page.locator('.player__remote')).toHaveCount(0)
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(12, 1)
  await expect(video).toHaveJSProperty('paused', true)
})

test('iPad keeps AirPlay across rotation and returns to the local route on disconnect', async ({ page, browserName }) => {
  test.skip(browserName !== 'webkit', 'iPad WebKit runtime')
  const host = await videoHost()
  const receiver = await videoHost()
  const origin = host.origin
  page.once('close', () => { host.close(); receiver.close() })
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.addInitScript(() => {
    Object.defineProperty(HTMLMediaElement.prototype, 'webkitShowPlaybackTargetPicker', { configurable: true, value: function (this: HTMLVideoElement) {
      Object.defineProperty(this, 'webkitCurrentPlaybackTargetIsWireless', { configurable: true, writable: true, value: true })
      this.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'))
    } })
  })
  const { sources } = await mobileFixture(page, 'ipados', origin)
  sources.splice(1)
  const relay = receiver.origin + '/play/test/video.mp4'
  await page.route(`${origin}/__panda/seg/test-token?*`, route => route.continue())
  await page.route(relay, route => route.continue())
  const actions: string[] = []
  await page.route(`${origin}/__panda/cast/*`, async route => {
    const action = new URL(route.request().url()).pathname.split('/').pop()!
    actions.push(action)
    if (action === 'prepare') {
      expect(route.request().postDataJSON().url).toContain(`${origin}/__panda/seg/test-token?`)
      return route.fulfill({ json: { id: 'airplay', url: relay } })
    }
    expect(route.request().postDataJSON()).toEqual({ id: 'airplay' })
    return route.fulfill({ json: {} })
  })
  await openInlinePlayer(page, origin)
  const app = page.locator('.app')
  const video = page.locator('.player__video')
  const cast = page.getByRole('button', { name: extra.cast, exact: true })
  const label = cast.getByText(extra.cast, { exact: true })
  await expect(app).toHaveAttribute('data-form-factor', 'tablet')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 15000 }).toBeGreaterThanOrEqual(2)
  await expect(cast).toBeEnabled()
  await expect(label).toBeVisible()
  const local = await video.getAttribute('src')
  const playingAt = await video.evaluate((v: HTMLVideoElement) => v.currentTime)
  await cast.click()
  const picker = page.getByRole('button', { name: extra.castAirPlay })
  await expect(picker).toBeEnabled()
  expect(await video.getAttribute('src')).toBe(local)
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(playingAt + 0.3)
  await expect(page.locator('.player__remote')).toHaveCount(0)
  await page.setViewportSize({ width: 768, height: 1024 })
  await expect(app).toHaveAttribute('data-form-factor', 'tablet')
  await picker.click()
  await expect(cast).toHaveAttribute('data-active', '')
  await expect(label).toBeVisible()
  await page.setViewportSize({ width: 1024, height: 768 })
  await expect(cast).toHaveAttribute('data-active', '')
  await expect(video).toHaveAttribute('src', relay)
  await expect(page.locator('.cast-dialog')).toBeHidden()
  const remote = page.locator('.player__remote')
  await expect(remote).toBeVisible()
  await expect(page.locator('.player__bottom')).toBeHidden()
  await remote.getByRole('button', { name: '暂停', exact: true }).tap()
  await expect(video).toHaveJSProperty('paused', true)
  await remote.locator('.slider__track').tap()
  await expect(remote.locator('time').first()).toHaveText('00:15')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(15, 1)
  await remote.getByRole('button', { name: '快退 10 秒' }).tap()
  await expect(remote.locator('time').first()).toHaveText('00:05')
  await expect(video).toHaveJSProperty('seeking', false)
  await video.evaluate((v: HTMLVideoElement) => {
    Reflect.set(v, 'webkitCurrentPlaybackTargetIsWireless', false)
    v.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'))
  })
  await expect(video).toHaveAttribute('src', /\/__panda\/seg\/test-token\?/)
  await expect(remote).toHaveCount(0)
  await expect(page.locator('.player__bottom')).toBeVisible()
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(5, 1)
  await expect(video).toHaveJSProperty('paused', true)
  await expect.poll(() => actions.join(',')).toBe('prepare,stop')
})

const expectSettingsReady = (page: Page) => expect(page.locator('.app[data-form-factor="phone"] .page__title')).toHaveText('设置')

const openSettings = async (page: Page) => {
  await page.goto(origin + '/#/settings')
  await expectSettingsReady(page)
}

test('focused settings controls and nested Back work on WebViews without WeakRef', async ({ page }) => {
  await mobileFixture(page, 'android')
  await page.setViewportSize({ width: 320, height: 685 })
  await page.addInitScript(() => { Reflect.deleteProperty(window, 'WeakRef') })
  await openSettings(page)
  const manage = page.getByRole('button', { name: extra.routeManage, exact: true })
  const dialog = page.getByRole('dialog', { name: extra.routeManageTitle })
  const back = async () => expect(await page.evaluate(() => window.__pandaHandleBack?.())).toBe('handled')
  for (let i = 0; i < 2; i++) {
    // The focus manager records an active trigger, but skips the document body.
    await manage.focus()
    await manage.press('Enter')
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: extra.customRouteAdd, exact: true }).tap()
    await expect(page.locator('.route-settings__add')).toBeVisible()
    await back()
    await expect(dialog).toBeVisible()
    await back()
    await expect(page.locator('.route-settings__dialog')).toHaveCount(0)
  }
  const quality = page.locator('.settings .select').first()
  await quality.tap()
  const menu = page.getByRole('menu')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitemradio', { checked: true })).toBeFocused()
  await page.setViewportSize({ width: 685, height: 320 })
  await expect(menu).toBeInViewport({ ratio: 0.99 })
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await expect(quality).toHaveText('480P')
  await page.setViewportSize({ width: 320, height: 685 })
  await quality.tap()
  await expect(menu.getByRole('menuitemradio', { name: '480P' })).toHaveAttribute('aria-checked', 'true')
  await back()
  await expect(menu).toBeHidden()
  await expect(quality).toBeFocused()
  const clear = page.getByRole('button', { name: '清空观看历史' })
  await clear.focus()
  await clear.press('Enter')
  await expect(page.locator('.dialog')).toBeVisible()
  await back()
  await expect(page.locator('.dialog')).toHaveCount(0)
  await expectSettingsReady(page)
})

test('a new install reads the bundled source manifest during a CDN outage', async ({ page, browserName }) => {
  const { failures, files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  failures.sourceManifest = true
  const bundled = JSON.parse(readFileSync(join('dist-mobile', 'resources', 'play-sources.json'), 'utf8')) as {
    sources: { enabled: boolean; name: string }[]
  }
  await openSettings(page)
  const names = await page.evaluate(() => window.panda.routes.builtInSources())
  expect(names).toEqual(bundled.sources.filter(source => source.enabled).map(source => source.name))
  expect(files.has('default-sources-v1')).toBe(false)
})

test('mobile can play a custom source on first launch with the default manifest unavailable', async ({ page, browserName }) => {
  const { failures, files, requests, customCatalogue } = await mobileFixture(page, 'android')
  failures.sourceManifest = true
  failures.bundledManifest = true
  await openSettings(page)
  const names = () => page.evaluate(() => window.panda.routes.builtInSources())
  await expect(names()).rejects.toThrow(extra.defaultSourcesUnavailable)
  expect(files.has('default-sources-v1')).toBe(false)

  await page.evaluate(async () => {
    const routes = window.panda.routes
    const snapshot = await routes.add!('自定义测试线路', 'https://custom.catalog.example.org/repo.json')
    await routes.setEnabled(snapshot.routes[0]!.id, true)
  })
  const playback = () => page.evaluate(id => window.panda.data.playback(id, 1), work)
  customCatalogue.empty = true
  await expect(playback()).rejects.toThrow(extra.defaultSourcesUnavailable)

  customCatalogue.empty = false
  await page.evaluate(() => window.panda.routes.setEnabled(null, false))
  const defaultRequests = requests.filter(host => host === 'cdn.jsdelivr.net').length
  expect(await playback()).toMatchObject({ format: 'hls', builtIn: false })
  expect(requests.filter(host => host === 'cdn.jsdelivr.net')).toHaveLength(defaultRequests)

  failures.sourceManifest = false
  await page.reload()
  await expectSettingsReady(page)
  expect(await names()).toEqual(['a', 'b', 'c'])
  expect(files.has('default-sources-v1')).toBe(true)
  failures.sourceManifest = true
  await page.reload()
  await expectSettingsReady(page)
  expect(await names()).toEqual(['a', 'b', 'c'])
})

test('mobile plays an imported episode during the download and can retry an incomplete catalogue', async ({ page, browserName }) => {
  const host = await videoHost()
  const origin = host.origin
  page.once('close', host.close)
  const { sources, failures } = await mobileFixture(page, 'android', origin)
  failures.bundledManifest = true
  await page.route(`${origin}/__panda/seg/test-token?*`, route => route.continue())
  const customApi = 'https://series.catalog.example.org/vod'
  const download = gate()
  let outage = true
  let downloads = 0
  await page.route(origin + '/__panda/fetch', async route => {
    const upstream = new URL(route.request().postDataJSON().url)
    if (upstream.hostname === 'cdn.jsdelivr.net' && upstream.pathname.endsWith('/play-sources.json')) {
      if (++downloads === 1) await download.wait
      return outage ? route.fulfill({ status: 503 }) : route.fallback()
    }
    if (upstream.hostname.endsWith('douban.com') && upstream.pathname.endsWith('/1001')) {
      return route.fulfill({ json: { id: '1001', type: 'tv', title: '回归剧集', year: '2023' } })
    }
    const api = upstream.origin + upstream.pathname
    const builtIn = sources.some(source => source.api === api)
    if (builtIn || customApi === api) {
      const episodes = ['第1集$https://media.example.org/1.mp4']
      if (builtIn) episodes.push('第2集$https://media.example.org/2.mp4')
      return route.fulfill({ json: { list: [{ vod_id: 1, vod_name: '回归剧集', vod_year: '2023',
        type_name: '电视剧', vod_play_from: 'mp4', vod_play_url: episodes.join('#') }] } })
    }
    return route.fallback()
  })
  await page.goto(origin + '/#/settings')
  await expectSettingsReady(page)
  await page.evaluate(async api => {
    const { routes } = await window.panda.routes.add!('Series', JSON.stringify({ sites: [{ name: 'Series', type: 1, api }] }))
    await window.panda.routes.setEnabled(routes[0]!.id, true)
  }, customApi)

  let early: boolean | undefined
  const first = page.evaluate(id => window.panda.data.playback(id, 1), work).then(result => { early = result.builtIn })
  try {
    await Promise.all([expect.poll(() => early, { timeout: 4_000 }).toBe(false), first])
    expect(downloads).toBe(1)
  } finally { download.open() }

  const availability = () => page.evaluate(id => window.panda.data.availability(id, 2), work)
  await expect(availability()).rejects.toThrow(extra.defaultSourcesUnavailable)
  await expect(page.evaluate(id => window.panda.data.sources(id, 2), work)).rejects.toThrow(extra.defaultSourcesUnavailable)
  await page.evaluate(id => { location.hash = '#/play/' + id + '/2' }, work)
  const error = page.locator('.player__error')
  await expect(error.getByText(extra.defaultSourcesUnavailable, { exact: true })).toBeVisible()

  outage = false
  await expect.poll(() => availability().catch(() => null), { timeout: 12_000, intervals: [500] }).toMatchObject({ episodes: 2 })
  await error.getByRole('button', { name: '重试' }).click()
  const video = page.locator('video')
  await expect(video).toHaveAttribute('src', new RegExp(Buffer.from('https://media.example.org/2.mp4').toString('base64url')), { timeout: 12_000 })
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState), { timeout: 12_000 }).toBeGreaterThan(0)
  expect(downloads).toBe(2)
})

test('mobile keeps imported HLS filtering independent of the default manifest', async ({ page, browserName }) => {
  const { sources, playlist } = await mobileFixture(page, 'android')
  const customApi = 'https://custom-hls.catalog.example.org/vod'
  const media = 'https://media.example.org/episode.m3u8'
  playlist.manifests.set(media, ['#EXTM3U', '#EXT-X-TARGETDURATION:10',
    ...Array.from({ length: 10 }, (_, i) => `#EXTINF:10,\ncore/${i}.ts`),
    '#EXT-X-DISCONTINUITY', '#EXTINF:10,', 'other/end.ts', '#EXT-X-ENDLIST'].join('\n'))
  await page.route(origin + '/__panda/fetch', route => {
    const upstream = new URL(route.request().postDataJSON().url)
    if (upstream.hostname === 'cdn.jsdelivr.net' && upstream.pathname.endsWith('/play-sources.json')) {
      return route.fulfill({ json: { version: bundledRules.version + 2, verifiedAt: '2026-12-09', maxDropRatio: 0.15, foreignBlockMaxSeconds: 0, sources: sources.slice(0, 1) } })
    }
    if ([customApi, sources[0]!.api].includes(upstream.origin + upstream.pathname)) {
      return route.fulfill({ json: { list: [{ vod_id: 1, vod_name: '回归影片', vod_year: '2023',
        type_name: '电影', vod_play_from: 'fixture', vod_play_url: '正片$' + media }] } })
    }
    return route.fallback()
  })
  await openSettings(page)
  const importedKey = await page.evaluate(async ({ id, api }) => {
    const { routes } = await window.panda.routes.add!('HLS', JSON.stringify({ sites: [{ name: 'HLS', type: 1, api }] }))
    await window.panda.routes.setEnabled(routes[0]!.id, true)
    return (await window.panda.data.sources(id, 1)).list.find(source => source.name === 'HLS')!.key
  }, { id: work, api: customApi })
  const manifest = (from: string) => page.evaluate(async ({ id, from }) => {
    const playback = await window.panda.data.playbackFrom(id, 1, from)
    return { seconds: playback.duration, text: await (await fetch(playback.url)).text() }
  }, { id: work, from })
  const mixed = await manifest(importedKey)
  expect(mixed.seconds).toBe(100)
  expect(mixed.text.match(/^#EXTINF:/gm)).toHaveLength(10)
  expect((await manifest('a')).seconds).toBe(110)
  await page.evaluate(() => window.panda.routes.setEnabled(null, false))
  expect(await manifest(importedKey)).toEqual(mixed)
})

test('mobile DRPY switches from a local JS file to a remote JS address without pasting rules', async ({ page }) => {
  const { files } = await mobileFixture(page, 'android')
  await openSettings(page)
  await page.getByRole('button', { name: extra.routeManage, exact: true }).click()
  const settings = page.getByRole('dialog', { name: extra.routeManageTitle })
  await settings.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  const form = page.getByRole('dialog', { name: extra.customRouteAddTitle })
  const tab = form.getByRole('tab', { name: extra.customRouteAddDrpy, exact: true })
  await tab.click()
  await expect(tab).toHaveCSS('color', await form.locator('.dialog__title').evaluate(title => getComputedStyle(title).color))
  await expect(form.locator('.drpy-upload__primary, textarea')).toHaveCount(0)
  const address = form.getByRole('textbox', { name: extra.drpyRemoteInput, exact: true })
  await expect(address).toHaveAttribute('placeholder', '或输入远程 JS 地址')
  const submit = form.getByRole('button', { name: extra.customRouteAdd, exact: true })
  await expect(address).toHaveAttribute('type', 'url')
  await expect(submit).toBeDisabled()
  await address.fill('{"sites":[]}')
  await expect(submit).toBeDisabled()
  await address.fill('https://custom.catalog.example.org/old.json')
  const picker = form.locator('input[type=file]')
  await expect(picker).toHaveAttribute('accept', /^\.js,/)
  await picker.setInputFiles({ name: 'old.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(drpyRules)) })
  await expect(form.getByRole('alert')).toHaveText(extra.drpyFileType)
  await expect(submit).toBeDisabled()
  await picker.setInputFiles({ name: 'renamed.js', mimeType: 'text/javascript', buffer: Buffer.from(JSON.stringify(drpyRules)) })
  await expect(form.getByRole('alert')).toHaveText(extra.drpyScriptFormat)
  await expect(submit).toBeDisabled()
  const fileName = 'local-'.repeat(16) + 'example.JS'
  await picker.setInputFiles({
    name: fileName, mimeType: 'application/javascript', buffer: Buffer.from(drpyRules.sites[0].ext.script),
  })
  await expect(form.getByText(fileName, { exact: true })).toBeVisible()
  await expect(address).toHaveValue('')
  expect(await form.locator('.route-settings__body').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  const url = 'https://custom.catalog.example.org/drpy.js'
  await address.fill(url)
  await expect(form.getByText(fileName, { exact: true })).toHaveCount(0)
  await expect(address).toHaveCSS('outline-color', await address.evaluate(el => getComputedStyle(el).color))
  await submit.click()
  await expect(settings.getByText('远程测试线路', { exact: true })).toBeVisible()
  expect(JSON.parse(files.get('drpy-routes')!).groups).toMatchObject([{ name: '远程测试线路', kind: 'remote', url }])
})

test('tablets import the 厂长资源 DRPY script from the file picker', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 820, height: 1180 })
  const android = browserName === 'chromium'
  await mobileFixture(page, android ? 'android' : 'ipados')
  await page.goto(origin + '/#/settings')
  await expect(page.locator('.app')).toHaveAttribute('data-form-factor', 'tablet')
  await page.getByRole('button', { name: extra.routeManage, exact: true }).click()
  const settings = page.getByRole('dialog', { name: extra.routeManageTitle })
  await settings.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  const form = page.getByRole('dialog', { name: android ? extra.customRouteAddTitle : extra.drpyUploadSubmit })
  if (android) await form.getByRole('tab', { name: extra.customRouteAddDrpy, exact: true }).click()
  await form.locator('input[type=file]').setInputFiles('resources/drpy/changzhang.js')
  await expect(form.getByText('changzhang.js', { exact: true })).toBeVisible()
  await form.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  await settings.getByRole('button', { name: fmt(extra.customRouteViewNamed, { name: 'changzhang' }), exact: true }).click()
  await expect(page.locator('.drpy-site')).toContainText('厂长资源')
})

test('mobile imports a TVBox repository together with a CMS portal and opens the XML source', async ({ page, browserName }) => {
  const { files, playlist } = await mobileFixture(page, 'android')
  const input = 'https://custom.catalog.example.org/repo.json\nportal.example.org'
  await openSettings(page)
  await page.getByRole('button', { name: extra.routeManage, exact: true }).click()
  const settings = page.getByRole('dialog', { name: extra.routeManageTitle })
  await settings.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  const form = page.getByRole('dialog', { name: extra.customRouteAddTitle })
  await expect(form.getByRole('tab')).toHaveText(['常规线路', 'DRPY 线路'])
  await form.getByRole('tab', { name: 'DRPY 线路', exact: true }).click()
  await expect(form.getByRole('button', { name: extra.drpyUploadFile, exact: true })).toBeVisible()
  await expect(form.getByRole('button', { name: extra.customRouteAdd, exact: true })).toBeDisabled()
  await form.getByRole('tab', { name: '常规线路', exact: true }).click()
  await form.getByLabel(extra.customRouteName).fill('混合线路')
  await form.getByLabel(extra.customRouteConfig).fill(input)
  await form.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  await settings.getByRole('button', { name: '启用「混合线路」' }).click()
  await expect(settings.getByRole('button', { name: '禁用「混合线路」' })).toBeVisible()
  await settings.getByRole('button', { name: '禁用「内置第三方片源」' }).click()
  await expect(settings.getByRole('button', { name: '启用「内置第三方片源」' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: extra.routeManage, exact: true })).toBeVisible()
  const { list } = await page.evaluate(id => window.panda.data.sources(id, 1), work)
  expect(list.map(row => row.name).sort()).toEqual(['xml.example.org', '仓库 HTTP 片源'])
  const source = list.find(row => row.name === 'xml.example.org')!
  const playback = await page.evaluate(({ id, key }) => window.panda.data.playbackFrom(id, 1, key), { id: work, key: source.key })
  expect(playback).toMatchObject({ sourceKey: source.key, format: 'hls' })
  const segment = new URL(playlist.contents.split('\n').find(line => line.startsWith(origin))!)
  expect(Buffer.from(segment.searchParams.get('u')!, 'base64url').toString('utf8')).toBe('https://xml.example.org/video.ts')
  expect(segment.searchParams.get('public')).toBe('1')
  expect(JSON.parse(files.get('custom-routes')!)).toMatchObject({ routes: [{ configText: input, enabled: true }] })
})

test('mobile startup skips sources that return a catalogue and playlist but cannot deliver media', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const probed: string[] = []
  await page.route(origin + '/__panda/seg/test-token?*', route => {
    const url = new URL(route.request().url())
    const media = new URL(Buffer.from(url.searchParams.get('u')!, 'base64url').toString())
    probed.push(media.pathname)
    return media.pathname === '/c.mp4'
      ? route.fulfill({ body: castVideo, contentType: 'video/mp4' })
      : route.fulfill({ status: 503, body: 'Unavailable' })
  })
  await openSettings(page)
  const chosen = await page.evaluate(id => window.panda.data.playback(id, 1), work)
  expect(chosen.sourceKey).toBe('c')
  expect(probed).toEqual(expect.arrayContaining(['/a.mp4', '/c.mp4']))
})

test('mobile startup keeps trying after six failed lines and reuses the successful probe', async ({ page, browserName }) => {
  const { sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  sources.splice(0, sources.length, ...Array.from({ length: 7 }, (_, i) => {
    const key = 's' + (i + 1)
    return { key, name: key, api: 'https://' + key + '.fixture.example.org/vod', enabled: true,
      priority: i + 1, adPaths: [], fingerprints: [] }
  }))
  const probes: string[] = []
  await page.route('**/__panda/seg/**', route => {
    const url = new URL(route.request().url())
    const upstream = new URL(Buffer.from(url.searchParams.get('u')!, 'base64url').toString())
    probes.push(upstream.pathname)
    return upstream.pathname === '/s7.mp4'
      ? route.fulfill({ body: castVideo, contentType: 'video/mp4' })
      : route.fulfill({ status: 503 })
  })
  await openSettings(page)
  const result = await page.evaluate(async id => {
    const { list } = await window.panda.data.sources(id, 1)
    const results = await Promise.all([window.panda.data.playback(id, 1), window.panda.data.playback(id, 1)])
    const reused = await window.panda.data.playback(id, 1)
    return { count: list.length, keys: [...results, reused].map(playback => playback.sourceKey) }
  }, work)
  expect(result).toEqual({ count: 7, keys: ['s7', 's7', 's7'] })
  expect(probes).toHaveLength(7)
})

test('a slow default catalogue cannot block playback or change the requested episode', async ({ page, browserName }) => {
  const { sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  sources.pop()
  const slow = gate()
  const entered = gate()
  await page.route(origin + '/__panda/fetch', async route => {
    const url = new URL((route.request().postDataJSON() as { url: string }).url)
    if (url.pathname.endsWith('/1001')) {
      return route.fulfill({ json: { id: '1001', title: '回归影片', type: 'tv', year: '2023', episodes_count: 3 } })
    }
    if (url.hostname.endsWith('.fixture.example.org') && url.pathname === '/vod') {
      const key = url.hostname[0]
      const numbers = key === 'b' ? ['第3集上', '第2集', '第1集'] : ['第1集', '第2集', '第3集']
      if (key === 'a') { entered.open(); await slow.wait }
      const entries = numbers.map(name => name + '$https://media.fixture.example.org/' + key + name[1] + '.mp4')
      return route.fulfill({ json: { list: [{ vod_id: '1', vod_name: '回归影片', vod_year: '2023',
        type_name: '电视剧', vod_play_from: 'fixture', vod_play_url: entries.join('#') }] } })
    }
    return route.fallback()
  })
  await openSettings(page)
  let url: string | undefined
  const pending = page.evaluate(id => window.panda.data.playback(id, 1), work)
    .then(result => {
      url = Buffer.from(new URL(result.url).searchParams.get('u')!, 'base64url').toString()
    })
  try {
    await entered.wait
    await expect.poll(() => url, { timeout: 5_000 }).toBe('https://media.fixture.example.org/b1.mp4')
  } finally { slow.open(); await pending }
})

test('mobile shows verified episodes while built-in DRPY loads, starts it and switches back while paused', async ({ page, browserName }) => {
  await checkBuiltinDrpySwitch(page, browserName === 'webkit' ? 'ios' : 'android')
})

test('iPad switches to an extensionless DRPY MP4 and preserves the paused position', async ({ page, browserName }) => {
  test.skip(browserName !== 'webkit', 'iPadOS WebKit')
  await page.setViewportSize({ width: 1024, height: 768 })
  await checkBuiltinDrpySwitch(page, 'ipados')
})

async function checkBuiltinDrpySwitch(page: Page, platform: 'android' | 'ios' | 'ipados') {
  const host = await videoHost()
  page.once('close', host.close)
  const { files, sources } = await mobileFixture(page, platform, host.origin)
  sources.splice(1)
  const user = initialUserState()
  user.settings.muted = true
  files.set(primary, JSON.stringify(user))
  const title = gate()
  const media: string[] = []
  const formats = new Set<string | null>()
  let linesRequested = false
  await page.route(host.origin + '/__panda/seg/test-token?*', route => {
    const params = new URL(route.request().url()).searchParams
    media.push(Buffer.from(params.get('u')!, 'base64url').toString())
    formats.add(params.get('format'))
    return route.continue()
  })
  await page.route(host.origin + '/__panda/fetch', async route => {
    const upstream = new URL(route.request().postDataJSON().url)
    if (upstream.pathname.endsWith('/1001')) return route.fulfill({ json: {
      id: '1001', type: 'tv', title: '回归剧集', year: '2023', episodes_count: 4,
    } })
    if (upstream.hostname === 'a.fixture.example.org') return route.fulfill({ json: { list: [{
      vod_id: '1', vod_name: '回归剧集', vod_year: '2023', type_name: '电视剧', vod_play_from: 'fixture',
      vod_play_url: '第1集$https://media.fixture.example.org/1.mp4#第2集$https://media.fixture.example.org/2.mp4',
    }] } })
    if (upstream.hostname !== 'www.ikanpp.com') return route.fallback()
    if (upstream.pathname === '/search') return route.fulfill({ body: '<a href="/title/ik1001"><img alt="回归剧集"></a>' })
    if (upstream.pathname === '/title/ik1001') {
      await title.wait
      return route.fulfill({ body: '<h1>回归剧集</h1><title>回归剧集 (2023)</title>' })
    }
    if (upstream.pathname === '/api/lines') {
      linesRequested = true
      return route.fulfill({ json: { lines: [{ sourceId: 'official:s', sourceName: '4K极速',
        episodes: [1, 2, 3].map(number => ({ name: '第' + number + '集', url: '/api/play?line=official%3As&exact=1&ep=' + number })),
      }] } })
    }
    if (upstream.pathname === '/__fortress/play-session') return route.fulfill({
      headers: { 'x-upstream-headers': JSON.stringify({ 'set-cookie': 'play_session=fixture; Path=/' }) }, json: { ok: true },
    })
    if (upstream.pathname === '/api/play') return route.fulfill({ json: {
      url: 'https://media.fixture.example.org/official-' + upstream.searchParams.get('ep'), kind: 'mp4', line: 'official:s',
    } })
    return route.fallback()
  })
  const strip = page.getByRole('link', { name: /^第\d+集$/ })
  try {
    await page.goto(host.origin + '/#/detail/' + work)
    await expect(strip).toHaveCount(2)
    await expect.poll(() => linesRequested).toBe(true)
    expect(media).toEqual([])
  } finally { title.open() }
  await expect(strip).toHaveCount(3)
  const video = page.locator('.player__video')
  await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.readyState)).toBeGreaterThanOrEqual(2)
  // This short fixture can already be inside the next-episode preload window on WebKit.
  expect(media[0]).toBe('https://media.fixture.example.org/official-1')
  const startup = media.filter(url => url !== 'https://media.fixture.example.org/official-2')
  expect([...new Set(startup)]).toEqual(['https://media.fixture.example.org/official-1'])
  expect([...formats]).toEqual([platform === 'android' ? null : 'mp4'])
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.5)
  await page.locator('.player__play').tap()
  await expect(video).toHaveJSProperty('paused', true)
  const position = await video.evaluate((v: HTMLVideoElement) => v.currentTime)
  const lines = await page.evaluate(id => window.panda.data.sources(id, 1), work)
  const official = lines.list.find(line => line.name.includes('爱看'))!
  expect(lines.current).toBe(official.key)
  for (const target of [lines.list.find(line => line.key === 'a')!, official]) {
    await page.getByRole('button', { name: extra.line, exact: true }).tap()
    await page.getByRole('menuitemradio', { name: target.name, exact: true }).tap()
    await expect.poll(() => page.evaluate(async key => (await window.panda.sources.metrics()).events.some(event =>
      event.stage === 'switch' && event.outcome === 'ready' && event.sourceKey === key), target.key), { timeout: 15000 }).toBe(true)
    expect(await page.evaluate(async id => (await window.panda.data.sources(id, 1)).current, work)).toBe(target.key)
    await expect(video).toHaveJSProperty('paused', true)
    expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(position, 1)
  }
  await page.getByRole('button', { name: extra.line, exact: true }).tap()
  await page.getByRole('menuitemradio', { name: 'a', exact: true }).tap()
  await expect.poll(() => page.evaluate(async id => (await window.panda.data.sources(id, 1)).current, work)).toBe('a')
  await strip.nth(1).tap()
  await expect.poll(() => page.evaluate(async id => (await window.panda.data.sources(id, 2)).current, work)).toBe('a')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.3)
  await strip.nth(2).tap()
  await expect(page.locator('.player__error')).toContainText(extra.manualLineFailed)
  expect(media.some(url => url.endsWith('official-3'))).toBe(false)
  await page.getByRole('button', { name: extra.chooseLine, exact: true }).tap()
  await page.getByRole('menuitemradio', { name: extra.automaticLine, exact: true }).tap()
  await expect.poll(() => page.evaluate(async id => (await window.panda.data.sources(id, 3)).current, work)).toBe(official.key)
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.3)
}

test('mobile late catalogue responses extend the line menu and preserve the inline player', async ({ page, browserName }) => {
  const host = await videoHost()
  page.once('close', host.close)
  const base = host.origin
  await mobileFixture(page, 'android', base)
  await page.route(`${base}/__panda/seg/*`, route => route.continue())
  const late = gate()
  const slow = gate()
  await page.route(base + '/__panda/fetch', async route => {
    const url = new URL((route.request().postDataJSON() as { url: string }).url)
    if (url.pathname.endsWith('/1001')) return route.fulfill({ json: {
      id: '1001', title: '回归影片', type: 'tv', year: '2023', episodes_count: 3,
    } })
    if (!url.hostname.endsWith('.catalogue.example.org')) return route.fallback()
    const name = url.hostname.split('.')[0]
    if (name === 'late') await late.wait
    if (name === 'slow') { await slow.wait; return route.fulfill({ json: { list: [] } }) }
    return route.fulfill({ json: { list: [{
      vod_id: name, vod_name: '回归影片', vod_year: '2023', type_name: name === 'late' ? '电视剧' : '古装',
      vod_play_from: 'main', vod_play_url: Array.from({ length: 3 }, (_, i) =>
        `${name === 'early' ? '[1.7GB]Show.S01E0' + (i + 1) + '.mp4【4K】' : '第' + (i + 1) + '集'}$https://media.fixture.example.org/${name}${i + 1}.mp4`).join('#'),
    }] } })
  })
  await page.goto(base + '/#/settings')
  await expect(page.locator('.settings__body')).toBeVisible()
  await page.evaluate(async () => {
    const config = JSON.stringify({ sites: ['early', 'late', 'slow'].map(name => ({
      key: name, name, type: 1, api: `https://${name}.catalogue.example.org/api.php/provide/vod/`,
    })) })
    const { routes: [route] } = await window.panda.routes.add!('目录合并', config)
    await window.panda.routes.setEnabled(route.id, true)
    await window.panda.routes.setEnabled(null, false)
  })
  try {
    await openInlinePlayer(page, base)
    const video = page.locator('video')
    await video.evaluate(v => Reflect.set(v, 'catalogueNode', true))
    const before = await page.evaluate(id => window.panda.data.sources(id, 1), work)
    expect(before.list.map(source => source.name)).toEqual(['early'])
    // Release the network response before its production catalogue deadline.
    // WebKit's media preparation can outlast that deadline on a busy runner.
    late.open()
    await expect.poll(() => page.evaluate(async id => (await window.panda.data.sources(id, 1)).list.map(source => source.name).sort(), work),
      { timeout: 3_000 }).toEqual(['early', 'late'])
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.5)
    await video.evaluate((v: HTMLVideoElement) => v.pause())
    const position = await video.evaluate((v: HTMLVideoElement) => v.currentTime)
    await page.getByRole('button', { name: extra.line, exact: true }).click()
    await expect(page.getByRole('menuitemradio', { name: 'late', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    expect(await page.evaluate(async id => (await window.panda.data.sources(id, 1)).current, work)).toBe(before.current)
    expect(await video.evaluate(v => Reflect.get(v, 'catalogueNode'))).toBe(true)
    await expect(video).toHaveJSProperty('paused', true)
    expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(position, 1)
  } finally { late.open(); slow.open() }
})

test('Android plugin settings show a plain cloud management button and isolate provider login states', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android native login protocol')
  const { files } = await mobileFixture(page, 'android')
  const accounts = new Set<string>()
  const actions: string[] = []
  let approved = false
  let shareCloud = false
  const providerName = (id: string) => id === 'quark' ? '夸克网盘' : id === 'baidu' ? '百度网盘' : id
  await page.route(origin + '/__panda/spider/*', async route => {
    const operation = new URL(route.request().url()).pathname.split('/').at(-1)!
    const payload = route.request().postDataJSON() as { scope: string; scopes: string[]; provider: string; spec: unknown; shareCloud: boolean }
    if (operation === 'review') return route.fulfill({ json: { scope: payload.scope, spec: payload.spec, sha256: 'a'.repeat(64), approved, shareCloud } })
    if (operation === 'approve') {
      shareCloud = payload.shareCloud
      approved = true
      return route.fulfill({ json: {} })
    }
    if (operation === 'configure') return route.fulfill({ json: {} })
    if (operation === 'cloud-state') return route.fulfill({ json: { states: Object.fromEntries(payload.scopes.map(scope => [scope,
      CLOUD_DRIVE_PROVIDERS.map(provider => ({ provider, name: providerName(provider), loggedIn: accounts.has(provider), supported: provider !== 'alipan', browserLogin: true, credentialKind: 'Cookie' })),
    ])) } })
    if (operation.startsWith('cloud-')) {
      expect(approved).toBe(true)
      actions.push(operation + ':' + payload.provider)
      if (operation === 'cloud-save') accounts.add(payload.provider)
      if (operation === 'cloud-logout') accounts.delete(payload.provider)
      return route.fulfill({ json: {} })
    }
    return route.fulfill({ status: 400, json: { error: 'Unexpected native operation' } })
  })
  await openSettings(page)
  await page.evaluate(async () => {
    await window.panda.routes.add!('网盘仓库', JSON.stringify({ spider: 'https://box.example.org/plugin.jar', sites: [
      { key: 'cloud', name: '木偶网盘', type: 3, api: 'csp_AiNewMuOuGuard' },
      { key: 'config', name: '配置中心', type: 3, api: 'csp_PanConfigGuard', searchable: 0 },
    ] }))
  })
  await page.reload()
  await page.getByRole('button', { name: extra.routeManage, exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: '查看「网盘仓库」', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: extra.tvBoxPlugins, exact: true }).click()
  const plugins = page.getByRole('dialog', { name: extra.tvBoxPlugins })
  await expect(plugins.getByText(extra.tvBoxPluginStatus + extra.tvBoxPending, { exact: true })).toBeVisible()
  await expect(plugins.getByLabel(extra.tvBoxPluginSource)).toHaveValue('https://box.example.org/plugin.jar')
  await expect(plugins.getByLabel(extra.tvBoxFingerprint)).toHaveValue('a'.repeat(64))
  await plugins.getByRole('button', { name: extra.tvBoxApprove, exact: true }).click()
  await expect(plugins.getByText(extra.tvBoxPluginStatus + extra.tvBoxApproved, { exact: true })).toBeVisible()
  expect(shareCloud).toBe(false)
  await plugins.getByRole('button', { name: extra.tvBoxAllowCloud, exact: true }).click()
  await expect(plugins.getByRole('button', { name: extra.tvBoxRevokeCloud })).toBeVisible()
  expect(shareCloud).toBe(true)
  const management = plugins.locator('.setrow').filter({ has: page.getByText(extra.cloudDriveLogin, { exact: true }) })
  expect((await management.textContent())?.replace(/\s/g, '')).toBe(extra.cloudDriveLogin + extra.cloudDriveManage)
  await management.getByRole('button', { name: extra.cloudDriveManage, exact: true }).click()
  const manager = page.getByRole('dialog', { name: extra.cloudDriveLogin })
  const quark = manager.locator('.cloud-drives__row').filter({ hasText: '夸克网盘' })
  const baidu = manager.locator('.cloud-drives__row').filter({ hasText: '百度网盘' })
  const alipan = manager.locator('.cloud-drives__row').filter({ hasText: 'alipan' })
  await expect(alipan.locator('.cloud-drives__status')).toHaveText(extra.cloudDriveUnsupported)
  await expect(alipan.getByRole('button', { name: 'alipan' + extra.cloudDriveLogIn, exact: true })).toBeDisabled()
  await expect(quark.locator('.cloud-drives__status')).toHaveText(extra.cloudDriveLoggedOut)
  await quark.getByRole('button', { name: '夸克网盘' + extra.cloudDriveLogIn, exact: true }).click()
  expect(actions).toContain('cloud-login:quark')
  await expect(quark.locator('.cloud-drives__status')).toHaveText(extra.cloudDriveLoggedOut)
  await quark.getByRole('button', { name: '夸克网盘' + extra.cloudDriveCredential, exact: true }).click()
  const credentials = page.getByRole('dialog', { name: '夸克网盘' + extra.cloudDriveCredential, exact: true })
  await expect(credentials.locator('textarea')).toBeVisible()
  await expect(credentials.locator('textarea')).toBeFocused()
  await credentials.locator('textarea').fill('__pus=cancelled-account')
  await credentials.getByRole('button', { name: '取消', exact: true }).click()
  await expect(credentials).toHaveCount(0)
  await expect(manager).toBeVisible()
  await expect(quark.getByRole('button', { name: '夸克网盘' + extra.cloudDriveCredential, exact: true })).toBeFocused()
  expect(actions).not.toContain('cloud-save:quark')
  await quark.getByRole('button', { name: '夸克网盘' + extra.cloudDriveCredential, exact: true }).click()
  await expect(credentials.locator('textarea')).toHaveValue('')
  expect(await page.evaluate(() => window.__pandaHandleBack!())).toBe('handled')
  await expect(credentials).toHaveCount(0)
  await expect(manager).toBeVisible()
  await quark.getByRole('button', { name: '夸克网盘' + extra.cloudDriveCredential, exact: true }).click()
  await credentials.locator('textarea').fill('__pus=fixture-account')
  await credentials.getByRole('button', { name: extra.cloudDriveSave, exact: true }).click()
  await expect(credentials).toHaveCount(0)
  await expect(quark.locator('.cloud-drives__status')).toHaveText(extra.cloudDriveLoggedIn)
  await expect(baidu.locator('.cloud-drives__status')).toHaveText(extra.cloudDriveLoggedOut)
  expect(files.get('custom-routes')).not.toContain('fixture-account')
  await quark.getByRole('button', { name: extra.cloudDriveLogOut, exact: true }).click()
  await expect(quark.locator('.cloud-drives__status')).toHaveText(extra.cloudDriveLoggedOut)
  await manager.getByRole('button', { name: '返回', exact: true }).click()
  await expect(plugins.getByText(extra.tvBoxPluginStatus + extra.tvBoxApproved, { exact: true })).toBeVisible()
  await plugins.getByRole('button', { name: extra.tvBoxRevokeCloud }).click()
  await expect(plugins.getByRole('button', { name: extra.tvBoxAllowCloud })).toBeVisible()
  expect(shareCloud).toBe(false)
})

test('iOS shows readonly built-in DRPY, uploads self-authored JS from Add and plays while built-ins are disabled', async ({ page }) => {
  const host = await videoHost()
  page.once('close', host.close)
  const base = host.origin
  const { files } = await mobileFixture(page, 'ios', base)
  const user = initialUserState()
  user.settings.muted = true
  files.set(primary, JSON.stringify(user))
  await page.route(base + '/__panda/seg/test-token?*', route => route.continue())
  const script = [
    'var rule = {',
    "  title: '苹果测试站', host: 'https://drpy.fixture.example.org',",
    "  class_name: '电影', class_url: 'movie', searchUrl: '/search?q=**',",
    "  搜索: async function(input, ctx) { return { page: 1, pagecount: 1, list: [{ vod_id: '1', vod_name: '回归影片' }] }; },",
    "  二级: async function(input, ctx) { return { vod_id: '1', vod_name: '回归影片', vod_year: '2023', type_name: '电影', vod_play_from: 'DRPY 官方', vod_play_url: '正片$entry' }; },",
    "  lazy: async function(input, ctx) { return { parse: 0, url: 'https://media.fixture.example.org/a.mp4' }; },",
    '};',
  ].join('\n')
  const builtInLine = '内置 DRPY 线路'
  await page.goto(base + '/#/settings')
  await expect(page.locator('.settings__body')).toBeVisible()
  expect(await page.evaluate(() => ({
    add: typeof window.panda.routes.add,
    plugins: typeof window.panda.routes.plugins,
    cloud: typeof window.panda.routes.cloudDrives,
    drpy: typeof window.panda.drpy.upload,
  }))).toEqual({ add: 'undefined', plugins: 'undefined', cloud: 'undefined', drpy: 'function' })
  await page.getByRole('button', { name: extra.routeManage, exact: true }).click()
  const settings = page.getByRole('dialog', { name: extra.routeManageTitle })
  await expect(settings.getByRole('button', { name: '查看「内置第三方片源」', exact: true })).toBeVisible()
  expect(extra.drpyLine).toBe(builtInLine)
  await expect(settings.getByRole('button', { name: extra.customRouteAdd, exact: true })).toBeVisible()
  const listRows = settings.locator('.route-settings__body > .setrow')
  await expect(listRows.first()).toContainText(builtInLine)
  const drpyRow = listRows.filter({ hasText: builtInLine })
  await expect(drpyRow.locator('button')).toHaveText([extra.customRouteView, extra.customRouteDisable])
  await drpyRow.getByRole('button', { name: fmt(extra.customRouteViewNamed, { name: builtInLine }), exact: true }).click()
  const drpyView = page.getByRole('dialog', { name: extra.drpyViewTitle })
  await expect(drpyView.locator('.setrow').first()).toContainText(builtInLine)
  await expect(drpyView.locator('.setrow').first()).toContainText(extra.drpyBuiltInEnabled)
  await expect(drpyView.getByText('内置 DRPY 线路仅供查看', { exact: false })).toHaveCount(0)
  await expect(drpyView.locator('.drpy-list button, .drpy-list textarea')).toHaveCount(0)
  await expect(drpyView.locator('.drpy-group')).toHaveCount(1)
  await expect(drpyView.locator('.drpy-site')).toHaveCount(1)
  const ikanGroup = drpyView.locator('.drpy-group').filter({ hasText: '爱看' })
  await expect(ikanGroup.locator('.drpy-site')).toBeVisible()
  await expect(ikanGroup.locator('.drpy-site')).toHaveText('爱看')
  expect(JSON.parse(files.get('default-drpy-v1')!).version).toBe(drpyRules.version + 1)
  await drpyView.getByRole('button', { name: '返回', exact: true }).click()
  await expect(settings).toBeVisible()

  const openAdd = () => settings.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  await openAdd()
  const addDialog = page.getByRole('dialog', { name: extra.drpyUploadSubmit })
  await expect(addDialog.getByRole('tab')).toHaveCount(0)
  await expect(addDialog.locator('textarea')).toHaveCount(0)
  await expect(addDialog.getByRole('textbox')).toHaveCount(1)
  await expect(addDialog.getByText(extra.drpyUploadIntro, { exact: true })).toHaveCount(0)
  await expect(addDialog.getByText(extra.drpyFileHint, { exact: true })).toHaveCount(0)
  const address = addDialog.getByRole('textbox', { name: extra.drpyRemoteInput, exact: true })
  await expect(address).toHaveAttribute('placeholder', extra.drpyRemoteHint)
  const uploadButton = addDialog.getByRole('button', { name: extra.drpyUploadFile, exact: true })
  await expect(uploadButton).toBeVisible()
  await expect(uploadButton).toBeEnabled()
  const uploadBox = await uploadButton.boundingBox()
  const addressBox = await address.boundingBox()
  expect(uploadBox!.y + uploadBox!.height).toBeLessThanOrEqual(addressBox!.y)
  const dialogBox = await addDialog.boundingBox()
  expect(dialogBox!.x).toBeGreaterThanOrEqual(0)
  expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(391)
  expect(await addDialog.locator('.route-settings__body').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  expect(await page.evaluate(() => window.__pandaHandleBack?.())).toBe('handled')
  await expect(settings).toBeVisible()
  await openAdd()
  await addDialog.locator('input[type=file]').setInputFiles({
    name: 'ios-drpy.js', mimeType: 'text/javascript', buffer: Buffer.from(script),
  })
  await expect(addDialog.getByText('ios-drpy.js', { exact: true })).toBeVisible()
  await expect(address).toHaveValue('')
  await addDialog.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  await expect(settings).toBeVisible()

  const userRow = settings.locator('.route-settings__body > .setrow').filter({ hasText: 'ios-drpy' })
  await expect(userRow).toBeVisible()
  await expect(userRow.locator('button')).toHaveText([extra.customRouteView, extra.customRouteDisable])
  const groupState = () => page.evaluate(async () => {
    const snapshot = await window.panda.drpy.get()
    return { enabled: snapshot.enabled, group: snapshot.groups.find(group => group.name === 'ios-drpy')?.enabled }
  })
  const disableGroup = fmt(extra.customRouteDisableNamed, { name: 'ios-drpy' })
  const enableGroup = fmt(extra.customRouteEnableNamed, { name: 'ios-drpy' })
  await userRow.getByRole('button', { name: disableGroup, exact: true }).click()
  await expect(userRow.getByRole('button', { name: enableGroup, exact: true })).toBeVisible()
  await expect.poll(groupState).toEqual({ enabled: true, group: false })
  await userRow.getByRole('button', { name: enableGroup, exact: true }).click()
  await expect(userRow.getByRole('button', { name: disableGroup, exact: true })).toBeVisible()
  await expect.poll(groupState).toEqual({ enabled: true, group: true })
  await userRow.getByRole('button', { name: fmt(extra.customRouteViewNamed, { name: 'ios-drpy' }), exact: true }).click()
  const detail = page.getByRole('dialog', { name: extra.drpyDetailTitle })
  await expect(detail.getByRole('heading', { name: 'ios-drpy', exact: true })).toBeVisible()
  await expect(detail.getByText(extra.drpyGroupEnabled, { exact: true })).toBeVisible()
  await expect(detail.locator('.drpy-site').filter({ hasText: '苹果测试站' })).toBeVisible()
  await expect(detail.getByLabel(extra.drpyConfigText)).toHaveValue(script)
  const disableSite = fmt(extra.drpyDisableSiteNamed, { name: '苹果测试站' })
  const enableSite = fmt(extra.drpyEnableSiteNamed, { name: '苹果测试站' })
  await detail.getByRole('button', { name: disableSite, exact: true }).click()
  await expect(detail.getByRole('button', { name: enableSite, exact: true })).toBeVisible()
  await detail.getByRole('button', { name: enableSite, exact: true }).click()
  await expect(detail.getByRole('button', { name: disableSite, exact: true })).toBeVisible()
  await detail.getByRole('button', { name: '返回', exact: true }).click()
  await expect(settings).toBeVisible()
  expect(files.get('drpy-routes')).toContain('苹果测试站')
  expect(files.get('custom-routes')).toBeUndefined()

  await settings.getByRole('button', { name: fmt(extra.customRouteDisableNamed, { name: builtInLine }), exact: true }).click()
  await expect(settings.getByRole('button', { name: fmt(extra.customRouteEnableNamed, { name: builtInLine }), exact: true })).toBeVisible()
  await expect.poll(groupState).toEqual({ enabled: false, group: true })
  await expect(userRow.locator('button')).toHaveText([extra.customRouteView, extra.customRouteDisable])

  await page.evaluate(() => window.panda.routes.setEnabled(null, false))
  const choices = await page.evaluate(id => window.panda.data.sources(id, 1), work)
  const names = choices.list.map(choice => choice.name)
  expect(names).toContain('苹果测试站')
  expect(names).not.toContain('爱看（官方）')
  await openInlinePlayer(page, base)
  const video = page.locator('video')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 15_000 }).toBeGreaterThan(0.5)
  await expect(page.locator('.player__error')).toBeHidden()
})

test('mobile detail keeps verified episode counts while late file directories arrive and shows completion metadata', async ({ page, browserName }) => {
  await mobileFixture(page, 'android')
  const late = gate()
  let normalCount = 1
  await page.route(origin + '/__panda/fetch', async route => {
    const url = new URL((route.request().postDataJSON() as { url: string }).url)
    if (url.pathname.endsWith('/1001')) return route.fulfill({ json: { id: '1001', title: '回归影片', type: 'tv', year: '2023', episodes_count: 50 } })
    if (!url.hostname.endsWith('.episodes.example.org')) return route.fallback()
    const key = url.hostname.split('.')[0]
    if (key === 'late') await late.wait
    return route.fulfill({ json: { list: [{ vod_id: key, vod_name: '回归影片', vod_year: '2023', type_name: '电视剧', vod_play_from: '普通',
      vod_play_url: Array.from({ length: key === 'late' ? 26 : normalCount }, (_, i) => `${key === 'late' ? 'Show.S01E' + (i + 1) + '.2160p.mp4【4K】' : '第' + (i + 1) + '集'}$https://media.example.org/${i + 1}.mp4`).join('#'),
    }] } })
  })
  await openSettings(page)
  await page.evaluate(async () => {
    const { routes: [route] } = await window.panda.routes.add!('集数核对', JSON.stringify({ sites: ['normal', 'late'].map(key => ({
      key, name: key, type: 1, api: `https://${key}.episodes.example.org/vod`,
    })) }))
    await window.panda.routes.setEnabled(route.id, true)
    await window.panda.routes.setEnabled(null, false)
  })
  try {
    await page.goto(origin + '/#/detail/' + work)
    await expect(page.getByText('1/50集', { exact: true })).toBeVisible()
    await expect(page.locator('.watch-head__meta')).toContainText('连载中')
    normalCount = 24
    await page.reload()
    await expect(page.getByText('24/50集', { exact: true })).toBeVisible()
    await expect(page.locator('.watch-head__meta')).toContainText('连载中')
    late.open()
    await expect.poll(() => page.evaluate(async id => (await window.panda.data.sources(id, 1)).list.length, work)).toBe(2)
    await expect(page.getByText('24/50集', { exact: true })).toBeVisible()
    const availability = await page.evaluate(id => window.panda.data.availability(id), work)
    expect(availability.episodes).toBe(24)
    await page.reload()
    await expect(page.getByText('24/50集', { exact: true })).toBeVisible()
    await expect(page.locator('.watch-head__meta')).toContainText('连载中')
    normalCount = 50
    await page.reload()
    await expect(page.getByText('50/50集', { exact: true })).toBeVisible()
    await expect(page.locator('.watch-head__meta')).toContainText('已完结')
  } finally { late.open() }
})

test('mobile explicit retry reloads a catalogue after its upstream recovers', async ({ page, browserName }) => {
  const host = await videoHost()
  page.once('close', host.close)
  const origin = host.origin
  const { sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', origin)
  await page.setViewportSize({ width: 320, height: 600 })
  await page.route(`${origin}/__panda/seg/test-token?*`, route => route.continue())
  sources.splice(1)
  let unavailable = true
  let catalogueReads = 0
  await page.route(origin + '/__panda/fetch', route => {
    const url = new URL((route.request().postDataJSON() as { url: string }).url)
    if (url.hostname === 'a.fixture.example.org') {
      catalogueReads++
      if (unavailable) return route.fulfill({ status: 503 })
    }
    return route.fallback()
  })
  await openInlinePlayer(page, origin)
  const error = page.locator('.player__error')
  await expect(error.getByText(extra.sourceUnavailable, { exact: true })).toBeVisible()
  await expect(page.locator('.player__bottom')).toBeHidden()
  const retry = error.getByRole('button', { name: '重试', exact: true })
  await expect(retry).toBeInViewport({ ratio: 1 })
  const before = catalogueReads
  unavailable = false
  await retry.tap()
  await expect(page.locator('.player__bottom')).toBeVisible()
  const video = page.locator('video')
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState), { timeout: 12_000 }).toBeGreaterThanOrEqual(2)
  if (await video.evaluate((element: HTMLVideoElement) => element.paused)) await page.locator('.player__bigplay').tap()
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime), { timeout: 12_000 }).toBeGreaterThan(0)
  expect(catalogueReads).toBeGreaterThan(before)
})

test('Android recovers an imported JAR line when its first native media probe fails', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android native JAR transport')
  await page.addInitScript(() => { Reflect.deleteProperty(AbortSignal, 'timeout') })
  const host = await videoHost()
  page.once('close', host.close)
  const origin = host.origin
  await mobileFixture(page, 'android', origin)
  let players = 0
  let probes = 0
  const fingerprint = 'a'.repeat(64)
  await page.route(origin + '/__panda/spider/*', route => {
    if (route.request().url().endsWith('/review')) return route.fulfill({ json: { sha256: fingerprint, approved: false } })
    if (route.request().url().endsWith('/approve')) return route.fulfill({ json: {} })
    const { call } = route.request().postDataJSON() as { call?: { action: string } }
    if (!call) return route.fulfill({ json: {} })
    const player = call.action === 'player'
    if (player) players++
    const row = { vod_id: 'native-film', vod_name: '回归影片', vod_year: '2023', type_name: '电影',
      ...(call.action === 'detail' ? { vod_play_from: 'native', vod_play_url: '正片$opaque-native-id' } : {}) }
    return route.fulfill({ json: { nativeMedia: player, text: JSON.stringify(player
      ? { url: '/__panda/spider/media/12345678-1234-1234-1234-123456789abc', type: 'mp4', parse: 0 }
      : { list: [row] }) } })
  })
  await page.route(origin + '/__panda/seg/test-token?*', route => {
    if (++probes === 1) return route.fulfill({ status: 502 })
    return route.continue()
  })
  await page.goto(origin + '/#/settings')
  await expectSettingsReady(page)
  const reviewed = await page.evaluate(async () => {
    const result = await window.panda.routes.add!('Native', JSON.stringify({ spider: 'https://box.fixture.example.org/plugin.jar',
      sites: [{ key: 'native', name: 'Native', type: 3, api: 'csp_Native' }] }))
    const id = result.routes[0]!.id
    const [plugin] = await window.panda.routes.plugins!(id)
    await window.panda.routes.approvePlugin!(id, plugin!)
    await window.panda.routes.setEnabled(id, true)
    await window.panda.routes.setEnabled(null, false)
    location.hash = '#/detail/db-1001'
    return plugin?.sha256
  })
  expect(reviewed).toBe(fingerprint)
  await expect.poll(() => page.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime), { timeout: 12_000 }).toBeGreaterThan(0)
  expect(players).toBeGreaterThan(1)
  expect(probes).toBeGreaterThan(1)
  await expect(page.locator('.player__error')).toBeHidden()
})

test('mobile startup gives a playable higher quality source time to match the requested quality', async ({ page, browserName }) => {
  const { playlist } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const media = 'https://media.fixture.example.org'
  playlist.manifests.set(media + '/b.m3u8', [
    '#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1920x1080', 'b-hd.m3u8',
  ].join('\n'))
  playlist.manifests.set(media + '/b-hd.m3u8', '#EXTM3U\n#EXT-X-TARGETDURATION:30\n#EXTINF:30,\nb-hd.mp4\n#EXT-X-ENDLIST\n')
  await page.route(origin + '/__panda/seg/test-token?*', async route => {
    const url = new URL(route.request().url())
    const upstream = new URL(Buffer.from(url.searchParams.get('u')!, 'base64url').toString())
    if (upstream.pathname === '/b-hd.mp4') await new Promise(resolve => setTimeout(resolve, 120))
    await route.fulfill({ body: castVideo, contentType: 'video/mp4' })
  })
  await openSettings(page)
  const chosen = await page.evaluate(id => window.panda.data.playback(id, 1), work)
  expect(chosen).toMatchObject({ sourceKey: 'b', quality: '1080P' })
})

test('mobile startup falls back when a successful HLS video probe has no audio playlist', async ({ page, browserName }) => {
  const { playlist } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const media = 'https://media.fixture.example.org'
  const audioRequests: string[] = []
  playlist.manifests.set(media + '/b.m3u8', [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Stereo",DEFAULT=YES,AUTOSELECT=YES,URI="missing-audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080,AUDIO="a"',
    'video/list.m3u8',
  ].join('\n'))
  playlist.manifests.set(media + '/video/list.m3u8', '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nfast.ts\n#EXT-X-ENDLIST\n')
  page.on('request', request => {
    if (request.url() !== origin + '/__panda/fetch') return
    const { url } = request.postDataJSON() as { url: string }
    if (url === media + '/missing-audio.m3u8') audioRequests.push(url)
  })
  await page.route('**/__panda/seg/**', async route => {
    const url = new URL(route.request().url())
    const upstream = new URL(Buffer.from(url.searchParams.get('u')!, 'base64url').toString())
    if (upstream.pathname === '/a.mp4') return route.fulfill({ status: 404 })
    if (upstream.pathname === '/fast.ts') return route.fulfill({ body: Buffer.alloc(1880, 0x47), contentType: 'video/mp2t' })
    if (upstream.pathname === '/c.mp4') await new Promise(resolve => setTimeout(resolve, 800))
    return route.fulfill({ body: castVideo, contentType: 'video/mp4' })
  })
  await openSettings(page)
  const chosen = await page.evaluate(id => window.panda.data.playback(id, 1), work)
  expect(chosen).toMatchObject({ sourceKey: 'c', format: 'mp4' })
  expect(audioRequests).toHaveLength(1)
})

test('relative CMS media uses the redirected response that supplied its playback fields', async ({ page, browserName }) => {
  await mobileFixture(page, 'android')
  const originApi = 'https://redirect.example.org'
  const cases = [
    { path: '/search-only', expected: 'https://search.example.org/catalog/search.mp4' },
    { path: '/metadata-detail', expected: 'https://search.example.org/catalog/search.mp4' },
    { path: '/playback-detail', expected: 'https://detail.example.org/videos/detail.mp4' },
  ]
  const details: string[] = []
  await page.route(origin + '/__panda/fetch', route => {
    const upstream = new URL((route.request().postDataJSON() as { url: string }).url)
    if (upstream.origin !== originApi) return route.fallback()
    const isDetail = upstream.searchParams.has('ids')
    if (isDetail) details.push(upstream.pathname)
    const row = { vod_id: '1', vod_name: '回归影片' }
    const playback = isDetail && upstream.pathname === '/playback-detail'
      ? { vod_play_from: 'detail', vod_play_url: '正片$detail.mp4' }
      : isDetail ? { vod_play_from: 'unused', vod_play_url: '' }
      : { vod_play_from: 'search', vod_play_url: '正片$search.mp4' }
    const metadata = isDetail || upstream.pathname === '/search-only' ? { vod_year: '2023' } : {}
    return route.fulfill({
      headers: { 'X-Upstream-Url': isDetail ? 'https://detail.example.org/videos/cms.php' : 'https://search.example.org/catalog/cms.php' },
      json: { list: [{ ...row, ...metadata, ...playback }] },
    })
  })
  await openSettings(page)
  const actual = await page.evaluate(async ({ id, api, paths }) => {
    const config = JSON.stringify({ sites: paths.map(path => ({ name: path, type: 1, api: api + path })) })
    const { routes: [route] } = await window.panda.routes.add!('重定向回归', config)
    await window.panda.routes.setEnabled(route!.id, true)
    await window.panda.routes.setEnabled(null, false)
    const { list } = await window.panda.data.sources(id, 1)
    const urls: string[] = []
    for (const path of paths) {
      const source = list.find(value => value.name === path)!
      const chosen = await window.panda.data.playbackFrom(id, 1, source.key)
      urls.push(new URL(chosen.url).searchParams.get('u')!)
    }
    return urls
  }, { id: work, api: originApi, paths: cases.map(value => value.path) })
  expect(actual.map(value => Buffer.from(value, 'base64url').toString())).toEqual(cases.map(value => value.expected))
  expect([...new Set(details)].sort()).toEqual(['/metadata-detail', '/playback-detail'])
})

test('built-in HLS preserves the chosen variant with its separate audio playlist', async ({ page, browserName }) => {
  const { playlist } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const source = 'https://media.fixture.example.org'
  playlist.manifests.set(source + '/b.m3u8', [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Stereo",DEFAULT=YES,AUTOSELECT=YES,URI="audio/list.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,AUDIO="a"',
    'video/list.m3u8',
  ].join('\n'))
  const mediaPlaylist = (segment: string) => ['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXTINF:10,', segment, '#EXT-X-ENDLIST'].join('\n')
  playlist.manifests.set(source + '/audio/list.m3u8', mediaPlaylist('segment.aac'))
  playlist.manifests.set(source + '/video/list.m3u8', mediaPlaylist('segment.ts'))

  await openSettings(page)
  const resolved = await page.evaluate(async id => {
    const playback = await window.panda.data.playbackFrom(id, 1, 'b')
    const master = await (await fetch(playback.url)).text()
    const children = [...master.matchAll(/(?:URI="|^)(http[^\s"]+)/gm)]
      .map(match => match[1]!).filter(url => url.includes('/__panda/playlist/'))
    return { master, children: await Promise.all(children.map(async url => (await fetch(url)).text())) }
  }, work)
  expect(resolved.master).toContain('AUDIO="a"')
  const upstream = resolved.children.map(body => {
    const mediaUrl = new URL(body.split('\n').find(line => line.startsWith(origin))!)
    expect(mediaUrl.searchParams.get('public')).toBe('1')
    expect(Buffer.from(mediaUrl.searchParams.get('r')!, 'base64url').toString()).toBe('https://b.fixture.example.org/')
    return Buffer.from(mediaUrl.searchParams.get('u')!, 'base64url').toString()
  })
  expect(upstream).toEqual([source + '/audio/segment.aac', source + '/video/segment.ts'])
})

test('custom HLS preserves the chosen variant with its audio and subtitle playlists', async ({ page, browserName }) => {
  await mobileFixture(page, 'android')
  await openSettings(page)
  const playlists = await page.evaluate(async id => {
    const config = JSON.stringify({ sites: [{ name: '独立音轨', type: 4, api: 'https://custom.catalog.example.org/split-vod' }] })
    const { routes } = await window.panda.routes.add!('独立音轨线路', config)
    await window.panda.routes.setEnabled(routes[0]!.id, true)
    const { list } = await window.panda.data.sources(id, 1)
    const source = list.find(source => source.name === '独立音轨')!
    const playback = await window.panda.data.playbackFrom(id, 1, source.key)
    const master = await (await fetch(playback.url)).text()
    const resources = [...master.matchAll(/(?:URI="|^)(http[^\s"]+)/gm)].map(match => match[1]!)
    return { master, children: await Promise.all(resources.map(async url => (await fetch(url)).text())) }
  }, work)
  expect(playlists.master).toContain('AUDIO="a",SUBTITLES="s"')
  expect(playlists.master).toContain('NAME="普通话, 立体声"')
  expect(playlists.master).not.toContain('GROUP-ID="other"')
  const upstream = playlists.children.map(body => {
    const mediaUrl = new URL(body.split('\n').find(line => line.startsWith(origin))!)
    expect(mediaUrl.searchParams.get('public')).toBe('1')
    expect(Buffer.from(mediaUrl.searchParams.get('r')!, 'base64url').toString()).toBe('https://player.example.org/')
    return Buffer.from(mediaUrl.searchParams.get('u')!, 'base64url').toString()
  })
  expect(upstream).toEqual([
    'https://custom.catalog.example.org/stream/audio/audio.aac',
    'https://custom.catalog.example.org/stream/captions.vtt',
    'https://custom.catalog.example.org/stream/video/video.m4s',
  ])
})

test('mobile custom routes coexist with built-in sources and keep independent settings across reload', async ({ page, browserName }) => {
  const { playlist, requests, files } = await mobileFixture(page, 'android')
  const manage = page.getByRole('button', { name: extra.routeManage, exact: true })
  await page.goto(origin + '/#/')
  await expect(manage).toHaveCount(0)
  await openSettings(page)
  await expect(page.getByText(extra.customRouteBuiltIn, { exact: true })).toHaveCount(0)
  await manage.click()
  const settings = page.getByRole('dialog', { name: extra.routeManageTitle })
  const dialog = page.getByRole('dialog', { name: extra.customRouteAddTitle })
  const detail = page.getByRole('dialog', { name: extra.customRouteDetail })
  const editor = page.getByRole('dialog', { name: extra.customRouteEditTitle })
  const inspect = (name: string) => settings.getByRole('button', { name: '查看「' + name + '」' }).click()
  const openForm = () => settings.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  const submit = () => dialog.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  const input = dialog.getByLabel(extra.customRouteConfig)
  const siteConfig = (site: string, path: string) => JSON.stringify({
    sites: [{ name: site, type: 4, api: 'https://custom.catalog.example.org/' + path }],
  })
  const addSite = async (name: string, site: string, path: string) => {
    await dialog.getByLabel(extra.customRouteName).fill(name)
    await input.fill(siteConfig(site, path))
    await submit()
    await expect(settings).toBeVisible()
    await settings.getByRole('button', { name: '启用「' + name + '」' }).click()
    await expect(settings.getByRole('button', { name: '禁用「' + name + '」' })).toBeVisible()
  }
  const sources = () => page.evaluate(id => window.panda.data.sources(id, 1), work)
  await openForm()
  await input.fill('invalid')
  await submit()
  await expect(dialog.getByRole('alert')).toHaveText(extra.customRouteFormat)
  await addSite('手机自定义', 'HTTP 回归站点', 'vod')
  await openForm()
  await addSite('备用线路', '备用站点', 'secondary-vod')
  await inspect('备用线路')
  await expect(detail.getByLabel(extra.customRouteConfig)).toHaveValue(siteConfig('备用站点', 'secondary-vod'))
  await detail.getByRole('button', { name: extra.customRouteEdit }).click()
  const replacement = siteConfig('编辑后站点', 'replacement-vod')
  await editor.getByLabel(extra.customRouteConfig).fill(replacement)
  await editor.getByRole('button', { name: extra.customRouteSave }).click()
  await expect(detail.getByLabel(extra.customRouteConfig)).toHaveValue(replacement)
  await page.reload()
  await manage.click()
  await expect(settings.getByRole('button', { name: '禁用「手机自定义」' })).toBeVisible()
  await expect(settings.getByRole('button', { name: '禁用「备用线路」' })).toBeVisible()
  await expect(settings.getByRole('button', { name: '禁用「内置第三方片源」' })).toBeVisible()
  const mixed = await sources()
  expect(mixed.list.map(entry => entry.name).sort()).toEqual(['a', 'b', 'c', 'HTTP 回归站点', '编辑后站点'].sort())
  const customKey = mixed.list.find(entry => entry.name === 'HTTP 回归站点')!.key
  expect(await page.evaluate(async ({ id, source }) => {
    const playback = await window.panda.data.playbackFrom(id, 1, source)
    return { format: playback.format, sourceKey: playback.sourceKey, body: await (await fetch(playback.url)).text() }
  }, { id: work, source: customKey })).toEqual({ format: 'hls', sourceKey: customKey, body: playlist.contents })
  expect(playlist.contents.match(/\/seg\/test-token\?.*?&public=1/g)).toHaveLength(2)
  for (const match of playlist.contents.matchAll(/http[^\s"]+/g)) {
    const media = new URL(match[0])
    const decode = (key: string) => Buffer.from(media.searchParams.get(key)!, 'base64url').toString('utf8')
    expect(decode('r')).toBe('https://player.example.org/')
    expect(decode('a')).toBe('PandaFixture/2.0')
    expect(decode('accept')).toBe('video/*')
  }

  const proposal = await page.evaluate(({ id, from }) => window.panda.data.prepareSwitch(id, 1, { quality: '1080P', from }), { id: work, from: customKey })
  await settings.getByRole('button', { name: '禁用「内置第三方片源」' }).click()
  await expect(settings.getByRole('button', { name: '启用「内置第三方片源」' })).toBeVisible()
  expect(await page.evaluate(({ id, selectionId }) => window.panda.data.acceptSwitch(id, 1, selectionId!), { id: work, selectionId: proposal.selectionId })).toBe(false)
  const callsBeforeCustomOnly = requests.length
  expect((await sources()).list.map(entry => entry.name).sort()).toEqual(['HTTP 回归站点', '编辑后站点'].sort())
  expect(requests.slice(callsBeforeCustomOnly).filter(host => host.endsWith('.fixture.example.org'))).toEqual([])
  await settings.getByRole('button', { name: '禁用「手机自定义」' }).click()
  await expect(settings.getByRole('button', { name: '启用「手机自定义」' })).toBeVisible()
  expect((await sources()).list.map(entry => entry.name)).toEqual(['编辑后站点'])
  await expect(page.evaluate(({ id, source }) => window.panda.data.playbackFrom(id, 1, source), { id: work, source: customKey })).rejects.toThrow(extra.noEpisode)
  await settings.getByRole('button', { name: '禁用「备用线路」' }).click()
  await expect(settings.getByRole('button', { name: '启用「备用线路」' })).toBeVisible()
  await page.evaluate(() => window.panda.drpy.setEnabled(false))
  await expect(page.evaluate(id => window.panda.data.playback(id, 1), work)).rejects.toThrow(extra.customRouteNoneEnabled)
  await page.evaluate(() => window.panda.drpy.setEnabled(true))
  await settings.getByRole('button', { name: '启用「内置第三方片源」' }).click()
  await expect(settings.getByRole('button', { name: '禁用「内置第三方片源」' })).toBeVisible()
  expect((await sources()).list.map(entry => entry.key).sort()).toEqual(['a', 'b', 'c'])

  await inspect('手机自定义')
  const remove = () => detail.getByRole('button', { name: extra.customRouteRemoveShort }).click()
  const deletion = page.getByRole('dialog', { name: extra.customRouteRemove })
  await remove()
  await deletion.getByRole('button', { name: '取消' }).click()
  await expect(detail.getByRole('heading', { name: '手机自定义' })).toBeVisible()
  await remove()
  await deletion.getByRole('button', { name: extra.customRouteRemoveShort }).click()
  await expect(settings).toBeVisible()
  await expect(settings.getByText('手机自定义')).toHaveCount(0)
  expect(JSON.parse(files.get('custom-routes')!)).toMatchObject({ builtInEnabled: true, routes: [{ name: '备用线路', enabled: false }] })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  await page.setViewportSize({ width: 1024, height: 768 })
  await expect(page.locator('.app')).toHaveAttribute('data-form-factor', 'tablet')
  await openForm()
  await expect(input).toBeVisible()
  await expect(input).toHaveValue('')
  await page.keyboard.press('Escape')
  await expect(settings).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  await expect(manage).toBeFocused()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1024)
})

test('iPadOS 15.3 starts the production app without newer browser APIs', async ({ page }, info) => {
  await page.setViewportSize({ width: 1024, height: 768 })
  await mobileFixture(page, 'ipados')
  await page.addInitScript(() => {
    Reflect.deleteProperty(Object, 'hasOwn')
    Reflect.deleteProperty(window, 'structuredClone')
    Reflect.deleteProperty(Array.prototype, 'at')
    Reflect.deleteProperty(Array.prototype, 'findLast')
    Reflect.deleteProperty(Crypto.prototype, 'randomUUID')
    Reflect.deleteProperty(AbortSignal.prototype, 'throwIfAborted')
    const nativeRegExp = RegExp
    const check = (args: unknown[]) => {
      if (/\(\?<([=!])/.test(String(args[0]))) throw new SyntaxError('RegExp lookbehind is unavailable in iPadOS 15.3')
    }
    window.RegExp = new Proxy(nativeRegExp, {
      construct(target, args, newTarget) { check(args); return Reflect.construct(target, args, newTarget) },
      apply(target, thisArg, args) { check(args); return Reflect.apply(target, thisArg, args) },
    })
  })
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin)
  await expect(page.locator('.app')).toBeVisible().catch(async error => {
    await info.attach('startup-errors', { contentType: 'application/json', body: JSON.stringify(errors) })
    throw error
  })
  await expect(page.locator('.app')).toHaveAttribute('data-form-factor', 'tablet')
  await page.goto(origin + '/#/settings')
  await expect(page.locator('.page__title')).toHaveText('设置')
  expect(errors).toEqual([])
})

test('the production mobile build opens and lays out settings without newer browser APIs', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'structuredClone')
    Reflect.deleteProperty(Array.prototype, 'at')
    Reflect.deleteProperty(Array.prototype, 'findLast')
    Reflect.deleteProperty(Crypto.prototype, 'randomUUID')
    Reflect.deleteProperty(AbortSignal.prototype, 'throwIfAborted')
  })
  await openSettings(page)
  await expect(page.locator('.page__title')).toHaveCSS('font-size', '20px')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  const verified = await page.evaluate(async id => {
    const input = { workId: id, episode: 1, position: 10, capability: 'frames' as const, elapsedMs: 20,
      from: { sourceKey: 'a', duration: 1200, durationSource: 'hls-extinf' as const },
      to: { sourceKey: 'b', duration: 1200, durationSource: 'hls-extinf' as const, fingerprint: 'legacy-cut' },
      samples: [{ offsetSeconds: 0, valid: true, similarity: 1 }] }
    return (await window.panda.data.align(input)).verified && (await window.panda.data.align(input)).verified
  }, work)
  expect(verified).toBe(true)
  expect(errors).toEqual([])
})

test('Android 7 Chrome 64-65 tablet WebView starts and runs without native AbortController or getAnimations', async ({ page }, info) => {
  await page.setViewportSize({ width: 1024, height: 768 })
  const { files } = await mobileFixture(page, 'android')
  files.set(backup, JSON.stringify(initialUserState()))
  files.set(primary, '{')
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'AbortController')
    Reflect.deleteProperty(window, 'AbortSignal')
    if (typeof Request === 'function') Reflect.deleteProperty(Request.prototype, 'signal')
    if (typeof Element === 'function') Reflect.deleteProperty(Element.prototype, 'getAnimations')
    Reflect.deleteProperty(Object, 'hasOwn')
    Reflect.deleteProperty(window, 'structuredClone')
    Reflect.deleteProperty(Array.prototype, 'at')
    Reflect.deleteProperty(Array.prototype, 'findLast')
    if (typeof Crypto === 'function') Reflect.deleteProperty(Crypto.prototype, 'randomUUID')
  })
  await page.goto(origin)
  await expect(page.locator('.app')).toBeVisible().catch(async error => {
    await info.attach('startup-errors', { contentType: 'application/json', body: JSON.stringify(errors) })
    throw error
  })
  await expect(page.locator('.app')).toHaveAttribute('data-form-factor', 'tablet')
  const abortCheck = await page.evaluate(async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    let preResult = 'resolved'
    try {
      await fetch('/__panda/config.json', { signal: preAborted.signal })
    } catch (error) {
      preResult = (error as { name?: string })?.name ?? 'rejected'
    }
    const inFlight = new AbortController()
    const init: RequestInit = { signal: inFlight.signal }
    const pending = fetch('/__panda/config.json', init)
    inFlight.abort()
    let flightResult = 'resolved'
    try {
      await pending
    } catch (error) {
      flightResult = (error as { name?: string })?.name ?? 'rejected'
    }
    return { preResult, flightResult, initKeptSignal: init.signal === inFlight.signal }
  })
  expect(abortCheck).toEqual({ preResult: 'AbortError', flightResult: 'AbortError', initKeptSignal: true })
  await page.goto(origin + '/#/settings')
  await page.getByRole('button', { name: extra.restoreBackup }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: extra.restoreBackup }).click()
  await expect(page.getByRole('alertdialog')).toBeHidden()
  await expect(page.getByText(extra.stateCorrupt)).toBeHidden()
  await expect(page.locator('.page__title')).toHaveText('设置')
  expect(errors).toEqual([])
})

test('a first mobile save can be recovered after damage to the primary file', async ({ page, browserName }) => {
  const { files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await openSettings(page)
  await page.evaluate(id => window.panda.user.dispatch({ type: 'favorite', id }), work)
  expect(JSON.parse(files.get(backup)!)).toEqual(JSON.parse(files.get(primary)!))
  files.set(primary, '{')
  await page.reload()
  await page.getByRole('button', { name: extra.restoreBackup }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: extra.restoreBackup }).click()
  await expect(page.locator('.page__title')).toHaveText('设置')
  expect(JSON.parse(files.get(primary)!).favorites).toEqual([work])
})

test('a failed storage write preserves prior state and concurrent successful writes survive reload', async ({ page, browserName }) => {
  const { files, failures } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  files.set(primary, JSON.stringify(initialUserState()))
  await openSettings(page)
  failures.write = true
  const failure = await page.evaluate(async () => {
    try {
      await window.panda.user.dispatch({ type: 'settings', patch: { volume: 0.42 } })
      return null
    } catch (error) { return (error as Error).message }
  })
  expect(failure).toBe(extra.saveError)
  expect(await page.evaluate(async () => (await window.panda.user.get()).settings.volume)).toBe(initialUserState().settings.volume)
  expect(JSON.parse(files.get(primary)!).settings.volume).toBe(initialUserState().settings.volume)

  failures.write = false
  await page.evaluate(async (id) => {
    const unsubscribe = window.panda.user.subscribe(() => { throw new Error('Failing subscriber') })
    try {
      await Promise.all([
        window.panda.user.dispatch({ type: 'favorite', id }),
        window.panda.user.dispatch({ type: 'settings', patch: { volume: 0.42 } }),
      ])
    } finally { unsubscribe() }
  }, work)
  await page.reload()
  await expect(page.locator('.page__title')).toHaveText('设置')
  const restored = await page.evaluate(() => window.panda.user.get())
  expect(restored.favorites).toEqual([work])
  expect(restored.settings.volume).toBe(0.42)
  expect(JSON.parse(files.get(backup)!).favorites).toEqual([work])
})

test('a storage read error offers retry and leaves valid persisted data untouched', async ({ page, browserName }) => {
  const { files, failures, writes } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  files.set(primary, JSON.stringify({ ...initialUserState(), favorites: [work] }))
  failures.read = true
  await page.goto(origin + '/#/settings')
  await expect(page.getByText(extra.stateCorrupt, { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: extra.restoreBackup })).toHaveCount(0)
  expect(writes).toEqual([])
  failures.read = false
  await page.getByRole('button', { name: /重试/ }).click()
  await expect(page.locator('.page__title')).toHaveText('设置')
  expect(await page.evaluate(async () => (await window.panda.user.get()).favorites)).toEqual([work])
})

test('corrupt mobile state is archived when the viewer restores a backup', async ({ page, browserName }) => {
  const { files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const corrupted = '{"favorites":'
  files.set(primary, corrupted)
  files.set(backup, JSON.stringify({ ...initialUserState(), favorites: [work] }))
  await page.goto(origin + '/#/settings')
  await page.getByRole('button', { name: extra.restoreBackup }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: extra.restoreBackup }).click()
  await expect(page.locator('.page__title')).toHaveText('设置')
  expect(JSON.parse(files.get(primary)!).favorites).toEqual([work])
  expect([...files.entries()].filter(([key]) => key.startsWith('user-state-corrupt-')).map(([, contents]) => contents)).toEqual([corrupted])
})

test('mobile switch alignment rejects a candidate with a suspect duration', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await openSettings(page)
  const verdict = await page.evaluate(workId => window.panda.data.align({
    workId, episode: 1, position: 610, capability: 'frames', elapsedMs: 0,
    from: { sourceKey: 'a', duration: 2400, durationSource: 'hls-extinf' },
    to: { sourceKey: 'b', duration: 4800, durationSource: 'hls-extinf' },
  }), work)
  expect(verdict.durationJudge.verdict).toBe('suspect')
  expect(verdict.reason).toBe('duration-suspect')
  expect(verdict.verified).toBe(false)
  expect(verdict.offsetSeconds).toBeUndefined()
})

test('mobile danmu cancellation stops a request waiting for subject metadata', async ({ page, browserName }) => {
  const { subject, contentRequests } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const metadata = gate()
  const requested = gate()
  subject.beforeRead = () => {
    requested.open()
    return metadata.wait
  }
  await openSettings(page)
  const danmu = page.evaluate(async id => {
    try {
      await window.panda.danmu!.fetch({ id, episode: 1, requestKey: 'mobile-cancel' })
      return null
    } catch (error) { return (error as Error).name }
  }, work)
  await requested.wait
  try { await page.evaluate(() => window.panda.danmu!.cancel('mobile-cancel')) }
  finally { metadata.open() }
  expect(await danmu).toBe('AbortError')
  expect(contentRequests).toEqual(['m.douban.com'])
})

test('an older mobile playback response or switch proposal cannot overwrite an accepted source', async ({ page, browserName }) => {
  const { playlist } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await openSettings(page)
  const olderResponse = gate()
  const requested = gate()
  playlist.beforeRead = () => {
    requested.open()
    return olderResponse.wait
  }
  expect(await page.evaluate(async id => (await window.panda.data.playbackFrom(id, 1, 'a')).sourceKey, work)).toBe('a')
  const older = page.evaluate(async id => (await window.panda.data.playbackFrom(id, 1, 'b')).sourceKey, work)
  await requested.wait
  try {
    const result = await page.evaluate(async id => {
      const api = window.panda.data
      const first = await api.prepareSwitch(id, 1, { from: 'c', quality: '1080P' })
      const beforeAccept = (await api.sources(id, 1)).current
      const latest = await api.prepareSwitch(id, 1, { from: 'c', quality: '1080P' })
      return {
        beforeAccept,
        rejected: await api.acceptSwitch(id, 1, first.selectionId!),
        accepted: await api.acceptSwitch(id, 1, latest.selectionId!),
      }
    }, work)
    expect(result).toEqual({ beforeAccept: 'a', rejected: false, accepted: true })
  } finally { olderResponse.open() }
  expect(await older).toBe('b')
  expect(await page.evaluate(async id => (await window.panda.data.sources(id, 1)).current, work)).toBe('c')
})

test('mobile search distinguishes an outage, incomplete results and a successful empty search', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  let phase: 'offline' | 'fallback' | 'inconclusive' | 'empty' = 'offline'
  await page.route(origin + '/__panda/fetch', route => {
    const url = new URL((route.request().postDataJSON() as { url: string }).url)
    if (url.pathname.endsWith('/search/movie')) {
      return phase === 'empty' ? route.fulfill({ json: { items: [] } }) : route.fulfill({ status: 503 })
    }
    if (url.pathname === '/j/subject_suggest') {
      return phase === 'fallback' ? route.fulfill({ json: [{
        id: '1001', title: '回归影片', type: 'movie', url: 'https://movie.douban.com/subject/1001/',
      }] })
        : phase === 'inconclusive' ? route.fulfill({ json: [] }) : route.fulfill({ status: 503 })
    }
    return route.fallback()
  })
  await page.goto(origin + '/#/search?q=' + encodeURIComponent('回归影片'))
  const main = page.locator('main')
  await expect(main.getByRole('alert')).toContainText(extra.searchIncomplete)
  phase = 'fallback'
  await main.getByRole('button', { name: '重试', exact: true }).click()
  await expect(main.getByRole('status')).toContainText(extra.partialSearch)
  await expect(main.getByRole('heading', { name: '回归影片', level: 2 })).toBeVisible()
  phase = 'offline'
  const retry = main.getByRole('button', { name: '重试', exact: true })
  await retry.click()
  await expect(retry).toBeDisabled()
  await expect(main.locator('.feature__title')).toHaveText('回归影片')
  await expect(retry).toBeEnabled()
  await expect(main.locator('.feature__title')).toHaveText('回归影片')
  phase = 'inconclusive'
  await page.goto(origin + '/#/search?q=' + encodeURIComponent('未匹配的片名'))
  await expect(main.getByRole('alert')).toContainText(extra.searchIncomplete)
  await expect(main.getByText(extra.partialSearch)).toHaveCount(0)
  await expect(main.getByText('没有找到相关内容')).toHaveCount(0)
  phase = 'empty'
  await main.getByRole('button', { name: '重试', exact: true }).click()
  await expect(main.getByText('没有找到相关内容')).toBeVisible()
  await expect(main.getByRole('button', { name: '重试', exact: true })).toHaveCount(0)
})

test('mobile search recovers a missing page and clears an unavailable category after retry', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  let recovering = false
  await page.route(origin + '/__panda/fetch', route => {
    const url = new URL(route.request().postDataJSON().url)
    if (url.pathname.endsWith('/search/movie')) {
      if (!recovering) return route.fulfill({ status: 404 })
      const first = url.searchParams.get('start') === '0'
      return route.fulfill({ json: { total: Number(url.searchParams.get('count')) + 1, items: [
        { id: first ? '1001' : '1003', title: first ? '回归影片' : '续集', type: 'movie' },
      ] } })
    }
    if (url.pathname === '/j/subject_suggest') return route.fulfill({ json: ['1001', '1002'].map(id => ({
      type: 'movie', id, url: `https://movie.douban.com/subject/${id}/`,
    })) })
    if (url.pathname.endsWith('/movie/1002')) return route.fulfill({ json: { id: '1002', type: 'tv', title: '剧集版' } })
    return route.fallback()
  })
  await page.goto(`${origin}/#/search?q=${encodeURIComponent('回归')}`)
  await page.getByRole('tab', { name: '剧集' }).click()
  await expect(page.locator('.card__title')).toHaveText('剧集版')
  recovering = true
  await page.locator('main').getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.locator('.feature__title')).toHaveText('回归影片')
  await expect(page.locator('.card__title')).toHaveText('续集')
})

test('mobile initials search puts full titles ahead of partial matches', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await page.route(origin + '/__panda/fetch', route => {
    const url = new URL((route.request().postDataJSON() as { url: string }).url)
    if (!url.pathname.endsWith('/search/movie')) return route.fallback()
    const query = url.searchParams.get('q')
    const items = query === 'ST' ? [{ id: '1003', title: 'St. Luke’s', type: 'movie' }]
      : query === '三体' ? [{ id: '26647087', title: '三体', type: 'tv' }, { id: '9999', title: '无关结果', type: 'movie' }] : []
    return route.fulfill({ json: { items } })
  })
  await page.goto(origin + '/#/search?q=ST')
  await expect(page.locator('main .card__title')).toHaveText(['三体', 'St. Luke’s'])
})

test('cancelling the mobile library leaves a shared subject request available to the detail page', async ({ page, browserName }) => {
  const { subject } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const entered = gate()
  const release = gate()
  subject.beforeRead = async () => { entered.open(); await release.wait }
  await openSettings(page)
  const library = page.evaluate(id => window.panda.data.libraryPage([id], undefined, 'library', false), work)
  await entered.wait
  const detail = page.evaluate(async id => {
    const result = window.panda.data.subject(id)
    // The subject reader must subscribe to the outstanding request before the library leaves.
    await new Promise(resolve => setTimeout(resolve, 0))
    await window.panda.data.cancelLibrary('library')
    return result
  }, work)
  try {
    await expect(library).resolves.toMatchObject({ items: [], failures: [] })
  } finally { release.open() }
  await expect(detail).resolves.toMatchObject({ id: work })
})

test('mobile library reads all pages in order, validates stored cards and keeps full channel types', async ({ page, browserName }) => {
  const { files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const ids = Array.from({ length: 33 }, (_, i) => `db-${1001 + i}`)
  files.set('meta-store', JSON.stringify(ids.map((id, i) => ({
    updatedAt: Date.now(), kind: 'movie', item: { id, title: `片名${i}`, type: 'anime', score: i ? 8 : 'bad', genres: ['动画'] },
  }))))
  await openSettings(page)
  const items = await page.evaluate(ids => window.panda.data.byIds(ids), ids)
  expect(items.map(item => item.id)).toEqual(ids)
  expect(items[0]?.score).toBeUndefined()
  const fresh = await page.evaluate(id => window.panda.data.subject(id), work)
  expect(fresh.type).toBe('anime')
  expect(fresh.title).toBe('回归影片')
  await expect(page.evaluate(ids => window.panda.data.libraryPage(ids, '1'), ids)).rejects.toThrow(/cursor/)
})

test('rewatching the first unloaded history entry shows it immediately on return', async ({ page, browserName }) => {
  const { files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const history = Array.from({ length: 65 }, (_, i) => ({
    id: `db-${2000 + i}`, episode: 3, position: 12, duration: 60, at: Date.now() - i * 1000,
  }))
  files.set(primary, JSON.stringify({ ...initialUserState(), history }))
  files.set('meta-store', JSON.stringify(history.map(({ id }) => ({
    updatedAt: Date.now(), kind: 'tv', item: { id, title: id, type: 'tv', genres: [] },
  }))))
  await page.goto(origin + '/#/me/history')
  const cards = page.locator('main .card')
  await expect(cards).toHaveCount(30)
  await page.evaluate(() => { location.hash = '/settings' })
  await expect(cards).toHaveCount(0)
  await page.evaluate(async entry => {
    await window.panda.user.dispatch({ type: 'history:record', entry: { ...entry, at: Date.now() } })
    window.history.back()
  }, history[30]!)
  await expect(cards.first()).toHaveAttribute('data-id', 'db-2030')
  await expect(cards).toHaveCount(31)
  await page.locator('.scroll__viewport').evaluate(el => { el.scrollTop = el.scrollHeight })
  await expect(cards).toHaveCount(61)
})

test('history edits on page two retain earlier cards, scroll position and the next page', async ({ page, browserName }) => {
  const { files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const history = Array.from({ length: 65 }, (_, i) => ({
    id: `db-${2000 + i}`, episode: 3, position: 12, duration: 60, at: Date.now() - i * 1000,
  }))
  files.set(primary, JSON.stringify({ ...initialUserState(), history }))
  files.set('meta-store', JSON.stringify(history.map(({ id }) => ({
    updatedAt: Date.now(), kind: 'tv', item: { id, title: id, type: 'tv', genres: [] },
  }))))
  await page.goto(origin + '/#/me/history')
  const cards = page.locator('main .card')
  await expect(cards).toHaveCount(30)
  const viewport = page.locator('.scroll__viewport')
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight })
  await expect(cards).toHaveCount(60)
  const remove = page.locator('[data-id="db-2040"] .card__remove')
  await remove.scrollIntoViewIfNeeded()
  const top = await viewport.evaluate(el => el.scrollTop)
  await remove.click()
  await expect(remove).toHaveCount(0)
  await expect(cards).toHaveCount(59)
  await expect(page.locator('[data-id="db-2059"]')).toHaveCount(1)
  expect(await viewport.evaluate(el => el.scrollTop)).toBeGreaterThanOrEqual(top - 160)
  await page.getByRole('button', { name: '撤销' }).click()
  await expect(remove).toHaveCount(1)
  await expect(cards).toHaveCount(60)
  // Trigger removal without scrolling the next-page sentinel into view.
  const last = page.locator('[data-id="db-2059"] .card__remove')
  await last.evaluate(button => (button as HTMLButtonElement).click())
  await expect(cards).toHaveCount(59)
  await page.getByRole('button', { name: '撤销' }).click()
  await expect(last).toHaveCount(1)
  await expect(cards).toHaveCount(60)
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight })
  await expect(cards).toHaveCount(65)
  expect(await cards.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-id')))).toEqual(history.map(entry => entry.id))
})

test('a missing history entry can be removed and undone on a narrow phone', async ({ page, browserName }) => {
  const { files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const missing = { id: 'db-9999', episode: 4, position: 46, duration: 110, at: Date.now() }
  const available = { ...missing, id: work, at: missing.at - 1000 }
  files.set(primary, JSON.stringify({ ...initialUserState(), history: [missing, available] }))
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto(origin + '/#/me/history')
  const remove = page.getByRole('button', { name: /移除第 1 个条目/ })
  await expect(remove).toBeVisible()
  expect(await page.locator('.scroll__viewport').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await remove.click()
  await expect(page.locator('.card__title')).toHaveText('回归影片')
  await page.getByRole('button', { name: '撤销' }).click()
  await expect(remove).toBeVisible()
  expect(JSON.parse(files.get(primary)!).history).toEqual([missing, available])
})

test('a missing favorite can be removed by ID and stays removed after reload', async ({ page, browserName }) => {
  const { files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  files.set(primary, JSON.stringify({ ...initialUserState(), favorites: ['db-9999'] }))
  await page.goto(origin + '/#/me')
  const main = page.locator('main')
  await main.getByRole('button', { name: '取消收藏', exact: true }).click()
  await expect(main.getByText('还没有收藏')).toBeVisible()
  await page.reload()
  await expect(main.getByText('还没有收藏')).toBeVisible()
  expect(JSON.parse(files.get(primary)!).favorites).toEqual([])
})

test('changing channel sort loads the new query without URLSearchParams.size', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await page.addInitScript(() => { Reflect.deleteProperty(URLSearchParams.prototype, 'size') })
  await page.route(origin + '/__panda/fetch', route => {
    const url = new URL((route.request().postDataJSON() as { url: string }).url)
    if (!url.pathname.endsWith('/movie/recommend')) return route.fallback()
    const latest = url.searchParams.get('sort') === 'R'
    return route.fulfill({ json: { count: 30, total: 1, items: [{
      id: latest ? '5011' : '5010', title: latest ? '最新测试片' : '最热测试片', type: 'movie', genres: ['剧情'], year: 2023,
    }] } })
  })
  await page.goto(origin + '/#/channel/movie')
  await expect(page.getByText('最热测试片', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '最新', exact: true }).click()
  await expect(page.getByText('最新测试片', { exact: true }).first()).toBeVisible()
})

test('mobile carousel respects reduced motion and channel changes keep the selected tab in view', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await page.route(`${origin}/__panda/fetch`, route => {
    const url = new URL(route.request().postDataJSON().url)
    if (!url.pathname.endsWith('/tv/recommend')) return route.fallback()
    const items = [1, 2, 3].map(index => ({
      id: String(1200 + index), type: 'tv', title: `推荐剧集${index}`,
      pic: { normal: `https://img1.doubanio.com/view/photo/p${index}.jpg` },
    }))
    return route.fulfill({ json: { items, count: items.length, total: items.length } })
  })
  await page.goto(`${origin}/#/`)
  const timer = page.locator('.m-hero__dot[data-active] .hero__timer')
  await expect(timer).toHaveCSS('animation-name', 'none')
  await page.locator('.m-hero__dot').nth(1).tap()
  await expect(page.locator('.m-hero__title')).toHaveText('推荐剧集2')
  if (browserName === 'chromium') {
    await touchSwipe(page, { x: 242, y: 198 }, { x: 75, y: 183 })
    await expect(page.locator('.m-hero__title')).toHaveText('推荐剧集3')
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await expect(timer).toHaveCSS('animation-name', 'mobile-hero-timer')
  await page.goto(`${origin}/#/channel/doc`)
  const selected = page.locator('.topbar__tab[aria-current]')
  await expect(selected).toHaveText('纪录片')
  await expect.poll(() => selected.evaluate(tab => {
    const bounds = tab.getBoundingClientRect()
    const line = document.querySelector('.nav__indicator')!.getBoundingClientRect()
    return bounds.right <= innerWidth && Math.abs(line.x + line.width / 2 - bounds.x - bounds.width / 2) < 1
  })).toBe(true)
})

test('mobile channel fallback honors the sort and keeps filtered result sets separate', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await openSettings(page)
  const titles = [
    { id: '1', title: '甲', year: 2020, rate: 7 },
    { id: '2', title: '乙', year: 2021, rate: 9 },
    { id: '3', title: '丙', year: 2025, rate: 8 },
  ]
  await page.route(origin + '/__panda/fetch', route => {
    const url = new URL(route.request().postDataJSON().url)
    if (url.pathname.endsWith('/movie/recommend')) return route.fulfill({ status: 404 })
    if (url.pathname.includes('/subject_collection/')) return route.fulfill({ json: { subject_collection_items: titles } })
    return route.fallback()
  })
  const sorted = (sort: 'new' | 'score' | 'hot') => page.evaluate(async value => {
    const result = await window.panda.data.channel('movie', { sort: value })
    return result.items.map(item => item.title)
  }, sort)
  expect(await sorted('score')).toEqual(['乙', '丙', '甲'])
  expect(await sorted('new')).toEqual(['丙', '乙', '甲'])
  expect(await sorted('hot')).toEqual(['甲', '乙', '丙'])
  await expect(page.evaluate(() => window.panda.data.channel('movie', { sort: 'hot', genre: '动作' }))).rejects.toThrow()
})

test('phone channel filters stay within the viewport and scroll horizontally', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await page.goto(`${origin}/#/channel/movie`)
  const rows = page.locator('.filters__row:not(.filters__row--sort)')
  await expect(rows).toHaveCount(3)
  const metrics = await rows.evaluateAll(elements => elements.map(row => {
    const chips = row.querySelector<HTMLElement>('.filters__chips')!
    return {
      rowWidth: row.getBoundingClientRect().width,
      clientWidth: chips.clientWidth,
      scrollWidth: chips.scrollWidth,
    }
  }))
  for (const metric of metrics) {
    expect(metric.rowWidth).toBeLessThanOrEqual(390)
    expect(metric.scrollWidth).toBeGreaterThan(metric.clientWidth)
  }
})

test('Android filter rows respond to swipes, select revealed chips, and retain vertical page scrolling', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android touch input uses Chromium CDP')
  await page.setViewportSize({ width: 360, height: 640 })
  await mobileFixture(page, 'android')
  await page.goto(`${origin}/#/channel/movie`)
  await page.getByRole('group', { name: '类型', exact: true }).getByRole('button', { name: '剧情', exact: true }).tap()
  await expect(page.getByRole('group', { name: '类型', exact: true }).getByRole('button', { name: '剧情', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('group', { name: '类型', exact: true }).getByRole('button', { name: '全部', exact: true }).tap()
  for (const name of ['类型', '地区', '年份']) {
    const row = page.getByRole('group', { name, exact: true })
    const chips = row.locator('.filters__chips')
    const box = (await chips.boundingBox())!
    const left = { x: box.x + 24, y: box.y + box.height / 2 }
    const right = { x: box.x + box.width - 28, y: left.y }
    await touchSwipe(page, right, left)
    await expect.poll(() => chips.evaluate(el => el.scrollLeft)).toBeGreaterThan(40)
    await chips.evaluate(el => new Promise<void>(resolve => {
      let previous = el.scrollLeft
      let still = 0
      const frame = () => {
        still = Math.abs(el.scrollLeft - previous) < 0.1 ? still + 1 : 0
        previous = el.scrollLeft
        if (still >= 4) resolve()
        else requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
    }))
    const revealed = await chips.evaluate(el => {
      const bounds = el.getBoundingClientRect()
      const button = [...el.querySelectorAll('button')].find(button => {
        const rect = button.getBoundingClientRect()
        return rect.left > bounds.left + 4 && rect.right < bounds.right - 24 && button.textContent !== '全部'
      })!
      const rect = button.getBoundingClientRect()
      return { name: button.textContent!, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    })
    expect(await page.evaluate(point => document.elementFromPoint(point.x, point.y)?.textContent, revealed)).toBe(revealed.name)
    await page.touchscreen.tap(revealed.x, revealed.y)
    await expect(row.getByRole('button', { name: revealed.name, exact: true })).toHaveAttribute('aria-pressed', 'true')
    for (let pass = 0; pass < 4 && await chips.evaluate(el => el.scrollLeft) > 1; pass++) {
      await touchSwipe(page, left, right)
      await chips.evaluate(el => new Promise<void>(resolve => {
        let previous = el.scrollLeft
        let still = 0
        const frame = () => {
          still = Math.abs(el.scrollLeft - previous) < 0.1 ? still + 1 : 0
          previous = el.scrollLeft
          if (still >= 4) resolve()
          else requestAnimationFrame(frame)
        }
        requestAnimationFrame(frame)
      }))
    }
    await expect.poll(() => chips.evaluate(el => el.scrollLeft)).toBeLessThan(2)
    await row.getByRole('button', { name: '全部', exact: true }).tap()
  }
  await expect(page.getByRole('link', { name: /^频道影片 1(?:\s|$)/ })).toBeVisible()
  const viewport = page.locator('.scroll--page > .scroll__viewport')
  await touchSwipe(page, { x: 180, y: 430 }, { x: 180, y: 235 })
  await expect.poll(() => viewport.evaluate(el => el.scrollTop)).toBeGreaterThan(40)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
})

test.describe('high-density narrow phone', () => {
  test.use({ viewport: { width: 320, height: 685 }, deviceScaleFactor: 3.375 })

  test('Android compacts the layout while preserving system bar clearance', async ({ page, browserName }) => {
    const android = browserName === 'chromium'
    await mobileFixture(page, android ? 'android' : 'ios')
    await page.goto(origin + '/#/settings')
    await expectSettingsReady(page)
    const layout = await page.evaluate(() => {
      document.documentElement.style.setProperty('--android-sab', '35px')
      const viewport = window.visualViewport!
      const dock = document.querySelector('.bottom-nav')!.getBoundingClientRect()
      return {
        width: innerWidth,
        right: document.documentElement.scrollWidth,
        clearance: (viewport.height - dock.bottom) * viewport.scale,
      }
    })
    expect(layout.width).toBe(android ? 340 : 320)
    expect(layout.right).toBe(layout.width)
    expect(Math.abs(layout.clearance - 35)).toBeLessThan(1)
    await page.getByRole('button', { name: extra.routeManage, exact: true }).tap()
    await expect(page.getByRole('dialog', { name: extra.routeManageTitle })).toBeVisible()
  })
})

test('phone continue target, portraits and player Back survive a missing credits response', async ({ page, browserName }) => {
  const host = await videoHost()
  page.once('close', host.close)
  const { files, sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', host.origin)
  sources.splice(1)
  await page.route(host.origin + '/__panda/seg/test-token?*', route => route.continue())
  const title = '回归影片'
  const user = initialUserState()
  user.settings.muted = true
  user.history = [{ id: work, episode: 1, position: 6, duration: 30, at: Date.now() }]
  files.set(primary, JSON.stringify(user))
  files.set('meta-store', JSON.stringify([{ updatedAt: Date.now(), kind: 'movie', item: { id: work, title, type: 'movie', genres: [] } }]))
  files.set('home-v1', JSON.stringify({ version: 1, at: Date.now(), lists: {
    tv: [], movies: [work], variety: [], anime: [], doc: [], tvRank: [], movieRank: [], animeRank: [],
  } }))
  await page.route('**/__panda/fetch', route => {
    const url = new URL(route.request().postDataJSON().url)
    if (url.pathname.endsWith('/celebrity/5001')) return route.fulfill({ json: { title: '王明' } })
    if (url.pathname.endsWith('/celebrity/5001/works')) return route.fulfill({ json: { works: [], total: 0 } })
    if (!url.pathname.endsWith('/movie/1001')) return route.fallback()
    return route.fulfill({ json: { id: '1001', title, type: 'movie', year: 2023, actors: [
      { id: '5001', name: '王明', avatar: { normal: 'https://img1.doubanio.com/view/celebrity/public/p1.jpg' } },
      { name: '林晓' },
    ] } })
  })
  await page.route('**/__panda/img/**', route => route.fulfill({
    contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="320"><rect width="200" height="320" fill="navy"/></svg>',
  }))
  await page.setViewportSize({ width: 320, height: 685 })
  await page.goto(host.origin + '/#/')
  const card = page.locator('.shelf .card--wide[data-id]').first()
  await expect(card).toBeVisible()
  const media = (await card.locator('.card__media').boundingBox())!
  const play = (await card.locator('.card__play--center').boundingBox())!
  expect(play.x + play.width / 2).toBeCloseTo(media.x + media.width / 2, 0)
  expect(play.y + play.height / 2).toBeCloseTo(media.y + media.height / 2, 0)
  await page.touchscreen.tap(play.x + play.width / 2, play.y + play.height / 2)
  const portrait = page.locator('.cast__avatar img')
  await expect(portrait).toHaveAttribute('data-loaded', '')
  await expect(portrait).toHaveCSS('opacity', '1')
  expect(await portrait.boundingBox()).toMatchObject({ width: 54, height: 54 })
  await expect(page.locator('.cast__avatar').last()).toHaveText('林')
  await page.locator('a.cast__item').tap()
  await expect(page.locator('.page__head--person .page__title')).toHaveText('王明')
  await expect(page.locator('.bottom-nav')).toHaveCount(0)
  await expect(page.locator('html')).toHaveCSS('--bottom-nav-h', '0px')
  await page.locator('.topbar__back').tap()
  await expect(portrait).toHaveAttribute('data-loaded', '')
  const backButton = page.locator('.player__top .icon-btn').first()
  await expect.poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2)
  await page.locator('.player__danmu-cfg').tap()
  await expect(page.locator('.danmu-pop')).toBeVisible()
  await backButton.tap()
  await expect(page.locator('.danmu-pop')).toHaveCount(0)
  await expect(page.locator('.mobile-watch')).toBeVisible()
  await backButton.tap()
  await expect(page).toHaveURL(host.origin + '/#/')
  await expect(card).toBeVisible()
  await expect(page.locator('.bottom-nav')).toBeVisible()
})

test('phone search suggestions stay above the channel tabs', async ({ page }) => {
  await mobileFixture(page, 'android')
  await page.goto(`${origin}/#/`)
  await page.locator('.field__input').click()
  await page.locator('.field__input').fill('回归')
  const first = page.locator('.suggest__item').first()
  await expect(first).toBeVisible()
  await expect(first.locator('.suggest__type')).toHaveText('电影 · 2023')
  const overlap = await page.evaluate(() => {
    const item = document.querySelector('.suggest__item')!.getBoundingClientRect()
    const tabs = document.querySelector('.topbar__tabs')!.getBoundingClientRect()
    return { itemTop: item.top, tabsBottom: tabs.bottom }
  })
  expect(overlap.itemTop).toBeLessThan(overlap.tabsBottom)
  await first.click()
  await expect(page).toHaveURL(/#\/detail\/db-1001$/)
  await expect(page.locator('.mobile-watch')).toBeVisible()
})

test('phone search keeps recent terms and returns to the search home after consecutive submissions', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await page.goto(origin + '/#/')
  const navigation = page.locator('.bottom-nav')
  const input = page.getByRole('combobox', { name: '搜索' })
  const panel = page.locator('.search__panel')
  const back = page.locator('.topbar__back')
  await expect(navigation).toBeVisible()
  await input.tap()
  await expect(panel).toHaveAttribute('data-open', '')
  await expect(navigation).toHaveCount(0)
  await expect(panel).toHaveCSS('bottom', '0px')
  await expect(input).toHaveCSS('font-size', '16px')
  await expect(input).toHaveAttribute('type', 'text')
  await expect(input).toHaveAttribute('enterkeyhint', 'search')
  await back.tap()
  await expect(page).toHaveURL(origin + '/#/')
  await expect(navigation).toBeVisible()
  await input.tap()
  await input.fill('回归影片')
  await expect(panel.getByRole('option').first()).toBeVisible()
  await expect(navigation).toHaveCount(0)
  await page.getByRole('button', { name: '清除', exact: true }).tap()
  await expect(input).toHaveValue('')
  await input.fill('回归影片')
  await input.press('Enter')
  await expect(page.locator('.feature__title')).toHaveText('回归影片')
  const actions = page.locator('.feature__actions .btn')
  const [play, detail] = await actions.evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().toJSON()))
  expect(detail.x - play.x - play.width).toBeGreaterThanOrEqual(7)
  expect(detail.width).toBeCloseTo(play.width, 0)
  expect(detail.y).toBeCloseTo(play.y, 0)
  expect(detail.height).toBeCloseTo(44, 2)
  await expect(navigation).toHaveCount(0)
  await input.tap()
  await input.fill('新的关键词')
  await expect(panel).toHaveAttribute('data-open', '')
  expect(await page.evaluate(() => window.__pandaHandleBack?.())).toBe('handled')
  await expect(panel).not.toHaveAttribute('data-open')
  await expect(input).toHaveValue('回归影片')
  await expect(page.locator('.feature__title')).toHaveText('回归影片')
  await input.tap()
  await expect(panel).toHaveAttribute('data-open', '')
  await input.press('Enter')
  await expect(panel).not.toHaveAttribute('data-open')
  await expect(input).not.toBeFocused()
  await expect(page.locator('.feature__title')).toHaveText('回归影片')
  const entries = await page.evaluate(() => history.length)
  for (const term of ['第二部', '回归']) {
    await input.tap()
    await input.fill(term)
    await input.press('Enter')
    await expect(page).toHaveURL(`${origin}/#/search?q=${encodeURIComponent(term)}`)
  }
  expect(await page.evaluate(() => history.length)).toBe(entries)
  expect(await page.evaluate(() => window.__pandaHandleBack?.())).toBe('back')
  const home = page.locator('main.search-home')
  await expect(page).toHaveURL(`${origin}/#/search`)
  await expect(input).toHaveValue('')
  await expect(input).not.toBeFocused()
  await expect(navigation).toHaveCount(0)
  await expect(home.locator('.search__chips a')).toHaveText(['回归', '第二部', '回归影片'])
  await home.getByRole('link', { name: '回归影片', exact: true }).tap()
  await expect(page.locator('.feature__title')).toHaveText('回归影片')
  await back.tap()
  await expect(page).toHaveURL(`${origin}/#/search`)
  await expect(home.getByText('最近搜索')).toBeVisible()
  await back.tap()
  await expect(page).toHaveURL(/#\/$/)
  await expect(navigation).toBeVisible()
})

test('tablet home keeps the anime ranking and its scores available across rotation', async ({ page, browserName }) => {
  const landscape = { width: 1143, height: 686 }
  await page.setViewportSize(landscape)
  const { files } = await mobileFixture(page, browserName === 'webkit' ? 'ipados' : 'android')
  const at = Date.now()
  const poster = 'https://img1.doubanio.com/view/photo/s_ratio_poster/public/p1001.jpg'
  const items = [
    { id: work, title: '首页推荐', type: 'movie', poster },
    { id: 'db-1002', title: '暂未评分', type: 'anime', poster },
    { id: 'db-1003', title: '超长动画片名'.repeat(10), type: 'anime', poster, score: 8.1 },
    { id: 'db-1004', title: '推荐剧集', type: 'tv', poster },
  ]
  files.set('meta-store', JSON.stringify(items.map(item => ({ updatedAt: at, kind: 'movie', item: { ...item, genres: [] } }))))
  files.set('home-v1', JSON.stringify({ version: 1, at, lists: {
    tv: ['db-1004'], movies: [work], variety: [], anime: [], doc: [], tvRank: ['db-1004'], movieRank: [work], animeRank: ['db-1002', 'db-1003'],
  } }))
  await page.goto(origin + '/#/')
  for (const size of [landscape, { width: 686, height: 1143 }, landscape]) {
    await page.setViewportSize(size)
    const wide = size.width > size.height
    const score = page.locator(wide ? '.m-hero-side__score' : '.rank__score')
    await expect(score).toHaveText('8.1')
    await expect(score).toBeInViewport({ ratio: 1 })
    await expect(page.getByText('动漫榜', { exact: true })).toHaveCount(1)
    if (wide) await expect(page.locator('.m-hero-side__head a')).toBeInViewport({ ratio: 1 })
    expect(await page.evaluate(() => Math.abs(document.documentElement.scrollWidth - visualViewport!.width))).toBeLessThan(1)
  }
})

test('tablet channels keep filters aligned and the selection visible across rotation', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1180, height: 820 })
  await mobileFixture(page, browserName === 'webkit' ? 'ipados' : 'android')
  await page.goto(`${origin}/#/channel/movie`)
  const rows = page.locator('.filters__row')
  const region = page.getByRole('group', { name: '地区' })
  const selected = region.getByRole('button', { name: '南非', exact: true })
  await expect(rows).toHaveCount(3)
  await region.locator('.filters__expand').tap()
  await selected.tap()
  await expect(selected).toHaveAttribute('aria-pressed', 'true')
  await expect(region.locator('.filters__expand')).toHaveAttribute('aria-expanded', 'false')
  for (const [width, height] of [[1180, 820], [820, 1180], [600, 960], [1024, 768]]) {
    await page.setViewportSize({ width, height })
    await expect(selected).toBeInViewport({ ratio: 0.99 })
    await expect.poll(() => rows.evaluateAll(elements => {
      const metrics = elements.map(row => {
        const chips = row.querySelector('.filters__chips')!.getBoundingClientRect()
        const expand = row.querySelector('.filters__expand')!.getBoundingClientRect()
        return [chips.left, chips.right, expand.left, expand.right]
      })
      return metrics.every(row => row.every((edge, index) => edge === metrics[0][index] && edge <= innerWidth))
    })).toBe(true)
    expect(await page.locator('main').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
  }
  const score = page.getByRole('tab', { name: '高分' })
  await score.tap()
  await page.locator('.filters__toolbar').getByRole('button', { name: '清除筛选' }).tap()
  await expect(score).toHaveAttribute('aria-selected', 'true')
  await expect(region.locator('[aria-pressed=true]')).toHaveText('全部')
  const first = page.locator('.grid .card__link').first()
  await expect(first).toBeVisible()
  const gridTop = (await first.boundingBox())!.y
  await page.getByRole('button', { name: extra.hideFilters }).tap()
  await expect(rows.first()).toBeHidden()
  await expect.poll(async () => (await first.boundingBox())!.y).toBeLessThan(gridTop - 100)
  await page.getByRole('button', { name: extra.showFilters }).tap()
  await expect.poll(async () => (await first.boundingBox())!.y).toBeCloseTo(gridTop, 0)
})

test('Android tablet keyboard leaves search and the focused route address above the IME', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium')
  await page.setViewportSize({ width: 1143, height: 686 })
  await mobileFixture(page, 'android')
  await page.goto(origin + '/#/settings')
  await expect(page.locator('.tablet-topbar__title')).toHaveText('设置')
  const keyboard = (height: number) => page.evaluate(inset => {
    const style = document.documentElement.style
    style.setProperty('--android-sat', '24px')
    style.setProperty('--android-sab', '33px')
    style.setProperty('--android-ime', inset + 'px')
  }, height)
  await keyboard(0)
  const search = page.locator('.field__input')
  await search.tap()
  await expect(page.locator('.hotlist__item').last()).toBeVisible()
  await keyboard(373)
  const panel = page.locator('.search__panel')
  await expect.poll(() => panel.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThan(313)
  await keyboard(0)
  await search.press('Escape')
  await page.getByRole('button', { name: extra.routeManage, exact: true }).tap()
  await page.getByRole('button', { name: extra.customRouteAdd, exact: true }).tap()
  const address = page.locator('.route-settings__add textarea')
  await address.tap()
  await keyboard(373)
  await expect(address).toBeFocused()
  await expect(address).toBeInViewport({ ratio: 1 })
  await expect.poll(() => address.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThan(313)
  await expect(page.locator('.route-settings__add button[type=submit]')).toBeInViewport({ ratio: 1 })
  await keyboard(0)
  await expect(page.locator('.route-settings__add input')).toBeInViewport({ ratio: 1 })
})

test('tablet search shares the category row and suggestions stay tappable', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 })
  await mobileFixture(page, 'ipados')
  await page.goto(`${origin}/#/`)
  await page.locator('.field__input').click()
  await page.locator('.field__input').fill('回归')
  const first = page.locator('.suggest__item').first()
  await expect(first).toBeVisible()
  const layout = await page.evaluate(() => {
    const tabs = document.querySelector('.tablet-categories')!.getBoundingClientRect()
    const field = document.querySelector('.field__input')!.getBoundingClientRect()
    return { gap: field.left - tabs.right, offset: Math.abs(tabs.top + tabs.height / 2 - field.top - field.height / 2) }
  })
  expect(layout.gap).toBeGreaterThan(0)
  expect(layout.offset).toBeLessThan(2)
  await expect(first).toBeInViewport({ ratio: 1 })
  await first.tap()
  await expect(page).toHaveURL(/#\/detail\/db-1001$/)
})

test('recent search chips truncate inside the phone search panel', async ({ page }) => {
  const long = '这是一个特别特别长的最近搜索词用来检查搜索面板中的标签是否会把布局撑破或者被直接裁剪掉'.repeat(2)
  const { files } = await mobileFixture(page, 'android')
  files.set('user-state', JSON.stringify({ favorites: [], history: [], searches: [long], settings: {} }))
  await page.goto(`${origin}/#/`)
  await page.locator('.field__input').click()
  const chip = page.locator('.search__chips .chip').first()
  await expect(chip).toBeVisible()
  const fits = await page.evaluate(() => {
    const chipRect = document.querySelector('.search__chips .chip')!.getBoundingClientRect()
    const panelRect = document.querySelector('.search__panel')!.getBoundingClientRect()
    return chipRect.width <= panelRect.width && chipRect.right <= panelRect.right
  })
  expect(fits).toBe(true)
})

test('phone landscape detail keeps the summary beside the player', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 667, height: 375 })
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await page.goto(`${origin}/#/detail/${work}`)
  await expect(page.locator('.mobile-watch')).toBeVisible()
  const metrics = await page.evaluate(() => {
    const stage = document.querySelector('.mobile-watch__stage')!.getBoundingClientRect()
    const body = document.querySelector('.mobile-watch__body')!.getBoundingClientRect()
    return { stageRight: stage.right, bodyLeft: body.left, bodyHeight: body.height, docWidth: document.documentElement.scrollWidth }
  })
  expect(metrics.bodyLeft).toBeGreaterThan(metrics.stageRight - 1)
  expect(metrics.bodyHeight).toBeGreaterThan(150)
  expect(metrics.docWidth).toBe(667)
})
