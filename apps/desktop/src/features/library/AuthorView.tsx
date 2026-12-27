import { formatCount } from '../../shared/lib/format'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type UIEvent } from 'react'
import { authorIdentity, useAppStore, type AuthorRoute, type SpaceSection } from '../../app/appStore'
import { AuthorDynamics } from './AuthorDynamics'
import { AuthorCatalog } from './AuthorCatalog'
import { AuthorSubmissions } from './AuthorSubmissions'
import { classifySpaceFailure, resolveAuthorAvatar, type SpaceFailure } from './AuthorSpace'
import './author-space.css'
import { SpaceProfile, useSpaceProfile } from './SpaceProfile'
import { AuthorCollections } from './AuthorCollections'
import type { AuthSnapshot, Track } from '../../shared/lib/contract'
import { toWireError } from '../../shared/lib/errors'
import * as ipc from '../../shared/lib/ipc'
import { Avatar } from '../../shared/ui/Avatar'
import { Icon } from '../../shared/ui/Icon'
import { EmptyState } from '../../shared/ui/EmptyState'
import { LevelBadge } from '../../shared/ui/LevelBadge'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { ContentGrid } from '../tracks/ContentGrid'
import { usePlayerStore } from '../player/playerStore'
import { useAuthStore } from '../auth/authStore'

const ORDERS = ['pubdate', 'click', 'stow'] as const
type Order = (typeof ORDERS)[number]
const SPACE_TABS = [
  ['videos', '投稿'],
  ['dynamics', '动态'],
  ['masterpieces', '代表作'],
  ['collections', '合集和系列'],
  ['catalog', '更多内容'],
] as const
type SpaceTabEntry = (typeof SPACE_TABS)[number]
type Uploads = {
  order: Order
  tracks: Track[]
  page: number
  total: number
  fallback: boolean
  spaceError: SpaceFailure | null
}
type AuthorSession = {
  order: Order
  uploads: Map<Order, Uploads>
  scroll: Map<string, number>
  card: ipc.AuthorCard | null
  avatar: string | null
  pinned: Track | null
  masterpieces: Track[] | null
}
const MAX_AUTHOR_SESSIONS = 30
const authorSessions = new Map<string, AuthorSession>()

function authAccountKey(auth: AuthSnapshot | null): number | null {
  return auth?.logged_in ? (auth.user?.mid ?? -1) : null
}

function saveAuthorSession(key: string, entry: AuthorSession): void {
  if (authorSessions.has(key)) authorSessions.delete(key)
  authorSessions.set(key, entry)
  while (authorSessions.size > MAX_AUTHOR_SESSIONS) {
    const oldest = authorSessions.keys().next().value
    if (oldest === undefined) break
    authorSessions.delete(oldest)
  }
}

useAuthStore.subscribe((next, previous) => {
  if (authAccountKey(next.auth) !== authAccountKey(previous.auth)) {
    authorSessions.clear()
  }
})

const AuthorBanner = memo(function AuthorBanner({
  banner,
  smallBanner,
  onError,
}: {
  banner: string
  smallBanner: string | null
  onError: (failed: string) => void
}) {
  return (
    <div className="space-cover-strip">
      <picture>
        {smallBanner && smallBanner !== banner && <source media="(max-width: 640px)" srcSet={smallBanner} />}
        <img
          data-space-banner
          src={banner}
          alt=""
          referrerPolicy="no-referrer"
          onError={(event) => {
            const failed = event.currentTarget.currentSrc === event.currentTarget.src ? banner : smallBanner
            if (failed) onError(failed)
          }}
          className="space-banner-image"
        />
      </picture>
    </div>
  )
})

