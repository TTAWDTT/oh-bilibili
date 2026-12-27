import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { toastDone, toastFailure, toastInfo } from '../../app/notice'
import type { Track } from '../../shared/lib/contract'
import * as ipc from '../../shared/lib/ipc'
import type { SubtitleBounds } from '../player/danmakuSubtitles'
import { filterCues, subtitleLanguage, toBilingualSrt, toPlainText, toSrt } from './subtitleTools'
import { setSubtitleSearchHandler } from './watchActions'

const SUBTITLE_PREF_KEY = 'oh-bilibili:subtitle-pref'
type SubtitlePref = { enabled: boolean; lan: string | null }

function loadSubtitlePref(): SubtitlePref {
  try {
    const raw = localStorage.getItem(SUBTITLE_PREF_KEY)
    if (!raw) return { enabled: false, lan: null }
    const parsed = JSON.parse(raw) as Partial<SubtitlePref>
    return {
      enabled: parsed.enabled === true,
      lan: typeof parsed.lan === 'string' && parsed.lan.length > 0 ? parsed.lan : null,
    }
  } catch {
    return { enabled: false, lan: null }
  }
}

function saveSubtitlePref(pref: SubtitlePref): void {
  try {
    localStorage.setItem(SUBTITLE_PREF_KEY, JSON.stringify(pref))
  } catch {
    /* 无痕或受限环境 */
  }
}

export interface WatchSubtitlesOptions {
  track: Track
  cid: number | undefined
  currentPage: number
  subtitleTracks: ipc.SubtitleTrack[]
  now: number
  switchingPart: boolean
  danmakuOn: boolean
  preferDanmaku: boolean
  controlsVisible: boolean
  cinema: boolean
  osFullscreen: boolean
  frameRef: RefObject<HTMLDivElement | null>
  closeMenu: () => void
  finishMenuSelection: () => void
}

export interface WatchSubtitlesState {
  subTrack: string | null
  selectSubTrack: (lan: string | null) => void
  toggleSubtitles: () => void
  subCues: ipc.SubtitleCue[] | null
  subLoadFailed: boolean
  loadSubCues: (lan: string | null) => Promise<ipc.SubtitleCue[]>
  cue: ipc.SubtitleCue | null
  subtitleRef: RefObject<HTMLSpanElement | null>
  subtitleBounds: SubtitleBounds | null
  protectSubtitle: boolean
  subSearchOpen: boolean
  setSubSearchOpen: (open: boolean) => void
  subQuery: string
  setSubQuery: (query: string) => void
  matchedCues: ipc.SubtitleCue[] | null
  openSubtitleSearch: () => void
  primaryTrack: ipc.SubtitleTrack | undefined
  translations: ipc.SubtitleTrack[]
  exportBilingual: (primary: ipc.SubtitleTrack, secondary: ipc.SubtitleTrack) => Promise<void>
  exportSubtitles: (extension: 'srt' | 'txt') => Promise<void>
}

/**
 * 观看页字幕轨状态、按需拉取、当前台词定位、字幕避让区域测量以及搜索/导出。
 */
