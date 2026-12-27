import { useCardGrid } from '../../shared/ui/useCardGrid'
import { addToWatchLater, showVideoMenu } from './videoMenu'
import { TrackByline } from './TrackByline'
import { formatCount } from '../../shared/lib/format'
import { partColor } from '../../shared/lib/biliParts'
import { FavPicker } from '../library/FavPicker'
import { useReactionStore } from '../reactions/reactionStore'
import { CardActions, type CardMenuAction } from './CardActions'
import { CardDanmaku } from './CardDanmaku'
import { TrackDirectory } from './TrackDirectory'
import type React from 'react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toastDone } from '../../app/notice'
import { useAppStore } from '../../app/appStore'
import type { Track } from '../../shared/lib/contract'
import { formatDuration } from '../../shared/lib/format'
import { thumbWide } from '../../shared/lib/thumb'
import { Icon } from '../../shared/ui/Icon'
import { usePlayerStore } from '../player/playerStore'
import './cover-shimmer.css'

const MAX_LOADED_COVERS = 800
const loadedCovers = new Set<string>()
const ABOVE_FOLD_COUNT = 4

function rememberLoadedCover(url: string): void {
  if (loadedCovers.has(url)) {
    loadedCovers.delete(url)
    loadedCovers.add(url)
    return
  }
  if (loadedCovers.size >= MAX_LOADED_COVERS) {
    const oldest = loadedCovers.values().next().value
    if (oldest !== undefined) loadedCovers.delete(oldest)
  }
  loadedCovers.add(url)
}

const GridCover = memo(function GridCover({
  cover,
  title,
  className,
  width,
  priority,
}: {
  cover: string | null
  title: string
  className: string
  width: number
  priority: boolean
}) {
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null)
  const src = cover ? (thumbWide(cover, width * 2) ?? cover) : null
  const broken = src !== null && brokenSrc === src
  const cached = src !== null && loadedCovers.has(src)

  const initCover = useCallback(
    (image: HTMLImageElement | null) => {
      if (!image || !src) return
      if (image.complete && image.naturalWidth > 0) {
        rememberLoadedCover(src)
        delete image.dataset.coverLoading
      } else if (!loadedCovers.has(src)) {
        image.dataset.coverLoading = ''
      } else {
        delete image.dataset.coverLoading
      }
    },
    [src],
  )

  if (src && !broken) {
    return (
      <img
        key={src}
        ref={initCover}
        src={src}
        alt=""
        draggable={false}
        referrerPolicy="no-referrer"
        loading={priority || cached ? 'eager' : 'lazy'}
        fetchPriority={priority ? 'high' : undefined}
        decoding="async"
        className={`${className} cover-frame object-cover`}
        onLoad={(event) => {
          rememberLoadedCover(src)
          delete event.currentTarget.dataset.coverLoading
        }}
        onError={() => {
          loadedCovers.delete(src)
          setBrokenSrc(src)
        }}
      />
    )
  }

  return (
    <img
      src="/assets/cover-fallback.jpg"
      alt=""
      draggable={false}
      aria-hidden
      decoding="async"
      data-cover-fallback
      className={`${className} cover-frame object-cover`}
      title={title}
    />
  )
})

/** 从标题里认出分辨率与音质角标。B 站自己在封面右上角标这些。 */
function coverFlags(title: string): string[] {
  const flags: string[] = []
  if (/8\s*k|4320/i.test(title)) flags.push('8K')
  else if (/4\s*k|2160/i.test(title)) flags.push('4K')
  else if (/1080/i.test(title)) flags.push('1080P')
  if (/60\s*fps|60帧/i.test(title)) flags.push('60FPS')
  if (/hdr/i.test(title)) flags.push('HDR')
  if (/hi-?res|hires/i.test(title)) flags.push('Hi-Res')
  if (/无损/.test(title)) flags.push('无损')
  if (/杜比|\(dolby\)/i.test(title)) flags.push('杜比')
  return flags.slice(0, 2)
}

/** 排行榜名次底色：1 红、2 橙、3 黄，其余半透明黑。 */
function rankTone(rank: number): string {
  if (rank === 1) return '#f25d8e'
  if (rank === 2) return '#ff8f3f'
  if (rank === 3) return '#f6c34a'
  return 'rgb(0 0 0 / 0.78)'
}

