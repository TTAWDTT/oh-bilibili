import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FocusEvent as ReactFocusEvent, RefObject } from 'react'

export type VirtualWindowInput = {
  /** Total number of items in the flat list. */
  count: number
  /** Current scrollTop of the scroll container (px). */
  scrollTop: number
  /** Visible height of the scroll container (px). */
  viewportHeight: number
  /** Fixed or fallback height per item (px). Used when `offsets` is omitted or mismatched. */
  itemHeight: number
  /** Extra items rendered before and after the visible range. */
  overscan?: number | undefined
  /** Top offset of the list relative to the scroll container content top (px). */
  listOffset?: number | undefined
  /**
   * Optional prefix-sum offsets array of length `count + 1`, where item `i`
   * spans `[offsets[i], offsets[i + 1])` and `offsets[count]` is total height.
   */
  offsets?: readonly number[] | undefined
}

export type VirtualWindow = {
  /** Inclusive start index of rendered items (includes overscan). */
  startIndex: number
  /** Exclusive end index of rendered items (includes overscan). */
  endIndex: number
  /** Inclusive start index of items intersecting the viewport. */
  visibleStart: number
  /** Exclusive end index of items intersecting the viewport. */
  visibleEnd: number
  /** Space reserved above the rendered slice (px). */
  offsetTop: number
  /** Space reserved below the rendered slice (px). */
  offsetBottom: number
  /** Total height of the full list (px). */
  totalHeight: number
}

export type ScrollToIndexInput = {
  index: number
  count: number
  itemHeight: number
  viewportHeight: number
  scrollTop: number
  listOffset?: number | undefined
  offsets?: readonly number[] | undefined
  align?: 'start' | 'nearest' | undefined
  insetTop?: number | undefined
}

export type UseVirtualWindowOptions = {
  count: number
  enabled: boolean
  scrollRef: RefObject<HTMLElement | null>
  /** Fixed or estimated item height (px). */
  itemHeight: number
  /** Optional per-index estimated height (px) for heterogeneous items (e.g. headers + rows). */
  getItemHeight?: ((index: number) => number) | undefined
  /** Optional stable key per index so measured heights survive filtering/reordering. */
  getItemKey?: ((index: number) => string | number) | undefined
  overscan?: number | undefined
  /** Fallback viewport height used before ResizeObserver fires (px). */
  defaultViewportHeight?: number | undefined
  /** Extra value that forces re-measuring `listOffset` when header content above the list changes. */
  offsetKey?: string | number | boolean | undefined
}

export type VirtualWindowHandle = VirtualWindow & {
  listRef: RefObject<HTMLDivElement | null>
  /** Index of a focused row mounted above the slice to preserve keyboard focus, or null. */
  pinnedBefore: number | null
  /** Index of a focused row mounted below the slice to preserve keyboard focus, or null. */
  pinnedAfter: number | null
  /** Y offset of an item relative to the list top (px). */
  getItemOffset: (index: number) => number
  /** Register/unregister a rendered slot DOM node for dynamic height measurement. */
  measureElement: (index: number, node: HTMLElement | null) => void
  /** Call from the scroll container's `onScroll` handler with `event.currentTarget.scrollTop`. */
  onScroll: (scrollTop: number) => void
  /** Attach to the list container to keep the focused row mounted when scrolled off-screen. */
  onFocusCapture: (event: ReactFocusEvent<HTMLElement>) => void
  /** Attach to the list container to release the pinned row when focus leaves the list. */
  onBlurCapture: (event: ReactFocusEvent<HTMLElement>) => void
  /** Programmatically scroll an item into view and immediately sync the window state. */
  scrollToIndex: (index: number, align?: 'start' | 'nearest', insetTop?: number) => void
  /** Pull the latest scrollTop from `scrollRef` (e.g. after imperative scroll restoration). */
  syncFromDom: () => void
}

const DEFAULT_OVERSCAN = 6
const DEFAULT_VIEWPORT_HEIGHT = 800

function normalizeCount(count: number): number {
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
}

function normalizePositive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function normalizeNonNegative(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0
}

/** Build a prefix-sum offset array of length `heights.length + 1`. */
export function buildItemOffsets(heights: readonly number[]): number[] {
  const offsets = new Array<number>(heights.length + 1)
  offsets[0] = 0
  let total = 0
  for (let i = 0; i < heights.length; i += 1) {
    const raw = heights[i] ?? 0
    if (Number.isFinite(raw) && raw > 0) total += raw
    offsets[i + 1] = total
  }
  return offsets
}

