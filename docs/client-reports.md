# ChatDaddy client reports

Sign in as a Master Admin and open **Billing → Client reports**. Check the connected business name before choosing dates. The report covers ChatDaddy bookings for the connected company. It excludes office bookings and unsuccessful or tentative attempts.

### Test bookings

Marked tests stay on the operational schedule and in Jobber. New reports, exports, running booking estimates and future billing exclude these jobs before verification. Monthly reports also drop any outstanding test bookings. Older saved reports and closed statements retain their original values.

An operator can mark an existing ChatDaddy booking in the private server store with the key `billing:tester:<appointment ID>` and the value `{ "accountId": "<Jobber account ID>", "jobId": "<Jobber job ID>" }`. Both identifiers must match that booking. This excludes the linked job and repeat tests in that company with the same full name and either the same Jobber client ID or the same verified phone. Remove all applicable markers to stop the exclusion. Review any earlier charges separately.

## Run and share a report

1. Choose **Period start** and **Period end**. Both dates are included in Arizona time. The form starts with the last billing cycle. Select **Use last billing cycle** to return to those dates after running a custom range.
2. Choose **Run report**. Each run checks Jobber again and saves an independent snapshot. It leaves the billing ledger and Jobber records unchanged.
3. Review the completed count, verified invoice revenue and commission. The status filter changes the on-screen rows. **Download CSV** and **Print / PDF** always include the full report. The picker shows the latest 100 reports. Opening a saved report preserves the original values.

The dashboard, print view, CSV and email show **Name, Date Booked, Date Completed, Date Invoiced, Status, Job #, Invoice # and Revenue**.

- **Date Booked** is the day ChatDaddy created the booking.
- **Date Completed** is the Arizona date when both the Jobber job and all its visits were complete. ChatDaddy takes the latest verified completion time. A visit on December 17 with a job closed on December 18 shows December 18. A blank means there is no verified completion date in this snapshot.
- **Date Invoiced** is the issue date of the latest eligible invoice. It does not determine the billing period.

A job booked November 10 and completed November 20 counts in the November 15–December 14 cycle. A job booked December 3 and completed December 16 appears as **Completed later** on the earlier report. Its revenue and commission count in the December 15–January 14 cycle, even when that report runs first. A live Jobber visit scheduled beyond the cutoff cannot be billed early. All periods start at midnight in Arizona and include the full last day, up to the time the report runs.

## Schedule reports

Choose **Schedule reports**. Each connected company has one active schedule. Saving a new schedule replaces the previous one. **Edit schedule → Turn off schedule** stops future runs and preserves past reports.

- **One time** runs on a future date for the chosen completion window. The range must end before the run date.
- **Monthly** uses the next run date as the monthly anchor. A run on December 15 covers November 15 through December 14. Choose the 1st for calendar months. The 29th through 31st fall on the final day of a shorter month and return to the original day when possible. Unresolved jobs from earlier runs of the monthly schedule are checked again until completion or cancellation. Earlier rows show **Carried over**.
- **Email each scheduled report** is off by default. Enter one authorized business recipient to send the eight-column table and a CSV attachment. The report contains customer names and invoice details. Personal phone numbers, service addresses, booking notes and customer emails are excluded.

Reports are saved even when email is off. If any booking cannot be matched to the company or a job is unverified, delivery is held for review. Check the affected rows and run a fresh report after correcting the issue. An accepted email means the provider accepted it for delivery. A timeout or uncertain acceptance never triggers an automatic second send.

## Verification and billing

A scheduled time, local status, closed job or invoice alone cannot establish completion. ChatDaddy checks the linked Jobber company, job and original visit. The job must be complete and all visits must have completion evidence. A replacement visit can show upcoming work. A missing link, conflicting status, incomplete visit list or unavailable Jobber response leaves the job unverified and unbilled.

**Action required** means Jobber shows an open job with that status and no visits or invoices. This can happen when someone removes the schedule. ChatDaddy shows the job without billing it or assuming it was cancelled. Scheduled reports can include this verified status and the next monthly report checks the job again.

Revenue is the issued invoice total for completed jobs, in USD. It can differ from the price quoted at booking. For split invoices, the report lists the invoice numbers, displays the latest issue date and sums eligible totals. Draft and voided invoices are excluded. A shared invoice or missing invoice access leaves revenue blank. A verified completion can still earn its fee while the invoice is pending.

Reports and **Billing → Statements** apply the same Arizona cutoff. Both check earlier bookings for work completed in the period. Bookings made in the period also appear for follow-up, even if still unfinished. Jobs already charged in a preceding cycle cannot earn another fee. A job whose verification failed at closing can be recovered once in a later cycle. Statements also account for cancellation credits. A report cannot issue a charge or change a closed statement.

Earlier saved reports retain their original totals. A warning identifies snapshots saved before completion dates were tracked. Run a new report to apply the cutoff. Statements created under the old booking policy retain their original CSV format and charges. Jobs listed on an earlier booking-based statement appear as **Completed · Prior statement** in their completion period with no additional fee. New statement CSVs include the Arizona completion date alongside the original timestamp. See [cancellation sync](jobber-cancellation-sync.md).

## Deployment and checks

- The Jobber connection needs read access to jobs, visits and invoices. Confirm a known completed booking and an upcoming booking in a manual report before enabling email. If completion is verified but invoice columns are missing, check invoice permissions for the connected Jobber app.
- Vercel schedules `GET /api/maintenance/reports` daily at 15:10 UTC (8:10 AM Arizona time). It uses the existing production `CRON_SECRET` bearer token. A missed due date is picked up on the next successful daily check, one due period per invocation. A disconnected company cannot send. A run uses a stable ID and a durable email claim to prevent duplicate sends.
- Optional delivery uses the enabled email integration, `BOOKING_EMAIL_PROVIDER=sendgrid`, a configured SendGrid key and a verified sender. `BOOKING_REPORT_EMAIL` controls the separate internal booking alert. It never becomes the client recipient.
- The default fee is `BOOKING_COMMISSION_CENTS=1200`. Each booking keeps its original rate. Existing Postgres and Supabase REST installations use the current `bob.kv` store without a schema migration.
- Verification batches eight job IDs with a 15-second total budget. Large jobs get an expanded read of up to 100 visits and 25 invoices. Missing pages or incomplete amounts cannot be assumed complete. Review flagged records in Jobber.
- Run `npm test`, `npm run typecheck` and `npm run build`. The focused browser test uses Playwright and Chromium with synthetic data. Run `node --test tests/browser/client-reports.browser.mjs` after building. Set `CHROMIUM_EXECUTABLE_PATH` if Chromium is installed outside Playwright.
