import { afterEach, expect, test } from 'vitest'
import { readFile } from 'node:fs/promises'
import { newQuickJSWASMModuleFromVariant, newQuickJSAsyncWASMModuleFromVariant } from 'quickjs-emscripten-core'
import RELEASE_SYNC from '@jitl/quickjs-wasmfile-release-sync'
import RELEASE_ASYNC from '@jitl/quickjs-wasmfile-release-asyncify'
import { parseRoute, CustomRoutes, type RouteRead } from '../src/shared/custom-routes'
import { customLines, readCustomCatalogue, readCustomDetail, resolveCustomEpisode } from '../src/shared/custom-catalogue'
import { JsSpiders } from '../src/shared/js-spiders'
import { RemoteSpiders } from '../src/shared/remote-spiders'
import { apiHeaders } from '../src/shared/custom-route-address'
import { nativeMediaUrl } from '../src/shared/tvbox-service'
import { tvBoxMediaFormat } from '../src/shared/tvbox-media-format'
import { tvBoxEpisodeNumber } from '../src/shared/tvbox-episodes'
import { readTvBoxPage } from '../src/mobile/tvbox-page'

const base = 'https://box.example.org/config/index.json'
const jar = 'https://box.example.org/spider.jar'
const engines: JsSpiders[] = []
const asyncContext = async () => (await newQuickJSAsyncWASMModuleFromVariant(RELEASE_ASYNC)).newContext()
afterEach(() => engines.splice(0).forEach(engine => engine.dispose()))

test('recognizes TVBox file episode numbers without treating years, sizes or resolution as episodes', () => {
  expect(tvBoxEpisodeNumber('[489.1MB]01.mp4【三体.2023.国语中字.4K】')).toBe(1)
  expect(tvBoxEpisodeNumber('[889.7MB]三体·周年纪念版 01 4K.mp4【三体·周年纪念版.2024（全26集）4K+1080P/4K】')).toBe(1)
  expect(tvBoxEpisodeNumber('三体.S01E02.2160p.mkv')).toBe(2)
  expect(tvBoxEpisodeNumber('三体 第03集.mp4')).toBe(3)
  expect(tvBoxEpisodeNumber('[1.0GB]01~4K.mp4【剧集】')).toBe(1)
  expect(tvBoxEpisodeNumber('[1.9GB]02-4K.高码率.mkv【剧集】')).toBe(2)
  expect(tvBoxEpisodeNumber('[2.7GB]03_4K.mp4【剧集】')).toBe(3)
  expect(tvBoxEpisodeNumber('[2.6GB]04 4K 60FPS.iso【剧集】')).toBe(4)
  expect(tvBoxEpisodeNumber('[48MB]片头.mp4【剧集】')).toBeUndefined()
  expect(tvBoxEpisodeNumber('三体 1080.mp4')).toBeUndefined()
  expect(tvBoxEpisodeNumber('三体 2023.mp4')).toBeUndefined()
  expect(tvBoxEpisodeNumber('第1集上')).toBeUndefined()
})

test('persists the root parser JAR independently of an HTTP site and executes type 2/3 fallbacks', async () => {
  let stored: string | null = null
  const input = JSON.stringify({ spider: '../parser.jar', parses: [
    { name: 'JSON 聚合', type: 2, url: 'First' }, { name: '混合聚合', type: 3, url: 'Second' },
  ], sites: [{ type: 1, api: 'https://cms.example.org/vod' }] })
  const read: RouteRead = async url => ({ url, text: url.href === base ? input
    : JSON.stringify({ list: [{ vod_id: '1', vod_name: '测试影片', vod_year: 2023 }] }) })
  const requests: unknown[] = []
  const endpoint = 'http://127.0.0.1:9978'
  const runtime = new RemoteSpiders(async () => ({ origin: endpoint, request: async (operation, payload) => {
    const request = payload as { source: { custom: { parserJar: unknown } }; id: string; flag: string; parserIndex: number }
    requests.push({ operation, payload })
    if (operation === 'configure') return {}
    expect(request.source.custom.parserJar).toMatchObject({ spec: { url: 'https://box.example.org/parser.jar' } })
    expect(request.id).toBe('https://page.example.org/watch/1')
    expect(request.flag).toBe('qq')
    if (request.parserIndex === 0) throw Error('First parser unavailable')
    return { text: JSON.stringify({ url: 'https://media.example.org/movie.m3u8', header: JSON.stringify({ Cookie: 'parsed=1' }) }) }
  } }))
  const routes = new CustomRoutes({ read: () => stored, write: value => { stored = value } }, read, runtime)
  const { routes: [route] } = await routes.add('解析器', base)
  await routes.setEnabled(route!.id, true)
  const pool = await routes.pool()
  const restored = new CustomRoutes({ read: () => stored, write: () => {} }, read)
  expect((await restored.pool()).sources).toEqual(pool.sources)
  const source = pool.sources[0]!
  const [line] = customLines(source, { vod_id: '1', vod_play_from: 'qq', vod_play_url: '正片$https://page.example.org/watch/1' })
  expect(await resolveCustomEpisode(source, line!.episodes[0]!, read, undefined, runtime)).toMatchObject({
    url: 'https://media.example.org/movie.m3u8', headers: { cookie: 'parsed=1' },
  })
  expect(requests.filter(value => (value as { operation: string }).operation === 'parse')).toHaveLength(2)
})

