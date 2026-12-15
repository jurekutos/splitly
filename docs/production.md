# Production packaging, backups and recovery

## Isolate environments

Keep releases, private environment files, durable state and backups in separate directories. Give each deployed environment its own service account, host name, loopback port, session secret, database directory and SMTP credentials. Restrict access to state, environment files and backups to the operator and the corresponding service account. Use a private local filesystem with SQLite locking and support for atomic rename and hard links.

| Setting                  | Development                   | Staging                                  | Production                               |
| ------------------------ | ----------------------------- | ---------------------------------------- | ---------------------------------------- |
| `NODE_ENV`               | `development`                 | `production`                             | `production`                             |
| `SPLITLY_ENV`            | `development`                 | `staging`                                | `production`                             |
| `DATABASE_PATH`          | Existing local path           | New absolute path outside the release    | New absolute path outside the release    |
| `APP_URL`                | Local HTTP origin             | Dedicated HTTPS origin                   | Dedicated HTTPS origin                   |
| `SESSION_SECRET`         | Local setting                 | Unique random secret                     | Separate unique random secret            |
| `SMTP_URL`, `MAIL_FROM`  | Optional                      | Dedicated test delivery settings         | Production delivery settings             |
| `STAGING_MAIL_ALLOWLIST` | Unused                        | Explicit comma-separated test recipients | Unused                                   |
| `BACKUP_DIRECTORY`       | Defaults to local `./backups` | Private absolute path                    | Separate private absolute path           |
| `BACKUP_KEEP`            | Default 14                    | Number of daily backups to retain, 1?365 | Number of daily backups to retain, 1?365 |

Configure `HOST` and `PORT` per service. Use `TRUST_PROXY=loopback` only when your proxy is on the same host and sets the forwarded headers itself. Set `CONTACT_EMAIL` for the public contact page. Generate independent secrets using `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` and store them in the private environment files.

Development still uses `npm start` with the existing `.env` and local database. The production scripts consume only the environment supplied by the operator. They do not load the development `.env`. Staging is visibly marked. Add Hana's test address and any other agreed test recipients to the staging allowlist before inviting them. Staging suppresses all other outgoing mail. Create staging fixtures through the UI.

Staging and production initialize their own empty database at a new path. A database stores its environment and installation ID. Deployed startup refuses an unmarked database or a database from another environment. Keep the staging process unable to access production files through OS permissions. The application marker is a guard against mistakes and does not replace filesystem isolation.

## Build and initialize

Use the exact Node.js LTS version in `.node-version`. Build on a Linux host or Linux build runner with the same architecture and libc as the target. In a clean release directory, with the intended environment supplied separately, run:

```sh
npm ci --include=dev
npm run build
npm prune --omit=dev
npm run verify:linux
```

The runtime check hashes and verifies a test value with Argon2 and encodes and decodes a WebP image using Sharp. Pack the resulting release with its production `node_modules`, runtime source, EJS and locale files, migrations, public assets including `public/app.css`, package manifests and `.node-version`. Keep private environment files, databases, uploads and backups outside the artifact. Build CSS before pruning. Use `start:production`, which has no build hook.

Initialize and start after loading the staging or production environment into the service:

```sh
npm run db:migrate
npm run db:check
npm run start:production
```

The first initialization applies migrations and verifies SQLite integrity and foreign keys. A fresh database has no users or groups. Later starts reuse its contents and use WAL. Managed startup stops if an existing database has pending migrations or migrations unknown to that release. The service exposes `/healthz` and `/readyz`.

## Schedule and verify backups

Schedule a daily run during a quiet period and alert on any failure. A cron-style schedule could run at `03:10` in the host's configured timezone. Use the same database configuration as the service. Run as the service account.

```sh
npm run db:backup
# Or load a private environment file explicitly in a scheduler:
node --env-file=/private/splitly-production.env src/db-cli.js backup
```

The command uses SQLite's online Backup API, verifies integrity and foreign keys and publishes a timestamped, standalone SQLite file only after verification. Retention matches the environment and installation ID and preserves the verified backup produced by that run. Pre-migration copies use the same retention; rollback copies created by restore are kept separately until the operator reviews them. Protect backups with the same care as the database and retain encrypted off-host copies. Rehearse restoring those copies on an isolated host. A raw copy of the active database file is unsafe when WAL is in use.

## Restore a backup

1. Stop Splitly and any other database writers. Pause backup scheduling and put the public endpoint into maintenance mode. Use the intended staging or production environment and verify its path before proceeding.
2. Select a verified backup that belongs to the same environment and installation. Restore is deliberately disabled for the development profile. The confirmation must match the environment.

```sh
npm run db:restore -- /private/backups/splitly-production-EXAMPLE.sqlite --confirm=production
npm run db:check
```

The command refuses a held writer or backup lock. It validates the source and staged replacement, preserves the current database as a verified rollback copy, checkpoints its WAL and halts if SQLite sidecars remain. The replacement is renamed atomically from the database directory. It does not merge changes made after the backup time. Preserve the rollback copy, inventory post-backup writes and reconcile or re-enter confirmed transactions before reopening. Rotate the session secret before reopening so sessions from the snapshot cannot reappear. If the restored snapshot has pending migrations and you intend to use the current code, run `npm run db:migrate` before restarting. Inspect the printed rollback path and keep it until recovery is verified.

Locks are local directories next to the database. After a process crash or forced kill they can remain. Check the recorded PID, confirm the service and all database operations are stopped, then remove only that stale lock directory. Leave SQLite sidecar handling to SQLite and the restore command.

## Update and roll back

1. Build and verify the candidate in a new release directory. Exercise it with staging data.
2. Stop writes, take a verified backup using the current release and record the backup and release identifiers.
3. Switch to the candidate release, keeping the same private state path. Run `db:migrate` from the candidate. When it sees pending migrations on an existing database, it creates another verified backup before applying them.
4. Check `db:check`, start the service and verify readiness. Keep the old release available.

For a code rollback, use `db:check` from the candidate rollback release before starting it on the active database. Unknown or unexpected migration history blocks startup. Use code-only rollback when the older release expects the exact applied schema. When schema versions differ, use the matching pre-upgrade backup and explicitly handle later writes. Do not remove migration markers or edit applied migration files to force compatibility. Releases older than this guard must not be used to bypass it.

## Smoke test before public traffic

- Verify HTTPS, forwarded headers, secure sign-in cookies and both health endpoints.
- Register, verify and sign in with a staging test account. Verify permitted invitation and reset mail and confirm recipients outside the allowlist receive nothing.
- Check empty initialization, create test data, restart and verify persistence. Compare balances and review an expense, attachment, settlement and CSV export in staging.
- Verify backup creation, perform a recovery drill, check startup and compare representative balances afterward.
- Configure TLS/DNS, SMTP delivery, process supervision, log redaction, disk monitoring and off-host backups on the target. If sharing a host, verify the existing application before and after the staging change.
