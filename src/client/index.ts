// @ts-nocheck — DSH client modules are plain-JS CJS factories; tsc strict applies to the host side.
/**
 * dsh-plugins-plus browser half.
 *
 * One bundle, one page component, registered in three places so the same
 * configuration is reachable however the user arrives:
 *  - `settings.section`  → a first-class Settings entry ("DSH Plus");
 *  - `plugins.bundle.config` (keyed by package name) → the bundle's page on the
 *    sidebar Plugins page;
 *  - `plugins.row.config` (keyed `<package>#<row id>`) → a Configure control on
 *    each component row, opening that component's card.
 *
 * Every value is read and written through DSH's own configuration pipeline:
 * `ctx.configForms.get(<core row id>)` gives the accepted values, the layer
 * beneath them, the revision to fence a write with, and `mutate`/`unset` for
 * ordered path operations. Nothing here talks to a private file or endpoint;
 * the only fetch is the bundle's read-only status route, which answers which
 * presets exist and what each one currently runs.
 *
 * @module @sidleo3/dsh-plugins-plus/client
 */

import React from 'react'
import { startNotify } from './notify.ts'
import { startSessionFileCopy } from './session-file-copy.ts'
import { BrowserPlusPage, injectBrowserStyles } from './browser-cookie-plus.ts'
export { buildBrowserSettingsPatch } from './browser-cookie-plus.ts'

// `remote` is the Host-event channel: the page follows plugin-management
// changes through it, so a row switched in the Plugins list moves the
// enablement tags without a remount.
export const inject = ['slots', 'remote']

/** Bundle package name; also the `plugins.bundle.config` key. */
const BUNDLE = '@sidleo3/dsh-plugins-plus'
/** Row id of the core plugin that owns the configuration schema. */
const CORE_ROW_ID = 'dsh-plugins-plus'
/** Locale namespace for this page's copy. */
const NS = 'dshPluginsPlus'
/** Read-only host surface. */
const API = '/api/dsh-plugins-plus'
/**
 * Delays of the two follow-up status reads a Host change triggers, in
 * milliseconds. The first re-read taken the moment the change is announced can
 * still beat a row's first mount in this process; these catch up with it.
 */
const SETTLE_READ_MS = 500
const SETTLE_READ_LATE_MS = 1600

const h = React.createElement
const { useState, useEffect, useMemo, useCallback, useRef } = React

/** Component ids in display order, with the row ids the page links to. */
const COMPONENTS = [
  {
    id: 'agent-instructions-plus',
    rowId: 'agent-instructions-plus',
    title: 'agent-instructions-plus',
    subtitle: '替代内置 agent-instructions 的 AGENTS.md 注入',
    kind: 'instructions',
    takeoverMode: 'replace',
  },
  {
    id: 'skill-filesystem-plus',
    rowId: 'skill-filesystem-plus',
    title: 'skill-filesystem-plus',
    subtitle: '全局增量补充内置 skill-filesystem 的技能根（内置保留并优先）',
    kind: 'skills',
    takeoverMode: 'none',
  },
  {
    id: 'notify-plus',
    rowId: 'notify-plus',
    title: 'notify-plus',
    subtitle: '会话结束、模型需要你回答或确认时的系统通知',
    kind: 'notify',
    takeoverMode: 'none',
  },
  {
    id: 'browser-cookie-plus',
    rowId: 'browser-cookie-plus',
    title: 'browser-cookie-plus',
    subtitle: '把本机 Chrome / Edge 的登录 Cookie 注入 DSH 内置浏览器',
    kind: 'browser',
    takeoverMode: 'none',
  },
  {
    id: 'session-file-copy-plus',
    rowId: 'session-file-copy-plus',
    title: 'session-file-copy-plus',
    subtitle: '在文件链接或交付卡片上复制文件本体到桌面剪贴板',
    kind: 'file-copy',
    takeoverMode: 'none',
  },
]

const CSS = `
.dppPage{display:flex;flex-direction:column;gap:16px;padding-bottom:16px}
.dppHead{display:flex;flex-direction:column;gap:4px}
.dppTitle{margin:0;font-size:18px;font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary)}
.dppIntro{margin:0;font-size:12.5px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.dppCard{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-3)}
.dppCardHead{display:flex;align-items:center;gap:10px;padding:12px 14px;cursor:pointer;background:none;border:0;width:100%;text-align:left;font:inherit;color:inherit}
.dppCardHead:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px;border-radius:12px}
.dppCardText{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.dppCardTitle{font-size:14px;font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary)}
.dppCardSub{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.dppBody{border-top:1px solid var(--dsw-alias-border-l2);margin:0 14px;padding:12px 0}
.dppSection{margin-bottom:16px}
.dppSection:last-child{margin-bottom:4px}
.dppSectionTitle{font-size:12.5px;font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary);margin:0 0 6px}
.dppHint{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary);margin:2px 0 8px}
.dppRow{display:flex;align-items:flex-start;gap:8px;padding:6px 0}
.dppRowMain{flex:1;min-width:0}
.dppLabel{font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary)}
.dppSub{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.dppCheck{margin-top:3px;accent-color:var(--dsw-alias-brand-primary)}
.dppInput{padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px}
.dppInput:disabled{opacity:.6}
.dppTextarea{width:100%;box-sizing:border-box;min-height:52px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.dppGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px}
.dppField{display:flex;flex-direction:column;gap:3px;margin:4px 0}
.dppBtn{appearance:none;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:4px 10px;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;cursor:pointer}
.dppBtn:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed)}
.dppBtn:disabled{opacity:.45;cursor:default}
/* The solid button must keep the layer colour as its TEXT on hover: the generic
   hover rule above paints the text with label-primary, which is also this
   button's background — the whole button would read as a black block. Same
   specificity as that rule, so this one has to come after it. */
.dppBtnPrimary,.dppBtnPrimary:hover:not(:disabled){background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3);border-color:transparent}
.dppBtnPrimary:hover:not(:disabled){opacity:.85}
.dppBtnDanger{color:var(--dsw-alias-state-error-primary)}
.dppActions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}
.dppTag{flex:none;font-size:11px;padding:1px 7px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dppTagOn{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed)}
.dppTagWarn{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.dppChips{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0 0}
.dppChip{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;line-height:1.4;padding:2px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.dppChipOn{border-color:var(--dsw-alias-label-dimmed);color:var(--dsw-alias-label-primary)}
.dppChipOff{opacity:.75}
.dppFoot{margin-top:2px}
/* A button, not an anchor: the Desktop shell denies window.open, so a
   target="_blank" link to the log route would be dropped without a trace. */
.dppLink{appearance:none;border:0;background:none;padding:0;cursor:pointer;font:inherit;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.dppLink:hover:not(:disabled){color:var(--dsw-alias-label-primary);text-decoration:underline}
.dppLink:disabled{opacity:.45;cursor:default}
.dppOverlay{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:32px;background:rgba(0,0,0,.32)}
.dppOverlayPanel{display:flex;flex-direction:column;gap:10px;width:min(760px,100%);max-height:min(72vh,640px);padding:14px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3)}
.dppOverlayHead{display:flex;align-items:center;justify-content:space-between;gap:10px}
.dppLog{flex:1;min-height:0;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-radius:8px;padding:10px}
.dppWarn{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-error);margin:6px 0 0}
.dppOk{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary);margin:6px 0 0}
.dppEmpty{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.dppListRow{display:flex;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid var(--dsw-alias-border-l2)}
.dppListRow:last-child{border-bottom:0}
.dppMini{appearance:none;border:0;background:none;cursor:pointer;color:var(--dsw-alias-label-tertiary);font-size:13px;padding:2px 4px;flex:none}
.dppMini:hover:not(:disabled){color:var(--dsw-alias-label-primary)}
.dppMini:disabled{opacity:.4;cursor:default}
.dppChevron{flex:none;display:block;width:16px;height:16px;color:var(--dsw-alias-label-tertiary);transition:transform .15s ease}
.dppChevronOpen{transform:rotate(180deg)}
.dppRank{flex:none;min-width:20px;text-align:right;font-size:11px;color:var(--dsw-alias-label-tertiary)}
`

