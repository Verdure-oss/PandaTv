import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { choose, clickPlayerControl, clickPlayerLocator, contrast, fixtureDesktop, openFixturePlayer, playing, resize, screenshot, windowScreenshot } from './quality-desktop'
import { fmt, t } from '../src/contract/copy'
import { extra } from '../src/copy.extra'

let desktop: Awaited<ReturnType<typeof fixtureDesktop>>
test.beforeEach(async ({}, info) => { desktop = await fixtureDesktop(info.title.replace(/[^a-z0-9]/gi, '-').slice(0, 60)) })
test.afterEach(async ({}, info) => {
  if (!desktop) return
  if (info.status !== info.expectedStatus) await screenshot(desktop.page, join(desktop.dir, 'failure.png')).catch(() => {})
  try { expect(desktop.errors).toEqual([]) } finally { await desktop.close() }
})

test('desktop remains responsive after diagnostic streams report a broken pipe', async () => {
  const { app, page } = desktop
  await app.evaluate(() => new Promise<void>(resolve => setImmediate(() => {
    process.stdout.emit('error', Object.assign(new Error('Broken stdout pipe'), { code: 'EPIPE' }))
    process.stderr.emit('error', Object.assign(new Error('Broken stderr pipe'), { code: 'EPIPE' }))
    console.info('[source]', 'test source unavailable')
    console.error('[startup]', 'test diagnostic')
    resolve()
  })))
  await page.locator('a[href="#/settings"]').click()
  await expect(page.getByRole('button', { name: extra.routeManage, exact: true })).toBeVisible()
  expect(await page.evaluate(() => window.panda.user.get())).toHaveProperty('settings')
})

test('desktop exposes readonly built-in DRPY and third-party settings without TVBox import or TV pairing', async () => {
  const { page, dir } = desktop
  await page.locator('a[href="#/settings"]').click()
  expect(await page.evaluate(() => ({
    add: typeof window.panda.routes.add,
    plugins: typeof window.panda.routes.plugins,
    cloud: typeof window.panda.routes.cloudDrives,
    drpy: typeof window.panda.drpy.upload,
  }))).toEqual({ add: 'undefined', plugins: 'undefined', cloud: 'undefined', drpy: 'function' })
  await page.getByRole('button', { name: extra.routeManage, exact: true }).click()
  const settings = page.getByRole('dialog', { name: extra.routeManageTitle })
  await expect(settings.getByRole('button', { name: '禁用「内置第三方片源」', exact: true })).toBeVisible()
  await expect(settings.getByRole('button', { name: extra.customRouteAdd, exact: true })).toBeVisible()
  const builtInLine = '内置 DRPY 线路'
  expect(extra.drpyLine).toBe(builtInLine)
  const drpyRow = settings.locator('.route-settings__body > .setrow').filter({ hasText: builtInLine })
  await expect(settings.locator('.route-settings__body > .setrow').first()).toContainText(builtInLine)
  await expect(drpyRow.locator('button')).toHaveText([extra.customRouteView, extra.customRouteEnable])
  await drpyRow.getByRole('button', { name: fmt(extra.customRouteViewNamed, { name: builtInLine }), exact: true }).click()
  const drpyView = page.getByRole('dialog', { name: extra.drpyViewTitle })
  await expect(drpyView.locator('.setrow').first()).toContainText(builtInLine)
  await expect(drpyView.locator('.setrow').first()).toContainText(extra.drpyBuiltInDisabled)
  await expect(drpyView.getByText('内置 DRPY 线路仅供查看', { exact: false })).toHaveCount(0)
  await expect(drpyView.locator('.drpy-list button, .drpy-list textarea')).toHaveCount(0)
  await expect(drpyView.locator('.drpy-group')).toHaveCount(1)
  await expect(drpyView.locator('.drpy-site')).toHaveCount(1)
  const ikanGroup = drpyView.locator('.drpy-group').filter({ hasText: '爱看' })
  const ikan = ikanGroup.locator('.drpy-site')
  await expect(ikan).toBeVisible()
  await expect(ikan).toContainText(extra.drpySiteDisabled)
  const cached = JSON.parse(readFileSync(join(dir, 'user-data', 'default-drpy-v1.json'), 'utf8'))
  expect(cached.sites[0].key).toBe('ikanpp-official')
  await drpyView.getByRole('button', { name: t.action.back, exact: true }).click()
  await expect(settings).toBeVisible()
  await drpyRow.getByRole('button', { name: fmt(extra.customRouteEnableNamed, { name: builtInLine }), exact: true }).click()
  await expect(drpyRow.getByRole('button', { name: fmt(extra.customRouteDisableNamed, { name: builtInLine }), exact: true })).toBeVisible()
  const saved = JSON.parse(readFileSync(join(dir, 'user-data', 'drpy-routes-v1.json'), 'utf8'))
  expect(saved.enabled).toBe(true)
  expect(saved.disabledSites).toEqual([])
  expect(saved.groups).toEqual([])
})

test('home carousel keeps the selected film and an explicit pause through feed refreshes', async () => {
  const { app, page, dir } = desktop
  await page.locator('.hero__thumb').nth(2).waitFor()
  // The initial IPC reply contains just the top of the page. Wait for the last
  // shelf so a late startup update cannot overwrite the simulated refresh.
  await page.locator('.shelf a[href="#/channel/doc"]').waitFor({ state: 'attached' })
  const feed = await page.evaluate(() => window.panda.data.home())
  const selected = feed.hero[1]!
  const thumb = page.getByRole('button', { name: selected.title, exact: true })
  await thumb.click()
  await page.locator('.hero__autoplay').click()
  await page.mouse.move(1, 1)
  await page.getByRole('combobox').focus()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: extra.carouselPlay })).toBeVisible({ timeout: 2500 })
  await app.evaluate(({ BrowserWindow }, data) => BrowserWindow.getAllWindows()[0].webContents.send('panda:home', data),
    { ...feed, hero: [...feed.hero].reverse() })
  await expect(page.locator('.hero__thumb').first()).toHaveAttribute('aria-label', feed.hero.at(-1)!.title)
  await expect(page.locator('.hero__title')).toHaveText(selected.title)
  await expect(thumb).toHaveAttribute('aria-current', 'true')
  await expect(page.locator('.hero__thumb[data-active] .hero__timer')).toHaveCSS('animation-play-state', 'paused')

  await resize(app, 1080, 640, 1.5)
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(720)
  const geometry = await page.locator('.hero').evaluate(el => {
    const body = el.querySelector('.hero__body')!.getBoundingClientRect()
    const pager = el.querySelector('.hero__pager')!.getBoundingClientRect()
    return { overlap: body.right > pager.left && body.bottom > pager.top && body.top < pager.bottom,
      left: pager.left, right: pager.right, viewport: innerWidth }
  })
  const layout = await page.locator('body,#root,.app,.scroll__viewport,.page,.hero,.hero__body,.hero__pager,.nav,.search').evaluateAll(elements =>
    elements.map(el => ({ element: el.className || el.tagName, rect: el.getBoundingClientRect().toJSON(), scrollLeft: el.scrollLeft, scrollWidth: el.scrollWidth, grid: getComputedStyle(el).gridTemplateColumns })))
  writeFileSync(join(dir, 'home-layout.json'), JSON.stringify(layout, null, 2))
  expect(geometry.overlap).toBe(false)
  expect(geometry.left).toBeGreaterThanOrEqual(0)
  expect(geometry.right).toBeLessThanOrEqual(geometry.viewport + 1)
  await expect.poll(() => page.locator('.scroll__viewport').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await screenshot(page, join(dir, 'home-compact.png'), app)
  await page.getByRole('button', { name: extra.carouselPlay }).click()
  await page.mouse.move(1, 1)
  const timer = page.locator('.hero__thumb[data-active] .hero__timer')
  await expect(timer).toHaveCSS('animation-play-state', 'running')
  await page.keyboard.press('Tab')
  await expect(timer).toHaveCSS('animation-play-state', 'paused')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(page.locator('.hero__autoplay')).toBeHidden()
  await expect(page.locator('.hero__thumb[data-active] .hero__timer')).toHaveCSS('animation-name', 'none')
  await page.getByRole('button', { name: feed.hero[0]!.title, exact: true }).click()
  await expect(page.locator('.hero__title')).toHaveText(feed.hero[0]!.title)
})

