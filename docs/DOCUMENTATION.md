# WhelkMail — Technical Documentation

This document covers the architecture, security model, mailbox behavior and storage.

> **Deploying?** [DEPLOYMENT.md](DEPLOYMENT.md) compares Workers, Pages and Docker. **Using Cloudflare?** Start with [CLOUDFLARE.md](CLOUDFLARE.md). It covers dashboard clicks, exact commands, bindings, secrets, OAuth setup, verification and troubleshooting.

## 1. Scope

WhelkMail is a **webmail client**, not a mail server.

- It connects to existing mailboxes through IMAP and SMTP.
- It does not receive mail directly, does not run an MTA, and does not listen on ports 25/143/993/465/587.
- It does not create mailboxes. Thunderbird and mobile clients can keep connecting to the same provider independently.
- For domains with no SMTP, a separate **relay account** type sends through an HTTP email API and keeps sent copies/drafts on Google Drive, Cloudflare R2 or in the Sent/Drafts folders of another IMAP account. Cloudflare Email Service is available as an experimental relay: the maintainer has not verified it against a real Cloudflare account.

## 2. Architecture

```
Browser (React/Vite)
        |
        | HTTPS, same-origin /api
        v
API core (server/app.ts + functions/api handlers)
        |
        +-- Cloudflare Workers (default): D1, R2, cloudflare:sockets, cron triggers
        +-- Cloudflare Pages:   D1, R2, cloudflare:sockets, worker/ cron
        +-- Docker / Node 24:            SQLite (node:sqlite), S3, node:net/tls, built-in cron
        |
        +-- OAuth: Google and Microsoft (XOAUTH2), Google Drive (archive)
        +-- HTTP relay APIs (send-only accounts)
```

The endpoints under `functions/api` are shared by all three targets. `server/app.ts`
provides the same authentication, origin and security-header middleware as the
Pages `_middleware.ts`; `server/routes.ts` maps every handler for the Workers and
Node dispatchers, while Pages keeps its native file routing. Runtime differences
are isolated in small adapters: D1 vs `node:sqlite`, R2 vs an S3 bucket exposed
through the same `put/get/delete` surface, and `cloudflare:sockets` vs
`node:net`/`node:tls`.

Key constraints:

- Browsers cannot speak IMAP/SMTP, so all mailbox traffic goes through the API backend.
- Cloudflare Workers can open **outbound** TCP sockets with `cloudflare:sockets`. They cannot accept inbound TCP connections. Node/Docker opens the same outbound connections with `node:net`/`node:tls`.
- Port 25 is blocked by Cloudflare and is not used.
- IMAP `IDLE` is not supported across requests. The UI refreshes on navigation, after sending, or on reload.

## 3. Request flows

### List messages

1. `GET /api/messages?accountId=all&folder=inbox`
2. The list is served from the D1 mirror first. If the folder has never been synced, the request bootstraps the newest headers from IMAP; otherwise a stale folder returns the cached list immediately and schedules a background sync.
3. The sync reads `UIDNEXT` from `SELECT` and fetches new UIDs plus bounded backfill windows instead of running `UID SEARCH ALL` on every pass. `BODYSTRUCTURE` is parsed locally to detect attachments without downloading message bodies.
4. Headers are parsed with `postal-mime`; results from all accounts are merged and sorted. Relay accounts contribute their D1 `messages` rows.
5. The merge sorts with `compareByDateDesc` (`sent_at` descending, `id` descending) — the same order as the SQL `ORDER BY sent_at DESC, id DESC` and the keyset cursor (`sent_at < ? OR (sent_at = ? AND id < ?)`). The two sides must agree: with an ascending tie-break, two messages sharing a timestamp would be returned twice and, after the client deduplicates with `mergePage`, silently disappear from the list.
6. After the response, the server prefetches the newest few bodies (one message per account in the unified view, up to three for a selected account) into the D1 body cache with `UID FETCH ... (BODY.PEEK[])` on a single connection.

### Search

1. `GET /api/messages/search?q=...` returns matching messages from the D1 mirror (Inbox, Sent, Drafts, Spam, optionally one folder) plus matching contacts.
2. Matching is a case-insensitive **substring** test (`lower(column) LIKE ?`), not a tokenized full-text index: no stemming, no fuzzy matching, and every term must appear inside the searched columns (`subject`, `snippet`, `from_email`, `from_name`, `to_json`, `cc_json`, and `search_text` or `body_text`).
3. `imap_messages.search_text` keeps up to 4.000 characters of body text, filled when a body is parsed (message opened, archived, or snippet backfill). Search therefore matches body words only for messages indexed so far; the rest still match sender, recipients and subject. Relay rows search their stored `body_text`.
4. Results are paginated with the same (date, id) cursor and merge order as the list endpoint.

### Read a message

1. `GET /api/messages/:id`
2. The ID encodes the account, folder and UID (`i_<account>.<folder>.<uid>`) or a relay row (`r_<uuid>`).
3. The raw MIME is served from the D1 body cache when available, then from the R2/Drive archive, then from IMAP. A body fetched from IMAP or the archive is stored in the D1 cache (up to 512 KB) to make later opens and attachment requests fast.
4. Text, HTML and attachment metadata are returned. The message is marked `\Seen` for Inbox and Spam items. Cache/archive hits update D1 immediately and mark the provider asynchronously, so the HTTP response does not wait for a second IMAP connection.
5. HTML is rendered by the client in a sandboxed iframe with a restrictive CSP; scripts and forms are disabled. Remote images are blocked by default and can be enabled per message. Small `cid:` images are embedded as data URIs in the detail response; larger ones fall back to the authenticated attachment endpoint.

### Message actions

1. `POST /api/messages/actions` with `{ ids, action: "delete" | "spam" | "move", target?: "inbox" | "spam" | "trash" }`.
2. IMAP messages are grouped by account and folder; one connection copies the UIDs to the target with `UID COPY` and removes them from the source with `UID STORE +FLAGS (\Deleted)` plus `UID EXPUNGE`.
3. Delete moves the message to the provider Trash; spam moves it to the `\Junk` folder; not-spam moves it back to Inbox.
4. The D1 mirror is updated and the source/target folders are queued for sync. Moved rows stay in D1 until the target sync transfers labels through `stable_key`, then the source sync prunes them.

### Send

1. `POST /api/messages/send`
2. The server builds a complete MIME message.
3. **IMAP account:** authenticate and send through the account's own SMTP.
4. If `auto_saves_sent` is false, the same MIME is appended to the provider's Sent folder (`\Sent`, fallback `Sent`).
5. If `draftId` is present, the original draft is deleted.
6. **Relay account:** store the `.eml` on the destination chosen in `storage_driver`, send through the selected HTTP relay, then record metadata in D1.
   - `drive` / `r2`: the object is written before the send, so a failed send still has its copy.
   - `imap`: nothing is written to object storage; the same MIME is appended to the Sent folder of the account in `sent_copy_account_id` after the relay accepts the message, `storage_key` keeps a pointer (`imap:<account>:<folder>:<uid>`) and a Sent sync is queued for that account. If the append fails the message is still sent and recorded: when the deployment has any object storage (Drive connected or the `BUCKET` binding) the MIME is written there as a rescue copy and `messages.storage_driver` records that driver, so attachments and the raw view keep working; without object storage only the D1 body remains and the response carries a warning.

### Reply

1. The reply composer takes its sender from `pickReplySender`, in this order:
   - `accounts.reply_account_id` of the mailbox that received the message (explicit override);
   - the account whose address is the alias the message was actually sent to: `aliasAddresses()` collects `Delivered-To`, `X-Delivered-To`, `X-Original-To`, `Envelope-To`, `X-Envelope-To`, `X-Forwarded-To`, `X-Forwarded-For` (Cloudflare Email Routing), `Resent-To`, `Apparently-To` and `Received … for <addr>`, in header order (topmost first), and the client also looks at the message To/Cc. Only accounts that can send are considered (relay configured, or IMAP connected). When no account has exactly that address, a relay with `relay_any_address` whose domain the alias is on is used instead (see step 2). Both kinds of match go through the same checks in `pickReplyAccount()` (`shared/from-address.ts`): a forwarding header only counts when the receiving server vouches for its domain, the first such header that names an account wins, and To/Cc only count when they name exactly one such address;
   - the global "reply sender" preference (`auto` by default);
   - the account that received the message.

   The alias step is what makes a forwarding domain work like Gmail: mail addressed to `EMAIL@DOMAIN.IT` and forwarded to `EMAIL@PROVIDER.IT` keeps that address in the headers, so the reply leaves from the domain account.
