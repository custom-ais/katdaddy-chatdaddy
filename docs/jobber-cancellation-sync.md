# Jobber cancellation sync

## Billing and owner notifications

The Master Admin can open **Admin → Billing** to see cancellations and the email status for each notice. ChatDaddy sends the notice to the active Master Admin email using the configured SendGrid integration. A repeated Jobber delivery produces one cancellation and one email attempt. An email shown as accepted means SendGrid accepted it for delivery.

Jobber reschedule, completion, and invoice events update `data.jobberStatus` on the linked ChatDaddy booking and can email the same Master Admin. Billing can read that snapshot without a live Jobber round-trip. Completion and invoice classification uses the same `verifyReportAppointments` rules as statements. A second reschedule to a new time sends a new notice; a duplicate delivery of the same time does not.

The billing cycle defaults to the 15th through the 14th in Arizona time. Each ChatDaddy booking appears in the cycle when it was booked. Commission requires verified completion of the linked Jobber job and its visits by the cycle cutoff. Upcoming, unscheduled, incomplete, cancelled and unverified bookings have no charge. A Jobber outage leaves affected bookings unverified. The next run checks outstanding bookings again and includes a late completion once, at its original commission rate, in the first eligible open cycle. Revenue uses issued invoices attributable to the job. A missing or shared invoice contributes no revenue.

If a closed statement already charged for a cancelled booking, the next open statement credits the amount originally charged. This also applies to charges issued under the earlier per-booking policy. Previous statements retain the amounts originally issued.

Vercel calls three dedicated maintenance routes each morning: `/api/maintenance/billing-report` at 07:05 UTC, `/api/maintenance/jobber-maintain` at 07:10 UTC, and `/api/maintenance/jobber-subscriptions` at 07:15 UTC. Each run requires the production `CRON_SECRET` bearer token, stops at a 45-second deadline, and resumes unfinished Jobber work from saved cursors. `GET /api/maintenance/billing` remains available for a combined pass and returns HTTP 202 with `partial: true` when the deadline is reached. Configure a random `CRON_SECRET` in the Vercel production environment before deploying. The first run of a new cycle saves the itemized statement. Opening Billing also catches up any missed close. Select the closed date range and choose **Download itemized CSV** to get an invoice attachment.

## Jobber subscriptions

ChatDaddy uses the production `PUBLIC_ORIGIN` setting or the default destination shown here. After saving all ten subscriptions in the Jobber Developer Center, set `JOBBER_MANAGED_WEBHOOK_URL` in Vercel production to their exact HTTPS destination, including `/api/jobber/webhook`. With a connected account and an exact match, daily maintenance reports `jobberSubscriptions: "developer_center"`. This records the operator’s configuration and skips account-level registration. To confirm the topics themselves, open the app’s webhook settings in the Developer Center.

When `JOBBER_MANAGED_WEBHOOK_URL` is in `developer_center` mode, add these topics in the Jobber Developer Center if they are not already registered: `VISIT_COMPLETE`, `JOB_UPDATE`, `INVOICE_CREATE`, `INVOICE_UPDATE`, `INVOICE_DESTROY`, and `APP_DISCONNECT`. The original cancellation topics remain required. Marketplace review requires `APP_DISCONNECT`.

When the setting is absent or points elsewhere, maintenance uses the account API. It reads the connected app account’s subscriptions first and creates only missing topic-and-URL matches. A retry after a partial registration starts by reading Jobber again. Maintenance reports `jobberSubscriptions: "ready"` when the API confirms all ten subscriptions.

