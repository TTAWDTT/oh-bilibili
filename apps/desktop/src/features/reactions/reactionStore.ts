import { create } from 'zustand'
import type { AuthSnapshot, Track } from '../../shared/lib/contract'
import * as ipc from '../../shared/lib/ipc'
import { reportActionError } from '../../shared/lib/actionError'
import { useAuthStore } from '../auth/authStore'

type ReactionMode = 'single' | 'triple'

type ToggleRequests = {
  latest: number
  confirmed: boolean
  pending: Promise<boolean | null | void>
}

const relationFields = ['liked', 'faved', 'coins'] as const
type RelationField = (typeof relationFields)[number]

const likeRequests = new Map<string, ToggleRequests>()
const favRequests = new Map<string, ToggleRequests>()
const coinRequests = new Map<string, { latest: number; pending: Promise<boolean | void> }>()
const pendingRelationReads = new Set<Map<string, Set<RelationField>>>()
const pendingRelationWrites = new Map<string, Record<RelationField, number>>()
/** 账号切换时递增，作废切换前已发出的异步读/写，防止旧账号状态污染新账号。 */
let reactionEpoch = 0

function accountMidOf(auth: AuthSnapshot | null): number | null | undefined {
  if (!auth) return undefined
  return auth.logged_in ? (auth.user?.mid ?? null) : null
}

function beginRelationWrite(key: string, ...fields: RelationField[]): () => void {
  const epoch = reactionEpoch
  for (const read of pendingRelationReads) {
    const readable = read.get(key)
    for (const field of fields) readable?.delete(field)
  }

  const writes = pendingRelationWrites.get(key) ?? { liked: 0, faved: 0, coins: 0 }
  for (const field of fields) writes[field] += 1
  pendingRelationWrites.set(key, writes)
  return () => {
    if (epoch !== reactionEpoch) return
    for (const field of fields) writes[field] -= 1
    if (relationFields.every((field) => writes[field] === 0)) pendingRelationWrites.delete(key)
  }
}

type ReactionStore = {
  liked: Record<string, boolean>
  faved: Record<string, boolean>
  /** 已经投出去的币数（0/1/2）。B 站上限 2 枚。 */
  coins: Record<string, number>
  /** 已经从账号查过的 key，滚动时不再重复请求。 */
  known: Record<string, true>
  /** 从账号拉一次真实互动状态，把心/星点亮。未登录会抛 needs_login。 */
  hydrate: (keys: string[]) => Promise<void>
  /** 无视缓存重新查一次。详情页用：打开时看到的必须是真的。 */
  refresh: (keys: string[]) => Promise<void>
  /** 点赞/取消点赞。返回服务端确认后的新状态；失败返回 null。 */
  toggleLike: (track: Track) => Promise<boolean | null>
  hasConfirmedLike: (key: string) => boolean
  hasConfirmedFav: (key: string) => boolean
  setLike: (key: string, next: boolean, mode: ReactionMode) => Promise<boolean | null>
  toggleFav: (track: Track, mode?: ReactionMode) => Promise<boolean | null>
  setFav: (key: string, next: boolean, mode: ReactionMode) => Promise<boolean | null>
  addCoin: (track: Track, count: number, alsoLike?: boolean, mode?: ReactionMode) => Promise<boolean>
  /** 收进指定收藏夹后把本地状态点亮点。 */
  favTo: (track: Track, folderId: number | null) => Promise<void>
}