test('settings checks and downloads the published platform installer through the production bridge', async () => {
  const { app, page, network, dir } = desktop
  const isWin = process.platform === 'win32'
  const expectedAsset = isWin
    ? 'Panda-9.9.0-Setup.exe'
    : process.platform === 'darwin'
      ? `Panda-9.9.0-mac-${process.arch === 'arm64' ? 'arm64' : 'x64'}.dmg`
      : (!process.env.APPIMAGE && existsSync('/usr/bin/dpkg') ? 'Panda-9.9.0-linux-amd64.deb' : 'Panda-9.9.0-linux-x86_64.AppImage')
  const destination = join(dir, 'user-data', 'updates', expectedAsset)
  await page.locator('a[href="#/settings"]').click()
  await page.getByRole('button', { name: t.settings.checkUpdate }).click()
  await expect(page.getByText('发现新版本 9.9.0')).toBeVisible({ timeout: 5000 })
  await expect(page.getByRole('button', { name: extra.openReleases })).toBeVisible()
  await screenshot(page, join(dir, 'settings-update.png'), app)
  await page.getByRole('button', { name: extra.updateDownload }).click()
  const dialog = page.getByRole('alertdialog')
  const readyConfirm = (isWin ? extra.updateReadyConfirm : extra.updateReadyOpenConfirm).replace('{v}', '9.9.0')
  const actionLabel = isWin ? extra.updateInstallNow : extra.updateOpenPackage
  await expect(dialog.getByText(readyConfirm)).toBeVisible()
  await expect(dialog.getByRole('button', { name: actionLabel })).toBeVisible()
  expect(readFileSync(destination, 'utf8')).toBe('Panda update download fixture\n')
  expect(network.calls.filter(call => call.path.endsWith(expectedAsset)).map(call => call.host)).toEqual(['gh-proxy.com'])
  await dialog.getByRole('button', { name: t.action.cancel }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('button', { name: actionLabel })).toBeVisible()
})

test('desktop imports local and remote DRPY scripts, refreshes and plays while built-in DRPY is disabled', async () => {
  const { page, network } = desktop
  const savedPath = join(desktop.dir, 'user-data', 'drpy-routes-v1.json')
  await page.locator('a[href="#/settings"]').click()
  await page.getByRole('button', { name: extra.routeManage, exact: true }).click()
  const settings = page.getByRole('dialog', { name: extra.routeManageTitle })
  const builtInLine = '内置 DRPY 线路'
  expect(extra.drpyLine).toBe(builtInLine)
  const drpyRow = settings.locator('.route-settings__body > .setrow').filter({ hasText: builtInLine })
  await expect(drpyRow.locator('button')).toHaveText([extra.customRouteView, extra.customRouteEnable])
  const add = settings.getByRole('button', { name: extra.customRouteAdd, exact: true })
  await expect(add).toBeVisible()
  await add.click()

  let addDialog = page.getByRole('dialog', { name: extra.customRouteAddTitle })
  await expect(addDialog.getByRole('tab')).toHaveCount(0)
  expect(extra.customRouteAddDrpy).toBe('DRPY 线路')
  await expect(addDialog.getByText('DRPY 线路', { exact: true })).toBeVisible()
  await expect(addDialog.getByRole('heading', { name: extra.drpyUploadPrimaryTitle, exact: true })).toBeVisible()
  await expect(addDialog.getByText(extra.drpyUploadIntro, { exact: true })).toBeVisible()
  const uploadButton = addDialog.getByRole('button', { name: extra.drpyUploadFile, exact: true })
  await expect(uploadButton).toBeVisible()
  await expect(uploadButton).toBeEnabled()
  await addDialog.getByLabel(extra.drpyConfigInput).fill('https://c.catalog.qa.example.org/drpy.js')
  await addDialog.getByLabel(extra.drpyConfigName).fill('远程 DRPY')
  await addDialog.getByRole('button', { name: extra.drpyUploadSubmit, exact: true }).click()
  await expect(settings).toBeVisible()

  const remoteRow = settings.locator('.route-settings__body > .setrow').filter({ hasText: '远程 DRPY' })
  await expect(remoteRow).toBeVisible()
  await expect(remoteRow.locator('button')).toHaveText([extra.customRouteView, extra.customRouteDisable])
  await expect(remoteRow).not.toContainText('catalog.qa.example.org')
  await remoteRow.getByRole('button', { name: fmt(extra.customRouteViewNamed, { name: '远程 DRPY' }), exact: true }).click()

  let detail = page.getByRole('dialog', { name: extra.drpyDetailTitle })
  await expect(detail.getByLabel(extra.drpyRemoteUrl)).toHaveValue('https://c.catalog.qa.example.org/drpy.js')
  await expect(detail.getByLabel(extra.drpyConfigText)).toHaveValue(/a\.catalog\.qa\.example\.org/)
  const disableRemoteSite = fmt(extra.drpyDisableSiteNamed, { name: '远程站点' })
  const enableRemoteSite = fmt(extra.drpyEnableSiteNamed, { name: '远程站点' })
  await detail.getByRole('button', { name: disableRemoteSite, exact: true }).click()
  await expect(detail.getByRole('button', { name: enableRemoteSite, exact: true })).toBeVisible()
  await detail.getByRole('button', { name: enableRemoteSite, exact: true }).click()
  await expect(detail.getByRole('button', { name: disableRemoteSite, exact: true })).toBeVisible()
  await detail.getByRole('button', { name: t.action.back, exact: true }).click()
  await expect(settings).toBeVisible()

  network.state.drpyHost = 'https://b.catalog.qa.example.org'
  await remoteRow.getByRole('button', { name: fmt(extra.customRouteViewNamed, { name: '远程 DRPY' }), exact: true }).click()
  detail = page.getByRole('dialog', { name: extra.drpyDetailTitle })
  await expect(detail.getByLabel(extra.drpyConfigText)).toHaveValue(/a\.catalog\.qa\.example\.org/)
  await detail.getByRole('button', { name: fmt(extra.drpyRefreshNamed, { name: '远程 DRPY' }), exact: true }).click()
  await expect(detail.getByLabel(extra.drpyConfigText)).toHaveValue(/b\.catalog\.qa\.example\.org/)
  await detail.getByRole('button', { name: t.action.back, exact: true }).click()
  await expect(settings).toBeVisible()

  const script = [
    'var rule = {',
    "  title: '本地站点', host: 'https://b.catalog.qa.example.org',",
    "  class_name: '电影&剧集', class_url: 'movie&tv', searchUrl: '/search?q=**',",
    "  搜索: async function(input, ctx) { return { page: 1, pagecount: 1, list: [{ vod_id: '1', vod_name: '回归剧集' }] }; },",
    "  二级: async function(input, ctx) { return { vod_id: '1', vod_name: '回归剧集', vod_year: '2023', type_name: '电视剧', vod_play_from: 'DRPY 官方', vod_play_url: '第1集$entry' }; },",
    "  lazy: async function(input, ctx) { return { parse: 0, url: 'https://b.media.qa.example.org/drpy.mp4' }; },",
    '};',
  ].join('\n')
  await settings.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  addDialog = page.getByRole('dialog', { name: extra.customRouteAddTitle })
  const file = addDialog.locator('input[type=file]')
  await expect(file).toHaveAttribute('accept', /^\.js,/)
  const oldConfig = JSON.stringify({ key: 'local', type: 3, api: 'assets://panda/drpy.js', ext: { script } })
  await addDialog.getByLabel(extra.drpyConfigInput).fill(oldConfig)
  await addDialog.getByRole('button', { name: extra.drpyUploadSubmit, exact: true }).click()
  await expect(addDialog.getByRole('alert')).toHaveText(extra.drpyScriptFormat)
  await file.setInputFiles({ name: 'local-drpy.json', mimeType: 'application/json', buffer: Buffer.from(oldConfig) })
  await expect(addDialog.getByRole('alert')).toHaveText(extra.drpyFileType)
  await expect(addDialog.getByRole('button', { name: extra.drpyUploadSubmit })).toBeDisabled()
  await file.setInputFiles({
    name: 'local-drpy.js', mimeType: 'text/javascript', buffer: Buffer.from(script),
  })
  await expect(addDialog.getByLabel(extra.drpyConfigInput)).toHaveValue(script)
  await expect(addDialog.getByLabel(extra.drpyConfigName)).toHaveValue('local-drpy')
  await expect(addDialog.getByText(fmt(extra.drpyFileSelected, { name: 'local-drpy.js' }), { exact: true })).toBeVisible()
  const uploadBox = await addDialog.getByRole('button', { name: extra.drpyUploadFile, exact: true }).boundingBox()
  const textareaBox = await addDialog.getByLabel(extra.drpyConfigInput).boundingBox()
  expect(uploadBox && textareaBox).toBeTruthy()
  expect(uploadBox!.y).toBeLessThan(textareaBox!.y)
  await addDialog.getByRole('button', { name: extra.drpyUploadSubmit, exact: true }).click()
  await expect(settings).toBeVisible()

  const localRow = settings.locator('.route-settings__body > .setrow').filter({ hasText: 'local-drpy' })
  await expect(localRow).toBeVisible()
  await expect(localRow).not.toContainText('本地站点')
  await expect(localRow.locator('button')).toHaveText([extra.customRouteView, extra.customRouteDisable])
  await localRow.getByRole('button', { name: fmt(extra.customRouteDisableNamed, { name: 'local-drpy' }), exact: true }).click()
  await expect(localRow.getByRole('button', { name: fmt(extra.customRouteEnableNamed, { name: 'local-drpy' }), exact: true })).toBeVisible()
  await expect.poll(() => (JSON.parse(readFileSync(savedPath, 'utf8')) as { groups: Array<{ name: string; enabled: boolean }> })
    .groups.find(group => group.name === 'local-drpy')?.enabled).toBe(false)
  await localRow.getByRole('button', { name: fmt(extra.customRouteEnableNamed, { name: 'local-drpy' }), exact: true }).click()
  await expect(localRow.getByRole('button', { name: fmt(extra.customRouteDisableNamed, { name: 'local-drpy' }), exact: true })).toBeVisible()

  await localRow.getByRole('button', { name: fmt(extra.customRouteViewNamed, { name: 'local-drpy' }), exact: true }).click()
  detail = page.getByRole('dialog', { name: extra.drpyDetailTitle })
  await expect(detail.getByRole('heading', { name: 'local-drpy', exact: true })).toBeVisible()
  await expect(detail.getByRole('button', { name: fmt(extra.customRouteDisableNamed, { name: 'local-drpy' }), exact: true })).toBeVisible()
  await expect(detail.getByRole('button', { name: fmt(extra.drpyRefreshNamed, { name: 'local-drpy' }), exact: true })).toHaveCount(0)
  const disableLocalSite = fmt(extra.drpyDisableSiteNamed, { name: '本地站点' })
  const enableLocalSite = fmt(extra.drpyEnableSiteNamed, { name: '本地站点' })
  await detail.getByRole('button', { name: disableLocalSite, exact: true }).click()
  await expect(detail.getByRole('button', { name: enableLocalSite, exact: true })).toBeVisible()
  await detail.getByRole('button', { name: enableLocalSite, exact: true }).click()
  await expect(detail.getByRole('button', { name: disableLocalSite, exact: true })).toBeVisible()
  await expect(detail.getByLabel(extra.drpyConfigText)).toHaveValue(script)

  const saved = JSON.parse(readFileSync(savedPath, 'utf8'))
  expect(saved.enabled).toBe(false)
  expect(saved.groups.map((group: { kind: string }) => group.kind)).toEqual(['remote', 'local'])
  expect(readFileSync(savedPath, 'utf8')).not.toContain('custom-routes')

  await detail.getByRole('button', { name: t.action.back, exact: true }).click()
  await expect(settings).toBeVisible()
  await remoteRow.getByRole('button', { name: fmt(extra.customRouteViewNamed, { name: '远程 DRPY' }), exact: true }).click()
  detail = page.getByRole('dialog', { name: extra.drpyDetailTitle })
  const removeRemote = fmt(extra.drpyRemoveNamed, { name: '远程 DRPY' })
  await detail.getByRole('button', { name: removeRemote, exact: true }).click()
  const deleteDialog = page.getByRole('dialog', { name: extra.drpyRemove })
  await expect(deleteDialog.getByText(fmt(extra.drpyRemoveConfirm, { name: '远程 DRPY' }), { exact: true })).toBeVisible()
  await deleteDialog.getByRole('button', { name: t.action.cancel, exact: true }).click()
  await expect(detail).toBeVisible()
  await detail.getByRole('button', { name: removeRemote, exact: true }).click()
  await page.getByRole('dialog', { name: extra.drpyRemove }).getByRole('button', { name: extra.drpyRemove, exact: true }).click()
  await expect(settings).toBeVisible()
  await expect(settings.locator('.route-settings__body > .setrow').filter({ hasText: '远程 DRPY' })).toHaveCount(0)
  await expect(settings.getByRole('button', { name: fmt(extra.customRouteEnableNamed, { name: builtInLine }), exact: true })).toBeVisible()

  await settings.getByRole('button', { name: '禁用「内置第三方片源」', exact: true }).click()
  await expect(settings.getByRole('button', { name: '启用「内置第三方片源」', exact: true })).toBeVisible()
  await settings.getByRole('button', { name: t.action.close, exact: true }).click()
  network.state.failNextPlayback = true
  const notices = await page.evaluateHandle(() => {
    const seen = new Set<string>()
    const observer = new MutationObserver(() => {
      if (document.querySelector('.player__error')) seen.add('error')
      if (document.body.textContent?.includes('正在重新连接')) seen.add('reconnecting')
    })
    observer.observe(document.body, { subtree: true, childList: true, characterData: true })
    return { seen, observer }
  })
  await openFixturePlayer(page)
  await playing(page)
  expect(network.calls.filter(call => call.path === '/drpy.mp4' && call.range === 'bytes=0-16383')).toHaveLength(2)
  expect(await notices.evaluate(({ seen, observer }) => { observer.disconnect(); return [...seen] })).toEqual([])
  await notices.dispose()
  const sources = await page.evaluate(() => window.panda.data.sources('db-2001', 1))
  expect(sources.list.map(source => source.name)).toContain('本地站点')
  await expect(page.locator('.player__error')).toBeHidden()
})