/** Inject the page stylesheet once per client graph. */
function injectStyles() {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-plugin-css="dsh-plugins-plus/client"]')) return
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-plugins-plus'
  tag.dataset.pluginCss = 'dsh-plugins-plus/client'
  tag.textContent = CSS
  document.head.appendChild(tag)
}

/** Clone a configuration value for local editing. */
function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/**
 * Merge a new accepted configuration into the local draft without overwriting
 * sections the user has edited since the last save. Sections that happen to
 * match the accepted value drop their dirty marker.
 */
function mergeDraft(baseValue, current, dirtyKeys) {
  const next = clone(baseValue)
  if (!next || !current) return next
  for (const key of [...dirtyKeys]) {
    if (key === 'global') {
      const local = { presetsMode: current.presetsMode, presets: current.presets }
      const accepted = { presetsMode: next.presetsMode, presets: next.presets }
      if (JSON.stringify(local) === JSON.stringify(accepted)) {
        dirtyKeys.delete(key)
        continue
      }
      next.presetsMode = current.presetsMode
      next.presets = current.presets
      continue
    }
    const currentComponent = current.components ? current.components[key] : undefined
    if (currentComponent === undefined) {
      dirtyKeys.delete(key)
      continue
    }
    const acceptedComponent = next.components ? next.components[key] : undefined
    if (JSON.stringify(currentComponent) === JSON.stringify(acceptedComponent)) {
      dirtyKeys.delete(key)
      continue
    }
    next.components = { ...(next.components || {}), [key]: currentComponent }
  }
  return next
}

/**
 * Fetch one read-only answer from the host as plain text (the log route).
 * @param path - route under the bundle's API prefix.
 * @returns the body.
 */
async function apiText(path) {
  const res = await fetch(API + path, { headers: { accept: 'text/plain' } })
  const body = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return body
}

/** Fetch one read-only answer from the host. */
async function api(path, init) {
  const res = await fetch(API + path, {
    ...(init || {}),
    headers: { 'content-type': 'application/json', ...((init && init.headers) || {}) },
  })
  let body = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  if (!res.ok || (body && body.ok === false)) {
    throw new Error((body && body.error) || `${path} 请求失败（HTTP ${res.status}）`)
  }
  return body
}

