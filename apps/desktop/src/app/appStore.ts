import type { DurationKey } from '../features/search/DurationFilter'
import type { Track } from '../shared/lib/contract'
import type { CatalogChild, CatalogKind, DirectPeer, MessageKind, MessageUnread } from '../shared/lib/ipc'
import { create } from 'zustand'

export type SpaceSection = 'videos' | 'masterpieces' | 'collections' | 'catalog' | 'dynamics'
export type SpaceShelf = { id: number; kind: 'season' | 'series'; name: string }
export type AuthorRoute = {
  kind: 'author'; name: string; mid?: number | null; avatar?: string | null; section?: SpaceSection; shelf?: SpaceShelf; shelfPage?: number
  catalog?: CatalogKind; catalogChild?: CatalogChild & { title: string }; catalogPage?: number; catalogOffsets?: string[]
  videoQuery?: string; videoPage?: number
  dynamicQuery?: string; dynamicPages?: number
}

export function authorIdentity({ mid, name }: AuthorRoute): string {
  return mid ? `mid:${mid}` : `name:${name}`
}

export type View =
  | { kind: 'home'; channel?: string }
  | { kind: 'dynamic' }
  | { kind: 'messages'; tab?: MessageKind | 'direct'; peer?: DirectPeer; accountMid?: number }
  | { kind: 'ranking'; rid?: number }
  | { kind: 'popular' }
  | { kind: 'precious' }
  | { kind: 'weekly' }
  | { kind: 'live' }
  | { kind: 'bangumi' }
  | { kind: 'library' }
  | { kind: 'playlist'; id: number; name: string }
  | { kind: 'liked' }
  | { kind: 'downloads' | 'history' }
  | { kind: 'favs'; moments?: boolean }
  | AuthorRoute
  /** `page`/`atMs` 用于从弹幕引文直接落到那一分 P 的那一刻。 */
  | { kind: 'watch'; track: Track; page?: number; atMs?: number; audioPaused?: boolean; startPaused?: boolean }
  | { kind: 'watchLater' }
  | { kind: 'seasonFollows' }
  | { kind: 'seasonFollow'; id: number }
  | { kind: 'following' }
  /** 搜索结果作为一页放进正文；顶栏输入框仍是唯一的入口。 */
  | { kind: 'search'; query: string; local?: boolean; tab?: 'all' | 'video' | 'user' }
  | { kind: 'profile' }
  | { kind: 'settings' }

export type DynamicTab = 'all' | 'video' | 'opus' | 'inbox'
export type InboxFilters = { unread: boolean; duration: string; category: string; season: string }
export type DynamicReturn = {
  inboxFilters?: InboxFilters
  tab: DynamicTab
  /** 当时选中的作者；返回时要还原同一个筛选。 */
  author: number | null
  itemIds: string[]
  index: number
  expandedBodies: string[]
  top: number
  trigger: string
  allTop: number
  restoreFocus: boolean
  pages: number
}

/** 返回时把焦点还给进入下一页的那张卡；没有入口卡片时为空。 */
type ReturnFocus = { kind: View['kind']; id: string; scrollerOffset?: number; localSearchLimit?: number }
type HistoryEntry = { view: View; dynamicReturn: DynamicReturn | undefined; focus: ReturnFocus | null }

export type RailTab = 'lyrics' | 'queue'
export type SidebarMode = 'full' | 'rail'
export type ToastTone = 'error' | 'warn' | 'info' | 'success'
export type Toast = { id: number; tone: ToastTone; title: string; detail: string | null; badge?: string }

let toastSeq = 0

/** 左栏收起状态跟着窗口走：关掉再打开还是上次那种宽度。 */
const SIDEBAR_KEY = 'oh-bilibili:sidebar'

function loadSidebar(): SidebarMode {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === 'rail' ? 'rail' : 'full'
  } catch {
    return 'full'
  }
}

function saveSidebar(mode: SidebarMode): void {
  try {
    localStorage.setItem(SIDEBAR_KEY, mode)
  } catch {
    // 隐私模式写不进去，按当前会话生效即可
  }
}

type SearchFilters = {
  currentPartition: string
  currentOrder: 'totalrank' | 'click' | 'pubdate' | 'danmaku'
  currentDuration: DurationKey
}

