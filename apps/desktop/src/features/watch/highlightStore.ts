import type { Track } from '../../shared/lib/contract'

export type Highlight = {
  id: string
  track: Track
  page: number
  atMs: number
  savedAt: number
  title: string
  quote: string
  thumbnail: string
}

async function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('oh-bilibili-highlights', 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore('cards', { keyPath: 'id' })
      request.result.createObjectStore('pictures')
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function read<T>(table: string, select: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database()
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = select(db.transaction(table).objectStore(table))
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

async function update(write: (cards: IDBObjectStore, pictures: IDBObjectStore) => void): Promise<void> {
  const db = await database()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['cards', 'pictures'], 'readwrite')
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error ?? new Error('无法保存名场面'))
      write(tx.objectStore('cards'), tx.objectStore('pictures'))
    })
  } finally {
    db.close()
  }
}

export function saveHighlight(card: Highlight, picture: Blob): Promise<void> {
  return update((cards, pictures) => {
    cards.put(card)
    pictures.put(picture, card.id)
  })
}

export function removeHighlight(id: string): Promise<void> {
  return update((cards, pictures) => {
    cards.delete(id)
    pictures.delete(id)
  })
}

export async function listHighlights(): Promise<Highlight[]> {
  const cards = await read<Highlight[]>('cards', (table) => table.getAll())
  return cards.sort((a, b) => b.savedAt - a.savedAt)
}

export async function readHighlightPicture(id: string): Promise<Blob> {
  const picture = await read<Blob | undefined>('pictures', (table) => table.get(id))
  if (!picture) throw new Error('找不到这张图片')
  return picture
}
