import type { SeasonEpisodeView, SeasonFollowDetail, SeasonFollowSummary, SeasonView } from './contract'
import { CATALOG } from './mockCatalog'
import { state } from './mockEngine'

type StoredFollow = {
  id: number
  title: string
  cover: string | null
  owner: string
  anchorKey: string
  episodes: SeasonEpisodeView[]
  seenKeys: string[]
  addedAt: number
  checkedAt: number
}

const params = new URLSearchParams(window.location.search)
let follows: StoredFollow[] = []
let seeded = false

export function mockSeasonOf(key: string): SeasonView {
  const track = CATALOG.find((item) => item.key === key) ?? {
    key,
    title: `预览：${key}`,
    artist: '预览 UP',
    duration_ms: 30_000,
    cover: CATALOG[0]?.cover ?? null,
  }
  return {
    id: 1,
    title: '预览合集 · 精选现场',
    work_count: 3,
    episodes: [track, ...CATALOG.filter((item) => item.key !== track.key).slice(0, 2)].map((item) => ({
      key: item.key,
      title: item.title,
      cover: item.cover ?? null,
      duration_ms: item.duration_ms ?? 30_000,
      views: item.views ?? null,
      current: item.key === track.key,
    })),
  }
}

function complete(episode: SeasonEpisodeView): boolean {
  const position = state.historyPositions.get(episode.key)
  return position !== undefined && position > 0 && episode.duration_ms > 0 &&
    position >= episode.duration_ms - 1_000
}

function freshKeys(follow: StoredFollow): string[] {
  return follow.episodes.filter((episode) => !follow.seenKeys.includes(episode.key)).map((episode) => episode.key)
}

function summaryOf(follow: StoredFollow): SeasonFollowSummary {
  const next = follow.episodes.find((episode) => !complete(episode))
  return {
    id: follow.id,
    title: follow.title,
    cover: follow.cover,
    owner: follow.owner,
    work_count: follow.episodes.length,
    episode_count: follow.episodes.length,
    watched_count: follow.episodes.filter(complete).length,
    new_count: freshKeys(follow).length,
    next: next ? {
      key: next.key,
      title: next.title,
      cover: next.cover,
      duration_ms: next.duration_ms,
      resume_ms: (state.historyPositions.get(next.key) ?? 0) > 0 ? state.historyPositions.get(next.key) ?? null : null,
    } : null,
  }
}

function detailOf(follow: StoredFollow): SeasonFollowDetail {
  return {
    season: {
      id: follow.id,
      title: follow.title,
      work_count: follow.episodes.length,
      episodes: follow.episodes.map((episode) => ({ ...episode, current: false })),
    },
    owner: follow.owner,
    anchor_key: follow.anchorKey,
    new_count: freshKeys(follow).length,
    new_keys: freshKeys(follow),
    next_key: follow.episodes.find((episode) => !complete(episode))?.key ?? null,
    added_at: follow.addedAt,
    checked_at: follow.checkedAt,
  }
}

function seed(): void {
  if (seeded) return
  seeded = true
  if (!params.has('seasonFollow')) return
  const season = mockSeasonOf(CATALOG[0]!.key)
  const anchor = season.episodes[0]!
  follows = [{
    id: season.id,
    title: season.title,
    cover: anchor.cover,
    owner: CATALOG[0]!.artist,
    anchorKey: anchor.key,
    episodes: season.episodes,
    seenKeys: season.episodes.map((episode) => episode.key),
    addedAt: Date.now(),
    checkedAt: Date.now(),
  }]
}

function addNewEpisodes(): void {
  if (!params.has('seasonFollowNew')) return
  const follow = follows[0]
  if (!follow) return
  for (const track of CATALOG.slice(3, params.has('seasonFollowTwo') ? 5 : 4)) {
    if (follow.episodes.some((episode) => episode.key === track.key)) continue
    follow.episodes.push({
      key: track.key,
      title: track.title,
      cover: track.cover ?? null,
      duration_ms: track.duration_ms ?? 30_000,
      views: track.views ?? null,
      current: false,
    })
  }
}

export function mockSeasonFollowList(): SeasonFollowSummary[] {
  seed()
  return follows.map(summaryOf)
}

export function mockSeasonFollow(key: string): SeasonFollowDetail {
  seed()
  const season = mockSeasonOf(key)
  const existing = follows.find((follow) => follow.id === season.id)
  if (existing) {
    existing.episodes = season.episodes
    existing.checkedAt = Date.now()
    return detailOf(existing)
  }
  const follow: StoredFollow = {
    id: season.id,
    title: season.title,
    cover: season.episodes[0]?.cover ?? null,
    owner: CATALOG.find((track) => track.key === key)?.artist ?? '预览 UP',
    anchorKey: key,
    episodes: season.episodes,
    seenKeys: season.episodes.map((episode) => episode.key),
    addedAt: Date.now(),
    checkedAt: Date.now(),
  }
  follows = [follow, ...follows]
  return detailOf(follow)
}

export function mockSeasonFollowRemove(id: number): SeasonFollowSummary[] {
  follows = follows.filter((follow) => follow.id !== id)
  return follows.map(summaryOf)
}

export function mockSeasonFollowRefreshAll(): SeasonFollowSummary[] {
  seed()
  addNewEpisodes()
  return follows.map(summaryOf)
}

export function mockSeasonFollowOpen(id: number): { detail: SeasonFollowDetail; refreshed: boolean } {
  seed()
  addNewEpisodes()
  const follow = follows.find((item) => item.id === id)
  if (!follow) throw new Error('这个合集已经没有追更了')
  const detail = detailOf(follow)
  if (params.has('seasonFollowOffline')) return { detail, refreshed: false }
  return { detail, refreshed: true }
}

export async function mockSeasonFollowAck(id: number, episodeKeys?: string[]): Promise<SeasonFollowSummary[]> {
  if (params.has('seasonFollowSlowAck')) await new Promise((resolve) => setTimeout(resolve, 400))
  const follow = follows.find((item) => item.id === id)
  if (!follow) throw new Error('这个合集已经没有追更了')
  const shown = new Set(episodeKeys ?? follow.episodes.map((episode) => episode.key))
  follow.seenKeys = [...new Set([
    ...follow.seenKeys,
    ...follow.episodes.filter((episode) => shown.has(episode.key)).map((episode) => episode.key),
  ])]
  follow.checkedAt = Date.now()
  return follows.map(summaryOf)
}

export function mockSeasonDownloadKeys(id: number): string[] {
  const follow = follows.find((item) => item.id === id)
  if (!follow) return []
  return follow.episodes
    .filter((episode) => !complete(episode))
    .filter((episode) => !state.downloads.some((download) =>
      download.key === episode.key && ['done', 'queued', 'running'].includes(download.state)))
    .map((episode) => episode.key)
}