export const useReactionStore = create<ReactionStore>()((set, get) => ({
  liked: {},
  faved: {},
  coins: {},
  known: {},
  hydrate: async (keys) => {
    // 只查没查过的：列表越滚越长时，总请求数等于「看过的视频数」而不是「渲染次数」
    const fresh = keys.filter((k) => !get().known[k])
    if (fresh.length === 0) return
    await get().refresh(fresh)
  },
  refresh: async (keys) => {
    const epoch = reactionEpoch
    const readable = new Map(keys.map((key) => {
      const writes = pendingRelationWrites.get(key)
      return [key, new Set(relationFields.filter((field) => !writes?.[field]))]
    }))
    pendingRelationReads.add(readable)
    let rows
    try {
      rows = await ipc.relationStates(keys)
    } finally {
      pendingRelationReads.delete(readable)
    }
    if (epoch !== reactionEpoch) return
    set((state) => {
      const liked = { ...state.liked }
      const faved = { ...state.faved }
      const coins = { ...state.coins }
      const known = { ...state.known }
      for (const [key, isLiked, isFaved, coin] of rows) {
        const fields = readable.get(key)
        if (!fields) continue
        if (fields.has('liked')) liked[key] = isLiked
        if (fields.has('faved')) faved[key] = isFaved
        if (fields.has('coins')) coins[key] = coin
        if (fields.size === relationFields.length) known[key] = true
      }
      return { liked, faved, coins, known }
    })
  },
  toggleLike: ({ key }) => get().setLike(key, !get().liked[key], 'single'),
  hasConfirmedLike: (key) => !likeRequests.has(key) && get().liked[key] === true,
  hasConfirmedFav: (key) => !favRequests.has(key) && get().faved[key] === true,
  setLike: (key, next, mode) => {
    const epoch = reactionEpoch
    const previous = get().liked[key] ?? false
    const requests = likeRequests.get(key) ?? { latest: 0, confirmed: previous, pending: Promise.resolve() }
    const sequence = ++requests.latest
    likeRequests.set(key, requests)
    const finishWrite = beginRelationWrite(key, 'liked')
    set((state) => ({ liked: { ...state.liked, [key]: next } }))

    const pending = requests.pending.then(async () => {
      try {
        if (epoch !== reactionEpoch) return null
        if (mode === 'triple' && requests.confirmed === next) return next
        await ipc.likeSet(key, next)
        if (epoch !== reactionEpoch) return null
        requests.confirmed = next
        return next
      } catch (cause) {
        if (epoch === reactionEpoch && requests.latest === sequence) {
          set((state) => ({ liked: { ...state.liked, [key]: requests.confirmed } }))
          if (mode === 'single') reportActionError(next ? '点赞' : '取消点赞', cause)
        }
        return null
      } finally {
        if (epoch === reactionEpoch && requests.latest === sequence) likeRequests.delete(key)
        finishWrite()
      }
    })
    requests.pending = pending
    return pending
  },
  addCoin: (track, count, alsoLike = true, mode = 'single') => {
    const epoch = reactionEpoch
    const { key } = track
    const requests = coinRequests.get(key) ?? { latest: 0, pending: Promise.resolve() }
    const sequence = ++requests.latest
    coinRequests.set(key, requests)
    const finishWrite = alsoLike
      ? beginRelationWrite(key, 'coins', 'liked')
      : beginRelationWrite(key, 'coins')
    const pending = requests.pending.then(async () => {
      if (epoch !== reactionEpoch) {
        finishWrite()
        return false
      }
      const previous = get().coins[key] ?? 0
      const optimistic = Math.min(2, previous + count)
      if (mode === 'triple') {
        set((state) => ({ coins: { ...state.coins, [key]: optimistic } }))
      }
      try {
        await ipc.coinAdd(key, count, alsoLike)
        if (epoch !== reactionEpoch) return false
        set((state) => ({
          coins: { ...state.coins, [key]: mode === 'single' ? Math.min(2, (state.coins[key] ?? 0) + count) : state.coins[key] ?? optimistic },
          liked: alsoLike ? { ...state.liked, [key]: true } : state.liked,
        }))
        return true
      } catch (cause) {
        if (epoch === reactionEpoch) {
          if (mode === 'triple') {
            set((state) => ({ coins: { ...state.coins, [key]: previous } }))
          } else {
            reportActionError('投币', cause)
          }
        }
        return false
      } finally {
        if (epoch === reactionEpoch && requests.latest === sequence) coinRequests.delete(key)
        finishWrite()
      }
    })
    requests.pending = pending
    return pending
  },
  favTo: (track, folderId) => {
    const epoch = reactionEpoch
    const { key } = track
    const previous = get().faved[key] ?? false
    const requests = favRequests.get(key) ?? { latest: 0, confirmed: previous, pending: Promise.resolve() }
    const sequence = ++requests.latest
    favRequests.set(key, requests)
    const finishWrite = beginRelationWrite(key, 'faved')
    const pending = requests.pending.then(async () => {
      if (epoch !== reactionEpoch) {
        finishWrite()
        return
      }
      try {
        await ipc.favSet(key, true, folderId)
        if (epoch !== reactionEpoch) return
        requests.confirmed = true
        set((state) => ({ faved: { ...state.faved, [key]: true } }))
      } catch (cause) {
        if (epoch === reactionEpoch) {
          if (requests.latest === sequence) {
            set((state) => ({ faved: { ...state.faved, [key]: requests.confirmed } }))
          }
          reportActionError('收藏', cause)
        }
        throw cause
      } finally {
        if (epoch === reactionEpoch && requests.latest === sequence) favRequests.delete(key)
        finishWrite()
      }
    })
    requests.pending = pending.catch(() => {})
    return pending
  },
  toggleFav: ({ key }, mode = 'single') => get().setFav(key, !get().faved[key], mode),
  setFav: (key, next, mode) => {
    const epoch = reactionEpoch
    const previous = get().faved[key] ?? false
    const requests = favRequests.get(key) ?? { latest: 0, confirmed: previous, pending: Promise.resolve() }
    const sequence = ++requests.latest
    favRequests.set(key, requests)
    const finishWrite = beginRelationWrite(key, 'faved')
    set((state) => ({ faved: { ...state.faved, [key]: next } }))

    const pending = requests.pending.then(async () => {
      try {
        if (epoch !== reactionEpoch) return null
        if (mode === 'triple' && requests.confirmed === next) return next
        await ipc.favSet(key, next)
        if (epoch !== reactionEpoch) return null
        requests.confirmed = next
        return next
      } catch (cause) {
        if (epoch === reactionEpoch && requests.latest === sequence) {
          set((state) => ({ faved: { ...state.faved, [key]: requests.confirmed } }))
          if (mode === 'single') reportActionError(next ? '收藏' : '取消收藏', cause)
        }
        return null
      } finally {
        if (epoch === reactionEpoch && requests.latest === sequence) favRequests.delete(key)
        finishWrite()
      }
    })
    requests.pending = pending
    return pending
  },
}))

// 账号切换或退出登录时递增 epoch 并清空三连缓存，避免旧账号的进行中请求污染新账号。
let lastReactionMid: number | null | undefined = accountMidOf(useAuthStore.getState().auth)
useAuthStore.subscribe((state) => {
  const nextMid = accountMidOf(state.auth)
  if (nextMid === undefined) return
  if (lastReactionMid !== undefined && lastReactionMid !== nextMid) {
    reactionEpoch += 1
    likeRequests.clear()
    favRequests.clear()
    coinRequests.clear()
    pendingRelationReads.clear()
    pendingRelationWrites.clear()
    useReactionStore.setState({ liked: {}, faved: {}, coins: {}, known: {} })
  }
  lastReactionMid = nextMid
})