test('omits cloud-drive recap files while preserving full episode titles', () => {
  const [source] = parseRoute(JSON.stringify({ spider: jar, sites: [{ key: 'jar', type: 3, api: 'csp_Example' }] }), 'jar').sources
  const lines = customLines(source!, { vod_id: 'id', vod_play_from: '原画', vod_play_url:
    '[906MB] 三体·速读 76分钟看完《三体》全集.mp4$recap#玫瑰叔品《三体》01 剧情梗概$review#三体 第01集.mp4$episode1#三体 第02集.mp4$episode2' })
  expect(lines[0]!.episodes.map(episode => episode.title)).toEqual(['三体 第01集.mp4', '三体 第02集.mp4'])
})

test('retains large CatVod repositories, per-site jars, ext, flags and parsers through persistence', async () => {
  let stored: string | null = null
  const input = JSON.stringify({ spider: '../spider.jar;md5;0123456789abcdef0123456789abcdef', flags: ['qq', 'iqiyi'],
    parses: [{ name: 'JSON', type: 1, url: './parse?url=', ext: { header: { Cookie: 'parser=1' } } }, { name: '聚合', type: 3, url: 'Universal' }],
    sites: Array.from({ length: 97 }, (_, index) => ({ key: 'site-' + index, name: '线路 ' + index, type: 3, api: 'csp_Example',
      ext: { host: 'https://vod.example.org', category: index }, ...(index === 96 ? { jar: '../other.jar' } : {}) })) })
  const read: RouteRead = async () => ({ text: input, url: new URL(base) })
  const routes = new CustomRoutes({ read: () => stored, write: value => { stored = value } }, read)
  const { routes: [route] } = await routes.add('完整仓库', base)
  await routes.setEnabled(route!.id, true)
  const pool = await routes.pool()
  expect(pool.sources).toHaveLength(97)
  expect(pool.sources[0]!.custom).toMatchObject({ type: 3, flags: ['qq', 'iqiyi'], plugin: { kind: 'jar', spec: { url: jar } } })
  expect(pool.sources[96]!.custom.plugin!.spec!.url).toBe('https://box.example.org/other.jar')
  const restored = new CustomRoutes({ read: () => stored, write: () => {} }, read)
  expect((await restored.pool()).sources).toEqual(pool.sources)
})

