import { create } from 'zustand'
import { appendBookmark } from './bookmarkNotes'

type VideoNoteStore = {
  notes: Record<string, string>
  load: (key: string) => void
  set: (key: string, note: string) => void
  save: (key: string) => boolean
  append: (key: string, at: number, page: number, pageCount: number) => boolean
}

const prefix = 'oh-bilibili:watch-note:'
const noteKey = (key: string): string => prefix + key

export function savedVideoNotes(): Record<string, string> {
  const notes: Record<string, string> = {}
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(prefix)) notes[key.slice(prefix.length)] = localStorage.getItem(key) ?? ''
    }
  } catch {
    // 浏览器存储受限或禁用时退回已读取的部分结果。
  }
  return notes
}

function readStoredNote(key: string): string {
  try {
    return localStorage.getItem(noteKey(key)) ?? ''
  } catch {
    return ''
  }
}

export const useVideoNoteStore = create<VideoNoteStore>()((set, get) => ({
  notes: {},
  load: (key) => {
    set((state) => ({ notes: { ...state.notes, [key]: readStoredNote(key) } }))
  },
  set: (key, note) => set((state) => ({ notes: { ...state.notes, [key]: note } })),
  save: (key) => {
    const note = get().notes[key] ?? ''
    try {
      if (note.trim()) localStorage.setItem(noteKey(key), note)
      else localStorage.removeItem(noteKey(key))
      return true
    } catch {
      return false
    }
  },
  append: (key, at, page, pageCount) => {
    const state = get()
    const previous = key in state.notes ? state.notes[key]! : readStoredNote(key)
    const next = appendBookmark(previous, at, page, pageCount)
    set((current) => ({ notes: { ...current.notes, [key]: next } }))
    if (get().save(key)) return true
    set((current) => ({ notes: { ...current.notes, [key]: previous } }))
    return false
  },
}))