2. If the chosen account is a relay with **Send from any address on this domain** on (`accounts.relay_any_address`), the reply leaves from the address the message was sent to, as long as it is on the account's exact domain (`pickDomainAlias()` in `shared/from-address.ts`):
   - the first address on the domain in `aliasAddresses()`, read top-down, but only when the receiving server's topmost `Authentication-Results` reports a passing DKIM signature for that exact domain (`verifiedDomains()`). Cloudflare Email Routing signs forwarded mail with the domain; mail delivered straight to the mailbox can't carry such a signature, so a forged `X-Original-To` on it is ignored. On forwarded mail, every server prepends its headers, so the forwarder's own record (Cloudflare's `X-Forwarded-For` and `Received … for`) sits above anything the original sender wrote;
   - otherwise To/Cc, only when exactly one address there is on the domain;
   - otherwise the account's own address.

   With several such relays, the trusted forwarding headers are searched across all of them before any To/Cc, and To/Cc only count when they name exactly one address across all relay domains and accounts (`pickReplyAccount()`). The receiving mailbox's own address, which often heads the headers on a shared domain, is skipped while looking for the alias; mail addressed only to it stays with that account. Replying from Sent keeps the address the message was sent from, since To/Cc there are the recipients, and a relay's own Sent copy is answered by that relay. Only addresses the send endpoint accepts are offered: `shop=orders@DOMAIN.IT` is read whole, then not used, rather than cut down to `orders@DOMAIN.IT`. Two relays allowed to send as the **same** domain make the alias ambiguous: WhelkMail then offers no alias at all, rather than picking one by account order, and the reply leaves from the account's own address.

   **Forwarder checks.** On top of the DKIM rule, forwarders with provider-specific checks can govern which forwarding headers count (`functions/_lib/mail/forwarding/`). Two kinds of rule work together:
   - a **receiver** recognises the hop at which one receiving provider (the server holding the mailbox WhelkMail reads) accepted the message: its own `Received` header and its own `Authentication-Results`. Only what the receiving server wrote can be trusted, since everything below it came from the connecting server;
   - a **forwarder** first looks for signs that a message passed through it (`identify`). Those signs may be forged, so they only ever make the checks stricter, never establish trust. An identified message is then checked from the receiving server's hop downwards (`validate`), and the forwarder's record of the alias must be on the domain the hop is tied to.

   The server sends the result as `MessageDetail.forwarding`, one verdict per forwarder that identified the message. On a domain a verdict governs, `governedForwarded()` (`shared/forwarding.ts`) keeps only the forwarder's validated record, so a lower header doesn't count just because its domain passes DKIM. When validation fails, or no receiver recognises the hop, the verdict has no record and no forwarding header on those domains is trusted (fail closed); To/Cc still apply. Messages no forwarder identifies keep the DKIM rule unchanged. Receivers and forwarders are added one provider at a time, in `RECEIVERS` and `FORWARDERS`; messages no forwarder identifies are unaffected.

   Each provider has its own file, with the values its checks depend on as constants at the top, so a provider changing its headers or servers means updating those values rather than the rules:

   | Provider | Kind | File | What is checked |
   |---|---|---|---|
   | Gmail | receiver | `forwarding/gmail.ts` | Gmail adds its headers at the top, so everything above its hop is Gmail's. Below Gmail's internal hops (exactly `Received: by <IPv6> with SMTP id …;`, no from clause), the first `Received` must be `by mx.google.com` and record the connecting IP; Gmail's verdict is the first `Authentication-Results` below it, before the next `Received`, with authserv-id `mx.google.com`. Anything else gives no hop. |
   | Yahoo Mail | receiver | `forwarding/yahoo.ts` | Yahoo adds its headers at the top. The first `Received` must be Yahoo's internal hop, `by ….yahoo.com … with HTTP` (or `HTTPS`), and the second the hop, exactly `from <ip> (EHLO <helo>) by <ip> with SMTPs`. Yahoo looks up no reverse DNS and names its own server only by IP, so it's recognised by the internal hop. Its verdict is the one `Authentication-Results` with authserv-id `mta.yahoo.com` between the two. Anything else gives no hop. |
   | Infomaniak | receiver | `forwarding/infomaniak.ts` | Infomaniak adds its headers at the top, except its SPF result and spam filter headers, which go at the very end. The first `Received` must be its delivery to the mailbox, `by mda-….mail.infomaniak.ch`, and the second the hop, `by smtp-….mail.infomaniak.ch`, recording the connecting IP. Its verdict is the one `mx.infomaniak.com` result between the two (DKIM) and the one below the hop (SPF), read as one; the SPF one must be the last `Authentication-Results`, followed only by `X-Spam-…`, `X-Spamd-…`, `X-Rspamd-…` and `X-Infomaniak-…` headers. Its `smtp.mailfrom` must be on the domain of the one `Return-Path` above the delivery, which Infomaniak writes at delivery, so a forged one in its place could only speak for the envelope Infomaniak recorded. A forged `mx.infomaniak.com` result didn't arrive in testing; one that does makes two below the hop, and nothing is trusted. Anything else gives no hop. |
   | Cloudflare Email Routing | forwarder | `forwarding/cloudflare.ts` | **Identified** by any of: the receiver's hop is from Cloudflare's email range (`_spf.mx.cloudflare.net`) or `*.cloudflare-email.{net,org,com}`; an Email Routing `Received … by cloudflare-email.net` anywhere; a passing `cf2024-1` signature, in the receiver's verdict, for a domain other than Cloudflare's own. Every domain is then governed. **Validated** when the hop's IP is in the range **and** its reverse DNS is `*.cloudflare-email.net`, `.org` or `.com` (Email Sending shares the range: its mail has been seen from `*.cloudflare-smtp.net`, which Cloudflare doesn't list publicly, and `*.cloudflare-smtp.com` is rejected too, so what really separates it from Email Routing is the Email Routing signature and `Received` below); from a receiver that looks up no reverse DNS (Yahoo), the HELO name stands in, since Cloudflare chooses the name its servers give themselves (its [postmaster page](https://developers.cloudflare.com/email-routing/postmaster/#outbound-hostnames) lists the `cloudflare-email` names as its HELO/EHLO names, with matching PTR records, and the range as its outbound range), but a lookup that found nothing still fails; the first `Received` below the hop is Email Routing's, whose `for` address is the alias, and the zone is the alias's domain; the envelope sender, as the receiver attests it, is on the zone (`cfbounces+…@zone`, `SRS0=…@zone`, or just `zone`, as Yahoo and Infomaniak write it), attested by the receiver's own `spf=pass` for `smtp.mailfrom` (not one for `smtp.helo`); and the receiver's verdict has passing `cf2024-1` signatures for the zone and for Email Routing itself (`cloudflare-email.net`, `.org`, `.com` or `email.cloudflare.net`, which all publish the same key). Signatures can be replayed into another message, so the envelope is what ties the alias to this delivery: Email Routing puts it on the zone it routed for, while Email Sending, or another zone replaying the zone's signatures, has its own. In a chain of forwards through several zones, the last one is read. |


   **When the checks fail.** A failed verdict carries `failure`: the check that failed (the forwarder's own codes, such as `hop`, `spf` or `routing-received`, plus `receiver` when no receiver recognises the hop, `verdict` when a receiver wrote the hop but its verdict is missing or unexpected, and `alias-domain` when the alias isn't on the zone, and for Cloudflare `envelope` when the envelope sender is on another domain than the alias), a short `detail` of what it found, the receiver's id, and a `report` of the headers the checks read (from the receiver's hop down to the first `Received` below it, or the top of the message down to its third `Received` without a hop, plus any headers the receiver reads outside that window, such as Yahoo's and Infomaniak's results above their hops). The report masks every address's local part, quoted or not (keeping the `cfbounces+` and `SRS0=` shapes), every domain and host name that isn't a known mail provider's, subdomain labels included (each masked consistently, so the hierarchy stays readable), DKIM selectors other than Cloudflare-style and generic ones, or a known provider's that the receiving server's own verdict passed (`d=` alone is only a claim), IP addresses outside the forwarders' published ranges and delivery ids, and cuts signature values, so it can be pasted into a public issue.

   `failedForwards()` (`shared/forwarding.ts`) keeps only the failed verdicts that dropped a forwarding address on the domain of one of the user's accounts. Only then does the message show a collapsible notice above its body: the forwarding headers were ignored when choosing the reply address (To/Cc still apply), which check failed and why, the masked report, **Copy report**, and **Report on GitHub**, which opens a new issue with a table of the WhelkMail version, forwarder, receiving server and failed check, and the headers below it (or asks for them to be pasted when the link would pass 8,000 characters). A reply to that message shows a warning icon next to From and a one-line strip below it. Mail sent straight through Cloudflare Email Sending fails the checks but has no alias to lose, so it gets no notice. There's no way to trust a message that failed: a forged message fails the same checks.

   The composer shows the address as its own entry in the From list, so it can be switched back before sending. `POST /api/messages/send` takes it as `fromEmail` and refuses (`from_address_not_allowed`) anything that isn't the account's own address or, with the setting on, another address on its exact domain (no subdomains). The From in the MIME, the relay call and the stored Sent copy all use it. A draft keeps only the account, so a reopened draft sends from the account's own address.
3. Everything else is the normal send flow, so the reply leaves through the chosen account's own SMTP/relay and its copy follows that account's destination. Addresses of both accounts are excluded from To/Cc to avoid replying to yourself.

### Conversations

1. `GET /api/threads?accountId=&folder=` returns one row per conversation. The group key is `COALESCE(thread_key, stable_key)`, so messages mirrored before threading existed stay visible until the backfill reaches them.
2. Pagination is a keyset cursor on `(last message date, thread key)`: the scoped query decides which conversations are on the page (`HAVING last_at < ? OR (last_at = ? AND key < ?)`), then **every message of those conversations is loaded from all folders of the account** (drafts excluded) to build the row: newest message, unread count, labels and the distinct senders, so the list reads like Gmail (`Mario, Luca +2  5`) and an answered thread counts your reply even when it lives in Sent.
3. Threads are per account: the same subject on two mailboxes stays two conversations. The unified view lists both, never merges them.
4. Ordering and the cursor use the same pair as the SQL, `(last_at, thread key)`, so conversations sharing a timestamp cannot repeat or vanish between pages.
5. `GET /api/threads/messages?accountId=&threadKey=` matches `COALESCE(thread_key, stable_key)` (`'r:' || id` for relay rows), the same keys the list used, and returns the whole conversation (Inbox, Sent and Spam of that account, drafts excluded), oldest first, so your replies appear inside the thread. The reading pane stacks one header row per message (sender, snippet, date) with the opened message expanded below it: clicking another row loads that message in place.
6. The endpoint does **no IMAP work at all**: it reports `syncing`, `staleAccounts` (mirror older than the TTL, IMAP accounts only) and `activeAccounts` (stale folders that already hold a lock). A `useEffect` running once the list is on screen calls `pickSyncRequests()` (`src/lib/sync-queue.ts`, keys are `accountId:folder`, so switching folder does not hit the cooldown of the previous one): at most three folders, never a locked one, never one asked in the last 3 seconds. Each selected folder is then driven by `runSyncChain()` (`src/lib/sync-chain.ts`), which keeps calling `POST /api/accounts/:id/sync` while the answer says `hasMore`, stops on error, stops when another worker holds the lock (`locked`) and gives up after a cap of 30 chunks or after 3 chunks in a row that do not advance the chunk `progress` — mirrored rows **plus archived bodies**, so a healthy archive run (which adds no rows to D1) is not mistaken for a stall, while a failing archive write keeps it flat — so a folder reaches `done` without a cron worker and without depending on the list being reloaded. `partial` means "more to fetch", never "already fetching". Accounts are queried in parallel and a `[threads] … ms=` line is logged per request. The messages of the visible conversations are loaded with a **per conversation** cap (`ROW_NUMBER() OVER (PARTITION BY key …) <= 40`), so a busy thread cannot push another one out of the page, while an exact `COUNT(*)`/`SUM(unread)` per key keeps the totals right even when only part of the history is loaded. When a chain ends without `done` (cap reached, or a lock held by another worker) the client schedules another chain after a short pause (`nextChainDelay`: 500 ms, 5 s for a lock), keeping one chain per folder, so a very large mailbox keeps going to `done`. The chain lives in the browser: closing the tab leaves the folder partial, and it resumes on the next load (or with the cron worker). A stalled chain is not rescheduled and the user sees a notice instead of an endless retry loop.
6. `thread_key` is the Message-ID of the root, computed by `threadKeyFor()` (`References[0]` → `In-Reply-To` → own Message-ID). Replies written in the app send `In-Reply-To`/`References`, so their copies thread in any client. A parent row without a key is repaired in the same batch, and a bounded sync phase re-reads only the headers of rows still missing one.
6. Label views and search results are grouped as well: a label view loads the whole conversation for the conversations that carry the label (`GET /api/threads?labelId=`), and search collapses the matching messages of a thread into one row whose count refers to the matches on that page. Deleting a thread row acts on the newest message shown.
7. When a message has no `References`/`In-Reply-To` (broken chains, forwarded copies), `normalizeSubject()` strips `Re:`/`R:`/`AW:`/`SV:`/`Fwd:` and the conversation already stored for that subject is adopted — the same fallback Gmail uses. Only messages whose subject carries a reply prefix take part, so two unrelated mails sharing a subject keep their own threads; the parent lookup also covers the `messages` table (and repairs its rows), so a reply to something sent from the app joins the right conversation. The bulk rebuild merges by subject with the same rule.
8. Settings → System → **Conversations** shows how many mirrored messages still have no key per account and rebuilds them in bulk (`GET/POST /api/threads/rebuild`, headers only, 200 messages per call), for mailboxes with a long history where the incremental pass would take too long.

### Drafts

- **IMAP:** `APPEND` to the `\Drafts` folder with `\Draft \Seen`; delete with `UID STORE +FLAGS (\Deleted)` + `EXPUNGE`.
- **Relay, `storage_driver = 'drive' | 'r2'`:** the MIME is stored on the object archive (`drafts/<id>.eml`, or `accounts/<id>/drafts/<id>.eml` for R2), metadata in D1 with `folder='draft'`.
- **Relay, `storage_driver = 'imap'`:** the draft is appended to the Drafts folder of the account in `sent_copy_account_id`, exactly like a draft written from that account. Nothing is written to Drive or R2.
  - The folder is resolved against the **target** account: its `drafts_folder` first, then the `\Drafts` special-use flag, then the known names (`Drafts`, `INBOX.Drafts`, `INBOX/Drafts`, `Bozze`, `INBOX.Bozze`, `Bozza`, `INBOX.Bozza`, `Draft`, `INBOX.Draft`). A missing folder is created with `CREATE` and the append retried.
  - Flags are `(\Draft \Seen)`. The UID comes from `APPENDUID` when the server supports UIDPLUS, otherwise from the folder's `UIDNEXT - 1` or from the highest UID after a search.
  - The row in `messages` keeps `folder='draft'`, `storage_driver='imap'` and a pointer in `storage_key` (`imap:<accountId>:<encodedFolder>:<uid>`). Reopening the draft fetches that message back with `UID FETCH`; autosave appends the new version and expunges the previous copy; deleting the draft or sending from it removes the copy from that mailbox.
  - There is no automatic archive on Drive/R2 in this mode. If the target account is missing or not connected, saving fails with `sent_copy_target_not_connected`. When the APPEND itself fails and object storage exists, the draft is rescued there (`messages.storage_driver` records it) instead of being lost; with no object storage the save fails with `draft_save_failed`. The composer shows the error and can still be closed (with confirmation) instead of trapping the message.
  - The mailbox copy is mirrored as an ordinary draft of the target account (`i_<account>.draft.<uid>`). The Drafts list and draft searches filter those ids out (`relayDraftMirrorIds` → `draftMirrorIdsFromPointers`), so the draft is listed once, under the relay account that owns it. Saving or deleting a draft queues a sync of the target Drafts folder, so the mirror follows the copy that was just appended or expunged. The exclusion runs inside SQL, before `LIMIT`, because filtering a page afterwards would shorten it and drop the next cursor. The ids are inlined as validated literals instead of bound parameters: D1 caps a statement at 100 parameters and a mailbox can hold many copies, so the list is filtered to `i_<account>.<folder>.<uid>` shapes and capped at 500 entries.
- Autosave runs 5 seconds after the last change and every 30 seconds while changes remain. Closing the composer saves pending changes first; if the draft cannot be saved the user is asked whether to discard it.
- An explicit **Save draft** closes the composer and opens the Drafts folder.
- The composer has a rich-text mode (bold, italic, underline, strike, lists, blockquote, link) and a plain-text fallback. `html` is stored in the MIME/draft alongside `text`, and the default mode is a per-device preference (`localStorage: mc_compose_rich`), so the desktop and the phone can differ. Pasting keeps only a small allow-list of tags and sanitizes links.
- The Drafts folder is **not grouped into conversations**: each draft is its own row, even when it carries the thread key of an existing conversation. The thread queries deliberately exclude `folder = 'draft'`, so the list has a dedicated draft query; otherwise the folder would always look empty. A relay draft stored in another mailbox is still listed once, under the relay account.

### Where a send-only account keeps its copies

`storage_driver` picks **one** destination per relay account; the two mailbox modes never run together with the object archive:

| `storage_driver` | Sent copies | Drafts | Requirement |
| --- | --- | --- | --- |
| `drive` | `sent/<id>.eml` on Google Drive | `drafts/<id>.eml` on Google Drive | Google Drive connected |
| `r2` | `accounts/<id>/sent/<id>.eml` in R2 | `accounts/<id>/drafts/<id>.eml` in R2 | `BUCKET` binding |
| `imap` | `APPEND` to the target account's Sent folder | `APPEND` to the target account's Drafts folder | `sent_copy_account_id` pointing at a connected IMAP account |

Switching back to `drive` or `r2` clears `sent_copy_account_id`. Copies appended to a mailbox are real messages on the provider: deleting the account never deletes them, while deleting the message from the app removes the copy wherever it is stored. Each message keeps the destination it was written with, so changing destination does not orphan the older copies: they stay readable and deletable wherever they are stored.

When the destination is an IMAP mailbox, each sent copy is also mirrored in that account's Sent folder. The mirror ids are derived from the relay pointers (`relaySentMirrorIds` → `sentMirrorIdsFromPointers`) and excluded from the Sent list, conversation counts and searches, so the message is listed once under the relay account. Deleting the merged row removes the physical message and the mirror row; moving it moves the physical message in the target mailbox, drops the relay row and queues a sync, so the target account's mirror owns the message from its new folder. Moving a relay row that is not backed by a mailbox pointer is still refused.

## 4. Project structure

```
functions/                 Cloudflare Pages Functions
  _lib/
    imap/client.ts         IMAP client over cloudflare:sockets
    smtp/client.ts         SMTP client (PLAIN, LOGIN, XOAUTH2)
    mail/                  auth helpers, folder lookup, drafts, loading
      forwarding/          receiver and forwarder checks for the reply alias
    mime.ts                MIME builder
    storage/               Drive and R2 adapters
    relay/                 HTTP relay adapters
    microsoft/oauth.ts     Microsoft OAuth2 / XOAUTH2 token flow
  api/                     HTTP endpoints (Pages native routing; shared route table)
server/                    Runtime-agnostic dispatcher, Workers/Node entries and adapters
deploy/docker/             Dockerfile, compose file and environment example
shared/                    Types, Zod schemas, provider presets, paging helpers
src/                       React application
db/schema.sql              D1/SQLite schema for a fresh install
db/migrations/             Additive upgrades for existing databases
wrangler.jsonc             Shared Workers/Pages configuration (D1 auto-provisioned)
worker/wrangler.toml.example  Pages cron worker template (the real file is gitignored)
```

## 5. Data model

### `accounts`

One row per connected identity.

Important fields:

- `kind`: `imap` or `relay`
- `imap_host`, `imap_port`, `imap_security`, `smtp_host`, `smtp_port`, `smtp_security`
- `username`
- `auth_type`: `password` or `oauth2`
- `secret_enc`: encrypted password or OAuth refresh token
- `access_token_enc`, `access_token_expires_at`
- `oauth_provider`: currently `microsoft`
- `sent_folder`, `drafts_folder`, `spam_folder`, `auto_saves_sent`
- `sent_copy_account_id`: IMAP account that stores sent copies and drafts when `storage_driver` is `imap` (relay accounts only)
- `reply_account_id`: account that sends the replies to messages received here. Used when a domain only forwards to this mailbox and sends through a relay account; cleared when that account is deleted
- `sync_interval_minutes`: IMAP accounts only. Minutes between automatic checks (1, 2, 5, 10, 15 or 30, default 5).
- `relay_any_address`: relay accounts only. When set, replies may leave from any address on the account's exact domain (see Reply). Off by default
- `signature` / `signature_html`: optional per-account signature (plain text and rich HTML), used only when `signature_mode` is `per_account`
- `incoming_label_id`: optional shared label applied automatically to every incoming message of this account. A send-only relay account has no mailbox: its label follows the relay address and is applied to the forwarded mail in the IMAP account that receives it
- `delete_after_archive`: opt-in provider cleanup; archived incoming messages are moved to the provider Trash
- `auto_sync`: opt-in automatic background sync for Inbox, Sent, Drafts and Spam via the cron worker
- `storage_driver`: `provider`, `drive`, `r2` or `imap` (relay accounts only: `imap` = the mailbox of `sent_copy_account_id` instead of an object archive)
- `relay_provider`, `relay_api_key_enc`, `relay_api_secret_enc`, `relay_domain`, `relay_region`
- `drive_*` fields for the optional Drive archive

### `messages`

Used for relay accounts: sent copies and drafts. IMAP messages are read from the provider and mirrored in `imap_messages`; the optional sync keeps metadata current, while recent bodies are held in the short-lived D1 cache. Full bodies are copied to R2/Drive only when long-term archiving is enabled.

When a relay account stores copies in an IMAP mailbox, `storage_key` holds a pointer (`imap:<accountId>:<encodedFolder>:<uid>`) instead of an object key: the body and attachments are read from that mailbox, and the copy is removed there when the message or draft is deleted. Account deletion never touches those messages.

Each row keeps the driver that actually wrote its copy: `storageForDriver(env, account, row.storage_driver)` is used for reading and for deleting objects, while `getStorage(env, account)` is only used to write new ones. Changing the destination of an account (Drive → R2 → mailbox) therefore leaves the historical copies readable and deletable, and a rescue copy written after a failed APPEND is readable even though the account points at a mailbox.

Fields include folder, addresses JSON, subject, snippet, body text/HTML, size, storage key, attachment metadata, conversation key and status.

### `labels` and `message_labels`

`labels` stores the custom label definitions (name, color). Labels are shared across every account, which keeps one unified taxonomy. `message_labels` stores assignments keyed by the app message id (`i_<account>.<folder>.<uid>` for IMAP, `r_<uuid>` for relay messages). IMAP assignments survive page reloads but refer to IMAP UIDs; if a mailbox changes UIDVALIDITY, reassign labels on affected messages. Deleting a label removes the related assignments and filter references.

### `filters`

Gmail-style automatic filters, shared across all accounts. Each row stores criteria (`from_pattern`, `to_pattern`, `subject_pattern`, `has_words`, `doesnt_have`, `has_attachment`) and actions: label ids in `label_ids_json` and forwarding recipients in `forward_to_json`. The legacy `account_id` column is kept only for schema compatibility and is set to an empty string for new rows. `POST /api/filters/apply` applies the enabled filters to the mail already mirrored, in pages driven by the client (`cursor`): each request walks 200 inbox messages, inserts the matching labels (`INSERT OR IGNORE`) and, only when `forward` is set, forwards the matches (25 per page, deduplicated by `forward_log`), returning `{processed, matched, labelled, forwarded, nextCursor}`. Settings → Filters drives the loop from two entry points: the tag button on a filter row passes its `filterId` and applies that filter only, while **Apply every filter** passes none and runs all enabled filters; only the second one can forward (`forward`), and it never sends anything unless the option is ticked.

Enabled filters are also evaluated when the inbox is listed and when the cron worker syncs new inbox messages; matching messages receive the labels in `message_labels` and are forwarded when `forward_to_json` is not empty. A `to_pattern` is matched against the message To/Cc/Bcc **and** `imap_messages.aliases_json`, the addresses collected from the forwarding headers (`Delivered-To`, `X-Forwarded-To`, `X-Original-To`, `Envelope-To`, `Received … for`), so a domain that only forwards still matches; the values are written by the sync at ingest and, for messages mirrored before this field existed, read back from the server by a bounded backfill (40 newest per chunk, tracked by `aliases_checked`), which also applies the labels as it goes. Forwards are never replayed on old mail.

### `contacts`

Shared address book: `id`, `name` (display name), `email`, `note`, `source`, `first_name`, `last_name`, `company`, `job_title`, `phone`, `address`, `website`, `birthday`, `emails_json`, `phones_json`, `created_at`. It lives in D1 (`contacts`), not in R2/Drive. `source` is `manual` or `auto`: sending a message adds its recipients to the Gmail-style **Other contacts** for autocomplete unless `app_settings.contact_auto_add` is `0`; editing an automatic contact promotes it to `manual`. Typing an unknown address in To/Cc/Bcc offers an explicit **Add to contacts** entry, and opening a reply silently adds the unknown recipients. A unique index on `lower(email)` prevents duplicates; creating a contact with an existing email updates the name/note instead. Contacts are not account-scoped. The UI supports search, create/edit/delete, CSV import/export, vCard import (the parser detects 3.0 and 4.0) and vCard export (3.0 by default, 4.0 optional), plus autocomplete in To/Cc/Bcc. The bulk import endpoint (`POST /api/contacts/import`) upserts up to 1000 cards per request.

### Auto-reply (vacation responder)

`auto_reply_mode` (`shared` or `per_account`) picks where the configuration lives: the shared mode reads `auto_reply_enabled`, `auto_reply_subject`, `auto_reply_body` and `auto_reply_body_html` from `app_settings`; the per-account mode reads `accounts.auto_reply_enabled/subject/body/body_html`. The reply is sent from the notification cron after new inbox messages are mirrored: `auto_reply_log` has a unique `(account_id, message_id)` key and a sender index, so a message gets at most one reply and a sender at most one per 24 hours. Own account addresses, `no-reply`/`postmaster`/`mailer-daemon` senders, automated subjects and mail older than seven days are skipped; replies carry `Auto-Submitted: auto-replied` and `X-Auto-Response-Suppress: All` to prevent loops. The body is sent as HTML when `body_html` is set, with the plain text as fallback.

### `imap_sync` and `imap_messages`

`imap_messages` mirrors IMAP message metadata (headers, flags, size, attachment flag, conversation key) in D1. `imap_sync` stores the per-account/per-folder cursor: `uid_validity`, `max_uid`, `notified_uid`, `automation_ready`, `min_uid`, `backfill_done`, status, error, counts and last sync time. `max_uid` is what the mirror has fetched; `notified_uid` is the automation cursor (the highest UID whose filters, forwarding, auto-reply, cleanup and notification have run), tracked separately so a sync started from the UI cannot hide new mail from the cron. `automation_ready` is a separate initialisation flag — 0 is a valid cursor, so it cannot double as "not seeded" — set when a folder is first established (its cursor is then seeded at the top) and reset on a `UIDVALIDITY` change.

The sync is resumable and chunked (40 metadata messages per request, 8 when body archiving is enabled). It reads `UIDNEXT` from `SELECT`, fetches new UIDs above `max_uid`, and backfills older messages through bounded UID windows instead of running `UID SEARCH ALL` on every pass. Each run also refreshes flags for the most recent window, so read/unread changes made by other clients land in D1. A folder synced in `partial` state keeps receiving backfill chunks after a short retry interval, independently of the 60-second refresh of new mail. A row in `imap_sync_locks` (with a 5-minute expiry and an owner token) prevents two Workers isolates from running the same folder at the same time; the owner renews the expiry during long phases and only the owner can release it. Expired locks are removed by the cron worker. If the lock table or owner column is missing the sync still runs unlocked. IMAP deletes use `UID EXPUNGE` when the server advertises `UIDPLUS`; without it, a plain `EXPUNGE` runs only after clearing and restoring the `\Deleted` flag of the other messages, so another client's deleted mail is not destroyed. A changed `UIDVALIDITY` resets the folder mirror. `stable_key` is the RFC `Message-ID` (or a deterministic hash fallback) and is used to transfer labels when a message moves between folders. Deleted/expunged messages are pruned after backfill when the provider message count differs from D1; archived objects are removed unless provider cleanup is enabled, in which case the archive is preserved.

The folder list reads from `imap_messages` first. Opening a folder does not block on IMAP: if the mirror is stale, the request returns the cached list immediately and schedules a background sync; the frontend polls the lightweight sync state with backoff and refreshes the list only when new UIDs or folder state change. On the first open of an account (empty mirror) the request runs one bounded sync chunk and re-reads the mirror, so it does not open a second IMAP connection just to render the same folder. Sent, Drafts and Spam folder names are resolved once and stored in `accounts.sent_folder` / `accounts.drafts_folder` / `accounts.spam_folder`.

`imap_body_cache` is a bounded, best-effort cache: message bodies up to 512 KB are kept for 3 days, with a hard 64 MB cap. The cron worker deletes expired rows and evicts the oldest bodies until the cache is back under the cap; opportunistic cleanup also runs every 50 writes. It never replaces the provider or the long-term archive; it only avoids repeated IMAP fetches for recently listed/opened messages.

`accounts.auto_sync` enables the cron worker to advance Inbox, Sent, Drafts and Spam for that account. `accounts.sync_interval_minutes` sets how often (1, 2, 5, 10, 15 or 30 minutes, default 5): the worker wakes every minute and skips an account whose last sync is younger than its interval, so the value is honoured rather than rounded up to the trigger. Each run processes one bounded chunk per folder and resumes on the next run. Notification, forwarding and cleanup work ignores the interval and runs on every wake-up. New IMAP accounts enable automatic sync by default; existing accounts can still rely on the sync scheduled when a folder is opened.

**Metadata retention.** `app_settings.metadata_retention_days` is `0` by default (keep everything) and is edited from Settings → Appearance. When set, the cron worker deletes `imap_messages` rows older than the window (never drafts, never anything on the provider) together with their `message_labels` rows, in batches of 500 up to 5.000 per run. Pruned messages no longer appear in folder lists, search results or label views, and the incremental sync does not pull them back because it tracks `max_uid`/`min_uid` instead of re-scanning UIDs. Only a direct message id (for example an open link) still opens one, because reading a message falls back to IMAP when the mirror has no row. The R2/Drive archive copy is untouched, and the independent `archived_messages` index keeps its storage reference, so an archived body is not orphaned by retention. Lowering then raising the window does not restore the removed rows.

Each pruning run is recorded in `app_settings.retention_stats` (`lastRunAt`, `lastDeleted`, `deletedTotal`, `cutoff`), read by `GET /api/retention` and shown in Settings → Appearance. `POST /api/retention` with an optional `{ accountId }` clears the `imap_sync` cursors of the IMAP accounts and queues a sync of Inbox, Sent, Drafts and Spam for a single account (Inbox only when every account is reset, to stay inside the Worker's background budget; the other folders follow when opened, or with automatic sync): the next runs walk the mailbox again, upsert the rows that are still in the mirror and recreate the pruned ones. Label assignments were deleted with the pruned rows and are not recovered, and a full rescan costs one metadata chunk per folder per sync run.

`accounts.archive_imap_bodies` is optional; `accounts.imap_archive_driver` selects `r2` or `drive` for **new** archives. Each archived row records `imap_messages.archive_driver` next to `archive_key` — both sync paths use the single `ARCHIVE_UPDATE_SQL` statement so no column can be forgotten — and reading or pruning an archived body asks that backend first and then the other configured one (`archiveStorageCandidates`), so switching the archive between R2 and Drive keeps the bodies written earlier readable — important with `delete_after_archive`, where the provider copy is already in the Trash. Rows archived before the column existed keep `archive_driver = NULL` and fall back to both backends. R2 requires a bound `BUCKET`; Drive requires the account's Google Drive OAuth connection. The sync stores the raw EML under `imap/<account>/<folder>/<uidvalidity>/<folder>-<uid>.eml` and records `archived`/`archive_key`/`archive_driver` in `imap_messages`. With Drive, `archive_key` is the Drive file id. Every archived object is also recorded in the independent `archived_messages` index (driver, key, account and message metadata), so the reference survives the mirror row being pruned by retention, a folder move or a `UIDVALIDITY` reset, and an account purge can still find and remove the object; a configuration import leaves it intact. Removing an object (prune or a UIDVALIDITY reset) uses only its recorded driver; an unknown/legacy driver is tried on both backends, and a removal failure keeps the reference instead of dropping it, because a delete that "succeeds" on the wrong backend must not hide an object still present. Reading and attachment/download endpoints use the D1 body cache first, then the archive, and fall back to IMAP otherwise. When disabled, bodies and attachments stay on the provider.

### `push_subscriptions` and `push_prefs`

`push_subscriptions` stores Web Push endpoints and their `p256dh`/`auth` keys. Subscriptions are installation-wide, not account-scoped. `push_prefs` stores per-account notification preferences: `enabled` and `folders_json` (default `["inbox"]`). The cron endpoint reads these tables, syncs the selected folders and sends notifications for messages above the automation cursor (`imap_sync.notified_uid`), so mail a client already synced still notifies.

### `forward_log`, `auto_reply_log` and `automation_tasks`

`forward_log` records the last forwarding result per `(filter_id, message_id)` and `auto_reply_log` the last reply per `(account_id, message_id)`; both prevent duplicate sends. The auto-reply sender cooldown (one reply per sender per 24 hours) counts both `sent` and `unknown` outcomes, so a possibly-delivered reply does not trigger a second one. `deletion_log` records provider-cleanup results per message.

Forwarding and auto-reply are side effects queued in `automation_tasks`. The queue claims a task atomically before running it, retries a definite failure with backoff up to a limit, and records a possibly-delivered send as `unknown` (never retried), so an automation is neither lost silently nor sent twice.

Forwarding is an action of a filter. The cron endpoint evaluates filters for new incoming messages, applies their labels and enqueues a forward for matching inbox messages to the filter recipients. The original EML is attached, and the forwarded message carries `X-WhelkMail-Forwarded` to prevent loops.

Provider cleanup only runs when `archive_imap_bodies` and `delete_after_archive` are both enabled and the message is archived. The message is copied to the provider Trash and then removed from the source folder; the archived copy is preserved.

### `app_settings`

Key/value store for deployment-wide preferences: signatures (`default_signature`, `default_signature_html`, `signature_mode`), auto-reply (`auto_reply_mode`, `auto_reply_enabled`, `auto_reply_subject`, `auto_reply_body`, `auto_reply_body_html`), remote images (`allow_remote_images`), retention (`metadata_retention_days`, `retention_stats`), 2FA material, and the release check (`update_check` cache, `update_notice_dismissed`).

`signature_mode` is `shared` (default) or `per_account`:

- `shared`: `default_signature` / `default_signature_html` are used for every account and `accounts.signature` is ignored.
- `per_account`: every account uses its own `accounts.signature` / `accounts.signature_html`; an empty value means no signature.

## 6. Security model

- **Single shared password + optional 2FA:** `APP_PASSWORD` protects the whole deployment. Two-factor authentication (TOTP, RFC 6238) can be enabled in Settings → Security; it is **off by default** and works with any authenticator app. Recovery codes are shown once and stored only as SHA-256 hashes.
- **Sessions:** random 256-bit session IDs; only their SHA-256 hashes are stored in D1 (`sessions`). The absolute TTL is 7 days, and an unused session also expires after 3 days without a request (`last_seen_at` slides on activity). Cookies are `HttpOnly`, `SameSite=Lax`, and `Secure` on HTTPS. Logout revokes the session, disabling 2FA ends every session, and deleting the `sessions` table rows invalidates all of them.
- **Brute-force protection:** login and 2FA attempts are rate limited per IP in D1 (10 attempts per 15 minutes, then a 15-minute block). The counter is incremented in SQL so concurrent failures are counted.
- **2FA replay protection:** a TOTP code is accepted once per time-step, the signed login challenge is single-use, and recovery codes are consumed atomically (they still work if the TOTP secret itself can no longer be decrypted).
- **Origin check:** mutating requests with a foreign `Origin` header are rejected, and so are cookie-authenticated mutations that send no `Origin`. The public login, 2FA and cron endpoints are exempt, and read-only requests are not checked.
- **OAuth:** one-time state stored in D1 with a 10-minute TTL, plus PKCE (`S256`) for Google, Microsoft and Google Drive.
- **Credential encryption:** IMAP/SMTP passwords, OAuth refresh tokens and relay API keys are encrypted with AES-256-GCM using `TOKEN_ENC_KEY` (32 raw bytes, base64 encoded). Session/challenge signatures use an HKDF-derived subkey.
- **Security headers:** CSP, HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy` and `Cross-Origin-Opener-Policy` are set on static assets (`public/_headers`) and API responses (middleware).
- **Key rotation:** changing `TOKEN_ENC_KEY` makes the stored account credentials **and the encrypted TOTP secret** unreadable, so users must re-enter passwords and reconnect OAuth accounts, and 2FA must be set up again (existing recovery codes still work to sign in until then). It does **not** invalidate sessions or pending OAuth states: those store token/state hashes and do not depend on the key. Back up the key with the database; changing it without re-encrypting leaves old values unrecoverable.
- **No multi-tenancy:** there is no per-user isolation. This is intended for personal or small trusted deployments. Put Cloudflare Access in front for stronger authentication.
- **Secrets:** `.dev.vars`, `.env` and `.wrangler` are gitignored. Production secrets belong in the Pages project settings.

If you lose both the authenticator and the recovery codes, disable 2FA from a D1 console:

```sql
DELETE FROM app_settings WHERE key IN ('totp_enabled', 'totp_secret_enc', 'totp_recovery_json');
DELETE FROM sessions;
```

## 7. Authentication per account

| Provider | Method |
|---|---|
| Google accounts | OAuth2 (recommended) or app password (2-Step Verification required) |
| Outlook / Microsoft 365 | OAuth2 + XOAUTH2 (basic auth is no longer supported by Microsoft) |
| Yahoo | App password |
| iCloud | App-specific password |
| Generic IMAP | Account password or app password |
| Relay accounts | Provider HTTP API key (+ secret/domain where required) |

## 8. Relay accounts and storage

Relay accounts are for send-only domains. Supported providers:

`smtp2go`, `resend`, `mailgun`, `brevo`, `sendgrid`, `mailjet`, `postmark`.

- Credentials can be entered per account in the UI and are encrypted.
- Deployment-level `RELAY_*` variables act as a fallback.
- The sender domain must be verified with the provider (SPF/DKIM).
- Conservative attachment limits are enforced per provider: 15 MB for most, 12 MB for Mailjet, 8 MB for Brevo.

Archive storage:

- **Google Drive:** per-user OAuth with `drive.file`; files live in a `MailClient` folder. 15 GB free for personal accounts. Service accounts have no storage quota and cannot be used as a free bucket.
- **Cloudflare R2:** optional binding named `BUCKET`. When the binding is absent, R2 is hidden in the UI.

IMAP accounts use external storage only when body archiving is enabled per account: by default attachments, Sent copies and drafts stay on the mail provider. The same Drive/R2 destinations can be used for that optional archive ("Archive bodies and attachments" in the account's sync section).

## 9. Account chips and custom labels

Messages carry `accountId`, `accountName` and `accountEmail`. The unified view shows a deterministic color label per connected address, and the account bar filters by address. This is address-level labeling, not alias-level labeling.

Custom labels are separate and user-defined, shared across accounts. They can be created from the sidebar or from the filter editor. Assigning or removing a label from the reading pane applies it to the whole conversation, like Gmail, and the list shows the union of the thread's labels; otherwise an older labelled message or a newer unlabelled reply made the reading pane and the list disagree. Clicking a label opens a label view: the API reads `message_labels`, groups the assigned message ids by account and folder, fetches those IMAP UIDs directly from the provider and merges them with relay messages. The view therefore covers Inbox, Sent, Drafts and Spam across the selected accounts, like Gmail, without mirroring the whole mailbox locally. Removed or expunged messages simply disappear from the view.

Each account can also define an `incoming_label_id`. When the inbox is listed, every incoming message of that account receives the shared label automatically. The label is chosen while adding the account or in Settings; if it does not exist, it is created. A send-only relay account owns no mailbox: its incoming label follows the relay address and is applied to messages addressed to that alias in the IMAP mailbox that receives the forwarding.

Automatic filtering is managed in Settings → Filters and is shared across accounts. Criteria are ANDed and matching is case-insensitive. Actions can apply one or more labels, forward to recipients, or both, like Gmail. Matching runs when the inbox is listed and when the cron worker syncs new inbox messages. The match text covers sender, recipients, subject and snippet, not the full body; a message mirrored from headers only is evaluated again as soon as its body has been indexed, so `has_words`/`doesnt_have` never decide on an empty snippet.

When a message moves to another folder on the provider, its UID changes and the local label assignment no longer applies. The optional IMAP metadata sync mirrors headers and UIDs, but labels still follow the UID, so a move can lose the local assignment until the message is labeled again.

## 10. PWA and Web Push

`public/manifest.webmanifest` and `public/sw.js` make the app installable. The service worker caches the app shell and static assets, never `/api/`, and handles `push`, `notificationclick` and `pushsubscriptionchange`. A notification click focuses the existing app window and navigates it to the message route (`/inbox/<id>`, `/drafts/<id>`, `/sent/<id>` or `/folder/<key>/<id>`), so it opens the message rather than the inbox; `/?message=<id>` links from older notifications are still recognised.

Web Push works in three parts:

1. The client asks for browser permission, registers the service worker and subscribes with the VAPID public key.
2. `push_subscriptions` and `push_prefs` persist the subscription and per-account/folder preferences.
3. The `worker/` cron Worker runs every minute and calls `POST /api/cron/notifications` with `CRON_SECRET`. That endpoint syncs the selected folders, detects new UIDs and sends encrypted Web Push messages with VAPID.

Subscriptions are kept alive automatically. When the browser rotates or invalidates a subscription, `pushsubscriptionchange` resubscribes and registers the new endpoint, and the app re-registers its existing subscription on every start and after login. That covers browsers that never fire the event, cleared site data and expired sessions, so the server does not keep sending to an endpoint that answers 404/410 (the cron worker removes those as well). New-mail notifications are sent with `Urgency: high` (RFC 8030), which stops Chrome and FCM from deferring them while the device is in Doze.

VAPID keys are generated with `npm run vapid` and stored as Pages secrets. The cron worker needs `APP_URL` and the same `CRON_SECRET`.

### Release check

`GET /api/update` compares `APP_VERSION` (`shared/version.ts`, mirrored in `package.json`) with the latest release on `WhelkMail/WhelkMail`. The GitHub call runs in the Worker with an 8-second timeout, never in the browser, so no visitor IP or mailbox data leaves the deployment; `UPDATE_CHECK=off` disables it and `GITHUB_TOKEN` optionally raises the rate limit. The check reads `/releases/latest` from the API and falls back to the releases Atom feed when the API fails (typically the unauthenticated rate limit shared by Cloudflare egress IPs), so it does not depend on the API alone. The answer is cached in `app_settings.update_check` for 24 hours (15 minutes after a failure or when no release exists yet), so each deployment makes at most one request per day. A cached copy is still served when GitHub is unreachable, and `GET /api/update?refresh=1` (Settings → System → **Check again**) bypasses the cache. Failures are logged from the Worker.

When the latest release is newer, the client shows a dismissible banner with the upgrade steps and a link to `docs/UPGRADE.md`; the dismissal is stored server-side (`update_notice_dismissed`) per release version. `POST /api/update` records it. `GET /api/health` exposes `version` too, so a tab left open on an older bundle can offer a reload when it sees a newer server.

The check is informational: it cannot update a deployment, and it only works from the release that introduced it onward. Installations older than that never run the code, so the only notice for them is the release notes.

## 11. Forwarding and provider cleanup

Forwarding is a filter action: a filter can apply labels, forward to one or more recipients, or both, like Gmail. The cron endpoint processes messages above the previous inbox `max_uid`, evaluates enabled filters and the account incoming label, then forwards messages matched by a filter with `forward_to_json`. The forwarded message is built from the original EML, attached as `message/rfc822`, and stamped with `X-WhelkMail-Forwarded`; messages carrying that header are skipped to prevent loops. `forward_log` has a unique `(filter_id, message_id)` key so a message is forwarded once per filter.

Provider cleanup is opt-in per account and requires body archiving. For a new inbox message with `archived = 1` and an `archive_key`, the cron copies the message to the provider Trash (`\Trash`, with name fallbacks), removes it from the inbox and writes `deletion_log`. The archived R2/Drive object is preserved when this feature is enabled.

## 12. Internationalization

- Default locale: English.
- Italian included.
- Choice persisted in `localStorage` (`whelkmail_locale`, falling back to the legacy `mc_locale`).
- UI strings live in `src/i18n.tsx`; add a locale object and a `LOCALES` entry to extend.
- Provider/server error strings are not translated.

## 13. Local development

```bash
npm install
npm run db:init:local
npm run dev
npm run dev:api
```

- `npm run db:init:local` applies `db/schema.sql` to the local D1 database and records the current migrations as the baseline for later upgrades.
- `npm run db:migrate:local` applies all additive migrations (labels, filters, contacts, sync, archive, push, forwarding, deletion, security) to an existing local database.
- If you only need the security tables (sessions, 2FA rate limiting, OAuth state), run `node scripts/migrate.mjs local --from=012`. Existing sessions are invalidated and you will need to sign in again.
- `npm run dev` starts Vite on port 5173.
- `npm run dev:api` starts Pages Functions on port 8788 and proxies static files to Vite.
- Open `http://localhost:8788`.

`.dev.vars`:

```env
APP_PASSWORD=change-me
TOKEN_ENC_KEY=<32-byte base64 key>
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_MAIL_CLIENT_ID=
GOOGLE_MAIL_CLIENT_SECRET=
MICROSOFT_CLIENT_ID=
MICROSOFT_CLIENT_SECRET=
MICROSOFT_TENANT=common
RELAY_PROVIDER=smtp2go
RELAY_API_KEY=
```

Generate `TOKEN_ENC_KEY`:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Checks:

```bash
npm run typecheck
npm run build
npm run lint
```

## 14. Cloudflare deployment overview

> **Complete step-by-step guide:** [CLOUDFLARE.md](CLOUDFLARE.md). It covers dashboard clicks, exact commands, D1 setup, bindings, secrets, OAuth applications, verification and troubleshooting.

### Prerequisites

- Cloudflare account with Workers & Pages enabled
- Node.js 22+
- `npx wrangler login`
- The repository pushed to GitHub (private repositories are supported)

### 12.1 Create the D1 database

```bash
npx wrangler d1 create mail-client
```

Copy the returned `database_id` into `wrangler.jsonc` for local CLI work, or configure the `DB` binding in the Pages dashboard:

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "mail-client",
    "database_id": "<your-database-id>"
  }
]
```

The repository tracks `wrangler.jsonc` without a `database_id` so the Deploy to Cloudflare flow and `wrangler deploy` can provision D1; if you add a real id locally, keep it out of commits.

The D1 database keeps the legacy `mail-client` name to preserve existing data; the Pages project is `whelkmail`.

### 12.2 Create the Pages project

Dashboard route:

1. Workers & Pages → Create → Pages → Connect to Git.
2. Select the repository.
3. Build command: `npm run build`
4. Build output directory: `dist`
5. Root directory: `/`
6. Set `NODE_VERSION=22` if the default is older.

CLI alternative:

```bash
npx wrangler pages project create whelkmail
npm run deploy
```

`npm run deploy` builds the frontend and runs `wrangler pages deploy dist`.

### 12.3 Bindings

In the Pages project settings → Bindings:

- **D1**: variable name `DB`, database `mail-client`.
- **R2 (optional)**: variable name `BUCKET`, choose or create a bucket.

Keep the binding names exactly `DB` and `BUCKET`.

### 12.4 Secrets and variables

Add these in Pages → Settings → Variables and Secrets. Use encrypted secrets for credentials.

Required:

| Name | Type | Notes |
|---|---|---|
| `APP_PASSWORD` | Secret | Login password for the whole app |
| `TOKEN_ENC_KEY` | Secret | 32-byte base64 key; do not change after entering credentials |

Optional:

| Name | Type | Notes |
|---|---|---|
| `GOOGLE_CLIENT_ID` | Secret | Google Drive archive for relay and IMAP accounts |
| `GOOGLE_CLIENT_SECRET` | Secret | Google OAuth client secret |
| `GOOGLE_MAIL_CLIENT_ID` | Secret | Google OAuth client for IMAP/SMTP |
| `GOOGLE_MAIL_CLIENT_SECRET` | Secret | Google OAuth secret for IMAP/SMTP |
| `MICROSOFT_CLIENT_ID` | Secret | Microsoft OAuth application ID |
| `MICROSOFT_CLIENT_SECRET` | Secret | Microsoft client secret |
| `MICROSOFT_TENANT` | Variable | `common` or a tenant ID |
| `RELAY_PROVIDER` | Variable | Deployment-wide relay fallback |
| `RELAY_API_KEY` | Secret | Fallback relay key |
| `RELAY_API_SECRET` | Secret | Mailjet fallback secret |
| `MAILGUN_DOMAIN` | Variable | Mailgun fallback domain |
| `MAILGUN_REGION` | Variable | `us` or `eu` |

Relay credentials entered per account in the UI take precedence over these values.

### 12.5 Apply the schema

```bash
npm run db:init:remote
```

If you already created the tables before labels and signatures were added, apply the additive migration:

```bash
npm run db:migrate:remote
```

If you already created the tables before relay support, apply the additive migration:

```sql
ALTER TABLE accounts ADD COLUMN relay_api_key_enc TEXT;
ALTER TABLE accounts ADD COLUMN relay_api_secret_enc TEXT;
ALTER TABLE accounts ADD COLUMN relay_domain TEXT;
ALTER TABLE accounts ADD COLUMN relay_region TEXT;
```

### 12.6 Workers Paid

IMAP and SMTP TLS handshakes plus authentication frequently exceed the free Workers CPU budget (10 ms). Use the Workers Paid plan (starting at $5/month) for a usable deployment.

### 12.7 Google Drive OAuth (optional)

Used by relay accounts that archive on Drive and by IMAP accounts that enable **Archive bodies and attachments** in their sync settings. These are Drive credentials, separate from the Gmail mail client (`GOOGLE_MAIL_CLIENT_ID`/`GOOGLE_MAIL_CLIENT_SECRET`); without them the Connect Drive button returns `oauth_not_configured`.

1. Google Cloud Console → enable the Google Drive API.
2. OAuth consent screen → External.
3. Scopes: `openid`, `email`, `https://www.googleapis.com/auth/drive.file`.
4. Create an OAuth client ID of type Web application.
5. Authorized redirect URIs:
   - `https://<your-domain>/api/drive/oauth/callback`
   - `http://localhost:8788/api/drive/oauth/callback` for local development.
