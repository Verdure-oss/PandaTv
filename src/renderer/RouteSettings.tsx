import { Dialog } from '@base-ui/react/dialog'
import { memo, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { fmt, t } from '../contract/copy'
import { extra } from '../copy.extra'
import type { CustomRoutesSnapshot } from '../shared/custom-routes'
import type { DrpyGroupSummary, DrpyRoutesSnapshot } from '../shared/drpy-routes'
import { MAX_ROUTE_BYTES, MAX_ROUTE_NAME } from '../shared/custom-route-constants'
import { inspectDrpyScript } from '../shared/drpy-script'
import { ErrorState, Icon, Spinner, Tabs } from './components'
import { isMobilePlatform } from './device'
import { useBackHandler } from './router'
import { errorText, useRemote } from './state'
import type { CloudDriveState } from '../shared/cloud-drives'

type RouteView =
  | { kind: 'list' | 'builtIn' | 'add' | 'drpy' }
  | { kind: 'detail' | 'edit' | 'remove' | 'plugins' | 'cloud' | 'drpyDetail' | 'drpyRemove'; id: string }

const titles: Record<RouteView['kind'], string> = {
  list: extra.routeManageTitle,
  builtIn: extra.customRouteBuiltIn,
  detail: extra.customRouteDetail,
  add: extra.customRouteAddTitle,
  edit: extra.customRouteEditTitle,
  remove: extra.customRouteRemove,
  plugins: extra.tvBoxPlugins,
  cloud: extra.cloudDriveLogin,
  drpy: extra.drpyViewTitle,
  drpyDetail: extra.drpyDetailTitle,
  drpyRemove: extra.drpyRemove,
}

export const RouteSettings = memo(function RouteSettings() {
  const routes = window.panda.routes
  const drpy = window.panda.drpy
  const tvBoxEnabled = Boolean(routes.add)
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<RouteView>({ kind: 'list' })
  const [updated, setUpdated] = useState<CustomRoutesSnapshot>()
  const [drpyUpdated, setDrpyUpdated] = useState<DrpyRoutesSnapshot>()
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const initial = useRemote(() => routes.get(), [])
  const initialDrpy = useRemote(() => drpy.get(), [])
  const snapshot = updated ?? initial.data
  const drpySnapshot = drpyUpdated ?? initialDrpy.data
  const selected = 'id' in view ? snapshot?.routes.find(route => route.id === view.id) : undefined
  const selectedDrpy = 'id' in view ? drpySnapshot?.groups.find(group => group.id === view.id) : undefined
  const configId = view.kind === 'detail' || view.kind === 'edit' ? view.id : undefined
  const config = useRemote(() => configId && routes.config ? routes.config(configId) : Promise.resolve(''), [configId], false, configId ?? '')
  const drpyConfigId = view.kind === 'drpyDetail' ? view.id : undefined
  const drpyConfig = useRemote(() => drpyConfigId ? drpy.config(drpyConfigId) : Promise.resolve(''), [drpyConfigId], false, drpyConfigId ?? '')
  const viewKey = view.kind + ('id' in view ? ':' + view.id : '')

  const navigate = (next: RouteView) => {
    setError('')
    setView(next)
  }
  const back = () => {
    if (view.kind === 'cloud') navigate({ kind: 'plugins', id: view.id })
    else if (view.kind === 'edit' || view.kind === 'remove' || view.kind === 'plugins') navigate({ kind: 'detail', id: view.id })
    else if (view.kind === 'drpyRemove') navigate({ kind: 'drpyDetail', id: view.id })
    else if (view.kind === 'drpy' || view.kind === 'drpyDetail' || view.kind === 'add') navigate({ kind: 'list' })
    else if (view.kind === 'list') setOpen(false)
    else navigate({ kind: 'list' })
  }

  useBackHandler(open, () => { if (!status) back() })

  useEffect(() => {
    if (!open) return
    if (body.current) body.current.scrollTop = 0
    heading.current?.focus({ preventScroll: true })
  }, [open, viewKey])

  const changeRoutes = async (operation: () => Promise<CustomRoutesSnapshot>, next?: RouteView, message: string = extra.customRouteWorking) => {
    if (status) return
    setError('')
    setStatus(message)
    try {
      setUpdated(await operation())
      if (next) {
        if (next.kind === 'detail') config.reload()
        navigate(next)
      }
    } catch (problem) {
      setError(errorText(problem))
    } finally {
      setStatus('')
    }
  }

  const changeDrpy = async (operation: () => Promise<DrpyRoutesSnapshot>, next?: RouteView, message: string = extra.customRouteWorking, reloadConfig = false) => {
    if (status) return
    setError('')
    setStatus(message)
    try {
      setDrpyUpdated(await operation())
      if (reloadConfig) drpyConfig.reload()
      if (next) navigate(next)
    } catch (problem) {
      setError(errorText(problem))
    } finally {
      setStatus('')
    }
  }
  const busy = Boolean(status)
  const routeRow = (id: string | null, name: string, enabled: boolean) => (
    <div className="setrow" key={id ?? 'built-in'}>
      <span className="setrow__label route-settings__name">{name}</span>
      <div className="route-settings__actions">
        <button type="button" className="btn btn--sm btn--ghost" aria-label={fmt(extra.customRouteViewNamed, { name })} disabled={busy}
          onClick={() => navigate(id === null ? { kind: 'builtIn' } : { kind: 'detail', id })}>{extra.customRouteView}</button>
        <button type="button" className="btn btn--sm" disabled={busy}
          aria-label={fmt(enabled ? extra.customRouteDisableNamed : extra.customRouteEnableNamed, { name })}
          onClick={() => void changeRoutes(() => routes.setEnabled(id, !enabled))}>
          {enabled ? extra.customRouteDisable : extra.customRouteEnable}
        </button>
      </div>
    </div>
  )
  const userDrpyRow = (group: DrpyGroupSummary) => (
    <div className="setrow" key={group.id}>
      <span className="setrow__label route-settings__name">{group.name}</span>
      <div className="route-settings__actions">
        <button type="button" className="btn btn--sm btn--ghost" disabled={busy}
          aria-label={fmt(extra.customRouteViewNamed, { name: group.name })}
          onClick={() => navigate({ kind: 'drpyDetail', id: group.id })}>{extra.customRouteView}</button>
        <button type="button" className="btn btn--sm" disabled={busy}
          aria-label={fmt(group.enabled ? extra.customRouteDisableNamed : extra.customRouteEnableNamed, { name: group.name })}
          onClick={() => void changeDrpy(() => drpy.setGroupEnabled(group.id, !group.enabled))}>
          {group.enabled ? extra.customRouteDisable : extra.customRouteEnable}
        </button>
      </div>
    </div>
  )
  const feedback = <>
    {status && <p className="route-settings__feedback setrow__value" role="status">{status}</p>}
    {error && <p className="route-settings__feedback route-settings__feedback--error" role="alert">{error}</p>}
  </>

  return <Dialog.Root open={open} onOpenChange={(next, details) => {
    if (busy) { details.cancel(); return }
    if (!next && details.reason === 'escape-key' && view.kind !== 'list') {
      details.cancel()
      back()
      return
    }
    if (next) navigate({ kind: 'list' })
    setOpen(next)
  }} disablePointerDismissal>
    <div className="setrow">
      <span className="setrow__label">{extra.line}</span>
      <Dialog.Trigger className="btn btn--sm">{extra.routeManage}</Dialog.Trigger>
    </div>
    <Dialog.Portal>
      <Dialog.Backdrop className="dialog-backdrop" />
      <Dialog.Viewport className="dialog-viewport route-settings__viewport">
        <Dialog.Popup className="dialog route-settings__dialog" initialFocus={heading}>
          <header className="route-settings__header">
            {view.kind !== 'list' && <button type="button" className="icon-btn icon-btn--sm" aria-label={t.action.back} disabled={busy}
              onClick={back}><Icon name="arrow-left" /></button>}
            <Dialog.Title className="dialog__title" ref={heading} tabIndex={-1}>
              {view.kind === 'add' && !tvBoxEnabled && isMobilePlatform(window.panda.app.platform) ? extra.drpyUploadSubmit : titles[view.kind]}
            </Dialog.Title>
            {view.kind === 'list' && <button type="button" className="btn btn--sm btn--primary" disabled={busy}
              onClick={() => navigate({ kind: 'add' })}><Icon name="plus" size="sm" />{extra.customRouteAdd}</button>}
            <Dialog.Close className="icon-btn icon-btn--sm" aria-label={t.action.close} disabled={busy}><Icon name="close" /></Dialog.Close>
          </header>
          <div className="route-settings__body" ref={body}>
            {view.kind === 'list' && <>
              {initialDrpy.loading && !drpySnapshot && <Spinner />}
              {Boolean(initialDrpy.error) && !drpySnapshot && <ErrorState error={initialDrpy.error} retry={initialDrpy.reload} />}
              {drpySnapshot && <div className="setrow" key="drpy">
                <span className="setrow__label route-settings__name">{extra.drpyLine}</span>
                <div className="route-settings__actions">
                  <button type="button" className="btn btn--sm btn--ghost" disabled={busy}
                    aria-label={fmt(extra.customRouteViewNamed, { name: extra.drpyLine })}
                    onClick={() => navigate({ kind: 'drpy' })}>{extra.customRouteView}</button>
                  <button type="button" className="btn btn--sm" disabled={busy}
                    aria-label={fmt(drpySnapshot.enabled ? extra.customRouteDisableNamed : extra.customRouteEnableNamed, { name: extra.drpyLine })}
                    onClick={() => void changeDrpy(() => drpy.setEnabled(!drpySnapshot.enabled))}>
                    {drpySnapshot.enabled ? extra.customRouteDisable : extra.customRouteEnable}
                  </button>
                </div>
              </div>}
              {initial.loading && !snapshot && <Spinner />}
              {Boolean(initial.error) && !snapshot && <ErrorState error={initial.error} retry={initial.reload} />}
              {snapshot && routeRow(null, extra.customRouteBuiltIn, snapshot.builtInEnabled)}
              {drpySnapshot?.groups.filter(group => group.kind !== 'builtin').map(userDrpyRow)}
              {tvBoxEnabled && snapshot?.routes.map(route => routeRow(route.id, route.name, route.enabled))}
              {feedback}
            </>}
            {view.kind === 'builtIn' && <BuiltInSources />}
            {view.kind === 'drpy' && <DrpyView snapshot={drpySnapshot} loading={initialDrpy.loading} error={initialDrpy.error}
              retry={initialDrpy.reload} />}
            {view.kind === 'drpyDetail' && selectedDrpy && <DrpyDetail group={selectedDrpy}
              loading={drpyConfig.loading} error={drpyConfig.error} retry={drpyConfig.reload} data={drpyConfig.data}
              busy={busy} feedback={feedback}
              onGroupEnabled={(id, enabled) => void changeDrpy(() => drpy.setGroupEnabled(id, enabled))}
              onSiteEnabled={(id, enabled) => void changeDrpy(() => drpy.setSiteEnabled(id, enabled))}
              onRefresh={id => void changeDrpy(() => drpy.refresh(id), undefined, extra.customRouteImporting, true)}
              onRemove={id => navigate({ kind: 'drpyRemove', id })} />}
            {view.kind === 'add' && <RouteAdd regular={tvBoxEnabled} busy={busy} feedback={feedback} cancel={back}
              saveRoutes={(name, input) => void changeRoutes(() => routes.add!(name, input), { kind: 'list' }, extra.customRouteImporting)}
              saveDrpy={(name, input) => void changeDrpy(() => drpy.upload(name, input), { kind: 'list' }, extra.customRouteImporting)} />}
            {view.kind === 'drpyRemove' && selectedDrpy && <div className="route-settings__form">
              <Dialog.Description className="dialog__desc">{fmt(extra.drpyRemoveConfirm, { name: selectedDrpy.name })}</Dialog.Description>
              {feedback}
              <div className="dialog__actions">
                <button type="button" className="btn btn--ghost" disabled={busy} onClick={back}>{t.action.cancel}</button>
                <button type="button" className="btn btn--danger" disabled={busy}
                  onClick={() => void changeDrpy(() => drpy.remove(selectedDrpy.id), { kind: 'list' })}>{extra.drpyRemove}</button>
              </div>
            </div>}
            {view.kind === 'detail' && selected && <div className="route-settings__form">
              <h3 className="route-settings__name">{selected.name}</h3>
              {config.loading && <Spinner />}
              {Boolean(config.error) && <ErrorState error={config.error} retry={config.reload} />}
              {!config.loading && config.data !== undefined && <label>{extra.customRouteConfig}
                <textarea className="route-settings__input" value={config.data} readOnly rows={4} spellCheck={false} />
              </label>}
              {selected.children.length > 0 && <label>{extra.customRouteChildLabel}
                <select className="route-settings__input" value={selected.childUrl ?? ''} disabled={busy}
                  onChange={event => {
                    const url = event.target.value
                    void changeRoutes(() => routes.selectChild!(selected.id, url))
                  }}>
                  <option value="" disabled>{extra.customRouteChild}</option>
                  {selected.children.map(child => <option value={child.url} key={child.url}>{child.name}</option>)}
                </select>
              </label>}
              {feedback}
              <div className="dialog__actions route-settings__detail-actions">
                {routes.plugins && <button type="button" className="btn btn--ghost" disabled={busy}
                  onClick={() => navigate({ kind: 'plugins', id: selected.id })}>{extra.tvBoxPlugins}</button>}
                <button type="button" className="btn btn--ghost route-settings__delete" disabled={busy}
                  onClick={() => navigate({ kind: 'remove', id: selected.id })}>{extra.customRouteRemoveShort}</button>
                <button type="button" className="btn btn--primary" disabled={busy || config.loading || config.data === undefined}
                  onClick={() => navigate({ kind: 'edit', id: selected.id })}>{extra.customRouteEdit}</button>
              </div>
            </div>}
            {view.kind === 'plugins' && selected && <PluginApprovals id={selected.id} manageCloud={() => navigate({ kind: 'cloud', id: selected.id })} />}
            {view.kind === 'cloud' && selected && <CloudDrives id={selected.id} />}
            {view.kind === 'edit' && selected && !config.loading && config.data !== undefined &&
              <RouteForm action={extra.customRouteSave} busy={busy} feedback={feedback} cancel={back}
                initialName={selected.name} initialInput={config.data}
                save={(name, input) => void changeRoutes(() => routes.edit!(selected.id, name, input), { kind: 'detail', id: selected.id })} />}
            {view.kind === 'remove' && selected && <div className="route-settings__form">
              <Dialog.Description className="dialog__desc">{fmt(extra.customRouteRemoveConfirm, { name: selected.name })}</Dialog.Description>
              {feedback}
              <div className="dialog__actions">
                <button type="button" className="btn btn--ghost" disabled={busy} onClick={back}>{t.action.cancel}</button>
                <button type="button" className="btn btn--danger" disabled={busy}
                  onClick={() => void changeRoutes(() => routes.remove!(selected.id), { kind: 'list' })}>{extra.customRouteRemoveShort}</button>
              </div>
            </div>}
          </div>
        </Dialog.Popup>
      </Dialog.Viewport>
    </Dialog.Portal>
  </Dialog.Root>
})

function DrpyView({ snapshot, loading, error, retry }: {
  snapshot?: DrpyRoutesSnapshot
  loading: boolean
  error: unknown
  retry(): void
}) {
  if (loading && !snapshot) return <Spinner />
  if (error && !snapshot) return <ErrorState error={error} retry={retry} />
  if (!snapshot) return null
  const groups = snapshot.groups.filter(group => group.kind === 'builtin')
  return <div className="route-settings__form drpy-list">
    <div className="setrow">
      <span className="setrow__label route-settings__name">{extra.drpyLine}</span>
      <span className="setrow__value">{snapshot.enabled ? extra.drpyBuiltInEnabled : extra.drpyBuiltInDisabled}</span>
    </div>
    {groups.map(group => {
      const single = group.sites.length === 1 ? group.sites[0] : undefined
      if (single) {
        const active = snapshot.enabled && group.enabled && single.enabled
        return <section className="drpy-group" key={group.id}>
          <div className="setrow drpy-site drpy-site--single" data-enabled={active ? '' : undefined}>
            <span className="setrow__label route-settings__name">{group.name}</span>
            {!active && <span className="setrow__value">{extra.drpySiteDisabled}</span>}
          </div>
        </section>
      }
      return <section className="drpy-group" key={group.id}>
        <div className="drpy-group__head">
          <span className="route-settings__name">{group.name}</span>
        </div>
        {group.sites.map(site => {
          const active = snapshot.enabled && group.enabled && site.enabled
          return <div className="setrow drpy-site" key={site.id} data-enabled={active ? '' : undefined}>
            <span className="setrow__label route-settings__name">{site.name}
              {site.host && <span className="setrow__value cloud-drives__status">{site.host}</span>}
              {!active && <span className="setrow__value cloud-drives__status">{extra.drpySiteDisabled}</span>}
            </span>
          </div>
        })}
      </section>
    })}
    {!groups.length && <p className="setrow__value">{extra.drpyNoSites}</p>}
  </div>
}

function DrpyDetail({ group, loading, error, retry, data, busy, feedback, onGroupEnabled, onSiteEnabled, onRefresh, onRemove }: {
  group: DrpyGroupSummary
  loading: boolean
  error: unknown
  retry(): void
  data?: string
  busy: boolean
  feedback: ReactNode
  onGroupEnabled(id: string, enabled: boolean): void
  onSiteEnabled(id: string, enabled: boolean): void
  onRefresh(id: string): void
  onRemove(id: string): void
}) {
  return <div className="route-settings__form drpy-detail">
    <div className="drpy-detail__head">
      <div className="drpy-detail__identity">
        <h3 className="route-settings__name">{group.name}</h3>
        <span className="setrow__value">{group.enabled ? extra.drpyGroupEnabled : extra.drpyGroupDisabled}</span>
      </div>
      <button type="button" className="btn btn--sm" disabled={busy}
        aria-label={fmt(group.enabled ? extra.customRouteDisableNamed : extra.customRouteEnableNamed, { name: group.name })}
        onClick={() => onGroupEnabled(group.id, !group.enabled)}>{group.enabled ? extra.customRouteDisable : extra.customRouteEnable}</button>
    </div>
    <section className="drpy-detail__section">
      <span className="drpy-detail__label">{extra.drpySites}</span>
      {group.sites.length
        ? group.sites.map(site => <div className="setrow drpy-site" key={site.id} data-enabled={site.enabled ? '' : undefined}>
            <span className="setrow__label route-settings__name">{site.name}
              {site.host && <span className="setrow__value cloud-drives__status">{site.host}</span>}
              {!site.enabled && <span className="setrow__value cloud-drives__status">{extra.drpySiteDisabled}</span>}
            </span>
            <button type="button" className="btn btn--sm" disabled={busy}
              aria-label={fmt(site.enabled ? extra.drpyDisableSiteNamed : extra.drpyEnableSiteNamed, { name: site.name })}
              onClick={() => onSiteEnabled(site.id, !site.enabled)}>{site.enabled ? extra.customRouteDisable : extra.customRouteEnable}</button>
          </div>)
        : <p className="setrow__value">{extra.drpyNoSites}</p>}
    </section>
    <DrpyConfigFields loading={loading} error={error} retry={retry} data={data} url={group.url} />
    {feedback}
    <div className="dialog__actions route-settings__detail-actions">
      <button type="button" className="btn btn--ghost route-settings__delete" disabled={busy}
        aria-label={fmt(extra.drpyRemoveNamed, { name: group.name })}
        onClick={() => onRemove(group.id)}>{extra.drpyRemove}</button>
      {group.kind === 'remote' && <button type="button" className="btn btn--primary" disabled={busy}
        aria-label={fmt(extra.drpyRefreshNamed, { name: group.name })}
        onClick={() => onRefresh(group.id)}>{extra.drpyRefresh}</button>}
    </div>
  </div>
}

function DrpyConfigFields({ loading, error, retry, data, url }: {
  loading: boolean; error: unknown; retry(): void; data?: string; url?: string
}) {
  if (loading && data === undefined) return <Spinner />
  if (error && data === undefined) return <ErrorState error={error} retry={retry} />
  return <>
    {url && <label>{extra.drpyRemoteUrl}
      <input className="route-settings__input" value={url} readOnly spellCheck={false} />
    </label>}
    <label>{extra.drpyConfigText}
      <textarea className="route-settings__input" value={data ?? ''} readOnly rows={10} spellCheck={false} />
    </label>
  </>
}

function RouteAdd({ regular, busy, feedback, cancel, saveRoutes, saveDrpy }: {
  regular: boolean
  busy: boolean
  feedback: ReactNode
  cancel(): void
  saveRoutes(name: string, input: string): void
  saveDrpy(name: string, input: string): void
}) {
  const items = [
    ...(regular ? [{ value: 'regular', label: extra.customRouteAddRegular }] : []),
    { value: 'drpy', label: extra.customRouteAddDrpy },
  ]
  const [mode, setMode] = useState(items[0]!.value)
  const active = items.some(item => item.value === mode) ? mode : items[0]!.value
  return <div className="route-settings__add">
    {items.length > 1 && <div className="route-settings__add-tabs">
      <Tabs variant="plain" items={items} value={active} onChange={setMode} />
    </div>}
    {active === 'regular'
      ? <RouteForm action={extra.customRouteAdd} busy={busy} feedback={feedback} cancel={cancel} save={saveRoutes} />
      : <DrpyUpload busy={busy} feedback={feedback} cancel={cancel} save={saveDrpy} />}
  </div>
}

function DrpyUpload({ busy, feedback, cancel, save }: {
  busy: boolean; feedback: ReactNode; cancel(): void; save(name: string, input: string): void
}) {
  const mobile = isMobilePlatform(window.panda.app.platform)
  const [name, setName] = useState('')
  const [input, setInput] = useState('')
  const [fileName, setFileName] = useState('')
  const [reading, setReading] = useState(false)
  const [problem, setProblem] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)
  const fileLabel = (file: string) => file.replace(/\.js$/i, '').slice(0, MAX_ROUTE_NAME)
  const changeAddress = (address: string) => {
    setInput(address)
    if (name === fileLabel(fileName)) setName('')
    setFileName('')
    setProblem('')
  }
  const choose = (file: File | undefined) => {
    if (!file) return
    changeAddress('')
    if (!/\.js$/i.test(file.name)) { setProblem(extra.drpyFileType); return }
    if (file.size > MAX_ROUTE_BYTES) { setProblem(extra.drpyStorageLimit); return }
    setReading(true)
    const reader = new FileReader()
    reader.onload = () => {
      const content = String(reader.result ?? '')
      if (!inspectDrpyScript(content)) {
        setProblem(extra.drpyScriptFormat)
        return
      }
      setInput(content)
      setName(current => current || fileLabel(file.name))
      setFileName(file.name)
      setProblem('')
    }
    reader.onerror = reader.onabort = () => setProblem(extra.drpyFileRead)
    reader.onloadend = () => setReading(false)
    reader.readAsText(file)
  }
  const remote = /^https?:\/\/\S+$/i.test(input.trim())
  const canAdd = !busy && !reading && (mobile && !fileName ? remote : Boolean(input.trim()))
  const picker = <>
    <button type="button" className={mobile ? 'btn drpy-upload__action' : 'btn btn--primary drpy-upload__action'}
      disabled={busy || reading} onClick={() => fileInput.current?.click()}>{extra.drpyUploadFile}</button>
    <input ref={fileInput} type="file" accept=".js,text/javascript,application/javascript" hidden disabled={busy || reading}
      onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; choose(file) }} />
  </>
  return <form className="route-settings__form drpy-upload" onSubmit={event => {
    event.preventDefault()
    if (!canAdd) return
    if (!remote && !inspectDrpyScript(input)) { setProblem(extra.drpyScriptFormat); return }
    save(name, input)
  }}>
    {mobile ? <>
      {picker}
      {fileName && <p className="drpy-upload__status" role="status">{fileName}</p>}
      <input type="url" inputMode="url" className="route-settings__input" aria-label={extra.drpyRemoteInput}
        placeholder={extra.drpyRemoteHint} value={fileName ? '' : input} onChange={event => changeAddress(event.target.value)}
        autoCapitalize="off" autoCorrect="off" spellCheck={false} autoComplete="off" disabled={busy || reading} />
    </> : <>
      <section className="drpy-upload__primary" aria-labelledby="drpy-upload-title">
        <div className="drpy-upload__copy">
          <span className="drpy-upload__kicker">{extra.customRouteAddDrpy}</span>
          <h3 className="drpy-upload__title" id="drpy-upload-title">{extra.drpyUploadPrimaryTitle}</h3>
          <p className="drpy-upload__hint">{extra.drpyUploadIntro}</p>
        </div>
        {picker}
        <p className="drpy-upload__status" data-selected={fileName ? '' : undefined} aria-live="polite">
          {fileName ? fmt(extra.drpyFileSelected, { name: fileName }) : extra.drpyFileHint}
        </p>
      </section>
      <label>{extra.drpyConfigInput}
        <textarea className="route-settings__input" value={input} onChange={event => {
          const value = event.target.value
          if (!value || /^\s*https?:\/\//i.test(value)) changeAddress(value)
          else { setInput(value); setProblem('') }
        }}
          placeholder={extra.drpyConfigHint} maxLength={MAX_ROUTE_BYTES} autoCapitalize="off" autoCorrect="off" spellCheck={false}
          rows={6} disabled={busy || reading} />
      </label>
      <label>{extra.drpyConfigName}
        <input className="route-settings__input" value={name} onChange={event => setName(event.target.value)} maxLength={MAX_ROUTE_NAME}
          autoComplete="off" spellCheck={false} disabled={busy || reading} />
      </label>
    </>}
    {problem && <p className="route-settings__feedback route-settings__feedback--error" role="alert">{problem}</p>}
    {feedback}
    <div className="dialog__actions">
      <button type="button" className="btn btn--ghost" disabled={busy} onClick={cancel}>{t.action.cancel}</button>
      <button type="submit" className="btn btn--primary" disabled={!canAdd}>{mobile ? extra.customRouteAdd : extra.drpyUploadSubmit}</button>
    </div>
  </form>
}

