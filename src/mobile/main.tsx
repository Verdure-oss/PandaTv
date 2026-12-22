import './compat'
import '@fontsource-variable/inter'
import './styles.css'

declare function pandaBootFailed(): void

const bootPanel = document.querySelector('.mobile-boot')
let root: import('react-dom/client').Root | undefined
let failed = false

function showBootError() {
  if (failed) return
  failed = true
  root?.unmount()
  root = undefined
  const container = document.getElementById('root')
  if (!container || !bootPanel) return
  container.textContent = ''
  container.appendChild(bootPanel)
  pandaBootFailed()
}

async function boot() {
  // WebView 66–83 reports support for gap in grid but lays flex children flush.
  const row = document.createElement('div')
  row.style.cssText = 'position:absolute;display:flex;flex-direction:column;row-gap:1px;visibility:hidden'
  row.appendChild(document.createElement('div'))
  row.appendChild(document.createElement('div'))
  document.body.appendChild(row)
  if (!row.offsetHeight) document.documentElement.dataset.noFlexGap = ''
  row.remove()

  if (typeof window.ResizeObserver === 'undefined') {
    window.ResizeObserver = (await import('resize-observer-polyfill')).default
  }
  // Keep initialization failures inside this promise, including failed module evaluation.
  const [{ StrictMode, createElement }, { createRoot }, { App }, { installMobileBridge }] = await Promise.all([
    import('react'), import('react-dom/client'), import('../renderer/App'), import('./bridge'),
  ])
  const bridge = await installMobileBridge()
  // A high display density can put a full-size Android phone in a 320px
  // viewport. Use the screen's short side so the keyboard can't change scale.
  const shortSide = Math.min(screen.width, screen.height)
  const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')
  if (bridge.app.platform === 'android' && devicePixelRatio >= 3 && shortSide > 0 && shortSide < 340 && viewport) {
    const scale = Math.max(0.94, shortSide / 340)
    document.documentElement.style.setProperty('--viewport-scale', String(scale))
    viewport.content = viewport.content.replace('initial-scale=1', `initial-scale=${scale}`)
  }
  root = createRoot(document.getElementById('root')!, {
    onUncaughtError: () => { queueMicrotask(showBootError) },
  })
  root.render(createElement(StrictMode, null, createElement(App)))
}

void boot().catch(showBootError)
