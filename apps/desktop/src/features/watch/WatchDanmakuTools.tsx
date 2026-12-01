import { useShortcutLabel } from '../settings/shortcutSettings'
import { useState } from 'react'
import type { Anchor } from '../../shared/ui/AnchoredPanel'
import { BiliDanmakuSetting, BiliDanmakuSwitch } from '../../shared/ui/BiliDanmakuIcons'
import { useDanmakuSettings } from '../player/danmakuSettings'
import { DanmakuSettingsPanel, danmakuSettingsAnchor } from '../player/DanmakuPanel'

export function WatchDanmakuTools({ cinema, open, onToggle, onClose, draftMode, setDraftMode }: {
  cinema: boolean
  open: boolean
  onToggle: (button: HTMLButtonElement) => void
  onClose: () => void
  draftMode: number
  setDraftMode: (mode: number) => void
}) {
  const enabled = useDanmakuSettings((state) => state.enabled)
  const setEnabled = useDanmakuSettings((state) => state.setEnabled)
  const danmakuKey = useShortcutLabel('danmaku')
  const [anchor, setAnchor] = useState<Anchor | null>(null)

  return (
    <div className="watch-dm-tools" data-cinema={cinema}>
      <button
        type="button"
        className="watch-dm-toggle"
        aria-pressed={enabled}
        aria-label={enabled ? '关闭弹幕' : '打开弹幕'}
        title={`${enabled ? '关闭弹幕' : '打开弹幕'}（${danmakuKey}）`}
        onClick={() => setEnabled(!enabled)}
      >
        {cinema ? <BiliDanmakuSwitch size={21} on={enabled} /> : (
          <>
            弹幕
            <span className="watch-dm-indicator" aria-hidden />
          </>
        )}
      </button>
      <div className="relative" data-watch-menu>
        <button
          type="button"
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label="弹幕设置"
          title="弹幕设置"
          className="watch-dm-settings"
          onClick={(event) => {
            const trigger = event.currentTarget
            setAnchor(danmakuSettingsAnchor(trigger))
            onToggle(trigger)
          }}
        >
          <BiliDanmakuSetting size={19} />
        </button>
        {open ? (
          <DanmakuSettingsPanel
            anchor={anchor}
            onClose={onClose}
            cinema={cinema}
            composer={{ mode: draftMode, setMode: setDraftMode }}
          />
        ) : null}
      </div>
    </div>
  )
}