test('executes imported JS modules with synchronous TVBox HTTP, HTML parsing and opaque playback IDs', async () => {
  const requests: { url: string; method?: string; body?: string }[] = []
  const script = `import cheerio from 'assets://js/lib/cheerio.min.js';
    let host;
    export default {
      init(ext) { host = JSON.parse(ext).host; },
      search(keyword, quick, page) {
        if (typeof process !== 'undefined' || window.panda) throw Error('host leaked');
        const response = req(host + '/search', { method: 'POST', body: keyword, headers: {'Content-Type': 'text/plain'} });
        const $ = cheerio.load(response.content);
        return JSON.stringify({ list: [{ vod_id: $('a').attr('data-id'), vod_name: $('a').text(), vod_year: 2024, type_name: '电影' }] });
      },
      detail(id) { return { list: [{vod_id: id, vod_name: '测试影片', vod_year: 2024, vod_play_from: '线路', vod_play_url: '正片$opaque-token' }] }; },
      play(flag, id, flags) { return { url: host + '/movie.m3u8', parse: 0, header: JSON.stringify({Cookie: 'session=1', Origin: host}) }; }
    };`
  const read: RouteRead = async (url, options) => {
    requests.push({ url: url.href, method: options?.method, body: options?.body })
    return { text: url.pathname.endsWith('.js') ? script : '<a data-id="movie-1">测试影片</a>', url, status: 200 }
  }
  const [source] = parseRoute(JSON.stringify({ sites: [{ key: 'js', type: 3, api: './spider.js', ext: { host: 'https://vod.example.org' } }] }), 'js', base).sources
  const engine = new JsSpiders(read, asyncContext); engines.push(engine)
  const catalogue = await readCustomCatalogue(source!, read, { wd: '测试影片', pg: '1' }, undefined, engine)
  const detail = await readCustomDetail(source!, read, catalogue.list[0]!, undefined, engine)
  const [line] = customLines(source!, detail!)
  expect(line!.episodes[0]!.routePlay).toEqual({ flag: '线路', entry: 'opaque-token' })
  const media = await resolveCustomEpisode(source!, line!.episodes[0]!, read, undefined, engine)
  expect(media.url).toBe('https://vod.example.org/movie.m3u8')
  expect(media.headers).toMatchObject({ cookie: 'session=1', origin: 'https://vod.example.org' })
  expect(requests).toContainEqual({ url: 'https://vod.example.org/search', method: 'POST', body: '测试影片' })
})

test('awaits class-based spider initialization and HTTP continuations with CryptoJS', async () => {
  const script = `import {Spider, req} from 'catvod';
    import CryptoJS from 'assets://js/vendor/crypto-js.js';
    export default class extends Spider {
      async init(ext) { await Promise.resolve(); this.token = (await req('https://vod.example.org/init')).content; }
      async searchContent(keyword) {
        await Promise.resolve();
        const first = await req('https://vod.example.org/first');
        const second = await req('https://vod.example.org/second');
        if (this.token !== 'init' || first.content !== 'first' || second.content !== 'second') throw Error('request order');
        if (CryptoJS.MD5('abc').toString() !== '900150983cd24fb0d6963f7d28e17f72') throw Error('MD5');
        const cipher = CryptoJS.AES.encrypt('三体', 'test password').toString();
        if (CryptoJS.AES.decrypt(cipher, 'test password').toString(CryptoJS.enc.Utf8) !== '三体') throw Error('AES');
        if (base64Decode(base64Encode('中文')) !== '中文') throw Error('base64');
        return {list: [{vod_id: '1', vod_name: keyword}]};
      }
    }`
  const read: RouteRead = async url => ({ text: url.pathname.endsWith('.js') ? script : url.pathname.slice(1), url })
  const [source] = parseRoute(JSON.stringify({ sites: [{ type: 3, api: './class.js' }] }), 'class', base).sources
  const engine = new JsSpiders(read, asyncContext); engines.push(engine)
  expect((await readCustomCatalogue(source!, read, { wd: '三体', pg: '1' }, undefined, engine)).list[0]!.vod_name).toBe('三体')
})

for (const sync of [false, true]) test(`runs the class fixture from cold ${sync ? 'native sync' : 'asyncified'} contexts with DOM and CryptoJS after async init`, async () => {
  const names = ['spider.js', 'init.txt', 'search.html']
  const directory = new URL('./fixtures/tvbox-js/', import.meta.url)
  const contents = Object.fromEntries(await Promise.all(names.map(async name =>
    [name, await readFile(new URL(name, directory), 'utf8')])))
  const readSync = (url: URL) => {
    const text = contents[url.pathname.split('/').pop()!]
    if (text === undefined) throw Error('Unexpected fixture network request')
    return { url, text, status: 200 }
  }
  const read: RouteRead = async url => readSync(url)
  const contextFactory = sync ? async () => (await newQuickJSWASMModuleFromVariant(RELEASE_SYNC)).newContext() : asyncContext
  const engine = new JsSpiders(read, contextFactory, {}, sync ? readSync : undefined); engines.push(engine)
  for (let index = 0; index < 6; index++) {
    const [source] = parseRoute(JSON.stringify({ sites: [{ key: 'cold-' + index, type: 3,
      api: './spider.js', ext: { host: 'https://box.example.org/config' } }] }), 'cold-' + index, base).sources
    const catalogue = await readCustomCatalogue(source!, read, { wd: '三体', pg: '1' }, undefined, engine)
    expect(catalogue.list[0]!.vod_id).toBe('opaque-fixture-item')
    const detail = await readCustomDetail(source!, read, catalogue.list[0]!, undefined, engine)
    const [line] = customLines(source!, detail!)
    const media = await resolveCustomEpisode(source!, line!.episodes[0]!, read, undefined, engine)
    expect(media).toMatchObject({ format: 'mp4', headers: { 'x-fixture-parser': 'js' } })
  }
})

