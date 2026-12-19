# Upgrading WhelkMail

WhelkMail is self-hosted: nobody can push an update into your deployment. This
guide is what the in-app notice links to when a newer release exists.

## Before you start

- The installed version is in **Settings → System → Version and updates**,
  together with the latest release it could find.
- A newer release is announced after the app compares your build with the latest
  published release on
  [github.com/WhelkMail/WhelkMail/releases](https://github.com/WhelkMail/WhelkMail/releases).
  The check runs from your Worker and is cached for a day; set
  `UPDATE_CHECK=off` to disable it.
- Read the release notes: they say whether the release adds a database
  migration. A release that needs one must not be deployed before the
  migration (or the app answers with a schema error).

## Upgrading a deployment

1. **Get the code.** Update your copy of the repository to the release tag:
   - GitHub fork: open your fork and use **Sync fork → Update branch**, then
     check that your fork's `main` matches the upstream tag.
   - Command line: `git fetch --tags && git checkout v1.2.3`.
2. **Install the exact dependencies.**
   ```bash
   npm ci
   ```
3. **Migrate, then deploy.** The order matters: a release can require a schema
   change, and publishing code that asks for a column the database does not have
   breaks every request until the migration runs.
   - **Workers (default):** `npm run deploy` does both, in the right order. It
     reads the D1 state first:
     - database with a `schema_migrations` registry → applies the pending
       migrations, then publishes the Worker;
     - new database → publishes, then applies `db/schema.sql` and records the
       baseline;
     - database without a registry, or unreadable → **stops** with instructions
       instead of guessing. For a first install on a project where D1 does not
       exist yet, pass `--init-db`:
       ```bash
       npm run deploy -- --init-db
       ```
   - **Pages:** apply the migrations yourself first, then let the project rebuild
     from the branch (or `npm run deploy:pages`):
     ```bash
     npm run db:migrate:remote
     npm run deploy:pages
     ```
   - **Docker:** rebuild the image and recreate the container, keeping the data
     volume. The SQLite file is migrated on start, before the server accepts
     requests:
     ```bash
     cd deploy/docker && docker compose up -d --build
     ```
4. **Reload the app.** A tab left open on the old bundle shows a "reload"
   notice; after the reload, Settings → System reports the new version.

## If something goes wrong

- **The app returns a schema error.** The code is newer than the database. Run
  `npm run db:migrate:remote`, then retry.
- **Settings → System says the check is unreachable.** Neither the GitHub API
  nor the releases feed could be reached from the Worker. The app keeps
  working; the last known answer stays cached. Run **Check again** to retry
  immediately. An optional `GITHUB_TOKEN` secret raises the API rate limit
  (the feed fallback needs no token).
- **Your fork is ahead of the latest release.** No notice is shown: only
  releases newer than your build are announced.

Releases and their notes are listed at
[github.com/WhelkMail/WhelkMail/releases](https://github.com/WhelkMail/WhelkMail/releases).

## Legacy relay drafts and IMAP references

Older releases could store a relay draft whose `messages.message_id` no longer
matched the copy appended to the IMAP mailbox (a modified draft received a new
Message-ID while the row kept the old one). Those copies cannot be verified by
Message-ID when their legacy IMAP pointer is repaired. WhelkMail deliberately
leaves such a pointer unchanged and refuses the operation instead of risking a
wrong message: the draft remains visible in WhelkMail, but the old mailbox copy
may need to be opened directly in the provider, and saving the draft again
creates a fresh, verifiable copy. New and subsequently saved drafts update the
Message-ID together with the pointer and are repaired normally.
