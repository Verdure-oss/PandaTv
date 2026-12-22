import { memo, useState, type ReactNode } from 'react'
import { Dialog } from '@base-ui/react/dialog'
import license from '../../LICENSE?raw'
import sourceNotice from '../../resources/third-party-sources.txt?raw'
import { t } from '../contract/copy'
import { extra } from '../copy.extra'
import { isMobilePlatform } from './device'
import { useBackHandler } from './router'
import { errorText, useRemote } from './state'

const licenseFiles = import.meta.glob<string>('../../resources/licenses/*/*', { query: '?raw', import: 'default' })

async function loadNotices() {
  const platform = window.panda.app.platform
  const [general, inventory, lucide, pinyin, agpl, apache] = await Promise.all([
    import('../../THIRD_PARTY_NOTICES.md?raw'),
    import('../../resources/dependency-licenses.json'),
    import('../../resources/LICENSE-lucide.txt?raw'),
    import('../../resources/LICENSE-pinyin-pro.txt?raw'),
    import('../../resources/licenses/AGPL-3.0.txt?raw'),
    import('../../resources/licenses/Apache-2.0.txt?raw'),
  ])
  const notices = [
    { label: extra.thirdPartyNotices, text: general.default },
    { label: 'Lucide', text: lucide.default },
    { label: 'pinyin-pro', text: pinyin.default },
    { label: 'danmu_api · AGPL-3.0', text: agpl.default },
    { label: 'Apache License 2.0', text: apache.default },
  ]
  if (platform === 'android') {
    const [native, brotli, mpl, suffixes, jsoup, slf4j] = await Promise.all([
      import('../../resources/licenses/android-native.txt?raw'),
      import('../../resources/licenses/Brotli-MIT.txt?raw'),
      import('../../resources/licenses/MPL-2.0.txt?raw'),
      import('../../resources/licenses/OkHttp-Public-Suffix-NOTICE.txt?raw'),
      import('../../resources/licenses/jsoup-MIT.txt?raw'),
      import('../../resources/licenses/SLF4J-MIT.txt?raw'),
    ])
    notices.push(
      { label: 'Android', text: native.default },
      { label: 'Brotli · MIT', text: brotli.default },
      { label: 'Public Suffix List · MPL-2.0', text: suffixes.default.trimEnd() + '\n\n' + mpl.default },
      { label: 'jsoup · MIT', text: jsoup.default },
      { label: 'SLF4J · MIT', text: slf4j.default },
    )
  }
  return notices.concat(await Promise.all(inventory.default
    .filter(dep => dep.name !== 'electron' || !isMobilePlatform(platform))
    .map(async dep => ({
      label: dep.name + ' · ' + dep.license,
      text: (await Promise.all(dep.files.map(file => licenseFiles['../../resources/' + file]()))).join('\n\n'),
    }))))
}

function AboutDocument({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  useBackHandler(open, () => setOpen(false))

  return <Dialog.Root open={open} onOpenChange={setOpen}>
    <div className="setrow">
      <span className="setrow__label">{title}</span>
      <Dialog.Trigger className="btn btn--sm" aria-label={title}>{extra.viewDocument}</Dialog.Trigger>
    </div>
    <Dialog.Portal>
      <Dialog.Backdrop className="dialog-backdrop" />
      <Dialog.Viewport className="dialog-viewport dialog-shell">
        <Dialog.Popup className="dialog about-document">
          <header className="about-document__head">
            <Dialog.Title className="dialog__title">{title}</Dialog.Title>
            <Dialog.Close className="btn btn--sm">{t.action.close}</Dialog.Close>
          </header>
          <div className="about-document__body" tabIndex={0}>{children}</div>
        </Dialog.Popup>
      </Dialog.Viewport>
    </Dialog.Portal>
  </Dialog.Root>
}

function ThirdPartyNotices() {
  const { data, error, reload } = useRemote(loadNotices, [])
  if (error) return <p role="alert">{errorText(error)} <button type="button" className="btn btn--sm" onClick={reload}>{t.action.retry}</button></p>
  if (!data) return <p role="status">{extra.loading}</p>
  return data.map(notice => <details key={notice.label} className="about-document__license">
    <summary>{notice.label}</summary>
    <pre>{notice.text.trim()}</pre>
  </details>)
}

export const AboutNotices = memo(function AboutNotices() {
  return <>
    <AboutDocument title={extra.openSourceLicenses}>
      <pre>{license.trim()}</pre>
      <h3>{extra.thirdPartyNotices}</h3>
      <ThirdPartyNotices />
    </AboutDocument>
    <AboutDocument title={extra.sourceNoticeTitle}>
      {sourceNotice.trim().split(/\r?\n\r?\n/).map(paragraph => <p key={paragraph}>{paragraph}</p>)}
    </AboutDocument>
  </>
})
