/** Package-owned entry points; arbitrary assets: addresses remain invalid. */
export const BUNDLED_DRPY_JS_API = 'assets://panda/drpy.js'
export const BUNDLED_JS_APIS = [BUNDLED_DRPY_JS_API] as const
export function isBundledJsApi(value: string): boolean {
  return (BUNDLED_JS_APIS as readonly string[]).includes(value)
}