test('initial window fits inside the display work area', async () => {
  const { app, page, dir } = desktop
  const { bounds, area } = await app.evaluate(({ BrowserWindow, screen }) => {
    const bounds = BrowserWindow.getAllWindows()[0].getBounds()
    return { bounds, area: screen.getDisplayMatching(bounds).workArea }
  })
  await screenshot(page, join(dir, 'initial-window.png'), app)
  // Fractional scaling can round the OS window frame by one logical pixel.
  expect(bounds.x).toBeGreaterThanOrEqual(area.x - 1)
  expect(bounds.y).toBeGreaterThanOrEqual(area.y - 1)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(area.x + area.width + 1)
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(area.y + area.height + 1)
})

test('macOS traffic lights keep clear of the desktop topbar and player back controls', async () => {
  const { page } = desktop
  const macInset = async (selector: string) => {
    await page.evaluate(() => {
      const app = document.querySelector<HTMLElement>('.app')!
      app.dataset.platform = 'darwin'
      delete app.dataset.fullscreen
    })
    return page.locator(selector).evaluate(el => parseFloat(getComputedStyle(el).paddingLeft))
  }
  expect(await macInset('.topbar')).toBeGreaterThanOrEqual(88)
  await openFixturePlayer(page)
  expect(await macInset('.player__top')).toBeGreaterThanOrEqual(88)
})

test('an advancing HLS playhead with a short buffer keeps its original source', async () => {
  const { page, network } = desktop
  // Each segment supplies two seconds of moving AV. Keep the forward buffer small.
  network.state.segmentDelayMs = 1700
  await openFixturePlayer(page)
  const original = await page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).currentSrc)
  await playing(page, 8, 18000)
  expect(await page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).currentSrc)).toBe(original)
  await expect(page.locator('.player[data-error]')).toHaveCount(0)
})

test('HLS fills the forward buffer during playback after a seek and rides out a short outage', async () => {
  const { page, network } = desktop
  const release = network.holdSegmentsAfterFirst()
  let endOutage: (() => void) | undefined
  try {
    await openFixturePlayer(page)
    const video = page.locator('.player__video')
    const original = await video.evaluate(v => (v as HTMLVideoElement).currentSrc)
    await expect(page.locator('.player__top').getByText('预缓冲', { exact: true })).toHaveCount(0)
    await page.locator('.seek').press('PageUp')
    await expect.poll(() => video.evaluate(v => (v as HTMLVideoElement).currentTime)).toBeGreaterThan(55)
    await expect(video).toHaveJSProperty('paused', false)
    const at = await video.evaluate(v => (v as HTMLVideoElement).currentTime)

    network.state.segmentDelayMs = 500
    release()
    await playing(page, at + 1, 10000)
    const bufferedAhead = () => video.evaluate((element: HTMLVideoElement) => {
      const { buffered, currentTime } = element
      for (let i = 0; i < buffered.length; i++) {
        if (buffered.start(i) <= currentTime && currentTime < buffered.end(i)) return buffered.end(i) - currentTime
      }
      return 0
    })
    await expect.poll(bufferedAhead, { timeout: 15000 }).toBeGreaterThan(18)

    endOutage = network.holdSegmentsAfterFirst()
    const duringOutage = await video.evaluate(v => (v as HTMLVideoElement).currentTime)
    await playing(page, duringOutage + 4, 10000)
    await expect(video).toHaveJSProperty('currentSrc', original)
    await expect(page.locator('.player[data-waiting], .player[data-error]')).toHaveCount(0)
  } finally { endOutage?.(); release() }
})

test('a preventive probe that returns the current HLS address retains its buffer', async () => {
  const { page, network } = desktop
  network.state.sources = { a: 'json', b: 'offline', c: 'normal' }
  const release = network.holdSegmentsAfterFirst()
  try {
    await openFixturePlayer(page)
    const video = page.locator('.player__video')
    const attached = await video.evaluate(v => (v as HTMLVideoElement).currentSrc)
    const probes = () => network.calls.filter(call => call.host.startsWith('c.media.') && call.path === '/episode-1.m3u8').length
    const before = probes()
    await expect.poll(probes, { timeout: 20000 }).toBeGreaterThan(before)
    release()
    await playing(page, 4)
    await expect(video).toHaveJSProperty('currentSrc', attached)
    await expect(page.locator('.player[data-error]')).toHaveCount(0)
  } finally { release() }
})

