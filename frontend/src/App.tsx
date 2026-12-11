import { AuthProvider, useAuth } from './auth';
import { E2eeProvider } from './e2ee';
import { HubProvider } from './hub';
import { ThemeProvider } from './theme';
import { Home } from './pages/Home';
import { Login } from './pages/Login';

function Shell() {
  const { me, loading } = useAuth();

  if (loading) return <div className="splash">Loading…</div>;
  if (!me) return <Login />;

  // A fresh hub connection per signed-in user.
  return (
    <HubProvider key={me.id}>
      <E2eeProvider me={me}>
        <Home me={me} />
      </E2eeProvider>
    </HubProvider>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <Shell />
      </AuthProvider>
    </ThemeProvider>
  );
}
