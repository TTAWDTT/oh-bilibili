import type { MouseEvent } from 'react'
import { toastDone } from '../../app/notice'
import { reportActionError } from '../../shared/lib/actionError'
import type { Track } from '../../shared/lib/contract'
import { watchLaterSet } from '../../shared/lib/ipc'
import { showContextMenu } from '../../shared/ui/ContextMenu'
import { usePlayerStore } from '../player/playerStore'

export function addToWatchLater(track: Track) {
  void watchLaterSet(track.key, true)
    .then(() => toastDone('已加入稍后再看'))
    .catch(cause => reportActionError('稍后再看', cause))
}

export function showVideoMenu(event: MouseEvent<HTMLElement>, track: Track, watch: () => void,
  listen = () => { void usePlayerStore.getState().playContext([track.key], 0) }) {
  showContextMenu(event, [
    { label: '观看视频', run: watch },
    { label: '听视频', run: listen },
    { label: '稍后再看', run: () => addToWatchLater(track) },
  ])
}
