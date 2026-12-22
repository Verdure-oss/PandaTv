import { expect, test, vi } from 'vitest'
import bundled from '../resources/drpy/official-routes.json'
import { extra } from '../src/copy.extra'
import { invokeData, type Services } from '../src/main/ipc'
import { MOBILE_DRPY_MAX_SAVED_BYTES } from '../src/mobile/drpy-routes'
import { CustomRoutes, type RouteRead } from '../src/shared/custom-routes'
import { DrpyRoutes } from '../src/shared/drpy-routes'
import { isBuiltinDrpy, parseDrpyManifest } from '../src/shared/drpy-manifest'
import { sha256Hex } from '../src/shared/hash'
import { CombinedPlaybackRoutes } from '../src/shared/playback-routes'

const neverRead: RouteRead = async () => { throw new Error('Unexpected network request') }
const storage = (initial: string | null = null) => {
  const state = { value: initial }
  return { state, read: () => state.value, write: (value: string) => { state.value = value } }
}
const spider = (key: string, name: string, host = 'https://video.example.org', note = '') => ({
  key, name, type: 3, api: 'assets://panda/drpy.js',
  ext: { script: `var rule = { title: ${JSON.stringify(name)}, host: ${JSON.stringify(host)} }; // ${note}` },
})
const linkedSpider = (key: string, name: string) => ({ key, name, type: 3, api: './spider.js' })

test('bundled official DRPY site is enabled by default and persists independent site and route switches', async () => {
  const disk = storage()
  const routes = new DrpyRoutes(disk, neverRead)
  const initial = await routes.get()
  expect(initial).toMatchObject({ enabled: true, totalSites: 1, enabledSites: 1 })
  expect(initial.groups).toMatchObject([
    { id: 'official-ikanpp', name: '爱看', kind: 'builtin', enabled: true, sites: [{ name: '爱看（官方）' }] },
  ])
  await expect(routes.config('official-ikanpp')).rejects.toThrow(extra.drpyMissing)
  const first = await routes.pool()
  expect(first.sources.map(source => source.name)).toEqual(['爱看（官方）'])
  expect(first.sources.map(source => source.priority)).toEqual([512])
  const ikan = initial.groups[0]!.sites[0]!

  const off = await routes.setSiteEnabled(ikan.id, false)
  expect(off.enabledSites).toBe(0)
  expect(off.groups[0]!.sites[0]!.enabled).toBe(false)
  expect(first.signal.aborted).toBe(true)
  expect((await routes.pool()).sources).toEqual([])

  const restored = new DrpyRoutes(storage(disk.state.value), neverRead)
  expect(await restored.get()).toEqual(off)
  expect((await restored.pool()).sources).toEqual([])

  const disabled = await restored.setEnabled(false)
  expect(disabled.enabledSites).toBe(0)
  expect((await restored.pool()).sources).toEqual([])
  await restored.setEnabled(true)
  expect((await restored.get()).enabledSites).toBe(1)
})

test('disabling the built-in route does not disable an uploaded rule, even after restart', async () => {
  const disk = storage()
  const routes = new DrpyRoutes(disk, neverRead)
  await routes.setEnabled(false)
  const saved = await routes.upload('独立配置', JSON.stringify(spider('ikanpp-official', '爱看（官方）')))
  expect(saved).toMatchObject({ enabled: false, enabledSites: 1 })
  const restored = new DrpyRoutes(disk, neverRead)
  expect(await restored.get()).toEqual(saved)
  expect((await restored.pool()).sources.map(isBuiltinDrpy)).toEqual([false])
  const legacy = new DrpyRoutes(storage(JSON.stringify({ ...JSON.parse(disk.state.value!), version: 1 })), neverRead)
  expect((await legacy.pool()).sources).toEqual([])
  await restored.setEnabled(true)
  expect((await restored.pool()).sources.map(isBuiltinDrpy)).toEqual([true, false])
  await restored.setGroupEnabled(saved.groups[1].id, false)
  expect((await restored.pool()).sources.map(isBuiltinDrpy)).toEqual([true])
})

