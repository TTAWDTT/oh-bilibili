import assert from 'node:assert/strict'
import {
  buildItemOffsets,
  computeScrollTopForIndex,
  computeVirtualWindow,
  findOffsetIndex,
} from '../apps/desktop/src/shared/ui/useVirtualWindow.ts'

// 0 items
assert.deepEqual(
  computeVirtualWindow({ count: 0, scrollTop: 0, viewportHeight: 800, itemHeight: 80, overscan: 4 }),
  {
    startIndex: 0,
    endIndex: 0,
    visibleStart: 0,
    visibleEnd: 0,
    offsetTop: 0,
    offsetBottom: 0,
    totalHeight: 0,
  },
)

// Negative / NaN guards at boundary
assert.equal(
  computeVirtualWindow({ count: -5, scrollTop: Number.NaN, viewportHeight: -10, itemHeight: 0 }).endIndex,
  0,
)

// Small list smaller than viewport
assert.deepEqual(
  computeVirtualWindow({ count: 5, scrollTop: 0, viewportHeight: 800, itemHeight: 80, overscan: 6 }),
  {
    startIndex: 0,
    endIndex: 5,
    visibleStart: 0,
    visibleEnd: 5,
    offsetTop: 0,
    offsetBottom: 0,
    totalHeight: 400,
  },
)

// Large fixed-height list at top with overscan
{
  const w = computeVirtualWindow({ count: 2000, scrollTop: 0, viewportHeight: 800, itemHeight: 80, overscan: 5 })
  assert.deepEqual(w, {
    startIndex: 0,
    endIndex: 15,
    visibleStart: 0,
    visibleEnd: 10,
    offsetTop: 0,
    offsetBottom: (2000 - 15) * 80,
    totalHeight: 160000,
  })
}

// Mid-scroll with partial top and bottom rows
{
  const w = computeVirtualWindow({ count: 2000, scrollTop: 8040, viewportHeight: 800, itemHeight: 80, overscan: 3 })
  // 8040..8840 intersects items 100..110 (exclusive end 111)
  assert.deepEqual(w, {
    startIndex: 97,
    endIndex: 114,
    visibleStart: 100,
    visibleEnd: 111,
    offsetTop: 97 * 80,
    offsetBottom: (2000 - 114) * 80,
    totalHeight: 160000,
  })
}

// Bottom clamp including overscroll past maxScrollTop
{
  const w = computeVirtualWindow({ count: 2000, scrollTop: 999999, viewportHeight: 800, itemHeight: 80, overscan: 4 })
  assert.deepEqual(w, {
    startIndex: 1986,
    endIndex: 2000,
    visibleStart: 1990,
    visibleEnd: 2000,
    offsetTop: 1986 * 80,
    offsetBottom: 0,
    totalHeight: 160000,
  })
}

// Zero overscan produces exact viewport slice
{
  const w = computeVirtualWindow({ count: 2000, scrollTop: 1600, viewportHeight: 400, itemHeight: 80, overscan: 0 })
  assert.deepEqual(w, {
    startIndex: 20,
    endIndex: 25,
    visibleStart: 20,
    visibleEnd: 25,
    offsetTop: 1600,
    offsetBottom: 158000,
    totalHeight: 160000,
  })
}

// listOffset: header taller than scrollTop reduces visible rows; list below fold pre-renders overscan only
{
  const partiallyVisible = computeVirtualWindow({
    count: 500,
    scrollTop: 0,
    viewportHeight: 800,
    itemHeight: 80,
    listOffset: 200,
    overscan: 2,
  })
  assert.equal(partiallyVisible.visibleStart, 0)
  assert.equal(partiallyVisible.visibleEnd, 8) // 600px / 80px = 7.5 -> 8 items
  assert.equal(partiallyVisible.startIndex, 0)
  assert.equal(partiallyVisible.endIndex, 10)

  const belowFold = computeVirtualWindow({
    count: 500,
    scrollTop: 0,
    viewportHeight: 500,
    itemHeight: 80,
    listOffset: 900,
    overscan: 3,
  })
  assert.equal(belowFold.visibleStart, 0)
  assert.equal(belowFold.visibleEnd, 0)
  assert.equal(belowFold.startIndex, 0)
  assert.equal(belowFold.endIndex, 3)

  const belowFoldZeroOverscan = computeVirtualWindow({
    count: 500,
    scrollTop: 0,
    viewportHeight: 500,
    itemHeight: 80,
    listOffset: 900,
    overscan: 0,
  })
  assert.equal(belowFoldZeroOverscan.endIndex, 0)
  assert.equal(belowFoldZeroOverscan.offsetBottom, 40000)
}

