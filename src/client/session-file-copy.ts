// @ts-nocheck — DSH client modules are plain-JS factories; tsc strict applies to the host side.
/**
 * Browser half of session-file-copy-plus, merged from the standalone
 * `@local/session-file-copy` plugin.
 *
 * Two entry points:
 * 1. file link / file row context menu: adds "复制文件本体" to the `file` context target;
 * 2. delivered-file card: adds a 24px copy icon button to `deliverables.file.actions`.
 *
 * Only enabled on DSH desktop (`dshDesktop` in globalThis). A regular web page
 * would otherwise write the Host machine's clipboard, not the browser device's.
 */

import React from 'react'

const h = React.createElement
const { useState } = React

const NS = 'sessionFileCopy'
/** Host route; must match the Host half. */
export const COPY_ROUTE = '/api/dsh-plugins-plus/session-file-copy/copy'
const ICON_KEY = 'session-file-copy.copy'

const zh = {
  'menu.copy': '复制文件本体',
  'menu.failed': '复制文件失败',
  'button.copy': '复制文件',
  'toast.copied': '已复制文件：{name}',
  'toast.failed': '复制文件失败',
  'toast.missing': '文件不存在或已移动',
  'toast.noDesktop': '当前 Host 没有可用的桌面剪贴板',
  'toast.unsupported': '当前系统不支持复制文件',
}
const en = {
  'menu.copy': 'Copy file',
  'menu.failed': 'Could not copy file',
  'button.copy': 'Copy file',
  'toast.copied': 'Copied file: {name}',
  'toast.failed': 'Could not copy file',
  'toast.missing': 'File not found or moved',
  'toast.noDesktop': 'This Host has no desktop clipboard',
  'toast.unsupported': 'This system cannot copy files',
}

const CSS = [
  '.dsh-sfc-button{display:inline-flex;flex:none;align-items:center;justify-content:center;',
  'box-sizing:border-box;width:24px;height:24px;margin-left:4px;padding:0;',
  'border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);',
  'background:none;color:var(--dsw-alias-label-secondary);cursor:pointer}',
  '@media(hover:hover){.dsh-sfc-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
  '.dsh-sfc-button:focus-visible{outline:none;',
  'box-shadow:inset 0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}',
  '.dsh-sfc-button:disabled{cursor:default;opacity:.5}',
].join('')

/**
 * Copy icon, shared by the context menu and the card button.
 * @param {{size?: number}} props
 * @returns {React.ReactElement}
 */
function CopyIcon({ size = 16 }) {
  return h('svg', {
    viewBox: '0 0 16 16', width: size, height: size, fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round',
    strokeLinejoin: 'round', 'aria-hidden': true,
  },
  h('rect', { x: 4.5, y: 1.5, width: 9.5, height: 10, rx: 1.5 }),
  h('path', { d: 'M10.5 14.5H4A1.5 1.5 0 0 1 2.5 13V5.5' }))
}

/**
 * Ask the Host to copy a file; failures throw so each entry point can report them.
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{name: string}>}
 */