test('a new DRPY manifest updates the ordered built-ins independently of private site choices and uploads', async () => {
  const disk = storage()
  const original = new DrpyRoutes(disk, neverRead)
  const ikan = (await original.get()).groups[0].sites[0]
  await original.setSiteEnabled(ikan.id, false)
  await original.upload('本地', JSON.stringify(spider('mine', '我的线路')))
  const previous = disk.state.value
  const cache = storage()
  const updated = JSON.stringify({ version: bundled.version + 1, sites: [
    { ...spider('low', '低优先级'), priority: 10 },
    { ...spider('disabled', '已下线'), enabled: false },
    { ...bundled.sites[0], name: '爱看新版' },
    { ...spider('first', '首选'), priority: 50 },
  ] })
  const io = {
    read: async () => cache.read(), write: async (text: string) => cache.write(text),
    download: vi.fn().mockResolvedValueOnce(updated).mockResolvedValueOnce('invalid').mockResolvedValueOnce(JSON.stringify(bundled)),
  }
  const routes = new DrpyRoutes(disk, neverRead, io)
  const [snapshot, concurrent] = await Promise.all([routes.get(), routes.get()])
  expect(io.download).toHaveBeenCalledOnce()
  expect(concurrent).toEqual(snapshot)
  expect(snapshot.groups.map(group => group.name)).toEqual(['爱看', '首选', '低优先级', '本地'])
  expect(snapshot.groups[0].sites[0]).toMatchObject({ id: ikan.id, name: '爱看新版', enabled: false })
  await expect(routes.config('official-first')).rejects.toThrow(extra.drpyMissing)
  expect((await routes.pool()).sources.map(source => source.name)).toEqual(['首选', '低优先级', '我的线路'])
  expect(disk.state.value).toBe(previous)
  for (const reason of ['malformed', 'older']) {
    const restored = new DrpyRoutes(disk, neverRead, io)
    expect(await restored.get(), reason).toEqual(snapshot)
    expect(cache.state.value).toBe(updated)
  }
})

test('playback uses local DRPY rules during a slow refresh and retires a removed source on the next lookup', async () => {
  let finish!: (text: string) => void
  const pending = new Promise<string>(resolve => { finish = resolve })
  const routes = new DrpyRoutes(storage(), neverRead, {
    download: () => pending, read: async () => null, write: async () => {},
  })
  const first = await routes.pool()
  expect(first.sources.map(source => source.name)).toEqual(['爱看（官方）'])
  const refreshed = routes.get()
  await routes.upload('独立分组', JSON.stringify(spider('local', '本地站点')))
  const active = await routes.pool()
  finish(JSON.stringify({ version: bundled.version + 1, sites: [] }))
  expect((await refreshed).groups.map(group => group.name)).toEqual(['独立分组'])
  expect(active.signal.aborted).toBe(true)
  expect((await routes.pool()).sources.map(source => source.name)).toEqual(['本地站点'])
})

test('a desktop override skips the CDN and invalid or duplicate official sites cannot replace working rules', async () => {
  const site = spider('new', '本机站点')
  const local = JSON.stringify({ version: bundled.version, sites: [site] })
  const download = vi.fn()
  const routes = new DrpyRoutes(storage(), neverRead, {
    override: async () => local, download, read: async () => null, write: async () => {},
  })
  expect((await routes.get()).groups.map(group => group.name)).toEqual(['本机站点'])
  expect(download).not.toHaveBeenCalled()
  for (const invalid of [site, { ...site, key: 'other', groupId: 'official-new' },
    { ...site, key: 'other', groupId: 'user' }, { ...site, key: 'other', priority: 'bad' },
    { ...site, key: 'other', enabled: 'false' }, { ...site, key: 'other', ext: {} },
    { ...site, key: 'other', api: 'https://127.0.0.1/a.js' }, { ...site, key: 'other', type: 1 }]) {
    expect(() => parseDrpyManifest(JSON.stringify({ version: 2, sites: [site, invalid] }))).toThrow()
  }
})

