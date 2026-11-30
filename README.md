# DOMINEX (Build. Rent. Grow.)

Rental and property management platform for Cameroon: verified identities, video feed, applications with certificate of demand,
meeting and contract (with renewal rule), wallet (MTN / Orange proof upload), issue reports through the admin, tenant ratings,
concession plan with satisfaction faces, admin revenue statement (recette), PWA with push notifications.

## Files (all at the root, upload them one by one or all at once)
server.js, package.json, package-lock.json, index.html, sw.js, manifest.webmanifest, logo.png, icon-192.png, icon-256.png,
icon-512.png, favicon.png, railway.json, .gitignore, README.md

## Deploy on Railway
1. Create a GitHub repository and upload all these files at the root.
2. In Railway: the project already has a PostgreSQL service and a web service with its variables. Open the web service,
   Settings, Source, connect the GitHub repository. It builds with `npm install` and starts with `node server.js`.
3. Settings, Networking: Generate Domain (already done if you see a public URL).

## Variables (web service)
| Name | Purpose |
|---|---|
| DATABASE_URL | `${{Postgres.DATABASE_URL}}` (reference to the Postgres service) |
| ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_NAME | The administrator account. It is created or updated at every start. Change the password here when you want. |
| SHOW_CODES | `true` shows the email code on screen (testing only). Set to `false` once email works. |
| BREVO_API_KEY + MAIL_FROM | Send verification emails with Brevo (free). MAIL_FROM must be a sender verified in Brevo. |
| RESEND_API_KEY + MAIL_FROM | Alternative: Resend (needs a verified domain). |
| SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS | Alternative: SMTP (Railway blocks SMTP on some plans, prefer the HTTP providers above). |
| MOMO_NUMBER, ORANGE_NUMBER | Numbers shown to users when they deposit money |
| JWT_SECRET | Optional. If empty, a secret is generated and stored in the database. |

## Notifications and install
The site is a PWA. On Android open the browser menu and choose Install app. On iPhone tap Share, then Add to Home Screen.
Once opened from the home screen, the dashboard shows Enable notifications.

## Notes
- Identity face matching runs in the browser (face-api from jsDelivr). A suspicious or unavailable scan goes to admin review.
- Images are stored in PostgreSQL. ID card images and selfies are private (owner, admin, and the landlord concerned).
- Contract expiry and renewal reminders are checked every 30 minutes.