export function useWatchSubtitles({
  track,
  cid,
  currentPage,
  subtitleTracks,
  now,
  switchingPart,
  danmakuOn,
  preferDanmaku,
  controlsVisible,
  cinema,
  osFullscreen,
  frameRef,
  closeMenu,
  finishMenuSelection,
}: WatchSubtitlesOptions): WatchSubtitlesState {
  /**
   * 字幕：开着哪一轨（null 表示关）。台词只在打开时取一次，
   * 不在每次进视频都白拉一份 JSON——多数字幕轨是 AI 生成的长列表。
   */
  const [subTrack, setSubTrack] = useState<string | null>(null)
  const subtitlePrefRef = useRef<SubtitlePref>(loadSubtitlePref())
  const [loadedSub, setLoadedSub] = useState<{
    lan: string | null
    cid: number | undefined
    cues: ipc.SubtitleCue[]
  } | null>(null)
  const [subLoadFailed, setSubLoadFailed] = useState(false)

  const selectSubTrack = (lan: string | null): void => {
    const nextPref: SubtitlePref = {
      enabled: lan !== null,
      lan: lan ?? subtitlePrefRef.current.lan,
    }
    subtitlePrefRef.current = nextPref
    setSubTrack(lan)
    saveSubtitlePref(nextPref)
  }

  const toggleSubtitles = (): void => {
    if (subTrack !== null) {
      selectSubTrack(null)
    } else {
      const selected = subtitleTracks.find((t) => t.lan === subtitlePrefRef.current.lan) ?? subtitleTracks[0]
      if (selected) selectSubTrack(selected.lan)
    }
  }

  /** 搜索面板开着。关掉后台词和搜索词都留着，菜单里的导出还要按搜索词筛。 */
  const [subSearchOpen, setSubSearchOpen] = useState(false)
  const [subQuery, setSubQuery] = useState('')

  const subCues =
    loadedSub && loadedSub.cid === cid && loadedSub.lan === subTrack
      ? loadedSub.cues
      : null

  // 字幕偏好跨分 P、线路恢复和视频保持：用户开过字幕就沿用其语言，回退时绝不覆盖原偏好语言。
  useEffect(() => {
    if (subtitleTracks.length === 0) {
      setSubTrack(null)
      return
    }
    const pref = subtitlePrefRef.current
    if (!pref.enabled) {
      setSubTrack(null)
      return
    }
    const match =
      (pref.lan ? subtitleTracks.find((t) => t.lan === pref.lan) : undefined) ??
      subtitleTracks.find((t) => t.lan.startsWith('zh')) ??
      subtitleTracks[0]
    if (match) setSubTrack(match.lan)
  }, [subtitleTracks])

  /** 当前该显示哪句字幕。台词按开始时间升序，取最后一条已经开始的。 */
  const cue = (() => {
    // 搜索面板取来的台词也放在 subCues 里，没开字幕时不能顺带显示到画面上。
    if (subTrack === null || !subCues || subCues.length === 0) return null
    const at = now
    let lo = 0
    let hi = subCues.length - 1
    let hit: ipc.SubtitleCue | null = null
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const line = subCues[mid]!
      if (line.at_ms <= at) {
        hit = line
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    // 已经过了这句的结束时间就是空档，不该把上一句一直挂着。
    return hit && at <= hit.end_ms ? hit : null
  })()

  const subtitleRef = useRef<HTMLSpanElement>(null)
  const [subtitleBounds, setSubtitleBounds] = useState<SubtitleBounds | null>(null)
  const protectSubtitle = !!cue && danmakuOn && !preferDanmaku
  useLayoutEffect(() => {
    const frame = frameRef.current
    const caption = subtitleRef.current
    if (!protectSubtitle || !frame || !caption) return
    const measure = () => {
      const rect = caption.getBoundingClientRect()
      const origin = frame.getBoundingClientRect()
      setSubtitleBounds({
        left: rect.left - origin.left,
        right: rect.right - origin.left,
        top: rect.top - origin.top,
        bottom: rect.bottom - origin.top,
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(caption)
    observer.observe(frame)
    return () => observer.disconnect()
  }, [protectSubtitle, controlsVisible, cinema, osFullscreen, frameRef])

  /** 在途的字幕请求编号。换轨、换 P 或再取一次时作废旧响应，迟到的默认轨不能盖掉刚选的轨。 */
  const subRequest = useRef(0)
  const loadSubCues = async (lan: string | null): Promise<ipc.SubtitleCue[]> => {
    const request = ++subRequest.current
    const requestCid = cid
    setSubLoadFailed(false)
    setLoadedSub(null)
    try {
      const cues = await ipc.watchSubtitles(track.key, lan, requestCid)
      if (request === subRequest.current) setLoadedSub({ lan, cid: requestCid, cues })
      return cues
    } catch (cause) {
      if (request === subRequest.current) {
        setLoadedSub(null)
        setSubLoadFailed(true)
      }
      throw cause
    }
  }

  // 换视频、换 P 或卸载时作废仍在途的字幕请求（含搜索弹窗在未开字幕时发起的拉取）。
  useEffect(() => () => {
    subRequest.current += 1
  }, [track.key, cid])

  // 打开字幕时取台词；关掉就清空，且仅在当前分 P 存在该轨时发起请求，避免换 P 时发出重复请求。
  useEffect(() => {
    if (subTrack === null) {
      setSubLoadFailed(false)
      setLoadedSub((current) => (current?.lan === null && current.cid === cid ? current : null))
      return
    }
    if (!subtitleTracks.some((t) => t.lan === subTrack)) return
    void loadSubCues(subTrack).catch(() => {})
    return () => {
      subRequest.current += 1
    }
    // 字幕按 P 分，切 P 必须重取：语言代码通常一样，少了 cid 就会一直挂着上一集。
  }, [subTrack, subtitleTracks, track.key, cid])

  // 换 P：搜索面板关掉，上一 P 的搜索词不带走。
  useEffect(() => {
    setSubSearchOpen(false)
    setSubQuery('')
    setSubLoadFailed(false)
  }, [cid])

  /** 搜索要看台词：没开字幕就按后端默认（中文优先）取一份，没有字幕轨的视频取回来就是空的。 */
  const openSubtitleSearch = (): void => {
    if (switchingPart) return
    closeMenu()
    setSubSearchOpen(true)
    if (subCues === null) void loadSubCues(subTrack).catch(() => {})
  }

  const primaryTrack =
    subtitleTracks.find((item) => item.lan === subTrack) ??
    subtitleTracks.find((item) => item.lan.startsWith('zh')) ??
    subtitleTracks[0]
  const translations = primaryTrack
    ? subtitleTracks.filter((item) => subtitleLanguage(item) !== subtitleLanguage(primaryTrack))
    : []

  const exportBilingual = async (primary: ipc.SubtitleTrack, secondary: ipc.SubtitleTrack): Promise<void> => {
    finishMenuSelection()
    try {
      const cachedPrimary =
        loadedSub && loadedSub.cid === cid && loadedSub.lan === primary.lan
          ? loadedSub.cues
          : null
      const [original, translation] = await Promise.all([
        cachedPrimary ?? ipc.watchSubtitles(track.key, primary.lan, cid),
        ipc.watchSubtitles(track.key, secondary.lan, cid),
      ])
      const empty = original.length === 0 ? primary : translation.length === 0 ? secondary : null
      if (empty) throw new Error(`「${empty.label || empty.lan}」没有可导出的台词`)
      const content = toBilingualSrt(original, translation, subQuery)
      if (!content.trim()) {
        toastInfo('当前没有可导出的字幕')
        return
      }
      const name = `[${track.key} P${currentPage} ${primary.lan}+${secondary.lan}] ${track.title}`
      const path = await ipc.saveSubtitleText(name, content, 'srt')
      toastDone('双语字幕已导出', path)
    } catch (cause) {
      toastFailure('导出双语字幕', cause)
    }
  }

  const matchedCues = useMemo(() => (subCues && subQuery ? filterCues(subCues, subQuery) : null), [subCues, subQuery])

  const exportSubtitles = async (extension: 'srt' | 'txt'): Promise<void> => {
    finishMenuSelection()
    try {
      const cues = subCues ?? (await loadSubCues(subTrack))
      const lines = subQuery ? filterCues(cues, subQuery) : cues
      if (lines.length === 0) {
        toastInfo('当前没有可导出的字幕')
        return
      }
      const content = extension === 'srt' ? toSrt(lines) : toPlainText(lines)
      const path = await ipc.saveSubtitleText(`${track.title} [${track.key}]`, content, extension)
      toastDone('字幕已导出', path)
    } catch (cause) {
      toastFailure('导出字幕', cause)
    }
  }

  const openSearchRef = useRef(openSubtitleSearch)
  openSearchRef.current = openSubtitleSearch
  useEffect(() => {
    setSubtitleSearchHandler(() => openSearchRef.current())
    return () => setSubtitleSearchHandler(null)
  }, [])

  return {
    subTrack,
    selectSubTrack,
    toggleSubtitles,
    subCues,
    subLoadFailed,
    loadSubCues,
    cue,
    subtitleRef,
    subtitleBounds,
    protectSubtitle,
    subSearchOpen,
    setSubSearchOpen,
    subQuery,
    setSubQuery,
    matchedCues,
    openSubtitleSearch,
    primaryTrack,
    translations,
    exportBilingual,
    exportSubtitles,
  }
}
