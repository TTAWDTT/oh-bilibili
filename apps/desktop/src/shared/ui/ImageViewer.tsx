import { useEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import { toastDone, toastFailure } from '../../app/notice'
import { saveOriginalImage } from '../lib/ipc'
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
  const stopWindowDrag = useRef<(() => void) | null>(null)
  const frame = useRef<HTMLDivElement>(null)
  const img = useRef<HTMLImageElement>(null)
  const clearWindowDrag = () => {
    stopWindowDrag.current?.()
    stopWindowDrag.current = null
  }
  useEffect(() => clearWindowDrag, [])
  function move(x: number, y: number, scale: number) {
    if (!frame.current || !img.current) return
    const maxX = Math.max(0, (img.current.clientWidth * scale - frame.current.clientWidth) / 2)
    const maxY = Math.max(0, (img.current.clientHeight * scale - frame.current.clientHeight) / 2)
    setOffset({ x: Math.max(-maxX, Math.min(maxX, x)), y: Math.max(-maxY, Math.min(maxY, y)) })
  }
  function changeZoom(index: number) {
    const next = Math.min(scales.length - 1, Math.max(0, index))
    move(offset.x, offset.y, scales[next]!)
    setZoom(next)
  }
  async function save() {
    setSaving(true)
    try { toastDone('已保存原图', await saveOriginalImage(src)) }
    catch (error) { toastFailure('保存原图', error) }
    finally { setSaving(false) }
  }
  return <>
    <div className="picture-viewport" ref={frame} data-zoomed={zoom > 0}
      onWheel={event => changeZoom(zoom + Math.sign(-event.deltaY))}
      onPointerDown={event => {
        if (!zoom || event.button !== 0) return
        clearWindowDrag()
        drag.current = { x: event.clientX - offset.x, y: event.clientY - offset.y }
        let captured = false
        try {
          event.currentTarget.setPointerCapture(event.pointerId)
          captured = true
        } catch {
          // 合成事件不支持指针捕获时，靠 window 兜底结束拖动。
        }
        if (!captured) {
          const endDrag = () => {
            drag.current = null
            clearWindowDrag()
          }
          window.addEventListener('pointerup', endDrag)
          window.addEventListener('pointercancel', endDrag)
          window.addEventListener('blur', endDrag)
          stopWindowDrag.current = () => {
            window.removeEventListener('pointerup', endDrag)
            window.removeEventListener('pointercancel', endDrag)
            window.removeEventListener('blur', endDrag)
          }
        }
      }}
      onPointerMove={event => {
        if (drag.current) move(event.clientX - drag.current.x, event.clientY - drag.current.y, scales[zoom]!)
      }}
      onPointerUp={event => {
        drag.current = null
        clearWindowDrag()
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId)
        }
      }}
      onPointerCancel={() => { drag.current = null; clearWindowDrag() }}
      onLostPointerCapture={() => { drag.current = null; clearWindowDrag() }}
      onDoubleClick={() => changeZoom(zoom ? 0 : 2)}>
      {failed ? <span>图片加载失败</span> : <img ref={img} src={src} alt="原图" draggable={false}
        onError={() => setFailed(true)} referrerPolicy="no-referrer"
        style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scales[zoom]})` }} />}
    </div>
    <div className="picture-tools">
      <button type="button" aria-label="缩小" disabled={!zoom} onClick={() => changeZoom(zoom - 1)}>−</button>
      <button type="button" aria-label="还原图片大小" onClick={() => changeZoom(0)}>{scales[zoom]! * 100}%</button>
      <button type="button" aria-label="放大" disabled={zoom === scales.length - 1} onClick={() => changeZoom(zoom + 1)}>+</button>
      <button type="button" disabled={saving} onClick={() => void save()}><Icon name="download" size={16} />保存原图</button>
    </div>
  </>
}

export function ImageViewer() {
  const photo = useGallery(state => state.photo)
  useEffect(() => {
    if (!photo) return
    const keyDown = (event: KeyboardEvent) => {
      if (!['Escape', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'Escape') closePhoto()
      else stepPhoto(event.key === 'ArrowLeft' ? -1 : 1)
    }
    window.addEventListener('keydown', keyDown, true)
    return () => window.removeEventListener('keydown', keyDown, true)
  }, [photo])
  return <Modal open={photo !== null} title="查看图片" description={null} onClose={closePhoto} width="max-w-[960px]">
    {photo && <>
      <ZoomablePhoto key={photo.pictures[photo.index]} src={photo.pictures[photo.index]!} />
      {photo.pictures.length > 1 && <div className="picture-tools">
        <button type="button" aria-label="上一张" onClick={() => stepPhoto(-1)}><Icon name="chevronLeft" size={16} /></button>
        <span className="num">{photo.index + 1} / {photo.pictures.length}</span>
        <button type="button" aria-label="下一张" onClick={() => stepPhoto(1)}><Icon name="chevronRight" size={16} /></button>
      </div>}
    </>}
  </Modal>
}
