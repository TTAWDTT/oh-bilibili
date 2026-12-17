import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decideVideoSync, isFirstFrameReady } from '../apps/desktop/src/features/watch/watchSync.ts'
import {
  findLowerQualityHeight,
  findLowerQualityOption,
  matchQualityForVariant,
  selectVariantForQuality,
} from '../apps/desktop/src/features/watch/watchQuality.ts'
import { resolveWatchNextUp } from '../apps/desktop/src/features/watch/watchNextUp.ts'
import { shouldDismissOnScroll } from '../apps/desktop/src/shared/ui/popoverDismiss.ts'

test('短片重播时画面停在 ended，即便偏差不足 5 秒也会立刻回拉并续播', () => {
  const decision = decideVideoSync({
    videoTimeSec: 3.0,
    videoDurationSec: 3.0,
    videoPaused: true,
    videoEnded: true,
    videoPlaybackRate: 1,
    playheadMs: 250,
    speed: 1,
    nudging: true,
  })
  assert.deepEqual(decision, {
    kind: 'seek-and-play',
    targetSec: 0.25,
    playbackRate: 1,
    nudging: false,
  })
})

test('短片已播至末尾等待结束事件时不再反复回拉或误触发 play 重头播放', () => {
  const decision = decideVideoSync({
    videoTimeSec: 3.0,
    videoDurationSec: 3.0,
    videoPaused: true,
    videoEnded: true,
    videoPlaybackRate: 1,
    playheadMs: 2960,
    speed: 1,
    nudging: false,
  })
  assert.deepEqual(decision, {
    kind: 'adjust',
    shouldPlay: false,
    playbackRate: null,
    nudging: false,
  })

  // 音轨比画轨更长（超尾 > 1.5s）时也必须停在片尾，不能 seek+play 反复从头播。
  const overshoot = decideVideoSync({
    videoTimeSec: 3.0,
    videoDurationSec: 3.0,
    videoPaused: true,
    videoEnded: true,
    videoPlaybackRate: 1,
    playheadMs: 5200,
    speed: 1,
    nudging: false,
  })
  assert.deepEqual(overshoot, {
    kind: 'adjust',
    shouldPlay: false,
    playbackRate: null,
    nudging: false,
  })
})

test('音画偏差按超前暂停、落后回拉、微调迟滞三段决策', () => {
  assert.deepEqual(
    decideVideoSync({
      videoTimeSec: 12.0,
      videoDurationSec: 60,
      videoPaused: false,
      videoEnded: false,
      videoPlaybackRate: 1,
      playheadMs: 10_000,
      speed: 1,
      nudging: false,
    }),
    { kind: 'pause', nudging: false },
  )

  assert.deepEqual(
    decideVideoSync({
      videoTimeSec: 8.0,
      videoDurationSec: 60,
      videoPaused: false,
      videoEnded: false,
      videoPlaybackRate: 1,
      playheadMs: 10_000,
      speed: 1.5,
      nudging: true,
    }),
    { kind: 'seek-and-play', targetSec: 10, playbackRate: 1.5, nudging: false },
  )

  const nudge = decideVideoSync({
    videoTimeSec: 10.2,
    videoDurationSec: 60,
    videoPaused: false,
    videoEnded: false,
    videoPlaybackRate: 1,
    playheadMs: 10_000,
    speed: 1,
    nudging: false,
  })
  assert.equal(nudge.kind, 'adjust')
  assert.equal(nudge.nudging, true)
  assert.ok(nudge.playbackRate !== null && nudge.playbackRate < 1)
})

test('首帧揭幕容忍关键帧落点偏差，且显式回退时不接受旧目标帧', () => {
  // 27s 显式回退到 26s 后，迟到的 27s 旧帧不能提前揭幕
  assert.equal(
    isFirstFrameReady({
      loaded: true,
      seeking: false,
      readyState: 2,
      currentTime: 27,
      duration: 120,
      target: 26,
      explicit: true,
    }),
    false,
  )
  // 关键帧落在目标后 180ms 或前 180ms 仍可揭幕，不再永久卡住旧帧
  assert.equal(
    isFirstFrameReady({
      loaded: true,
      seeking: false,
      readyState: 2,
      currentTime: 10.18,
      duration: 120,
      target: 10,
      explicit: true,
    }),
    true,
  )
  assert.equal(
    isFirstFrameReady({
      loaded: true,
      seeking: false,
      readyState: 2,
      currentTime: 9.82,
      duration: 120,
      target: 10,
      explicit: true,
    }),
    true,
  )
  // seeking 中绝不提前揭幕
  assert.equal(
    isFirstFrameReady({
      loaded: true,
      seeking: true,
      readyState: 4,
      currentTime: 10,
      duration: 120,
      target: 10,
      explicit: false,
    }),
    false,
  )
})

