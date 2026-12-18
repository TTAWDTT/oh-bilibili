import { useEffect, useRef, useState } from 'react'
import { showContextMenu } from '../../shared/ui/ContextMenu'
import { copyText } from '../../shared/lib/clipboard'
import { toastDone, toastFailure } from '../../app/notice'
import { useAppStore } from '../../app/appStore'
import * as ipc from '../../shared/lib/ipc'
import type { Comment } from '../../shared/lib/contract'
import { formatRelative } from '../../shared/lib/format'
import { Avatar } from '../../shared/ui/Avatar'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { LevelBadge } from '../../shared/ui/LevelBadge'
import { Modal } from '../../shared/ui/Modal'
import { CommentMedalBadge, CommentText, type SeekTime } from './CommentRichText'

/** 对话页大小，与后端 `reply/dialog/cursor` 的 `size` 参数一致。 */
export const DIALOG_PAGE_SIZE = 20

/** 对话里的一条。比列表里的评论少一排操作，只保留作者、等级、粉丝牌和正文。 */
function DialogRow({
  c,
  ownerMid,
  onPhoto,
  onSeek,
  onAuthorHover,
  onAuthorHide,
}: {
  c: Comment
  ownerMid: number | null
  onPhoto?: ((pictures: string[], index: number) => void) | undefined
  onSeek?: SeekTime | undefined
  onAuthorHover?: ((c: Comment, el: HTMLElement) => void) | undefined
  onAuthorHide?: (() => void) | undefined
}) {
  return (
    <li tabIndex={-1} className="flex items-start gap-2" onContextMenu={event =>
      showContextMenu(event, [{
        label: '复制评论',
        run: () => {
          void copyText(c.text).then((ok) => {
            if (ok) toastDone('已复制评论')
            else toastFailure('复制评论', { class: 'internal', message: '剪贴板不可用' })
          })
        },
      }])}>
      <span className="mt-0.5 shrink-0">
        <Avatar src={c.avatar} alt={c.author} size={24} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          {c.medal ? <CommentMedalBadge medal={c.medal} /> : null}
          {c.mid > 0 ? (
            <button
              type="button"
              onClick={() => useAppStore.getState().navigate({ kind: 'author', name: c.author, mid: c.mid })}
              onMouseEnter={(event) => onAuthorHover?.(c, event.currentTarget)}
              onMouseLeave={onAuthorHide}
              onFocus={(event) => onAuthorHover?.(c, event.currentTarget)}
              onBlur={onAuthorHide}
              title={`看 ${c.author} 的空间`}
              className="t min-w-0 truncate text-left text-[12px] text-[var(--text-2)] hover:text-[var(--accent)]"
            >
              {c.author}
            </button>
          ) : (
            <span className="truncate text-[12px] text-[var(--text-2)]">{c.author}</span>
          )}
          {c.level > 0 ? <LevelBadge level={c.level} /> : null}
          {c.vip ? (
            <span className="shrink-0 rounded-[2px] bg-[var(--accent-soft)] px-1 text-[10px] leading-[15px] text-[var(--accent-strong)]">
              大会员
            </span>
          ) : null}
          {ownerMid !== null && c.mid === ownerMid ? (
            <span className="shrink-0 rounded-[2px] bg-[var(--accent-soft)] px-1 text-[10px] leading-[15px] text-[var(--accent)]">
              UP主
            </span>
          ) : null}
          <span className="num ml-auto shrink-0 text-[11px] text-[var(--text-3)]">{formatRelative(c.at)}</span>
          {c.location ? (
            <span className="num hidden shrink-0 text-[11px] text-[var(--text-3)] sm:inline">
              {c.location}
            </span>
          ) : null}
        </div>
        <p className="selectable mt-0.5 whitespace-pre-wrap break-words text-[13px] leading-[1.5] text-[var(--text-1)]">
          <CommentText
            text={c.text}
            emotes={c.emotes}
            mentions={c.mentions}
            onSeek={onSeek}
          />
        </p>
        {c.pictures?.length ? (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {c.pictures.slice(0, 9).map((src, index) => (
              <button
                key={`${src}-${index}`}
                type="button"
                onClick={() => onPhoto?.(c.pictures, index)}
                className="h-16 w-16 overflow-hidden rounded-[4px] bg-[var(--panel-alt)]"
                aria-label={`查看第 ${index + 1} 张对话图片`}
              >
                <img
                  src={src}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  className="h-full w-full object-cover"
                />
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </li>
  )
}

/** 查看对话：`dialog/cursor` 按一条对话分支翻页，和楼中楼列表是两支接口。 */
export function CommentDialogModal({
  open,
  trackKey,
  ownerMid,
  root,
  anchor,
  onClose,
  onPhoto,
  onSeek,
  onAuthorHover,
  onAuthorHide,
}: {
  open: boolean
  trackKey: string
  ownerMid: number | null
  root: string
  anchor: string
  onClose: () => void
  onPhoto?: ((pictures: string[], index: number) => void) | undefined
  onSeek?: SeekTime | undefined
  onAuthorHover?: ((c: Comment, el: HTMLElement) => void) | undefined
  onAuthorHide?: (() => void) | undefined
}) {
  const [items, setItems] = useState<Comment[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const loadingRef = useRef(false)
  const seqRef = useRef(0)

  const load = async (next: string | null): Promise<void> => {
    if (loadingRef.current) return
    const seq = ++seqRef.current
    loadingRef.current = true
    setLoading(true)
    setError(false)
    try {
      const page = await ipc.watchDialog(trackKey, root, anchor, next)
      if (seq !== seqRef.current) return
      setItems((prev) => {
        const base = next === null ? [] : prev
        const seen = new Set(base.map((item) => item.id))
        const added = page.items.filter((item) => {
          if (seen.has(item.id)) return false
          seen.add(item.id)
          return true
        })
        return next === null ? added : [...base, ...added]
      })
      setCursor(page.next)
      // B 站会在这条对话已经说完时照样给一个 next_offset，下一页是空的。
      // 满一页才认为可能还有下一页。
      setHasMore(page.has_more && page.items.length >= DIALOG_PAGE_SIZE)
    } catch {
      if (seq !== seqRef.current) return
      setError(true)
    } finally {
      if (seq === seqRef.current) {
        loadingRef.current = false
        setLoading(false)
      }
    }
  }

  useEffect(() => {
    if (!open) return
    seqRef.current += 1
    loadingRef.current = false
    setItems([])
    setCursor(null)
    setHasMore(false)
    setError(false)
    void load(null)
    return () => {
      seqRef.current += 1
      loadingRef.current = false
    }
    // load 依赖的参数都在这里，open 一变就重新取第一页。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, trackKey, root, anchor])

  return (
    <Modal open={open} title="对话" description={null} onClose={onClose} width="max-w-[560px]">
      <ul className="max-h-[58vh] space-y-3 overflow-y-auto pr-1">
        {items.map((c) => (
          <DialogRow
            key={c.id}
            c={c}
            ownerMid={ownerMid}
            onPhoto={onPhoto}
            onSeek={onSeek}
            onAuthorHover={onAuthorHover}
            onAuthorHide={onAuthorHide}
          />
        ))}
      </ul>
      {loading ? (
        <div className="mt-3">
          <BiliLoader compact label="正在取对话…" />
        </div>
      ) : null}
      {error ? (
        <div className="mt-3 text-[12px] text-[var(--text-3)]">
          <button
            type="button"
            onClick={() => void load(cursor)}
            className="t press text-[var(--accent)] hover:underline"
          >
            对话没取到，重试
          </button>
        </div>
      ) : null}
      {hasMore && !loading && !error ? (
        <button
          type="button"
          onClick={() => void load(cursor)}
          className="t press mt-3 text-[12px] text-[var(--accent)] hover:underline"
        >
          展开更多
        </button>
      ) : null}
      {!loading && items.length === 0 && !error ? (
        <p className="py-4 text-center text-[12px] text-[var(--text-3)]">这条对话没有更多内容。</p>
      ) : null}
    </Modal>
  )
}