test('a local DRPY script keeps its source, site switch and group after editing and restarting', async () => {
  const disk = storage()
  const routes = new DrpyRoutes(disk, neverRead)
  const script = '\uFEFF// 自编规则\nconst rule = { title: "我的站", host: "https://video.example.org" };\n'
  const result = await routes.upload('我的线路', script)
  const group = result.groups.find(entry => entry.kind === 'local')!
  expect(group.sites).toMatchObject([{ name: '我的站', host: 'video.example.org' }])
  const site = group.sites[0]
  const source = (await routes.pool()).sources.find(entry => entry.key === site.sourceKey)!
  expect(source.api).toBe('assets://panda/drpy.js')
  expect(JSON.parse(source.custom.plugin!.ext)).toEqual({ script })
  await routes.setSiteEnabled(site.id, false)
  const edited = script.replace('我的站', '新站名')
  await routes.upload('我的线路', edited)
  const restored = new DrpyRoutes(disk, neverRead)
  expect(await restored.config(group.id)).toBe(edited)
  expect((await restored.get()).groups.find(entry => entry.id === group.id)?.sites)
    .toMatchObject([{ id: site.id, name: '新站名', enabled: false }])
  const before = disk.read()
  await expect(restored.upload('我的线路', 'import {dual} from "./dual.js"; export default dual({})')).rejects.toThrow()
  await expect(restored.upload('我的线路', 'var rule = {')).rejects.toThrow()
  await expect(restored.upload('我的线路', edited + '\\'.repeat(1_100_000))).rejects.toThrow(extra.drpyStorageLimit)
  expect(disk.read()).toEqual(before)
})

test('uploads single-site and multi-site DRPY JSON, updates by name and preserves disabled sites', async () => {
  const disk = storage()
  const routes = new DrpyRoutes(disk, neverRead)
  const single = await routes.upload('单站配置', JSON.stringify(spider('one', '单站')))
  expect(single.groups.find(group => group.kind === 'local')).toMatchObject({ name: '单站配置', enabled: true })
  const local = single.groups.find(group => group.kind === 'local')!
  const site = local.sites[0]!
  await routes.setSiteEnabled(site.id, false)
  const updated = await routes.upload('单站配置', JSON.stringify(spider('one', '单站新版', 'https://new.example.org', 'v2')))
  const updatedGroup = updated.groups.find(group => group.kind === 'local')!
  expect(updatedGroup).toMatchObject({ id: local.id, enabled: true })
  expect(updatedGroup.sites[0]).toMatchObject({ id: site.id, name: '单站新版', host: 'new.example.org', enabled: false })

  const multi = await routes.upload('多站配置', JSON.stringify({ name: '多站分组', sites: [
    spider('two', '站点二', 'https://two.example.org'), spider('three', '站点三', 'https://three.example.org'),
  ] }))
  expect(multi.groups.find(group => group.name === '多站配置')!.sites.map(row => row.name)).toEqual(['站点二', '站点三'])
  const pool = await routes.pool()
  expect(pool.sources.map(source => source.name)).toContain('站点二')
  expect(pool.sources.map(source => source.name)).not.toContain('单站新版')
})

test('DRPY upload rejects CMS, JAR and collection-only TVBox configurations', async () => {
  const routes = new DrpyRoutes(storage(), neverRead)
  for (const config of [
    { sites: [{ key: 'cms', name: '采集', type: 1, api: 'https://cms.example.org/api.php/provide/vod/' }] },
    { sites: [{ key: 'jar', name: '插件', type: 3, api: 'csp_ExampleGuard' }], spider: 'https://cdn.example.org/spider.jar' },
    { sites: [spider('js', '脚本')], jar: 'https://cdn.example.org/spider.jar' },
    { sites: [{ ...spider('js', '脚本'), jar: 'https://cdn.example.org/spider.jar' }] },
    { sites: [{ key: 'missing', name: '缺脚本', type: 3, api: 'assets://panda/drpy.js' }] },
  ]) await expect(routes.upload('无效', JSON.stringify(config))).rejects.toThrow(extra.drpyUnsupported)
  await expect(routes.upload('重复', JSON.stringify({ sites: [spider('dup', '重复一'), spider('dup', '重复二')] })))
    .rejects.toThrow(extra.drpyDuplicate)
  await expect(routes.upload('格式', 'not json')).rejects.toThrow(extra.drpyFormat)
  expect((await routes.get()).groups.filter(group => group.kind !== 'builtin')).toEqual([])
})