/** 搜索结果标题高亮：按字面切段，命中片段用 B 站搜索页那个粉，默认的 mark 黄底去掉。 */
function highlightTitle(title: string, needle: string | undefined): React.ReactNode {
  if (!needle) return title
  const haystack = title.toLowerCase()
  const parts: React.ReactNode[] = []
  let cursor = 0
  for (let hit = haystack.indexOf(needle); hit !== -1; hit = haystack.indexOf(needle, cursor)) {
    if (hit > cursor) parts.push(title.slice(cursor, hit))
    parts.push(
      <mark key={hit} className="bg-transparent text-[var(--accent-strong)]">
        {title.slice(hit, hit + needle.length)}
      </mark>,
    )
    cursor = hit + needle.length
  }
  if (parts.length === 0) return title
  parts.push(title.slice(cursor))
  return parts
}

type ContentGridProps = {
  tracks: Track[]
  activeKey: string | null
  playing: boolean
  /**
   * 列表还有下一页时通知外面补数据。
   *
   * 预取要深，DOM 不能跟着长：取回来的页先留在缓冲里，只把已经滚到的
   * 那一段挂出来。没有这个回调的列表（排行、每周必看等一次取完的）不传。
   */
  onNeedMore?: () => void
  /** 数据缓冲的条数。默认 1200。 */
  lookahead?: number
  /** 从视频页回来时先挂到第几条附近；窗口化以后像素位置不再等于条目位置。 */
  initialIndex?: number
  /** 排行榜：封面左上角改画名次，前三名用 B 站的红/橙/黄。 */
  ranked?: boolean
  pinnedKey?: string | undefined
  /** 额外动作（比如「从收藏夹移出」），渲染在动作行末尾。 */
  extraAction?: (track: Track) => CardMenuAction
  /** 已看进度 0~1。历史页用它画封面底部那条进度，没有就不画。 */
  progress?: (track: Track) => number | null
  /** 卡片推荐语，渲染在 UP 主下面一行。入站必刷用它，其它页面不传。 */
  note?: (track: Track) => string | null
  /** 搜索页传当前关键词，标题里命中的片段标粉；其它页面不传。 */
  highlight?: string
}

/** 首屏先挂多少张卡。 */
const RENDER_INITIAL = 240
/** 滚到已渲染末尾附近时，一次再接多少张。 */
const RENDER_CHUNK = 120
/**
 * 已取回、但还没挂到 DOM 的缓冲。
 *
 * 1200 条是二十四页：按一页 400–500ms 算，够连续下滑十秒不碰网络。
 * 之前把 180000 像素的页全部挂进 DOM，搜索一次就有一千九百多张卡、
 * 真机渲染进程 1.2GB / 100% CPU，滚一下就卡死；预取深度不变，只把渲染收窄。
 */
const RENDER_LOOKAHEAD = 1200

/** 最近的纵向滚动容器。哨兵要拿它当 root，rootMargin 才会往外扩。 */
function scrollParentOf(element: HTMLElement): Element | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node
  }
  return null
}

type CardProps = {
  track: Track
  index: number
  active: boolean
  playing: boolean
  ranked: boolean
  pinned: boolean
  ratio: number | null
  noteText: string | null
  highlightNeedle: string | undefined
  confirming: boolean
  extra: CardMenuAction | undefined
  onOpen: (track: Track) => void
  onPlay: (index: number) => void
  onCoin: (track: Track) => void
  onFav: (track: Track, faved: boolean) => void
  onLater: (track: Track) => void
  onConfirmCoin: (track: Track) => void
  onCancelCoin: () => void
}

/**
 * 一张卡片。深预取会一次挂上上千张，翻页时只有新来的这一页该重新渲染，
 * 所以它必须靠 memo 稳住：传进来的都是数值、布尔和稳定的回调。
 */
