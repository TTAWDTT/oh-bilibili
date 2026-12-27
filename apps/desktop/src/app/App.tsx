import {
  type ComponentType,
  Suspense,
  createElement,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { AuthModal } from '../features/auth/AuthModal'
import { NowPlayingRail } from '../features/player/NowPlayingRail'
import { StageView } from '../features/player/StageView'
import { PlayerBar } from '../features/player/PlayerBar'
import { useHasSession, useIsListening, usePlayerStore } from '../features/player/playerStore'
import { ToastHost } from '../shared/ui/ToastHost'
import { Icon } from '../shared/ui/Icon'
import { ImageViewer } from '../shared/ui/ImageViewer'
import { ContextMenu } from '../shared/ui/ContextMenu'
import type { RailTab, View } from './appStore'
import { authorIdentity, useAppStore } from './appStore'
import { Sidebar } from './Sidebar'
import { MobileTabBar } from './MobileTabBar'
import { MobileRailSheet } from './MobileRailSheet'
import { DanmakuStrip } from './DanmakuStrip'
import { CrashNote } from './CrashNote'
import { BackToTop } from '../shared/ui/BackToTop'
import { TitleBar } from './TitleBar'
import { useBootstrap } from './useBootstrap'
import { useShortcuts } from './useShortcuts'
import { useWatchCoverMotion } from './useWatchCoverMotion'
import { useSleepTimerNotices } from '../features/player/sleepTimer'
import { HomeView } from '../features/home/HomeView'
import { WatchView } from '../features/watch/WatchView'
import { DynamicView } from '../features/home/DynamicView'
import { SettingsView } from '../features/settings/SettingsView'
import { FavoritesPage } from '../features/library/HighlightsView'
import { MessagesView } from '../features/messages/MessagesView'
import { HOT_CHANNELS } from '../shared/lib/biliChannels'

const failedLazyResetters = new Set<() => void>()

function retryableLazy<M, P extends object = Record<string, never>>(
  load: () => Promise<M>,
  pick: (mod: M) => ComponentType<P>,
): ComponentType<P> {
  const create = () =>
    lazy(() => {
      try {
        return load()
          .then((mod) => ({ default: pick(mod) }))
          .catch((error: unknown) => {
            failedLazyResetters.add(reset)
            throw error
          })
      } catch (error) {
        failedLazyResetters.add(reset)
        return Promise.reject(error)
      }
    })
  let Current = create()
  const reset = (): void => {
    Current = create()
  }
  return function RetryableLazy(props: P) {
    return createElement(Current, props)
  }
}

function resetFailedLazyRoutes(): void {
  for (const reset of failedLazyResetters) reset()
  failedLazyResetters.clear()
}

const DownloadsView = retryableLazy(() => import('../features/downloads/DownloadsView'), (m) => m.DownloadsView)
const AuthorView = retryableLazy(() => import('../features/library/AuthorView'), (m) => m.AuthorView)
const HistoryView = retryableLazy(() => import('../features/library/HistoryView'), (m) => m.HistoryView)
const LibraryView = retryableLazy(() => import('../features/library/LibraryView'), (m) => m.LibraryView)
const LikedView = retryableLazy(() => import('../features/library/LikedView'), (m) => m.LikedView)
const PlaylistView = retryableLazy(() => import('../features/library/PlaylistView'), (m) => m.PlaylistView)
const SearchPanel = retryableLazy(() => import('../features/search/SearchPanel'), (m) => m.SearchPanel)
const ProfileView = retryableLazy(() => import('../features/profile/ProfileView'), (m) => m.ProfileView)
const HotHubView = retryableLazy(() => import('../features/home/HotHubView'), (m) => m.HotHubView)
const LiveView = retryableLazy(() => import('../features/home/LiveView'), (m) => m.LiveView)
const BangumiView = retryableLazy(() => import('../features/home/BangumiView'), (m) => m.BangumiView)
const WatchLaterView = retryableLazy(() => import('../features/library/WatchLaterView'), (m) => m.WatchLaterView)
const FollowingView = retryableLazy(() => import('../features/library/FollowingView'), (m) => m.FollowingView)
const SeasonFollowsView = retryableLazy(() => import('../features/seasons/SeasonFollowsView'), (m) => m.SeasonFollowsView)
const SeasonFollowDetailView = retryableLazy(() => import('../features/seasons/SeasonFollowDetailView'), (m) => m.SeasonFollowDetailView)

function OfflineStrip({ onDismiss }: { onDismiss: () => void }) {
  const navigate = useAppStore((state) => state.navigate)
  return (
    <div
      role="status"
      data-offline-banner
      className="relative z-20 flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-[var(--line)] bg-[var(--panel)] px-4 py-1.5 text-[12.5px] leading-[18px] text-[var(--text-2)]"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Icon name="alert" size={14} className="shrink-0 text-[var(--warn)]" />
        <span className="truncate">当前处于离线状态，可继续访问本地内容</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={() => navigate({ kind: 'downloads' })}
          className="t press rounded-[4px] border border-[var(--line)] bg-[var(--panel-raised)] px-2 py-0.5 text-[12px] text-[var(--text-1)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
        >
          已下载
        </button>
        <button
          type="button"
          onClick={() => navigate({ kind: 'library' })}
          className="t press rounded-[4px] border border-[var(--line)] bg-[var(--panel-raised)] px-2 py-0.5 text-[12px] text-[var(--text-1)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
        >
          曲库
        </button>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="关闭离线提示"
          title="关闭离线提示"
          className="t press flex h-6 w-6 items-center justify-center rounded-[4px] text-[var(--text-2)] hover:text-[var(--text-1)]"
        >
          <Icon name="close" size={13} />
        </button>
      </div>
    </div>
  )
}

function RouteFallback() {
  return (
    <div
      className="flex h-full min-h-0 flex-1 bg-[var(--color-ink)]"
      aria-busy="true"
      aria-label="正在加载页面"
    />
  )
}

/**
 * 当前页面的标题。
 *
 * 视觉上不显示（页面顶部的文字按设计要求尽量少），但屏幕阅读器需要它：
 * 没有 h1 的页面在标题导航里是空的，用户不知道自己在哪。
 */
function viewTitle(view: View): string {
  switch (view.kind) {
    case 'home':
      return '发现'
    case 'dynamic':
      return '动态'
    case 'messages':
      return '消息中心'
    case 'ranking':
      return '排行榜'
    case 'popular':
      return '综合热门'
    case 'precious':
      return '入站必刷'
    case 'weekly':
      return '每周必看'
    case 'live':
      return '直播'
    case 'bangumi':
      return '番剧'
    case 'library':
      return '曲库'
    case 'playlist':
      return `播放列表：${view.name}`
    case 'liked':
      return '赞过的视频'
    case 'downloads':
      return '已下载'
    case 'history':
      return '历史'
    case 'favs':
      return view.moments ? '名场面' : '收藏夹'
    case 'author':
      return `UP 主：${view.name}`
    case 'settings':
      return '设置'
    case 'profile':
      return '我的'
    case 'watch':
      return `观看：${view.track.title}`
    case 'watchLater':
      return '稍后再看'
    case 'seasonFollows':
      return '合集追更'
    case 'seasonFollow':
      return '追更的合集'
    case 'following':
      return '我关注的人'
    case 'search':
      return `搜索：${view.query}`
  }
}

function viewResetKey(view: View): string {
  switch (view.kind) {
    case 'watch':
      return `watch:${view.track.key}:${view.page ?? ''}`
    case 'author':
      return `author:${authorIdentity(view)}`
    case 'playlist':
      return `playlist:${view.id}`
    case 'search':
      return `search:${view.query}:${Boolean(view.local)}`
    case 'seasonFollow':
      return `seasonFollow:${view.id}`
    case 'favs':
      return `favs:${Boolean(view.moments)}`
    case 'messages':
      return `messages:${view.tab ?? ''}:${view.peer?.mid ?? ''}`
    default:
      return view.kind
  }
}

function CurrentView({ view }: { view: View }) {
  switch (view.kind) {
    case 'home':
      return <HomeView />
    case 'dynamic':
      return <DynamicView />
    case 'messages':
      return <MessagesView view={view} />
    case 'ranking':
    case 'popular':
    case 'precious':
    case 'weekly':
      return <HotHubView view={view} />
    case 'live':
      return <LiveView />
    case 'bangumi':
      return <BangumiView />
    case 'library':
      return <LibraryView />
    case 'playlist':
      return <PlaylistView key={view.id} id={view.id} name={view.name} />
    case 'liked':
      return <LikedView />
    case 'downloads':
      return <DownloadsView />
    case 'history':
      return <HistoryView />
    case 'favs':
      return <FavoritesPage moments={view.moments ?? false} />
    case 'author':
      return <AuthorView key={authorIdentity(view)} view={view} />
    case 'settings':
      return <SettingsView />
    case 'profile':
      return <ProfileView />
    case 'watch':
      return (
        <WatchView
          key={`${view.track.key}:${view.page ?? ''}:${view.atMs ?? ''}`}
          track={view.track}
          startPaused={view.startPaused ?? false}
          {...(view.page !== undefined ? { page: view.page } : {})}
          {...(view.atMs !== undefined ? { atMs: view.atMs } : {})}
          {...(view.audioPaused !== undefined ? { audioPaused: view.audioPaused } : {})}
        />
      )
    case 'watchLater':
      return <WatchLaterView />
    case 'seasonFollows':
      return <SeasonFollowsView />
    case 'seasonFollow':
      return <SeasonFollowDetailView key={view.id} id={view.id} />
    case 'following':
      return <FollowingView />
    case 'search':
      return <SearchPanel key={`${view.query}:${Boolean(view.local)}`} query={view.query} local={!!view.local} {...(view.tab ? { initialTab: view.tab } : {})} />
  }
}

/**
 * 返回时把焦点还给进来的那一项。
 *
 * 入口散在网格、轮播、排行、歌单行里，统一在入口元素上标 `data-focus-key`，
 * 由这里按记录恢复；搜索面板开着时交给它自己处理。
 */
function FocusRestore() {
  const view = useAppStore((state) => state.view)
  useEffect(() => {
    const focus = useAppStore.getState().returnFocus
    if (!focus) return
    // 历史页自己按行恢复焦点（空态、删除相邻行都归它管），这里不插手。
    if (focus.kind === 'history' && focus.id !== 'player-stage') return
    let tries = 0
    let timer: number | null = null
    const fixes: number[] = []
    let cleaned = false
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      if (timer !== null) window.clearTimeout(timer)
      for (const id of fixes) window.clearTimeout(id)
      fixes.length = 0
      window.removeEventListener('wheel', onUserAction)
      window.removeEventListener('pointerdown', onUserAction, true)
      window.removeEventListener('keydown', onUserAction, true)
      window.removeEventListener('touchstart', onUserAction)
    }
    /** 用户一动就停：返回后的自动校正不能跟人抢滚动。 */
    const onUserAction = (): void => {
      cleanup()
      const app = useAppStore.getState()
      if (app.returnFocus === focus) app.clearReturnFocus()
    }
    window.addEventListener('wheel', onUserAction, { passive: true })
    window.addEventListener('pointerdown', onUserAction, true)
    window.addEventListener('keydown', onUserAction, true)
    window.addEventListener('touchstart', onUserAction, { passive: true })
    const visible = (element: HTMLElement): boolean =>
      element.isConnected && element.getClientRects().length > 0
    const find = (): HTMLElement | null =>
      [...document.querySelectorAll<HTMLElement>(`[data-focus-id="${CSS.escape(focus.id)}"]`)].find(visible) ?? null
    /** 列表可能在聚焦后才完成布局：滚到能看见，不改变页面其他位置。 */
    const ensureVisible = (target: HTMLElement): void => {
      const box = target.closest<HTMLElement>('#scroll-main')
      if (!box) return
      const rect = target.getBoundingClientRect()
      const area = box.getBoundingClientRect()
      const offset = focus.scrollerOffset
      if (offset !== undefined && offset < area.height && offset + rect.height > 0) {
        box.scrollTop += rect.top - area.top - offset
      } else if (rect.bottom <= area.top || rect.top >= area.bottom) {
        target.scrollIntoView({ block: 'nearest' })
      }
    }
    let candidate: HTMLElement | null = null
    let since = 0
    const run = (): void => {
      const app = useAppStore.getState()
      if (app.view.kind !== focus.kind) return
      const target = find()
      if (!target) {
        // 目标一直不出现（窗口化未渲染、入口已不在）就放弃，不要永远轮询。
        if (tries >= 30) {
          app.clearReturnFocus()
          cleanup()
          return
        }
        tries += 1
        timer = window.setTimeout(run, 100)
        return
      }
      // 同一个目标稳定出现 150ms 才算数：续播卡加载完会把同一曲目从推荐流里换走。
      if (target !== candidate) {
        candidate = target
        since = Date.now()
        timer = window.setTimeout(run, 100)
        return
      }
      if (Date.now() - since < 150) {
        timer = window.setTimeout(run, 100)
        return
      }
      app.clearReturnFocus()
      target.focus({ preventScroll: true })
      ensureVisible(target)
      fixes.push(window.setTimeout(() => ensureVisible(target), 250))
      fixes.push(window.setTimeout(() => {
        ensureVisible(target)
        cleanup()
      }, 700))
    }
    run()
    return cleanup
  }, [view])
  return null
}