test('画质档位匹配区分同高不同码率，并支持自动降档回退', () => {
  const qualities = [
    { id: 112, label: '1080P+', width: 1920, height: 1080, bandwidth: 6_000_000 },
    { id: 80, label: '1080P', width: 1920, height: 1080, bandwidth: 2_500_000 },
    { id: 64, label: '720P', width: 1280, height: 720, bandwidth: 1_200_000 },
  ]
  assert.equal(matchQualityForVariant(qualities, { height: 1080, bandwidth: 2_600_000 })?.id, 80)
  assert.equal(matchQualityForVariant(qualities, { height: 1080, bandwidth: 5_800_000 })?.id, 112)
  assert.equal(findLowerQualityHeight(qualities, 1080), 720)
  assert.equal(findLowerQualityHeight(qualities, 720), null)
  assert.equal(findLowerQualityOption(qualities, 1080)?.id, 64)

  const variants = [
    { height: 720, bandwidth: 1_200_000 },
    { height: 480, bandwidth: 600_000 },
  ]
  assert.equal(selectVariantForQuality(variants, 1080, 6_000_000, false), null)
  assert.equal(selectVariantForQuality(variants, 1080, 6_000_000, true)?.height, 720)
})

test('下一条解析遵循分 P > 合集 > 片单 > 相关推荐，且合集连播保留作者名', () => {
  const track = { key: 'BV1', title: '第一集', artist: '原UP', duration_ms: 1000, cover: 'c1' }
  const seasonEpisodes = [
    { key: 'BV1', title: '第一集', cover: 'c1', duration_ms: 1000, views: 10, current: true },
    { key: 'BV2', title: '第二集', cover: 'c2', duration_ms: 2000, views: 20, current: false },
  ]
  const related = [{ key: 'BV9', title: '推荐', artist: '别家', duration_ms: 3000, cover: 'c9' }]

  const season = resolveWatchNextUp({
    pages: [{ no: 1, cid: 1, title: 'P1', duration_ms: 1000 }],
    currentPageNo: 1,
    track,
    owner: '合集作者',
    seasonEpisodes,
    hasSession: false,
    sessionNext: null,
    related,
  })
  assert.equal(season?.kind, 'season')
  assert.equal(season?.track.artist, '合集作者')
  assert.equal(season?.nextUp.owner, '合集作者')

  // 片单模式优先于合集，不在合集里越界切歌
  const session = resolveWatchNextUp({
    pages: [{ no: 1, cid: 1, title: 'P1', duration_ms: 1000 }],
    currentPageNo: 1,
    track,
    owner: '合集作者',
    seasonEpisodes,
    hasSession: true,
    sessionNext: related[0],
    related,
  })
  assert.equal(session?.kind, 'session')
  assert.equal(session?.nextUp.title, '推荐')
})

test('浮层滚动收起只响应自身触发器的祖先容器或文档，忽略旁路歌词自动滚动', () => {
  class FakeNode {
    isConnected = true
    children = new Set()
    contains(node) {
      if (node === this) return true
      for (const child of this.children) {
        if (child.contains(node)) return true
      }
      return false
    }
  }
  const origNode = globalThis.Node
  const origWindow = globalThis.window
  const origDocument = globalThis.document
  globalThis.Node = FakeNode
  globalThis.window = {}
  globalThis.document = {}
  try {
    const mainScroller = new FakeNode()
    const trigger = new FakeNode()
    mainScroller.children.add(trigger)

    const panel = new FakeNode()
    const panelInner = new FakeNode()
    panel.children.add(panelInner)

    const lyricsScroller = new FakeNode()

    assert.equal(shouldDismissOnScroll(panelInner, panel, trigger), false)
    assert.equal(shouldDismissOnScroll(lyricsScroller, panel, trigger), false)
    assert.equal(shouldDismissOnScroll(mainScroller, panel, trigger), true)
    assert.equal(shouldDismissOnScroll(globalThis.window, panel, trigger), true)
    assert.equal(shouldDismissOnScroll(globalThis.document, panel, trigger), true)

    // 触发元素已从 DOM 卸载时，外部容器滚动应正常收起孤立浮层。
    const detachedTrigger = new FakeNode()
    detachedTrigger.isConnected = false
    assert.equal(shouldDismissOnScroll(mainScroller, panel, detachedTrigger), true)
    assert.equal(shouldDismissOnScroll(panelInner, panel, detachedTrigger), false)
  } finally {
    globalThis.Node = origNode
    globalThis.window = origWindow
    globalThis.document = origDocument
  }
})