6. Put the client ID and secret in `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.
7. Set the consent screen to **In production**. In Testing mode, refresh tokens expire after 7 days. `drive.file` is non-sensitive, so no CASA assessment is required.

### 12.8 Google OAuth for IMAP/SMTP (optional)

Google accounts can authenticate over IMAP/SMTP with OAuth2, the same model Thunderbird uses. It requires the restricted scope `https://mail.google.com/`.

1. Google Cloud Console → create or select a project.
2. OAuth consent screen → External (or Internal for Workspace-only use).
3. Scopes: `openid`, `email`, `https://mail.google.com/`.
4. Create an OAuth client ID of type **Web application**. Prefer a dedicated client, separate from the Drive client, so the Drive-only setup remains non-sensitive.
5. Authorized redirect URIs:
   - `https://<your-domain>/api/google/oauth/callback`
   - `http://localhost:8788/api/google/oauth/callback`.
6. Set `GOOGLE_MAIL_CLIENT_ID` and `GOOGLE_MAIL_CLIENT_SECRET`.
7. Verification: `https://mail.google.com/` is a restricted scope. A public app in production requires Google verification (CASA). For personal use, keep the consent screen in **Testing** and add the Google accounts as test users: OAuth works, but refresh tokens expire after 7 days. Internal Workspace apps avoid verification but are limited to that organization.