The checked Jobber schema exposes `webhookSubscriptions` and `webhookSubscriptionCreate`. The installed app’s OAuth permissions determine whether Jobber allows those operations. If Jobber denies access, open **Manage Apps** in the Jobber Developer Center, select the app connected to ChatDaddy, and open its webhook settings. Register each topic with the same HTTPS destination. [Jobber webhook setup](https://developer.getjobber.com/docs/using_jobbers_api/setting_up_webhooks/)

| Topic | Destination |
|---|---|
| `JOB_DESTROY` | `https://katdaddy-bookingbot.vercel.app/api/jobber/webhook` |
| `VISIT_DESTROY` | `https://katdaddy-bookingbot.vercel.app/api/jobber/webhook` |
| `JOB_CLOSED` | `https://katdaddy-bookingbot.vercel.app/api/jobber/webhook` |
| `VISIT_UPDATE` | `https://katdaddy-bookingbot.vercel.app/api/jobber/webhook` |
| `VISIT_COMPLETE` | `https://katdaddy-bookingbot.vercel.app/api/jobber/webhook` |
| `JOB_UPDATE` | `https://katdaddy-bookingbot.vercel.app/api/jobber/webhook` |
| `INVOICE_CREATE` | `https://katdaddy-bookingbot.vercel.app/api/jobber/webhook` |
| `INVOICE_UPDATE` | `https://katdaddy-bookingbot.vercel.app/api/jobber/webhook` |
| `INVOICE_DESTROY` | `https://katdaddy-bookingbot.vercel.app/api/jobber/webhook` |
| `APP_DISCONNECT` | `https://katdaddy-bookingbot.vercel.app/api/jobber/webhook` |

`APP_DISCONNECT` looks up `bob.jobber_connections` by the payload `accountId` and nulls only that account’s access and refresh tokens, then sets `disconnected_at`. Repeat deliveries are no-ops. An unknown account is acknowledged with HTTP 200 and a log line that contains no tokens. If the disconnected account is DVS, ChatDaddy keeps the legacy `public.chatdaddy_jobber_tokens` `id=1` row and nulls its access token, refresh token, and expiry so a leftover token cannot keep the app connected and PR #95 rollback can still find the row. Apply `supabase/wave1_legacy_jobber_tokens_nullable.sql` so those columns accept nulls. While DVS stays connected, booking, refresh, and the dual-write to that legacy row are unchanged. A rollback to pre-#95 `origin/main` against that null-token row is audited in `docs/jobber-main-rollback-null-tokens.md`.

The app needs read access to jobs, visits, and invoices. Jobber signs each delivery using the app’s existing OAuth client secret. The Vercel production environment must use the matching `JOBBER_CLIENT_SECRET`. The webhook accepts Jobber’s JSON payload and verifies its `X-Jobber-Hmac-SHA256` header against the raw request bytes. [Jobber webhook setup](https://developer.getjobber.com/docs/using_jobbers_api/setting_up_webhooks/)

### How a removal is confirmed

ChatDaddy matches the original Jobber account, job and visit identifiers on a confirmed booking. An authenticated deletion of that job or visit before the booked start time qualifies. For a visit deletion, ChatDaddy first checks the current job for replacement, completed and unscheduled visits. A visit still attached to the job or a schedule regeneration in progress prevents automatic cancellation. Jobber can regenerate visit IDs when editing a job schedule. [Jobber visit editing](https://help.getjobber.com/en/articles/visits/)

Closing a job prompts a check of the job’s deletion history. An exact deletion record for the booked visit, with no visits remaining on the job, can establish that the visit was removed. Daily recovery checks the same history for missed deliveries and uses the original deletion timestamp. Automatic cancellation after the scheduled start requires an explicit before-value showing that the deleted visit was incomplete. [Jobber cancellation workflow](https://help.getjobber.com/en/articles/what-if-a-job-gets-canceled/)

If a signed deletion arrives for the exact booked job or visit at or after its scheduled start, Billing can list the booking for Master review. ChatDaddy checks that the job is gone, or that the original job has no visits and no schedule regeneration in progress, in the original Jobber account. A visit deletion whose history explicitly shows the visit was complete is excluded. A missing job or visit earns no new commission. The Master checks that the service was actually canceled before confirming in Billing. ChatDaddy repeats the live Jobber checks at confirmation and records the time of the signed deletion. Maintenance alone can create a review for an unscheduled original visit. It needs an existing signed deletion marker to retain a deletion for Master review.

An archived job, a time change, an ordinary unscheduling, a missing schedule entry, a provider error or an unrelated deletion cannot establish that service was canceled. Jobber Receptionist may unschedule an appointment and add a note. Jobber’s Visit API exposes job-wide notes and no distinct canceled visit status. For a note-only cancellation, the Master Admin can verify the cancellation note in Jobber and confirm the cancellation in ChatDaddy. This review requires a fresh check that the linked account and job still have exactly one visit, that it is the original visit, and that Jobber reports it as incomplete and unscheduled. [Receptionist appointment handling](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/) · [Jobber API objects](https://developer.getjobber.com/docs/)

The app checks the connected account again when it reads evidence. After changing Jobber accounts, confirm the new account allows the subscriptions and reads used by this app. In the Developer Center’s GraphiQL, `WebHookTopicEnum` lists supported subscriptions. `Query.jobAuditEvents` and `JobAuditEvent.targetId` provide deletion evidence for a particular job. The account-wide delete log exposes display details but lacks an exact deleted item ID in the checked schema, so matching by name or title cannot safely reverse a booking fee. [Developer Center and GraphiQL](https://help.getjobber.com/en/articles/developer-center/) · [Jobber delete log](https://help.getjobber.com/en/articles/delete-log-report/)