const TrackCard = memo(function TrackCard({
  track,
  index,
  active,
  playing,
  ranked,
  pinned,
  ratio,
  noteText,
  highlightNeedle,
  confirming,
  extra,
  onOpen,
  onPlay,
  onCoin,
  onFav,
  onLater,
  onConfirmCoin,
  onCancelCoin,
}: CardProps) {
  const flags = useMemo(() => coverFlags(track.title), [track.title])
  const titleContent = useMemo(
    () => highlightTitle(track.title, highlightNeedle),
    [track.title, highlightNeedle],
  )
  return (
    <article
      data-track-card
      onContextMenu={event => showVideoMenu(event, track, () => onOpen(track), () => onPlay(index))}
      data-space-pinned={pinned || undefined}
      data-key={track.key}
      data-track-title={track.title}
      data-index={index}
      className="bili-card group"
    >
      <div className="bili-card-media relative aspect-[16/10]">
        <button
          type="button"
          onClick={() => onOpen(track)}
          data-focus-id={`card:${track.key}`}
          aria-label={`观看 ${track.title}`}
          aria-describedby={pinned ? `space-pin-${track.key}` : undefined}
          /* 封面本身就是卡片：不描边，靠图片与留白分隔，鼠标悬停时整块抬升。
             之前每张封面套 1px 灰边，一屏几十张全是框线，页面读起来像表格。 */
          className="press-cover cover-shimmer relative block size-full overflow-hidden rounded-[8px]"
        >
          <GridCover
            cover={track.cover}
            title={track.title}
            width={260}
            priority={index < ABOVE_FOLD_COUNT}
            className="bili-card-cover h-full w-full"
          />
          {ranked ? (
            <span
              className="absolute left-1 top-1 flex h-6 min-w-6 items-center justify-center rounded-[4px] px-1 text-[13px] font-semibold"
              style={{ background: rankTone(index + 1), color: index < 3 ? '#0d1419' : 'white' }}
            >
              {index + 1}
            </span>
          ) : pinned ? (
            <span id={`space-pin-${track.key}`} className="absolute left-1.5 top-1.5 rounded-[4px] bg-black/75 px-1.5 py-0.5 text-[11px] font-medium leading-4 text-white">
              置顶投稿
            </span>
          ) : track.tname ? (
            /* B 站分区角标：左上角的粉色小贴纸，右下角带一道折角。
               用一个伪元素画折角，不额外塞 DOM，长列表上也只剩一层。 */
            <span
              className="bili-part-tag absolute left-0 top-0 max-w-[calc(100%-1.5rem)] truncate rounded-tl-[8px] rounded-br-[6px] px-1.5 text-[11px] leading-[17px] text-[#0d1419]"
              style={{ background: partColor(track.tname) }}
            >
              {track.tname}
            </span>
          ) : null}
          {flags.length > 0 ? (
            <span className="absolute right-1 top-1 flex gap-1">
              {flags.map((f) => (
                <span key={f} className="rounded-[2px] bg-black/65 px-1 text-[11px] leading-[15px] text-white">
                  {f}
                </span>
              ))}
            </span>
          ) : null}
          <CardDanmaku trackKey={track.key} />
          {/* B 站卡片左下角的信息：播放量与弹幕数并排（各带一枚图标），右下是时长。
              播放量放封面上、正文行只留 UP 主，信息层级和网页端一致。 */}
          {ratio !== null && ratio > 0 && ratio < 1 ? (
            <span className="absolute inset-x-0 bottom-0 h-[4px] bg-black/45">
              <span
                className="block h-full bg-[var(--accent)] shadow-[0_0_6px_color-mix(in_oklab,var(--accent)_55%,transparent)]"
                style={{ width: `${Math.round(ratio * 100)}%` }}
              />
            </span>
          ) : null}
          <span className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-1 bg-[linear-gradient(to_top,rgba(0,0,0,0.86)_0%,rgba(0,0,0,0.64)_48%,rgba(0,0,0,0.22)_76%,transparent_100%)] px-1.5 pb-1.5 pt-6 text-[12px] leading-[15px] text-white [text-shadow:0_1px_2px_rgba(0,0,0,0.85)]">
            <span className="num flex min-w-0 items-center gap-1">
              {track.views ? (
                <>
                  <Icon name="play" size={10} className="shrink-0" />
                  <span className="truncate">{formatCount(track.views)}</span>
                </>
              ) : null}
              {(track.danmaku ?? 0) > 0 ? (
                <>
                  <Icon name="danmaku" size={11} className="ml-0.5 shrink-0" />
                  <span className="truncate">{formatCount(track.danmaku!)}</span>
                </>
              ) : null}
            </span>
            <span className="num shrink-0 rounded-[2px] bg-black/75 px-1 transition-opacity group-hover:opacity-0 [text-shadow:none]">
              {formatDuration(track.duration_ms)}
            </span>
          </span>
          <span className="absolute inset-0 flex items-center justify-center bg-black/0 opacity-0 transition-opacity duration-150 group-hover:bg-black/20 group-hover:opacity-100">
            <span className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--accent-fill)] text-[var(--accent-on-fill)]">
              <Icon name="play" size={18} />
            </span>
          </span>
        </button>

        <CardActions
          track={track}
          onListen={() => onPlay(index)}
          onCoin={() => onCoin(track)}
          onFav={(isFaved) => onFav(track, isFaved)}
          onLater={() => onLater(track)}
          extraAction={extra}
        />

      </div>

      <TrackDirectory track={track} />
      <h3
        className={[
          'bili-card-title mt-2 line-clamp-2 min-h-[44px] text-[15px] font-medium leading-[22px]',
          active ? 'text-[var(--accent)]' : 'text-[var(--text-1)]',
        ].join(' ')}
        title={track.title}
      >
        <button type="button" onClick={() => onOpen(track)} className="line-clamp-2 text-left">
          {active && playing && <Icon name="headphones" size={14} className="mr-1 inline align-text-bottom" />}
          {titleContent}
        </button>
      </h3>

      <div className="mt-1 flex items-center gap-1.5 text-[13px] text-[var(--text-3)]">
        <TrackByline track={track} focusId={`author:${track.key}`} />
      </div>

      {noteText ? <p className="mt-0.5 line-clamp-1 text-[12px] text-[var(--text-3)]">{noteText}</p> : null}

      {confirming ? (
        <div className="mt-1.5 flex items-center gap-2 rounded-[4px] bg-[var(--panel-raised)] px-2 py-1 text-[12px]">
          <span className="text-[var(--text-2)]">投 1 枚硬币？不可撤销</span>
          <button
            type="button"
            aria-label="确认投 1 枚硬币"
            onClick={() => onConfirmCoin(track)}
            className="rounded-[3px] bg-[var(--accent-fill)] px-2 text-[var(--accent-on-fill)]"
          >
            投
          </button>
          <button type="button" onClick={onCancelCoin} className="text-[var(--text-3)] hover:text-[var(--text-1)]">
            取消
          </button>
        </div>
      ) : null}
    </article>
  )
})