If Google OAuth is not configured, Google accounts can still use an app password with 2-Step Verification.

### 12.9 Microsoft OAuth (optional)

Required for Outlook / Microsoft 365, which no longer accept basic authentication for IMAP/SMTP.

1. Microsoft Entra ID → App registrations → New registration.
2. Supported account types: personal and organizational accounts as needed.
3. Redirect URI (Web):
   - `https://<your-domain>/api/microsoft/oauth/callback`
   - `http://localhost:8788/api/microsoft/oauth/callback`.
4. Certificates & secrets → create a client secret.
5. API permissions (delegated):
   - Office 365 Exchange Online: `IMAP.AccessAsUser.All`, `SMTP.Send`
   - OpenID scopes: `offline_access`, `openid`, `email`, `profile`
6. Grant admin consent if your tenant requires it.
7. Set `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT` (`common` for personal + work).

### 12.10 Custom domain

Pages → Custom domains → add the domain and follow the DNS instructions. After changing the domain, update the OAuth redirect URIs.

### 12.11 Post-deploy checklist

- `GET /api/health` returns `ok: true`.
- Sign in with `APP_PASSWORD`.
- Add an IMAP account and use **Test connection** in Settings.
- Send a message and verify it in the provider's Sent folder.
- Save a draft and reopen it.
- Add a second account and verify labels and the unified inbox.
- For relay accounts, verify the relay key, domain verification and archive storage.