test('chapter metadata crosses the bridge and only skips the HLS credits when enabled', async () => {
  const { page, network } = desktop
  network.state.chapters = true
  await page.evaluate(() => window.panda.user.dispatch({ type: 'settings', patch: { skipIntro: true, autoNext: false } }))
  await openFixturePlayer(page)
  const playback = await page.evaluate(() => window.panda.data.playback('db-2001', 1))
  expect(playback.intro).toEqual({ start: 0, end: 4 })
  expect(playback.outro).toBe(8)
  await expect.poll(() => page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).ended), { timeout: 10000 }).toBe(true)
  expect(await page.evaluate(() => location.hash)).toContain('/play/db-2001')
  await page.evaluate(() => window.panda.user.dispatch({ type: 'settings', patch: { skipIntro: false } }))
  await clickPlayerLocator(page, page.locator('.player__bar').getByRole('button', { name: t.player.play, exact: true }))
  await playing(page, 8.5, 18000)
  expect(await page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).ended)).toBe(false)
})

test('desktop counts time spent loading episodes towards the detail playback warmup', async () => {
  const { page, network } = desktop
  const release = [network.holdCatalogue('a'), network.holdCatalogue('b'), network.holdCatalogue('c')]
  const probes = () => network.calls.filter(call => call.host.includes('.media.qa.') && call.path === '/episode-1.m3u8')
  try {
    await page.evaluate(() => { location.hash = '#/detail/db-2001' })
    await expect(page.locator('.detail__title')).toBeVisible()
    await page.waitForTimeout(1_250)
    expect(probes()).toHaveLength(0)
  } finally { release.forEach(open => open()) }
  await expect(page.locator('a.ep[href="#/play/db-2001/1"]')).toBeVisible()
  await expect.poll(() => probes().length, { timeout: 900, intervals: [50, 100] }).toBeGreaterThan(0)
})

test('a late catalogue extends the open detail without moving focus or rejecting a pending episode', async () => {
  const { page, network } = desktop
  network.state.extendedCatalogue = 'c'
  network.state.totalEpisodes = 5
  const release = network.holdCatalogue('c')
  try {
    await page.evaluate(() => { location.hash = '#/detail/db-2001' })
    const third = page.locator('a.ep[href="#/play/db-2001/3"]')
    await third.focus()
    const fifth = page.locator('a.ep[href="#/play/db-2001/5"]')
    await expect(fifth).toHaveCount(0)
    // The viewer can arrive with a saved episode not listed in the first reply.
    const pending = page.evaluate(() => window.panda.data.sources('db-2001', 5).then(value => value.list.map(line => line.key), () => []))
    release()
    expect(await pending).toEqual(['c'])
    await expect(fifth).toBeVisible()
    await expect(third).toBeFocused()
  } finally { release() }
})

test('the player adds late lines and episodes while the current video keeps playing', async () => {
  const { page, network } = desktop
  network.state.extendedCatalogue = 'c'
  network.state.totalEpisodes = 5
  const a = network.holdCatalogue('a'), c = network.holdCatalogue('c')
  try {
    await openFixturePlayer(page)
    await clickPlayerControl(page, extra.line)
    await expect(page.getByRole('menuitemradio')).toHaveCount(2)
    await expect(page.getByRole('menuitemradio', { checked: true })).toContainText('自动选择 · 线路乙')
    await page.keyboard.press('Escape')
    await page.locator('.player__video').evaluate(v => Reflect.set(v, 'catalogueNode', true))
    const original = await page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).currentSrc)
    a(); c()
    await clickPlayerControl(page, extra.line)
    await expect(page.getByRole('menuitemradio')).toHaveCount(4)
    await expect(page.getByRole('menuitemradio', { name: '线路丙', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await clickPlayerControl(page, '选集')
    await expect(page.locator('a.ep[href="#/play/db-2001/5"]')).toBeVisible()
    expect(await page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).currentSrc)).toBe(original)
    expect(await page.locator('.player__video').evaluate(v => Reflect.get(v, 'catalogueNode'))).toBe(true)
  } finally { a(); c() }
})

test('sparse episode numbers drive the detail, drawer, history and automatic next episode', async () => {
  const { page, network } = desktop
  network.state.episodeNumbers = [1, 3]
  await page.evaluate(() => window.panda.user.dispatch({ type: 'settings', patch: { autoNext: false, skipIntro: false } }))
  await page.evaluate(() => { location.hash = '#/detail/db-2001' })
  await expect(page.locator('a.ep')).toHaveText(['1', '3'])
  await page.locator('a.ep').first().click()
  await playing(page)
  await clickPlayerControl(page, '选集')
  await expect(page.locator('.player__panel a.ep')).toHaveText(['1', '3'])
  await page.keyboard.press('Escape')
  const finish = () => page.locator('.player__video').evaluate(element => {
    const video = element as HTMLVideoElement
    video.currentTime = video.duration - 0.6
  })
  await finish()
  await expect.poll(() => page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).ended)).toBe(true)
  await clickPlayerControl(page, '返回')
  await expect.poll(() => page.evaluate(() => window.panda.user.get().then(s => s.history[0]?.episode))).toBe(3)
  await page.evaluate(() => window.panda.user.dispatch({ type: 'settings', patch: { autoNext: true } }))
  await page.locator('a.ep').first().click()
  await playing(page)
  await finish()
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#/play/db-2001/3')
  await playing(page)
  expect(network.calls.some(call => call.path === '/episode-2.m3u8')).toBe(false)
})

test('a long catalogue keeps the active range accessible in the compact detail and player', async () => {
  const { app, page, network, dir } = desktop
  network.state.episodeNumbers = Array.from({ length: 873 }, (_, i) => i + 1)
  network.state.totalEpisodes = 873
  await resize(app, 1080, 640, 1.5)
  await page.evaluate(async () => {
    await window.panda.user.dispatch({ type: 'history:record', entry: { id: 'db-2001', episode: 864, position: 0, duration: 0, at: Date.now() } })
    location.hash = '#/detail/db-2001'
  })
  const active = page.getByRole('tab', { selected: true })
  await expect(active).toHaveText('851-873')
  await active.scrollIntoViewIfNeeded()
  // At 150% zoom intersection ratios vary with physical-pixel rounding.
  // Check the actual scroll viewport edges with a one-CSS-pixel tolerance.
  await expect(active).toBeInViewport()
  const activeBounds = (await active.boundingBox())!
  const rangeBounds = (await page.locator('.eps-ranges').boundingBox())!
  expect(activeBounds.x).toBeGreaterThanOrEqual(rangeBounds.x - 1)
  expect(activeBounds.x + activeBounds.width).toBeLessThanOrEqual(rangeBounds.x + rangeBounds.width + 1)
  expect(await page.locator('.section__head').first().evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await active.press('Home')
  await expect(active).toHaveText('1-50')
  await expect(active).toBeFocused()
  await active.press('End')
  await expect(active).toHaveText('851-873')
  await expect(page.locator('.ep[data-current]')).toHaveText('864')
  await screenshot(page, join(dir, 'long-detail.png'), app)
  await page.locator('.ep[data-current]').click()
  await playing(page)
  await clickPlayerControl(page, '选集')
  const panel = page.locator('.player__panel')
  await expect(panel.locator('a.ep')).toHaveCount(23)
  await expect(panel.locator('.ep[data-current]')).toBeInViewport({ ratio: 0.999 })
  await panel.getByRole('tab', { selected: true }).press('ArrowLeft')
  await expect(panel.locator('a.ep')).toHaveCount(50)
  await expect(panel.locator('a.ep').first()).toHaveText('801')
  await screenshot(page, join(dir, 'long-player.png'), app)
  const close = panel.getByRole('button', { name: t.action.close, exact: true })
  const controls = await page.locator('.winctl').boundingBox()
  if (controls) expect((await close.boundingBox())!.y).toBeGreaterThanOrEqual(controls.y + controls.height)
  await panel.getByRole('button', { name: '跳集' }).click()
  const jump = panel.getByRole('textbox', { name: '输入集数' })
  await jump.fill('874')
  await expect(panel.getByRole('button', { name: t.action.play, exact: true })).toBeDisabled()
  await jump.press('Escape')
  await expect(jump).toBeHidden()
  await close.click()
  await expect(panel).toBeHidden()
  await clickPlayerLocator(page, page.locator('.player__danmu-cfg'))
  await expect(page.locator('.danmu-pop')).toBeInViewport({ ratio: 0.999 })
  if (controls) expect((await page.locator('.danmu-pop').boundingBox())!.y).toBeGreaterThanOrEqual(controls.y + controls.height)
  const opacity = page.locator('.danmu-pop__range')
  const initial = Number(await opacity.inputValue())
  await opacity.press('ArrowLeft')
  await expect(opacity).toHaveValue(String(initial - 5))
  await screenshot(page, join(dir, 'compact-danmu.png'), app)
})

test('a saved missing episode resumes at the next playable number without copying its position', async () => {
  const { page, network } = desktop
  network.state.episodeNumbers = [3, 103]
  await page.evaluate(() => window.panda.user.dispatch({ type: 'history:record',
    entry: { id: 'db-2001', episode: 2, position: 61, duration: 120, at: Date.now() } }))
  await openFixturePlayer(page)
  await expect(page.locator('.player__top')).toContainText('第3集')
  expect(await page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).currentTime)).toBeLessThan(15)
  expect(network.calls.some(call => call.path === '/episode-3.m3u8')).toBe(true)
})