type AppStore = SearchFilters & {
  view: View
  rail: RailTab | null
  /** 每次 ⌘K 自增，搜索框据此主动抢焦点，不必把 ref 提到全局。 */
  searchFocus: number
  /** 搜索面板当前实际搜索的词。顶栏输入框跟着它走，两边不会各说各话。 */
  currentQuery: string
  messageUnread: MessageUnread | null
  setMessageUnread: (unread: MessageUnread | null) => void
  authOpen: boolean
  mv: { key: string; title: string } | null
  stage: boolean
  /**
   * 观看页的「沉浸」布局：隐藏应用外壳，画面占满窗口。
   * 网页全屏与全屏都会打开它，区别只在窗口要不要进系统全屏。
   */
  cinema: boolean
  /** 窗口是否进系统全屏。只有「全屏」把它打开，「网页全屏」不动窗口。 */
  osFullscreen: boolean
  toasts: Toast[]
  /** 当前视图之前去过哪里。返回按钮用它，不再写死跳某一页。 */
  history: HistoryEntry[]
  dynamicReturn: DynamicReturn | undefined
  /** 左栏是完整标签版还是只剩图标的窄条。 */
  sidebar: SidebarMode
  toggleSidebar: () => void
  /** 观看页默认只留窄栏给视频让宽度；展开/收起不覆盖浏览页的偏好。 */
  watchNav: SidebarMode
  toggleWatchNav: () => void
  navigate: (view: View, dynamicReturn?: DynamicReturn, fromFocus?: string) => void
  /** 返回后要接住焦点的卡片：只让对应页面的那一个列表消费。 */
  returnFocus: ReturnFocus | null
  clearReturnFocus: () => void
  /** 从哪一类页面进的观看页，左栏据此保留来源高亮。 */
  watchSource: View['kind'] | null
  lastWatchPaused: boolean
  /** 换一条视频但不进历史：观看页里点相关推荐或自动连播，返回该回到来的那一页。 */
  replace: (view: View) => void
  /** 回上一层；没有历史就回发现页。 */
  goBack: () => void
  returnAfterListening: () => void
  setRail: (tab: RailTab | null) => void
  toggleRail: (tab: RailTab) => void
  closeRail: () => void
  focusSearch: () => void
  setHeroQuery: (q: string, local?: boolean, tab?: 'all' | 'video' | 'user') => void
  setSearchFilters: (update: Partial<SearchFilters>) => void
  setAuthOpen: (open: boolean) => void
  setStage: (open: boolean) => void
  setCinema: (on: boolean) => void
  setOsFullscreen: (on: boolean) => void
  toggleWebFullscreen: () => void
  pushToast: (tone: ToastTone, title: string, detail: string | null, badge?: string) => void
  dismissToast: (id: number) => void
}

function sameMessageUnread(a: MessageUnread | null, b: MessageUnread | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.direct === b.direct &&
    a.reply === b.reply &&
    a.at === b.at &&
    a.like === b.like &&
    a.total === b.total
  )
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!sameValue(a[i], b[i])) return false
    }
    return true
  }
  const aEntries = Object.entries(a)
  const bMap = new Map(Object.entries(b))
  let aDefined = 0
  for (const [key, value] of aEntries) {
    if (value === undefined) continue
    aDefined += 1
    if (!bMap.has(key) || !sameValue(value, bMap.get(key))) return false
  }
  let bDefined = 0
  for (const value of bMap.values()) {
    if (value !== undefined) bDefined += 1
  }
  return aDefined === bDefined
}

