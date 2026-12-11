# WebRtc Chat client

React + Vite + TypeScript client for the .NET API in this repo: 1:1 chat with read receipts, plus audio and video calls.

```
npm install
npm run dev        # http://localhost:5173
```

The dev server proxies `/api` and `/hubs` to the API at `https://localhost:5000`, so the browser makes no cross-origin calls. To use another address, set `VITE_API_TARGET`, for example in `client/.env.local`.

| File | What it does |
|---|---|
| `src/api.ts` | fetch wrapper: unwraps the API's `{ result, error }`, refreshes the token once on 401, and logs out when the refresh token has expired |
| `src/auth.tsx` | sign in, sign up and the current user |
| `src/hub.tsx` | the single SignalR connection: reconnects forever and reloads data after every reconnect |
| `src/hooks/useCall.ts` | the WebRTC call state machine (see the comment at the top of the file) |
| `src/components/ChatPane.tsx` | message history (loads older messages on scroll), sends optimistically with retry, read receipts |
| `src/components/CallOverlay.tsx` | incoming-call dialog and the in-call screen |

To test on one machine, open two browser profiles (for example one normal window and one private window) and sign in as `demo1` and `demo2`. The password for both is `demo123`.