test('a named episode keeps its media and resume time after a late catalogue prepends another issue', async () => {
  const { page, network } = desktop
  network.state.extendedCatalogue = 'c'
  const release = network.holdCatalogue('c')
  try {
    await page.evaluate(() => { location.hash = '#/detail/db-2002' })
    await page.locator('.detail__actions a[href="#/play/db-2002"]').click()
    await expect(page.locator('.player__ep')).toContainText('第1集 · 序章')
    const video = page.locator('.player__video')
    await playing(page, 0.2)
    const original = await video.evaluate(node => {
      const v = node as HTMLVideoElement
      v.currentTime = 45
      v.pause()
      return v.currentSrc
    })
    await expect.poll(() => page.evaluate(() => window.panda.user.get().then(s => s.history[0]?.position))).toBeGreaterThanOrEqual(44)
    const saved = await page.evaluate(() => window.panda.user.get().then(s => s.history[0]!))
    expect(saved.episode).toBe(1)
    expect(saved.episodeKey).toMatch(/^[a-f0-9]{64}$/)
    release()
    await expect(page.locator('.player__ep')).toContainText('第2集 · 序章')
    expect(await video.evaluate(v => (v as HTMLVideoElement).currentSrc)).toBe(original)
    await clickPlayerControl(page, '返回')
    await page.locator('.detail__actions').waitFor()
    // Reopen the record written before the other catalogue arrived.
    await page.evaluate(entry => window.panda.user.dispatch({ type: 'history:restore', entry }), saved)
    await page.locator('.detail__actions a[href="#/play/db-2002"]').click()
    await expect(page.locator('.player__ep')).toContainText('第2集 · 序章')
    await playing(page, 44)
    await clickPlayerControl(page, '返回')
    await expect.poll(() => page.evaluate(() => window.panda.user.get().then(s => s.history[0]?.episode))).toBe(2)
  } finally { release() }
})

test('automatic startup retries respect cooldown and the visible retry button probes again', async () => {
  const { page, network } = desktop
  network.state.sources = { a: 'empty', b: 'empty', c: 'empty' }
  await page.evaluate(() => { location.hash = '#/play/db-1001/1' })
  const retry = page.locator('.player__error button')
  await expect(retry).toBeVisible()
  const probes = network.calls.filter(call => call.host.includes('.media.') && call.range === 'bytes=0-16383')
  expect(probes.map(call => call.host[0]).sort()).toEqual(['a', 'b', 'c'])
  const before = network.calls.length
  network.state.sources.b = 'normal'
  await retry.click()
  await playing(page)
  expect(network.calls.slice(before).some(call => call.host.startsWith('b.media.') && call.range === 'bytes=0-16383')).toBe(true)
})

for (const broken of [2, 3]) {
  test(`automatic recovery tries every line when ${broken} of three pass the probe but cannot decode`, async () => {
    const { page, network } = desktop
    network.state.sources = { a: 'normal', b: 'normal', c: 'normal' }
    network.state.undecodableSources = broken
    const loaded = () => [...new Set(network.calls.filter(call => call.host.includes('.media.') &&
      call.path.endsWith('.mp4') && call.range !== 'bytes=0-16383').map(call => call.host[0]))]
    const releaseB = network.holdProbe('b'), releaseC = network.holdProbe('c')
    try {
      await page.evaluate(() => { location.hash = '#/play/db-1001/1' })
      await expect.poll(loaded).toEqual(['a'])
      releaseB()
      await expect.poll(loaded).toEqual(['a', 'b'])
      releaseC()
      await expect.poll(loaded).toEqual(['a', 'b', 'c'])
      const retry = page.locator('.player__error button')
      if (broken === 3) {
        await expect(retry).toBeVisible()
        network.state.undecodableSources = 0
        await retry.click()
      } else {
        await expect(retry).toBeHidden()
      }
      await playing(page)
    } finally { releaseB(); releaseC() }
  })
}

test('a viewer can choose another listed source after the first playback attempt fails', async () => {
  const { page, network, dir } = desktop
  network.state.sources = { a: 'empty', b: 'empty', c: 'empty' }
  await page.evaluate(() => { location.hash = '#/play/db-1001/1' })
  await expect(page.locator('.player__error button')).toBeVisible()
  await expect(page.locator('.player__video')).toHaveJSProperty('videoWidth', 0)

  const lines = page.getByRole('button', { name: extra.line, exact: true })
  await expect(lines).toBeVisible()
  await lines.click()
  const recovered = page.getByRole('menuitemradio', { name: '线路乙', exact: true })
  await expect(recovered).toBeVisible()
  await screenshot(page, join(dir, 'startup-error-lines.png'))
  network.state.sources.b = 'normal'
  await recovered.click()
  await playing(page)
  expect(await page.evaluate(() => window.panda.data.sources('db-1001', 1).then(s => s.current))).toBe('b')
})

test('a manual line choice takes priority while automatic recovery is probing', async () => {
  const { page, network } = desktop
  network.state.sources = { a: 'normal', b: 'normal', c: 'normal' }
  network.state.undecodableSources = 1
  const releaseB = network.holdProbe('b'), releaseC = network.holdProbe('c')
  try {
    await page.evaluate(() => { location.hash = '#/play/db-1001/1' })
    // The first source passes its probe, fails in the decoder, and asks for the two
    // remaining addresses. Their probes stay pending while the viewer chooses one.
    await expect.poll(() => network.calls.filter(call =>
      call.host.startsWith('b.media.') && call.range === 'bytes=0-16383').length, { timeout: 45000 }).toBeGreaterThan(1)
    await choose(page, extra.line, '线路丙')
    releaseB(); releaseC()
    await playing(page)
    expect(await page.evaluate(() => window.panda.data.sources('db-1001', 1).then(s => s.current))).toBe('c')
    await expect(page.locator('.player__error button')).toBeHidden()
  } finally { releaseB(); releaseC() }
})

test('a decoder error after an HLS seek resumes at the interrupted position', async () => {
  const { page, network } = desktop
  network.state.damagedSegments = ['segment-032.ts']
  await openFixturePlayer(page)
  const current = () => page.evaluate(() => window.panda.data.sources('db-2001', 1).then(s => s.current))
  const original = await current()
  await page.locator('.seek').press('PageUp')
  await playing(page, 66, 25000)
  expect(network.state.damagedSegments).toEqual([])
  expect(await current()).toBe(original)
  await expect(page.locator('.player__error')).toBeHidden()
  await page.keyboard.press('k')
  await expect(page.locator('.player__video')).toHaveJSProperty('paused', true)
  await expect.poll(() => page.evaluate(() => window.panda.user.get().then(s => s.history[0]?.position))).toBeGreaterThanOrEqual(65)
})

test('repeated HLS decode errors switch to a working source without restarting the episode', async () => {
  const { page, network } = desktop
  network.state.damagedSegments = ['segment-032.ts', 'segment-032.ts']
  await openFixturePlayer(page)
  const current = () => page.evaluate(() => window.panda.data.sources('db-2001', 1).then(s => s.current))
  const original = await current()
  await page.locator('.seek').press('PageUp')
  await expect.poll(current, { timeout: 30000 }).toBe(original === 'b' ? 'c' : 'b')
  await playing(page, 66, 15000)
  expect(network.state.damagedSegments).toEqual([])
})

test('HLS recovery resumes at the requested position and can reuse a repaired line after stable playback', async () => {
  const { page, network } = desktop
  network.state.segmentDelayMs = 800
  await openFixturePlayer(page)
  const current = () => page.evaluate(() => window.panda.data.sources('db-2001', 1).then(s => s.current))
  const original = await current()
  if (original !== 'b' && original !== 'c') throw new Error('Expected a playable fixture source')
  const alternate = original === 'b' ? 'c' : 'b'
  const seek = page.locator('.seek')
  network.state.sources[original] = 'offline'
  await seek.press('PageUp')
  await expect.poll(current, { timeout: 65000 }).toBe(alternate)
  await playing(page, 60)
  network.state.sources[original] = 'normal'
  await playing(page, 70)

  // The replacement started at the requested position and has no buffer at the beginning.
  await seek.hover()
  network.state.sources[alternate] = 'offline'
  await seek.press('Home')
  await expect.poll(() => page.locator('.player__video').evaluate(video => (video as HTMLVideoElement).currentTime)).toBeLessThan(3)
  await expect.poll(current, { timeout: 30000 }).toBe(original)
  await playing(page, 4)
  expect(await page.locator('.player__video').evaluate(video => (video as HTMLVideoElement).currentTime)).toBeLessThan(15)
  await expect(page.locator('.player__error button')).toBeHidden()
})

