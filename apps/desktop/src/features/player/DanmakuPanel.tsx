import { memo, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnchoredPanel, type Anchor } from '../../shared/ui/AnchoredPanel'
import { BiliDanmakuSetting, BiliDanmakuSwitch } from '../../shared/ui/BiliDanmakuIcons'
import { Icon } from '../../shared/ui/Icon'
import { formatTime } from '../../shared/lib/format'
import { isImeComposing } from '../../shared/lib/ime'
import { useBiliCulture } from '../culture/biliPreferences'
import { useActiveDanmaku } from '../culture/danmakuContext'
import { extractDanmakuHotWords, type DanmakuHotWord, type PeakDanmakuLine } from '../culture/highEnergy'
import { useDanmakuSettings } from './danmakuSettings'
import './danmaku-settings.css'

const DANMAKU_COLORS: { name: string; value: number }[] = [
  { name: '白', value: 0xffffff },
  { name: '红', value: 0xfe0302 },
  { name: '橙', value: 0xff9104 },
  { name: '黄', value: 0xffd302 },
  { name: '绿', value: 0x00cd00 },
  { name: '蓝', value: 0x00a1d6 },
  { name: '紫', value: 0xa020f0 },
  { name: '黑', value: 0x000000 },
]

const DANMAKU_MODES: { name: string; value: number }[] = [
  { name: '滚动', value: 1 },
  { name: '顶部', value: 5 },
  { name: '底部', value: 4 },
]

const DANMAKU_AREAS = [
  { name: '1/4', value: 0.25 },
  { name: '1/2', value: 0.5 },
  { name: '全屏', value: 1 },
] as const

const PANEL_WIDTH = 270
const BLOCK_WORD_SPLIT = /[\s,，]+/

const DanmakuHotWords = memo(function DanmakuHotWords({
  hotWords,
  onSeek,
}: {
  hotWords: DanmakuHotWord[]
  onSeek: ((atMs: number) => void) | null
}) {
  if (hotWords.length === 0) return null
  return (
    <div data-danmaku-hot-words className="danmaku-hot-section">
      <div className="danmaku-hot-header">
        <span className="danmaku-hot-label">热词空降</span>
        <span className="text-[11px] text-[var(--dm-secondary)]">点词跳转高能处</span>
      </div>
      <div className="danmaku-hot-list">
        {hotWords.map((entry) => (
          <button
            key={entry.word}
            type="button"
            data-hot-word-chip
            disabled={!onSeek}
            title={`空降 ${formatTime(entry.peakAtMs)}（出现 ${entry.count} 次）`}
            aria-label={`空降「${entry.word}」到 ${formatTime(entry.peakAtMs)}`}
            onClick={() => onSeek?.(entry.peakAtMs)}
            className="t press danmaku-hot-chip"
          >
            <span className="truncate">{entry.word}</span>
            <span className="num danmaku-hot-count">×{entry.count}</span>
          </button>
        ))}
      </div>
    </div>
  )
})

const DanmakuBlockWords = memo(function DanmakuBlockWords({
  blockWords,
  setBlockWords,
}: {
  blockWords: string[]
  setBlockWords: (words: string[]) => void
}) {
  if (blockWords.length === 0) return null
  return (
    <div className="mt-1.5 flex flex-wrap gap-1">
      {blockWords.map((word) => (
        <button
          key={word}
          type="button"
          aria-label={`移除屏蔽词 ${word}`}
          onClick={() => setBlockWords(blockWords.filter((item) => item !== word))}
          className="t press rounded-[3px] bg-[var(--dm-fill)] px-1.5 py-0.5 text-[11px] text-[var(--dm-secondary)] hover:bg-[var(--dm-hover)]"
        >
          {word} ×
        </button>
      ))}
    </div>
  )
})

export function danmakuSettingsAnchor(trigger: HTMLButtonElement): Anchor {
  const rect = trigger.getBoundingClientRect()
  return {
    trigger,
    left: Math.max(8, Math.min(rect.left, window.innerWidth - PANEL_WIDTH - 8)),
    top: rect.bottom + 6,
    anchorTop: rect.top,
  }
}

export const DanmakuPanel = memo(function DanmakuPanel({
  items,
  onSeek,
}: {
  items?: readonly PeakDanmakuLine[] | undefined
  onSeek?: ((atMs: number) => void) | undefined
} = {}) {
  const [anchor, setAnchor] = useState<Anchor | null>(null)
  const enabled = useDanmakuSettings((state) => state.enabled)
  const setEnabled = useDanmakuSettings((state) => state.setEnabled)

  return (
    <div className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--panel)]/75 px-1 text-[var(--text-2)]">
      <button
        type="button"
        aria-label={enabled ? '关闭弹幕' : '打开弹幕'}
        aria-pressed={enabled}
        title={enabled ? '关闭弹幕' : '打开弹幕'}
        onClick={() => setEnabled(!enabled)}
        className="t press flex h-8 items-center gap-1 rounded-full px-2 text-[13px] hover:bg-[var(--hover)] aria-pressed:text-[var(--accent-strong)]"
      >
        <BiliDanmakuSwitch on={enabled} size={18} />
        弹幕
      </button>
      <button
        type="button"
        aria-label="弹幕设置"
        aria-haspopup="dialog"
        title="弹幕设置"
        onClick={(event) => setAnchor(anchor ? null : danmakuSettingsAnchor(event.currentTarget))}
        aria-expanded={anchor !== null}
        className="t press flex h-8 w-8 items-center justify-center rounded-full hover:bg-[var(--hover)] aria-expanded:text-[var(--accent-strong)]"
      >
        <BiliDanmakuSetting size={18} />
      </button>
      <DanmakuSettingsPanel
        anchor={anchor}
        onClose={() => setAnchor(null)}
        items={items}
        onSeek={onSeek}
      />
    </div>
  )
})

