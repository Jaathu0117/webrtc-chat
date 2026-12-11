import { useTheme } from '../theme';

/** Light/dark toggle, shown as a round header icon button. */
export function ThemePicker({ className = '' }: { className?: string }) {
  const { mode, toggleMode } = useTheme();
  const label = mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';

  return (
    <button type="button" className={`icon-btn ${className}`} onClick={toggleMode} title={label} aria-label={label}>
      {mode === 'dark' ? '☀️' : '🌙'}
    </button>
  );
}