test('a failed seek to zero rejects a replacement from a different cut', async () => {
  const { page, network } = desktop
  network.state.sources = { a: 'json', b: 'offline', c: 'normal' }
  const [manifest] = await Promise.all([
    page.waitForResponse(response => response.headers()['content-type']?.includes('mpegurl') === true),
    page.evaluate(async () => {
      await window.panda.user.dispatch({ type: 'history:record', entry: { id: 'db-2001', episode: 1, position: 68, duration: 120, at: Date.now() } })
      location.hash = '#/play/db-2001/1'
    }),
  ])
  await playing(page, 69)
  const firstSegment = (await manifest.text()).split(/\r?\n/).find(line => line && !line.startsWith('#'))
  if (!firstSegment) throw new Error('Expected a segment in the playing HLS playlist')
  // The probe warmed the first segment in the proxy. Fail its request at the player boundary too.
  await page.route(new URL(firstSegment, manifest.url()).href, route => route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' } }))
  network.state.sources.c = 'offline'
  network.state.sources.b = 'normal'
  network.state.shortPlaylist = 'b'
  await page.locator('.seek').press('Home')
  await expect(page.locator('.player[data-error] .empty__text')).toHaveText(extra.linesExhausted, { timeout: 45000 })
  expect(await page.evaluate(() => window.panda.data.sources('db-2001', 1).then(lines => lines.current))).toBe('c')
})

test('actual settings, channel layout and modal controls remain readable at supported window sizes and zoom', async () => {
  const { app, page, dir } = desktop
  await page.locator('a[href="#/settings"]').click()
  const measurements = []
  for (const [width, height, zoom] of [[1080, 640, 1], [1440, 900, 1], [1440, 900, 1.25], [1920, 1080, 1.5]]) {
    await resize(app, width, height, zoom)
    await page.getByRole('heading', { name: '设置', exact: true }).waitFor()
    const state = await page.evaluate(() => {
      const rect = (e: Element) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } }
      const controls = [...document.querySelectorAll<HTMLElement>('.topbar a,.topbar button,.settings__body button')].filter(e => e.getBoundingClientRect().width > 0)
      return { viewport: [innerWidth, innerHeight], horizontalOverflow: document.documentElement.scrollWidth > innerWidth,
        titleSize: parseFloat(getComputedStyle(document.querySelector('.page__title')!).fontSize),
        controls: controls.map(e => { const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2; return { label: e.getAttribute('aria-label') || e.textContent, rect: rect(e), font: getComputedStyle(e).fontSize, hittable: y >= innerHeight || Boolean(e.contains(document.elementFromPoint(x, y))) } }) }
    })
    expect(state.horizontalOverflow).toBe(false)
    expect(state.titleSize).toBeGreaterThanOrEqual(28)
    expect(state.controls.every(control => control.rect.x >= 0 && control.rect.x + control.rect.width <= state.viewport[0] + 1 && control.hittable)).toBe(true)
    measurements.push({ width, height, zoom, ...state })
    await screenshot(page, join(dir, `settings-${width}-${zoom}.png`), app)
  }
  await resize(app, 1080, 640)
  await page.getByRole('switch', { name: '自动播放下一集' }).click()
  await page.getByRole('button', { name: t.settings.quality, exact: true }).click()
  await page.getByRole('menuitemradio', { name: '720P', exact: true }).click()
  await page.locator('a[href="#/channel/movie"]').click()
  await page.locator('.grid .card').first().waitFor()
  const cards = await page.locator('.grid .card').evaluateAll(cards => cards.slice(0, 6).map(e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width } }))
  expect(cards.length).toBe(6)
  for (let i = 1; i < cards.length; i++) expect(cards[i].x - cards[i - 1].x - cards[i - 1].width).toBeGreaterThanOrEqual(8)
  await screenshot(page, join(dir, 'channel-small.png'))
  writeFileSync(join(dir, 'layout.json'), JSON.stringify({ measurements, cards }, null, 2))
})

test('watched numbers and titled episodes remain readable and actionable in the actual detail and drawer', async () => {
  const { page, dir } = desktop
  await page.evaluate(async () => { await window.panda.user.dispatch({ type: 'history:record', entry: { id: 'db-2001', episode: 2, position: 35, duration: 120, at: Date.now() } }); location.hash = '#/detail/db-2001' })
  const watched = page.locator('.ep[data-watched]').first()
  await watched.waitFor()
  const detail = await contrast(watched)
  expect(detail.ratio).toBeGreaterThanOrEqual(4.5)
  expect(parseFloat(detail.fontSize)).toBeGreaterThanOrEqual(13)
  await watched.hover()
  await expect.poll(async () => (await contrast(watched)).ratio).toBeGreaterThanOrEqual(4.5)
  const hover = await contrast(watched)
  await page.mouse.move(1, 1)
  await watched.focus()
  const focused = await contrast(watched)
  expect(focused.ratio).toBeGreaterThanOrEqual(4.5)
  await watched.click()
  await playing(page)
  await clickPlayerControl(page, '选集')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const focusInDialog = () => page.evaluate(() => Boolean(document.activeElement?.closest('[role=dialog]')))
  await expect.poll(focusInDialog).toBe(true)
  await page.keyboard.press('Tab')
  await expect.poll(focusInDialog).toBe(true)
  await screenshot(page, join(dir, 'episode-drawer.png'))
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('button', { name: '选集', exact: true })).toBeFocused()
  await clickPlayerControl(page, '返回')
  await page.evaluate(async () => { await window.panda.user.dispatch({ type: 'history:record', entry: { id: 'db-2002', episode: 2, position: 35, duration: 120, at: Date.now() } }); location.hash = '#/detail/db-2002' })
  const named = page.locator('.eplist__item[data-watched]').first()
  await named.waitFor()
  await expect(named).toContainText('序章')
  const number = await contrast(named.locator('.eplist__num'))
  const title = await contrast(named.locator('.eplist__title'))
  expect(number.ratio).toBeGreaterThanOrEqual(4.5)
  expect(title.ratio).toBeGreaterThanOrEqual(4.5)
  await named.hover()
  await expect.poll(async () => (await contrast(named.locator('.eplist__num'))).ratio).toBeGreaterThanOrEqual(4.5)
  await screenshot(page, join(dir, 'watched-named-hover.png'))
  writeFileSync(join(dir, 'watched-contrast.json'), JSON.stringify({ detail, hover, focused, namedNumber: number, namedTitle: title }, null, 2))
})

test('a fully buffered film reaches ended on its original source', async () => {
  const { page, dir } = desktop
  await openFixturePlayer(page, 'db-1001')
  const source = await page.evaluate(() => window.panda.data.sources('db-1001', 1).then(s => s.current))
  await page.locator('.player__video').evaluate(node => {
    const video = node as HTMLVideoElement
    video.currentTime = video.duration - 9
  })
  await page.waitForFunction(() => document.querySelector<HTMLVideoElement>('.player__video')?.ended, undefined, { timeout: 25000 })
  expect(await page.evaluate(() => window.panda.data.sources('db-1001', 1).then(s => s.current))).toBe(source)
  await expect(page.locator('.player')).not.toHaveAttribute('data-error', '')
  await screenshot(page, join(dir, 'buffered-ending.png'))
})

test('a switch preserves the seek made while its probe is pending', async () => {
  const { page, dir, network } = desktop
  await openFixturePlayer(page, 'db-1001')
  const info = await page.evaluate(() => window.panda.data.sources('db-1001', 1))
  const target = info.list.find(line => line.key !== 'a' && line.key !== info.current)!
  // A previously verified zero offset exercises the normal cache-hit path on the next switch.
  const seeded = await page.evaluate(async ([from, to]) => {
    const duration = document.querySelector<HTMLVideoElement>('.player__video')!.duration
    const endpoint = (sourceKey: string) => ({ sourceKey, duration, durationSource: 'mp4-moov' as const })
    return window.panda.data.align({ workId: 'db-1001', episode: 1, position: 1, from: endpoint(from), to: endpoint(to),
      capability: 'frames', samples: [{ offsetSeconds: 0, valid: true, similarity: 1 }], elapsedMs: 100 })
  }, [info.current!, target.key])
  expect(seeded.verified).toBe(true)
  const release = network.holdProbe(target.key)
  const original = await page.locator('.player__video').evaluate(node => (node as HTMLVideoElement).currentSrc)
  try {
    await choose(page, '线路', target.name)
    await expect(page.locator('.osd[data-open]')).toHaveText(extra.switchingLine)
    await page.locator('.seek').focus()
    await page.keyboard.press('PageUp')
    await playing(page, 60)
    await expect(page.locator('.osd[data-open]')).toHaveText(extra.switchingLine)
  } finally { release() }
  await page.waitForFunction(src => {
    const video = document.querySelector<HTMLVideoElement>('.player__video')
    return video && video.currentSrc && video.currentSrc !== src && !video.paused && video.currentTime >= 60
  }, original)
  await expect(page.locator('.osd[data-open]')).toHaveText(extra.lineSwitched)
  expect(await page.evaluate(() => window.panda.data.sources('db-1001', 1).then(s => s.current))).toBe(target.key)
  await screenshot(page, join(dir, 'switch-after-seek.png'))
})

