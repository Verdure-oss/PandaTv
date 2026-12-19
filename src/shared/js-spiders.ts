import type { ContextEvalOptions, QuickJSAsyncContext, QuickJSContext, QuickJSHandle } from 'quickjs-emscripten-core'
import type { CustomSource, RouteRead } from './custom-routes'
import { headersForTarget, routeUrl } from './custom-route-address'
import { deadline } from './request-deadline'
import { EpisodeLoginRequiredError, type LocalSpiders, type SpiderCall, type SpiderResponse } from './local-spiders'
import { CHEERIO_MODULE, tvBoxDom } from './tvbox-dom'
import { TVBOX_CATVOD_MODULE, TVBOX_CRYPTO_MODULE, TVBOX_CRYPTO_SOURCE } from './tvbox-js-assets'
import { DRPY_MODULE } from './drpy-runtime'
import { isBundledJsApi } from './bundled-spiders'

const MAX_SCRIPT_BYTES = 2 * 1024 * 1024
const MAX_CONTEXTS = 4
const CALL_TIMEOUT = 20_000
export interface JsSpidersOptions {
  maxContexts?: number
  memoryLimitBytes?: number
}
const scriptUrl = (api: string) => isBundledJsApi(api) ? new URL(api) : routeUrl(api)
const asModule = (script: string) => /\bexport\s+(?:default|\{|\*|(?:async\s+)?(?:function|class|const|let|var))/.test(script) ? script
  : script + '\nimport { createSpider as __pandaDrpy } from "assets://panda/drpy.js";\n'
    + 'export default typeof rule !== "undefined" ? __pandaDrpy(rule) : typeof __JS_SPIDER__ !== "undefined" ? __JS_SPIDER__ : globalThis.__JS_SPIDER__ || {};'
export type SyncRouteRead = (url: URL, options?: Parameters<RouteRead>[1]) => Awaited<ReturnType<RouteRead>>
const isAsyncContext = (context: QuickJSContext): context is QuickJSAsyncContext =>
  typeof (context as QuickJSAsyncContext).evalCodeAsync === 'function'
const evaluate = async (context: QuickJSContext, code: string, filename?: string, options?: ContextEvalOptions) =>
  isAsyncContext(context) ? context.evalCodeAsync(code, filename, options) : context.evalCode(code, filename, options)
const PRELUDE = `
globalThis.window = globalThis; globalThis.global = globalThis;
globalThis.console = { log() {}, warn() {}, error() {} }; globalThis.log = console.log;
globalThis.local = { get: (key, name) => __pandaLocal('get', key + ':' + name, ''),
  set: (key, name, value) => __pandaLocal('set', key + ':' + name, String(value)),
  delete: (key, name) => __pandaLocal('delete', key + ':' + name, '') };
globalThis.req = (url, options) => { const result = (globalThis.__pandaPumpingJobs ? __pandaRequestAsync : __pandaRequest)(String(url), JSON.stringify(options || {}));
  return result && typeof result.then === 'function' ? result.then(JSON.parse) : JSON.parse(result); };
globalThis.request = (url, options) => { const result = req(url, options);
  return result && typeof result.then === 'function' ? result.then(value => value.content) : result.content; };
globalThis.joinUrl = (base, path) => __pandaUrl(String(base), String(path));
globalThis.urljoin = joinUrl;
globalThis.pdfa = (html, selector) => JSON.parse(__pandaDom(String(html), String(selector), 'nodes', '')).map(node => node.html);
globalThis.pdfh = (html, selector) => { const parts = selector.split('&&'); const attr = parts.pop();
  return __pandaDom(String(html), parts.join('&&') || '*:eq(0)', attr === 'Text' ? 'text' : attr === 'Html' ? 'html' : 'attr', attr); };
globalThis.pd = (html, selector, base) => { const value = pdfh(html, selector); return value ? joinUrl(base || __pandaApi, value) : ''; };
globalThis.btoa = value => __pandaBase64('encode', String(value));
globalThis.atob = value => __pandaBase64('decode', String(value));
globalThis.base64Encode = value => CryptoJS.enc.Base64.stringify(CryptoJS.enc.Utf8.parse(String(value)));
globalThis.base64Decode = value => CryptoJS.enc.Base64.parse(String(value)).toString(CryptoJS.enc.Utf8);
globalThis.setItem = (key, value) => __pandaLocal('set', String(key), String(value));
globalThis.getItem = (key, fallback) => __pandaLocal('get', String(key), '') || fallback || '';
`

interface Instance {
  context: QuickJSContext
  queue: Promise<unknown>
  running: boolean
  deadline: number
  signal?: AbortSignal
  initialized: boolean
  hostJobs: Set<Promise<unknown>>
}

interface Slot { instance: Promise<Instance>; users: number }

/** Downloaded code runs in an isolated VM with only the TVBox host API. */
export class JsSpiders implements LocalSpiders {
  private instances = new Map<string, Slot>()
  private available = new Set<() => void>()
  private scripts = new Map<string, string>()
  private values = new Map<string, Map<string, string>>()
  private disposed = false
  private readonly maxContexts: number
  private readonly memoryLimitBytes: number

  constructor(private readonly read: RouteRead,
    private readonly contextFactory: () => Promise<QuickJSContext>,
    private readonly builtins: Readonly<Record<string, string>> = {},
    private readonly readSync?: SyncRouteRead,
    options: JsSpidersOptions = {}) {
    this.maxContexts = options.maxContexts ?? MAX_CONTEXTS
    this.memoryLimitBytes = options.memoryLimitBytes ?? 64 * 1024 * 1024
  }

  async run(source: CustomSource, call: SpiderCall, signal?: AbortSignal): Promise<SpiderResponse> {
    if (this.disposed || source.custom.plugin?.kind !== 'js') throw new Error('该线路未配置 JavaScript 爬虫')
    if (signal?.aborted) throw new Error('TVBox 请求已取消')
    const slot = await this.acquire(source, signal)
    try {
      const instance = await slot.instance
      const task = instance.queue.then(async () => {
        if (this.disposed || signal?.aborted) throw new Error('TVBox 请求已取消')
        instance.running = true
        instance.signal = signal
        instance.deadline = Date.now() + CALL_TIMEOUT
        try {
          const context = instance.context
          if (!instance.initialized) {
            const api = scriptUrl(source.api).href
            const code = `import * as entry from ${JSON.stringify(api)};
              globalThis.__pandaSpider = typeof entry.default === 'function' ? new entry.default()
                : entry.default || entry.__JS_SPIDER__ || globalThis.__JS_SPIDER__ || entry;
              globalThis.__pandaInit = typeof __pandaSpider.init === 'function'
                ? __pandaSpider.init(${JSON.stringify(source.custom.plugin!.ext)}) : undefined;`
            const result = await evaluate(context, code, 'panda-entry.mjs', { type: 'module' })
            await this.result(instance, result)
            await this.result(instance, await evaluate(context, '__pandaInit', 'panda-init.js'))
            instance.initialized = true
          }
          const [method, args] = this.arguments(call)
          const aliases: Record<string, string> = { home: 'homeContent', category: 'categoryContent', search: 'searchContent', detail: 'detailContent', play: 'playerContent' }
          const result = await evaluate(context, `
            (() => {
              const primary = ${JSON.stringify(method)}, alternate = ${JSON.stringify(aliases[method] ?? method)};
              const method = typeof __pandaSpider[primary] === 'function' ? primary : alternate;
              if (typeof __pandaSpider[method] !== 'function') throw Error('TVBox 爬虫缺少 ' + primary);
              const args = ${JSON.stringify(args)};
              if (method === 'detailContent') args[0] = [args[0]];
              return __pandaSpider[method](...args);
            })();`, 'panda-call.js')
          return { text: await this.result(instance, result), url: scriptUrl(source.api) }
        } finally { instance.running = false; instance.signal = undefined }
      })
      instance.queue = task.catch(() => undefined)
      return await task
    } finally {
      slot.users--
      for (const resolve of this.available) resolve()
      this.available.clear()
    }
  }

  private async result(instance: Instance, result: ReturnType<QuickJSContext['evalCode']>): Promise<string> {
    const context = instance.context
    const handle = context.unwrapResult(result)
    try {
      let state = context.getPromiseState(handle)
      while (state.type === 'pending') {
        if (Date.now() > instance.deadline || instance.signal?.aborted) throw new Error('TVBox 爬虫请求超时或已取消')
        context.setProp(context.global, '__pandaPumpingJobs', context.true)
        let jobs
        try { jobs = context.runtime.executePendingJobs() }
        finally { context.setProp(context.global, '__pandaPumpingJobs', context.false) }
        if (jobs.error) {
          const problem = context.dump(jobs.error)
          jobs.error.dispose()
          throw new Error(JSON.stringify(problem))
        }
        state = context.getPromiseState(handle)
        if (state.type === 'pending' && jobs.value === 0) {
          if (!instance.hostJobs.size) throw new Error('TVBox 爬虫的异步请求未完成')
          await Promise.race(instance.hostJobs)
        }
      }
      if (state.type === 'rejected') {
        const problem = context.dump(state.error)
        state.error.dispose()
        if (problem?.message === 'PANDA_EPISODE_LOGIN_REQUIRED') throw new EpisodeLoginRequiredError()
        throw new Error(JSON.stringify(problem))
      }
      const value = context.dump(state.value)
      if (!state.notAPromise) state.value.dispose()
      const text = typeof value === 'string' ? value : JSON.stringify(value ?? {})
      if (text.length > MAX_SCRIPT_BYTES) throw new Error('TVBox 爬虫响应超出限制')
      return text
    } finally { handle.dispose() }
  }

  private arguments(call: SpiderCall): [string, unknown[]] {
    switch (call.action) {
      case 'home': return ['home', [call.filter ?? false]]
      case 'category': return ['category', [call.id, call.page, call.filter ?? false, call.extend ?? {}]]
      case 'search': return ['search', [call.keyword, call.quick ?? false, call.page]]
      case 'detail': return ['detail', [call.id]]
      case 'player': return ['play', [call.flag, call.id, call.flags ?? []]]
      case 'proxy': return ['proxy', [call.params]]
    }
  }

  private async create(source: CustomSource): Promise<Instance> {
    const context = await this.contextFactory()
    if (!this.readSync && !isAsyncContext(context)) {
      context.dispose()
      throw new Error('TVBox 同步引擎需要同步网络接口')
    }
    const instance: Instance = { context, queue: Promise.resolve(), running: false, deadline: Date.now() + CALL_TIMEOUT,
      initialized: false, hostJobs: new Set() }
    context.runtime.setMemoryLimit(this.memoryLimitBytes)
    context.runtime.setMaxStackSize(1024 * 1024)
    context.runtime.setInterruptHandler(() => this.disposed || Boolean(instance.signal?.aborted) || Date.now() > instance.deadline)
    const api = scriptUrl(source.api).href
    const properties = this.values.get(source.key) ?? new Map<string, string>()
    this.values.set(source.key, properties)
    const assign = (name: string, handle: QuickJSHandle) => handle.consume(value => context.setProp(context.global, name, value))
    assign('__pandaApi', context.newString(api))
    assign('__pandaUrl', context.newFunction('url', (base, path) => context.newString(routeUrl(context.getString(path), context.getString(base)).href)))
    assign('__pandaDom', context.newFunction('dom', (html, selector, op, attribute) => context.newString(
      tvBoxDom(context.getString(html), context.getString(selector), context.getString(op), context.getString(attribute)))))
    assign('__pandaLocal', context.newFunction('local', (action, key, value) => {
      const name = context.getString(key).slice(0, 256)
      const op = context.getString(action)
      if (op === 'set') { if (properties.size < 256 || properties.has(name)) properties.set(name, context.getString(value).slice(0, 16384)) }
      else if (op === 'delete') properties.delete(name)
      return context.newString(properties.get(name) ?? '')
    }))
    assign('__pandaBase64', context.newFunction('base64', (action, value) => {
      const input = context.getString(value)
      if (input.length > MAX_SCRIPT_BYTES) throw new Error('TVBox 编码内容超出限制')
      return context.newString(context.getString(action) === 'encode' ? btoa(input) : atob(input))
    }))
    assign('__pandaRandom', context.newFunction('random', size => {
      const length = context.getNumber(size)
      if (!Number.isInteger(length) || length < 0 || length > 65536) throw new Error('TVBox 随机内容超出限制')
      return context.newString(JSON.stringify(Array.from(globalThis.crypto.getRandomValues(new Uint8Array(length)))))
    }))
    const requestOptions = (target: QuickJSHandle, options: QuickJSHandle) => {
      const address = routeUrl(context.getString(target), api)
      const value = JSON.parse(context.getString(options)) as Record<string, unknown>
      const headers = { ...headersForTarget(api, address, source.custom.headers), ...this.headers(value.headers) }
      const method: 'GET' | 'POST' = String(value.method ?? 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET'
      const body = typeof value.body === 'string' ? value.body : undefined
      return { address, options: { headers, method, body, signal: instance.signal } }
    }
    const responseText = (response: Awaited<ReturnType<RouteRead>>) => {
      if (response.text.length > MAX_SCRIPT_BYTES) throw new Error('TVBox 网络响应超出限制')
      return JSON.stringify({ code: response.status ?? 200, content: response.text, headers: response.headers ?? {}, url: response.url.href })
    }
    const knownScript = (name: string) => {
      const known = this.builtins[name] ?? (name === 'catvod' ? TVBOX_CATVOD_MODULE
        : name === 'assets://panda/drpy.js' ? DRPY_MODULE
        : /^assets:\/\/.*cheerio(?:\.min)?\.js$/.test(name) ? CHEERIO_MODULE
        : /^assets:\/\/.*crypto-js(?:\.min)?\.js$/.test(name) ? TVBOX_CRYPTO_MODULE : undefined)
      if (known !== undefined) return known
      return this.scripts.get(routeUrl(name).href)
    }
    const cacheScript = (name: string, response: Awaited<ReturnType<RouteRead>>) => {
      if (response.text.length > MAX_SCRIPT_BYTES) throw new Error('TVBox 脚本超出限制')
      if (this.scripts.size >= 64) this.scripts.delete(this.scripts.keys().next().value!)
      const script = asModule(response.text)
      this.scripts.set(routeUrl(name).href, script)
      return script
    }
    const normalize = (base: string, name: string) => name.startsWith('assets://') || name === 'catvod' ? name : routeUrl(name, base.startsWith('http') ? base : api).href
    const readForCall: RouteRead = async (address, options) => {
      const bounds = deadline(instance.signal, Math.max(1, instance.deadline - Date.now()))
      try { return await this.read(address, { ...options, signal: bounds.signal }) }
      finally { bounds.dispose() }
    }
    const readSync = this.readSync
    if (readSync) {
      // Native TV networking already has a synchronous Java bridge. Avoid Asyncify's
      // WASM stack rewinding on older WebViews while keeping guest promises supported.
      const request = (target: QuickJSHandle, options: QuickJSHandle) => {
        const value = requestOptions(target, options)
        return context.newString(responseText(readSync(value.address, value.options)))
      }
      assign('__pandaRequest', context.newFunction('request', request))
      assign('__pandaRequestAsync', context.newFunction('requestAsync', request))
      context.runtime.setModuleLoader(name => knownScript(name) ?? cacheScript(name, readSync(routeUrl(name), { signal: instance.signal })), normalize)
    } else if (isAsyncContext(context)) {
      const request = (target: QuickJSHandle, options: QuickJSHandle) => {
        const value = requestOptions(target, options)
        return readForCall(value.address, value.options).then(responseText)
      }
      assign('__pandaRequest', context.newAsyncifiedFunction('request', async (target, options) => context.newString(await request(target, options))))
      assign('__pandaRequestAsync', context.newFunction('requestAsync', (target, options) => {
        // Pending-job execution is synchronous in the public QuickJS API. Use a guest
        // promise there; the initial synchronous TVBox request still uses Asyncify.
        const deferred = context.newPromise()
        const settling = request(target, options).then(value => context.newString(value).consume(deferred.resolve),
          error => context.newError(error instanceof Error ? error.message : String(error)).consume(deferred.reject))
          .finally(() => { instance.hostJobs.delete(settling); deferred.dispose() })
        instance.hostJobs.add(settling)
        return deferred.handle.dup()
      }))
      context.runtime.setModuleLoader(async name => knownScript(name) ?? cacheScript(name, await readForCall(routeUrl(name))), normalize)
    }
    try {
      context.unwrapResult(await evaluate(context, `globalThis.window = globalThis; globalThis.global = globalThis;
        globalThis.crypto = { getRandomValues: value => { const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
          bytes.set(JSON.parse(__pandaRandom(bytes.length))); return value; } };\n` + TVBOX_CRYPTO_SOURCE + '\n' + PRELUDE)).dispose()
      return instance
    }
    catch (error) { context.dispose(); throw error }
  }

  private headers(value: unknown): Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter(([key, item]) => typeof item === 'string' && !/[\r\n]/.test(key + item)))
  }

  private async acquire(source: CustomSource, signal?: AbortSignal): Promise<Slot> {
    while (!this.disposed && !signal?.aborted) {
      const existing = this.instances.get(source.key)
      if (existing) { existing.users++; return existing }
      if (this.instances.size >= this.maxContexts) {
        const idle = [...this.instances].find(([, slot]) => slot.users === 0)
        if (idle) {
          this.instances.delete(idle[0])
          void idle[1].instance.then(async instance => { await instance.queue; await Promise.allSettled(instance.hostJobs); instance.context.dispose() }).catch(() => undefined)
        } else {
          await new Promise<void>(resolve => {
            const wake = () => { this.available.delete(wake); signal?.removeEventListener('abort', wake); resolve() }
            this.available.add(wake)
            signal?.addEventListener('abort', wake, { once: true })
          })
          continue
        }
      }
      const slot = { instance: this.create(source), users: 1 }
      this.instances.set(source.key, slot)
      void slot.instance.catch(() => { if (this.instances.get(source.key) === slot) this.instances.delete(source.key) })
      return slot
    }
    throw new Error('TVBox 请求已取消')
  }

  dispose() {
    this.disposed = true
    for (const slot of this.instances.values()) void slot.instance.then(async instance => { await instance.queue; await Promise.allSettled(instance.hostJobs); instance.context.dispose() }).catch(() => undefined)
    for (const resolve of this.available) resolve()
    this.available.clear()
    this.instances.clear()
    this.scripts.clear()
    this.values.clear()
  }

  releaseMemory() {
    for (const [key, slot] of [...this.instances]) {
      if (slot.users !== 0) continue
      this.instances.delete(key)
      void slot.instance.then(async instance => { await instance.queue; await Promise.allSettled(instance.hostJobs); instance.context.dispose() }).catch(() => undefined)
    }
    this.scripts.clear()
    this.values.clear()
  }
}
