# Splitly

Splitly is a server-rendered app for sharing expenses. Phase 5 redesigns the dashboard and workflows around the existing shared expense ledger, analytics, and exports. The project lives in the `Splitify` folder.

## Run locally

Use Node.js 22.18 or newer and npm. Run these commands from the project folder in PowerShell.

```powershell
npm.cmd ci
Copy-Item .env.example .env
npm.cmd run migrate
npm.cmd start
```

Open [Splitly locally](http://127.0.0.1:3000). On macOS or Linux, use `npm` and `cp .env.example .env`. Startup builds Tailwind and applies any pending database migrations. The default SQLite file is `data/splitly.sqlite`. Node 22 may print an experimental SQLite warning.

### Review in the browser

1. Open the landing page and try About, Contact, Privacy and Terms. Use the language selector in the top right and the theme button in the footer.
2. Create an account using an example email address you control locally, such as `ana@example.test`. Attempt to sign in before verification.
3. Copy the `[Splitly dev mail] verify` URL from the terminal into the browser. Enter the account password on the verification page, then sign in. The dashboard opens on the group onboarding screen.
4. Open Settings. Change your name, upload or remove a profile photo, and switch language and theme. Sign out and back in to confirm those preferences persist.
5. Use the forgot-password form and open the `[Splitly dev mail] reset` URL. Set a new password. Reopening the same link should show an error.
6. Sign out and visit `/app/settings`. Confirm you are redirected to sign-in.

Development mail goes to the server terminal when `SMTP_URL` is unset. The terminal displays sensitive one-time links. Keep this workflow local and use test accounts. If you change `PORT`, update `APP_URL` as well.

### Review groups and expenses

1. Sign in and create a group from **Groups**. The sidebar lets you switch groups. Sign out and back in to check that the last selected group opens.
2. Open **Manage group** and create an invitation link or send an email invitation. For local email invitations, look for `[Splitly dev mail] invite` in the server output. Open the link in a separate browser profile, sign in as another verified user, and explicitly accept.
3. Invite a third user. In **Expenses**, add an expense of **10.00 EUR** split equally among all three. The shares should be 3.34, 3.33 and 3.33. Try an exact or percentage split and add an image or ordinary PDF receipt.
4. Edit the expense as a regular member. Check that history shows the actor and both versions. Use the date, category, payer, and participant filters. Delete the expense and open its retained history through **Deleted expenses**.
5. Try leaving as the sole administrator, then promote another member and retry. A departed member loses group and receipt access. Record IDs and past expense shares remain available to active members.

### Review balances and settlements

1. Open a group’s **Dashboard**. Select a month or enter a date range. Verify that the expenses, category totals, member shares and hypothetical period balance reflect that period, while the all-time outstanding balance remains the same.
2. For two members, enter a €100 expense paid by A and split equally. The dashboard shows B owing €50. Record a €20 payment from B to A under **Settlements**. B now owes €30. Editing the expense to €80 changes that to €20. Reverse the payment to restore the €40 debt.
3. Open the payment history to see the actor and the versions before and after a change. Try an amount above the permitted balance and check that it is rejected without changing the ledger.
4. After a member leaves, use an active account to view the remaining balance. Coordinate the payment privately outside Splitly, then use **Settlements** to record it on their behalf. Former members lose direct group access.

### Review analytics and exports

1. Open a group’s **Dashboard** and change the month or date range. Review spending and category charts alongside the all-time outstanding balance.
2. Open **Statistics** (Slovenian **Statistika**) and try the month, year and custom date filters. Compare spending by category, who paid and who shares the cost, and inspect the balance trend and recorded payments.
3. Choose **Export data**, confirm the dates, and download CSV and XLSX. Use **Excel CSV (;)** for regional settings with semicolon separators and decimal commas, or **CSV (,)** for standard comma-delimited output. Both CSVs use a `record_type` column. The workbook has separate Expenses, Allocations and Settlements sheets.

### Review the redesigned interface

- On desktop, collapse the sidebar, reload, and switch between groups. On mobile, use the bottom navigation and **More** to reach group and account settings.
- Select an expense from the table or a mobile card. Inspect the detail drawer, edit in place, and open its history. The centre mobile action opens the full-screen Add Expense form.
- Open **Settlements** and record a suggested partial amount. Use the status filter to find reversed payments and review a record's history.
- Use the five Statistics tabs and try distinct payer and participant filters. Open the same export workflow from **Statistics** and **Settings → Data Export**.
- Change appearance in **Settings**, including the optional browser-local system theme, and try the three languages from the header.

## Checks

```powershell
npm.cmd test
npm.cmd run lint
npm.cmd run format:check
npm.cmd run build
```

The tests use isolated in-memory SQLite databases and an injected mail capture. The database migrations are ordered SQL files in `src/migrations`. They create accounts, email tokens, sessions, the 15 fixed expense categories, group memberships, invitations, expenses, allocations, receipts, settlements and audit events. SQLite backups include receipt data.

## Production configuration

Set `NODE_ENV=production`, `APP_URL` to the HTTPS origin, `DATABASE_PATH` to an absolute path in Splitly’s private data directory, and `SESSION_SECRET` to a dedicated random secret. Generate a secret with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Set `SMTP_URL` to a dedicated SMTP service (for example, `smtps://user:password@smtp.example.com:465`; URL-encode credentials) and `MAIL_FROM` to a verified sender. SMTP requires TLS. Configure `CONTACT_EMAIL` for the public contact page. Keep credentials in the process environment or a private environment file.

The intended setup is one Splitly process bound to loopback behind a dedicated HTTPS reverse-proxy virtual host. Set `TRUST_PROXY=loopback` for a proxy on the same host that overwrites forwarded headers. Keep request query strings out of proxy logs for verification and password-reset links. Back up SQLite using its online backup facility or stop the process and take a consistent snapshot before migrations. Keep Splitly’s database, secrets, process, host configuration and backups separate from Moja kuhinja. Test SMTP delivery and a backup restore in a separate environment ahead of launch.

See [DECISIONS.md](DECISIONS.md) for implementation decisions and remaining launch requirements.