test('rejecting a different cut leaves the original video and source selection active', async () => {
  const { page, network, dir } = desktop
  await openFixturePlayer(page)
  const info = await page.evaluate(() => window.panda.data.sources('db-2001', 1))
  const target = info.list.find(line => line.key !== 'a' && line.key !== info.current)!
  network.state.shortPlaylist = target.key
  const original = await page.locator('.player__video').evaluate(node => (node as HTMLVideoElement).currentSrc)
  await choose(page, '线路', target.name)
  await page.getByText(extra.lineSwitchFailed, { exact: true }).first().waitFor()
  expect(await page.evaluate(() => window.panda.data.sources('db-2001', 1).then(s => s.current))).toBe(info.current)
  expect(await page.locator('.player__video').evaluate(node => (node as HTMLVideoElement).currentSrc)).toBe(original)
  await playing(page)
  await screenshot(page, join(dir, 'rejected-cut.png'))
})

test('focused seek arrows and page keys seek without consuming global volume shortcuts', async () => {
  const { page, dir } = desktop
  await openFixturePlayer(page, 'db-1001')
  await clickPlayerLocator(page, page.locator('.player__play'))
  const slider = page.locator('.seek')
  await slider.focus()
  const before = await page.locator('.player__video').evaluate(v => ({ at: (v as HTMLVideoElement).currentTime, volume: (v as HTMLVideoElement).volume }))
  await page.keyboard.press('ArrowUp')
  await expect.poll(() => page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).currentTime)).toBeGreaterThan(before.at + 8)
  expect(await page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).volume)).toBe(before.volume)
  await page.keyboard.press('PageUp')
  await expect.poll(() => page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).currentTime)).toBeGreaterThan(before.at + 65)
  await page.keyboard.press('Home')
  await expect.poll(() => page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).currentTime)).toBeLessThan(.5)
  await screenshot(page, join(dir, 'seek-focused.png'))
  await page.locator('.player__play').focus()
  await page.keyboard.press('ArrowUp')
  await expect.poll(() => page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).volume)).toBeGreaterThan(before.volume)
  await page.keyboard.down('k')
  await page.keyboard.down('k')
  await page.keyboard.up('k')
  await expect.poll(() => page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).paused)).toBe(false)
})

test('a pause before the first video frame survives the startup deadline and resumes normally', async () => {
  const { page, network, dir } = desktop
  network.state.holdPlayback = true
  await page.evaluate(() => { location.hash = '#/detail/db-1001' })
  await page.locator('.detail__actions a[href^="#/play/db-1001"]').click()
  const pause = page.getByRole('button', { name: '暂停', exact: true })
  await pause.waitFor({ timeout: 30000 })
  await expect(pause).toBeEnabled()
  await clickPlayerLocator(page, pause)
  await expect.poll(() => page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).paused)).toBe(true)
  const probes = network.calls.filter(call => call.range === 'bytes=0-16383').length
  await page.waitForTimeout(17000)
  expect(network.calls.filter(call => call.range === 'bytes=0-16383').length).toBe(probes)
  await expect(page.locator('.player')).not.toHaveAttribute('data-error', '')
  await screenshot(page, join(dir, 'paused-before-first-frame.png'))
  network.releasePlayback()
  await clickPlayerLocator(page, page.locator('.player__play'))
  await playing(page)
  writeFileSync(join(dir, 'paused-startup.json'), JSON.stringify({ pausedMs: 17000, probesBefore: probes, probesAfter: network.calls.filter(call => call.range === 'bytes=0-16383').length }, null, 2))
})

test('loading icon controls have native disabled state and become usable after media arrives', async () => {
  const { page, network } = desktop
  network.state.holdPlayback = true
  await page.evaluate(() => { location.hash = '#/detail/db-1001' })
  await page.locator('.detail__actions a[href^="#/play/db-1001"]').click()
  await page.locator('.player__video').waitFor({ state: 'attached' })
  const play = page.locator('.player__play')
  await expect(play).toBeEnabled()
  await expect(page.getByRole('button', { name: '画中画', exact: true })).toBeDisabled()
  await clickPlayerLocator(page, play)
  await expect(play).toHaveAttribute('aria-label', '播放')
  network.releasePlayback()
  await clickPlayerLocator(page, play)
  await playing(page)
  await expect(play).toBeEnabled()
  await clickPlayerLocator(page, play)
  await expect.poll(() => page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).paused)).toBe(true)
})

test('failed manual source falls back while preserving playback position and correct source selection', async () => {
  const { page, network, dir } = desktop
  await openFixturePlayer(page, 'db-1001')
  await page.locator('.seek').focus(); await page.keyboard.press('PageUp')
  await playing(page, 60)
  const before = await page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).currentTime)
  await choose(page, '线路', '线路甲')
  await expect(page.getByText(extra.lineSwitchFailed, { exact: true })).toBeVisible()
  await expect(page.locator('.osd')).not.toHaveText(extra.switchingLine)
  await playing(page, before - 1)
  await expect.poll(() => page.evaluate(() => window.panda.data.sources('db-1001', 1).then(value => value.current)), { timeout: 20000 }).toMatch(/^[bc]$/)
  await expect(page.locator('.player')).not.toHaveAttribute('data-error', '')
  await screenshot(page, join(dir, 'source-fallback.png'))
  writeFileSync(join(dir, 'source-fallback.json'), JSON.stringify({ before, after: await page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).currentTime), source: await page.evaluate(() => window.panda.data.sources('db-1001', 1)), probes: network.calls.filter(call => call.range === 'bytes=0-16383') }, null, 2))
})

test('real HLS decoding completes episode source seek exit and resume transitions', async () => {
  const { page, app, dir, network } = desktop
  await openFixturePlayer(page)
  expect((await page.evaluate(() => window.panda.data.availability('db-2001'))).episodes).toBe(3)
  expect(network.calls.some(call => /bonus|episode-9/.test(call.path))).toBe(false)
  expect(await page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).videoWidth)).toBe(1920)
  await clickPlayerControl(page, '下一集')
  await playing(page)
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#/play/db-2001/2')
  await choose(page, '线路', '线路乙')
  await playing(page)
  await expect.poll(() => page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).videoWidth)).toBe(1280)
  await page.locator('.seek').focus(); await page.keyboard.press('PageUp')
  await playing(page, 60)
  if (process.env.PANDA_E2E_HIDE_WINDOW !== '1') {
    await page.keyboard.press('f')
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFullScreen())).toBe(true)
    await screenshot(page, join(dir, 'fullscreen-playing.png'))
    await page.keyboard.press('Escape')
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFullScreen())).toBe(false)
  }
  await clickPlayerControl(page, '返回')
  await page.locator('.detail__actions').waitFor()
  const history = await page.evaluate(() => window.panda.user.get().then(value => value.history.find(entry => entry.id === 'db-2001')))
  expect(history?.episode).toBe(2); expect(history!.position).toBeGreaterThanOrEqual(59)
  await page.locator('.detail__actions a[href^="#/play/db-2001"]').click()
  await playing(page, 59)
  expect(await page.locator('.player__video').evaluate(v => (v as HTMLVideoElement).videoWidth)).toBe(1280)
  await clickPlayerControl(page, extra.line)
  await expect(page.getByRole('menuitemradio', { checked: true })).toHaveText('线路乙')
  await page.getByRole('menuitemradio', { name: extra.automaticLine, exact: true }).click()
  await expect.poll(() => page.evaluate(async () => (await window.panda.data.sources('db-2001', 2)).manual)).toBeFalsy()
  await playing(page, 59)
  writeFileSync(join(dir, 'playback-cycle.json'), JSON.stringify({ history, quality: await page.locator('.player__video').evaluate(v => ({ frames: (v as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames, dropped: (v as HTMLVideoElement).getVideoPlaybackQuality().droppedVideoFrames })) }, null, 2))
})

test('partial search crosses the desktop bridge and retry keeps the selected results on screen', async () => {
  const { page, network } = desktop
  network.state.searchUnavailable = true
  await page.evaluate(() => { location.hash = '#/search?q=' + encodeURIComponent('回归') })
  const warning = page.locator('main .search-warning')
  await expect(warning).toContainText(extra.partialSearch)
  await page.getByRole('tab', { name: '电影', exact: true }).click()
  const film = page.locator('.feature__title')
  await expect(film).toBeVisible()
  network.state.metadataDelayMs = 650
  network.state.searchUnavailable = false
  await warning.getByRole('button', { name: '重试' }).click()
  await expect(warning).toHaveAttribute('aria-busy', 'true')
  await expect(film).toBeVisible()
  await expect(warning).toBeHidden()
  await expect(page.getByRole('tab', { name: '电影', exact: true })).toHaveAttribute('aria-selected', 'true')
})

test('offline metadata becomes an actionable error and retry returns results with keyboard focus', async () => {
  const { page, network, dir } = desktop
  network.state.metadataOffline = true
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox').fill('回归')
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: '重试', exact: true }).waitFor({ timeout: 45000 })
  await expect(page.getByRole('alert')).toContainText(extra.searchIncomplete)
  await expect(page.getByText('没有找到相关内容', { exact: true })).toHaveCount(0)
  await screenshot(page, join(dir, 'offline-search.png'))
  network.state.metadataOffline = false
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await page.locator('a[href="#/detail/db-2001"]').first().waitFor({ timeout: 30000 })
  await screenshot(page, join(dir, 'search-recovered.png'))
})

