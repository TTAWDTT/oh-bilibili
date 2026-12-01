import { create } from 'zustand'
import { appendBookmark } from './bookmarkNotes'

type VideoNoteStore = {
  notes: Record<string, string>
  load: (key: string) => void
  set: (key: string, note: string) => void
  save: (key: string) => boolean
  append: (key: string, at: number, page: number, pageCount: number) => boolean
}

const noteKey = (key: string): string => `oh-bilibili:watch-note:${key}`

export const useVideoNoteStore = create<VideoNoteStore>()((set, get) => ({
  notes: {},
  load: (key) => {
    try {
      set((state) => ({ notes: { ...state.notes, [key]: localStorage.getItem(noteKey(key)) ?? '' } }))
    } catch {
      set((state) => ({ notes: { ...state.notes, [key]: '' } }))
    }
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
    const previous = get().notes[key] ?? ''
    const next = appendBookmark(previous, at, page, pageCount)
    set((state) => ({ notes: { ...state.notes, [key]: next } }))
    if (get().save(key)) return true
    set((state) => ({ notes: { ...state.notes, [key]: previous } }))
    return false
  },
}))
