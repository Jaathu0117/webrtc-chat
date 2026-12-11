import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';

export type Mode = 'light' | 'dark';

interface Theme {
  mode: Mode;
}

const STORAGE_KEY = 'webrtc.theme';
const DEFAULT: Theme = { mode: 'light' };

function load(): Theme {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT;
    // Older versions also stored an accent colour; it is ignored now (the app is green only).
    const parsed = JSON.parse(raw) as Partial<Theme>;
    return { mode: parsed.mode === 'dark' ? 'dark' : 'light' };
  } catch {
    return DEFAULT;
  }
}

/** Writes the theme onto <html>. Exported so index can apply it before React mounts (no flash). */
export function applyTheme(theme: Theme = load()) {
  const root = document.documentElement;
  root.dataset.mode = theme.mode;
  delete root.dataset.accent;
}

interface ThemeContextValue extends Theme {
  setMode: (mode: Mode) => void;
  toggleMode: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<Theme>(load);

  useEffect(() => {
    applyTheme(theme);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(theme));
  }, [theme]);

  const setMode = useCallback((mode: Mode) => setTheme({ mode }), []);
  const toggleMode = useCallback(() => setTheme((t) => ({ mode: t.mode === 'dark' ? 'light' : 'dark' })), []);

  return <ThemeContext.Provider value={{ ...theme, setMode, toggleMode }}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used inside ThemeProvider');
  return ctx;
}
