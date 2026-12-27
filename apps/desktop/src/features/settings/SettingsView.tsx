import { Select } from '../../shared/ui/Select'
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import * as ipc from '../../shared/lib/ipc'
import type { Health } from '../../shared/lib/ipc'
import { recentRuntimeErrors, redactErrorText } from '../../app/CrashNote'
import { toastDone, toastFailure } from '../../app/notice'
import { copyText } from '../../shared/lib/clipboard'
import { isMacOS, isTauri } from '../../shared/lib/runtime'
import { EmptyState } from '../../shared/ui/EmptyState'
import { PageTitle } from '../../shared/ui/PageTitle'
import { Icon } from '../../shared/ui/Icon'
import { ShortcutTable } from './ShortcutTable'
import { preloadOptions, usePreloadSettings, isPreloadPolicy } from '../watch/nextPagePreload'
import { MouseShortcutSettings } from './MouseShortcutSettings'
import { useAutoplay } from '../watch/autoplay'
import { useDanmakuSettings } from '../player/danmakuSettings'
import { useBiliCulture } from '../culture/biliPreferences'
import { saveThemePreference, themeOptions, useThemePreference, type ThemePreference } from '../../shared/lib/theme'

/**
 * 设置分组卡片。
 *
 * B 站的设置页是一叠带标题的白色卡片，不是一长条用发丝线切开的文字流。
 * 卡片之间留 12px，卡片自己带 8px 圆角和 B 站那条 0 2px 8px 的阴影。
 */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-[8px] border border-[var(--line)] bg-[var(--panel)] px-5 py-4 shadow-[var(--shadow-panel)]">
      <h2 className="text-[14px] font-medium text-[var(--text-1)]">{title}</h2>
      <div className="mt-3">{children}</div>
    </section>
  )
}