test('remote DRPY scripts refresh from the original address and keep the last working source on failure', async () => {
  const url = 'https://example.org/rules/script.js?channel=stable'
  const final = new URL('https://cdn.example.org/current.js')
  const disk = storage()
  let script = spider('remote', '示例站点').ext.script
  const read: RouteRead = async target => {
    expect(target.href).toBe(url)
    return { url: final, text: script }
  }
  const routes = new DrpyRoutes(disk, read)
  const added = await routes.upload('', url)
  const group = added.groups.find(entry => entry.kind === 'remote')!
  expect(group).toMatchObject({ name: '示例站点', url, sites: [{ host: 'video.example.org' }] })
  expect(JSON.parse(disk.read()!).groups[0]).toMatchObject({ url, baseUrl: final.href })
  await routes.setSiteEnabled(group.sites[0].id, false)
  script = spider('remote', '新站名', 'https://v2.example.org').ext.script
  const restored = new DrpyRoutes(disk, read)
  const updated = await restored.refresh(group.id)
  expect(updated.groups.find(entry => entry.id === group.id)).toMatchObject({
    name: group.name, url, sites: [{ id: group.sites[0].id, enabled: false, name: '新站名', host: 'v2.example.org' }],
  })
  const working = script
  const saved = disk.read()
  for (script of ['<html>error</html>', JSON.stringify(spider('new', '配置'))]) {
    await expect(restored.refresh(group.id)).rejects.toThrow(extra.drpyScriptFormat)
    expect(disk.read()).toBe(saved)
  }
  const offline = new DrpyRoutes(disk, neverRead)
  await expect(offline.refresh(group.id)).rejects.toThrow(extra.drpyNetwork)
  expect(await offline.config(group.id)).toBe(working)
})

test('remote DRPY JSON updates atomically and keeps group identity and site switches', async () => {
  let revision = 1
  let offline = false
  let requests = 0
  const url = 'https://raw.githubusercontent.com/panda/example/main/drpy.json'
  const read: RouteRead = async target => {
    expect(target.href).toBe(url)
    requests++
    if (offline) throw new Error('offline')
    return { url: target, text: JSON.stringify({ name: '远程分组', sites: [spider('remote', '远程站点', `https://v${revision}.example.org`)] }) }
  }
  const disk = storage()
  const routes = new DrpyRoutes(disk, read)
  const added = await routes.upload('', url)
  const group = added.groups.find(entry => entry.kind === 'remote')!
  expect(group).toMatchObject({ name: '远程分组', url, enabled: true })
  const site = group.sites[0]!
  await routes.setSiteEnabled(site.id, false)
  revision = 2
  const refreshed = await routes.refresh(group.id)
  const updated = refreshed.groups.find(entry => entry.id === group.id)!
  expect(updated.sites[0]).toMatchObject({ id: site.id, host: 'v2.example.org', enabled: false })
  expect(await routes.config(group.id)).toContain('v2.example.org')
  const before = disk.state.value
  offline = true
  await expect(routes.refresh(group.id)).rejects.toThrow(extra.drpyNetwork)
  expect(disk.state.value).toBe(before)
  expect(requests).toBe(3)
  await expect(routes.remove('official-ikanpp')).rejects.toThrow(extra.drpyBuiltInLocked)
})