const AuthorPortrait = memo(function AuthorPortrait({
  avatar,
  name,
  hasBanner,
  dress,
  officialIcon,
  official,
  officialType,
}: {
  avatar: string | null
  name: string
  hasBanner: boolean
  dress: ipc.AuthorCard['dress'] | undefined
  officialIcon: string | null | undefined
  official: string | null | undefined
  officialType: number | null | undefined
}) {
  return (
    <div className="space-portrait" data-on-banner={hasBanner ? '' : undefined}>
      <Avatar src={avatar} alt={name} size={72} bordered={false} />
      {dress?.pendant && (
        <img
          src={dress.pendant}
          alt={dress.pendant_name ?? '头像挂件'}
          referrerPolicy="no-referrer"
          className="pointer-events-none absolute left-1/2 top-1/2 h-[125%] w-[125%] max-w-none -translate-x-1/2 -translate-y-1/2 object-contain"
          onError={(event) => { event.currentTarget.hidden = true }}
        />
      )}
      {officialIcon ? (
        <img src={officialIcon} alt={official || 'B 站认证'} referrerPolicy="no-referrer" className="absolute bottom-0 right-0 h-5 w-5" />
      ) : officialType != null && (
        <span
          title={officialType === 1 ? '机构认证' : '个人认证'}
          className="absolute bottom-0 right-0 grid h-5 w-5 place-items-center rounded-full border-2 border-[var(--panel)] text-[var(--status-on-fill)]"
          style={{ backgroundColor: officialType === 1 ? 'var(--accent-fill)' : 'var(--warn)' }}
        >
          <Icon name="check" size={12} />
        </span>
      )}
    </div>
  )
})

const AuthorBio = memo(function AuthorBio({
  displayName,
  card,
  submissionCount,
}: {
  displayName: string
  card: ipc.AuthorCard | null
  submissionCount: number | null | undefined
}) {
  const dress = card?.dress
  const member = dress?.membership
  const plate = dress?.nameplate
  return (
    <div className="space-bio min-w-0">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className="max-w-full break-words text-[22px] leading-tight font-semibold text-[var(--text-1)]" style={{ color: member?.nickname_color ? 'var(--vip)' : undefined }} title={displayName}>
          {displayName}
        </h2>
        {card ? <LevelBadge level={card.level} /> : null}
        {member && (member.image || member.animated ? (
          <picture>
            {member.animated && member.image && <source media="(prefers-reduced-motion: no-preference)" srcSet={member.animated} />}
            <img src={member.image ?? member.animated ?? undefined} alt={member.label ?? '大会员'} referrerPolicy="no-referrer" className="h-4 w-auto max-w-[76px] object-contain" />
          </picture>
        ) : member.label && <span className="text-[12px]">{member.label}</span>)}
        {plate && (
          <img src={plate.small ?? plate.image} alt={plate.name} title={plate.name} referrerPolicy="no-referrer" className="h-5 w-auto max-w-12 object-contain" />
        )}
      </div>
      {card?.official && <p className="mt-1 text-[12px] leading-snug text-[var(--text-2)]">{card.official}</p>}
      {card?.sign ? (
        <p className="mt-1 line-clamp-2 break-words text-[13px] text-[var(--text-2)]" title={card.sign}>
          {card.sign}
        </p>
      ) : null}
      <div className="num mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12.5px] text-[var(--text-3)]">
        {card?.following_count != null && <span><span className="font-medium text-[var(--text-1)]">{formatCount(card.following_count)}</span> 关注</span>}
        {card?.fans != null && <span><span className="font-medium text-[var(--text-1)]">{formatCount(card.fans)}</span> 粉丝</span>}
        {submissionCount != null && <span>共 <span className="font-medium text-[var(--text-1)]">{formatCount(submissionCount)}</span> 个投稿</span>}
        {card?.likes != null && <span><span className="font-medium text-[var(--text-1)]">{formatCount(card.likes)}</span> 获赞</span>}
      </div>
    </div>
  )
})

const AuthorActions = memo(function AuthorActions({
  mid,
  followed,
  followBusy,
  followFailed,
  onFollow,
  onMessage,
}: {
  mid: number
  followed: boolean | null
  followBusy: boolean
  followFailed: boolean
  onFollow: () => void
  onMessage: () => void
}) {
  return (
    <div className="space-actions flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={followed === null || followBusy}
        onClick={onFollow}
        aria-live="polite"
        className={[
          't press flex h-8 shrink-0 items-center justify-center gap-1 rounded-[6px] px-4 text-[14px]',
          followFailed
            ? 'border border-[var(--danger)] text-[var(--danger)] hover:bg-[color-mix(in_oklab,var(--danger)_8%,var(--panel))]'
            : followed === true
              ? 'border border-[var(--line)] text-[var(--text-2)] hover:text-[var(--text-1)]'
              : 'bg-[var(--accent-fill)] text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)]',
          followBusy ? 'opacity-70' : '',
        ].join(' ')}
      >
        <Icon name={followFailed ? 'refresh' : followed ? 'check' : 'plus'} size={14} />
        {followBusy ? '处理中…' : followFailed ? '重试关注' : followed ? '已关注' : '关注'}
      </button>
      <button
        type="button"
        data-focus-id={`author-dm:${mid}`}
        onClick={onMessage}
        className="t press flex h-8 items-center gap-1 rounded-[6px] border border-[var(--line)] px-3 text-[14px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
      >
        <Icon name="message" size={14} />
        发消息
      </button>
    </div>
  )
})

