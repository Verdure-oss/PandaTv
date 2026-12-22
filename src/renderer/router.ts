import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { SEARCH_QUERY_MAX } from '../contract/constants'

type NavigationState = { pandaIndex: number }
let index = typeof history.state?.pandaIndex === 'number' ? history.state.pandaIndex : 0
if (!history.state || typeof history.state.pandaIndex !== 'number') {
  history.replaceState({ ...history.state, pandaIndex: index } satisfies NavigationState, '')
}

const listeners = new Set<() => void>()
const leaving = new Set<() => void>()
type BackHandler = () => boolean
const backHandlers: BackHandler[] = []
let observedHash = location.hash
function parseRoute(hash: string) {
  const route = (hash || '#/').slice(1)
  const queryStart = route.indexOf('?')
  return {
    path: (queryStart < 0 ? route : route.slice(0, queryStart)) || '/',
    query: new URLSearchParams(queryStart < 0 ? '' : route.slice(queryStart + 1)),
  }
}
function changed() {
  if (location.hash !== observedHash) { leaving.forEach(listener => listener()); observedHash = location.hash }
  if (typeof history.state?.pandaIndex !== 'number') {
    index += 1
    history.replaceState({ ...history.state, pandaIndex: index }, '')
  } else index = history.state.pandaIndex
  listeners.forEach(listener => listener())
}
export function onRouteLeave(listener: () => void) { leaving.add(listener); return () => { leaving.delete(listener) } }
export function registerBackHandler(handler: BackHandler) {
  backHandlers.push(handler)
  return () => {
    const position = backHandlers.lastIndexOf(handler)
    if (position >= 0) backHandlers.splice(position, 1)
  }
}

// Match the visible layer before the WebView can deliver another Back event.
// A re-render of a parent must not move it above its nested dialog.
export function useBackHandler(active: boolean, dismiss: () => void) {
  const latest = useRef(dismiss)
  useLayoutEffect(() => { latest.current = dismiss })
  useLayoutEffect(() => {
    if (!active) return
    return registerBackHandler(() => {
      latest.current()
      return true
    })
  }, [active])
}

export function dismissBackLayer() {
  for (let position = backHandlers.length - 1; position >= 0; position--) {
    try {
      if (backHandlers[position]()) return true
    } catch {
      /* A broken overlay handler must not swallow the Back key. */
    }
  }
  return false
}

export function handleBack(): 'handled' | 'back' | 'exit' {
  if (dismissBackLayer()) return 'handled'
  if (parseRoute(location.hash).path !== '/') {
    back('/')
    return 'back'
  }
  return 'exit'
}
addEventListener('hashchange', changed)
addEventListener('popstate', changed)

export function go(path: string, { replace = false }: { replace?: boolean } = {}) {
  const hash = `#${path.startsWith('/') ? path : `/${path}`}`
  if (replace) {
    history.replaceState({ ...history.state, pandaIndex: index }, '', hash)
    changed()
  } else location.hash = hash
}

export function back(fallback = '/') {
  const { path, query } = parseRoute(location.hash)
  if (path === '/search' && query.get('q')?.trim()) go('/search', { replace: true })
  else if (index > 0) history.back()
  else go(fallback, { replace: true })
}

export function searchTerm(query: string) {
  // A legacy search chip or a pasted URL can exceed the native input limit.
  return query.trim().slice(0, SEARCH_QUERY_MAX).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
}

export function searchPath(query: string) {
  return '/search?q=' + encodeURIComponent(searchTerm(query))
}

export function submitSearch(query: string) {
  const value = query.trim()
  if (value) go(searchPath(value), { replace: parseRoute(location.hash).path === '/search' })
}

export function episodePath(id: string, episode: number, key?: string) {
  return '/play/' + id + '/' + episode + (key ? '?issue=' + key : '')
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useRoute() {
  const hash = useSyncExternalStore(subscribe, () => `${index}:${location.hash || '#/'}`)
  return { ...parseRoute(hash.slice(hash.indexOf(':') + 1)), key: hash, index }
}
