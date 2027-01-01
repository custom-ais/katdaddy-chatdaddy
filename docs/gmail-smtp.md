# Gmail SMTP for ChatDaddy email

ChatDaddy can send booking reports, Jobber lifecycle alerts, client reports, and other appointment email through a Google Workspace mailbox instead of SendGrid. SendGrid stays available when `BOOKING_EMAIL_PROVIDER=sendgrid`.

No database migration is required.

## Google Workspace

1. Sign in to the Workspace account that will send the mail.
2. Turn on **2-Step Verification** for that account: [https://myaccount.google.com/signinoptions/two-step-verification](https://myaccount.google.com/signinoptions/two-step-verification).
3. Create an app password at [https://myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords). Google shows the 16-character password in groups of 4; ChatDaddy strips the spaces.
4. If mail should come from a Send-as alias, add and verify that alias on the same account. `GMAIL_FROM_EMAIL` must be the SMTP user or one of those aliases.

## Vercel (`chatdaddy` Production)

Set these environment variables on the **chatdaddy** Vercel project, Production only unless you also want Preview to send mail:

| Name | Required | Default |
| --- | --- | --- |
| `GMAIL_SMTP_USER` | yes | none — the Workspace address that authenticates |
| `GMAIL_SMTP_APP_PASSWORD` | yes | none — the 16-character app password |
| `GMAIL_FROM_EMAIL` | no | `GMAIL_SMTP_USER` |
| `GMAIL_FROM_NAME` | no | empty — messages send with the from address only |
| `BOOKING_EMAIL_PROVIDER` | yes | none — set to `gmail` |

Then **redeploy** Production so the new variables and provider selection take effect.

Leave the existing SendGrid variables in place if you may switch back. They are unused while `BOOKING_EMAIL_PROVIDER=gmail`.

## Check

After the redeploy, open **Settings → Connections**. The email row should name Gmail and show configuration present. **Send test report** should be accepted by Gmail. A 535 response means the app password or 2-Step Verification is wrong; ChatDaddy records that as a rejected send.