## 15. Environment reference

| Name | Required | Purpose |
|---|---|---|
| `APP_PASSWORD` | Yes | App login |
| `TOKEN_ENC_KEY` | Yes | AES-GCM key for stored credentials |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | No | Drive archive |
| `GOOGLE_MAIL_CLIENT_ID` / `GOOGLE_MAIL_CLIENT_SECRET` | No | Google OAuth for IMAP/SMTP |
| `MICROSOFT_CLIENT_ID` / `MICROSOFT_CLIENT_SECRET` | No | Outlook OAuth |
| `MICROSOFT_TENANT` | No | Defaults to `common` |
| `RELAY_PROVIDER` | No | Default relay fallback |
| `RELAY_API_KEY` | No | Default relay key fallback |
| `RELAY_API_SECRET` | No | Mailjet fallback secret |
| `MAILGUN_DOMAIN` / `MAILGUN_REGION` | No | Mailgun fallback |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | No | Web Push VAPID keys |
| `VAPID_SUBJECT` | No | VAPID contact (`mailto:`) |
| `CRON_SECRET` | No | Shared secret for the cron worker |
| `DB` (D1 binding) | Yes | Metadata |
| `BUCKET` (R2 binding) | No | R2 archive |

## 16. Troubleshooting

| Symptom | Likely cause |
|---|---|
| Google `AUTHENTICATIONFAILED` | Use OAuth or an app password with 2FA enabled, not the account password |
| Google OAuth stops working after ~7 days | Consent screen still in Testing; use an Internal app or complete verification, or fall back to an app password |
| Google “access blocked” | Redirect URI mismatch, missing test user, or restricted-scope verification required |
| Outlook login fails | Missing OAuth permissions, redirect URI mismatch, or admin consent |
| Connection timeout | Wrong host/port/security: 993 TLS, 465 TLS, 587 STARTTLS, 143 STARTTLS |
| Sent copy not saved | Provider lacks `\Sent`/`APPEND`; set the folder manually or adjust `auto_saves_sent` |
| Duplicate sent mail | `auto_saves_sent` is false but the provider already saves sent mail |
| Drafts not saved | No `\Drafts` folder or no `APPEND` permission |
| Drive 403 | OAuth scopes, testing-mode token expiry, or Drive not connected |
| R2 option hidden | Missing `BUCKET` binding |
| Attachment rejected | Provider-specific message size limit |
| `CPU time limit exceeded` | Upgrade to Workers Paid |
| D1 errors after deploy | Placeholder `database_id` or schema not applied |

