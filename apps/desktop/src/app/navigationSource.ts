import { useAppStore, type View } from './appStore'
import { HOT_CHANNELS } from '../shared/lib/biliChannels'

export function useNavigationSource(): View['kind'] {
  const source = useAppStore(({ view, history }) => view.kind === 'watch'
    ? history.findLast(({ view }) => view.kind !== 'watch')?.view.kind ?? 'home'
    : view.kind)
  if (HOT_CHANNELS.some((channel) => channel.view === source)) return 'popular'
  if (source === 'playlist') return 'library'
  if (source === 'seasonFollow') return 'seasonFollows'
  return source
}
