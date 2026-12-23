import { create } from 'zustand'

export const BILI_CULTURE_STORAGE_KEY = 'oh-bilibili:culture'

type BiliCultureState = {
  enabled: boolean
  setEnabled: (enabled: boolean) => void
}

function readStoredCulturePreference(): boolean {
  try {
    const raw = localStorage.getItem(BILI_CULTURE_STORAGE_KEY)
    if (raw === null) return true
    if (raw === '0' || raw === 'false') return false
    if (raw === '1' || raw === 'true') return true
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === 'boolean') return parsed
    if (parsed && typeof parsed === 'object' && 'enabled' in parsed) {
      return (parsed as { enabled: unknown }).enabled !== false
    }
  } catch {
    // 存储受限或内容异常时默认开启 B 站风味提示。
  }
  return true
}

function writeStoredCulturePreference(enabled: boolean): void {
  try {
    localStorage.setItem(BILI_CULTURE_STORAGE_KEY, enabled ? '1' : '0')
  } catch {
    // 隐私模式下忽略写入失败，当前会话内仍可即时切换。
  }
}

export const useBiliCulture = create<BiliCultureState>((set) => ({
  enabled: readStoredCulturePreference(),
  setEnabled: (enabled) => {
    set({ enabled })
    writeStoredCulturePreference(enabled)
  },
}))