/** Binary-search the item index containing `target` (clamped to `[0, count - 1]`). */
export function findOffsetIndex(offsets: readonly number[], target: number): number {
  const count = Math.max(0, offsets.length - 1)
  if (count === 0) return 0
  let lo = 0
  let hi = count - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if ((offsets[mid + 1] ?? 0) <= target) lo = mid + 1
    else hi = mid
  }
  return lo
}

function findFirstOffsetAtOrAfter(offsets: readonly number[], count: number, target: number): number {
  let lo = 0
  let hi = count
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if ((offsets[mid] ?? 0) < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

function hasValidOffsets(offsets: readonly number[] | undefined, count: number): offsets is readonly number[] {
  return offsets !== undefined && offsets.length === count + 1
}

function offsetAt(offsets: readonly number[] | undefined, index: number, itemHeight: number): number {
  if (offsets !== undefined) return offsets[index] ?? 0
  return index * itemHeight
}

/**
 * Pure window calculation for fixed-height or variable-height lists.
 * Runs in O(1) for fixed height and O(log N) when `offsets` is provided.
 */
export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindow {
  const count = normalizeCount(input.count)
  if (count === 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      visibleStart: 0,
      visibleEnd: 0,
      offsetTop: 0,
      offsetBottom: 0,
      totalHeight: 0,
    }
  }

  const itemHeight = normalizePositive(input.itemHeight, 1)
  const overscan = normalizeNonNegative(input.overscan === undefined ? DEFAULT_OVERSCAN : Math.floor(input.overscan))
  const viewportHeight = normalizeNonNegative(input.viewportHeight)
  const listOffset = normalizeNonNegative(input.listOffset)
  const scrollTop = Number.isFinite(input.scrollTop) ? input.scrollTop : 0
  const offsets = hasValidOffsets(input.offsets, count) ? input.offsets : undefined
  const totalHeight = offsets ? (offsets[count] ?? 0) : count * itemHeight

  const rawStart = scrollTop - listOffset
  const rawEnd = rawStart + viewportHeight

  // List is completely below the viewport: keep visible range empty and pre-render top overscan.
  if (rawEnd <= 0) {
    const endIndex = Math.min(count, overscan)
    const offsetBottom = Math.max(0, totalHeight - offsetAt(offsets, endIndex, itemHeight))
    return {
      startIndex: 0,
      endIndex,
      visibleStart: 0,
      visibleEnd: 0,
      offsetTop: 0,
      offsetBottom,
      totalHeight,
    }
  }

  const maxScroll = Math.max(0, totalHeight - viewportHeight)
  const clampedStart = Math.max(0, Math.min(rawStart, maxScroll))
  const clampedEnd = Math.min(totalHeight, Math.max(clampedStart, rawEnd))

  let visibleStart: number
  let visibleEnd: number
  if (offsets) {
    visibleStart = findOffsetIndex(offsets, clampedStart)
    visibleEnd = Math.min(count, Math.max(visibleStart + 1, findFirstOffsetAtOrAfter(offsets, count, clampedEnd)))
  } else {
    visibleStart = Math.min(count - 1, Math.floor(clampedStart / itemHeight))
    visibleEnd = Math.min(count, Math.max(visibleStart + 1, Math.ceil(clampedEnd / itemHeight)))
  }

  const startIndex = Math.max(0, visibleStart - overscan)
  const endIndex = Math.min(count, visibleEnd + overscan)
  const offsetTop = offsetAt(offsets, startIndex, itemHeight)
  const renderedBottom = offsetAt(offsets, endIndex, itemHeight)
  const offsetBottom = Math.max(0, totalHeight - renderedBottom)

  return {
    startIndex,
    endIndex,
    visibleStart,
    visibleEnd,
    offsetTop,
    offsetBottom,
    totalHeight,
  }
}

/** Pure scrollTop calculator to align an item at the top or nearest visible edge. */
export function computeScrollTopForIndex(input: ScrollToIndexInput): number {
  const count = normalizeCount(input.count)
  if (count === 0) return 0
  const index = Math.max(0, Math.min(count - 1, Math.floor(input.index)))
  const itemHeight = normalizePositive(input.itemHeight, 1)
  const viewportHeight = normalizeNonNegative(input.viewportHeight)
  const listOffset = normalizeNonNegative(input.listOffset)
  const scrollTop = Number.isFinite(input.scrollTop) ? Math.max(0, input.scrollTop) : 0
  const insetTop = normalizeNonNegative(input.insetTop)
  const offsets = hasValidOffsets(input.offsets, count) ? input.offsets : undefined
  const totalHeight = offsets ? (offsets[count] ?? 0) : count * itemHeight
  const itemTop = listOffset + offsetAt(offsets, index, itemHeight)
  const itemBottom = listOffset + offsetAt(offsets, index + 1, itemHeight)
  const maxScrollTop = Math.max(0, listOffset + totalHeight - viewportHeight)

  if ((input.align ?? 'start') === 'nearest') {
    if (itemTop >= scrollTop && itemBottom <= scrollTop + viewportHeight) {
      return Math.min(scrollTop, maxScrollTop)
    }
    if (itemTop < scrollTop) {
      return Math.max(0, Math.min(maxScrollTop, itemTop - insetTop))
    }
    return Math.max(0, Math.min(maxScrollTop, itemBottom - viewportHeight))
  }

  return Math.max(0, Math.min(maxScrollTop, itemTop - insetTop))
}

function sameWindowSlice(a: VirtualWindow, b: VirtualWindow): boolean {
  return (
    a.startIndex === b.startIndex &&
    a.endIndex === b.endIndex &&
    a.offsetTop === b.offsetTop &&
    a.offsetBottom === b.offsetBottom &&
    a.totalHeight === b.totalHeight
  )
}

function readBorderBoxHeight(entry: ResizeObserverEntry): number {
  const box = entry.borderBoxSize
  const first = Array.isArray(box) ? box[0] : box
  if (first && Number.isFinite(first.blockSize) && first.blockSize > 0) return first.blockSize
  const rectHeight = entry.contentRect.height
  return Number.isFinite(rectHeight) && rectHeight > 0 ? rectHeight : 0
}

/**
 * Windowing hook backed by an external scroll container (`scrollRef`).
 * Reads only `scrollTop` during scroll events and uses one shared ResizeObserver
 * to measure viewport size and dynamic row heights outside the scroll hot path.
 */
export function useVirtualWindow({
  count,
  enabled,
  scrollRef,
  itemHeight,
  getItemHeight,
  getItemKey,
  overscan = DEFAULT_OVERSCAN,
  defaultViewportHeight = DEFAULT_VIEWPORT_HEIGHT,
  offsetKey,
}: UseVirtualWindowOptions): VirtualWindowHandle {
  const listRef = useRef<HTMLDivElement | null>(null)
  const [viewportHeight, setViewportHeight] = useState(defaultViewportHeight)
  const [listOffset, setListOffset] = useState(0)
  const [committedScrollTop, setCommittedScrollTop] = useState(0)
  const [measureVersion, setMeasureVersion] = useState(0)
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null)

  const scrollTopRef = useRef(0)
  const viewportHeightRef = useRef(defaultViewportHeight)
  const listOffsetRef = useRef(0)
  const countRef = useRef(count)
  countRef.current = count
  const itemHeightRef = useRef(itemHeight)
  itemHeightRef.current = itemHeight
  const overscanRef = useRef(overscan)
  overscanRef.current = overscan
  const getItemHeightRef = useRef(getItemHeight)
  getItemHeightRef.current = getItemHeight
  const getItemKeyRef = useRef(getItemKey)
  getItemKeyRef.current = getItemKey

  const measuredRef = useRef<Map<string | number, number>>(new Map())
  const observedNodesRef = useRef<Map<number, HTMLElement>>(new Map())
  const nodeIndexRef = useRef<WeakMap<Element, number>>(new WeakMap())
  const rowObserverRef = useRef<ResizeObserver | null>(null)

  const hasVariableHeights = getItemHeight !== undefined || measureVersion > 0
  const offsets = useMemo(() => {
    if (!enabled || count === 0 || !hasVariableHeights) return undefined
    const measured = measuredRef.current
    const heights = new Array<number>(count)
    for (let i = 0; i < count; i += 1) {
      const key = getItemKey ? getItemKey(i) : i
      const recorded = measured.get(key)
      heights[i] = recorded ?? (getItemHeight ? getItemHeight(i) : itemHeight)
    }
    return buildItemOffsets(heights)
    // measureVersion intentionally triggers rebuild when ResizeObserver updates measuredRef.
  }, [count, enabled, getItemHeight, getItemKey, hasVariableHeights, itemHeight, measureVersion])

  const offsetsRef = useRef(offsets)
  offsetsRef.current = offsets

  const effectiveViewportHeight = viewportHeight > 0 ? viewportHeight : defaultViewportHeight

  const currentWindow = useMemo<VirtualWindow>(() => {
    if (!enabled) {
      return {
        startIndex: 0,
        endIndex: count,
        visibleStart: 0,
        visibleEnd: count,
        offsetTop: 0,
        offsetBottom: 0,
        totalHeight: 0,
      }
    }
    return computeVirtualWindow({
      count,
      scrollTop: committedScrollTop,
      viewportHeight: effectiveViewportHeight,
      itemHeight,
      overscan,
      listOffset,
      offsets,
    })
  }, [committedScrollTop, count, effectiveViewportHeight, enabled, itemHeight, listOffset, offsets, overscan])

  const windowRef = useRef(currentWindow)
  windowRef.current = currentWindow

  const measureListOffset = useCallback(() => {
    const scrollEl = scrollRef.current
    const listEl = listRef.current
    if (!scrollEl || !listEl) return
    const nextOffset = Math.max(
      0,
      Math.round(listEl.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop),
    )
    if (nextOffset !== listOffsetRef.current) {
      listOffsetRef.current = nextOffset
      setListOffset(nextOffset)
    }
  }, [scrollRef])

  // Observe scroll container viewport size and recompute listOffset when it resizes.
  useEffect(() => {
    if (!enabled) return
    const scrollEl = scrollRef.current
    if (!scrollEl) return
    const updateViewport = () => {
      const nextHeight = scrollEl.clientHeight
      if (nextHeight > 0 && nextHeight !== viewportHeightRef.current) {
        viewportHeightRef.current = nextHeight
        setViewportHeight(nextHeight)
      }
      measureListOffset()
    }
    updateViewport()
    const observer = new ResizeObserver(updateViewport)
    observer.observe(scrollEl)
    return () => observer.disconnect()
  }, [enabled, measureListOffset, scrollRef])

  // Re-measure listOffset whenever header/toolbar state above the list changes.
  useLayoutEffect(() => {
    if (!enabled) return
    measureListOffset()
  }, [enabled, measureListOffset, offsetKey, count])

  // Keep a single shared ResizeObserver for dynamic row heights.
  useEffect(() => {
    if (!enabled) return
    const observer = new ResizeObserver((entries) => {
      const measured = measuredRef.current
      const activeCount = countRef.current
      const activeOffsets = offsetsRef.current
      const scrollEl = scrollRef.current
      const relativeScrollTop = scrollTopRef.current - listOffsetRef.current
      let changed = false
      let scrollDelta = 0

      for (const entry of entries) {
        const index = nodeIndexRef.current.get(entry.target)
        if (index === undefined || index < 0 || index >= activeCount) continue
        const nextHeight = Math.round(readBorderBoxHeight(entry))
        if (nextHeight <= 0) continue
        const key = getItemKeyRef.current ? getItemKeyRef.current(index) : index
        const estimate = getItemHeightRef.current ? getItemHeightRef.current(index) : itemHeightRef.current
        const prevHeight = measured.get(key) ?? estimate
        if (Math.abs(nextHeight - prevHeight) < 1) continue
        measured.set(key, nextHeight)
        changed = true

        // Preserve visible position if a row completely above the viewport changed height.
        if (scrollEl && scrollEl.scrollTop > 0) {
          const itemBottom = activeOffsets
            ? (activeOffsets[index + 1] ?? 0)
            : (index + 1) * itemHeightRef.current
          if (itemBottom <= relativeScrollTop + 0.5) {
            scrollDelta += nextHeight - prevHeight
          }
        }
      }

      if (measured.size > activeCount + 500) {
        const keep = new Map<string | number, number>()
        for (let i = 0; i < activeCount; i += 1) {
          const key = getItemKeyRef.current ? getItemKeyRef.current(i) : i
          const value = measured.get(key)
          if (value !== undefined) keep.set(key, value)
        }
        measuredRef.current = keep
      }

      if (changed) {
        if (scrollEl && scrollDelta !== 0) {
          scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + scrollDelta)
          scrollTopRef.current = scrollEl.scrollTop
          setCommittedScrollTop(scrollEl.scrollTop)
        }
        setMeasureVersion((v) => v + 1)
      }
    })

    rowObserverRef.current = observer
    for (const [index, node] of observedNodesRef.current) {
      nodeIndexRef.current.set(node, index)
      observer.observe(node)
    }

    return () => {
      observer.disconnect()
      if (rowObserverRef.current === observer) rowObserverRef.current = null
    }
  }, [enabled, scrollRef])

  // Clear stale focused index when list shrinks past it or virtualization turns off.
  useEffect(() => {
    if (!enabled || focusedIndex === null) return
    if (focusedIndex >= count) setFocusedIndex(null)
  }, [count, enabled, focusedIndex])

  const measureElement = useCallback((index: number, node: HTMLElement | null) => {
    const prevNode = observedNodesRef.current.get(index)
    const observer = rowObserverRef.current
    if (prevNode && prevNode !== node) {
      observer?.unobserve(prevNode)
      nodeIndexRef.current.delete(prevNode)
      observedNodesRef.current.delete(index)
    }
    if (node) {
      observedNodesRef.current.set(index, node)
      nodeIndexRef.current.set(node, index)
      observer?.observe(node)
    }
  }, [])

  const applyScrollTop = useCallback((nextScrollTop: number) => {
    scrollTopRef.current = nextScrollTop
    if (!enabled) return
    const nextWindow = computeVirtualWindow({
      count: countRef.current,
      scrollTop: nextScrollTop,
      viewportHeight: viewportHeightRef.current > 0 ? viewportHeightRef.current : defaultViewportHeight,
      itemHeight: itemHeightRef.current,
      overscan: overscanRef.current,
      listOffset: listOffsetRef.current,
      offsets: offsetsRef.current,
    })
    if (!sameWindowSlice(windowRef.current, nextWindow)) {
      windowRef.current = nextWindow
      setCommittedScrollTop(nextScrollTop)
    }
  }, [defaultViewportHeight, enabled])

  const syncFromDom = useCallback(() => {
    const scrollEl = scrollRef.current
    if (!scrollEl) return
    if (scrollEl.clientHeight > 0 && scrollEl.clientHeight !== viewportHeightRef.current) {
      viewportHeightRef.current = scrollEl.clientHeight
      setViewportHeight(scrollEl.clientHeight)
    }
    measureListOffset()
    applyScrollTop(scrollEl.scrollTop)
  }, [applyScrollTop, measureListOffset, scrollRef])

  // Sync initial scroll position whenever virtualization activates (e.g. restored scrollTop).
  useLayoutEffect(() => {
    if (!enabled) return
    syncFromDom()
  }, [enabled, syncFromDom])

  const onFocusCapture = useCallback((event: ReactFocusEvent<HTMLElement>) => {
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    const raw = target.closest<HTMLElement>('[data-virtual-index]')?.dataset.virtualIndex
    if (raw === undefined) return
    const index = Number(raw)
    if (Number.isInteger(index) && index >= 0 && index < countRef.current) {
      setFocusedIndex((prev) => (prev === index ? prev : index))
    }
  }, [])

  const onBlurCapture = useCallback((event: ReactFocusEvent<HTMLElement>) => {
    const next = event.relatedTarget
    if (next instanceof Node && listRef.current?.contains(next)) return
    if (next instanceof Node) setFocusedIndex(null)
  }, [])

  const scrollToIndex = useCallback((index: number, align: 'start' | 'nearest' = 'start', insetTop = 0) => {
    const scrollEl = scrollRef.current
    if (!scrollEl) return
    measureListOffset()
    const targetTop = computeScrollTopForIndex({
      index,
      count: countRef.current,
      itemHeight: itemHeightRef.current,
      viewportHeight: scrollEl.clientHeight || viewportHeightRef.current,
      scrollTop: scrollEl.scrollTop,
      listOffset: listOffsetRef.current,
      offsets: offsetsRef.current,
      align,
      insetTop,
    })
    scrollEl.scrollTop = targetTop
    applyScrollTop(scrollEl.scrollTop)
  }, [applyScrollTop, measureListOffset, scrollRef])

  const getItemOffset = useCallback(
    (index: number) => offsetAt(offsets, index, itemHeight),
    [itemHeight, offsets],
  )

  const pinnedBefore =
    enabled && focusedIndex !== null && focusedIndex >= 0 && focusedIndex < currentWindow.startIndex
      ? focusedIndex
      : null
  const pinnedAfter =
    enabled && focusedIndex !== null && focusedIndex >= currentWindow.endIndex && focusedIndex < count
      ? focusedIndex
      : null

  return {
    ...currentWindow,
    listRef,
    pinnedBefore,
    pinnedAfter,
    getItemOffset,
    measureElement,
    onScroll: applyScrollTop,
    onFocusCapture,
    onBlurCapture,
    scrollToIndex,
    syncFromDom,
  }
}