test('awaits top-level module jobs before native sync spider initialization', async () => {
  const readSync = (url: URL) => ({ url, text: url.pathname.endsWith('.js') ? `
    await Promise.resolve();
    export default class {
      async init() { await Promise.resolve(); this.token = (await req('https://vod.example.org/init')).content; }
      searchContent(keyword) {
        if (this.token !== 'ready') throw Error('init was skipped');
        return {list: [{vod_id: 'tla', vod_name: keyword}]};
      }
    }` : 'ready' })
  const read: RouteRead = async url => readSync(url)
  const [source] = parseRoute(JSON.stringify({ sites: [{ type: 3, api: './tla.js' }] }), 'tla', base).sources
  const engine = new JsSpiders(read, async () => (await newQuickJSWASMModuleFromVariant(RELEASE_SYNC)).newContext(), {}, readSync)
  engines.push(engine)
  expect((await readCustomCatalogue(source!, read, { wd: '测试', pg: '1' }, undefined, engine)).list[0]!.vod_id).toBe('tla')
})

test('executes legacy global JS spiders that have no ES module exports', async () => {
  const read: RouteRead = async url => ({ text: `var __JS_SPIDER__ = {
    search(keyword) { return {list: [{vod_id: 'legacy', vod_name: keyword}]}; }
  };`, url })
  const [source] = parseRoute(JSON.stringify({ sites: [{ type: 3, api: './legacy.js' }] }), 'legacy', base).sources
  const engine = new JsSpiders(read, asyncContext); engines.push(engine)
  expect((await readCustomCatalogue(source!, read, { wd: '测试', pg: '1' }, undefined, engine)).list[0]!.vod_id).toBe('legacy')
})

test('accepts only issued native media URLs from the configured plugin host', async () => {
  const [source] = parseRoute(JSON.stringify({ spider: jar, sites: [{ key: 'jar', type: 3, api: 'csp_Example' }] }), 'jar').sources
  const endpoint = 'http://127.0.0.1:9978'
  const path = '/api/spider/media/12345678-1234-1234-1234-123456789abc'
  const runtime = new RemoteSpiders(async () => ({ origin: endpoint, request: async () => ({ text: JSON.stringify({ url: path, type: 'hls', parse: 0 }), nativeMedia: true }) }))
  const read: RouteRead = async () => { throw Error('unexpected CMS HTTP') }
  const [line] = customLines(source!, { vod_id: 'id', vod_play_from: '线路', vod_play_url: '正片$token' })
  const media = await resolveCustomEpisode(source!, line!.episodes[0]!, read, undefined, runtime)
  expect(media).toMatchObject({ url: endpoint + path, format: 'hls', nativeMedia: true })
  expect(() => nativeMediaUrl('http://127.0.0.1:8080/private', endpoint)).toThrow()
  expect(() => nativeMediaUrl(endpoint + '/__panda/storage/private', endpoint)).toThrow()
})

test('preserves TVBox authorization and playback headers without forwarding Panda credentials or hop headers', () => {
  expect(apiHeaders({ Cookie: 'session=1', Authorization: 'Bearer source-token', Origin: 'https://source.example.org',
    'X-Panda-Token': 'private', Host: 'private', Connection: 'close', 'Content-Length': '123' })).toEqual({
    authorization: 'Bearer source-token', cookie: 'session=1', origin: 'https://source.example.org',
  })
})

test.each(['hls', 'mp4'] as const)('recognizes an extensionless %s media response returned by a remote TVBox site', async format => {
  const [source] = parseRoute(JSON.stringify({ sites: [{ key: 'remote', type: 4, api: 'https://api.example.org/spider' }] }), 'remote').sources
  const [line] = customLines(source!, { vod_id: 'id', vod_play_from: '原画', vod_play_url: '正片$opaque-token' })
  const address = 'https://media.example.org/signed/123?token=source'
  const read: RouteRead = async (url, options) => url.hostname === 'api.example.org'
    ? { url, text: JSON.stringify({ url: address, parse: 0, header: { Cookie: 'session=1' } }) }
    : (() => {
      expect(options?.headers).toMatchObject({ cookie: 'session=1', Range: 'bytes=0-2047' })
      return { url, text: format === 'hls' ? '#EXTM3U\n#EXTINF:6,\nsegment.ts' : '\0\0\0\x18ftypisom', headers: { 'content-type': 'application/octet-stream' } }
    })()
  expect(await resolveCustomEpisode(source!, line!.episodes[0]!, read)).toMatchObject({ url: address, format, headers: { cookie: 'session=1' } })
})

