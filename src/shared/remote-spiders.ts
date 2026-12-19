import type { CustomSource } from './custom-routes'
import type { LocalSpiders, SpiderCall, SpiderJarSpec, SpiderResponse, SpiderReview } from './local-spiders'
import { CLOUD_DRIVE_PROVIDERS, type CloudDriveProvider, type CloudDriveState } from './cloud-drives'

export interface SpiderEndpoint {
  origin: string
  cacheKey?: string
  request(operation: string, payload: unknown, signal?: AbortSignal): Promise<Record<string, unknown>>
}

/** Android DEX stays on Android and runs only through that device's local native service. */
export class RemoteSpiders implements LocalSpiders {
  private configuration?: { key: string; task: Promise<void> }
  constructor(private readonly endpoint: () => Promise<SpiderEndpoint>) {}

  async configure(sources: CustomSource[], signal?: AbortSignal): Promise<void> {
    const jars = sources.filter(source => source.custom.plugin?.kind === 'jar' || source.custom.parserJar)
    if (!jars.length && !this.configuration) return
    const endpoint = await this.endpoint()
    const key = (endpoint.cacheKey ?? endpoint.origin) + JSON.stringify(jars)
    if (this.configuration?.key === key) return this.configuration.task
    const task = endpoint.request('configure', { sources: jars }, signal).then(() => undefined)
    const configuration = { key, task }
    this.configuration = configuration
    void task.catch(() => { if (this.configuration === configuration) this.configuration = undefined })
    return task
  }

  async run(source: CustomSource, call: SpiderCall, signal?: AbortSignal): Promise<SpiderResponse> {
    const endpoint = await this.endpoint()
    const response = await endpoint.request('run', { source, call }, signal)
    if (typeof response.text !== 'string') throw new Error('TVBox 插件响应无效')
    const nativeMedia = response.nativeMedia === true
    return { text: response.text, url: new URL(endpoint.origin), nativeMedia }
  }

  async review(scope: string, spec: SpiderJarSpec): Promise<SpiderReview> {
    const endpoint = await this.endpoint()
    const response = await endpoint.request('review', { scope, spec })
    if (typeof response.sha256 !== 'string' || !/^[a-f\d]{64}$/.test(response.sha256)) throw new Error('TVBox 插件指纹无效')
    const approved = response.approved === true
    return { scope, spec, sha256: response.sha256, approved, shareCloud: approved && response.shareCloud === true }
  }

  async approve(review: SpiderReview): Promise<void> {
    const endpoint = await this.endpoint()
    await endpoint.request('approve', { scope: review.scope, spec: review.spec, sha256: review.sha256, shareCloud: review.shareCloud === true })
  }

  async cloudStates(scopes: string[], signal?: AbortSignal): Promise<Record<string, CloudDriveState[]>> {
    const endpoint = await this.endpoint()
    const response = await endpoint.request('cloud-state', { scopes }, signal)
    const result: Record<string, CloudDriveState[]> = {}
    for (const scope of scopes) {
      const values = (response.states as Record<string, unknown> | undefined)?.[scope]
      result[scope] = Array.isArray(values) ? values.filter((value): value is CloudDriveState =>
        value && CLOUD_DRIVE_PROVIDERS.includes(value.provider) && typeof value.name === 'string' && typeof value.loggedIn === 'boolean') : []
    }
    return result
  }

  async cloudAction(scope: string, specs: SpiderJarSpec[], provider: CloudDriveProvider, action: 'login' | 'save' | 'logout', credential?: string): Promise<void> {
    const endpoint = await this.endpoint()
    await endpoint.request('cloud-' + action, { scope, specs, provider, credential })
  }

  async sniff(url: URL, headers: Record<string, string>, signal?: AbortSignal): Promise<SpiderResponse> {
    const endpoint = await this.endpoint()
    const response = await endpoint.request('sniff', { url: url.href, headers }, signal)
    if (typeof response.text !== 'string') throw new Error('TVBox 网页解析响应无效')
    return { text: response.text, url }
  }

  async parse(source: CustomSource, id: string, flag: string, parserIndex: number, signal?: AbortSignal): Promise<SpiderResponse> {
    const endpoint = await this.endpoint()
    const response = await endpoint.request('parse', { source, id, flag, parserIndex }, signal)
    if (typeof response.text !== 'string') throw new Error('TVBox 聚合解析响应无效')
    return { text: response.text, url: new URL(endpoint.origin), nativeMedia: response.nativeMedia === true }
  }
}

export class CombinedSpiders implements LocalSpiders {
  constructor(private readonly js: LocalSpiders, private readonly native: RemoteSpiders, private readonly pageSniffer?: NonNullable<LocalSpiders['sniff']>, readonly sniffFallbackDelayMs?: number) {}
  configure(sources: CustomSource[], signal?: AbortSignal) { return this.native.configure(sources, signal) }
  run(source: CustomSource, call: SpiderCall, signal?: AbortSignal) {
    return (source.custom.plugin?.kind === 'js' ? this.js : this.native).run(source, call, signal)
  }
  review(scope: string, spec: SpiderJarSpec) { return this.native.review(scope, spec) }
  approve(review: SpiderReview) { return this.native.approve(review) }
  cloudStates(scopes: string[], signal?: AbortSignal) { return this.native.cloudStates(scopes, signal) }
  cloudAction(scope: string, specs: SpiderJarSpec[], provider: CloudDriveProvider, action: 'login' | 'save' | 'logout', credential?: string) {
    return this.native.cloudAction(scope, specs, provider, action, credential)
  }
  sniff(url: URL, headers: Record<string, string>, signal?: AbortSignal) { return (this.pageSniffer ?? this.native.sniff.bind(this.native))(url, headers, signal) }
  parse(source: CustomSource, id: string, flag: string, parserIndex: number, signal?: AbortSignal) { return this.native.parse(source, id, flag, parserIndex, signal) }
  dispose() { this.js.dispose?.() }
  releaseMemory() { this.js.releaseMemory?.() }
}