async function copyFile(payload) {
  const response = await fetch(COPY_ROUTE, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  let data = null
  try {
    data = await response.json()
  } catch {
    // Non-JSON error pages fall through to the generic failure below.
  }
  if (!response.ok || data?.ok !== true) {
    const error = new Error(data?.message || `Copy failed (${response.status})`)
    error.status = response.status
    throw error
  }
  return data
}

/**
 * Parse present-event coordinates from a delivered card's actionUrl.
 * @param {string} actionUrl
 * @returns {{sessionId: string, seq: number, index: number}}
 */
function presentedCoordinates(actionUrl) {
  const url = new URL(actionUrl, document.baseURI)
  const sessionId = url.searchParams.get('sessionId')
  const rawSeq = url.searchParams.get('seq')
  const rawIndex = url.searchParams.get('index')
  const seq = Number(rawSeq)
  const index = Number(rawIndex)
  if (sessionId === null || sessionId.length === 0
    || rawSeq === null || rawIndex === null
    || !/^\d+$/.test(rawSeq) || !/^\d+$/.test(rawIndex)
    || !Number.isSafeInteger(seq) || seq < 0
    || !Number.isSafeInteger(index) || index < 0) {
    throw new Error('Invalid file coordinates.')
  }
  return { sessionId, seq, index }
}

/** Copy button inside a delivered-file card. */
function CopyFileButton({ actionUrl, available, pending, copyFile: copy, notify, t }) {
  const [busy, setBusy] = useState(false)
  if (!available || typeof actionUrl !== 'string') return null
  const disabled = pending === true || busy
  const onClick = async () => {
    if (disabled) return
    setBusy(true)
    try {
      const result = await copy(presentedCoordinates(actionUrl))
      notify(t('toast.copied', { name: result.name }), true)
    } catch (error) {
      const status = error?.status
      notify(t(status === 404 ? 'toast.missing'
        : status === 409 ? 'toast.noDesktop'
          : status === 501 ? 'toast.unsupported' : 'toast.failed'), false)
    } finally {
      setBusy(false)
    }
  }
  return h(React.Fragment, null,
    h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
    h('button', {
      type: 'button',
      className: 'dsh-sfc-button',
      title: t('button.copy'),
      'aria-label': t('button.copy'),
      'data-session-file-copy': '',
      'aria-busy': busy || undefined,
      disabled,
      onClick,
    }, h(CopyIcon, { size: 14 })))
}

/**
 * Start the session-file-copy UI entries.
 * @param ctx - the DSH client plugin context.
 * @returns a disposer, or null when a required client service is not ready yet.
 */
export function startSessionFileCopy(ctx) {
  // Desktop only: a web page writes the remote Host clipboard, so no entry point there.
  if (!('dshDesktop' in globalThis)) return () => {}

  const slots = ctx.get('slots')
  const contextMenus = ctx.get('contextMenus')
  if (!slots) return null
  if (!contextMenus) {
    // `deliverables.file.actions` and `contextMenus` are 0.4-era client
    // contracts; older hosts do not have the file context menu service.
    console.warn('[dsh-plugins-plus] session-file-copy-plus requires DSH 0.4 or newer')
    return () => {}
  }
  const locale = ctx.get('locale')
  let stopped = false
  const disposers = []
  const track = dispose => {
    if (typeof dispose !== 'function') return
    if (stopped) {
      try {
        dispose()
      } catch {}
      return
    }
    disposers.push(dispose)
  }

  if (locale && typeof locale.register === 'function') {
    track(locale.register(NS, { zh, en }))
  }
  const t = locale && typeof locale.bind === 'function'
    ? locale.bind(NS)
    : key => (zh[key] || key)

  track(slots.inject('contextMenu.icon', () => {
    const dispose = slots.register({
      name: 'contextMenu.icon',
      key: ICON_KEY,
    }, CopyIcon)
    track(dispose)
    return dispose
  }))

  // File links, inline-code file mentions, file tool rows and delivered cards all share the file target.
  track(contextMenus.register({
    id: 'session-file-copy.file',
    target: 'file',
    order: 150,
    resolve: (target, signal) => {
      if (signal.aborted) return []
      const { sessionId, path } = target
      if (typeof sessionId !== 'string' || typeof path !== 'string' || path.length === 0) return []
      return [{
        id: 'copyFile',
        icon: { key: ICON_KEY },
        label: t('menu.copy'),
        failureLabel: t('menu.failed'),
        run: async () => {
          const result = await copyFile({ sessionId, path })
          contextMenus.notify(t('toast.copied', { name: result.name }), true)
        },
      }]
    },
  }))

  track(slots.inject('deliverables.file.actions', () => {
    const dispose = slots.register({
      name: 'deliverables.file.actions',
      id: 'session-file-copy',
      order: 50,
      locale: NS,
      inject: () => ({
        copyFile,
        notify: (text, success) => contextMenus.notify(text, success),
      }),
    }, CopyFileButton)
    track(dispose)
    return dispose
  }))

  return () => {
    stopped = true
    for (let index = disposers.length - 1; index >= 0; index -= 1) {
      try {
        disposers[index]()
      } catch {
        // A slot or menu may already be unmounted.
      }
    }
    disposers.length = 0
  }
}