/** 开关行：左边一项设置，右边 B 站播放器那种 28×16 拨杆。 */
function SwitchRow({
  label,
  on,
  onChange,
  describedBy,
}: {
  label: string
  on: boolean
  onChange: (value: boolean) => void
  describedBy?: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-describedby={describedBy}
      onClick={() => onChange(!on)}
      className="t -mx-2 flex w-[calc(100%+1rem)] items-center justify-between gap-3 rounded-[6px] px-2 py-2.5 text-left focus-visible:outline-offset-[-2px]"
    >
      <span className="min-w-0 text-[13.5px] text-[var(--text-1)]">{label}</span>
      <span
        className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${
          on ? 'bg-[var(--accent-fill)]' : 'bg-[var(--ga6)]'
        }`}
      >
        <span
          className={`absolute top-0.5 h-3 w-3 rounded-full shadow-sm transition-transform ${
            on ? 'translate-x-3.5 bg-[var(--accent-on-fill)]' : 'translate-x-0.5 bg-[var(--panel)]'
          }`}
        />
      </span>
    </button>
  )
}

let themeSeq = 0

function AppearanceSettings() {
  const preference = useThemePreference((state) => state.preference)
  const cultureOn = useBiliCulture((state) => state.enabled)
  const setCultureEnabled = useBiliCulture((state) => state.setEnabled)
  const [saving, setSaving] = useState(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  async function chooseTheme(mode: ThemePreference) {
    const seq = ++themeSeq
    setSaving(true)
    try {
      const next = await ipc.themePreference(mode)
      if (themeSeq !== seq) return
      saveThemePreference(next)
    } catch (cause) {
      if (mountedRef.current && themeSeq === seq) toastFailure('保存主题', cause)
    } finally {
      if (mountedRef.current && themeSeq === seq) setSaving(false)
    }
  }

  return (
    <Section title="外观">
      <fieldset aria-label="主题" role="radiogroup" aria-busy={saving}
        className="inline-flex max-w-full gap-1 rounded-[6px] border border-[var(--line)] bg-[var(--panel-raised)] p-1">
        {themeOptions.map(({ value, label }) => {
          const checked = preference === value
          return (
            <label key={value} className="relative">
              <input className="peer sr-only" type="radio" name="theme" value={value}
                checked={checked} aria-disabled={saving}
                onChange={() => { if (!saving) void chooseTheme(value) }} />
              <span className={[
                'block cursor-pointer whitespace-nowrap rounded-[4px] px-3 py-1 text-[13px] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--focus-ring)]',
                checked
                  ? 'bg-[var(--accent-fill)] text-[var(--accent-on-fill)]'
                  : 'text-[var(--text-2)] hover:bg-[var(--hover)]',
              ].join(' ')}>
                {label}
              </span>
            </label>
          )
        })}
      </fieldset>
      <div className="mt-3 border-t border-[var(--color-hairline)] pt-1.5">
        <SwitchRow
          label="B 站风味提示与高能标识"
          on={cultureOn}
          onChange={setCultureEnabled}
          describedBy="bili-culture-hint"
        />
        <p id="bili-culture-hint" className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-3)]">
          开启首页问候、高能弹幕与空降/课代表、快捷弹幕、听歌名片及 2233 彩蛋。
        </p>
      </div>
    </Section>
  )
}

function safeFileName(raw: string): string {
  const parts = raw.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? raw
}

function buildDiagnosticsReport(health: Health | null): string {
  const errors = recentRuntimeErrors().slice(-30).map((entry) => ({
    kind: entry.kind,
    at: entry.at,
    message: redactErrorText(entry.message),
    ...(entry.source ? { source: redactErrorText(entry.source) } : {}),
    ...(entry.stack ? { stack: redactErrorText(entry.stack) } : {}),
  }))
  return JSON.stringify(
    {
      app: 'oh-bilibili',
      version: health?.version ?? 'unknown',
      platform: health?.platform ?? 'unknown',
      engine: health?.engine ?? (isTauri ? 'tauri' : 'browser-mock'),
      database_backup: Boolean(health?.database_backup),
      recent_errors: errors,
    },
    null,
    2,
  )
}

function DiagnosticsSection({ health }: { health: Health | null }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [backingUp, setBackingUp] = useState(false)
  const copyTimerRef = useRef<number | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  function handleCopyDiagnostics() {
    void copyText(buildDiagnosticsReport(health)).then((ok) => {
      if (!mountedRef.current) return
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      setCopyState(ok ? 'copied' : 'failed')
      if (ok) toastDone('已复制诊断信息', '不含 Cookie、令牌、链接或本机路径')
      else toastFailure('复制诊断信息', '剪贴板暂时不可用')
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        if (mountedRef.current) setCopyState('idle')
      }, 2000)
    })
  }

  async function handleBackup() {
    if (backingUp) return
    setBackingUp(true)
    try {
      const saved = await ipc.exportLibraryBackup()
      if (!mountedRef.current) return
      toastDone('小电视已帮你的歌单留好存档', safeFileName(saved))
    } catch (cause) {
      if (mountedRef.current) toastFailure('备份曲库数据库', cause)
    } finally {
      if (mountedRef.current) setBackingUp(false)
    }
  }

  const copyLabel =
    copyState === 'copied' ? '已复制诊断信息' : copyState === 'failed' ? '复制失败' : '复制诊断信息'
  const errorCount = recentRuntimeErrors().length

  return (
    <Section title="诊断与备份">
      {health?.database_backup ? (
        <div
          role="status"
          className="mb-3 flex items-start gap-2 rounded-[6px] border border-[var(--line)] bg-[var(--panel-raised)] px-3 py-2.5 text-[12.5px] leading-relaxed text-[var(--text-1)]"
        >
          <Icon name="alert" size={14} className="mt-[2px] shrink-0 text-[var(--warn)]" />
          <div className="min-w-0">
            <p className="font-medium">本地曲库曾从损坏状态重建</p>
            <p className="mt-0.5 text-[12px] text-[var(--text-2)]">
              损坏前的文件已保留在应用数据目录的备份文件夹中，需要排查时可复制诊断信息。
            </p>
          </div>
        </div>
      ) : null}
      <p className="num text-[12.5px] leading-relaxed text-[var(--text-2)]">
        oh-bilibili {health?.version ?? '…'} · {health?.platform ?? '…'} · 最近错误 {errorCount} 条
      </p>
      <p className="mt-1 text-[12px] leading-relaxed text-[var(--text-3)]">
        诊断信息只含版本、平台、重建标记与脱敏错误；曲库备份写入文稿目录 oh-bilibili 文件夹。
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={handleCopyDiagnostics}
          className="t press inline-flex items-center gap-1.5 rounded-[6px] border border-[var(--line)] bg-[var(--panel-raised)] px-3 py-1.5 text-[13px] text-[var(--text-1)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
        >
          <Icon name="copy" size={13} />
          {copyLabel}
        </button>
        <button
          type="button"
          disabled={backingUp}
          onClick={() => void handleBackup()}
          className="t press inline-flex items-center gap-1.5 rounded-[6px] border border-[var(--line)] bg-[var(--panel-raised)] px-3 py-1.5 text-[13px] text-[var(--text-1)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
        >
          <Icon name="download" size={13} />
          {backingUp ? '备份中…' : '备份曲库数据库'}
        </button>
      </div>
    </Section>
  )
}

/** 偏好设置。账号与个人内容在「我的」，这里只放可修改项和参考信息。 */
export function SettingsView() {
  const { policy, setPolicy } = usePreloadSettings()
  const [awake, setAwake] = useState(false)
  const awakeSeq = useRef(0)
  const [health, setHealth] = useState<Health | null>(null)
  const [healthFailed, setHealthFailed] = useState(false)
  const [healthNonce, setHealthNonce] = useState(0)
  const autoplay = useAutoplay((state) => state.enabled)
  const setAutoplay = useAutoplay((state) => state.setEnabled)
  const danmakuOn = useDanmakuSettings((state) => state.enabled)
  const setDanmakuEnabled = useDanmakuSettings((state) => state.setEnabled)

  useEffect(() => {
    if (!isMacOS) return
    const seq = ++awakeSeq.current
    void ipc.listenAwake(null)
      .then((value) => { if (awakeSeq.current === seq) setAwake(value) })
      .catch((cause) => { if (awakeSeq.current === seq) toastFailure('读取听视频设置', cause) })
    return () => {
      awakeSeq.current += 1
    }
  }, [])

  useEffect(() => {
    let alive = true
    setHealthFailed(false)
    ipc
      .health()
      .then((next) => {
        if (alive) setHealth(next)
      })
      .catch(() => {
        if (alive) setHealthFailed(true)
      })
    return () => {
      alive = false
    }
  }, [healthNonce])

  return (
    <div className="flex h-full flex-col">
      <div id="scroll-main" className="min-h-0 flex-1 overflow-y-auto px-4 pb-12 pt-2 md:px-8">
        <div className="flex max-w-[820px] flex-col gap-3 py-4">
          <PageTitle as="h1">设置</PageTitle>

          <AppearanceSettings />

          <Section title="播放">
            <div className="divide-y divide-[var(--color-hairline)]">
              <SwitchRow label="自动连播" on={autoplay} onChange={setAutoplay} />
              <label className="flex items-center justify-between gap-2 py-2.5 text-[13.5px]">
                下一 P 预加载
                <Select label="下一 P 预加载" value={policy}
                  options={Object.entries(preloadOptions).map(([value, label]) => ({ value, label }))}
                  onChange={value => { if (isPreloadPolicy(value)) setPolicy(value) }} />
              </label>
              {isMacOS && (
                <div>
                  <SwitchRow
                    label="听视频时保持 Mac 唤醒"
                    on={awake}
                    describedBy="listen-awake-hint"
                    onChange={(value) => {
                      const seq = ++awakeSeq.current
                      void ipc.listenAwake(value)
                        .then((saved) => { if (awakeSeq.current === seq) setAwake(saved) })
                        .catch((cause) => { if (awakeSeq.current === seq) toastFailure('保存听视频设置', cause) })
                    }}
                  />
                  <p id="listen-awake-hint" className="mt-1 pb-2.5 text-[12px] leading-relaxed text-[var(--text-3)]">
                    合盖听需接电源、外接显示器和键鼠。暂停后恢复正常休眠。
                  </p>
                </div>
              )}
              <SwitchRow label="弹幕" on={danmakuOn} onChange={setDanmakuEnabled} />
            </div>
          </Section>

          <Section title="快捷键">
            <ShortcutTable />
            <MouseShortcutSettings />
          </Section>

          <DiagnosticsSection health={health} />

          <Section title="关于">
            <p className="num text-[13px] text-[var(--text-2)]">
              oh-bilibili {health?.version ?? '…'} · {health?.platform ?? '…'}
            </p>
            <p className="mt-2 text-[12px] leading-relaxed text-[var(--text-3)]">
              内置下载组件 yt-dlp 随安装包以 GPL-3.0-or-later 分发，许可正文与第三方声明见随附 GPL-3.0.txt 与 yt-dlp-third-party.txt。
            </p>
            {isTauri ? null : (
              <div className="mt-4 flex items-start gap-2 text-[12px] leading-relaxed text-[var(--accent)]">
                <Icon name="info" size={13} className="mt-[2px] shrink-0" />
                当前跑在浏览器预览：音源是 30 秒假音频，登录会在约 5 秒后自动成功。
              </div>
            )}
          </Section>

          {healthFailed ? (
            <div className="py-4">
              <EmptyState
                icon="alert"
                title="外壳信息读不到"
                detail="IPC 通道可能没起来，界面其余部分仍可独立工作。"
                action={{ label: '重试', onClick: () => setHealthNonce((current) => current + 1) }}
                compact
              />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
