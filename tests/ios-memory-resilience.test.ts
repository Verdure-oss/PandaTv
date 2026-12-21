import { describe, expect, test, vi } from 'vitest'
import { DanmuService } from '../src/main/danmu/service'
import type { LocalSpiders } from '../src/shared/local-spiders'
import { parseRoute } from '../src/shared/custom-routes'

describe('iOS/mobile memory resilience', () => {
  test('DanmuService.releaseMemory clears caches without aborting active requests', async () => {
    let resolveComments!: (value: Array<{ time: number; mode: 1; color: number; text: string }>) => void
    const pendingComments = new Promise<Array<{ time: number; mode: 1; color: number; text: string }>>(resolve => {
      resolveComments = resolve
    })
    let calls = 0
    const service = new DanmuService({
      adapters: {
        tencent: {
          platform: 'tencent',
          search: async () => [{ id: 'tc-1', mediaId: 'tc-1', platform: 'tencent', platformLabel: '腾讯', title: '测试片', year: 2025 }],
          episodes: async () => [
            { number: 1, title: '第1集', url: 'https://v.qq.com/x/1' },
            { number: 2, title: '第2集', url: 'https://v.qq.com/x/2' },
          ],
          comments: async (_url, signal) => {
            calls++
            if (calls === 1) return [{ time: 1, mode: 1, color: 0xffffff, text: 'hello' }]
            const result = await pendingComments
            if (signal?.aborted) throw new Error('aborted')
            return result
          },
        },
        iqiyi: { platform: 'iqiyi', search: async () => [], episodes: async () => [], comments: async () => [] },
        youku: { platform: 'youku', search: async () => [], episodes: async () => [], comments: async () => [] },
        mango: { platform: 'mango', search: async () => [], episodes: async () => [], comments: async () => [] },
        bilibili: { platform: 'bilibili', search: async () => [], episodes: async () => [], comments: async () => [] },
      },
    })

    const first = await service.fetch({ workId: 'db-1', title: '测试片', year: 2025, episode: 1, requestKey: 'player' })
    expect(first.comments.length).toBe(1)
    expect(service.cacheStats().episodes).toBe(1)

    const secondPromise = service.fetch({ workId: 'db-2', title: '测试片', year: 2025, episode: 2, requestKey: 'player' })
    await Promise.resolve()
    service.releaseMemory()
    expect(service.cacheStats()).toEqual({ episodes: 0, searches: 0, episodeLists: 0 })

    resolveComments([{ time: 2, mode: 1, color: 0xffffff, text: 'still-alive' }])
    const second = await secondPromise
    expect(second.comments.length).toBe(1)
  })

  test('mobileSpiders forwards releaseMemory to the lazy JS spider engine', async () => {
    const releaseMemory = vi.fn()
    const run = vi.fn(async () => ({ url: new URL('https://example.org/a.js'), text: '{"list":[]}' }))
    const dispose = vi.fn()
    vi.resetModules()
    vi.doMock('../src/mobile/js-spider', () => ({
      createMobileJsSpiders: (): LocalSpiders => ({ run, releaseMemory, dispose }),
    }))
    try {
      const { mobileSpiders } = await import('../src/mobile/tvbox-runtime')
      const spiders = mobileSpiders()
      const source = parseRoute(
        JSON.stringify({ sites: [{ key: 's1', type: 3, api: './a.js' }] }),
        's1',
        'https://example.org/route.json',
      ).sources[0]!
      await spiders.run(source, { action: 'search', keyword: '测试', page: '1' })
      spiders.releaseMemory?.()
      expect(releaseMemory).toHaveBeenCalledTimes(1)
      spiders.dispose?.()
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      vi.doUnmock('../src/mobile/js-spider')
      vi.resetModules()
    }
  })

  test('createMobileJsSpiders reuses a single QuickJS WASM module across context evictions', async () => {
    const createWasm = vi.fn(async () => ({
      newContext: vi.fn(() => ({
        dispose: vi.fn(),
      })),
    }))
    vi.resetModules()
    vi.doMock('quickjs-emscripten-core', () => ({
      newQuickJSAsyncWASMModuleFromVariant: createWasm,
      newVariant: vi.fn((variant: unknown) => variant),
    }))
    try {
      const { createMobileJsSpiders } = await import('../src/mobile/js-spider')
      const spiders = createMobileJsSpiders(async url => ({ url, text: '' }))
      const factory = (spiders as unknown as { contextFactory: () => Promise<unknown> }).contextFactory
      await factory()
      await factory()
      expect(createWasm).toHaveBeenCalledTimes(1)
    } finally {
      vi.doUnmock('quickjs-emscripten-core')
      vi.resetModules()
    }
  })
})