test('uses a TVBox type-zero web parser and preserves the media request headers it captured', async () => {
  const [source] = parseRoute(JSON.stringify({ parses: [{ type: 0, url: 'https://parser.example.org/?url=', ext: {
    header: { 'User-Agent': 'TVBox/1.0', Authorization: 'Bearer parser-test' },
  } }], sites: [{ key: 'cms', type: 1, api: 'https://cms.example.org/vod', header: { Cookie: 'site=1' } }] }), 'cms').sources
  const [line] = customLines(source!, { vod_id: 'id', vod_play_from: 'qq', vod_play_url: '正片$https://page.example.org/watch/1' })
  const spiders = { run: async () => { throw Error('Unexpected JAR request') }, sniff: async (url: URL, headers: Record<string, string>) => {
    expect(url.hostname).toBe('parser.example.org')
    expect(url.searchParams.get('url')).toBe('https://page.example.org/watch/1')
    expect(headers['user-agent']).toBe('TVBox/1.0')
    expect(headers.authorization).toBe('Bearer parser-test')
    expect(headers.cookie).toBeUndefined()
    return { url, text: JSON.stringify({ url: 'https://media.example.org/stream', type: 'hls', header: { Cookie: 'sniff=1', Referer: url.href } }) }
  } }
  const playback = await resolveCustomEpisode(source!, line!.episodes[0]!, async () => { throw Error('Unexpected JSON parser') }, undefined, spiders)
  expect(playback).toMatchObject({ url: 'https://media.example.org/stream', format: 'hls', headers: { cookie: 'sniff=1', 'user-agent': 'TVBox/1.0' } })
  expect(playback.headers.authorization).toBeUndefined()
  expect(tvBoxMediaFormat(new URL('https://parser.example.org/?url=https://media.example.org/video.mp4'))).toBeUndefined()
})

test('the iOS markup parser follows the response base and identifies media using the upstream MIME type', async () => {
  const page = new URL('https://parser.example.org/start')
  const read: RouteRead = async (url, options) => {
    if (url.href === page.href) {
      expect(options?.headers?.cookie).toBe('page=1')
      return { url: new URL('https://page.example.org/details/index.html'), text:
        '<base href="../media/"><video><source src="clip?id=1&amp;quality=hd"></video>' }
    }
    expect(url.href).toBe('https://page.example.org/media/clip?id=1&quality=hd')
    expect(options?.headers?.cookie).toBeUndefined()
    return { url, text: 'media head', headers: { 'content-type': 'video/mp4' } }
  }
  const result = await readTvBoxPage(page, { cookie: 'page=1', 'user-agent': 'Panda test' }, read)
  const payload = JSON.parse(result.text)
  expect(payload).toMatchObject({ url: 'https://page.example.org/media/clip?id=1&quality=hd', type: 'mp4', header: { 'user-agent': 'Panda test' } })
  expect(payload.header.cookie).toBeUndefined()
})

test('applies the mobile JS context limit and releases idle contexts on memory pressure', async () => {
  const script = `export default { searchContent(keyword) { return { list: [{ vod_id: keyword, vod_name: keyword }] } } }`
  const read: RouteRead = async url => ({ url, text: url.pathname.endsWith('.js') ? script : '' })
  const sources = ['one', 'two'].map(key =>
    parseRoute(JSON.stringify({ sites: [{ key, type: 3, api: './' + key + '.js' }] }), key, base).sources[0]!)
  const engine = new JsSpiders(read, asyncContext, {}, undefined, { maxContexts: 1, memoryLimitBytes: 32 * 1024 * 1024 })
  engines.push(engine)
  await engine.run(sources[0]!, { action: 'search', keyword: '甲', page: '1' })
  await engine.run(sources[1]!, { action: 'search', keyword: '乙', page: '1' })
  expect((engine as unknown as { instances: Map<string, unknown> }).instances.size).toBe(1)
  engine.releaseMemory()
  expect((engine as unknown as { instances: Map<string, unknown> }).instances.size).toBe(0)
})