export default function App() {
  useBootstrap()
  useShortcuts()
  useWatchCoverMotion()
  useSleepTimerNotices()
  const view = useAppStore((state) => state.view)
  const rail = useAppStore((state) => state.rail)
  const setRail = useAppStore((state) => state.setRail)
  // 只有进系统全屏才藏标题栏。网页全屏要留着它：自定义标题栏里带着
  // 关闭与最小化按钮，藏掉窗口就没法关了。
  const osFullscreen = useAppStore((state) => state.osFullscreen)
  const cinema = useAppStore((state) => state.cinema)
  const track = usePlayerStore((state) => state.snapshot?.track ?? null)
  const queued = usePlayerStore((state) => state.queue?.items.length ?? 0)
  const clearUndo = usePlayerStore((state) => state.clearUndo)
  const [offline, setOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false)
  const [offlineDismissed, setOfflineDismissed] = useState(false)

  useEffect(() => {
    const onOffline = (): void => {
      setOffline(true)
      setOfflineDismissed(false)
    }
    const onOnline = (): void => {
      setOffline(false)
      setOfflineDismissed(false)
    }
    window.addEventListener('offline', onOffline)
    window.addEventListener('online', onOnline)
    return () => {
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('online', onOnline)
    }
  }, [])

  const handleCrashGoHome = useCallback((): void => {
    const app = useAppStore.getState()
    app.setCinema(false)
    app.setOsFullscreen(false)
    app.navigate({ kind: 'home' })
  }, [])

  // 右栏是「听」才需要的东西（歌词与队列）。
  // 判据不能只是「有曲目或队列」：队列会在启动时恢复，于是刷视频、看视频时
  // 右侧一直挂着一栏歌词，像在放一首根本不存在的歌。
  const listening = useIsListening()
  const hasSession = useHasSession()
  const hasContent = listening && (hasSession || clearUndo !== null) && (track !== null || queued > 0 || clearUndo !== null)
  const railOpen = view.kind !== 'watch' && hasContent && rail !== null
  const [narrowRail, setNarrowRail] = useState(() => window.matchMedia('(max-width: 1279px)').matches)
  const desktopRailAllowed = !narrowRail && view.kind !== 'watch'
  const desktopRail = desktopRailAllowed && railOpen ? rail : null
  const [retainedRail, setRetainedRail] = useState<RailTab | null>(null)
  const desktopTab = desktopRailAllowed ? desktopRail ?? retainedRail : null

  useLayoutEffect(() => {
    if (desktopRail) {
      setRetainedRail(desktopRail)
      return
    }
    if (!retainedRail) return
    if (!desktopRailAllowed || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setRetainedRail(null)
      return
    }
    const timer = window.setTimeout(() => setRetainedRail(null), 250)
    return () => window.clearTimeout(timer)
  }, [desktopRail, desktopRailAllowed, retainedRail])
  const trackKey = track?.key ?? null
  // 观看页也保留左栏：要跳去别的主页面时从同一侧展开，不必先退出去。
  // 想给视频多留宽度就把它收成窄栏，偏好沿用到下一次。
  const showSidebar = !(view.kind === 'watch' && (cinema || osFullscreen))
  // 右栏与全屏弹幕都只属于「听」的页面：它说的是一条正在播放的音轨，
  // 挂在发现、排行、历史这些页面上既不相关，也会白白吃掉正文宽度。
  const musicView = ['library', 'playlist', 'liked', 'downloads'].includes(view.kind)
  const pageKey = HOT_CHANNELS.some((channel) => channel.view === view.kind) ? 'hot' : view.kind

  useEffect(() => {
    if (!trackKey || !musicView) return
    // 窄屏的右栏是一整张全屏面板，跟着每首歌自动弹出来会盖住正在看的页面；
    // 宽屏才把歌词栏拉回来，窄屏留给迷你播放条上的歌词/队列按钮。
    if (!window.matchMedia('(min-width: 1280px)').matches) return
    if (useAppStore.getState().rail === null) setRail('lyrics')
  }, [trackKey, musicView, setRail])

  // 离开「听」的页面时收起右栏；手动打开仍然有效，只是不会被自动带过去。
  const previousKind = useRef(view.kind)
  useEffect(() => {
    if (previousKind.current === view.kind) return
    previousKind.current = view.kind
    if (!musicView) setRail(null)
  }, [view.kind, musicView, setRail])

  // 从宽窗口拖到窄窗口时，桌面的右栏会变成盖住整页的面板；跨过断点就收起，
  // 需要时再点播放条上的歌词/队列按钮打开。
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 1279px)')
    const onChange = (event: MediaQueryListEvent): void => {
      setNarrowRail(event.matches)
      if (event.matches) setRail(null)
    }
    narrow.addEventListener('change', onChange)
    return () => narrow.removeEventListener('change', onChange)
  }, [setRail])

  return (
    <div className="relative flex h-full flex-col overflow-hidden text-[var(--text-1)]"
      style={{ background: 'var(--color-ink)' }}>
      <FocusRestore />
      {/* 键盘用户跳过导航直达内容；不聚焦时不可见 */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-[4px] focus:bg-[var(--accent-fill)] focus:px-3 focus:py-1.5 focus:text-[13px] focus:text-[var(--accent-on-fill)]"
      >
        跳到主要内容
      </a>
      {osFullscreen ? null : <TitleBar />}
      {!osFullscreen && offline && !offlineDismissed ? (
        <OfflineStrip onDismiss={() => setOfflineDismissed(true)} />
      ) : null}

      <div className="relative z-10 flex min-h-0 flex-1">
        <div className="bili-workspace flex min-w-0 flex-1 overflow-clip">
          {showSidebar ? <Sidebar /> : null}
          {/*
           * 页面区域自己铺底：观看页不挂侧栏，主区会从 0 起画。
           * WebKit 会把卸掉侧栏的那块合成层留到下一次重绘，透明背景下
           * 就成了一条点不动的「幽灵侧栏」，直到窗口 resize 才消失。
           */}
          <main
            id="main-content"
            tabIndex={-1}
            className="relative isolate block min-w-0 flex-1 overflow-hidden bg-[var(--color-ink)] outline-none"
          >
            {/* 必须是 flex 列：多数视图根节点用 min-h-0 flex-1 overflow-y-auto，
                  父级不是 flex 时 flex-1 不生效、高度变成 auto，页面就滚不动了。 */}
            <div key={pageKey} className="bili-page flex h-full flex-col">
              {view.kind !== 'home' && view.kind !== 'settings' && (
                <h1 className="sr-only" aria-hidden={view.kind === 'watch' && !cinema ? true : undefined}>
                  {viewTitle(view)}
                </h1>
              )}
              <CrashNote
                resetKey={viewResetKey(view)}
                onRetry={resetFailedLazyRoutes}
                onGoHome={handleCrashGoHome}
              >
                <Suspense fallback={<RouteFallback />}>
                  <CurrentView view={view} />
                </Suspense>
              </CrashNote>
            </div>
            {musicView && listening ? <DanmakuStrip /> : null}
          </main>
        </div>
        <div
          className="rail-slot hidden xl:block"
          data-open={desktopRail !== null}
          inert={!desktopRail}
          aria-hidden={!desktopRail}
          onTransitionEnd={(event) => {
            if (!desktopRail && event.target === event.currentTarget && event.propertyName === 'width') {
              setRetainedRail(null)
            }
          }}
        >
          {desktopTab ? <NowPlayingRail tab={desktopTab} active={desktopRail !== null} /> : null}
        </div>
      </div>

      {view.kind === 'watch' && (cinema || osFullscreen) ? null : <BackToTop targetId="scroll-main" />}
      <PlayerBar />
      {/* 影院与系统全屏是沉浸态：底部主导航收起，退出后回到原标签。 */}
      {view.kind === 'watch' && (cinema || osFullscreen) ? null : <MobileTabBar />}
      {railOpen && narrowRail ? <MobileRailSheet tab={rail} /> : null}
      <StageView />
      <ToastHost />
      <ImageViewer />
      <ContextMenu />
      <AuthModal />
    </div>
  )
}
