import type { PageRef, SeasonEpisodeView, Track } from '../../shared/lib/contract'

export type NextUp = {
  title: string
  owner: string
  cover: string | null
  views: number | null
  durationMs: number | null
  /** 多 P 时是下一 P 的序号；相关推荐为 null。 */
  page: number | null
}

export type WatchNextAction =
  | { kind: 'page'; nextUp: NextUp; pageNo: number }
  | { kind: 'season'; nextUp: NextUp; track: Track }
  | { kind: 'session'; nextUp: NextUp }
  | { kind: 'related'; nextUp: NextUp; track: Track }

export function resolveWatchNextUp(input: {
  pages: readonly PageRef[]
  currentPageNo: number
  track: Track
  owner: string | null | undefined
  seasonEpisodes: readonly SeasonEpisodeView[]
  hasSession: boolean
  sessionNext: Track | null
  related: readonly Track[]
}): WatchNextAction | null {
  const { pages, currentPageNo, track, owner, seasonEpisodes, hasSession, sessionNext, related } = input
  const pageIndex = pages.findIndex((entry) => entry.no === currentPageNo)
  const nextPage = pageIndex >= 0 ? pages[pageIndex + 1] ?? null : null
  if (nextPage) {
    return {
      kind: 'page',
      pageNo: nextPage.no,
      nextUp: {
        title: nextPage.title || `第 ${nextPage.no} P`,
        owner: track.artist,
        cover: track.cover,
        views: null,
        durationMs: nextPage.duration_ms,
        page: nextPage.no,
      },
    }
  }

  // 连续观看按启动时的片单前进，合集里的其他稿件不属于这份片单。
  const seasonIndex = !hasSession ? seasonEpisodes.findIndex((ep) => ep.key === track.key) : -1
  const nextSeasonEp = seasonIndex >= 0 ? seasonEpisodes[seasonIndex + 1] ?? null : null
  if (nextSeasonEp) {
    const artist = owner || track.artist
    return {
      kind: 'season',
      nextUp: {
        title: nextSeasonEp.title,
        owner: artist,
        cover: nextSeasonEp.cover,
        views: nextSeasonEp.views ?? null,
        durationMs: nextSeasonEp.duration_ms || null,
        page: null,
      },
      track: {
        key: nextSeasonEp.key,
        title: nextSeasonEp.title,
        artist,
        duration_ms: nextSeasonEp.duration_ms || null,
        cover: nextSeasonEp.cover,
        views: nextSeasonEp.views,
      },
    }
  }

  if (hasSession) {
    if (!sessionNext) return null
    return {
      kind: 'session',
      nextUp: {
        title: sessionNext.title,
        owner: sessionNext.artist,
        cover: sessionNext.cover,
        views: sessionNext.views ?? null,
        durationMs: sessionNext.duration_ms,
        page: null,
      },
    }
  }

  const nextRelated = related[0] ?? null
  if (!nextRelated) return null
  return {
    kind: 'related',
    nextUp: {
      title: nextRelated.title,
      owner: nextRelated.artist,
      cover: nextRelated.cover,
      views: nextRelated.views ?? null,
      durationMs: nextRelated.duration_ms,
      page: null,
    },
    track: nextRelated,
  }
}
