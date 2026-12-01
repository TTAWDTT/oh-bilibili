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
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key?.startsWith(prefix)) notes[key.slice(prefix.length)] = localStorage.getItem(key) ?? ''
  }
  return notes
}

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
