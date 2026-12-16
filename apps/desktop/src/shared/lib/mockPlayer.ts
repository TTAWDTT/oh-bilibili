import type { PlayerSnapshot, QueueView, Track } from './contract'
import type { PlaybackResume } from './ipc'
import { findTrack, registerTrack } from './mockCatalog'
import { clamp } from './format'
import { bool, num, str, strArray } from './mockArgs'
import {
  emit,
  endPlayback,
  fail,
  playIndex,
  queueView,
  setPosition,
  snapshot,
  state,
  step,
  trackOf,
  updateMockAudio,
} from './mockEngine'

export function playerCommand(
  command: string,
  args: Record<string, unknown>,
): PlayerSnapshot | QueueView | [number, number] | null {
  switch (command) {
    case 'player_state':
      return snapshot()
    case 'player_play': {
      const key = str(args, 'key')
      trackOf(key)
      state.offlineKeys.clear()
      let index = state.keys.indexOf(key)
      if (index < 0) {
        index = (state.index ?? -1) + 1
        state.keys.splice(index, 0, key)
      }
      state.mode = 'listen'
      playIndex(index)
      return snapshot()
    }
    case 'player_play_local': {
      const key = str(args, 'key')
      const loaded = state.localKey === key && (state.phase === 'playing' || state.phase === 'paused')
      if (!loaded) {
        const download = state.downloads.find((item) => item.key === key)
        if (download?.state !== 'done' || !download.path) {
          throw fail('input', '本地音频无法读取，请重试下载')
        }
        state.localKey = key
        state.mode = 'listen'
        state.position = 0
        state.duration = trackOf(key).duration_ms ?? 30_000
      }
      if (!loaded) state.offlineKeys.clear()
      state.phase = 'playing'
      const playing = snapshot()
      emit({ type: 'state', snapshot: playing })
      return playing
    }
    case 'player_play_context': {
      const keys = strArray(args, 'keys')
      if (keys.length === 0) throw fail('input', '播放队列是空的')
      const index = clamp(Math.trunc(num(args, 'index')), 0, keys.length - 1)
      trackOf(keys[index] ?? '')
      state.offlineKeys.clear()
      state.watchAutoplay.clear()
      state.keys = [...keys]
      state.mode = 'listen'
      playIndex(index, args.resume as PlaybackResume | undefined)
      return snapshot()
    }
    case 'player_play_local_context': {
      const keys = strArray(args, 'keys')
      if (keys.length === 0) throw fail('input', '离线队列是空的')
      const index = clamp(Math.trunc(num(args, 'index')), 0, keys.length - 1)
      const first = keys[index]
      if (!first) throw fail('input', '离线队列是空的')
      const download = state.downloads.find((item) => item.key === first)
      if (download?.state !== 'done' || !download.path) {
        throw fail('input', '本地音频无法读取，请重试下载')
      }
      for (const key of keys) {
        if (findTrack(key)) continue
        const item = state.downloads.find((entry) => entry.key === key)
        if (!item) continue
        registerTrack({
          key: item.key,
          title: item.title,
          artist: '本地音频',
          cover: item.cover ?? null,
          duration_ms: 30_000,
        })
      }
      state.offlineKeys = new Set(keys)
      state.watchAutoplay.clear()
      state.keys = [...keys]
      state.mode = 'listen'
      playIndex(index)
      return snapshot()
    }
    case 'player_play_queue_index': {
      const index = clamp(Math.trunc(num(args, 'index')), 0, state.keys.length - 1)
      if (!state.keys[index]) throw fail('input', '队列位置无效')
      playIndex(index)
      return snapshot()
    }
    case 'player_toggle': {
      if (state.phase === 'playing') {
        state.phase = 'paused'
        setPosition(state.position)
      } else if (state.phase === 'ended' || state.phase === 'paused') {
        if (state.phase === 'ended') state.position = 0
        state.phase = 'playing'
        setPosition(state.position)
      } else if (state.index !== null) {
        state.position = 0
        state.phase = 'playing'
        setPosition(0)
      } else {
        throw fail('input', '还没有选择歌曲')
      }
      return snapshot()
    }
    case 'player_next':
      if (state.index === null && state.localKey) {
        endPlayback()
        return snapshot()
      }
      if (state.index === null) throw fail('input', '播放队列是空的')
      step(1, true)
      return snapshot()
    case 'player_prev':
      if (state.index === null) throw fail('input', '播放队列是空的')
      if (state.position > 3000) setPosition(0)
      else step(-1)
      return snapshot()
    case 'player_seek':
      if (state.phase === 'ended' && !state.localKey) state.phase = 'playing'
      setPosition(num(args, 'position_ms'))
      return snapshot()
    case 'player_replay':
      state.position = 0
      state.phase = 'playing'
      setPosition(0)
      return snapshot()
    case 'player_volume':
      state.volume = clamp(num(args, 'volume'), 0, 1)
      return snapshot()
    case 'player_repeat': {
      const mode = str(args, 'mode')
      if (mode !== 'off' && mode !== 'all' && mode !== 'one') throw fail('input', '循环模式不合法')
      state.repeat = mode
      return snapshot()
    }
    case 'player_audio_effect': {
      const effect = str(args, 'effect')
      if (effect !== 'voice' && effect !== 'normalize') throw fail('input', '未知音效')
      updateMockAudio({ [effect]: bool(args, 'enabled') })
      return snapshot()
    }
    case 'player_speed':
      updateMockAudio({ speed: clamp(num(args, 'speed'), 0.5, 2) }, args.import_default === true)
      return snapshot()
    case 'player_hold_speed':
      state.holdingSpeed = bool(args, 'held')
      return snapshot()
    case 'player_sleep': {
      const endsAt = args.ends_at_ms
      state.sleep = bool(args, 'end_of_track')
        ? { kind: 'end_of_track' }
        : typeof endsAt === 'number' ? { kind: 'minutes', ends_at_ms: endsAt } : null
      if (state.sleep?.kind === 'minutes' && Date.now() >= state.sleep.ends_at_ms) {
        state.sleep = null
        if (state.phase === 'playing' || state.phase === 'loading') state.phase = 'paused'
        emit({ type: 'state', snapshot: snapshot() })
      }
      return snapshot()
    }
    case 'player_shuffle':
      state.shuffle = bool(args, 'on')
      return snapshot()
    case 'queue_state':
      return queueView()
    case 'queue_append': {
      for (const track of args.tracks as Track[]) {
        if (state.keys.includes(track.key)) continue
        if (!findTrack(track.key)) registerTrack(track)
        state.keys.push(track.key)
      }
      if (state.index === null && state.keys.length) state.index = 0
      return queueView()
    }
    case 'queue_move': {
      const from = str(args, 'from')
      const to = args.to === null ? null : str(args, 'to')
      const i = state.keys.indexOf(from)
      if (i >= 0 && from !== to && (to === null || state.keys.includes(to))) {
        const current = state.index === null ? null : state.keys[state.index]
        state.keys.splice(i, 1)
        state.keys.splice(to === null ? state.keys.length : state.keys.indexOf(to), 0, from)
        if (current) state.index = state.keys.indexOf(current)
      }
      return queueView()
    }
    case 'queue_remove': {
      const key = str(args, 'key')
      const removed = state.keys.indexOf(key)
      if (removed >= 0) {
        state.keys.splice(removed, 1)
        if (state.keys.length === 0) {
          state.index = null
        } else if (state.index !== null) {
          if (removed < state.index) state.index -= 1
          else if (removed === state.index && state.index >= state.keys.length) {
            state.index = state.keys.length - 1
          }
        }
      }
      return queueView()
    }
    case 'queue_clear':
      state.clearedQueue =
        state.keys.length > 0 ? { keys: [...state.keys], index: state.index } : null
      state.keys = []
      state.index = null
      return queueView()
    case 'queue_undo_clear': {
      const saved = state.clearedQueue
      if (!saved) throw fail('input', '没有可撤销的清空')
      state.keys = [...saved.keys]
      state.index = saved.index
      state.clearedQueue = null
      return queueView()
    }
    case 'queue_restore_progress':
      return null
    default:
      throw fail('internal', `浏览器 mock 还没有实现 ${command}`)
  }
}
