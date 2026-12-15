import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import * as ipc from '../../shared/lib/ipc'
import type { SleepTimer } from '../../shared/lib/contract'
import { usePlayerStore } from './playerStore'
import { toastDone, toastFailure } from '../../app/notice'
import { Icon } from '../../shared/ui/Icon'
import { AnchoredPanel, type Anchor } from '../../shared/ui/AnchoredPanel'

export const SLEEP_MINUTES = [15, 30, 60, 90]

export async function setSleepTimer(timer: SleepTimer | null): Promise<void> {
  try {
    usePlayerStore.getState().applySnapshot(await ipc.playerSleep(timer))
    if (timer?.kind === 'minutes') toastDone('睡眠定时', `将在 ${formatSleepRemaining(timer.ends_at_ms - Date.now())} 后暂停`)
    else if (timer?.kind === 'end_of_track') toastDone('睡眠定时', '播完当前视频后暂停')
    else toastDone('睡眠定时', '已取消')
  } catch (cause) {
    toastFailure('睡眠定时', cause)
  }
}

/** 剩余秒数每秒跳一次；没有定时时返回 null，组件不会因为计时器重渲染。 */
export function useSleepRemainingSeconds(): number | null {
  const endsAt = usePlayerStore((state) =>
    state.snapshot?.sleep?.kind === 'minutes' ? state.snapshot.sleep.ends_at_ms : null)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (endsAt === null) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [endsAt])
  if (endsAt === null) return null
  return Math.max(0, Math.ceil((endsAt - now) / 1000))
}

export function formatSleepRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (value: number): string => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

/** 定时生效时提示一次。观看页和播放条都可能不在，所以挂在应用根部。 */
export function useSleepTimerNotices(): void {
  const fired = usePlayerStore((state) => state.sleepFired)
  useEffect(() => {
    if (fired === 'deadline') toastDone('睡眠定时', '已暂停播放')
    else if (fired === 'end_of_track') toastDone('睡眠定时', '已播完当前视频')
  }, [fired])
}

export function SleepTimerMenu({ dark = false, onPick }: { dark?: boolean; onPick: () => void }) {
  const active = usePlayerStore((state) => state.snapshot?.sleep ?? null)
  const remaining = useSleepRemainingSeconds()
  const pick = (timer: SleepTimer | null): void => {
    onPick()
    void setSleepTimer(timer)
  }
  // ui-audit-ok: 深色档只给观看页的黑底下拉用，播放条面板走浅色档。
  const item = dark ? 'text-white/85 hover:bg-white/10' : 'text-[var(--text-1)] hover:bg-[var(--hover)]'
  // ui-audit-ok: 同上，浅色档用的是 --text-3。
  const muted = dark ? 'text-white/55' : 'text-[var(--text-3)]'
  const endSelected = active?.kind === 'end_of_track'
  return (
    <div className="flex flex-col" data-sleep-menu>
      {active?.kind === 'minutes' && remaining !== null ? (
        <div className={`px-3 pt-1 pb-1.5 text-[11px] ${muted}`}>
          <span className="num">{formatSleepRemaining(remaining * 1000)}</span> 后暂停
        </div>
      ) : null}
      {SLEEP_MINUTES.map((minutes) => (
        <button
          key={minutes}
          type="button"
          data-sleep-option={minutes}
          onClick={() => pick({ kind: 'minutes', ends_at_ms: Date.now() + minutes * 60_000 })}
          className={`t press px-3 py-1 text-left text-[12px] ${item}`}
        >
          {minutes} 分钟
        </button>
      ))}
      <button
        type="button"
        data-sleep-option="end"
        onClick={() => pick({ kind: 'end_of_track' })}
        className={`t press flex items-center justify-between px-3 py-1 text-left text-[12px] ${endSelected ? 'text-[var(--accent)]' : item}`}
      >
        <span>播完当前视频</span>
        {endSelected ? <Icon name="check" size={13} /> : null}
      </button>
      {active ? (
        <button
          type="button"
          data-sleep-option="cancel"
          onClick={() => pick(null)}
          className={`t press px-3 pt-1 pb-0.5 text-left text-[12px] ${muted} hover:text-[var(--accent)]`}
        >
          取消定时
        </button>
      ) : null}
    </div>
  )
}

/** 听歌播放条和舞台页共用的入口。面板从按钮上方展开，播放条贴着窗口底部。 */
export function SleepTimerButton({ className = '' }: { className?: string }) {
  const [anchor, setAnchor] = useState<Anchor | null>(null)
  const active = usePlayerStore((state) => state.snapshot?.sleep ?? null)
  const remaining = useSleepRemainingSeconds()
  const width = 148
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        aria-label="睡眠定时"
        title="睡眠定时"
        onClick={(event) => {
          if (anchor) {
            setAnchor(null)
            return
          }
          const rect = event.currentTarget.getBoundingClientRect()
          setAnchor({
            trigger: event.currentTarget,
            left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
            top: rect.bottom + 6,
            anchorTop: rect.top,
          })
        }}
        className={`t press flex h-8 items-center gap-1 rounded-[4px] px-1.5 ${
          active ? 'text-[var(--accent)]' : 'text-[var(--text-2)] hover:text-[var(--accent)]'
        } ${className}`}
      >
        <Icon name="moon" size={16} />
        {active?.kind === 'minutes' && remaining !== null ? (
          <span className="num text-[11px]">{formatSleepRemaining(remaining * 1000)}</span>
        ) : null}
      </button>
      {createPortal(
        <AnchoredPanel anchor={anchor} onClose={() => setAnchor(null)} label="睡眠定时" width={width}>
          <SleepTimerMenu onPick={() => setAnchor(null)} />
        </AnchoredPanel>,
        document.body,
      )}
    </>
  )
}
