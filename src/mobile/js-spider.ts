import wasmUrl from '@jitl/quickjs-wasmfile-release-asyncify/wasm?url'
import { newQuickJSAsyncWASMModuleFromVariant, newVariant } from 'quickjs-emscripten-core'
import RELEASE_ASYNC from '@jitl/quickjs-wasmfile-release-asyncify'
import { JsSpiders } from '../shared/js-spiders'
import type { RouteRead } from '../shared/custom-routes'

export const MOBILE_JS_MAX_CONTEXTS = 1
export const MOBILE_JS_MEMORY_LIMIT_BYTES = 24 * 1024 * 1024

export function createMobileJsSpiders(read: RouteRead): JsSpiders {
  return new JsSpiders(read, async () => {
    const module = await newQuickJSAsyncWASMModuleFromVariant(newVariant(RELEASE_ASYNC, { wasmLocation: wasmUrl }))
    return module.newContext()
  }, {}, undefined, { maxContexts: MOBILE_JS_MAX_CONTEXTS, memoryLimitBytes: MOBILE_JS_MEMORY_LIMIT_BYTES })
}
