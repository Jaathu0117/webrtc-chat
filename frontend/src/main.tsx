import { createRoot } from 'react-dom/client';
import App from './App';
import { applyTheme } from './theme';
import './styles.css';

// Apply the saved theme to <html> before the first paint, so there is no flash of the wrong theme.
applyTheme();

// No StrictMode: its double-mounted effects would start and stop the SignalR connection twice in development.
createRoot(document.getElementById('root')!).render(<App />);
