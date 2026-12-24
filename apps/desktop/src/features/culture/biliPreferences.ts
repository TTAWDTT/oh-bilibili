import { create } from 'zustand'

export const BILI_CULTURE_STORAGE_KEY = 'oh-bilibili:culture'
export const BILI_SPAM_SHIELD_STORAGE_KEY = 'oh-bilibili:spam-shield'

type BiliCultureState = {
  enabled: boolean
  setEnabled: (enabled: boolean) => void
  spamShield: boolean
  setSpamShield: (enabled: boolean) => void
}

function readStoredFlag(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null) return fallback
    if (raw === '0' || raw === 'false') return false
    if (raw === '1' || raw === 'true') return true
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === 'boolean') return parsed
    if (parsed && typeof parsed === 'object' && 'enabled' in parsed) {
      return (parsed as { enabled: unknown }).enabled !== false
    }
  } catch {
    // 存储受限或内容异常时退回默认值。
  }
  return fallback
}

function writeStoredFlag(key: string, enabled: boolean): void {
  try {
    localStorage.setItem(key, enabled ? '1' : '0')
  } catch {
    // 隐私模式下忽略写入失败，当前会话内仍可即时切换。
  }
}

export const useBiliCulture = create<BiliCultureState>((set) => ({
  enabled: readStoredFlag(BILI_CULTURE_STORAGE_KEY, true),
  setEnabled: (enabled) => {
    set({ enabled })
    writeStoredFlag(BILI_CULTURE_STORAGE_KEY, enabled)
  },
  spamShield: readStoredFlag(BILI_SPAM_SHIELD_STORAGE_KEY, false),
  setSpamShield: (spamShield) => {
    set({ spamShield })
    writeStoredFlag(BILI_SPAM_SHIELD_STORAGE_KEY, spamShield)
  },
}))