/** Read an optional Cordis service without treating absence as an error. */
function getOptionalService(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/** Subscribe to an optional service appearing, disappearing, or being replaced. */
function useService(ctx, name) {
  const [service, setService] = useState(() => getOptionalService(ctx, name))
  useEffect(() => {
    const read = () => {
      const next = getOptionalService(ctx, name)
      setService(current => (current === next ? current : next))
    }
    read()
    if (typeof ctx.on !== 'function') return undefined
    let off
    try {
      off = ctx.on('internal/service', changed => { if (changed === name) read() })
    } catch {
      return undefined
    }
    return typeof off === 'function' ? () => { off() } : undefined
  }, [ctx, name])
  return service
}

/** Subscribe to the core row's configuration form. */
function useConfigForm(ctx) {
  const forms = useService(ctx, 'configForms')
  const form = useMemo(() => (forms ? forms.get(CORE_ROW_ID) : undefined), [forms])
  const [snapshot, setSnapshot] = useState(() => (form ? form.getSnapshot() : undefined))
  useEffect(() => {
    if (!form) {
      setSnapshot(undefined)
      return undefined
    }
    setSnapshot(form.getSnapshot())
    return form.subscribe(() => setSnapshot(form.getSnapshot()))
  }, [form])
  return { form, snapshot }
}

/** Read the bundle's status document, with a manual reload. */
function useStatus(ctx) {
  const [state, setState] = useState({ loading: true, data: null, error: null })
  const requestSeq = useRef(0)
  // `silent` is the background refresh: it must not flash the loading hint, and
  // a failed read keeps the document already on screen instead of blanking it.
  const load = useCallback(async silent => {
    const seq = ++requestSeq.current
    if (silent !== true) setState(previous => ({ ...previous, loading: true }))
    try {
      const data = await api('/status')
      if (seq !== requestSeq.current) return
      setState({ loading: false, data, error: null })
    } catch (error) {
      if (seq !== requestSeq.current) return
      const message = String((error && error.message) || error)
      setState(previous =>
        silent === true
          ? { ...previous, loading: false, error: message }
          : { loading: false, data: null, error: message })
    }
  }, [])
  useEffect(() => {
    void load(false)
    return () => {
      // Ignore any response that lands after this page unmounts.
      requestSeq.current += 1
    }
  }, [load])
  // Host-side enablement moves on its own: the Plugins page switches a row, a
  // bundle goes off, an install lands. The Host forwards every such change as
  // `plugin-manager/changed`; without this the tags and the takeover chips keep
  // whatever the first read answered.
  //
  // A row that mounts for the first time in this process registers itself a
  // moment AFTER that event, so reading only on the spot can still answer "not
  // mounted" and leave the tag stale (measured: the activator row lands ~80 ms
  // after the management call settles, the forward arrives alongside it). Two
  // follow-up reads past the mount cover it; they are plain GETs on a route the
  // page already calls.
  useEffect(() => {
    const remote = ctx.get('remote')
    if (remote === undefined || typeof remote.$on !== 'function') return undefined
    const pending = new Set()
    const later = delay => {
      const timer = setTimeout(() => {
        pending.delete(timer)
        void load(true)
      }, delay)
      pending.add(timer)
    }
    const off = remote.$on('plugin-manager/changed', () => {
      void load(true)
      later(SETTLE_READ_MS)
      later(SETTLE_READ_LATE_MS)
    })
    return () => {
      off?.()
      for (const timer of pending) clearTimeout(timer)
      pending.clear()
    }
  }, [ctx, load])
  const reload = useCallback(() => load(false), [load])
  return { ...state, reload }
}

/** Field label plus optional hint. */
function Field(props) {
  return h(
    'label',
    { className: 'dppField' },
    h('span', { className: 'dppLabel' }, props.label),
    props.children,
    props.hint ? h('span', { className: 'dppSub' }, props.hint) : null,
  )
}

/**
 * Card expand/collapse indicator: one chevron glyph, flipped in the open state.
 * The text arrowheads `⌃`/`⌄` are two different glyphs with their own weight
 * and baseline, so the expanded card never mirrored the collapsed one.
 */
function Chevron(props) {
  return h(
    'svg',
    {
      className: 'dppChevron' + (props.open === true ? ' dppChevronOpen' : ''),
      viewBox: '0 0 16 16',
      width: 16,
      height: 16,
      'aria-hidden': 'true',
      focusable: 'false',
    },
    h('path', {
      d: 'M3.5 6 8 10.5 12.5 6',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

/** One checkbox row. */
function Toggle(props) {
  return h(
    'label',
    { className: 'dppRow' },
    h('input', {
      className: 'dppCheck',
      type: 'checkbox',
      checked: props.checked === true,
      disabled: props.disabled === true,
      onChange: event => props.onChange(event.target.checked),
    }),
    h(
      'span',
      { className: 'dppRowMain' },
      h('span', { className: 'dppLabel' }, props.label),
      props.hint ? h('span', { className: 'dppSub' }, props.hint) : null,
    ),
  )
}

/** Editable list of plain strings (file candidates, root markers). */
function StringList(props) {
  return h(
    'div',
    null,
    (props.items || []).map((item, index) =>
      h(
        'div',
        { className: 'dppListRow', key: `${props.id}-${index}` },
        h('input', {
          className: 'dppInput',
          style: { flex: 1, minWidth: 0 },
          value: item,
          disabled: props.disabled,
          onChange: event => props.onChange(index, event.target.value),
        }),
        h('button', {
          type: 'button',
          className: 'dppMini',
          title: '删除',
          'aria-label': '删除',
          disabled: props.disabled,
          onClick: () => props.onRemove(index),
        }, '✕'),
      ),
    ),
    h('button', {
      type: 'button',
      className: 'dppBtn',
      style: { marginTop: 6 },
      disabled: props.disabled,
      onClick: () => props.onAdd(),
    }, props.addLabel || '+ 添加'),
    props.hint ? h('div', { className: 'dppHint' }, props.hint) : null,
  )
}

/** Four scan layers with the mutual-exclusion rule applied on the spot. */
function ScanLayers(props) {
  const value = props.value
  const set = patch => props.onChange({ ...value, ...patch })
  const swap = (key, next) => {
    if (!next) {
      set({ [key]: false })
      return
    }
    if (key === 'scanParents') set({ scanParents: true, scanProject: false })
    else if (key === 'scanProject') set({ scanProject: true, scanParents: false })
    else set({ [key]: true })
  }
  return h(
    'div',
    null,
    h(Toggle, {
      label: '扫描会话工作目录（最高优先级）',
      checked: value.scanCwd,
      disabled: props.disabled,
      onChange: next => set({ scanCwd: next }),
    }),
    h(Toggle, {
      label: '扫描项目根（最近的 .git 祖先）',
      checked: value.scanProject,
      disabled: props.disabled,
      onChange: next => swap('scanProject', next),
      hint: '与「逐级上级」互斥',
    }),
    h(Toggle, {
      label: '逐级扫描所有上级目录（一路到 /）',
      checked: value.scanParents,
      disabled: props.disabled,
      onChange: next => swap('scanParents', next),
      hint: '与「项目根」互斥；跨 git 仓库向上读规则时需要',
    }),
    h(Toggle, {
      label: '扫描用户全局目录（最低优先级）',
      checked: value.scanGlobal,
      disabled: props.disabled,
      onChange: next => set({ scanGlobal: next }),
    }),
  )
}

/** Preset multi-select fed by the host status document. */
function PresetPicker(props) {
  const presets = props.presets || []
  if (presets.length === 0) return h('div', { className: 'dppEmpty' }, '未发现任何 agent 预设。')
  return h(
    'div',
    null,
    presets.map(preset =>
      h(
        'label',
        { className: 'dppRow', key: preset.id },
        h('input', {
          className: 'dppCheck',
          type: 'checkbox',
          checked: (props.selected || []).includes(preset.id),
          disabled: props.disabled === true,
          onChange: event => {
            const next = new Set(props.selected || [])
            if (event.target.checked) next.add(preset.id)
            else next.delete(preset.id)
            props.onChange([...next])
          },
        }),
        h(
          'span',
          { className: 'dppRowMain' },
          h('span', { className: 'dppLabel' }, preset.name ? `${preset.name}（${preset.id}）` : preset.id),
          h(
            'span',
            { className: 'dppSub' },
            preset.broken
              ? `预设不可用：${preset.broken}`
              : `${preset.rowCount} 个插件行${preset.isDefault ? ' · 默认预设' : ''}${preset.overridden ? ' · 已有 profile 覆盖' : ''}`,
          ),
        ),
      ),
    ),
  )
}

/** Preset selection mode selector. */
function ModePicker(props) {
  const options = [
    ['list', '仅勾选的预设'],
    ['all', '所有预设'],
    ['none', '不接管'],
  ]
  return h(
    'div',
    { className: 'dppChips' },
    options.map(([value, label]) =>
      h('button', {
        key: value,
        type: 'button',
        className: 'dppBtn' + (props.value === value ? ' dppBtnPrimary' : ''),
        disabled: props.disabled === true,
        onClick: () => props.onChange(value),
      }, label),
    ),
  )
}

/** Per-preset takeover状态 for one component. */
function TakeoverChips(props) {
  const presets = props.presets || []
  const id = props.componentId
  const mode = props.takeoverMode === 'augment' ? 'augment' : 'replace'
  if (presets.length === 0) return h('div', { className: 'dppEmpty' }, '未发现预设。')
  return h(
    'div',
    { className: 'dppChips' },
    presets.map(preset => {
      const info = (preset.components || {})[id] || {}
      const taking = info.pipeline === true
        && (mode === 'augment' ? info.builtinDisabled !== true : info.builtinDisabled === true)
      const label = preset.name ? `${preset.name}` : preset.id
      return h(
        'span',
        {
          key: preset.id,
          className: 'dppChip ' + (taking ? 'dppChipOn' : 'dppChipOff'),
          title: info.applicable === false
            ? '该预设不含内置行，无需接管'
            : taking
              ? mode === 'augment'
                ? '已加入：内置行保留并优先，本插件行提供额外技能根'
                : '已接管：内置行已禁用，本插件的行已加入'
              : '未接管：使用内置实现',
        },
        `${taking ? '● ' : '○ '}${label}`,
      )
    }),
  )
}

/** Component parameter editors. */
function ComponentParams(props) {
  const { component, value, disabled, onChange } = props
  const set = patch => onChange({ ...value, ...patch })
  if (component.kind === 'notify') {
    return h('div', { className: 'dppHint' },
      '此组件没有可配置参数。启用后，桌面端窗口开着时由页面弹可点击的系统通知，点击可跳回对应会话；没有页面订阅时退回 osascript / notify-send。手机端（iOS 16.4+ 主屏幕 Web App、Android Chrome）授权后会订阅 Web Push，锁屏/后台也能收到系统通知。任一前台页面（手机或电脑）正看着某个会话时，该会话不弹系统通知（含推到手机的 Web Push）；宿主端屏幕解锁且桌面端有通知通道（可弹通知的页面或系统命令兜底）时，跳过推给手机的 Web Push，宿主锁屏时照常推送；agent 目标仍在自动推进时不弹完成通知；其他会话照常。子代理会话与用户主动停止不通知。')
  }
  if (component.kind === 'browser') {
    return h('div', { className: 'dppHint' },
      '浏览器来源、共享范围、桥接状态与注入操作在独立页面配置：设置 → 浏览器 Cookie 同步（或在侧栏「插件」页点本组件行的 Configure）。Cookie 只在本机内存中解密，不写日志、不上传网络。')
  }
  if (component.kind === 'file-copy') {
    return h('div', { className: 'dppHint' },
      '此组件没有可配置参数。仅在 DSH 桌面端显示「复制文件本体」入口（文件链接右键与交付文件卡片按钮）；复制写入运行 Host 的那台机器的剪贴板，文件不会上传。')
  }
  if (component.kind === 'skills') {
    const dirs = value.parentDirs || []
    const move = (index, delta) => {
      const next = [...dirs]
      const target = index + delta
      if (target < 0 || target >= next.length) return
      const [item] = next.splice(index, 1)
      next.splice(target, 0, item)
      set({ parentDirs: next })
    }
    return h(
      'div',
      null,
      h(ScanLayers, { value, disabled, onChange: patch => set(patch) }),
      h(
        'div',
        { className: 'dppSection' },
        h('div', { className: 'dppSectionTitle' }, '上级目录名（扫描 <根>/<名称>/skills）'),
        dirs.map((dir, index) =>
          h(
            'div',
            { className: 'dppListRow', key: `${dir.name}-${index}` },
            h('span', { className: 'dppRank' }, index + 1),
            h('input', {
              className: 'dppInput',
              style: { flex: 1, minWidth: 0 },
              value: dir.name,
              disabled,
              onChange: event => {
                const next = [...dirs]
                next[index] = { name: event.target.value }
                set({ parentDirs: next })
              },
            }),
            h('button', { type: 'button', className: 'dppMini', disabled: disabled || index === 0, title: '上移', 'aria-label': '上移', onClick: () => move(index, -1) }, '↑'),
            h('button', { type: 'button', className: 'dppMini', disabled: disabled || index === dirs.length - 1, title: '下移', 'aria-label': '下移', onClick: () => move(index, 1) }, '↓'),
            h('button', {
              type: 'button',
              className: 'dppMini',
              disabled,
              title: '删除',
              'aria-label': '删除',
              onClick: () => set({ parentDirs: dirs.filter((_, position) => position !== index) }),
            }, '✕'),
          ),
        ),
        h('button', {
          type: 'button',
          className: 'dppBtn',
          style: { marginTop: 6 },
          disabled,
          onClick: () => set({ parentDirs: [...dirs, { name: '' }] }),
        }, '+ 添加上级目录'),
        h('div', { className: 'dppHint' }, '靠前优先。默认 .dsh、.agents；留空的名字会被忽略。增量模式下内置 skill-filesystem 保留并优先（它负责 <项目根>/.dsh|.agents 与 ~/.dsh|.agents），这里只补充它不扫描的根。'),
      ),
    )
  }

  return h(
    'div',
    null,
    h(ScanLayers, { value, disabled, onChange: patch => set(patch) }),
    h(
      'div',
      { className: 'dppSection' },
      h('div', { className: 'dppSectionTitle' }, '指令文件名' ),
      h(StringList, {
        id: 'base',
        items: value.instructionFileCandidates || [],
        disabled,
        addLabel: '+ 添加基础文件名',
        onChange: (index, next) => {
          const items = [...(value.instructionFileCandidates || [])]
          items[index] = next
          set({ instructionFileCandidates: items })
        },
        onAdd: () => set({ instructionFileCandidates: [...(value.instructionFileCandidates || []), ''] }),
        onRemove: index =>
          set({ instructionFileCandidates: (value.instructionFileCandidates || []).filter((_, position) => position !== index) }),
      }),
      h('div', { className: 'dppSectionTitle', style: { marginTop: 10 } }, '本地覆盖文件名'),
      h(StringList, {
        id: 'local',
        items: value.localInstructionFileCandidates || [],
        disabled,
        addLabel: '+ 添加本地覆盖名',
        onChange: (index, next) => {
          const items = [...(value.localInstructionFileCandidates || [])]
          items[index] = next
          set({ localInstructionFileCandidates: items })
        },
        onAdd: () => set({ localInstructionFileCandidates: [...(value.localInstructionFileCandidates || []), ''] }),
        onRemove: index =>
          set({ localInstructionFileCandidates: (value.localInstructionFileCandidates || []).filter((_, position) => position !== index) }),
      }),
      h('div', { className: 'dppSectionTitle', style: { marginTop: 10 } }, '项目根标记'),
      h(StringList, {
        id: 'markers',
        items: value.projectRootMarkers || [],
        disabled,
        addLabel: '+ 添加标记',
        onChange: (index, next) => {
          const items = [...(value.projectRootMarkers || [])]
          items[index] = next
          set({ projectRootMarkers: items })
        },
        onAdd: () => set({ projectRootMarkers: [...(value.projectRootMarkers || []), ''] }),
        onRemove: index =>
          set({ projectRootMarkers: (value.projectRootMarkers || []).filter((_, position) => position !== index) }),
      }),
    ),
    h(
      'div',
      { className: 'dppGrid' },
      h(Field, { label: '全局指令来源目录（dshHome）' },
        h('input', {
          className: 'dppInput',
          value: value.dshHome || '',
          disabled,
          onChange: event => set({ dshHome: event.target.value }),
        })),
      h(Field, { label: '共享全局指令来源目录（agentsHome）' },
        h('input', {
          className: 'dppInput',
          value: value.agentsHome || '',
          disabled,
          onChange: event => set({ agentsHome: event.target.value }),
        })),
      h(Field, { label: '单次注入字节预算（maxBytes）' },
        h('input', {
          className: 'dppInput',
          type: 'number',
          value: String(value.maxBytes || 0),
          disabled,
          onChange: event => set({ maxBytes: Number(event.target.value) || 0 }),
        })),
      h(Field, { label: '单文件读取上限（maxSourceBytes）' },
        h('input', {
          className: 'dppInput',
          type: 'number',
          value: String(value.maxSourceBytes || 0),
          disabled,
          onChange: event => set({ maxSourceBytes: Number(event.target.value) || 0 }),
        })),
    ),
  )
}

/** One component card: enablement, preset source, parameters, takeover status. */
function ComponentCard(props) {
  const { component, status, draft, setDraft, disabled, open, onToggleOpen, onSave, onReset, markDirty } = props
  const value = (draft && draft.components && draft.components[component.id]) || {}
  const componentStatus = (status && status.components ? status.components : []).find(item => item.id === component.id)
  const presets = (status && status.presets) || []

  const setValue = patch => {
    if (typeof markDirty === 'function') markDirty()
    setDraft(current => ({
      ...current,
      components: { ...(current.components || {}), [component.id]: { ...((current.components || {})[component.id] || {}), ...patch } },
    }))
  }

  const mounted = componentStatus ? componentStatus.mounted === true : false
  const everMounted = componentStatus ? componentStatus.everMounted === true : false
  // A global-layer component has no preset selection: it applies everywhere.
  const globalComponent = component.takeoverMode === 'none'
  const inherited = value.useGlobalPresets !== false
  const configurable = component.kind === 'instructions' || component.kind === 'skills'
  const globalHint =
    component.kind === 'skills'
      ? '全局生效：所有预设与所有会话都使用本插件的技能根；内置 skill-filesystem 保留，同名技能仍由内置优先。'
      : component.kind === 'browser'
        ? '全局生效：所有会话共享浏览器 Cookie 同步；仅带桌面剪贴板的 Host（macOS）可解密并注入。'
        : component.kind === 'notify'
          ? '全局生效：所有会话的结束、待回答与待确认都会通知；子代理会话不通知。'
          : '全局生效：所有会话的文件链接与交付卡片都提供复制文件本体入口（仅 DSH 桌面端）。'

  return h(
    'section',
    { className: 'dppCard' },
    h(
      'button',
      { type: 'button', className: 'dppCardHead', onClick: onToggleOpen },
      h(
        'span',
        { className: 'dppCardText' },
        h('span', { className: 'dppCardTitle' }, component.title),
        h('span', { className: 'dppCardSub' }, component.subtitle),
      ),
      h('span', { className: 'dppTag ' + (mounted ? 'dppTagOn' : '') }, mounted ? '已启用' : everMounted ? '已停用' : '未启用'),
      h(Chevron, { open }),
    ),
    open
      ? h(
          'div',
          { className: 'dppBody' },
          h(
            'div',
            { className: 'dppSection' },
            h('div', { className: 'dppSectionTitle' }, '生效范围'),
            globalComponent
              ? h('div', { className: 'dppHint' }, globalHint)
              : h(
                  'div',
                  null,
                  h('div', { className: 'dppSectionTitle' }, 'agent 预设'),
                  h(
                    'div',
                    { className: 'dppChips' },
                    h('button', {
                      type: 'button',
                      className: 'dppBtn' + (inherited ? ' dppBtnPrimary' : ''),
                      disabled,
                      onClick: () => setValue({ useGlobalPresets: true }),
                    }, '继承全局'),
                    h('button', {
                      type: 'button',
                      className: 'dppBtn' + (inherited ? '' : ' dppBtnPrimary'),
                      disabled,
                      onClick: () => setValue({ useGlobalPresets: false }),
                    }, '单独指定'),
                  ),
                  inherited
                    ? h('div', { className: 'dppHint' }, '使用「全局配置」里的预设选择。')
                    : h(
                        'div',
                        null,
                        h(ModePicker, {
                          value: value.presetsMode || 'list',
                          disabled,
                          onChange: next => setValue({ presetsMode: next }),
                        }),
                        (value.presetsMode || 'list') === 'list'
                          ? h(PresetPicker, {
                              presets,
                              selected: value.presets || [],
                              disabled,
                              onChange: next => setValue({ presets: next }),
                            })
                          : null,
                      ),
                  ),
          ),
          h(
            'div',
            { className: 'dppSection' },
            h('div', { className: 'dppSectionTitle' }, '组件参数'),
            h(ComponentParams, { component, value, disabled, onChange: setValue }),
          ),
          globalComponent
            ? null
            : h(
                'div',
                { className: 'dppSection' },
                h('div', { className: 'dppSectionTitle' }, '当前接管状态'),
                h(TakeoverChips, { componentId: component.id, presets, takeoverMode: component.takeoverMode }),
                mounted
                  ? null
                  : h('div', { className: 'dppHint' }, '组件未启用：接管不会生效。可在侧栏「插件」页把该行打开。'),
              ),
          globalComponent && !mounted
            ? h('div', { className: 'dppHint' }, '组件未启用：可在侧栏「插件」页把该行打开。')
            : null,
          configurable
            ? h(
                'div',
                { className: 'dppActions' },
                h('button', { type: 'button', className: 'dppBtn dppBtnPrimary', disabled, onClick: onSave }, '保存'),
                h('button', { type: 'button', className: 'dppBtn', disabled, onClick: onReset }, '恢复默认（清除覆盖）'),
              )
            : null,
        )
      : null,
  )
}

/** The whole page, shared by the Settings section and both Plugins-page slots. */
function DshPlusPage(props) {
  const { ctx, mode, focus } = props
  const { form, snapshot } = useConfigForm(ctx)
  const status = useStatus(ctx)
  // Seed the draft during the FIRST render when the host answer is already in
  // the mirror (the page therefore never paints an empty configuration), and
  // re-seed whenever the accepted document moves: our own save, a write from
  // another surface, or the first read landing.
  const [draft, setDraft] = useState(() => (snapshot && snapshot.value ? clone(snapshot.value) : null))
  const [openIds, setOpenIds] = useState(() => (focus ? [focus] : ['global']))
  const [message, setMessage] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [log, setLog] = useState(null)
  // Sections with unsaved edits since the accepted configuration moved.
  const dirtyRef = useRef(new Set())
  const logSeqRef = useRef(0)
  const closeButtonRef = useRef(null)
  const overlayRef = useRef(null)
  const markDirty = useCallback(section => {
    dirtyRef.current.add(section)
  }, [])

  const revision = snapshot ? snapshot.revision : undefined
  const ready = snapshot ? snapshot.status === 'ready' : false
  const writable = snapshot ? snapshot.writable === true : false

  // Re-seed the draft whenever the accepted document moves (our own save, a
  // write from another surface, or a first read that arrived after mount).
  useEffect(() => {
    const nextValue = snapshot && snapshot.value ? snapshot.value : null
    setDraft(current => (nextValue ? mergeDraft(nextValue, current, dirtyRef.current) : null))
  }, [revision, snapshot && snapshot.status])

  const apply = useCallback(
    async (operations, section) => {
      if (!form) {
        setError('配置命名空间不可用：核心行未启用，或该部署不提供设置服务。')
        return false
      }
      setBusy(true)
      setError(null)
      setMessage(null)
      try {
        const accepted = await form.mutate(operations, revision)
        if (!accepted) {
          setError('保存被拒绝：配置已被别处改动，已重新读取，请重试。')
        } else {
          // Only the saved section becomes clean; other cards keep their edits.
          if (typeof section === 'string') dirtyRef.current.delete(section)
          const latest = form.getSnapshot()
          if (latest && latest.value) {
            setDraft(current => mergeDraft(latest.value, current, dirtyRef.current))
          }
          setMessage('已保存')
        }
        return accepted
      } catch (failure) {
        setError(String((failure && failure.message) || failure))
        return false
      } finally {
        setBusy(false)
      }
    },
    [form, revision],
  )

  const saveGlobal = () =>
    apply([
      { op: 'set', path: ['presetsMode'], value: draft.presetsMode || 'list' },
      { op: 'set', path: ['presets'], value: draft.presets || [] },
    ], 'global')

  const saveComponent = componentId => {
    const value = (draft.components || {})[componentId]
    const component = COMPONENTS.find(item => item.id === componentId)
    const patch = clone(value)
    // A global-layer component has no preset selection; drop stale keys a
    // hand-edited profile may still carry.
    if (component && component.takeoverMode === 'none') {
      delete patch.useGlobalPresets
      delete patch.presetsMode
      delete patch.presets
    }
    if (component && component.kind === 'skills' && Array.isArray(patch.parentDirs)) {
      patch.parentDirs = patch.parentDirs.filter(dir => dir && typeof dir.name === 'string' && dir.name.trim().length > 0)
      if (patch.parentDirs.length === 0) delete patch.parentDirs
    }
    return apply([{ op: 'set', path: ['components', componentId], value: patch }], componentId)
  }

  const resetComponent = componentId => apply([{ op: 'unset', path: ['components', componentId] }], componentId)

  const reconcileNow = async () => {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const result = await api('/reconcile', { method: 'POST' })
      const written = result.report ? result.report.written : 0
      setMessage(written > 0 ? `已应用：写入 ${written} 个预设` : '已应用：无需改动')
      status.reload()
    } catch (failure) {
      setError(String((failure && failure.message) || failure))
    } finally {
      setBusy(false)
    }
  }

  const openLog = async () => {
    const seq = ++logSeqRef.current
    setLog({ status: 'loading' })
    try {
      const text = await apiText('/log')
      if (seq !== logSeqRef.current) return
      setLog({ status: 'ready', text })
    } catch (failure) {
      if (seq !== logSeqRef.current) return
      const reason = String((failure && failure.message) || failure)
      setLog({
        status: 'error',
        error:
          reason === 'HTTP 404'
            ? '运行日志不可用（HTTP 404）：host 半边还是旧版本——重启 DSH 后可用（浏览器半边刷新即可，host 半边只在启动时加载）。'
            : `运行日志读取失败：${reason}`,
      })
    }
  }

  const closeLog = () => {
    logSeqRef.current += 1
    setLog(null)
  }

  const toggleOpen = id => {
    setOpenIds(current => (current.includes(id) ? current.filter(item => item !== id) : [...current, id]))
  }

  // Modal log overlay: Esc, focus handoff/trap, and focus restoration.
  const logOpen = log !== null
  useEffect(() => {
    if (!logOpen || typeof document === 'undefined') return undefined
    const previous = document.activeElement
    const timer = setTimeout(() => { closeButtonRef.current?.focus?.() }, 0)
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeLog()
        return
      }
      if (event.key !== 'Tab') return
      const panel = overlayRef.current
      if (!panel || typeof panel.querySelectorAll !== 'function') return
      const focusable = [...panel.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
        .filter(element => !element.disabled)
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('keydown', onKeyDown)
      if (previous && typeof previous.focus === 'function') {
        try { previous.focus() } catch {}
      }
    }
  }, [logOpen])

  const disabled = !ready || !writable || busy
  const presets = (status.data && status.data.presets) || []
  // A host older than this browser half serves no /log: it still answers the
  // status document, which carries the last pass and the migration outcome, so
  // the overlay shows those instead of nothing.
  const statusReport = status.data && status.data.report
  const statusMigration = status.data && status.data.migration
  const fallbackLog =
    statusReport || statusMigration
      ? [
          '（host 半边早于本页：只显示最近一次接管与迁移结果）',
          statusReport
            ? `[${statusReport.at}] 原因 ${statusReport.reason}：写入 ${statusReport.written} 个预设；已挂载组件 ${(statusReport.mounted || []).join(', ') || '无'}`
            : '',
          ...(statusReport && statusReport.entries ? statusReport.entries : [])
            .filter(entry => entry.action === 'write' || entry.error)
            .map(entry => (entry.error ? `    ${entry.presetId}: 失败 ${entry.error}` : `    ${entry.presetId}: 已更新 ${(entry.activeComponents || []).join(', ')}`)),
          ...(statusReport && (statusReport.problems || []).length > 0 ? [`    提示：${statusReport.problems.join('；')}`] : []),
          statusMigration ? `迁移（${statusMigration.at}）` : '',
          ...((statusMigration && statusMigration.notes) || []).map(note => `  ${note}`),
          statusMigration && statusMigration.error ? `  失败：${statusMigration.error}` : '',
        ]
          .filter(line => line !== '')
          .join('\n')
      : null

  return h(
    'div',
    { className: 'dppPage' },
    mode === 'section'
      ? h(
          'div',
          { className: 'dppHead' },
          h('h2', { className: 'dppTitle' }, 'DSH Plus'),
          h('p', { className: 'dppIntro' }, '内置插件的增强替代与配套工具：每个组件可单独开关。指令注入按 agent 预设接管，其余组件全局生效。配置写入当前 profile 的 cordis.patch.yml。'),
        )
      : null,

    !ready
      ? h(
          'div',
          { className: 'dppCard' },
          h('div', { className: 'dppBody' },
            h('div', { className: 'dppHint' },
              snapshot === undefined
                ? '设置服务不可用：本部署没有提供 configForms。'
                : snapshot.status === 'loading'
                  ? '正在读取配置…'
                  : '配置命名空间不可用：请确认侧栏「插件」页里的 dsh-plugins-plus 行已启用。'),
          ),
        )
      : null,

    mode === 'section' && status.loading
      ? h('div', { className: 'dppEmpty' }, '正在读取预设状态…')
      : null,
    status.error ? h('div', { className: 'dppWarn' }, `状态读取失败：${status.error}`) : null,

    h(
      'section',
      { className: 'dppCard' },
      h(
        'button',
        { type: 'button', className: 'dppCardHead', onClick: () => toggleOpen('global') },
          h('span', { className: 'dppCardText' },
            h('span', { className: 'dppCardTitle' }, '全局配置'),
            h('span', { className: 'dppCardSub' }, 'agent-instructions-plus 的默认接管范围；其余组件全局生效，不受此影响。'),
        ),
        h('span', { className: 'dppTag' }, `${presets.length} 个预设`),
        h(Chevron, { open: openIds.includes('global') }),
      ),
      openIds.includes('global') && draft
        ? h(
            'div',
            { className: 'dppBody' },
            h('div', { className: 'dppSectionTitle' }, '接管哪些 agent 预设'),
            h(ModePicker, {
              value: draft.presetsMode || 'list',
              disabled,
              onChange: next => { markDirty('global'); setDraft(current => ({ ...current, presetsMode: next })) },
            }),
            (draft.presetsMode || 'list') === 'list'
              ? h(PresetPicker, {
                  presets,
                  selected: draft.presets || [],
                  disabled,
                  onChange: next => { markDirty('global'); setDraft(current => ({ ...current, presets: next })) },
                })
              : null,
            h('div', { className: 'dppHint' },
              '接管 = 在该预设的组合里禁用内置 agent-instructions 行、加入本插件的行；取消后内置实现自动恢复。改动影响之后新建的会话。其余组件（技能发现、系统通知、浏览器 Cookie 同步、会话文件复制）全局生效，无需选择。'),
            h('div', { className: 'dppActions' },
              h('button', { type: 'button', className: 'dppBtn dppBtnPrimary', disabled, onClick: saveGlobal }, '保存全局配置'),
              h('button', { type: 'button', className: 'dppBtn', disabled: busy, onClick: reconcileNow }, '立即应用'),
            ),
          )
        : null,
    ),

    draft
      ? COMPONENTS.map(component =>
          h(ComponentCard, {
            key: component.id,
            component,
            status: status.data,
            draft,
            setDraft,
            disabled,
            markDirty: () => markDirty(component.id),
            open: openIds.includes(component.id) || openIds.includes(component.rowId),
            onToggleOpen: () => toggleOpen(component.id),
            onSave: () => saveComponent(component.id),
            onReset: () => resetComponent(component.id),
          }),
        )
      : null,

    h(
      'div',
      { className: 'dppFoot' },
      h(
        'button',
        {
          type: 'button',
          className: 'dppLink',
          disabled: log !== null && log.status === 'loading',
          onClick: openLog,
        },
        '运行日志',
      ),
    ),

    log
      ? h(
          'div',
          {
            className: 'dppOverlay',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': '运行日志',
            onClick: event => {
              if (event.target === event.currentTarget) closeLog()
            },
          },
          h(
            'div',
            { className: 'dppOverlayPanel', ref: overlayRef, tabIndex: -1 },
            h(
              'div',
              { className: 'dppOverlayHead' },
              h('span', { className: 'dppSectionTitle', style: { margin: 0 } }, '运行日志'),
              h('button', { type: 'button', className: 'dppBtn', ref: closeButtonRef, onClick: closeLog }, '关闭'),
            ),
            log.status === 'loading' ? h('div', { className: 'dppHint' }, '正在读取…') : null,
            log.status === 'error' ? h('div', { className: 'dppWarn' }, log.error) : null,
            log.status === 'error' && fallbackLog ? h('div', { className: 'dppLog' }, fallbackLog) : null,
            log.status === 'ready' ? h('div', { className: 'dppLog' }, log.text) : null,
          ),
        )
      : null,

    message ? h('div', { className: 'dppOk' }, `✓ ${message}`) : null,
    error ? h('div', { className: 'dppWarn' }, `✕ ${error}`) : null,
  )
}

/** Wrap a page in the plugin context so hooks can reach the services. */
function page(ctx, mode, focus) {
  return function DshPlusSlot() {
    return h(DshPlusPage, { ctx, mode, focus })
  }
}

/** Wrap the browser-cookie-plus settings page in the plugin context. */
function browserPage(ctx, head) {
  return function BrowserCookiePlusSlot() {
    return h(BrowserPlusPage, { ctx, head })
  }
}

/**
 * Mount browser-half capabilities (notify socket, session-file-copy menus)
 * only while their component rows are enabled. The Host status route lists
 * mounted components; plugin-manager changes trigger a re-read, with two
 * delayed reads because a row's first mount lands slightly after the event.
 */
function watchMountedFeatures(ctx) {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof fetch !== 'function') {
    return () => {}
  }
  const features = [
    { id: 'notify-plus', start: () => startNotify(ctx) },
    { id: 'session-file-copy-plus', start: () => startSessionFileCopy(ctx) },
  ]
  const active = new Map()
  const timers = new Set()
  let disposed = false
  let retries = 0
  let statusRetries = 0
  let syncSeq = 0

  const stop = id => {
    const dispose = active.get(id)
    if (!dispose) return
    active.delete(id)
    try {
      dispose()
    } catch {
      // The capability may already be gone with its row/slot.
    }
  }

  const schedule = delay => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      void sync()
    }, delay)
    timers.add(timer)
  }

  const retryStatus = () => {
    if (disposed || statusRetries >= 5) return
    statusRetries += 1
    schedule(1000 * statusRetries)
  }

  const sync = async () => {
    if (disposed) return
    const seq = ++syncSeq
    let body
    try {
      const res = await fetch(API + '/status', { headers: { accept: 'application/json' } })
      if (disposed || seq !== syncSeq) return
      if (!res.ok) {
        retryStatus()
        return
      }
      body = await res.json()
    } catch {
      if (disposed || seq !== syncSeq) return
      retryStatus()
      return
    }
    if (disposed || seq !== syncSeq) return
    if (!body || !Array.isArray(body.components)) {
      retryStatus()
      return
    }
    statusRetries = 0
    for (const feature of features) {
      const info = body.components.find(item => item && item.id === feature.id)
      const mounted = Boolean(info && info.mounted === true)
      if (mounted && !active.has(feature.id)) {
        let dispose
        try {
          dispose = feature.start()
        } catch (error) {
          console.warn(`[dsh-plugins-plus] 启动 ${feature.id} 客户端能力失败：${String(error && error.message ? error.message : error)}`)
          if (retries < 20) {
            retries += 1
            schedule(500)
          }
          continue
        }
        if (typeof dispose === 'function') {
          active.set(feature.id, dispose)
          retries = 0
        } else if (dispose === null) {
          // Required client services are not available yet: retry briefly.
          if (retries < 20) {
            retries += 1
            schedule(500)
          }
        }
      } else if (!mounted && active.has(feature.id)) {
        stop(feature.id)
      }
    }
  }

  void sync()
  const remote = ctx.get('remote')
  let off
  if (remote && typeof remote.$on === 'function') {
    off = remote.$on('plugin-manager/changed', () => {
      void sync()
      schedule(SETTLE_READ_MS)
      schedule(SETTLE_READ_LATE_MS)
    })
  }

  return () => {
    disposed = true
    off?.()
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    for (const id of [...active.keys()]) stop(id)
  }
}

