import { thumbWide } from '../../shared/lib/thumb'

export function WatchPoster({ cover }: { cover: string | null }) {
  if (!cover) return null
  return <img className="watch-poster" src={thumbWide(cover, 960) ?? cover}
    referrerPolicy="no-referrer" alt="" draggable={false} onError={event => { event.currentTarget.hidden = true }} />
}