/**
 * B 站风格的封面卡片网格。
 *
 * 视频网站的身份是「封面主导」，不是「行主导」。这里照着 B 站网页端的比例做：
 * 16:10 封面、圆角 6px、播放量压左下角、时长压右下角、标题两行、UP 主一行灰字。
 */
export function ContentGrid({ tracks, activeKey, playing, ranked, pinnedKey, extraAction, progress, note, highlight, onNeedMore, lookahead, initialIndex }: ContentGridProps) {
  const playContext = usePlayerStore((state) => state.playContext)
  const navigate = useAppStore((state) => state.navigate)
  const toggleFav = useReactionStore((state) => state.toggleFav)
  const addCoin = useReactionStore((state) => state.addCoin)
  const favToStore = useReactionStore((state) => state.favTo)

  /** 投币不可撤销，B 站硬币还是稀缺资源，所以必须二次确认。 */
  const [confirming, setConfirming] = useState<string | null>(null)
  // 收藏前先选收藏夹；未收藏 → 弹选择；已收藏 → 直接取消
  const [picking, setPicking] = useState<Track | null>(null)
  const [favBusy, setFavBusy] = useState(false)

  const gridRef = useCardGrid(190)

  /** 已经挂到 DOM 的卡片数。 */
  const [shown, setShown] = useState(() =>
    Math.min(tracks.length, Math.max(RENDER_INITIAL, (initialIndex ?? 0) + RENDER_CHUNK)),
  )
  const sentinel = useRef<HTMLDivElement | null>(null)
  /** 换了一份结果（新搜索、新分区、新 UP）就从窗口头重新开始。 */
  const didMountRef = useRef(false)
  const prevLeadRef = useRef(tracks[0]?.key ?? '')
  const tracksLengthRef = useRef(tracks.length)
  tracksLengthRef.current = tracks.length
  const leadKey = tracks[0]?.key ?? ''
  useEffect(() => {
    // 首次挂载可能带着 initialIndex，别把它收回窗口头。
    if (!didMountRef.current) {
      didMountRef.current = true
      prevLeadRef.current = leadKey
      return
    }
    if (prevLeadRef.current === leadKey) return
    prevLeadRef.current = leadKey
    setShown(Math.min(tracksLengthRef.current, RENDER_INITIAL))
  }, [leadKey])
  /** 列表被删短时窗口跟着收，别留下越界的下标。 */
  useEffect(() => {
    setShown((current) =>
      Math.min(tracks.length, Math.max(current, Math.min(tracks.length, RENDER_INITIAL))),
    )
  }, [tracks.length])

  // 缓冲不够深就继续向接口要；这里只管数据，不把新页直接挂进 DOM。
  const needMore = useRef(onNeedMore)
  needMore.current = onNeedMore
  useEffect(() => {
    if (tracks.length - shown < (lookahead ?? RENDER_LOOKAHEAD)) needMore.current?.()
  }, [tracks.length, shown, lookahead])

  // 滚到已渲染末尾前几屏时，从内存里的缓冲再接一段出来，不走网络。
  useEffect(() => {
    const mark = sentinel.current
    if (!mark || shown >= tracks.length) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        setShown((current) => Math.min(current + RENDER_CHUNK, tracks.length))
      },
      // root 必须是这层滚动容器：用视口的话，哨兵还没进容器可视区就被
      // 容器的 overflow 裁掉了，rootMargin 扩不到它。
      { root: scrollParentOf(mark), rootMargin: '2400px 0px' },
    )
    observer.observe(mark)
    return () => observer.disconnect()
  }, [shown, tracks.length])

  // 「听」是整列排队播放：回调里要拿到最新的曲目表，但又不能让回调本身每页都换新，
  // 否则 memo 的卡片会被整片作废。所以曲目表放 ref 里，回调只建一次。
  const trackKeys = useMemo(() => tracks.map((t) => t.key), [tracks])
  const keysRef = useRef<string[]>(trackKeys)
  keysRef.current = trackKeys
  const highlightNeedle = useMemo(
    () => highlight?.trim().toLowerCase() || undefined,
    [highlight],
  )
  const visibleTracks = useMemo(() => tracks.slice(0, shown), [tracks, shown])

  const onOpen = useCallback(
    (track: Track) =>
      navigate({ kind: 'watch', track }, undefined, `card:${track.key}`),
    [navigate],
  )

  const onPlay = useCallback((index: number) => void playContext(keysRef.current, index), [playContext])
  const onCoin = useCallback((track: Track) => setConfirming(track.key), [])
  const onConfirmCoin = useCallback(
    (track: Track) => {
      setConfirming(null)
      void addCoin(track, 1)
    },
    [addCoin],
  )
  const onCancelCoin = useCallback(() => setConfirming(null), [])
  const onFav = useCallback(
    (track: Track, isFaved: boolean) => {
      if (isFaved) void toggleFav(track)
      else setPicking(track)
    },
    [toggleFav],
  )

  const favReqRef = useRef(0)
  const favBusyRef = useRef(false)
  useEffect(() => () => {
    favReqRef.current += 1
    favBusyRef.current = false
  }, [])
  /** 收进选定收藏夹。folderId 为 null 表示默认夹。 */
  const favTo = async (folderId: number | null): Promise<void> => {
    const track = picking
    if (!track || favBusyRef.current) return
    favBusyRef.current = true
    const req = ++favReqRef.current
    setFavBusy(true)
    try {
      await favToStore(track, folderId)
      if (favReqRef.current !== req) return
      toastDone('已收藏', folderId === null ? '收进了默认收藏夹' : '已收进所选收藏夹')
      setPicking(null)
    } catch {
      // store 里已经提示过，这里只负责收尾
    } finally {
      if (favReqRef.current === req) {
        favBusyRef.current = false
        setFavBusy(false)
      }
    }
  }

  return (
    <>
      <h2 className="sr-only">视频列表</h2>
      <div
        ref={gridRef}
        data-shown={shown}
        className="relative grid grid-cols-2 gap-x-3 gap-y-5 pb-6 sm:gap-x-5 sm:gap-y-7 sm:grid-cols-(--card-tracks)"
      >
        {visibleTracks.map((track, index) => {
          const active = track.key === activeKey
          return (
            <TrackCard
              key={track.key}
              track={track}
              index={index}
              active={active}
              /* 只有正在播的那一张会用到 playing，别的卡传固定的 false，
                 这样播放/暂停时 memo 不会把整列上千张卡全部重渲染。 */
              playing={active && playing}
              ranked={ranked === true}
              pinned={track.key === pinnedKey}
              ratio={progress?.(track) ?? null}
              noteText={note?.(track) ?? null}
              highlightNeedle={highlightNeedle}
              confirming={confirming === track.key}
              extra={extraAction?.(track)}
              onOpen={onOpen}
              onPlay={onPlay}
              onCoin={onCoin}
              onFav={onFav}
              onLater={addToWatchLater}
              onConfirmCoin={onConfirmCoin}
              onCancelCoin={onCancelCoin}
            />
          )
        })}
        {/* 窗口的哨兵：进到可视区前两屏就把下一段缓冲接出来。 */}
        <div ref={sentinel} aria-hidden className="pointer-events-none absolute bottom-0 h-px" />
        {picking ? (
          <FavPicker open busy={favBusy} onClose={() => setPicking(null)} onPick={(folderId) => void favTo(folderId)} />
        ) : null}
      </div>
    </>
  )
}