/**
 * Register (and keep following) this page's locale dictionaries. The locale
 * service may arrive after this plugin applies or be replaced on reload, so a
 * registration failure must neither crash the page nor leak the namespace.
 * @param ctx - the client plugin context.
 */
function registerPluginLocale(ctx) {
  const dictionaries = {
    en: { nav: 'DSH Plus', bundle: 'DSH Plus' },
    zh: { nav: 'DSH Plus', bundle: 'DSH Plus' },
  }
  let active
  let dispose
  let disposed = false
  const sync = () => {
    if (disposed) return
    const locale = getOptionalService(ctx, 'locale')
    if (locale === active) return
    try {
      dispose?.()
    } catch {}
    dispose = undefined
    active = undefined
    if (!locale || typeof locale.register !== 'function') return
    try {
      const result = locale.register(NS, dictionaries)
      active = locale
      if (typeof result === 'function') dispose = result
    } catch {
      // A duplicate registration only means another copy of this page is mounted.
      active = locale
    }
  }
  sync()
  if (typeof ctx.on === 'function') {
    try {
      ctx.on('internal/service', name => { if (name === 'locale') sync() })
    } catch {}
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      disposed = true
      try {
        dispose?.()
      } catch {}
      dispose = undefined
      active = undefined
    })
  }
}

