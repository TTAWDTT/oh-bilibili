import { useEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import { toastDone, toastFailure } from '../../app/notice'
import { saveOriginalImage } from '../lib/ipc'
import { isImeComposing } from '../lib/ime'
import { isTopOverlay } from './dialogStack'
import { Icon } from './Icon'
import { Modal } from './Modal'

type Gallery = { pictures: string[]; index: number }
const useGallery = create<{ photo: Gallery | null }>(() => ({ photo: null }))
const scales = [1, 1.5, 2, 3, 4]

export function openPhoto(pictures: string[], index: number) {
  useGallery.setState({ photo: { pictures, index } })
}

function closePhoto() {
  useGallery.setState({ photo: null })
}

function stepPhoto(delta: number) {
  const photo = useGallery.getState().photo
  if (photo) openPhoto(photo.pictures, (photo.index + delta + photo.pictures.length) % photo.pictures.length)
}

function ZoomablePhoto({ src }: { src: string }) {
  const [zoom, setZoom] = useState(0)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const activePointerId = useRef<number | null>(null)
  const wheelDelta = useRef(0)
  const zoomRef = useRef(zoom)
  const offsetRef = useRef(offset)
  zoomRef.current = zoom
  offsetRef.current = offset
  const stopWindowDrag = useRef<(() => void) | null>(null)
  const frame = useRef<HTMLDivElement>(null)
  const img = useRef<HTMLImageElement>(null)
  const clearWindowDrag = () => {
    stopWindowDrag.current?.()
    stopWindowDrag.current = null
  }
  const endDrag = () => {
    drag.current = null
    activePointerId.current = null
    clearWindowDrag()
  }
  useEffect(() => clearWindowDrag, [])
  function move(x: number, y: number, scale: number) {
    if (!frame.current || !img.current) return
    const maxX = Math.max(0, (img.current.clientWidth * scale - frame.current.clientWidth) / 2)
    const maxY = Math.max(0, (img.current.clientHeight * scale - frame.current.clientHeight) / 2)
    const next = { x: Math.max(-maxX, Math.min(maxX, x)), y: Math.max(-maxY, Math.min(maxY, y)) }
    offsetRef.current = next
    setOffset(next)
  }
  function changeZoom(index: number) {
    const next = Math.min(scales.length - 1, Math.max(0, index))
    zoomRef.current = next
    move(offsetRef.current.x, offsetRef.current.y, scales[next]!)
    setZoom(next)
  }
  useEffect(() => {
    const el = frame.current
    if (!el) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1
      const dy = event.deltaY * factor
      if (dy === 0) return
      if (wheelDelta.current !== 0 && Math.sign(wheelDelta.current) !== Math.sign(dy)) {
        wheelDelta.current = 0
      }
      wheelDelta.current += dy
      if (Math.abs(wheelDelta.current) < 40) return
      const step = Math.sign(-wheelDelta.current)
      wheelDelta.current = 0
      changeZoom(zoomRef.current + step)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])
  async function save() {
    setSaving(true)
    try { toastDone('已保存原图', await saveOriginalImage(src)) }
    catch (error) { toastFailure('保存原图', error) }
    finally { setSaving(false) }
  }
  return <>
    <div className="picture-viewport" ref={frame} data-zoomed={zoom > 0}
      onPointerDown={event => {
        if (!zoomRef.current || event.button !== 0 || activePointerId.current !== null) return
        clearWindowDrag()
        activePointerId.current = event.pointerId
        drag.current = { x: event.clientX - offsetRef.current.x, y: event.clientY - offsetRef.current.y }
        let captured = false
        try {
          event.currentTarget.setPointerCapture(event.pointerId)
          captured = true
        } catch {
          // 合成事件不支持指针捕获时，靠 window 兜底结束拖动。
        }
        if (!captured) {
          const finishPointer = (ev: Event) => {
            if (ev instanceof PointerEvent && activePointerId.current !== null && ev.pointerId !== activePointerId.current) return
            endDrag()
          }
          window.addEventListener('pointerup', finishPointer)
          window.addEventListener('pointercancel', finishPointer)
          window.addEventListener('blur', finishPointer)
          stopWindowDrag.current = () => {
            window.removeEventListener('pointerup', finishPointer)
            window.removeEventListener('pointercancel', finishPointer)
            window.removeEventListener('blur', finishPointer)
          }
        }
      }}
      onPointerMove={event => {
        if (drag.current && activePointerId.current === event.pointerId) {
          move(event.clientX - drag.current.x, event.clientY - drag.current.y, scales[zoomRef.current]!)
        }
      }}
      onPointerUp={event => {
        if (activePointerId.current !== event.pointerId) return
        endDrag()
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId)
        }
      }}
      onPointerCancel={event => {
        if (activePointerId.current !== event.pointerId) return
        endDrag()
      }}
      onLostPointerCapture={event => {
        if (activePointerId.current !== event.pointerId) return
        endDrag()
      }}
      onDoubleClick={() => changeZoom(zoom ? 0 : 2)}>
      {failed ? <span>图片加载失败</span> : <img ref={img} src={src} alt="原图" draggable={false}
        onError={() => setFailed(true)} referrerPolicy="no-referrer"
        style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scales[zoom]})` }} />}
    </div>
    <div className="picture-tools">
      <button type="button" aria-label="缩小" title="缩小" disabled={!zoom} onClick={() => changeZoom(zoom - 1)}>−</button>
      <button type="button" aria-label="还原图片大小" title="还原图片大小" onClick={() => changeZoom(0)}>{scales[zoom]! * 100}%</button>
      <button type="button" aria-label="放大" title="放大" disabled={zoom === scales.length - 1} onClick={() => changeZoom(zoom + 1)}>+</button>
      <button type="button" disabled={saving} onClick={() => void save()}><Icon name="download" size={16} />保存原图</button>
    </div>
  </>
}

export function ImageViewer() {
  const photo = useGallery(state => state.photo)
  const viewerRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!photo) return
    const keyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return
      if (event.key !== 'Escape' && event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      if (!isTopOverlay(viewerRef.current?.closest<HTMLElement>('[role="dialog"]') ?? null)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        closePhoto()
        return
      }
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (photo.pictures.length <= 1) return
      event.preventDefault()
      event.stopImmediatePropagation()
      stepPhoto(event.key === 'ArrowLeft' ? -1 : 1)
    }
    window.addEventListener('keydown', keyDown, true)
    return () => window.removeEventListener('keydown', keyDown, true)
  }, [photo])
  return <Modal open={photo !== null} title="查看图片" description={null} onClose={closePhoto} width="max-w-[960px]">
    {photo && <div ref={viewerRef}>
      <ZoomablePhoto key={`${photo.index}:${photo.pictures[photo.index]}`} src={photo.pictures[photo.index]!} />
      {photo.pictures.length > 1 && <div className="picture-tools">
        <button type="button" aria-label="上一张" title="上一张" onClick={() => stepPhoto(-1)}><Icon name="chevronLeft" size={16} /></button>
        <span className="num">{photo.index + 1} / {photo.pictures.length}</span>
        <button type="button" aria-label="下一张" title="下一张" onClick={() => stepPhoto(1)}><Icon name="chevronRight" size={16} /></button>
      </div>}
    </div>}
  </Modal>
}