const AuthorTabs = memo(function AuthorTabs({
  tabs,
  section,
  onSelect,
}: {
  tabs: readonly SpaceTabEntry[]
  section: SpaceSection
  onSelect: (next: SpaceSection) => void
}) {
  return (
    <nav aria-label="空间内容" className="space-tabs">
      {tabs.map(([id, label]) => (
        <button type="button" key={id} aria-pressed={section === id} onClick={() => onSelect(id)} className="space-tab">
          {label}
        </button>
      ))}
    </nav>
  )
})

const AuthorMasterpieces = memo(function AuthorMasterpieces({
  masterpieces,
  error,
  loggedIn,
  onLogin,
  onRetry,
  onShowVideos,
}: {
  masterpieces: Track[] | null
  error: SpaceFailure | null
  loggedIn: boolean
  onLogin: () => void
  onRetry: () => void
  onShowVideos: () => void
}) {
  const activeKey = usePlayerStore((state) => state.snapshot?.track?.key ?? null)
  const playing = usePlayerStore((state) => state.snapshot?.phase === 'playing')
  if (error) {
    return (
      <EmptyState
        icon="biliTv"
        compact
        title={error.title}
        detail={error.detail}
        action={error.canLogin && !loggedIn ? { label: '去登录', onClick: onLogin } : { label: '重试', onClick: onRetry }}
      />
    )
  }
  if (masterpieces === null) return <BiliLoader label="正在取代表作…" />
  if (masterpieces.length) return <ContentGrid tracks={masterpieces} activeKey={activeKey} playing={playing} />
  return (
    <EmptyState
      icon="biliTv"
      compact
      title="还没有设置代表作"
      detail="可以去看看 TA 的全部投稿。"
      action={{ label: '查看投稿', onClick: onShowVideos }}
    />
  )
})

/**
 * UP 主页面。
 *
 * 有 mid 时走真正的空间接口 `space/wbi/arc/search`（WBI 签名），拿的是这个 UP
 * 主的全部投稿和总数。没有 mid 时退回「按作者名搜索」的结果聚合，那种情况下
 * 界面会标注数据来源，不假装是完整投稿列表。
 */
