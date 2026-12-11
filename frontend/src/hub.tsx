import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { HubConnection, HubConnectionBuilder, HubConnectionState, LogLevel } from '@microsoft/signalr';
import { getAccessToken } from './api';

export type HubStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

interface HubContextValue {
  hub: HubConnection;
  status: HubStatus;
  /** Increases after every (re)connect, so screens can reload data they may have missed. */
  resyncKey: number;
}

const HubContext = createContext<HubContextValue | null>(null);

function createConnection() {
  return new HubConnectionBuilder()
    .withUrl('/hubs/call', {
      // Called on every (re)connect, so an expiring token is refreshed first.
      accessTokenFactory: async () => (await getAccessToken()) ?? '',
    })
    .withAutomaticReconnect({
      // Keep trying forever: 0s, 1s, 2s, 4s … capped at 15s.
      nextRetryDelayInMilliseconds: (ctx) => Math.min(15_000, ctx.previousRetryCount === 0 ? 0 : 1000 * 2 ** (ctx.previousRetryCount - 1)),
    })
    .configureLogging(LogLevel.Warning)
    .build();
}

/** One SignalR connection for the signed-in user: presence, chat and call signaling all share it. */
export function HubProvider({ children }: { children: ReactNode }) {
  const [hub] = useState(createConnection);
  const [status, setStatus] = useState<HubStatus>('connecting');
  const [resyncKey, setResyncKey] = useState(0);

  useEffect(() => {
    let stopped = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const start = async () => {
      if (stopped || hub.state !== HubConnectionState.Disconnected) return;
      setStatus('connecting');
      try {
        await hub.start();
        setStatus('connected');
        setResyncKey((k) => k + 1);
      } catch {
        if (stopped) return;
        setStatus('disconnected');
        retryTimer = setTimeout(start, 5000);
      }
    };

    hub.onreconnecting(() => setStatus('reconnecting'));
    hub.onreconnected(() => {
      setStatus('connected');
      setResyncKey((k) => k + 1);
    });
    hub.onclose(() => {
      if (stopped) return;
      setStatus('disconnected');
      retryTimer = setTimeout(start, 3000);
    });

    start();

    return () => {
      stopped = true;
      clearTimeout(retryTimer);
      hub.stop();
    };
  }, [hub]);

  return <HubContext.Provider value={{ hub, status, resyncKey }}>{children}</HubContext.Provider>;
}

export function useHub() {
  const ctx = useContext(HubContext);
  if (!ctx) throw new Error('useHub must be used inside HubProvider');
  return ctx;
}

/** Subscribes to a hub event for the lifetime of the component. */
export function useHubEvent<T>(hub: HubConnection, event: string, handler: (payload: T) => void) {
  const [latest] = useState(() => ({ current: handler }));
  latest.current = handler;

  useEffect(() => {
    const listener = (payload: T) => latest.current(payload);
    hub.on(event, listener);
    return () => hub.off(event, listener);
  }, [hub, event, latest]);
}
