import { useEffect } from 'react'
import { useAppStore } from './appStore'

const frameSelector = '[data-watch-loading-frame], [data-watch-player]'

function cardCover(id: string) {
  const button = document.querySelector(`[data-focus-id="${CSS.escape(id)}"]`)
  return button?.querySelector<HTMLImageElement>('img:not([aria-hidden="true"]):not([data-cover-fallback])')
}

function visibleBox(element: Element | null | undefined) {
  if (!element) return null
  const box = element.getBoundingClientRect()
  const viewport = element.closest('#scroll-main')?.getBoundingClientRect()
  if (!viewport || !box.width || !box.height || box.bottom <= viewport.top || box.top >= viewport.bottom) return null
  return box
}

function moveCover(card: HTMLImageElement, from: DOMRect, to: DOMRect, opening: boolean) {
  const image = new Image()
  image.alt = ''
  image.referrerPolicy = 'no-referrer'
  image.className = 'watch-cover-flight'
  image.src = card.currentSrc || card.src
  if (opening) image.dataset.opening = ''
  Object.assign(image.style, {
    left: `${to.left}px`, top: `${to.top}px`, width: `${to.width}px`, height: `${to.height}px`,
  })
  document.body.append(image)
  const transform = `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`
  const animation = image.animate([
    { transform, opacity: opening ? 1 : 0.55 },
    { transform: 'none', opacity: 1, offset: opening ? 0.85 : 1 },
    { transform: 'none', opacity: opening ? 0 : 1 },
  ], { duration: opening ? 230 : 190, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'both' })
  if (!opening) card.classList.add('watch-cover-landing')
  animation.onfinish = animation.oncancel = () => {
    card.classList.remove('watch-cover-landing')
    image.remove()
    animation.onfinish = animation.oncancel = null
  }
  return animation
}

export function useWatchCoverMotion() {
  useEffect(() => {
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let frame = 0
    let flight: Animation | undefined
    function stop() {
      cancelAnimationFrame(frame)
      flight?.cancel()
    }
    const unsubscribe = useAppStore.subscribe((next, previous) => {
      if (next.view === previous.view) return
      stop()
      if (motion.matches) return

      const opening = next.view.kind === 'watch' && previous.view.kind !== 'watch'
      const returning = previous.view.kind === 'watch' && next.returnFocus
      if (!opening && !returning) return
      const id = opening ? next.history.at(-1)?.focus?.id : next.returnFocus?.id
      const track = next.view.kind === 'watch' ? next.view.track : previous.view.kind === 'watch' ? previous.view.track : null
      if (!id || !track?.cover || !['card', 'herocard', 'hero'].some(prefix => id === `${prefix}:${track.key}`)) return

      const source = opening ? cardCover(id) : null
      const from = visibleBox(opening ? source : document.querySelector(frameSelector))
      if (!from) return

      // 导航先照常进行。下一帧只移动封面，长列表和视频都不参与截图。
      frame = requestAnimationFrame(() => {
        const card = source ?? cardCover(id)
        const to = visibleBox(opening ? document.querySelector(frameSelector) : card)
        if (!to || !card?.naturalWidth || card.src.endsWith('/assets/cover-fallback.jpg')) return
        flight = moveCover(card, from, to, opening)
      })
    })
    const input = new AbortController()
    const options = { capture: true, passive: true, signal: input.signal }
    for (const event of ['wheel', 'pointerdown', 'keydown', 'resize']) window.addEventListener(event, stop, options)
    motion.addEventListener('change', stop, options)
    return () => {
      stop()
      unsubscribe()
      input.abort()
    }
  }, [])
}
