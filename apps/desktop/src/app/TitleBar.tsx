import { useShortcutLabel } from '../features/settings/shortcutSettings'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useAppStore } from './appStore'
import { PERSONAL_NAV } from './personalNavigation'
import { useAuthStore } from '../features/auth/authStore'
import { Avatar } from '../shared/ui/Avatar'
import * as ipc from '../shared/lib/ipc'
import type { HotSearchItem } from '../shared/lib/ipc'
import { toastFailure } from './notice'
import { isMacOS, isTauri } from '../shared/lib/runtime'
import { dragTitleBar } from '../shared/lib/windowDrag'
import { WindowsCaption } from './WindowsCaption'
import { Icon, type IconName } from '../shared/ui/Icon'
import { BiliTvMark } from '../shared/ui/BiliTvMark'
import { useSearchHistory } from '../shared/lib/searchHistory'
import { AnchoredPanel } from '../shared/ui/AnchoredPanel'
import type { Anchor } from '../shared/ui/AnchoredPanel'
import { LevelBadge } from '../shared/ui/LevelBadge'
import { seekCurrentWatch } from '../features/watch/watchActions'
import { formatJumpClock, parseBiliJumpTarget } from '../features/culture/biliId'
import { useBiliCulture } from '../features/culture/biliPreferences'
import '../features/culture/culture.css'

const overlayTitleBar = isTauri && isMacOS
const windowsCaption = isTauri && navigator.platform.startsWith('Win')

const EXTERNAL_SITES: { label: string; icon: IconName; url: string }[] = [
  { label: '游戏中心', icon: 'gameHandheld', url: 'https://game.bilibili.com/' },
  { label: '会员购', icon: 'shopParcel', url: 'https://show.bilibili.com/' },
  { label: '漫画', icon: 'comicBook', url: 'https://manga.bilibili.com/' },
  { label: '赛事', icon: 'eventCup', url: 'https://www.bilibili.com/v/game/match/' },
]

const SUGGEST_DEBOUNCE_MS = 180
const SUGGEST_CACHE_TTL_MS = 60_000
const SUGGEST_CACHE_MAX = 50
const suggestCache = new Map<string, { at: number; terms: string[] }>()
let hotSearchCache: { at: number; items: HotSearchItem[] } | null = null
let hotSearchPending: Promise<HotSearchItem[]> | null = null

function readSuggestCache(term: string): string[] | null {
  const entry = suggestCache.get(term)
  if (!entry) return null
  if (Date.now() - entry.at > SUGGEST_CACHE_TTL_MS) {
    suggestCache.delete(term)
    return null
  }
  suggestCache.delete(term)
  suggestCache.set(term, entry)
  return entry.terms
}

function writeSuggestCache(term: string, terms: string[]): void {
  if (suggestCache.has(term)) suggestCache.delete(term)
  else if (suggestCache.size >= SUGGEST_CACHE_MAX) {
    const oldest = suggestCache.keys().next().value
    if (oldest !== undefined) suggestCache.delete(oldest)
  }
  suggestCache.set(term, { at: Date.now(), terms })
}

function loadHotSearchCached(): Promise<HotSearchItem[]> {
  if (hotSearchCache && Date.now() - hotSearchCache.at <= SUGGEST_CACHE_TTL_MS) {
    return Promise.resolve(hotSearchCache.items)
  }
  if (hotSearchPending) return hotSearchPending
  hotSearchPending = ipc
    .hotSearch()
    .then((list) => {
      const sliced = list.slice(0, 10)
      if (sliced.length > 0) {
        hotSearchCache = { at: Date.now(), items: sliced }
      }
      return sliced
    })
    .finally(() => {
      hotSearchPending = null
    })
  return hotSearchPending
}

/**
 * 顶栏搜索框下面的建议面板。
 *
 * 空输入显示历史与热搜，输入后显示当前词和真实联想词。
 */
