import type { View } from '../../app/appStore'
import { useAppStore } from '../../app/appStore'
import { HOT_CHANNELS, type HotChannel } from '../../shared/lib/biliChannels'
import { PopularView } from './PopularView'
import { PreciousView } from './PreciousView'
import { RankingView } from './RankingView'
import { WeeklyView } from './WeeklyView'

const orderedChannels = ['popular', 'ranking', 'weekly', 'precious'] as const

export function HotHubView({ view }: { view: Extract<View, { kind: HotChannel }> }) {
  const replace = useAppStore((state) => state.replace)
  const kind = view.kind

  return (
    <>
      <nav
        aria-label="热门频道"
        className="flex shrink-0 gap-1 overflow-x-auto border-b border-hairline bg-[var(--panel)] px-3 pt-2 md:gap-4 md:px-8"
      >
        {orderedChannels.map((channel) => (
          <button
            key={channel}
            type="button"
            aria-current={kind === channel ? 'page' : undefined}
            onClick={() => { if (kind !== channel) replace({ kind: channel }) }}
            className={`t shrink-0 whitespace-nowrap border-b-2 px-2 py-1.5 text-[13px] md:text-[14px] ${
              kind === channel
                ? 'border-[var(--accent)] font-medium text-[var(--accent-strong)]'
                : 'border-transparent text-[var(--text-2)] hover:text-[var(--accent)]'
            }`}
          >
            {HOT_CHANNELS.find((entry) => entry.view === channel)!.label}
          </button>
        ))}
      </nav>
      <div className="flex min-h-0 flex-1 flex-col [&_span:has(>select[data-hot-channel-select])]:hidden">
        {kind === 'popular' && <PopularView />}
        {kind === 'ranking' && <RankingView initialRid={view.rid ?? 0} />}
        {kind === 'weekly' && <WeeklyView />}
        {kind === 'precious' && <PreciousView />}
      </div>
    </>
  )
}
