import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, getTokens, onTokensChange, setTokens } from './api';
import { forgetKeys, unlockKeys } from './crypto/session';
import type { AuthTokens, Me } from './types';

interface AuthContextValue {
  me: Me | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  register: (username: string, email: string, password: string, displayName: string) => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [tokens, setTokenState] = useState(getTokens);
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(!!getTokens());

  useEffect(() => {
    const unsubscribe = onTokensChange(setTokenState);
    return () => {
      unsubscribe();
    };
  }, []);

  // Load the profile whenever we have a session; drop it when the session ends.
  const hasSession = !!tokens;
  useEffect(() => {
    if (!hasSession) {
      forgetKeys(); // signed out or session expired: the private key leaves this device
      setMe(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    api<Me>('/api/v1/User/me')
      .then((profile) => !cancelled && setMe(profile))
      .catch(() => !cancelled && setTokens(null))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [hasSession]);

  const login = useCallback(async (username: string, password: string) => {
    const result = await api<AuthTokens>('/api/v1/Auth/login', {
      method: 'POST',
      auth: false,
      body: { login: { username, password } },
    });
    setTokens(result);
    // Unlock end-to-end encryption while the password is at hand. If this fails (e.g. network),
    // the app asks for the password again on the unlock screen.
    await unlockKeys(password).catch((e) => console.warn('Could not unlock encryption keys', e));
  }, []);

  const register = useCallback(
    async (username: string, email: string, password: string, displayName: string) => {
      await api('/api/v1/Auth/register', {
        method: 'POST',
        auth: false,
        body: { register: { username, email, password, displayName: displayName || null } },
      });
      await login(username, password);
    },
    [login],
  );

  const logout = useCallback(() => setTokens(null), []);

  return <AuthContext.Provider value={{ me, loading, login, register, logout }}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
