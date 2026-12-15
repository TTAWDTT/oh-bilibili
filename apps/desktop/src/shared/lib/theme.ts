import { create } from 'zustand'

export type ThemePreference = 'light' | 'dark' | 'system'
type ResolvedTheme = Exclude<ThemePreference, 'system'>

const storageKey = 'oh-bilibili:theme'
const darkSchemeQuery = '(prefers-color-scheme: dark)'

export const themeOptions: { value: ThemePreference; label: string }[] = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
]

export function isThemePreference(value: unknown): value is ThemePreference {
  return themeOptions.some((option) => option.value === value)
}

function readThemePreference(): ThemePreference {
  let saved
  try {
    saved = localStorage.getItem(storageKey)
  } catch {
    return 'system'
  }
  return isThemePreference(saved) ? saved : 'system'
}

export const useThemePreference = create<{ preference: ThemePreference; resolved: ResolvedTheme }>(() => ({
  preference: 'system',
  resolved: typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
}))

function applyTheme(preference: ThemePreference, prefersDark: boolean) {
  const resolved: ResolvedTheme = preference === 'system' ? (prefersDark ? 'dark' : 'light') : preference
  document.documentElement.dataset.theme = resolved
  useThemePreference.setState({ resolved })
}

export function startTheme() {
  const media = matchMedia(darkSchemeQuery)
  const preference = readThemePreference()
  useThemePreference.setState({ preference })
  applyTheme(preference, media.matches)
  media.addEventListener('change', (event) => {
    if (useThemePreference.getState().preference === 'system') applyTheme('system', event.matches)
  })
}

export function saveThemePreference(preference: ThemePreference) {
  useThemePreference.setState({ preference })
  applyTheme(preference, matchMedia(darkSchemeQuery).matches)
  try {
    localStorage.setItem(storageKey, preference)
  } catch {}
}