test('remote DRPY uses the redirected final URL as its saved relative base without changing the subscription URL', async () => {
  const subscription = 'https://raw.githubusercontent.com/panda/example/main/routes.json'
  let final = new URL('https://cdn.example.org/releases/v1/routes.json')
  const config = JSON.stringify({ name: '重定向分组', sites: [linkedSpider('remote', '远程站点')] })
  const read: RouteRead = async target => {
    expect(target.href).toBe(subscription)
    return { url: final, text: config }
  }
  const disk = storage()
  const routes = new DrpyRoutes(disk, read)
  const added = await routes.upload('', subscription)
  const group = added.groups.find(entry => entry.kind === 'remote')!
  expect(group).toMatchObject({ name: '重定向分组', url: subscription, enabled: true })
  expect((await routes.pool()).sources.find(source => source.name === '远程站点')?.api)
    .toBe('https://cdn.example.org/releases/v1/spider.js')
  expect(JSON.parse(disk.state.value!).groups[0]).toMatchObject({ url: subscription, baseUrl: final.href })

  const restoredDisk = storage(disk.state.value)
  const restored = new DrpyRoutes(restoredDisk, read)
  expect((await restored.get()).groups.find(entry => entry.kind === 'remote')).toMatchObject({ url: subscription })
  expect((await restored.pool()).sources.find(source => source.name === '远程站点')?.api)
    .toBe('https://cdn.example.org/releases/v1/spider.js')

  final = new URL('https://cdn.example.net/releases/v2/routes.json')
  const refreshed = await restored.refresh(group.id)
  expect(refreshed.groups.find(entry => entry.id === group.id)).toMatchObject({ url: subscription })
  expect((await restored.pool()).sources.find(source => source.name === '远程站点')?.api)
    .toBe('https://cdn.example.net/releases/v2/spider.js')
  expect(JSON.parse(restoredDisk.state.value!).groups[0]).toMatchObject({ url: subscription, baseUrl: final.href })
  const afterRestart = new DrpyRoutes(storage(restoredDisk.state.value), neverRead)
  expect((await afterRestart.pool()).sources.find(source => source.name === '远程站点')?.api)
    .toBe('https://cdn.example.net/releases/v2/spider.js')
})

test('legacy remote DRPY data keeps its subscription fallback and is overwritten by refresh and re-import', async () => {
  const subscription = 'https://raw.githubusercontent.com/panda/example/main/legacy.json'
  const id = sha256Hex('drpy-remote\n' + subscription).slice(0, 24)
  const config = JSON.stringify({ name: '旧远程分组', sites: [linkedSpider('legacy', '旧远程站点')] })
  const legacy = JSON.stringify({
    version: 2, enabled: true, disabledSites: [],
    groups: [{ id, name: '旧远程分组', kind: 'remote', url: subscription, configText: config, enabled: true, disabledSites: [] }],
  })
  let final = new URL('https://cdn.example.org/releases/v1/legacy.json')
  const read: RouteRead = async target => {
    expect(target.href).toBe(subscription)
    return { url: final, text: config }
  }
  const disk = storage(legacy)
  const routes = new DrpyRoutes(disk, read)
  expect((await routes.pool()).sources.find(source => source.name === '旧远程站点')?.api)
    .toBe('https://raw.githubusercontent.com/panda/example/main/spider.js')

  await routes.refresh(id)
  expect(JSON.parse(disk.state.value!).groups[0]).toMatchObject({ url: subscription, baseUrl: final.href })
  expect((await routes.pool()).sources.find(source => source.name === '旧远程站点')?.api)
    .toBe('https://cdn.example.org/releases/v1/spider.js')

  final = new URL('https://cdn.example.net/releases/v2/legacy.json')
  await routes.upload('', subscription)
  const stored = JSON.parse(disk.state.value!) as { groups: Array<Record<string, unknown>> }
  expect(stored.groups).toHaveLength(1)
  expect(stored.groups[0]).toMatchObject({ url: subscription, baseUrl: final.href })
  expect((await routes.pool()).sources.find(source => source.name === '旧远程站点')?.api)
    .toBe('https://cdn.example.net/releases/v2/spider.js')
  const restored = new DrpyRoutes(storage(disk.state.value), neverRead)
  expect((await restored.pool()).sources.find(source => source.name === '旧远程站点')?.api)
    .toBe('https://cdn.example.net/releases/v2/spider.js')
})

test('mobile DRPY saved state is limited to the 8 MiB loopback storage body', async () => {
  expect(MOBILE_DRPY_MAX_SAVED_BYTES).toBe(8 * 1024 * 1024)
  const disk = storage()
  const routes = new DrpyRoutes(disk, neverRead, undefined, { maxSavedBytes: MOBILE_DRPY_MAX_SAVED_BYTES })
  const config = (index: number) => JSON.stringify({
    name: `配置${index}`,
    sites: [spider(`mobile-${index}`, `站点${index}`, 'https://video.example.org', 'x'.repeat(1_900_000))],
  })
  for (let index = 0; index < 4; index++) await routes.upload(`分组${index}`, config(index))
  const before = disk.state.value
  await expect(routes.upload('分组4', config(4))).rejects.toThrow(extra.drpyStorageLimit)
  expect(disk.state.value).toBe(before)
})

