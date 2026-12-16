import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { useAppStore } from '../../app/appStore'
import * as ipc from '../../shared/lib/ipc'
import type { Track, WatchView as WatchData } from '../../shared/lib/contract'
import { subscribeEvents } from '../../shared/lib/events'
import { toWireError } from '../../shared/lib/errors'
import { toDanmakuItems } from '../player/DanmakuField'
import type { DanmakuItem } from '../player/DanmakuField'
import { useReactionStore } from '../reactions/reactionStore'
import { toastDone, toastWarn } from '../../app/notice'
import { Icon } from '../../shared/ui/Icon'
import { CommentsPanel } from './CommentsPanel'
import { takeWatchScroll } from './watchScroll'
import {
  advanceWatchSession,
  currentWatchSession,
  endWatchSession,
  followingWatchTracks,
  peekWatchSessionNext,
  skipWatchSession,
} from './watchSession'
import { useAutoplay } from './autoplay'
import { reportActionError } from '../../shared/lib/actionError'
import { ChapterList } from './ChapterList'
import { DanmakuList } from './DanmakuList'
import { OwnerCard } from './OwnerCard'
import { PageList } from './PageList'
import { RelatedAside } from './RelatedAside'
import { SeasonList } from './SeasonList'
import { BookmarkList } from './BookmarkList'
import { RecentPositions } from './RecentPositions'
import { type RecentPosition, readRecentPositions, rememberRecentPosition } from './recentPositionStore'
import { useVideoNoteStore } from './videoNoteStore'
import { readPlayhead } from '../../shared/lib/playhead'
import { formatTime } from '../../shared/lib/format'
import { timeMarkLabel } from '../../shared/ui/TimeMark'
import { NoteReader } from './NoteReader'
import type { CommentNote } from './NoteReader'
import { rememberPageCount } from '../tracks/pageSpineLabel'
import { rememberSeason } from '../tracks/seasonMark'
import { WatchStats, WatchInfo } from './WatchInfo'
import { WatchPoster } from './WatchPoster'
import { WatchPlayer, type NextUp } from './WatchPlayer'
import { setBookmarkHandler, setWatchFavHandler, setWatchPartSwitching, setWatchSeekHandler } from './watchActions'
import { FavPicker } from '../library/FavPicker'
import { withLocalEchoes } from '../player/danmakuMerge'
import { usePlayerStore } from '../player/playerStore'
import { Modal } from '../../shared/ui/Modal'

const EMPTY_DANMAKU: DanmakuItem[] = []

/** 中窄窗选集入口上的一行字：分 P 用 P 序号，合集用集序。 */
function directoryTitle(data: WatchData, current: number): string {
  if (data.pages.length > 1) return `选集 · P${current}/${data.pages.length}`
  const season = data.season
  if (!season) return '书签'
  const index = season.episodes.findIndex((episode) => episode.current)
  return `选集 · ${index >= 0 ? index + 1 : current}/${season.episodes.length}`
}

/**
 * 观看页。只负责取数与拼装：播放器、信息区、评论区、右栏各是一块。
 *
 * 声音只有一个发声者，就是音频引擎；画面跟着引擎的时钟走。
 * 清单与分片都走本机代理，前端拿不到任何远端地址。
 */