function BuiltInSources() {
  const sources = useRemote(() => window.panda.routes.builtInSources(), [])
  if (sources.loading) return <Spinner />
  if (sources.error) return <ErrorState error={sources.error} retry={sources.reload} />
  if (!sources.data?.length) return <p className="setrow__value">{extra.customRouteBuiltInEmpty}</p>
  return <ul className="route-settings__sources">
    {sources.data.map((name, index) => <li className="setrow" key={index}><span className="setrow__label">{name}</span></li>)}
  </ul>
}

function PluginApprovals({ id, manageCloud }: { id: string; manageCloud(): void }) {
  const result = useRemote(() => window.panda.routes.plugins!(id), [id])
  const [pending, setPending] = useState('')
  const [problem, setProblem] = useState('')
  if (result.loading) return <Spinner />
  return <div className="route-settings__form">
    {Boolean(result.error) && <ErrorState error={result.error} retry={result.reload} />}
    {result.data?.length === 0 && <p className="setrow__value">{extra.tvBoxNoPlugins}</p>}
    {result.data?.map(review => <div className="route-settings__form" key={JSON.stringify([review.scope, review.spec])}>
      <label>{extra.tvBoxPluginSource}
        <textarea className="route-settings__input" rows={2} readOnly spellCheck={false} dir="ltr" value={review.spec.url} />
      </label>
      <label>{extra.tvBoxFingerprint}
        <textarea className="route-settings__input" rows={3} readOnly spellCheck={false} dir="ltr" value={review.sha256} />
      </label>
      <div className="setrow">
        <span className="setrow__label">{extra.tvBoxPluginStatus}{review.approved ? extra.tvBoxApproved : extra.tvBoxPending}</span>
        <button type="button" className="btn btn--sm" disabled={Boolean(pending)} onClick={() => {
          setProblem(''); setPending(review.sha256)
          const shareCloud = review.approved && !review.shareCloud
          void window.panda.routes.approvePlugin!(id, { ...review, shareCloud }).then(result.reload)
            .catch(error => setProblem(errorText(error))).finally(() => setPending(''))
        }}>{pending === review.sha256 ? extra.customRouteWorking : !review.approved ? extra.tvBoxApprove
          : review.shareCloud ? extra.tvBoxRevokeCloud : extra.tvBoxAllowCloud}</button>
      </div>
    </div>)}
    {window.panda.routes.cloudDrives && <div className="setrow">
      <span className="setrow__label">{extra.cloudDriveLogin}</span>
      <button type="button" className="btn btn--sm" onClick={manageCloud} disabled={Boolean(pending)}>{extra.cloudDriveManage}</button>
    </div>}
    {problem && <p className="route-settings__feedback route-settings__feedback--error" role="alert">{problem}</p>}
  </div>
}