test('search dismissal restores the submitted query and result navigation reuses one history entry', async () => {
  const { app, page } = desktop
  if (process.platform === 'win32') {
    await resize(app, 720, 480)
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(720)
    expect(await page.locator('.winctl').evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(720)
  }
  const input = page.getByRole('combobox')
  const panel = page.locator('.search__panel')
  await page.keyboard.press('Control+k')
  await input.fill('回归')
  await input.press('Enter')
  await expect(page.locator('.feature__title')).toHaveText('回归剧集')
  await input.fill('新的关键词')
  await expect(panel).toHaveAttribute('data-open', '')
  await input.press('Escape')
  await expect(input).toHaveValue('回归')
  await expect(panel).not.toHaveAttribute('data-open')
  await expect(page.locator('.feature__title')).toHaveText('回归剧集')
  await input.click()
  await expect(panel).toHaveAttribute('data-open', '')
  await input.press('Enter')
  await expect(panel).not.toHaveAttribute('data-open')
  await expect(input).not.toBeFocused()
  await expect(page.locator('.feature__title')).toHaveText('回归剧集')
  const entries = await page.evaluate(() => history.length)
  await input.fill('回归剧集')
  await input.press('Enter')
  await expect(page).toHaveURL(/#\/search\?q=/)
  await expect(input).toHaveValue('回归剧集')
  expect(await page.evaluate(() => history.length)).toBe(entries)
  const back = page.locator('.topbar__back')
  await back.click()
  await expect(page).toHaveURL(/#\/search$/)
  await expect(input).toHaveValue('')
  const home = page.locator('main.search-home')
  await expect(home.locator('.search__chips a')).toHaveText(['回归剧集', '回归'])
  await home.getByRole('link', { name: '回归', exact: true }).click()
  await expect(page.locator('.feature__title')).toHaveText('回归剧集')
  await back.click()
  await expect(home.getByText('最近搜索')).toBeVisible()
  await back.click()
  await expect(page.locator('.hero__title')).toBeVisible()
})

test('search suggestions modal cancellation and favorite state use real IPC and persist across reload', async () => {
  const { page, dir } = desktop
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox').fill('回归')
  await page.locator('.suggest__item').first().waitFor()
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter')
  await page.locator('.detail__actions').waitFor()
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.getByRole('button', { name: '已收藏', exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: '已收藏', exact: true })).toBeVisible()
  await page.locator('a[href="#/settings"]').click()
  await page.getByRole('button', { name: '清空', exact: true }).first().click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toBeVisible()
  await expect(page.getByRole('button', { name: '取消', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await screenshot(page, join(dir, 'confirmation-cancelled.png'))
})

test('repeated actual playback exits release video nodes and keep document and window listeners stable', async () => {
  const { page, dir } = desktop
  const cdp = await page.context().newCDPSession(page)
  const listeners = async () => {
    const result = await cdp.send('Runtime.evaluate', {
      expression: 'JSON.stringify(Object.fromEntries([ ["window", window], ["document", document] ].map(([name, node]) => [name, Object.fromEntries(Object.entries(getEventListeners(node)).sort(([a], [b]) => a.localeCompare(b)).map(([type, list]) => [type, list.length]))])))',
      includeCommandLineAPI: true, returnByValue: true,
    })
    expect(result.exceptionDetails).toBeUndefined()
    return JSON.parse(result.result.value as string) as Record<string, Record<string, number>>
  }
  const open = async (episode: number) => {
    await page.evaluate(() => { location.hash = '#/detail/db-2001' })
    await page.locator('.detail__actions').waitFor()
    await page.locator(`a[href="#/play/db-2001/${episode}"]`).last().click()
    await playing(page)
  }
  const exit = async () => {
    await clickPlayerControl(page, '返回')
    await page.locator('.detail__actions').waitFor()
    expect(await page.locator('.player__video').count()).toBe(0)
    await page.locator('a[href="#/settings"]').click()
    await page.getByRole('heading', { name: '设置', exact: true }).waitFor()
    await page.evaluate(() => { location.hash = '#/detail/db-2001' })
    await page.locator('.detail__actions').waitFor()
    await page.waitForTimeout(400)
    await cdp.send('HeapProfiler.collectGarbage')
  }
  try {
    // Establish the normal listener set after the first real mount and cleanup.
    await open(1); await exit()
    const baseline = await listeners()
    const samples = []
    for (let cycle = 0; cycle < 6; cycle++) {
      const episode = cycle % 2 + 1
      await open(episode)
      await page.evaluate(() => {
        const observer = window as unknown as { qualityDetachedNodes?: WeakRef<Element>[] }
        observer.qualityDetachedNodes ??= []
        for (const node of [document.querySelector<HTMLVideoElement>('.player__video'), document.querySelector('.player')]) {
          if (node) observer.qualityDetachedNodes.push(new WeakRef(node))
        }
      })
      await exit()
      await cdp.send('HeapProfiler.collectGarbage')
      const retained = await page.evaluate(() => (window as unknown as { qualityDetachedNodes: WeakRef<Element>[] }).qualityDetachedNodes.map(ref => Boolean(ref.deref())))
      const current = await listeners()
      expect(retained.every(value => !value)).toBe(true)
      expect(current).toEqual(baseline)
      samples.push({ cycle: cycle + 1, episode, retained, listeners: current, heap: await cdp.send('Runtime.getHeapUsage') })
    }
    writeFileSync(join(dir, 'playback-resources.json'), JSON.stringify({ baseline, cycles: 6, samples,
      scope: 'Same renderer, alternating episodes, native cleanup and explicit GC. Finite retention evidence, not proof of all-duration memory behavior.' }, null, 2))
  } finally { await cdp.detach() }
})

test('desktop player loads danmu through the core bridge, renders on canvas, and toggles cleanly', async () => {
  const { app, page, dir } = desktop
  const uiDir = process.env.PANDA_UI_SHOTS_DIR
  const saveUi = async (name: string) => {
    const localPath = join(dir, name)
    await screenshot(page, localPath, app)
    if (uiDir) {
      const { copyFileSync, mkdirSync } = await import('node:fs')
      mkdirSync(uiDir, { recursive: true })
      copyFileSync(localPath, join(uiDir, name))
    }
  }
  await page.locator('.hero__title').waitFor()
  await saveUi('desktop-home.png')
  await page.locator('a[href="#/settings"]').click()
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor()
  await saveUi('desktop-settings.png')
  await openFixturePlayer(page)
  await playing(page, 2)
  const canvas = page.locator('canvas.player__danmu')
  await expect(canvas).toHaveAttribute('data-enabled', '')
  await clickPlayerLocator(page, page.locator('.player__danmu-cfg'))
  await expect(page.locator('.danmu-pop')).toBeVisible()
  await expect(page.locator('.danmu-pop__status')).toContainText('腾讯视频', { timeout: 10000 })
  await expect(page.locator('.danmu-pop__status')).toContainText('6 条弹幕')
  await expect(page.locator('.danmu-pop').getByRole('button', { name: '22', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: '原色', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '纯白', exact: true }).click()
  await expect(page.getByRole('button', { name: '纯白', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '全彩', exact: true }).click()
  await expect(page.getByRole('button', { name: '全彩', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '原色', exact: true }).click()
  await expect(page.getByRole('button', { name: '原色', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '全彩', exact: true }).click()
  const blockInput = page.getByRole('textbox', { name: '屏蔽词', exact: true })
  await blockInput.fill('剧透, 广告')
  await page.getByRole('button', { name: '添加', exact: true }).click()
  await expect(page.getByRole('button', { name: '移除屏蔽词 剧透', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '移除屏蔽词 广告', exact: true })).toBeVisible()
  await expect.poll(() => page.evaluate(() => window.panda.user.get().then(s => ({
    colorMode: s.settings.danmuColorMode, blockWords: s.settings.danmuBlockWords,
  })))).toEqual({ colorMode: 'colorful', blockWords: ['剧透', '广告'] })
  await page.getByRole('button', { name: '移除屏蔽词 广告', exact: true }).click()
  await expect(page.getByRole('button', { name: '移除屏蔽词 广告', exact: true })).toBeHidden()
  await page.getByRole('button', { name: '清空', exact: true }).click()
  await expect(page.getByRole('button', { name: '移除屏蔽词 剧透', exact: true })).toBeHidden()
  await page.waitForTimeout(400)
  await saveUi('desktop-player-danmu.png')
  await blockInput.focus()
  await page.keyboard.press('Escape')
  await expect(page.locator('.danmu-pop')).toBeHidden()
  await expect(page.locator('.player__danmu-cfg')).toBeFocused()
  await expect(page.locator('.player__video')).toBeAttached()
  if (uiDir && await windowScreenshot(app, join(uiDir, 'desktop-player-window.png'))) {
    writeFileSync(join(dir, 'player-window-bounds.json'), JSON.stringify(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds()), null, 2))
  }
  await clickPlayerLocator(page, page.locator('.player__danmu-btn'))
  await expect(canvas).not.toHaveAttribute('data-enabled', '')
  await expect(page.locator('.danmu-pop')).toBeHidden()
})