export function WatchView({
  track,
  page: startPage,
  atMs,
  audioPaused,
  startPaused = false,
}: {
  track: Track
  audioPaused?: boolean
  startPaused?: boolean
  /** 从弹幕引文进来时直接落在这一分 P。 */
  page?: number
  /** 同一次跳转还要落到这条弹幕的时刻。 */
  atMs?: number
}) {
  const returnAfterListening = useAppStore((s) => s.returnAfterListening)
  const replace = useAppStore((s) => s.replace)
  const cinema = useAppStore((s) => s.cinema)
  const osFullscreen = useAppStore((s) => s.osFullscreen)
  const [wideRail, setWideRail] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 1280px)').matches
      : true,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(min-width: 1280px)')
    const sync = (): void => {
      setWideRail(query.matches)
      if (query.matches) setPickingPage(false)
    }
    sync()
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [])
  const osFullscreenRef = useRef(osFullscreen)
  osFullscreenRef.current = osFullscreen
  const fullscreenSynced = useRef(false)
  const fullscreenSeq = useRef(0)
  const confirmedOsFullscreen = useRef(false)
  const osFullscreenEnteredAt = useRef(osFullscreen ? Date.now() : 0)
  useEffect(() => {
    // 首次挂载不要把用户自己开的窗口全屏关掉。
    if (!fullscreenSynced.current) {
      fullscreenSynced.current = true
      return
    }
    fullscreenSeq.current += 1
    confirmedOsFullscreen.current = false
    if (osFullscreen) osFullscreenEnteredAt.current = Date.now()
    try {
      void getCurrentWindow().setFullscreen(osFullscreen).catch(() => {})
    } catch {
      // 浏览器预览里没有 Tauri 窗口。
    }
  }, [osFullscreen])

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined
    try {
      const appWindow = getCurrentWindow()
      const verifyFullscreen = (allowExit: boolean): void => {
        const seq = fullscreenSeq.current
        void appWindow.isFullscreen().then((full) => {
          if (disposed || fullscreenSeq.current !== seq) return
          if (full) {
            confirmedOsFullscreen.current = true
            return
          }
          if (!allowExit) return
          if (!confirmedOsFullscreen.current && Date.now() - osFullscreenEnteredAt.current < 1200) return
          const app = useAppStore.getState()
          if (app.osFullscreen) {
            app.setOsFullscreen(false)
            app.setCinema(false)
          }
        }).catch(() => {})
      }
      if (useAppStore.getState().osFullscreen) verifyFullscreen(false)
      void appWindow.onResized(() => {
        if (disposed || !useAppStore.getState().osFullscreen) return
        verifyFullscreen(true)
      }).then((stop) => {
        if (disposed) stop()
        else unlisten = stop
      }).catch(() => {})
    } catch {
      // 浏览器预览里没有 Tauri 窗口。
    }
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  useEffect(() => {
    return () => {
      const app = useAppStore.getState()
      const stayingWatch = app.view.kind === 'watch'
      const shouldExitOs = osFullscreenRef.current && (!stayingWatch || !app.osFullscreen)
      if (!stayingWatch) {
        app.setCinema(false)
        app.setOsFullscreen(false)
      }
      if (!shouldExitOs) return
      try {
        void getCurrentWindow().setFullscreen(false).catch(() => {})
      } catch {
        // 浏览器预览里没有 Tauri 窗口。
      }
    }
  }, [])
  const [data, setData] = useState<WatchData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const watchSessionId = useRef('')
  const [listenPending, setListenPending] = useState(false)
  const listening = useRef(false)
  const highlightRef = useRef<(() => void) | null>(null)
  const [partDanmaku, setPartDanmaku] = useState<{ part: string; items: DanmakuItem[] } | null>(null)
  const [related, setRelated] = useState<Track[]>([])
  const refresh = useReactionStore((st) => st.refresh)
  // 点赞与收藏的计数偏移放在这里：画面上的三连和下方信息区是同一份状态，
  // 各算一份就会出现「上面点了、下面的数字没动」。
  const [likeBeforeChange, setLikeBeforeChange] = useState<boolean | null>(null)
  const [favDelta, setFavDelta] = useState(0)
  const [coinDelta, setCoinDelta] = useState(0)
  const [fansDelta, setFansDelta] = useState(0)
  // 三连庆祝的场次：自增一次播一遍，0 表示还没播过。
  const [burst, setBurst] = useState(0)
  const tripleBusy = useRef(false)
  const coins = useReactionStore((st) => st.coins[track.key] ?? 0)
  const liked = useReactionStore((st) => st.liked[track.key] ?? false)
  const likeDelta = Number(liked) - Number(likeBeforeChange ?? liked)
  const faved = useReactionStore((st) => st.faved[track.key] ?? false)
  const [page, setPage] = useState(startPage)
  /** 中窄窗的选集面板。宽窗用右栏目录，影院用播放器自带的选集。 */
  const [pickingPage, setPickingPage] = useState(false)
  const [pickingRecent, setPickingRecent] = useState(false)
  const [recentPositions, setRecentPositions] = useState<RecentPosition[]>([])
  // 同一条 BV 换 key 重挂载时，旧页面的离开点在卸载清理里才写入，所以要等挂载后再读。
  useEffect(() => {
    setRecentPositions(readRecentPositions(track.key))
  }, [track.key])
  /** 分 P 数变了或数据损坏时，超出范围的旧记录既不显示入口也不进面板。 */
  const recentVisible = recentPositions.filter((position) => position.page <= (data?.pages.length ?? 0))
  const pageTriggerRef = useRef<HTMLButtonElement | null>(null)
  const pickingPageRef = useRef(false)
  useEffect(() => {
    if (pickingPage) {
      pickingPageRef.current = true
      return
    }
    if (!pickingPageRef.current) return
    pickingPageRef.current = false
    // 弹窗自己会把焦点还给打开前的元素；鼠标点按钮时那个元素可能不是按钮，
    // 所以这里显式还给选集入口。
    pageTriggerRef.current?.focus()
  }, [pickingPage])
  /** 下一次取清单时要告诉引擎从这个 P 的哪个位置起播。 */
  const [pendingResume, setPendingResume] = useState({
    at: atMs,
    paused: audioPaused ?? startPaused,
    source: audioPaused !== undefined ? 'audio' : atMs === undefined ? 'history' : 'marker',
    backupLine: false,
  })
  const pageLoading = useRef(false)
  const switchingPart = data !== null && pageLoading.current
    && pendingResume.source !== 'recovery' && pendingResume.source !== 'audio-recovery'
  useLayoutEffect(() => {
    setWatchPartSwitching(switchingPart)
    return () => setWatchPartSwitching(false)
  }, [switchingPart])
  // 换 P 后播放器在页面顶部，显式回顶，别依赖数据重载把滚动容器撑矮这种副作用。
  useEffect(() => {
    if (page === undefined) return
    document.getElementById('scroll-main')?.scrollTo({ top: 0 })
  }, [page])

  // 从合作成员空间返回同一个 BV 时，回到离开前的阅读位置（只恢复一次）。
  useEffect(() => {
    if (!data) return
    const top = takeWatchScroll(track.key)
    if (top !== null) document.getElementById('scroll-main')?.scrollTo({ top })
  }, [data, track.key])

  /** 换 P 是另一条播放位置：先存走这一 P 的进度，再取下一 P 自己的。 */
  const changePage = (no: number, resumeAtMs?: number, commentPaused?: boolean): void => {
    if (data) saveRecentPosition(data.current_page, Math.round(readPlayhead()))
    setResume(null)
    setSeekSignal(null)
    pageLoading.current = true
    setPendingResume({ at: resumeAtMs, paused: commentPaused ?? false, backupLine: false, source: commentPaused === undefined ? 'history' : 'comment' })
    setPage(no)
  }
  const [watchNote, setWatchNote] = useState<CommentNote | null>(null)
  const openNote = (note: CommentNote): void => {
    setWatchNote(note)
    requestAnimationFrame(() => {
      const reader = Array.from(document.querySelectorAll<HTMLElement>('[data-watch-note]'))
        .find((el) => el.getClientRects().length > 0)
      reader?.focus({ preventScroll: true })
      reader?.scrollIntoView({ block: 'nearest' })
    })
  }
  const backToComment = (): void => {
    if (!watchNote) return
    const id = watchNote.id
    setWatchNote(null)
    requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(id)}"]`)
      row?.scrollIntoView({ block: 'center' })
      row?.focus({ preventScroll: true })
    })
  }
  const seekToPart = (ms: number, pageNo?: number): boolean => {
    const current = data?.current_page ?? 1
    if (pageNo !== undefined && (pageNo !== current || pageLoading.current)) {
      const phase = usePlayerStore.getState().snapshot?.phase
      // 清单可以早于音轨就绪。此时 loading 仍沿用本次换 P 的播放意图。
      const paused = pageLoading.current || phase === 'loading'
        ? pendingResume.paused
        : phase === 'paused' || phase === 'stopped'
      changePage(pageNo, ms, paused)
      return true
    }
    return seekTo(ms)
  }
  const openTimeMark = (ms: number, pageNo?: number): void => {
    if (!seekToPart(ms, pageNo)) return
    const part = (data?.pages.length ?? 0) > 1 ? pageNo ?? data?.current_page : undefined
    toastDone(`前往 ${timeMarkLabel(ms, part)}`)
  }
  /** 上一次取清单的视频；同一条视频换 P 时保留旧画面，别闪一下黑屏。 */
  const lastTrackRef = useRef<string | null>(null)
  const [nonce, setNonce] = useState(0)
  /** 当前在看人数。取不到就不显示，不猜。 */
  const [online, setOnline] = useState<number | null>(null)
  /** 这条视频有哪些字幕轨；空表示没有字幕，播放器就不放「字幕」按钮。 */
  const [subTracks, setSubTracks] = useState<ipc.SubtitleTrack[]>([])
  /** UP 主设的章节。 */
  const [metaChapters, setMetaChapters] = useState<{ at_ms: number; title: string }[]>([])
  /** 外部（章节/总结/简介）点时间戳时发一次定位请求，由播放器统一改声音与画面。 */
  const [seekSignal, setSeekSignal] = useState<{ at: number; nonce: number } | null>(null)
  const seekTo = (ms: number): boolean => {
    if (pageLoading.current) return false
    setResume(null)
    setSeekSignal((previous) => ({ at: ms, nonce: (previous?.nonce ?? 0) + 1 }))
    return true
  }
  const seekRecent = (at: number, pageNo: number): void => {
    setPickingRecent(false)
    seekToPart(at, pageNo)
  }
  const saveRecentPosition = (page: number, at: number): void => {
    if (!data || usePlayerStore.getState().snapshot?.track?.key !== track.key) return
    if (pageLoading.current) return
    if (usePlayerStore.getState().snapshot?.phase === 'ended') return
    setRecentPositions(rememberRecentPosition(
      track.key,
      page,
      at,
      Date.now(),
      data.duration_ms,
      data.pages.length,
    ))
  }
  const playerPhase = usePlayerStore((state) => state.snapshot?.phase)
  const previousPhase = useRef(playerPhase)
  useEffect(() => {
    if (previousPhase.current === 'playing' && playerPhase === 'paused' && data) {
      saveRecentPosition(data.current_page, Math.round(readPlayhead()))
    }
    previousPhase.current = playerPhase
  }, [playerPhase, track.key, data])
  const dataRef = useRef(data)
  dataRef.current = data
  const recentSaveRef = useRef(saveRecentPosition)
  recentSaveRef.current = saveRecentPosition
  /** 上次看到的位置，带 key：换片瞬间旧值不能落进新视频。 */
  const [resume, setResume] = useState<{ key: string; at: number } | null>(null)
  /** UP 主名片与关注状态。右栏和窄屏的行都用同一份，两处不会各说各话。 */
  const [card, setCard] = useState<ipc.AuthorCard | null>(null)
  const [followed, setFollowed] = useState<boolean | null>(null)
  /** 收藏要先选收藏夹，和 B 站网页版、列表卡片的行为一致。 */
  const [pickingFav, setPickingFav] = useState(false)
  const [favBusy, setFavBusy] = useState(false)
  const favToStore = useReactionStore((st) => st.favTo)

  // 标题行要用到「N 人在看」，所以这一条请求放在页面级：它和标题一起在播放器上方。
  useEffect(() => {
    const cid = data?.pages.find((p) => p.no === data.current_page)?.cid
    if (!cid) return
    let cancelled = false
    setOnline(null)
    setSubTracks([])
    setMetaChapters([])
    void ipc
      .watchMeta(track.key, cid)
      .then((meta) => {
        if (cancelled) return
        setOnline(meta.online)
        setSubTracks(meta.subtitles)
        setMetaChapters(meta.chapters)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [track.key, data])

  useEffect(() => {
    setLikeBeforeChange(null)
    setFavDelta(0)
    setCoinDelta(0)
    setBurst(0)
  }, [track.key])

  const pagePos = Object.fromEntries((data?.page_progress ?? []).map((part) => [part.page, part.position_ms]))

  const mid = data?.owner_mid ?? null
  const midRef = useRef(mid)
  midRef.current = mid
  const mountedRef = useRef(true)
  const followBusy = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    followBusy.current = false
    setCard(null)
    setFollowed(null)
    setFansDelta(0)
    if (!mid) return
    void ipc
      .authorCard(mid)
      .then((next) => {
        if (!cancelled) setCard(next)
      })
      .catch(() => {})
    void ipc
      .relationFollowed(mid)
      .then((on) => {
        if (!cancelled) setFollowed(on)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [mid])

  const toggleFollow = (): void => {
    if (!mid || followBusy.current) return
    const targetMid = mid
    const next = followed !== true
    followBusy.current = true
    void ipc
      .followSet(targetMid, next)
      .then(() => {
        if (!mountedRef.current || midRef.current !== targetMid) return
        setFollowed(next)
        setFansDelta((n) => n + (next ? 1 : -1))
        toastDone(next ? '已关注' : '已取消关注')
      })
      .catch((cause) => {
        if (!mountedRef.current || midRef.current !== targetMid) return
        reportActionError(next ? '关注' : '取消关注', cause)
      })
      .finally(() => {
        if (mountedRef.current && midRef.current === targetMid) followBusy.current = false
      })
  }

  const like = (): void => {
    const st = useReactionStore.getState()
    setLikeBeforeChange((previous) => previous ?? st.liked[track.key] ?? false)
    void st.toggleLike(track)
  }

  const coin = (count: number, alsoLike: boolean): void => {
    if (tripleBusy.current) return
    if (alsoLike) {
      const before = useReactionStore.getState().liked[track.key] ?? false
      setLikeBeforeChange((previous) => previous ?? before)
    }
    void useReactionStore
      .getState()
      .addCoin(track, count, alsoLike)
      .then((ok) => {
        if (!ok) return
        setCoinDelta((n) => n + count)
        toastDone('投币成功', alsoLike ? '同时点了个赞' : null)
      })
  }

  const triple = async (): Promise<void> => {
    if (tripleBusy.current) return
    const st = useReactionStore.getState()
    const needLike = !st.hasConfirmedLike(track.key)
    const needFav = !st.faved[track.key]
    const coinCount = 2 - (st.coins[track.key] ?? 0)
    if (!needLike && !needFav && coinCount === 0) {
      toastDone('已经三连过了')
      return
    }

    tripleBusy.current = true
    if (needLike) setLikeBeforeChange((previous) => previous ?? false)
    if (coinCount > 0) setCoinDelta((n) => n + coinCount)
    if (needFav) setFavDelta((n) => n + 1)
    setBurst((n) => n + 1)
    const operations = [
      { label: '点赞', result: needLike ? st.setLike(track.key, true, 'triple') : true },
      {
        label: '投币',
        result: coinCount > 0 ? st.addCoin(track, coinCount, false, 'triple').then((ok) => {
          if (!ok) setCoinDelta((n) => n - coinCount)
          return ok
        }) : true,
      },
      {
        label: '收藏',
        result: needFav ? st.toggleFav(track, 'triple').then((ok) => {
          if (ok !== true) setFavDelta((n) => n - 1)
          return ok
        }) : true,
      },
    ]
    const results = await Promise.allSettled(operations.map(({ result }) => result))
    tripleBusy.current = false
    const failed: string[] = []
    const done: string[] = []
    operations.forEach(({ label }, index) => {
      const result = results[index]
      if (result?.status === 'fulfilled' && result.value === true) done.push(label)
      else failed.push(label)
    })
    if (failed.length) {
      toastWarn(
        `未确认：${failed.join('、')}`,
        done.length > 0 ? `已确认：${done.join('、')}` : '这次没有动作确认成功',
      )
    } else {
      toastDone('一键三连', '点赞、投币、收藏都已确认')
    }
  }

  const fav = (): void => {
    const before = useReactionStore.getState().faved[track.key] ?? false
    void useReactionStore
      .getState()
      .toggleFav(track)
      .then((next) => {
        if (next !== null && next !== before) setFavDelta((n) => n + (next ? 1 : -1))
      })
  }

  /** 已收藏是取消，未收藏才弹收藏夹。 */
  const openFav = (): void => {
    if (tripleBusy.current) return
    if (faved) {
      fav()
      return
    }
    setPickingFav(true)
  }
  useEffect(() => {
    setWatchSeekHandler(seekToPart)
    return () => setWatchSeekHandler(null)
  })
  // 按 E 等于点收藏：走同一条路，需要选收藏夹时照样弹窗。
  const openFavRef = useRef(openFav)
  openFavRef.current = openFav
  useEffect(() => {
    setWatchFavHandler(() => openFavRef.current())
    return () => setWatchFavHandler(null)
  }, [])

  const favTo = async (folderId: number | null): Promise<void> => {
    setFavBusy(true)
    try {
      await favToStore(track, folderId)
      setFavDelta((n) => n + 1)
      toastDone('已收藏', folderId === null ? '收进了默认收藏夹' : '已收进所选收藏夹')
      setPickingFav(false)
    } catch {
      // store 里已经提示过，这里只负责收尾
    } finally {
      setFavBusy(false)
    }
  }

  const currentPageNo = data?.current_page ?? page ?? 1
  const addBookmark = (): void => {
    if (!data || pageLoading.current) return
    const at = Math.round(readPlayhead())
    if (useVideoNoteStore.getState().append(track.key, at, currentPageNo, data.pages.length)) {
      toastDone('已记下当前时间', formatTime(at))
    } else {
      toastWarn('记下书签失败', '本地存储不可用')
    }
  }
  useLayoutEffect(() => {
    setBookmarkHandler(addBookmark)
    return () => setBookmarkHandler(null)
  })
  const danmakuCid = data?.pages.find((entry) => entry.no === currentPageNo)?.cid
  const watchingPart = useRef<string | null>(null)
  const part = danmakuCid === undefined ? null : `${track.key}/${danmakuCid}`
  const danmaku = partDanmaku?.part === part ? partDanmaku.items : EMPTY_DANMAKU
  useLayoutEffect(() => {
    watchingPart.current = part
    return () => { watchingPart.current = null }
  }, [part])
  const chapters = metaChapters.map((chapter) => ({ at: chapter.at_ms, title: chapter.title }))
  const pageIndex = data?.pages.findIndex((entry) => entry.no === currentPageNo) ?? -1
  const hasDirectory = data !== null
  const hasPageDirectory = data !== null && (data.pages.length > 1 || data.season !== null)
  const directoryLabel = data?.season && data.pages.length > 1 ? '本视频分 P' : '分集'
  const nextPage = pageIndex >= 0 ? data?.pages[pageIndex + 1] ?? null : null
  const session = currentWatchSession(track.key)
  const sessionNext = session ? peekWatchSessionNext(track.key) : null
  // 连续观看按启动时的片单前进，合集里的其他稿件不属于这份片单。
  const seasonEpisodes = data?.season?.episodes ?? []
  const seasonIndex = seasonEpisodes.findIndex((ep) => ep.key === track.key)
  const nextSeasonEp = !session && seasonIndex >= 0 ? seasonEpisodes[seasonIndex + 1] ?? null : null
  const nextUp: NextUp | null = nextPage
    ? {
        title: nextPage.title || `第 ${nextPage.no} P`,
        owner: track.artist,
        cover: track.cover,
        views: null,
        durationMs: nextPage.duration_ms,
        page: nextPage.no,
      }
    : nextSeasonEp
      ? {
          title: nextSeasonEp.title,
          owner: data?.owner ?? track.artist,
          cover: nextSeasonEp.cover,
          views: nextSeasonEp.views ?? null,
          durationMs: nextSeasonEp.duration_ms || null,
          page: null,
        }
      : session
        ? sessionNext
          ? {
              title: sessionNext.title,
              owner: sessionNext.artist,
              cover: sessionNext.cover,
              views: sessionNext.views ?? null,
              durationMs: sessionNext.duration_ms,
              page: null,
            }
          : null
      : related[0]
      ? {
          title: related[0].title,
          owner: related[0].artist,
          cover: related[0].cover,
          views: related[0].views ?? null,
          durationMs: related[0].duration_ms,
          page: null,
        }
      : null
  const playNext = (): void => {
    if (nextPage) {
      changePage(nextPage.no)
      return
    }
    if (nextSeasonEp) {
      replace({
        kind: 'watch',
        track: {
          key: nextSeasonEp.key,
          title: nextSeasonEp.title,
          artist: '',
          duration_ms: nextSeasonEp.duration_ms || null,
          cover: nextSeasonEp.cover,
          views: nextSeasonEp.views,
        },
      })
      return
    }
    if (session) {
      const next = advanceWatchSession(track.key)
      if (next) replace({ kind: 'watch', track: next })
      return
    }
    const nextRelated = related[0]
    if (nextRelated) replace({ kind: 'watch', track: nextRelated })
  }

  useEffect(() => {
    const id = crypto.getRandomValues(new Uint32Array(4)).join('-')
    watchSessionId.current = id
    return () => {
      watchSessionId.current = ''
      const current = dataRef.current
      if (current) {
        recentSaveRef.current(current.current_page, Math.round(readPlayhead()))
      }
      if (useAppStore.getState().view.kind !== 'watch') {
        const snapshot = usePlayerStore.getState().snapshot
        if (snapshot?.mode === 'watch') {
          useAppStore.setState({ lastWatchPaused: snapshot.phase === 'paused' || snapshot.phase === 'stopped' })
        }
      }
      void ipc.closeWatch(track.key, id).catch(() => {})
    }
  }, [track.key])

  // 取清单与档位
  useEffect(() => {
    const controller = new AbortController()
    // 同一条视频换 P 时保留旧清单：播放器先停在旧画面上，
    // 新清单到了再换流，避免中间闪一块黑骨架。换视频仍然清空。
    const sameTrack = lastTrackRef.current === track.key
    lastTrackRef.current = track.key
    if (!sameTrack) setData(null)
    setError(null)
    void (async () => {
      try {
        const next = await ipc.watchOpen(track.key, page, pendingResume.at, {
          signal: controller.signal,
          session: watchSessionId.current,
          paused: pendingResume.paused,
          continueAudio: pendingResume.source === 'audio' || pendingResume.source === 'audio-recovery',
          backupLine: pendingResume.backupLine,
          refreshMedia: pendingResume.source === 'recovery' || pendingResume.source === 'audio-recovery',
          preserveListenQueue: currentWatchSession(track.key) !== null
            || useAppStore.getState().history.at(-1)?.view.kind === 'watchLater',
        })
        if (!controller.signal.aborted) {
          setResume({ key: track.key, at: next.resume_ms })
          // 详情里带完整合集目录时记到本地：列表页的书脊靠它，
          // 不必为每个卡片额外请求一次详情。
          rememberPageCount(track.key, next.pages.length)
          rememberSeason(next.season, track.key)
          pageLoading.current = false
          setData(next)
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          pageLoading.current = false
          setError(toWireError(e).message)
        }
      }
    })()
    return () => controller.abort()
  }, [track.key, page, pendingResume, nonce])

  useEffect(() => {
    let cancelled = false
    let unsubscribe: (() => void) | undefined
    void subscribeEvents((event) => {
      if (event.type !== 'watch_audio_recovered' || event.key !== track.key
        || dataRef.current?.current_page !== event.page || pageLoading.current) return
      pageLoading.current = true
      setPage(event.page)
      setPendingResume({
        at: event.position_ms,
        paused: false,
        source: 'audio-recovery',
        backupLine: event.backup_line,
      })
    }).then((stop) => {
      if (cancelled) stop()
      else unsubscribe = stop
    })
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [track.key])

  /**
   * 片单上下文只在本次观看里有效：换到片单外的视频、或离开观看页就收掉。
   * 分 P 重挂载后仍是同一条视频，不会被误清。
   */
  const [sessionTick, setSessionTick] = useState(0)
  useEffect(() => {
    if (!currentWatchSession(track.key)) endWatchSession()
  }, [track.key, sessionTick])
  useEffect(() => {
    return () => {
      if (useAppStore.getState().view.kind !== 'watch') endWatchSession()
    }
  }, [])

  const skipThis = (): void => {
    const next = skipWatchSession(track.key)
    if (next) {
      replace({ kind: 'watch', track: next })
      return
    }
    endWatchSession()
    setSessionTick((n) => n + 1)
  }

  // 取弹幕。时间轴跟引擎时钟走，画面只是它的跟随者。
  // 多 P 视频的弹幕按 P 分开，cid 没到之前先不拉，免得先闪一屏 P1 的弹幕。
  useEffect(() => {
    if (!part || !danmakuCid) return
    setPartDanmaku({ part, items: [] })
    let cancelled = false
    void ipc
      .danmakuColored(track.key, danmakuCid)
      .then((list) => {
        if (cancelled || watchingPart.current !== part) return
        const server = toDanmakuItems(list)
        setPartDanmaku((previous) => {
          if (previous?.part !== part || previous.items.length === 0) return { part, items: server }
          return { part, items: withLocalEchoes(server, previous.items).sort((a, b) => a.at - b.at) }
        })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [track.key, danmakuCid, part])

  // 打开就把这条视频的真实点赞/收藏/投币状态拉回来，
  // 否则按钮看起来永远是未点过的。
  useEffect(() => {
    // 用 refresh 而不是 hydrate：hydrate 会跳过查过的 key，而详情页
    // 打开时必须显示服务端真实状态，不能吃缓存。
    void refresh([track.key]).catch(() => {
      // 未登录时拉不到，保持未点亮即可
    })
  }, [track.key, refresh])

  // 相关推荐。右栏只在「听」时出现，所以观看页要有自己的一份，
  // 否则看视频时完全没有相关推荐可点。
  useEffect(() => {
    let cancelled = false
    setRelated([])
    void ipc
      .related(track.key)
      .then((list) => {
        if (!cancelled) setRelated(list)
      })
      .catch(() => {
        if (!cancelled) setRelated([])
      })
    return () => {
      cancelled = true
    }
  }, [track.key])

  const listen = async (current: WatchData): Promise<void> => {
    if (listening.current || pageLoading.current) return
    const snapshot = usePlayerStore.getState().snapshot
    const at = snapshot?.phase === 'ended' && snapshot.track?.key === track.key
      ? 0 : Math.round(readPlayhead())
    const view = useAppStore.getState().view
    const id = watchSessionId.current
    listening.current = true
    setListenPending(true)
    saveRecentPosition(current.current_page, at)
    const following = followingWatchTracks(track.key, seasonEpisodes, current.owner)
    try {
      await ipc.setMode('listen', at, track.key, { following, autoplay: useAutoplay.getState().enabled })
      void usePlayerStore.getState().refreshQueue()
      if (watchSessionId.current === id && useAppStore.getState().view === view) returnAfterListening()
    } catch (cause) {
      reportActionError('听视频', cause)
    } finally {
      listening.current = false
      setListenPending(false)
    }
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-[var(--panel)]">
      <FavPicker open={pickingFav} busy={favBusy} onClose={() => setPickingFav(false)} onPick={(folderId) => void favTo(folderId)} />
      <Modal
        open={pickingPage && data !== null}
        title={data?.season || (data?.pages.length ?? 0) > 1 ? '选集' : '书签'}
        description={null}
        onClose={() => setPickingPage(false)}
        width="max-w-lg"
      >
        {data ? (
          <>
            {data.pages.length > 1 ? (
              <PageList
                bare
                title={directoryLabel}
                pages={data.pages}
                current={currentPageNo}
                onPage={(no) => {
                  setPickingPage(false)
                  changePage(no)
                }}
                progress={pagePos}
              />
            ) : null}
            {data.season ? <SeasonList bare season={data.season} owner={data.owner} followKey={track.key} /> : null}
            <BookmarkList
              onCapture={() => { setPickingPage(false); highlightRef.current?.() }}
              bare
              hideTitle={data.pages.length === 1 && !data.season}
              track={track}
              currentPage={currentPageNo}
              pageCount={data.pages.length}
              onAdd={addBookmark}
              addDisabled={pageLoading.current}
              onSeek={(at) => {
                setPickingPage(false)
                openTimeMark(at)
              }}
            />
          </>
        ) : null}
      </Modal>
      <Modal
        open={pickingRecent && data !== null}
        title="回到上次"
        description={null}
        onClose={() => setPickingRecent(false)}
        width="max-w-lg"
      >
        {data ? (
          <RecentPositions
            track={track}
            positions={recentVisible}
            pageCount={data.pages.length}
            onSeek={seekRecent}
          />
        ) : null}
      </Modal>
      {/* 返回在顶栏（TitleBar），不在画面上：浮在视频角上会挡住画面内容。 */}
      {/* 左画面右推荐的布局：视频客户端的信息骨架，音乐播放器那套单列竖排不适用。 */}
      <div className="flex min-h-0 flex-1 flex-col xl:flex-row">
        {/* 整页一起滚：播放器、信息、评论是一条纵向流。
            之前把评论塞进「播放器之后剩下的高度」，一屏不够高时评论区直接被压成 0。 */}
        <div
          data-scroll-root
          /* 回到顶部按钮按 id 找容器：观看页是最长的一页，少了这个 id 按钮永远不出现。 */
          id="scroll-main"
          className={
            cinema ? 'min-h-0 flex-1 overflow-hidden' : 'min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] px-4 pt-4 md:px-6'
          }
        >
          {/* B 站网页端把标题压在画面之上：先知道在放什么，再决定看不看。 */}
          {!cinema && session ? (
            <div
              data-watch-session
              className="mb-2 flex min-w-0 items-center gap-2 text-[12.5px] leading-[18px] text-[var(--text-2)]"
            >
              <span className="num shrink-0">
                {session.label} {session.index + 1}/{session.items.length}
              </span>
              <span className="min-w-0 flex-1 truncate text-[var(--text-3)]">
                {sessionNext ? `下一条《${sessionNext.title}》` : '最后一条'}
              </span>
              <button
                type="button"
                onClick={() => {
                  endWatchSession()
                  setSessionTick((n) => n + 1)
                }}
                className="t shrink-0 text-[var(--text-3)] hover:text-[var(--text-1)]"
              >
                退出片单
              </button>
            </div>
          ) : null}
          {!cinema && (
            <header className="watch-head">
              <h1 className="selectable text-[19px] leading-snug font-semibold md:text-[21px] text-[var(--text-1)]" title={track.title}>{track.title}</h1>
              {data ? (
                <WatchStats
                  track={track}
                  data={data}
                  currentPage={currentPageNo}
                  listenDisabled={listenPending || pageLoading.current}
                  onListen={() => void listen(data)}
                />
              ) : <div className="watch-head-stats" aria-hidden />}
            </header>
          )}
          {data ? (
            <div className={`relative ${cinema ? 'h-full' : 'watch-inline-player'}`}>
              <div inert={switchingPart} className={cinema ? 'h-full' : undefined}>
                <WatchPlayer
                  highlightRef={highlightRef}
                  track={track}
                  data={data}
                  online={online}
                  danmaku={danmaku}
                  subtitleTracks={subTracks}
                  onDanmakuSent={(item) => {
                    if (!part || pageLoading.current || watchingPart.current !== part) return
                    setPartDanmaku((previous) => ({
                      part,
                      items: [...(previous?.part === part ? previous.items : EMPTY_DANMAKU), item],
                    }))
                  }}
                  switchingPart={switchingPart}
                  liked={liked}
                  faved={faved}
                  onLike={like}
                  onFav={openFav}
                  onCoin={() => coin(1, true)}
                  coins={coins}
                  onReplay={() => {
                    void usePlayerStore.getState().replay()
                  }}
                  nextUp={nextUp}
                  onNext={playNext}
                  seekSignal={seekSignal}
                  currentPage={currentPageNo}
                  onPage={changePage}
                  resumeAt={pageLoading.current || resume?.key !== track.key ? null : resume.at}
                  commentSeek={pendingResume.source !== 'history'}
                  recovering={(pendingResume.source === 'recovery' || pendingResume.source === 'audio-recovery') && pageLoading.current
                    ? pendingResume.backupLine === data.on_backup ? '正在重新加载' : '正在切换线路'
                    : null}
                  onRecover={(backupLine, at, paused) => {
                    if (pageLoading.current) return
                    pageLoading.current = true
                    setPage(data.current_page)
                    setPendingResume({ at, paused, source: 'recovery', backupLine })
                  }}
                  chapters={chapters}
                />
              </div>
              {switchingPart && (
                <div className="absolute inset-x-0 top-4 z-30 flex justify-center">
                  <span role="status" className="rounded bg-black/75 px-2 py-1 text-[13px] text-white">正在切换到 P{page}</span>
                </div>
              )}
            </div>
          ) : (
            <div data-watch-loading-frame data-watch-cinema={cinema} className={cinema ? 'relative flex h-full items-center justify-center bg-black text-white' : 'relative flex aspect-video w-full shrink-0 items-center justify-center bg-black text-white'}>
              {!error && <WatchPoster cover={track.cover} />}
              {cinema ? (
                <button
                  type="button"
                  onClick={() => {
                    useAppStore.getState().setCinema(false)
                    useAppStore.getState().setOsFullscreen(false)
                  }}
                  className="absolute right-4 top-3 rounded-md bg-white/15 px-2.5 py-1.5 text-[12px]"
                >
                  {osFullscreen ? '退出全屏' : '退出网页全屏'}
                </button>
              ) : null}
              {!error && <span role="status" className="relative rounded bg-black/65 px-2 py-1 text-[13px]">正在打开视频…</span>}
            </div>
          )}
          {!cinema && !wideRail && data && hasDirectory ? (
            <div className="border-b border-hairline">
              {recentVisible.length > 0 ? (
                <button
                  type="button"
                  aria-haspopup="dialog"
                  aria-expanded={pickingRecent}
                  onClick={() => setPickingRecent(true)}
                  className="t press mr-3 mb-2 block ml-auto rounded-[4px] border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                >
                  回到上次
                </button>
              ) : null}
              <button
                ref={pageTriggerRef}
                type="button"
                aria-haspopup="dialog"
                aria-expanded={pickingPage}
                onClick={() => setPickingPage(true)}
                className="t press flex w-full items-center gap-2 px-3 py-2.5 text-left text-[13px] text-[var(--text-2)] hover:text-[var(--text-1)]"
              >
                <Icon name="queue" size={14} className="shrink-0 text-[var(--text-3)]" />
                <span className="min-w-0 flex-1 truncate">{directoryTitle(data, currentPageNo)}</span>
                <Icon name="chevronRight" size={13} className="shrink-0 rotate-90 text-[var(--text-3)]" />
              </button>
            </div>
          ) : null}
          {error ? (
            <div role="alert" className={cinema
              ? 'absolute inset-x-4 top-1/2 z-30 mx-auto flex max-w-md -translate-y-1/2 items-center gap-3 rounded-md bg-black/85 px-4 py-3 text-[13px] text-white'
              : 'flex items-center gap-3 border-b border-hairline px-3 py-2 text-[12px] text-[var(--text-3)]'
            }>
              <span className="min-w-0 flex-1">这条视频没打开：{error}</span>
              <button
                type="button"
                onClick={() => {
                  if (data) pageLoading.current = true
                  setNonce((n) => n + 1)
                }}
                className="t shrink-0 text-[var(--accent)]"
              >
                重试
              </button>
              {session ? (
                <button
                  type="button"
                  onClick={skipThis}
                  className={
                    cinema
                      ? 't shrink-0 text-white/75 hover:text-white' // ui-audit-ok
                      : 't shrink-0 text-[var(--text-3)] hover:text-[var(--text-1)]'
                  }
                >
                  跳过
                </button>
              ) : null}
            </div>
          ) : null}
          {!cinema && data ? (
            <WatchInfo
              track={track}
              data={data}
              currentPage={currentPageNo}
              likeDelta={likeDelta}
              favDelta={favDelta}
              coinDelta={coinDelta}
              onCoin={coin}
              onLike={like}
              onFav={openFav}
              onTriple={triple}
              burst={burst}
              onSeek={seekTo}
              onSeekPage={openTimeMark}
              ownerRow={
                !wideRail ? (
                  <div>
                    <OwnerCard
                      data={data}
                      card={card}
                      followed={followed}
                      fansDelta={fansDelta}
                      onFollow={toggleFollow}
                      inline
                    />
                  </div>
                ) : null
              }
            />
          ) : null}
          {!cinema && !wideRail && danmaku.length > 0 ? (
            <div className="border-t border-hairline">
              <DanmakuList items={danmaku} onSeek={seekTo} />
            </div>
          ) : null}
          {!cinema && !wideRail && data ? (
            <div className="border-t border-hairline">
              <ChapterList
                desc={data.desc}
                chapters={chapters}
                onSeek={openTimeMark}
                title={hasPageDirectory ? '本集章节' : '章节'}
              />
            </div>
          ) : null}
          {/* 右栏在窄屏收起，推荐改到评论区上方，否则手机上看完这条就没有下一个可点。 */}
          {!cinema && !wideRail ? (
            <div data-watch-inline className="border-t border-hairline">
              <RelatedAside items={related} inline />
            </div>
          ) : null}
          <div hidden={cinema || osFullscreen} className="border-t border-hairline">
            <CommentsPanel
              shown={!cinema && !osFullscreen}
              trackKey={track.key}
              ownerMid={data?.owner_mid ?? null}
              pages={data?.pages ?? []}
              onSeek={openTimeMark}
              note={watchNote}
              onNote={openNote}
              onBackToComment={backToComment}
              flow
            />
          </div>
        </div>

        {!cinema && wideRail ? (
          <aside
            data-watch-rail
            className="min-h-0 w-[var(--rail-w)] shrink-0 overflow-y-auto border-l border-hairline"
          >
            {/* 正在读的笔记贴在最上面：宽窗读评论时它一直留在右栏，
                不用跟着评论区滚走（#263）。 */}
            {watchNote ? (
              <NoteReader
                key={watchNote.id}
                note={watchNote}
                pages={data?.pages ?? []}
                onSeek={openTimeMark}
                onBack={backToComment}
              />
            ) : null}
            {/* 目录贴住视频顶边：连续看教程时先找「在放哪一集」，再关心别的。 */}
            {data && data.pages.length > 1 ? (
              <PageList
                title={directoryLabel}
                pages={data.pages}
                current={currentPageNo}
                onPage={changePage}
                progress={pagePos}
              />
            ) : null}
            {data?.season ? <SeasonList season={data.season} owner={data.owner} followKey={track.key} /> : null}
            {data ? (
              <OwnerCard
                data={data}
                card={card}
                followed={followed}
                fansDelta={fansDelta}
                onFollow={toggleFollow}
              />
            ) : null}
            <DanmakuList items={danmaku} onSeek={seekTo} />
            {data ? (
              <ChapterList
                desc={data.desc}
                chapters={chapters}
                onSeek={openTimeMark}
                title={hasPageDirectory ? '本集章节' : '章节'}
              />
            ) : null}
            {data ? (
              <BookmarkList
                onCapture={() => highlightRef.current?.()}
                track={track}
                currentPage={currentPageNo}
                pageCount={data.pages.length}
                onAdd={addBookmark}
                addDisabled={pageLoading.current}
                onSeek={openTimeMark}
              />
            ) : null}
            {data && recentVisible.length > 0 ? (
              <button
                type="button"
                aria-haspopup="dialog"
                aria-expanded={pickingRecent}
                onClick={() => setPickingRecent(true)}
                className="t press mx-2 mb-2 rounded-[4px] border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                回到上次
              </button>
            ) : null}
            <RelatedAside items={related} />
          </aside>
        ) : null}
      </div>
    </div>
  )
}
