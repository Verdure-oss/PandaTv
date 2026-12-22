import type { AppNotice, PandaBridge, UpdateDownloadProgress, WindowState } from '../shared/api'
import { extra } from '../copy.extra'
import { mobileCast } from './casting'
import type { CustomRoutes } from '../shared/custom-routes'
import type { DrpyRoutes } from '../shared/drpy-routes'
import { CombinedPlaybackRoutes } from '../shared/playback-routes'
import { MobileDoubanService } from './douban'
import { loadNativeConfig, nativeAction } from './native-bridge'
import type { MobilePlaybackService } from './playback'
import { createMobileUpdater } from './updates'
import { mobileUserStore } from './user-store'
import { playbackMetrics } from '../shared/playback-metrics'
import { pageMemory } from '../renderer/page-memory'

export async function installMobileBridge(): Promise<PandaBridge> {
  const cfg = await loadNativeConfig()
  const douban = new MobileDoubanService()
  let routesFlight: Promise<CustomRoutes> | undefined
  let drpyFlight: Promise<DrpyRoutes> | undefined
  let playbackFlight: Promise<MobilePlaybackService> | undefined
  const catalogueListeners = new Set<(id: string) => void>()
  const getRoutes = () => routesFlight ??= import('./custom-routes').then(({ mobileCustomRoutes }) => mobileCustomRoutes(cfg.platform)).catch(error => {
    routesFlight = undefined
    throw error
  })
  const getDrpy = () => drpyFlight ??= import('./drpy-routes').then(({ mobileDrpyRoutes }) => mobileDrpyRoutes()).catch(error => {
    drpyFlight = undefined
    throw error
  })
  const getPlayback = () => playbackFlight ??= Promise.all([import('./playback'), getRoutes(), getDrpy()])
    .then(([{ MobilePlaybackService }, routes, drpy]) => {
    const playback = new MobilePlaybackService(douban, new CombinedPlaybackRoutes(routes, drpy), routes.spiders)
    playback.onCatalogueUpdate(id => { for (const listener of catalogueListeners) listener(id) })
    return playback
  }).catch(error => {
    playbackFlight = undefined
    throw error
  })
  const withRoutes = <T>(call: (routes: CustomRoutes) => Promise<T>) => getRoutes().then(call)
  const withDrpy = <T>(call: (drpy: DrpyRoutes) => Promise<T>) => getDrpy().then(call)
  const withPlayback = <T>(call: (playback: MobilePlaybackService) => Promise<T>) => getPlayback().then(call)
  let danmu: Promise<InstanceType<typeof import('../main/danmu/service').DanmuService>> | undefined
  const danmuStarts = new Map<string, AbortController>()
  const updater = createMobileUpdater()
  window.addEventListener('panda:memory-warning', () => {
    pageMemory.clear()
    douban.releaseMemory()
    void playbackFlight?.then(playback => playback.releaseMemory()).catch(() => undefined)
    void danmu?.then(service => service.releaseMemory()).catch(() => undefined)
  })

  const windowListeners = new Set<(state: WindowState) => void>()
  const noticeListeners = new Set<(notice: AppNotice) => void>()
  const progressListeners = new Set<(progress: UpdateDownloadProgress) => void>()
  const beforeCloseListeners = new Set<() => void | Promise<void>>()
  beforeCloseListeners.add(async () => { await (await playbackFlight)?.flush() })

  let windowState: WindowState = { maximized: false, fullscreen: false }
  let fullscreenRequest = Promise.resolve()
  let appliedFullscreen = false
  let fullscreenGeneration = 0

  const emitWindowState = () => {
    for (const listener of windowListeners) listener({ ...windowState })
  }

  const flushBeforeClose = () => {
    for (const listener of beforeCloseListeners) {
      try { void Promise.resolve(listener()).catch(() => {}) } catch { /* ignore */ }
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushBeforeClose()
    })
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', flushBeforeClose)
  }

  const bridge: PandaBridge = {
    cast: mobileCast(cfg),
    routes: cfg.platform === 'android' ? {
      get: () => withRoutes(routes => routes.get()),
      config: id => withRoutes(routes => routes.config(id)),
      builtInSources: () => withPlayback(playback => playback.builtInSources()),
      add: (name, input) => withRoutes(routes => routes.add(name, input)),
      edit: (id, name, input) => withRoutes(routes => routes.edit(id, name, input)),
      setEnabled: (id, enabled) => withRoutes(routes => routes.setEnabled(id, enabled)),
      selectChild: (id, childUrl) => withRoutes(routes => routes.selectChild(id, childUrl)),
      remove: id => withRoutes(routes => routes.remove(id)),
        plugins: (id: string) => withRoutes(routes => routes.plugins(id)),
        approvePlugin: (id: string, review: Parameters<CustomRoutes['approvePlugin']>[1]) => withRoutes(routes => routes.approvePlugin(id, review)),
        cloudDrives: (id: string) => withRoutes(routes => routes.cloudDrives(id)),
        loginCloudDrive: (id: string, provider: Parameters<CustomRoutes['loginCloudDrive']>[1]) => withRoutes(routes => routes.loginCloudDrive(id, provider)),
        saveCloudDrive: (id: string, provider: Parameters<CustomRoutes['saveCloudDrive']>[1], credential: string) => withRoutes(routes => routes.saveCloudDrive(id, provider, credential)),
        logoutCloudDrive: (id: string, provider: Parameters<CustomRoutes['logoutCloudDrive']>[1]) => withRoutes(routes => routes.logoutCloudDrive(id, provider)),
    } : {
      get: () => withRoutes(routes => routes.get()),
      builtInSources: () => withPlayback(playback => playback.builtInSources()),
      setEnabled: (id, enabled) => id === null
        ? withRoutes(routes => routes.setEnabled(null, enabled))
        : Promise.reject(new Error(extra.customRouteUnsupportedDevice)),
    },
    drpy: {
      get: () => withDrpy(drpy => drpy.get()),
      config: groupId => withDrpy(drpy => drpy.config(groupId)),
      setEnabled: enabled => withDrpy(drpy => drpy.setEnabled(enabled)),
      setGroupEnabled: (groupId, enabled) => withDrpy(drpy => drpy.setGroupEnabled(groupId, enabled)),
      setSiteEnabled: (siteId, enabled) => withDrpy(drpy => drpy.setSiteEnabled(siteId, enabled)),
      upload: (name, input) => withDrpy(drpy => drpy.upload(name, input)),
      refresh: groupId => withDrpy(drpy => drpy.refresh(groupId)),
      remove: groupId => withDrpy(drpy => drpy.remove(groupId)),
    },
    data: {
      home: () => douban.home(),
      filters: type => douban.filters(type),
      channel: (type, query, cursor) => douban.channel(type, query, cursor),
      detail: id => douban.detail(id),
      subject: id => douban.subject(id),
      related: id => douban.related(id),
      byIds: ids => douban.byIds(ids),
      libraryPage: (ids, cursor, request, cachedOnly) => douban.libraryPage(ids, cursor, request, cachedOnly),
      cancelLibrary: async request => { douban.cancelLibrary(request) },
      search: q => douban.search(q),
      searchResults: q => douban.searchResults(q),
      suggest: q => douban.suggest(q),
      titleHints: q => douban.titleHints(q),
      hotSearches: () => douban.hotSearches(),
      person: id => douban.person(id),
      personWorks: (id, cursor) => douban.personWorks(id, cursor),
      availability: (id, episode, key) => withPlayback(playback => playback.availability(id, episode, key)),
      playback: (id, episode, quality, episodeKey) => withPlayback(playback => playback.playback(id, episode, quality, episodeKey)),
      retryPlayback: (id, episode, quality, failure) => withPlayback(playback => playback.retryPlayback(id, episode, quality, failure)),
      sources: (id, episode, episodeKey) => withPlayback(playback => playback.sources(id, episode, episodeKey)),
      playbackRules: () => withPlayback(playback => playback.playbackRules()),
      prepareSwitch: (id, episode, options) => withPlayback(playback => playback.prepareSwitch(id, episode, options)),
      acceptSwitch: (id, episode, selectionId, episodeKey) => withPlayback(playback => playback.acceptSwitch(id, episode, selectionId, episodeKey)),
      confirmPlayback: (id, episode, line, key) => withPlayback(playback => playback.confirmPlayback(id, episode, line, key)),
      align: input => withPlayback(playback => playback.align(input)),
      playbackFrom: (id, episode, source, quality) => withPlayback(playback => playback.playbackFrom(id, episode, source, quality)),
      onHome: listener => douban.onHome(listener),
      onCatalogueUpdate: listener => { catalogueListeners.add(listener); return () => { catalogueListeners.delete(listener) } },
    },
    sources: {
      health: workId => withPlayback(playback => playback.health(workId)),
      metrics: async workId => playbackMetrics(workId),
      observe: (sourceKey, playSeconds, stallSeconds) => withPlayback(playback => playback.observe(sourceKey, playSeconds, stallSeconds)),
    },
    danmu: {
      fetch: async input => {
        const requestKey = input.requestKey || 'player'
        danmuStarts.get(requestKey)?.abort()
        const start = new AbortController()
        danmuStarts.set(requestKey, start)
        danmu ??= import('../main/danmu/service').then(({ DanmuService }) => new DanmuService()).catch(error => {
          danmu = undefined
          throw error
        })
        const checkCurrent = () => {
          if (start.signal.aborted) throw new DOMException('Danmu request cancelled', 'AbortError')
        }
        try {
          const service = await danmu
          checkCurrent()
          service.cancel(requestKey)
          const subject = await douban.subject(input.id, start.signal)
          checkCurrent()
          const meta = douban.getMetadata(input.id)
          return service.fetch({
            workId: input.id,
            title: subject.title,
            originalTitle: subject.originalTitle,
            aliases: meta?.aliases,
            year: subject.year,
            type: subject.type,
            episode: input.episode,
            episodeTitle: input.episodeTitle,
            episodeIndex: input.episodeIndex,
            keyword: input.keyword,
            platform: input.platform,
            candidateId: input.candidateId,
            requestKey,
          })
        } finally {
          if (danmuStarts.get(requestKey) === start) danmuStarts.delete(requestKey)
        }
      },
      cancel: async key => {
        const requestKey = key || 'player'
        danmuStarts.get(requestKey)?.abort()
        danmuStarts.delete(requestKey)
        const service = await danmu?.catch(() => undefined)
        service?.cancel(requestKey)
      },
    },
    user: mobileUserStore(),
    window: {
      minimize: async () => {},
      maximize: async () => {},
      close: async () => {},
      fullscreen: value => {
        if (windowState.fullscreen === value) return fullscreenRequest
        const generation = ++fullscreenGeneration
        windowState = { ...windowState, fullscreen: value }
        fullscreenRequest = fullscreenRequest.catch(() => {}).then(async () => {
          await nativeAction('fullscreen', { enabled: value })
          appliedFullscreen = value
        }).catch(error => {
          if (generation === fullscreenGeneration) {
            windowState = { ...windowState, fullscreen: appliedFullscreen }
            emitWindowState()
          }
          throw error
        })
        emitWindowState()
        return fullscreenRequest
      },
      ...(cfg.platform === 'android' ? {
        requestNativeFullscreenOrientation: async () => {
          await fullscreenRequest.catch(() => {})
          if (!windowState.fullscreen || !appliedFullscreen) return
          await nativeAction('fullscreen-orientation', {})
        },
      } : {}),
      getState: async () => ({ ...windowState }),
      subscribe: listener => {
        windowListeners.add(listener)
        return () => { windowListeners.delete(listener) }
      },
    },
    app: {
      platform: cfg.platform,
      info: async () => ({ version: cfg.version, platform: cfg.platform, arch: cfg.arch }),
      checkUpdate: () => updater.checkUpdate(),
      downloadUpdate: () => updater.downloadUpdate(progress => {
        for (const listener of progressListeners) listener(progress)
      }),
      installUpdate: () => updater.installUpdate(notice => {
        for (const listener of noticeListeners) listener(notice)
      }),
      onUpdateProgress: listener => {
        progressListeners.add(listener)
        return () => { progressListeners.delete(listener) }
      },
      openReleases: () => updater.openReleases(),
      subscribe: listener => {
        noticeListeners.add(listener)
        return () => { noticeListeners.delete(listener) }
      },
      onBeforeClose: listener => {
        beforeCloseListeners.add(listener)
        return () => { beforeCloseListeners.delete(listener) }
      },
    },
  }

  window.panda = bridge
  return bridge
}