/**
 * Register the page in every surface this DSH version offers.
 * @param ctx - the client plugin context.
 */
export function apply(ctx) {
  injectStyles()
  injectBrowserStyles()
  const slots = ctx.get('slots')
  if (slots === undefined) {
    console.warn('[dsh-plugins-plus] slots service unavailable — configuration page not registered')
    return
  }

  registerPluginLocale(ctx)

  // Settings → a first-class section of its own.
  slots.inject('settings.section', () =>
    slots.register(
      { name: 'settings.section', id: 'dsh-plugins-plus', order: 60, label: 'DSH Plus', locale: NS },
      page(ctx, 'section'),
    ))

  // Settings → the browser cookie bridge gets its own section (same page can
  // be reached from the component row's Configure control).
  slots.inject('settings.section', () =>
    slots.register(
      { name: 'settings.section', id: 'browser-cookie-plus', order: 65, label: '浏览器 Cookie 同步' },
      browserPage(ctx, true),
    ))

  // Sidebar Plugins → this bundle's page (keyed by package name).
  slots.inject('plugins.bundle.config', () =>
    slots.register(
      { name: 'plugins.bundle.config', key: BUNDLE, locale: NS },
      page(ctx, 'bundle'),
    ))

  // Sidebar Plugins → one Configure page per component row.
  for (const component of COMPONENTS) {
    const componentPage = component.kind === 'browser' ? browserPage(ctx, false) : page(ctx, 'row', component.id)
    slots.inject('plugins.row.config', () =>
      slots.register(
        { name: 'plugins.row.config', key: `${BUNDLE}#${component.rowId}`, locale: NS },
        componentPage,
      ))
  }
  // The core row's own Configure page shows the global section plus both cards.
  slots.inject('plugins.row.config', () =>
    slots.register(
      { name: 'plugins.row.config', key: `${BUNDLE}#${CORE_ROW_ID}`, locale: NS },
      page(ctx, 'row'),
    ))

  const disposeFeatures = watchMountedFeatures(ctx)
  const effect = ctx.effect
  if (typeof effect === 'function') {
    effect.call(ctx, () => () => {
      disposeFeatures()
    })
  }
}