const SearchSuggest = memo(function SearchSuggest({
  query,
  local,
  onScope,
  onPick,
  onExitUp,
}: {
  query: string
  local: boolean
  onScope: () => void
  onPick: (word: string) => void
  onExitUp: () => void
}) {
  const history = useSearchHistory((state) => state.items)
  const clear = useSearchHistory((state) => state.clear)
  const [trending, setTrending] = useState<HotSearchItem[]>(() =>
    !local && hotSearchCache && Date.now() - hotSearchCache.at <= SUGGEST_CACHE_TTL_MS
      ? hotSearchCache.items
      : [],
  )
  const [suggestions, setSuggestions] = useState<{ query: string; terms: string[] }>(() => {
    const initial = query.trim()
    const cached = initial && !local ? readSuggestCache(initial) : null
    return { query: initial, terms: cached ?? [] }
  })
  const suggestSeqRef = useRef(0)
  const trimmed = query.trim()

  const moveInPanel = useCallback((event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')]
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (index < 0) return
    event.preventDefault()
    if (event.key === 'ArrowUp' && index === 0) {
      onExitUp()
      return
    }
    const next = event.key === 'ArrowDown' ? Math.min(index + 1, buttons.length - 1) : Math.max(index - 1, 0)
    buttons[next]?.focus()
  }, [onExitUp])

  useEffect(() => {
    const seq = ++suggestSeqRef.current
    if (!trimmed || local) {
      setSuggestions((prev) => (prev.query === trimmed && prev.terms.length === 0 ? prev : { query: trimmed, terms: [] }))
      return
    }
    const cached = readSuggestCache(trimmed)
    if (cached !== null) {
      setSuggestions((prev) =>
        prev.query === trimmed && prev.terms === cached ? prev : { query: trimmed, terms: cached },
      )
      return
    }
    setSuggestions((prev) => (prev.query === trimmed && prev.terms.length === 0 ? prev : { query: trimmed, terms: [] }))
    let cancelled = false
    const timeout = window.setTimeout(() => {
      void ipc.searchSuggest(trimmed)
        .then((terms) => {
          writeSuggestCache(trimmed, terms)
          if (!cancelled && suggestSeqRef.current === seq) {
            setSuggestions({ query: trimmed, terms })
          }
        })
        .catch(() => {})
    }, SUGGEST_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timeout)
    }
  }, [trimmed, local])

  useEffect(() => {
    if (local) return
    let cancelled = false
    void loadHotSearchCached()
      .then((list) => {
        if (!cancelled) {
          setTrending((prev) => (prev === list ? prev : list))
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [local])

  const shownTerms = useMemo(
    () => (!local && suggestions.query === trimmed ? suggestions.terms.slice(0, 8) : []),
    [local, suggestions, trimmed],
  )
  const highlightPattern = useMemo(
    () => (trimmed ? new RegExp(`(${trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig') : null),
    [trimmed],
  )
  const renderedTerms = useMemo(() => {
    if (!highlightPattern || shownTerms.length === 0) return null
    return shownTerms.map((word) => (
      <button
        key={word}
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onPick(word)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] text-[var(--text-2)] hover:bg-[var(--ga0)]"
      >
        <Icon name="search" size={14} className="shrink-0 text-[var(--text-3)]" />
        <span className="truncate">
          {word.split(highlightPattern).map((part, index) => index % 2 === 1
            ? <span key={index} className="text-[var(--accent)]">{part}</span>
            : part)}
        </span>
      </button>
    ))
  }, [shownTerms, highlightPattern, onPick])

  const scopeButton = (
    <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={onScope}
      className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] text-[var(--text-2)] hover:bg-[var(--ga0)]">
      <Icon name="search" size={14} />{local ? '搜索全站' : '搜索本地资料'}
    </button>
  )
  if (trimmed) {
    return (
      <div
        data-search-suggest-panel
        onKeyDown={moveInPanel}
        className="bili-suggest absolute left-0 right-0 top-[calc(100%+6px)] z-30 max-h-[min(360px,calc(100vh-80px))] overflow-y-auto rounded-[8px] border border-[var(--line)] bg-[var(--panel)] py-2 shadow-[var(--shadow-popover)]"
      >
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onPick(trimmed)}
          className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] text-[var(--text-2)] hover:bg-[var(--ga0)]"
        >
          <Icon name="search" size={14} className="shrink-0 text-[var(--text-3)]" />
          <span className="truncate">{local ? '搜索本地资料' : '搜索'} “{trimmed}”</span>
        </button>
        {scopeButton}
        {renderedTerms}
      </div>
    )
  }


  return (
    /* 按下时挡掉 input 的 blur，动作仍走 onClick，键盘与辅助技术也能触发 */
    <div
      data-search-suggest-panel
      onKeyDown={moveInPanel}
      className="bili-suggest absolute left-0 right-0 top-[calc(100%+6px)] z-30 max-h-[min(360px,calc(100vh-80px))] overflow-y-auto rounded-[8px] border border-[var(--line)] bg-[var(--panel)] py-2 shadow-[var(--shadow-popover)]"
    >
      {scopeButton}
      {!local && history.length > 0 ? (
        <div className="px-3 pb-1.5">
          <div className="mb-1 flex items-center justify-between">
            <span className="text-[12px] text-[var(--text-3)]">搜索历史</span>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={clear}
              className="text-[12px] text-[var(--text-3)] hover:text-[var(--accent)]"
            >
              清空
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {history.slice(0, 8).map((word) => (
              <button
                key={word}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onPick(word)}
                className="max-w-full truncate rounded-[12px] bg-[var(--ga0)] px-2.5 py-0.5 text-[12.5px] text-[var(--text-2)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
              >
                {word}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {!local && trending.length > 0 ? (
        <div className={history.length > 0 ? 'mt-1 border-t border-hairline px-3 pt-2' : 'px-3'}>
          <div className="mb-1 text-[12px] text-[var(--text-3)]">大家都在搜</div>
          <div className="grid grid-cols-2 gap-x-3">
            {trending.map((item, i) => (
              <button
                key={item.keyword}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onPick(item.keyword)}
                className="flex min-w-0 items-center gap-2 py-[3px] text-left text-[13px] text-[var(--text-2)] hover:text-[var(--accent)]"
              >
                <span className={`num w-3 shrink-0 text-[12px] ${i < 3 ? 'text-[var(--accent)]' : 'text-[var(--text-3)]'}`}>
                  {i + 1}
                </span>
                {item.icon ? <img src={item.icon} alt="" className="h-3.5 w-auto shrink-0" /> : null}
                <span className="truncate">{item.label}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
})

/**
 * 顶栏。B 站网页端的搜索框就长在这条 header 里——这是它最好认的一处结构。
 *
 * 左侧 logo + 站名，中间搜索框，右侧状态。搜索框在主区里再放一份是重复的，
 * 所以搜索用它，正文只负责呈现结果。
 */
export function TitleBar() {
  const searchKey = useShortcutLabel('search')
  const focusNonce = useAppStore((state) => state.searchFocus)
  const setQuery = useAppStore((state) => state.setHeroQuery)
  const setAuthOpen = useAppStore((state) => state.setAuthOpen)
  const navigate = useAppStore((state) => state.navigate)
  const goBack = useAppStore((state) => state.goBack)
  const canGoBack = useAppStore((state) => state.history.length > 0)
  const viewing = useAppStore((state) => state.view.kind === 'watch')
  const loggedIn = useAuthStore((state) => state.auth?.logged_in ?? false)
  const user = useAuthStore((state) => state.auth?.user ?? null)
  const messaging = useAppStore((state) => state.view.kind === 'messages')
  const unread = useAppStore((state) => state.messageUnread)
  const setUnread = useAppStore((state) => state.setMessageUnread)
  const currentQuery = useAppStore((state) => state.currentQuery)
  const cultureEnabled = useBiliCulture((state) => state.enabled)
  const [text, setText] = useState(currentQuery)
  const local = useAppStore((state) => state.view.kind === 'search' && !!state.view.local)
  const target = useMemo(() => (local ? null : parseBiliJumpTarget(text)), [local, text])
  const [opening, setOpening] = useState('')
  const [focused, setFocused] = useState(false)
  const [account, setAccount] = useState<Anchor | null>(null)
  const [submitMenu, setSubmitMenu] = useState<Anchor | null>(null)
  const [siteMenu, setSiteMenu] = useState<Anchor | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const openSeq = useRef(0)
  const textRef = useRef(text)
  textRef.current = text
  const localRef = useRef(local)
  localRef.current = local
  const currentQueryRef = useRef(currentQuery)
  currentQueryRef.current = currentQuery
  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches,
  )

  useEffect(() => {
    const query = window.matchMedia('(max-width: 767px)')
    const sync = (event: MediaQueryListEvent) => setNarrow(event.matches)
    setNarrow(query.matches)
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [])

  // 搜索快捷键和左侧栏都会递增 nonce，这里跟着聚焦。
  useEffect(() => {
    if (focusNonce > 0) {
      inputRef.current?.focus()
      setFocused(true)
    }
  }, [focusNonce])

  // 结果页换了搜索词（点历史、点分区、点作者）时，输入框跟着变
  useEffect(() => {
    textRef.current = currentQuery
    setText(currentQuery)
  }, [currentQuery])

  useEffect(() => {
    if (!loggedIn) {
      setUnread(null)
      return
    }
    let cancelled = false
    const refresh = () => {
      if (document.hidden) return
      void ipc.messageUnread()
        .then((next) => { if (!cancelled) setUnread(next) })
        .catch(() => {})
    }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [loggedIn, user?.mid, messaging, setUnread])

  const submit = useCallback((rawWord?: string): void => {
    const word = (rawWord ?? inputRef.current?.value ?? textRef.current).trim()
    if (!word) return
    const seq = ++openSeq.current
    setFocused(false)
    inputRef.current?.blur()
    const link = localRef.current ? null : parseBiliJumpTarget(word)
    textRef.current = word
    setText(word)
    if (!link) {
      setOpening('')
      setQuery(word)
      return
    }
    const previousView = useAppStore.getState().view
    if (previousView.kind === 'watch' && previousView.track.key === link.bvid) {
      setOpening('')
      if (link.page !== undefined || link.atMs !== undefined) {
        seekCurrentWatch(link.atMs ?? 0, link.page)
      }
      textRef.current = currentQueryRef.current
      setText(currentQueryRef.current)
      return
    }
    setOpening(word)
    void ipc.videoBrief(link.bvid)
      .then((track) => {
        if (openSeq.current !== seq) return
        if (inputRef.current?.value.trim() !== word || useAppStore.getState().view !== previousView) return
        navigate({
          kind: 'watch',
          track,
          ...(link.page !== undefined ? { page: link.page } : {}),
          ...(link.atMs !== undefined ? { atMs: link.atMs } : {}),
        })
        textRef.current = currentQueryRef.current
        setText(currentQueryRef.current)
      })
      .catch((cause) => {
        if (openSeq.current !== seq) return
        if (inputRef.current?.value.trim() !== word || useAppStore.getState().view !== previousView) return
        toastFailure('打开视频链接', cause)
      })
      .finally(() => {
        if (openSeq.current === seq) setOpening('')
      })
  }, [navigate, setQuery])

  const handleSuggestExitUp = useCallback(() => {
    inputRef.current?.focus({ preventScroll: true })
  }, [])

  const handleSuggestScope = useCallback(() => {
    const word = (inputRef.current?.value ?? textRef.current).trim()
    setQuery(word, !localRef.current)
    if (word) {
      setFocused(false)
      inputRef.current?.blur()
    } else {
      inputRef.current?.focus()
    }
  }, [setQuery])

  const openAccount = (button: HTMLButtonElement): void => {
    const rect = button.getBoundingClientRect()
    const width = 280
    setSubmitMenu(null)
    setSiteMenu(null)
    setAccount({
      left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)),
      top: rect.bottom + 8,
      anchorTop: rect.top,
      trigger: button,
    })
  }

  const openSubmit = (button: HTMLButtonElement): void => {
    const rect = button.getBoundingClientRect()
    const width = 280
    setAccount(null)
    setSiteMenu(null)
    setSubmitMenu({
      left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)),
      top: rect.bottom + 8,
      anchorTop: rect.top,
      trigger: button,
    })
  }

  const openSiteMenu = (button: HTMLButtonElement): void => {
    const rect = button.getBoundingClientRect()
    const width = 240
    setAccount(null)
    setSubmitMenu(null)
    setSiteMenu({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
      top: rect.bottom + 8,
      anchorTop: rect.top,
      trigger: button,
    })
  }

  const accountItem = (label: string, icon: IconName, run: () => void) => (
    <button
      key={label}
      type="button"
      onClick={() => {
        setAccount(null)
        run()
      }}
      className="t flex h-10 w-full items-center gap-2.5 px-4 text-left text-[13px] text-[var(--text-2)] hover:bg-[var(--ga0)] hover:text-[var(--accent)]"
    >
      <Icon name={icon} size={20} />
      {label}
    </button>
  )

  return (
    <div
      onMouseDown={overlayTitleBar || windowsCaption ? dragTitleBar : undefined}
      className={`safe-top relative z-20 flex h-12 shrink-0 items-center gap-1.5 border-b border-hairline bg-[var(--panel-alt)] pr-2 sm:gap-2 sm:pr-3 md:gap-4 ${overlayTitleBar ? 'pl-[74px] md:pl-[80px]' : 'pl-2 sm:pl-3'}`}
    >
      <div className="flex min-w-0 shrink-0 items-center gap-1 sm:min-w-32 sm:gap-2 md:gap-4 lg:min-w-52">
        {canGoBack || viewing ? (
          <button
            type="button"
            onClick={goBack}
            aria-label="返回"
            title="返回"
            className="t press flex h-8 shrink-0 items-center gap-1 rounded-[6px] px-1 text-[14px] text-[var(--text-2)] hover:bg-[var(--panel-raised)] hover:text-[var(--accent)] sm:pr-2.5"
          >
            <Icon name="chevronLeft" size={18} />
            <span className="hidden sm:inline">返回</span>
          </button>
        ) : (
          <div className="pointer-events-none flex shrink-0 items-center gap-1">
            <BiliTvMark alt="oh-bilibili" className="sm:hidden" />
            <span className="hidden text-[16px] font-bold tracking-tight text-[var(--accent-strong)] sm:inline">oh-bilibili</span>
          </div>
        )}

        {/*
         * 站内导航只由左栏承担；顶栏这一颗只收没有站内实现的外部站点。
         * 窄窗没有左栏，同一个菜单顺带补上番剧与直播。
         */}
        {!viewing ? (
          <button
            type="button"
            data-site-menu-trigger
            onClick={(event) => siteMenu ? setSiteMenu(null) : openSiteMenu(event.currentTarget)}
            aria-label="哔哩哔哩网站"
            aria-expanded={siteMenu !== null}
            aria-haspopup="dialog"
            title="哔哩哔哩网站"
            className="t press flex h-8 shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-[13px] text-[var(--text-2)] hover:bg-[var(--panel-raised)] hover:text-[var(--accent)]"
          >
            <Icon name="external" size={15} />
            <span className="hidden lg:inline">哔哩哔哩网站</span>
          </button>
        ) : null}
      </div>

      <div
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          if (event.key === 'Escape') {
            if (!focused) return
            event.preventDefault()
            event.stopPropagation()
            inputRef.current?.focus({ preventScroll: true })
            setFocused(false)
            return
          }
          if (event.key !== 'ArrowDown' || event.target !== inputRef.current) return
          if (!focused) {
            event.preventDefault()
            setFocused(true)
            return
          }
          const first = event.currentTarget.querySelector<HTMLButtonElement>('[data-search-suggest-panel] button')
          if (!first) return
          event.preventDefault()
          first.focus()
        }}
        className="relative min-w-0 max-w-[520px] flex-1"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
          className="bili-focus-scale flex h-9 w-full min-w-0 items-center gap-1.5 rounded-[8px] border border-[var(--line)] bg-[var(--ga1)] px-2 focus-within:border-[var(--accent)] sm:gap-2 sm:px-3"
        >
          <Icon name="search" size={15} className="shrink-0 text-[var(--text-3)]" />
          <input
            ref={inputRef}
            value={text}
            onChange={(e) => {
              openSeq.current += 1
              setOpening('')
              textRef.current = e.target.value
              setText(e.target.value)
              setFocused(true)
            }}
            onClick={() => setFocused(true)}
            onFocus={() => setFocused(true)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
                event.preventDefault()
              }
            }}
            placeholder={local ? '搜索本地资料' : '搜索视频、UP 主'}
            aria-label="顶栏搜索"
            data-search-draft-changed={text.trim() !== currentQuery.trim() || undefined}
            className="min-w-0 flex-1 bg-transparent text-[14px] text-[var(--text-1)] outline-none placeholder:text-[var(--text-3)]"
          />
          {text ? (
            <button
              type="button"
              aria-label="清空搜索"
              title="清空搜索"
              onClick={() => {
                openSeq.current += 1
                setOpening('')
                textRef.current = ''
                setText('')
                inputRef.current?.focus()
              }}
              className="t flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-3)] hover:bg-[var(--panel-raised)] hover:text-[var(--text-1)]"
            >
              <Icon name="close" size={12} />
            </button>
          ) : focused ? null : (
            <span className="hidden shrink-0 sm:inline">
              <kbd className="kbd text-[11px] text-[var(--text-3)]">{searchKey}</kbd>
            </span>
          )}
          <button
            type="submit"
            disabled={opening !== '' && opening === text.trim()}
            className={[
              'bili-press flex h-7 shrink-0 items-center justify-center rounded-[6px] px-2 text-[12px] sm:min-w-16 sm:px-3 sm:text-[13px]',
              focused || text.trim()
                ? 'bg-[var(--accent-fill)] font-medium text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)]'
                : 'text-[var(--text-2)] hover:bg-[var(--ga2)] hover:text-[var(--text-1)]',
            ].join(' ')}
          >
            {target ? (opening === text.trim() ? '正在打开…' : '打开视频') : '搜索'}
          </button>
        </form>
        {focused && !target ? (
          <SearchSuggest
            query={text}
            local={local}
            onPick={submit}
            onExitUp={handleSuggestExitUp}
            onScope={handleSuggestScope}
          />
        ) : null}
        {cultureEnabled && target && (target.fromAv || target.atMs !== undefined) ? (
          <div
            data-bili-jump-hint
            role="status"
            className="bili-jump-hint pointer-events-none absolute left-0 right-0 top-[calc(100%+4px)] z-30 flex items-center gap-1.5 truncate rounded-[6px] border px-2.5 py-1 text-[11.5px] leading-[16px] text-[var(--text-2)] shadow-[var(--shadow-panel)]"
          >
            {target.atMs !== undefined ? (
              <span className="bili-jump-tag shrink-0 rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium leading-none">
                空降
              </span>
            ) : null}
            <span className="num truncate">
              {[
                target.fromAv && target.aid !== undefined ? `av${target.aid} -> ${target.bvid}` : null,
                target.page !== undefined ? `P${target.page}` : null,
                target.atMs !== undefined ? formatJumpClock(target.atMs) : null,
              ]
                .filter((part): part is string => part !== null)
                .join(' · ')}
            </span>
          </div>
        ) : null}
      </div>

      <div className="pointer-events-none ml-auto flex shrink-0 items-center gap-1.5 sm:gap-2 [&>*]:pointer-events-auto">
        <button
          type="button"
          onClick={() => navigate({ kind: 'messages' })}
          title="消息"
          aria-label={unread?.total ? `消息，${unread.total} 条未读` : '消息'}
          className="bili-icon-btn t press relative flex h-8 w-8 items-center justify-center rounded-[6px] text-[var(--text-2)] hover:bg-[var(--panel-raised)] hover:text-[var(--accent)]"
        >
          <Icon name="msgEnvelope" size={20} />
          {unread && unread.total > 0 ? (
            <span className="num absolute -right-1 -top-0.5 min-w-4 rounded-full bg-[var(--danger)] px-1 text-[11px] leading-4 text-[var(--status-on-fill)]">
              {unread.total > 99 ? '99+' : unread.total}
            </span>
          ) : null}
        </button>
        {/* 投稿本身在网页端完成，这里用 B 站式菜单把四个入口交给系统浏览器。
            它是次级动作，和搜索一样在中性状态下不抢品牌色。 */}
        <button
          type="button"
          onClick={(event) => submitMenu ? setSubmitMenu(null) : openSubmit(event.currentTarget)}
          aria-expanded={submitMenu !== null}
          aria-haspopup="dialog"
          className="bili-press hidden h-8 shrink-0 items-center gap-1.5 rounded-[4px] px-2.5 text-[13px] text-[var(--text-2)] hover:bg-[var(--panel-raised)] hover:text-[var(--text-1)] sm:flex"
        >
          <Icon name="uploadCloud" size={20} />
          投稿
        </button>
        {user ? (
          <button
            type="button"
            onClick={(event) => account ? setAccount(null) : openAccount(event.currentTarget)}
            title={user.uname}
            aria-label="账号菜单"
            aria-haspopup="dialog"
            aria-expanded={account !== null}
            className="bili-press"
          >
            <Avatar src={user.avatar} alt={user.uname} size={26} />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setAuthOpen(true)}
            className="bili-press flex h-7 items-center rounded-[6px] bg-[var(--accent-fill)] px-3 text-[13px] font-medium text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)]"
          >
            登录
          </button>
        )}
      </div>
      <AnchoredPanel
        anchor={siteMenu}
        onClose={() => setSiteMenu(null)}
        label="哔哩哔哩网站"
        width={240}
      >
        <div
          role="menu"
          data-site-menu
          className="py-1"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            const items = [
              ...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
            ]
            const at = items.indexOf(document.activeElement as HTMLButtonElement)
            if (at < 0) return
            event.preventDefault()
            const step = event.key === 'ArrowDown' ? 1 : -1
            items[(at + step + items.length) % items.length]?.focus()
          }}
        >
          {narrow ? (
            <>
              <button
                type="button"
                role="menuitem"
                data-site-kind="bangumi"
                onClick={() => {
                  setSiteMenu(null)
                  navigate({ kind: 'bangumi' })
                }}
                className="t flex h-9 w-full items-center gap-2.5 px-3 text-left text-[13px] text-[var(--text-2)] hover:bg-[var(--ga0)] hover:text-[var(--accent)]"
              >
                <Icon name="bangumiClapper" size={20} />
                番剧
              </button>
              <button
                type="button"
                role="menuitem"
                data-site-kind="live"
                onClick={() => {
                  setSiteMenu(null)
                  navigate({ kind: 'live' })
                }}
                className="t flex h-9 w-full items-center gap-2.5 px-3 text-left text-[13px] text-[var(--text-2)] hover:bg-[var(--ga0)] hover:text-[var(--accent)]"
              >
                <Icon name="liveCamera" size={20} />
                直播
              </button>
              <div className="my-1 h-px bg-hairline" />
            </>
          ) : null}
          {EXTERNAL_SITES.map((site) => (
            <button
              key={site.label}
              type="button"
              role="menuitem"
              data-site-url={site.url}
              onClick={() => {
                setSiteMenu(null)
                void ipc.openExternal(site.url).catch((cause) => toastFailure(`打开${site.label}`, cause))
              }}
              className="t flex h-9 w-full items-center gap-2.5 px-3 text-left text-[13px] text-[var(--text-2)] hover:bg-[var(--ga0)] hover:text-[var(--accent)]"
            >
              <Icon name={site.icon} size={20} />
              <span className="min-w-0 flex-1 truncate">{site.label}</span>
              <Icon name="external" size={12} className="text-[var(--text-3)]" />
            </button>
          ))}
        </div>
      </AnchoredPanel>
      {windowsCaption && <WindowsCaption />}
      <AnchoredPanel anchor={submitMenu} onClose={() => setSubmitMenu(null)} label="投稿" width={280}>
        <div className="grid grid-cols-2 gap-1 p-2">
          {(
            [
              ['视频投稿', 'bangumiClapper', 'https://member.bilibili.com/platform/upload/video/frame'],
              ['专栏投稿', 'creatorPen', 'https://member.bilibili.com/platform/upload/text/edit'],
              ['动态投稿', 'feedPaperplane', 'https://t.bilibili.com/'],
              ['直播开播', 'liveCamera', 'https://link.bilibili.com/p/center/index'],
            ] as const
          ).map(([label, icon, url]) => (
            <button
              key={label}
              type="button"
              onClick={() => {
                void ipc.openExternal(url).catch((cause) => toastFailure('打开投稿页', cause))
                setSubmitMenu(null)
              }}
              className="t press flex h-[68px] flex-col items-center justify-center gap-1.5 rounded-[6px] text-[12px] text-[var(--text-2)] hover:bg-[var(--ga0)] hover:text-[var(--accent)]"
            >
              <Icon name={icon} size={20} />
              {label}
            </button>
          ))}
        </div>
      </AnchoredPanel>
      <AnchoredPanel anchor={account} onClose={() => setAccount(null)} label="账号菜单" width={280}>
        {user ? (
          <>
            <div className="px-4 pb-3 pt-4">
              <div className="flex items-center gap-3">
                <Avatar src={user.avatar} alt={user.uname} size={44} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[15px] font-medium text-[var(--text-1)]">{user.uname}</span>
                    <LevelBadge level={user.level} />
                  </div>
                  <span className="num mt-1 flex items-center gap-1 text-[12px] text-[var(--text-3)]">
                    <Icon name="coin" size={13} className="text-[var(--accent)]" />
                    {user.coins.toFixed(1)} 硬币
                  </span>
                </div>
              </div>
            </div>
            <div className="border-t border-hairline py-1">
              {accountItem('个人空间', PERSONAL_NAV.profile.icon, () =>
                navigate({ kind: 'author', name: user.uname, mid: user.mid }),
              )}
              {accountItem(PERSONAL_NAV.favs.label, PERSONAL_NAV.favs.icon, () => navigate(PERSONAL_NAV.favs.view))}
              {accountItem(PERSONAL_NAV.history.label, PERSONAL_NAV.history.icon, () => navigate(PERSONAL_NAV.history.view))}
              {accountItem('投稿管理', 'uploadCloud', () => {
                void ipc
                  .openExternal('https://member.bilibili.com/platform/upload-manager/article')
                  .catch((cause) => toastFailure('打开投稿管理', cause))
              })}
              {accountItem('创作中心', 'creatorPen', () => {
                void ipc
                  .openExternal('https://member.bilibili.com/platform/home')
                  .catch((cause) => toastFailure('打开创作中心', cause))
              })}
              {accountItem(PERSONAL_NAV.settings.label, PERSONAL_NAV.settings.icon, () => navigate(PERSONAL_NAV.settings.view))}
            </div>
            <div className="border-t border-hairline py-1">
              <button
                type="button"
                onClick={() => {
                  setAccount(null)
                  void useAuthStore.getState().logout()
                }}
                className="t flex h-10 w-full items-center gap-2.5 px-4 text-left text-[13px] text-[var(--text-2)] hover:bg-[var(--ga0)] hover:text-[var(--accent)]"
              >
                <Icon name="logout" size={16} className="mx-0.5" />
                退出登录
              </button>
            </div>
          </>
        ) : null}
      </AnchoredPanel>
    </div>
  )
}
