# Rollback to origin/main after a DVS disconnect

This note audits `origin/main` (`db6bef5`, pre-#95) against a kept `public.chatdaddy_jobber_tokens` `id=1` row whose `access_token`, `refresh_token`, and `expires_at` are null.

`origin/main` `tokenStoreFor().load()` returns the row even when the tokens are null (`server/jobber.mjs:55-56`). Callers then key off `refreshToken`.

| Reader | origin/main | Verdict |
|---|---|---|
| Token load | `server/jobber.mjs:55-56` | Returns `{ accessToken: null, refreshToken: null, expiresAt: 0 }`. Does not throw. |
| Connected check | `server/jobber.mjs:135` | `Boolean(null)` is false. Reports disconnected. |
| Refresh | `server/jobber.mjs:177-181` | `accessToken` throws `JOBBER_NOT_CONNECTED` before refresh. No token POST. |
| Booking availability | `server/app.mjs:346`, `server/app.mjs:1339`, `server/app.mjs:1347` | `bookingOpen` is false, or `JOBBER_NOT_CONNECTED` becomes `{ slots: [], enabled: false }`. |
| Booking Jobber write | `server/app.mjs:965-984`, `server/jobber.mjs:179` | If a write still starts, `JOBBER_NOT_CONNECTED` retires the hold and returns 502. Not a 500. Online booking stays closed while disconnected. |
| Admin connected badge / Settings | `server/app.mjs:406`, `src/admin/SettingsPage.tsx:153`, `src/admin/SettingsPage.tsx:174` | `connected` is false. Badge shows not connected. A still-fresh healthy observation can replace that label with `API working — recent operation succeeded` (`SettingsPage.tsx:158`). That is a stale label, not a crash. |
| Jobber status / account identity | `server/jobber.mjs:583-585`, `server/jobber.mjs:741-742`, `server/app.mjs:460` | Revision is null. `connectedAccount` returns null. Dashboard catches lookup errors. |
| Admin Jobber users | `server/app.mjs:1969-1973` | `JOBBER_NOT_CONNECTED` becomes 409 `Connect Jobber first.` |
| Cron / cancellation sync | `server/cancellation-sync.mjs:147-156`, `server/cancellation-sync.mjs:182-185`, `server/jobber-subscriptions.mjs:38-39` | Subscriptions skip when `connectedAccount()` is null. Recovery catches inspect errors and retries later. |
| Webhook handler | `api/jobber-events.mjs:21-27` | HMAC verify does not read tokens. Processing errors are queued for retry. The webhook still returns 200 after enqueue. |
| Billing / reports | `server/billing-ledger.mjs:56-58`, `server/report-verification.mjs:133-134` | Account lookup failure is caught. `JOBBER_NOT_CONNECTED` stops verification without throwing out of the report. |
| Client Hub | `server/client-hub.mjs:10`, `server/client-hub.mjs:47` | Disconnected skips the hub link. |

`tests/main-rollback-null-tokens.test.mjs` loads `origin/main`'s `createJobber` and runs it against a null-token `id=1` row.

No audited `origin/main` reader throws a 500 solely because the kept row has null tokens. Reconnect Jobber before relying on Jobber booking after rollback.