export function AuthorView({ view }: { view: AuthorRoute }) {
  const { name, mid, section = 'videos' } = view
  const authorKey = authorIdentity(view)
  const [session] = useState<AuthorSession>(() => {
    const existing = authorSessions.get(authorKey)
    if (existing) {
      saveAuthorSession(authorKey, existing)
      return existing
    }
    return {
      order: 'pubdate', uploads: new Map(), scroll: new Map(), card: null, avatar: null, pinned: null, masterpieces: null,
    }
  })
  const scrollKey = useMemo(() => JSON.stringify({
    ...view,
    name,
    mid,
    avatar: undefined,
    section,
    dynamicQuery: undefined,
    dynamicPages: undefined,
  }), [view, name, mid, section])
  const scrollRef = useRef<HTMLDivElement>(null)
  const replace = useAppStore((state) => state.replace)
  const [pinned, setPinned] = useState(session.pinned)
  const [masterpieces, setMasterpieces] = useState(session.masterpieces)
  const [masterpieceError, setMasterpieceError] = useState<SpaceFailure | null>(null)
  const [masterpieceAttempt, setMasterpieceAttempt] = useState(0)
  const [brokenBanners, setBrokenBanners] = useState<ReadonlySet<string>>(() => new Set())
  const playingTrackUpMid = usePlayerStore((state) => state.snapshot?.track?.up_mid ?? null)
  const playingTrackUpAvatar = usePlayerStore((state) => state.snapshot?.track?.up_avatar ?? null)
  const playingAvatarTrack = useMemo<Track | null>(
    () => (playingTrackUpAvatar ? { key: '', title: '', artist: '', cover: null, duration_ms: null, up_mid: playingTrackUpMid, up_avatar: playingTrackUpAvatar } : null),
    [playingTrackUpMid, playingTrackUpAvatar],
  )
  const navigate = useAppStore((state) => state.navigate)
  const goBack = useAppStore((state) => state.goBack)
  const setAuthOpen = useAppStore((state) => state.setAuthOpen)
  const accountMid = useAuthStore((state) => state.auth?.user?.mid ?? null)
  const loggedIn = useAuthStore((state) => Boolean(state.auth?.logged_in))
  /** null 表示还没问到：按钮先禁用，避免把旧作者的状态带过来。 */
  const [followed, setFollowed] = useState<boolean | null>(null)
  /** 关注请求在飞时不重复发；失败留在按钮上重试，不弹全局提示。 */
  const [followBusy, setFollowBusy] = useState(false)
  const [followFailed, setFollowFailed] = useState(false)
  const followSeq = useRef(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      followSeq.current += 1
    }
  }, [])
  const [card, setCard] = useState(session.card)
  const [cardAttempt, setCardAttempt] = useState(0)
  const [cardFailed, setCardFailed] = useState(false)
  const profile = useSpaceProfile(mid)
  const [order, setOrder] = useState(session.order)
  const [uploads, setUploads] = useState(() => session.uploads.get(order) ?? null)
  const [uploadsAttempt, setUploadsAttempt] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadMoreError, setLoadMoreError] = useState<SpaceFailure | null>(null)
  const loadEpoch = useRef(0)
  const loadingRef = useRef(false)
  const loadingOrderRef = useRef<Order | null>(null)
  const interruptedOrders = useRef(new Set<Order>())
  const tracks = uploads?.tracks ?? null
  const isFallback = uploads?.fallback ?? false

  const uploadsRef = useRef(uploads)
  const orderRef = useRef(order)
  const cardRef = useRef(card)
  const cardFailedRef = useRef(cardFailed)
  const followedRef = useRef(followed)
  const followBusyRef = useRef(followBusy)
  const accountMidRef = useRef(accountMid)
  useLayoutEffect(() => {
    uploadsRef.current = uploads
    orderRef.current = order
    cardRef.current = card
    cardFailedRef.current = cardFailed
    followedRef.current = followed
    followBusyRef.current = followBusy
    accountMidRef.current = accountMid
  }, [uploads, order, card, cardFailed, followed, followBusy, accountMid])

  useLayoutEffect(() => {
    session.order = order
    saveAuthorSession(authorKey, session)
  }, [authorKey, order, session])

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!scroll) return
    const top = session.scroll.get(scrollKey) ?? 0
    scroll.scrollTop = top
    if (scroll.scrollTop === top) return

    const cancel = (): void => {
      observer.disconnect()
      for (const type of ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const) {
        scroll.removeEventListener(type, cancel)
      }
    }
    const observer = new ResizeObserver(() => {
      if (scroll.scrollHeight - scroll.clientHeight < top) return
      scroll.scrollTop = top
      cancel()
    })
    for (const child of scroll.children) observer.observe(child)
    for (const type of ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const) {
      scroll.addEventListener(type, cancel, { passive: true })
    }
    return cancel
  }, [scrollKey, session])

  // 名片优先于投稿列表入队：即使投稿接口触发风控冷却，也能先拿到真实头像与基础信息。
  useLayoutEffect(() => {
    if (!mid) return
    let cancelled = false
    setCardFailed(false)
    void ipc
      .authorCard(mid)
      .then((c) => {
        if (cancelled) return
        setCard((prev) => {
          const merged = c.face || !prev?.face ? c : { ...c, face: prev.face }
          session.card = merged
          if (merged.face) session.avatar = merged.face
          return merged
        })
      })
      .catch(() => { if (!cancelled) setCardFailed(true) })
    return () => {
      cancelled = true
    }
  }, [mid, cardAttempt, session])

  useEffect(() => {
    if (!mid) return
    let active = true
    void ipc.spacePicks(mid, 'pinned').then(([track]) => {
      if (!active) return
      session.pinned = track ?? null
      setPinned(session.pinned)
    }).catch(() => {})
    return () => { active = false }
  }, [mid, session])

  useEffect(() => {
    if (!mid) return
    let active = true
    void ipc.spacePicks(mid, 'masterpieces').then((list) => {
      if (!active) return
      session.masterpieces = list
      setMasterpieces(list)
      setMasterpieceError(null)
    }).catch((cause) => {
      if (active && session.masterpieces === null) {
        setMasterpieceError(classifySpaceFailure(cause, Boolean(useAuthStore.getState().auth?.logged_in), '代表作'))
      }
    })
    return () => { active = false }
  }, [mid, masterpieceAttempt, session])

  // 空间页也要知道自己有没有关注这个人。查询失败或未登录时退回 false，避免按钮永久禁用。
  useEffect(() => {
    followSeq.current += 1
    setFollowed(null)
    setFollowBusy(false)
    setFollowFailed(false)
    if (!mid) return
    if (!loggedIn) {
      setFollowed(false)
      return
    }
    let cancelled = false
    void ipc
      .relationFollowed(mid)
      .then((on) => {
        if (!cancelled) setFollowed(on)
      })
      .catch(() => {
        if (!cancelled) setFollowed(false)
      })
    return () => {
      cancelled = true
    }
  }, [mid, accountMid, loggedIn])

  /** 关注是真接口：写进你的 B 站关注列表，取关同理。没有 mid 就没有关注按钮。 */
  const follow = useCallback(async (): Promise<void> => {
    if (!mid || followBusyRef.current) return
    if (!useAuthStore.getState().auth?.logged_in) {
      setAuthOpen(true)
      return
    }
    const currentFollowed = followedRef.current
    if (currentFollowed === null) return
    const ticket = ++followSeq.current
    const targetMid = mid
    const actorMid = accountMidRef.current
    const next = !currentFollowed
    followBusyRef.current = true
    setFollowBusy(true)
    setFollowFailed(false)
    try {
      await ipc.followSet(targetMid, next)
      if (!mountedRef.current || followSeq.current !== ticket || useAuthStore.getState().auth?.user?.mid !== (actorMid ?? undefined)) return
      setFollowed(next)
    } catch (cause) {
      if (!mountedRef.current || followSeq.current !== ticket) return
      if (toWireError(cause).class === 'needs_login') {
        setAuthOpen(true)
        return
      }
      setFollowFailed(true)
    } finally {
      if (mountedRef.current && followSeq.current === ticket) {
        followBusyRef.current = false
        setFollowBusy(false)
      }
    }
  }, [mid, setAuthOpen])

  const handleFollow = useCallback(() => {
    void follow()
  }, [follow])

  const fetchNextPage = useCallback(async (current: Uploads, epoch: number): Promise<void> => {
    if (!mid || current.fallback || current.tracks.length >= current.total || loadingRef.current) return
    loadingRef.current = true
    loadingOrderRef.current = current.order
    setLoadingMore(true)
    setLoadMoreError(null)
    try {
      const [list] = await ipc.spaceVideos(mid, current.page + 1, current.order)
      if (loadEpoch.current !== epoch) return
      const seen = new Set(current.tracks.map((track) => track.key))
      const fresh = list.filter((track) => {
        if (seen.has(track.key)) return false
        seen.add(track.key)
        return true
      })
      const page = fresh.length > 0
        ? { ...current, tracks: [...current.tracks, ...fresh], page: current.page + 1, spaceError: null }
        : { ...current, total: current.tracks.length, spaceError: null }
      session.uploads.set(current.order, page)
      setUploads(page)
    } catch (cause) {
      if (loadEpoch.current === epoch) {
        setLoadMoreError(classifySpaceFailure(cause, Boolean(useAuthStore.getState().auth?.logged_in)))
      }
    } finally {
      if (loadEpoch.current === epoch) {
        loadingRef.current = false
        loadingOrderRef.current = null
        setLoadingMore(false)
      }
    }
  }, [mid, session])

  useLayoutEffect(() => {
    const epoch = ++loadEpoch.current
    if (loadingRef.current && loadingOrderRef.current) {
      interruptedOrders.current.add(loadingOrderRef.current)
    }
    loadingRef.current = false
    loadingOrderRef.current = null
    setLoadingMore(false)
    setLoadMoreError(null)
    const cached = session.uploads.get(order)
    if (cached) {
      setUploads(cached)
      if (interruptedOrders.current.delete(order)) {
        void fetchNextPage(cached, epoch)
      }
    } else {
      void fetchUploads(name, mid, order, Boolean(useAuthStore.getState().auth?.logged_in)).then((page) => {
        if (loadEpoch.current !== epoch) return
        if (!page.fallback || (!mid && page.tracks.length > 0)) session.uploads.set(order, page)
        setUploads(page)
      })
    }
    return () => { loadEpoch.current += 1 }
  }, [name, mid, order, session, uploadsAttempt, fetchNextPage])

  const retryUploads = useCallback((): void => {
    const currentOrder = orderRef.current
    session.uploads.delete(currentOrder)
    setUploads((current) => (current?.order === currentOrder ? null : current))
    setUploadsAttempt((n) => n + 1)
    if (mid && (!cardRef.current?.face || cardFailedRef.current)) setCardAttempt((n) => n + 1)
  }, [mid, session])

  useEffect(() => useAuthStore.subscribe((state, previous) => {
    if (!state.auth?.logged_in || state.auth === previous.auth || previous.auth?.logged_in) return
    if (uploads?.spaceError?.canLogin || loadMoreError?.canLogin) {
      session.uploads.delete(order)
      setUploads((current) => (current?.order === order ? null : current))
      setUploadsAttempt((n) => n + 1)
    }
    if (mid && (!card?.face || cardFailed)) setCardAttempt((n) => n + 1)
    if (masterpieceError?.canLogin) {
      setMasterpieceError(null)
      setMasterpieceAttempt((n) => n + 1)
    }
  }), [mid, order, session, uploads?.spaceError?.canLogin, loadMoreError?.canLogin, masterpieceError?.canLogin, card?.face, cardFailed])

  const loadMore = useCallback(async (): Promise<void> => {
    const current = uploadsRef.current
    if (!current || current.order !== orderRef.current) return
    await fetchNextPage(current, loadEpoch.current)
  }, [fetchNextPage])

  const avatar = useMemo(() => resolveAuthorAvatar({
    mid,
    cardFace: card?.face ?? null,
    sessionAvatar: session.avatar,
    routeAvatar: view.avatar ?? null,
    tracks,
    pinned,
    masterpieces,
    playingTrack: playingAvatarTrack,
  }), [mid, card?.face, session.avatar, view.avatar, tracks, pinned, masterpieces, playingAvatarTrack])
  useLayoutEffect(() => {
    if (avatar) session.avatar = avatar
  }, [avatar, session])

  const smallBanner = card?.banner_small && !brokenBanners.has(card.banner_small) ? card.banner_small : null
  const banner = card?.banner && !brokenBanners.has(card.banner) ? card.banner : smallBanner
  const displayName = card?.name || name
  const isSelf = mid != null && accountMid === mid
  const submissionCount = uploads && !isFallback ? uploads.total : card?.videos
  const hasMasterpieces = Boolean(masterpieces?.length)
  const visibleTabs = useMemo(
    () => SPACE_TABS.filter(([id]) => id !== 'masterpieces' || hasMasterpieces || section === id),
    [hasMasterpieces, section],
  )
  const canSort = useMemo(() => {
    if (tracks?.length) return true
    for (const entry of session.uploads.values()) {
      if (entry.tracks.length > 0) return true
    }
    return false
  }, [tracks, uploads, session])

  const handleBannerError = useCallback((failed: string) => {
    setBrokenBanners((prev) => {
      if (prev.has(failed)) return prev
      const next = new Set(prev)
      next.add(failed)
      return next
    })
  }, [])

  const openAuth = useCallback(() => setAuthOpen(true), [setAuthOpen])
  const retryMasterpieces = useCallback(() => {
    setMasterpieceError(null)
    setMasterpieceAttempt((n) => n + 1)
  }, [])

  const show = useCallback((next: SpaceSection) => {
    if (view.shelf || view.catalogChild) {
      goBack()
      if (next === section) return
    }
    replace({ kind: 'author', name, mid: mid ?? null, section: next })
  }, [view.shelf, view.catalogChild, goBack, section, replace, name, mid])

  const showVideos = useCallback(() => show('videos'), [show])

  const handleMessage = useCallback(() => {
    if (!mid) return
    navigate({
      kind: 'messages', tab: 'direct', peer: { mid, name: displayName, avatar: avatar ?? '' },
      ...(accountMid != null ? { accountMid } : {}),
    }, undefined, `author-dm:${mid}`)
  }, [mid, navigate, displayName, avatar, accountMid])

  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    session.scroll.set(scrollKey, event.currentTarget.scrollTop)
  }, [session, scrollKey])

  const showProfile = !!mid && section === 'videos' && !view.videoQuery

  return (
    <div
      ref={scrollRef}
      id="scroll-main"
      className="author-space min-h-0 flex-1 overflow-y-auto"
      onScroll={handleScroll}
    >
      <header data-up-mid={mid == null ? undefined : String(mid)} className="space-masthead">
        {banner && <AuthorBanner banner={banner} smallBanner={smallBanner} onError={handleBannerError} />}
        <div className="space-inner space-identity">
          <AuthorPortrait
            avatar={avatar}
            name={name}
            hasBanner={Boolean(banner)}
            dress={card?.dress}
            officialIcon={profile.value?.official_icon}
            official={card?.official}
            officialType={card?.official_type}
          />
          <AuthorBio displayName={displayName} card={card} submissionCount={submissionCount} />
          {!isSelf && mid ? (
            <AuthorActions
              mid={mid}
              followed={followed}
              followBusy={followBusy}
              followFailed={followFailed}
              onFollow={handleFollow}
              onMessage={handleMessage}
            />
          ) : null}
        </div>
        {mid && <AuthorTabs tabs={visibleTabs} section={section} onSelect={show} />}
      </header>

      <div className={`space-inner space-body${showProfile ? ' with-profile' : ''}`}>
        {mid && <SpaceProfile hidden={!showProfile} mid={mid} card={card} isSelf={isSelf} profile={profile} />}
        <div className="space-content min-w-0">
          {mid && section === 'catalog' ? (
            <AuthorCatalog view={view} mid={mid} />
          ) : mid && section === 'dynamics' ? (
            <AuthorDynamics key={mid} mid={mid} view={view} />
          ) : mid && section === 'collections' ? (
            <AuthorCollections key={`${mid}-${view.shelf?.kind}-${view.shelf?.id}-${view.shelfPage ?? 1}`} view={view} mid={mid} />
          ) : section === 'masterpieces' ? (
            <AuthorMasterpieces
              masterpieces={masterpieces}
              error={masterpieceError}
              loggedIn={loggedIn}
              onLogin={openAuth}
              onRetry={retryMasterpieces}
              onShowVideos={showVideos}
            />
          ) : (
            <AuthorSubmissions view={view} tracks={tracks} pinned={pinned} listVersion={ORDERS.indexOf(uploads?.order ?? order)} order={order} onOrder={setOrder}
              canSort={canSort}
              switchingOrder={uploads !== null && uploads.order !== order}
              isFallback={isFallback} spaceError={uploads?.spaceError ?? null} loadingMore={loadingMore} loadMoreError={loadMoreError} onNeedMore={loadMore}
              onRetry={retryUploads} onLogin={openAuth} />
          )}
        </div>
      </div>
    </div>
  )
}

async function fetchUploads(name: string, mid: AuthorRoute['mid'], order: Order, loggedIn: boolean): Promise<Uploads> {
  let spaceError: SpaceFailure | null = null
  if (mid) {
    try {
      const [tracks, total] = await ipc.spaceVideos(mid, 1, order)
      return { order, tracks, total, page: 1, fallback: false, spaceError: null }
    } catch (cause) {
      spaceError = classifySpaceFailure(cause, loggedIn)
    }
  }
  if (
    mid &&
    spaceError &&
    (spaceError.kind === 'needs_login' || spaceError.kind === 'risk_control' || spaceError.kind === 'rate_limited')
  ) {
    return { order, tracks: [], total: 0, page: 1, fallback: true, spaceError }
  }
  const list = await ipc.searchQ(name, 1).catch(() => [])
  const tracks = list.filter((track) => mid ? track.up_mid === mid : track.artist === name)
  return { order, tracks, total: tracks.length, page: 1, fallback: true, spaceError }
}