export const useAppStore = create<AppStore>()((set, get) => ({
  view: { kind: 'home' },
  history: [],
  dynamicReturn: undefined,
  returnFocus: null,
  clearReturnFocus: () => {
    if (get().returnFocus !== null) set({ returnFocus: null })
  },
  watchSource: null,
  lastWatchPaused: false,
  sidebar: loadSidebar(),
  watchNav: 'rail',
  toggleWatchNav: () => set({ watchNav: get().watchNav === 'rail' ? 'full' : 'rail' }),
  toggleSidebar: () => {
    const next: SidebarMode = get().sidebar === 'full' ? 'rail' : 'full'
    saveSidebar(next)
    set({ sidebar: next })
  },
  // 默认收起：没在播放时右栏没有内容，让它占宽度就是把中间白白挤窄。
  rail: null,
  searchFocus: 0,
  currentQuery: '',
  currentPartition: '全部',
  currentOrder: 'totalrank',
  currentDuration: 0,
  messageUnread: null,
  setMessageUnread: (messageUnread) => {
    if (!sameMessageUnread(get().messageUnread, messageUnread)) set({ messageUnread })
  },
  authOpen: false,
  mv: null,
  stage: false,
  cinema: false,
  osFullscreen: false,
  toasts: [],
  navigate: (view, dynamicReturn, fromFocus) =>
    set((state) => {
      // 同一个视图重复点不算一次前进，否则「返回」要按很多次才动。
      if (state.view.kind === view.kind && sameValue(state.view, view)) {
        return state
      }
      return {
        view,
        returnFocus: null,
        watchSource: view.kind === 'watch' ? state.view.kind : null,
        cinema: false,
        osFullscreen: false,
        history: [
          ...state.history,
          { view: state.view, dynamicReturn, focus: rememberFocus(state.view.kind, fromFocus) },
        ].slice(-32),
        dynamicReturn: undefined,
      }
    }),
  replace: (view) =>
    set((state) => {
      const keepStage = state.view.kind === 'watch' && view.kind === 'watch'
      const cinema = keepStage ? state.cinema : false
      const osFullscreen = keepStage ? state.osFullscreen : false
      if (
        state.view.kind === view.kind &&
        sameValue(state.view, view) &&
        state.returnFocus === null &&
        state.dynamicReturn === undefined &&
        state.cinema === cinema &&
        state.osFullscreen === osFullscreen
      ) {
        return state
      }
      return {
        view,
        returnFocus: null,
        dynamicReturn: undefined,
        cinema,
        osFullscreen,
      }
    }),
  goBack: () => set((state) => restoreHistory(state, state.history.length - 1)),
  returnAfterListening: () =>
    set((state) => {
      let index = state.history.length - 1
      // 再打开旧的观看页会自动起播，抢走刚切到后台的声音。
      while (state.history[index]?.view.kind === 'watch') index -= 1
      return restoreHistory(state, index)
    }),
  setRail: (tab) => {
    if (get().rail !== tab) set({ rail: tab })
  },
  toggleRail: (tab) => set({ rail: get().rail === tab ? null : tab }),
  closeRail: () => {
    if (get().rail !== null) set({ rail: null })
  },
  focusSearch: () => set((state) => ({ searchFocus: state.searchFocus + 1 })),
  setHeroQuery: (q, local, tab) => {
    if (get().currentQuery !== q) set({ currentQuery: q })
    const current = get().view
    const localScope = local ?? (current.kind === 'search' && current.local)
    const view = {
      kind: 'search',
      query: q,
      ...(localScope ? { local: true } : {}),
      ...(!localScope && tab ? { tab } : {}),
    } as const
    if (get().view.kind === 'search') get().replace(view)
    else get().navigate(view)
  },
  setSearchFilters: (update) =>
    set((state) => {
      if (
        (update.currentPartition === undefined || state.currentPartition === update.currentPartition) &&
        (update.currentOrder === undefined || state.currentOrder === update.currentOrder) &&
        (update.currentDuration === undefined || state.currentDuration === update.currentDuration)
      ) {
        return state
      }
      return update
    }),
  setAuthOpen: (open) => {
    if (get().authOpen !== open) set({ authOpen: open })
  },
  setStage: (open) => {
    if (get().stage !== open) set({ stage: open })
  },
  setCinema: (on) => {
    if (get().cinema !== on) set({ cinema: on })
  },
  setOsFullscreen: (on) => {
    if (get().osFullscreen !== on) set({ osFullscreen: on })
  },
  toggleWebFullscreen: () =>
    set((state) => {
      const cinema = !state.cinema || state.osFullscreen
      if (state.cinema === cinema && !state.osFullscreen) return state
      return { cinema, osFullscreen: false }
    }),
  pushToast: (tone, title, detail, badge) => {
    toastSeq += 1
    const toast: Toast = badge ? { id: toastSeq, tone, title, detail, badge } : { id: toastSeq, tone, title, detail }
    set((state) => ({ toasts: [...state.toasts, toast].slice(-4) }))
  },
  dismissToast: (id) =>
    set((state) => {
      const next = state.toasts.filter((toast) => toast.id !== id)
      return next.length === state.toasts.length ? state : { toasts: next }
    }),
}))

function rememberFocus(kind: View['kind'], id: string | undefined): ReturnFocus | null {
  if (!id) return null
  const focus = { kind, id }
  if (kind !== 'home' && kind !== 'search') return focus

  const box = globalThis.document?.getElementById('scroll-main')
  const card = box?.querySelector(`[data-focus-id="${CSS.escape(id)}"]`)
  if (!box || !card) return focus
  const localLimit = card.closest<HTMLElement>('[data-local-search]')?.dataset.localSearch
  return {
    ...focus,
    scrollerOffset: card.getBoundingClientRect().top - box.getBoundingClientRect().top,
    ...(localLimit && { localSearchLimit: Number(localLimit) }),
  }
}

function restoreHistory(state: AppStore, index: number): Partial<AppStore> | AppStore {
  const entry = state.history[index]
  const view: View = entry?.view ?? { kind: 'home' }
  const currentQuery = view.kind === 'search' ? view.query : state.currentQuery
  const dynamicReturn = entry?.dynamicReturn
  const returnFocus = entry?.focus ?? null
  if (
    !entry &&
    state.history.length === 0 &&
    sameValue(state.view, view) &&
    state.currentQuery === currentQuery &&
    state.dynamicReturn === dynamicReturn &&
    state.returnFocus === returnFocus &&
    !state.cinema &&
    !state.osFullscreen
  ) {
    return state
  }
  return {
    view,
    currentQuery,
    dynamicReturn,
    returnFocus,
    history: entry ? state.history.slice(0, index) : [],
    cinema: false,
    osFullscreen: false,
  }
}