// Variable heights via buildItemOffsets + findOffsetIndex
{
  const heights = [36, 80, 80, 58, 120, 80, 80, 80, 58, 80]
  const offsets = buildItemOffsets(heights)
  assert.deepEqual(offsets, [0, 36, 116, 196, 254, 374, 454, 534, 614, 672, 752])
  assert.equal(findOffsetIndex(offsets, 0), 0)
  assert.equal(findOffsetIndex(offsets, 35), 0)
  assert.equal(findOffsetIndex(offsets, 36), 1)
  assert.equal(findOffsetIndex(offsets, 195), 2)
  assert.equal(findOffsetIndex(offsets, 196), 3)
  assert.equal(findOffsetIndex(offsets, 253), 3)
  assert.equal(findOffsetIndex(offsets, 254), 4)
  assert.equal(findOffsetIndex(offsets, 9999), 9)

  const w = computeVirtualWindow({
    count: heights.length,
    scrollTop: 120,
    viewportHeight: 200, // 120..320 intersects items 2 ([116,196)), 3 ([196,254)), 4 ([254,374))
    itemHeight: 80,
    offsets,
    overscan: 1,
  })
  assert.deepEqual(w, {
    startIndex: 1,
    endIndex: 6,
    visibleStart: 2,
    visibleEnd: 5,
    offsetTop: 36,
    offsetBottom: 752 - 454,
    totalHeight: 752,
  })

  // Exact boundary: 0..36 intersects only item 0, NOT item 1
  const exact = computeVirtualWindow({
    count: heights.length,
    scrollTop: 0,
    viewportHeight: 36,
    itemHeight: 80,
    offsets,
    overscan: 0,
  })
  assert.equal(exact.visibleStart, 0)
  assert.equal(exact.visibleEnd, 1)

  // Fractional boundary: 0..36.1 intersects item 0 and item 1
  const fractional = computeVirtualWindow({
    count: heights.length,
    scrollTop: 0,
    viewportHeight: 36.1,
    itemHeight: 80,
    offsets,
    overscan: 0,
  })
  assert.equal(fractional.visibleStart, 0)
  assert.equal(fractional.visibleEnd, 2)
}

// Mismatched offsets length gracefully falls back to fixed itemHeight
{
  const w = computeVirtualWindow({
    count: 100,
    scrollTop: 0,
    viewportHeight: 240,
    itemHeight: 80,
    offsets: [0, 50],
    overscan: 0,
  })
  assert.deepEqual(w, {
    startIndex: 0,
    endIndex: 3,
    visibleStart: 0,
    visibleEnd: 3,
    offsetTop: 0,
    offsetBottom: 7760,
    totalHeight: 8000,
  })
}

// Negative scrollTop (macOS rubber-band) clamps to start
{
  const w = computeVirtualWindow({ count: 500, scrollTop: -120, viewportHeight: 800, itemHeight: 80, overscan: 2 })
  assert.equal(w.startIndex, 0)
  assert.equal(w.visibleStart, 0)
  assert.equal(w.offsetTop, 0)
}

// computeScrollTopForIndex (start, nearest, insetTop, listOffset, clamp)
{
  assert.equal(
    computeScrollTopForIndex({
      index: 10,
      count: 100,
      itemHeight: 80,
      viewportHeight: 400,
      scrollTop: 0,
      listOffset: 100,
      align: 'start',
      insetTop: 8,
    }),
    892, // 100 + 800 - 8
  )
  // Already visible -> unchanged
  assert.equal(
    computeScrollTopForIndex({
      index: 11,
      count: 100,
      itemHeight: 80,
      viewportHeight: 400,
      scrollTop: 892,
      listOffset: 100,
      align: 'nearest',
    }),
    892,
  )
  // Below viewport -> aligns bottom
  assert.equal(
    computeScrollTopForIndex({
      index: 20,
      count: 100,
      itemHeight: 80,
      viewportHeight: 400,
      scrollTop: 0,
      listOffset: 100,
      align: 'nearest',
    }),
    1380, // 100 + 21*80 - 400
  )
  // Past end clamps to maxScrollTop
  assert.equal(
    computeScrollTopForIndex({
      index: 99,
      count: 100,
      itemHeight: 80,
      viewportHeight: 400,
      scrollTop: 0,
      listOffset: 100,
      align: 'start',
    }),
    7700, // 100 + 8000 - 400
  )
}

// Invariant sweep for 2000 items across scroll positions
{
  const count = 2000
  const itemHeight = 79
  const viewportHeight = 900
  const overscan = 6
  const maxNodes = Math.ceil(viewportHeight / itemHeight) + overscan * 2 + 1
  for (let scrollTop = 0; scrollTop <= count * itemHeight; scrollTop += 1733) {
    const w = computeVirtualWindow({ count, scrollTop, viewportHeight, itemHeight, overscan })
    assert.ok(w.startIndex >= 0 && w.startIndex <= w.visibleStart)
    assert.ok(w.visibleStart < w.visibleEnd && w.visibleEnd <= w.endIndex && w.endIndex <= count)
    assert.ok(w.endIndex - w.startIndex <= maxNodes, `rendered ${w.endIndex - w.startIndex} > ${maxNodes}`)
    assert.equal(w.offsetTop + (w.endIndex - w.startIndex) * itemHeight + w.offsetBottom, w.totalHeight)
  }
}

console.log('virtual-window: all edge cases and 2000-item O(viewport) invariants passed')