test('combined pool exposes third-party and DRPY sources together and invalidates when DRPY changes', async () => {
  const custom = new CustomRoutes(storage(), neverRead, undefined, { customRoutesUnsupportedMessage: extra.customRouteUnsupportedDevice })
  const drpy = new DrpyRoutes(storage(), neverRead)
  const combined = new CombinedPlaybackRoutes(custom, drpy)
  const first = await combined.pool()
  expect(first.builtInEnabled).toBe(true)
  expect(first.sources.map(source => source.name)).toEqual(['爱看（官方）'])
  await custom.setEnabled(null, false)
  const second = await combined.pool()
  expect(second.builtInEnabled).toBe(false)
  expect(second.sources).toHaveLength(1)
  expect(first.signal.aborted).toBe(true)
  const snapshot = await drpy.get()
  await drpy.setEnabled(false)
  expect(second.signal.aborted).toBe(true)
  expect((await combined.pool()).sources).toEqual([])
  expect(snapshot.groups).toHaveLength(1)
})

test('restricted clients keep the third-party source switch but ignore saved TVBox routes and reject mutations', async () => {
  const disk = storage(JSON.stringify({
    version: 3, builtInEnabled: false, routes: [{
      id: 'a'.repeat(24), name: '旧 TVBox', enabled: true, children: [], sources: [{
        key: 'custom-old', api: 'https://cms.example.org/api.php/provide/vod/', name: '旧源', enabled: true, priority: 1,
        adPaths: [], fingerprints: [], custom: { type: 1, headers: {} },
      }],
    }],
  }))
  const routes = new CustomRoutes(disk, neverRead, undefined, { customRoutesUnsupportedMessage: extra.customRouteUnsupportedDevice })
  expect(await routes.get()).toEqual({ builtInEnabled: false, routes: [] })
  expect((await routes.pool()).sources).toEqual([])
  await expect(routes.add('添加', '{}')).rejects.toThrow(extra.customRouteUnsupportedDevice)
  await expect(routes.setEnabled('a'.repeat(24), true)).rejects.toThrow(extra.customRouteUnsupportedDevice)
  await routes.setEnabled(null, true)
  expect((await routes.get()).builtInEnabled).toBe(true)
})

test('reserved DRPY site ids cannot collide with the bundled official id', async () => {
  const routes = new DrpyRoutes(storage(), neverRead)
  const official = (await routes.get()).groups.flatMap(group => group.sites)
  expect(official.every(site => /^drpy-[a-f0-9]{24}$/.test(site.id))).toBe(true)
  expect(new Set(official.map(site => site.id)).size).toBe(official.length)
})

test('IPC accepts playback line keys when the player selects or prepares a source switch', async () => {
  const choice = 'custom-a1b2c3d4e5f6a7b8c9d0e1f2/line/' + 'a'.repeat(24)
  const seen: Array<string | undefined> = []
  const playback = {
    resolve: async (_item: unknown, _episode: number, _quality: unknown, _retry: boolean, _hints: unknown, from?: string) => {
      seen.push(from)
      return { url: 'https://player.example.org/video.mp4', format: 'mp4', sourceKey: 'custom-a1b2c3d4e5f6a7b8c9d0e1f2' }
    },
  }
  const services = {
    data: {
      subject: async (id: string) => ({ id, title: '回归影片', type: 'movie', year: 2023, genres: [], poster: null, backdrop: null }),
      getMetadata: () => undefined,
    },
    playback,
  } as unknown as Services
  await invokeData('data.playbackFrom', ['db-1', 1, choice, '1080P'], services)
  await invokeData('playback.prepareSwitch', ['db-1', 1, { quality: '1080P', from: choice }], services)
  expect(seen).toEqual([choice, choice])
})