## 17. Known limitations

- No IMAP IDLE. Metadata sync is manual/chunked or opt-in automatic via the cron worker; Web Push also depends on that worker.
- Folder lists are served from the D1 mirror (up to 100 messages); the first open of an account bootstraps from IMAP. Search is client-side over the loaded set.
- No IMAP server-side search UI beyond the latest page.
- HTML bodies are rendered in a sandboxed frame; remote images and tracking pixels are blocked by default and can be enabled globally in Settings → General, or per message. Small inline `cid:` images are embedded in the detail response; larger ones fall back to the authenticated attachment endpoint, which uses the D1 body cache when the message fits.
- Attachments for messages not in the D1 body cache are fetched by re-reading the full message. Messages up to 512 KB are cached after the first read; larger ones keep using the provider unless a long-term archive is configured.
- No free-form send-as: the sender is the account address, or for a relay with **Send from any address on this domain**, the address on its domain that a message was sent to (replies only).
- The reply alias, both the account chosen in step 1 and the address of **Send from any address on this domain**, comes from headers that aren't signed, so it can't be fully proven from IMAP. Forwarding headers only count when the receiving server's topmost `Authentication-Results` reports a passing DKIM signature for the domain, which stops a forged header on mail delivered straight to the inbox. Two cases still get through: a receiving server that adds no `Authentication-Results` of its own (hosted providers such as Gmail, Outlook and Fastmail always do; a self-hosted server without DKIM checking may not), where the sender's own header is read instead; and a genuinely signed message from the domain replayed straight to the inbox with a forwarding header added on top. Either way the address is limited to the relay's own domain and is shown in the From field before sending. Forwarder checks (see Reply) close these for mail that shows signs of Cloudflare Email Routing: received by Gmail, it must pass Cloudflare's checks, and any other receiving provider fails closed. Other forwarders and receiving providers are to follow, one at a time. Their checks rely on each provider's header formats, server addresses and host names, which can change, so they need maintaining as the providers change.
- Autosave requires the provider to accept `APPEND` in the Drafts folder; without `APPENDUID`, the new UID is resolved with a search, which can be ambiguous with concurrent clients.
- Forwarding and provider cleanup only process new messages detected by the cron worker after the initial sync; failed attempts are logged but not retried automatically.
- Provider cleanup moves messages to Trash and requires archive; it never performs a permanent delete from the provider.
- Deleting an account that stores the sent copies of a relay account (`sent_copy_account_id`) returns `409 account_used_as_copy_target` with the list of those accounts; the UI asks for a second confirmation and retries with `?force=1`, because the copies stay on the provider but their attachments and `.eml` stop being reachable from the app. Account deletion removes D1 rows and cleans up the R2/Drive objects referenced in D1, grouped per driver (`planAccountPurge`). A removal that fails cannot be retried — the account and its Drive token are gone by then — so the key, backend and error are stored in `storage_cleanup_log` (capped at 50 per deletion, shown in Settings → System → “Objects left behind”); it never deletes mail from the provider. Objects orphaned by failed writes may remain.
- No per-user isolation or audit log. Login and 2FA rate limiting are present but per-IP only.
- Generic API errors include a stable `code`; the UI translates it. Provider details (for example IMAP or relay responses) are shown to the authenticated admin to help debugging and are not exposed on public endpoints.
- Attachment indicators in lists come from `BODYSTRUCTURE`. The newest bodies are prefetched in the background and cached; other bodies are downloaded when a message is opened.
- A relay account needs a working sent-copy destination (Drive, R2 or an IMAP mailbox). Without one the send is aborted **before** the relay is called and returns `storage_failed`, so the message is never handed to the provider.
- Custom SMTP relays to `smtp.gmail.com` (465 and 587) and `smtp.mail.yahoo.com:465` fail with `Network connection lost.` from Workers, before authentication; other hosts (for example `smtp.fastmail.com:465`) connect normally. Use an HTTP relay, or an SMTP host that accepts the connection.
- A relay send is recorded as `failed` only when the provider answered with a refusal (a 4xx, or a 2xx carrying an error body). A 5xx, a timeout or a dropped connection leaves the message as `unknown`: the provider may have accepted it before failing, so the UI asks to check its activity log instead of inviting a resend.
- The Cloudflare Email Service relay is experimental: the maintainer has not exercised it against a real Cloudflare account, so delivery, suppression handling (error `10205`), rate limits and per-recipient reporting are unverified. The code follows Cloudflare's documented REST API; use another relay for mail that must be delivered reliably.

## 18. License

MIT — see [LICENSE](../LICENSE).