function CloudDrives({ id }: { id: string }) {
  const routes = window.panda.routes
  const result = useRemote(() => routes.cloudDrives!(id), [id], true)
  const [pending, setPending] = useState('')
  const [problem, setProblem] = useState('')
  const [credential, setCredential] = useState('')
  const [selected, setSelected] = useState<CloudDriveState>()
  const credentialInput = useRef<HTMLTextAreaElement>(null)
  const credentialTrigger = useRef<HTMLButtonElement>(null)
  const closeCredential = () => { setSelected(undefined); setCredential(''); setProblem('') }
  const openCredential = (provider: CloudDriveState, trigger: HTMLButtonElement) => {
    credentialTrigger.current = trigger
    setSelected(provider); setCredential(''); setProblem('')
  }
  useBackHandler(Boolean(selected), () => { if (!pending) closeCredential() })
  useEffect(() => {
    if (result.loading || pending) return
    const timer = setTimeout(result.reload, 2_000)
    const refresh = () => { if (document.visibilityState === 'visible') result.reload() }
    document.addEventListener('visibilitychange', refresh)
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', refresh) }
  }, [id, result.reload, result.loading, result.data, pending])
  const change = async (provider: CloudDriveState, operation: () => Promise<void>) => {
    if (pending) return
    setPending(provider.provider); setProblem('')
    try { await operation(); setCredential(''); setSelected(undefined); result.reload() }
    catch (error) { setProblem(errorText(error)) }
    finally { setPending('') }
  }
  if (result.loading && !result.data) return <Spinner />
  if (result.error && !result.data) return <ErrorState error={result.error} retry={result.reload} />
  return <div className="route-settings__form cloud-drives">
    <p className="setrow__value">{extra.cloudDriveHint}</p>
    {result.data?.map(provider => <div className="setrow cloud-drives__row" key={provider.provider}>
      <span className="setrow__label">{provider.name}<span className="setrow__value cloud-drives__status">{provider.supported === false ? extra.cloudDriveUnsupported : provider.loggedIn ? extra.cloudDriveLoggedIn : extra.cloudDriveLoggedOut}</span></span>
      <div className="route-settings__actions">
        {provider.loggedIn && <button type="button" className="btn btn--sm btn--ghost" disabled={Boolean(pending)}
          onClick={() => void change(provider, () => routes.logoutCloudDrive!(id, provider.provider))}>{extra.cloudDriveLogOut}</button>}
        <button type="button" className="btn btn--sm" disabled={Boolean(pending) || provider.supported === false}
          aria-label={`${provider.name}${extra.cloudDriveLogIn}`}
          onClick={event => provider.browserLogin ? void change(provider, () => routes.loginCloudDrive!(id, provider.provider))
            : openCredential(provider, event.currentTarget)}>{pending === provider.provider ? extra.customRouteWorking : extra.cloudDriveLogIn}</button>
        {provider.browserLogin && provider.supported !== false && <button type="button" className="btn btn--sm btn--ghost" disabled={Boolean(pending)}
          aria-label={`${provider.name}${extra.cloudDriveCredential}`}
          onClick={event => openCredential(provider, event.currentTarget)}>{extra.cloudDriveCredential}</button>}
      </div>
    </div>)}
    <Dialog.Root open={Boolean(selected)} onOpenChange={(_, details) => {
      if (pending) { details.cancel(); return }
      closeCredential()
    }} disablePointerDismissal>
      <Dialog.Portal>
        <Dialog.Viewport className="dialog-viewport cloud-drives__credential-viewport">
          <Dialog.Popup className="dialog cloud-drives__credential-dialog" initialFocus={credentialInput} finalFocus={credentialTrigger}>
            <div className="cloud-drives__credential-header">
              <Dialog.Title className="dialog__title">{selected?.name}{extra.cloudDriveCredential}</Dialog.Title>
              <Dialog.Close className="icon-btn icon-btn--sm" aria-label={t.action.close} disabled={Boolean(pending)}><Icon name="close" /></Dialog.Close>
            </div>
            <Dialog.Description className="dialog__desc">{extra.cloudDrivePaste}</Dialog.Description>
            <form className="route-settings__form" onSubmit={event => {
              event.preventDefault()
              if (selected) void change(selected, () => routes.saveCloudDrive!(id, selected.provider, credential))
            }}>
              <label>{selected?.name} {selected?.credentialKind ?? 'Cookie'}
                <textarea ref={credentialInput} className="route-settings__input" value={credential} onChange={event => setCredential(event.target.value)} rows={4}
                  autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} maxLength={16_384} disabled={Boolean(pending)} required />
              </label>
              {problem && <p className="route-settings__feedback route-settings__feedback--error" role="alert">{problem}</p>}
              <div className="dialog__actions">
                <Dialog.Close className="btn btn--ghost" disabled={Boolean(pending)}>{t.action.cancel}</Dialog.Close>
                <button type="submit" className="btn btn--primary" disabled={!credential.trim() || Boolean(pending)}>{pending ? extra.customRouteWorking : extra.cloudDriveSave}</button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
    {problem && !selected && <p className="route-settings__feedback route-settings__feedback--error" role="alert">{problem}</p>}
  </div>
}