export function DanmakuSettingsPanel({
  anchor,
  onClose,
  cinema = false,
  composer,
  items,
  onSeek,
}: {
  anchor: Anchor | null
  onClose: () => void
  cinema?: boolean
  composer?: { mode: number; setMode: (mode: number) => void }
  items?: readonly PeakDanmakuLine[] | undefined
  onSeek?: ((atMs: number) => void) | undefined
}) {
  if (!anchor) return null
  return (
    <DanmakuSettingsContent
      anchor={anchor}
      onClose={onClose}
      cinema={cinema}
      composer={composer}
      items={items}
      onSeek={onSeek}
    />
  )
}

function DanmakuSettingsContent({
  anchor,
  onClose,
  cinema = false,
  composer,
  items,
  onSeek,
}: {
  anchor: Anchor
  onClose: () => void
  cinema?: boolean
  composer?: { mode: number; setMode: (mode: number) => void } | undefined
  items?: readonly PeakDanmakuLine[] | undefined
  onSeek?: ((atMs: number) => void) | undefined
}) {
  const {
    opacity, size, speed, area, patch,
    blockTypes, toggleBlockType, blockWords, setBlockWords,
    mergeSame, setMergeSame, preferDanmaku, sendColor, setSendColor,
  } = useDanmakuSettings()
  const cultureEnabled = useBiliCulture((state) => state.enabled)
  const spamShield = useBiliCulture((state) => state.spamShield)
  const setSpamShield = useBiliCulture((state) => state.setSpamShield)
  const contextItems = useActiveDanmaku((state) => state.items)
  const contextOnSeek = useActiveDanmaku((state) => state.onSeek)
  const [blockDraft, setBlockDraft] = useState('')

  const effectiveItems = items ?? contextItems
  const effectiveSeek = onSeek ?? contextOnSeek
  const hotWords = useMemo(
    () => (cultureEnabled && effectiveItems.length > 0 ? extractDanmakuHotWords(effectiveItems, 5) : []),
    [cultureEnabled, effectiveItems],
  )

  const addBlockWords = (): void => {
    const words = blockDraft
      .split(BLOCK_WORD_SPLIT)
      .map((word) => word.toLowerCase())
      .filter(Boolean)
    if (words.length === 0) return
    setBlockWords([...new Set([...blockWords, ...words])])
    setBlockDraft('')
  }

  return createPortal(
    <div className="danmaku-settings-portal" data-cinema={cinema} data-watch-menu={composer ? '' : undefined}>
      <AnchoredPanel anchor={anchor} label="弹幕设置" width={PANEL_WIDTH} onClose={onClose}>
        <div className="danmaku-settings-panel">
          <div className="danmaku-settings-title">
            <span>弹幕设置</span>
            <button type="button" aria-label="关闭弹幕设置" title="关闭" onClick={() => {
              onClose()
              anchor.trigger?.focus({ preventScroll: true })
            }}>
              <Icon name="close" size={16} />
            </button>
          </div>
          <DanmakuHotWords hotWords={hotWords} onSeek={effectiveSeek} />
          <div className="text-[12px] leading-none text-[var(--dm-secondary)]">显示区域</div>
          <div role="group" aria-label="显示区域" className="mt-1.5 flex gap-1">
            {DANMAKU_AREAS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={area === option.value}
                onClick={() => patch({ area: option.value })}
                className="t press danmaku-setting-choice"
              >
                {option.name}
              </button>
            ))}
          </div>
          {(
            [
              { key: 'opacity', label: '不透明度', min: 0.2, max: 1, step: 0.1, value: opacity },
              { key: 'size', label: '字号', min: 11, max: 22, step: 1, value: size },
              { key: 'speed', label: '速度', min: 0.5, max: 2.5, step: 0.1, value: speed },
            ] as const
          ).map((row) => (
            <label key={row.key} className="block border-t border-[var(--dm-line)] pt-2">
              <span className="flex items-center justify-between text-[12px] leading-none text-[var(--dm-secondary)]">
                <span>{row.label}</span>
                <span className="num">{row.key === 'size' ? row.value : `${Math.round(row.value * 100)}%`}</span>
              </span>
              <input
                type="range"
                min={row.min}
                max={row.max}
                step={row.step}
                value={row.value}
                onChange={(event) => patch({ [row.key]: Number(event.target.value) })}
                className="bili-range mt-1 w-full"
              />
            </label>
          ))}

          <div className="border-t border-[var(--dm-line)] pt-2">
            <div className="text-[12px] leading-none text-[var(--dm-secondary)]">屏蔽类型</div>
            <div role="group" aria-label="屏蔽类型" className="mt-1.5 flex gap-1">
              {(
                [
                  { value: 'roll', name: '滚动' },
                  { value: 'top', name: '顶部' },
                  { value: 'bottom', name: '底部' },
                ] as const
              ).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={blockTypes.includes(option.value)}
                  onClick={() => toggleBlockType(option.value)}
                  className="t press danmaku-setting-choice"
                >
                  {option.name}
                </button>
              ))}
            </div>
            {[
              {
                label: '防刷屏护体',
                checked: spamShield,
                hint: '过滤纯标点、纯数字及重复单字（如 ???/111/哈哈哈）',
                toggle: () => setSpamShield(!spamShield),
              },
              { label: '合并同句', checked: mergeSame, hint: undefined, toggle: () => setMergeSame(!mergeSame) },
              ...(composer ? [
                { label: '弹幕优先', checked: preferDanmaku, hint: undefined, toggle: () => patch({ preferDanmaku: !preferDanmaku }) },
              ] : []),
            ].map((item) => (
              <button key={item.label}
                type="button"
                role="switch"
                aria-checked={item.checked}
                title={item.hint}
                onClick={item.toggle}
                className="mt-2 flex w-full items-center justify-between border-t border-[var(--dm-line)] pt-2 text-[12px] leading-none text-[var(--dm-secondary)] hover:text-[var(--dm-text)]"
              >
                {item.label}
                <span
                  className={`relative flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${
                    item.checked ? 'bg-[var(--accent-fill)]' : 'bg-[var(--dm-toggle-track)]'
                  }`}
                >
                  <span
                    className={`h-3 w-3 rounded-full transition-transform ${
                      item.checked ? 'translate-x-3 bg-[var(--accent-on-fill)]' : 'translate-x-0 bg-[var(--dm-toggle-thumb)]'
                    }`}
                  />
                </span>
              </button>
            ))}
          </div>

          <div className="border-t border-[var(--dm-line)] pt-2">
            <div className="flex items-center justify-between text-[12px] leading-none text-[var(--dm-secondary)]">
              <span>屏蔽词</span>
              {blockWords.length > 0 ? (
                <span className="num">{blockWords.length} 个</span>
              ) : null}
            </div>
            <div className="mt-1.5 flex gap-1">
              <input
                aria-label="屏蔽词"
                value={blockDraft}
                onChange={(event) => setBlockDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !isImeComposing(event)) {
                    event.preventDefault()
                    addBlockWords()
                  }
                }}
                placeholder="输入后回车"
                className="h-6 min-w-0 flex-1 rounded-[3px] border border-[var(--dm-line)] bg-[var(--dm-fill)] px-1.5 text-[12px] text-[var(--dm-text)] placeholder:text-[var(--dm-secondary)] outline-none focus:border-[var(--accent)]"
              />
              <button
                type="button"
                aria-label="添加屏蔽词"
                onClick={addBlockWords}
                className="t press h-6 rounded-[3px] bg-[var(--dm-fill)] px-2 text-[12px] text-[var(--dm-secondary)] hover:bg-[var(--dm-hover)]"
              >
                加
              </button>
            </div>
            <DanmakuBlockWords blockWords={blockWords} setBlockWords={setBlockWords} />
          </div>

          {composer ? (
            <>
              <div className="border-t border-[var(--dm-line)] pt-2">
                <div className="text-[12px] leading-none text-[var(--dm-secondary)]">弹幕颜色</div>
                <div className="mt-1.5 grid grid-cols-8 gap-1.5">
                  {DANMAKU_COLORS.map((color) => (
                    <button
                      key={color.value}
                      type="button"
                      aria-label={`弹幕颜色 ${color.name}`}
                      aria-pressed={sendColor === color.value}
                      onClick={() => setSendColor(color.value)}
                      className={`h-4 w-4 rounded-full border ${
                        sendColor === color.value ? 'border-[var(--dm-text)] ring-1 ring-[var(--dm-text)]' : 'border-[var(--dm-line)]'
                      }`}
                      style={{ background: '#' + color.value.toString(16).padStart(6, '0') }}
                    />
                  ))}
                </div>
              </div>

              <div className="border-t border-[var(--dm-line)] pt-2">
                <div className="text-[12px] leading-none text-[var(--dm-secondary)]">位置</div>
                <div role="group" aria-label="位置" className="mt-1.5 flex gap-1">
                  {DANMAKU_MODES.map((mode) => (
                    <button
                      key={mode.value}
                      type="button"
                      aria-pressed={composer.mode === mode.value}
                      onClick={() => composer.setMode(mode.value)}
                      className="t press danmaku-setting-choice"
                    >
                      {mode.name}
                    </button>
                  ))}
                </div>
              </div>
            </>
          ) : null}
        </div>
      </AnchoredPanel>
    </div>,
    document.body,
  )
}