function RouteForm({ action, initialName = '', initialInput = '', busy, feedback, cancel, save }: {
  action: string
  initialName?: string
  initialInput?: string
  busy: boolean
  feedback: ReactNode
  cancel: () => void
  save: (name: string, input: string) => void
}) {
  const [name, setName] = useState(initialName)
  const [input, setInput] = useState(initialInput)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (input.trim() && !busy) save(name, input)
  }
  return <form className="route-settings__form" onSubmit={submit}>
    <label>{extra.customRouteName}
      <input className="route-settings__input" placeholder={extra.optional} value={name} onChange={event => setName(event.target.value)} maxLength={MAX_ROUTE_NAME} disabled={busy} />
    </label>
    <label>{extra.customRouteConfig}
      <textarea className="route-settings__input" value={input} onChange={event => setInput(event.target.value)}
        placeholder={extra.customRouteConfigHint} maxLength={MAX_ROUTE_BYTES} autoCapitalize="off" autoCorrect="off" spellCheck={false}
        rows={5} disabled={busy} required />
    </label>
    {feedback}
    <div className="dialog__actions">
      <button type="button" className="btn btn--ghost" disabled={busy} onClick={cancel}>{t.action.cancel}</button>
      <button type="submit" className="btn btn--primary" disabled={!input.trim() || busy}>{action}</button>
    </div>
  </form>
}
