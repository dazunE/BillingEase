# Monthly close pack: build plan for the first version

18 Dec 2026. Goes with [close-pack-spec.md](close-pack-spec.md). Covers the first version only: one business, approve mode, invoices made by a repeating invoice, December 2026 closed in early January 2027.

Every step follows [ARCHITECTURE.md](ARCHITECTURE.md): contracts first, `business_id` on every query, money in minor units, agents only propose, and approving a proposal calls the real endpoint.

## Shape

```
Gmail / bank ──forward──▶ Postmark inbound ──webhook──▶ web /inbound/postmark ──forward──▶ API POST /inbound/postmark
                                                                                              │
                                                                       inbound_emails + raw .eml in Storage
                                                                                              │ queue "inbound"
                                                                    read: known-sender parsers, else the model
                                                                                              │
                                                                                    payment_events
                                                                                              │ group (plain code)
                                                                                    payment_notices
                                                                                              │ match (plain code, model breaks ties)
                                                    already a receipt? link it ─┴─ else receipt.create proposal
                                                                                              │
                     close day / Run close now ──▶ close_periods (in_review) ──▶ close screen ──▶ approve ──▶ close ──▶ CSV + email
```

## Work in order

Each step can be merged on its own and keeps the tests green. Estimates are working days for one person who knows the codebase.

### 1. Schema and settings (1 day) — done

`packages/db/src/schema.ts` and migration `0020_close_pack.sql`:

**As built:** the token is a column, `businesses.inbound_token` (unique), not a setting, so `PATCH /business` can't set it; `settings.close` is stripped from `/business` both ways. Reading the queued emails waits for step 4: jobs on the `inbound` queue stay queued until a handler is registered.

- `inbound_emails`, `payment_events`, `payment_notices`, `close_periods`, as in the spec's data model, each with `business_id`, indexes on `(business_id, created_at)` and checks on every status.
- `payment_events.notice_id`, `payment_notices.receipt_id` and `proposal_id`: nullable, so a notice can exist before it's matched.
- Unique `(business_id, message_id)` on `inbound_emails`, so a resent email is skipped.
- Unique `(business_id, from_date)` on `close_periods`: one close per month.
- `customers.payer_names text[] not null default '{}'`.
- `outbox_emails.attachment_key`, `attachment_name`, `attachment_mime`.
- `attachments.owner_type` type gains `inbound_email` and `close`. It's a TypeScript type only, so there's no check to change. Confirm that in the migration history.
- A trigger like the proposals one: `close_periods` rows can't change once `status = 'closed'`.

Business settings (`businesses.settings`, no migration): `timeZone`, `closeDay` (1–28, default 1), `inboundToken`, `verifiedSenders` (string[]), `accountantEmail`. Read through one helper, `closeSettings(business)`, that applies defaults (time zone from country, see step 7).

Purge: add the new tables and the `inbound_email` and `close` files to `services/purge.ts`, so closing a business still deletes everything.

### 2. Outgoing email with any file attached (½ day)

`services/email.ts`: `OutgoingEmail` gains `attachment?: { key, filename, mime }`. `deliver` reads it from `Storage` next to the invoice and quote PDFs. Test: a queued email with a CSV attachment reaches the fake transport with the right bytes.

### 3. Inbound email (3 days) — done

The largest new piece. It assumes Postmark inbound (spec, open question 7).

- **Address.** `POST /close/inbound-address` (owner) makes `settings.inboundToken` (24 random bytes, base32), so the address is `pay-<token>@<INBOUND_DOMAIN>`. Showing it is in the close settings. Making a new one retires the old.
- **Webhook.** Postmark posts JSON to a URL we set, protected by HTTP basic auth in the URL. The API can't be reached from outside, so:
  - web: `apps/web/src/app/inbound/postmark/route.ts` sends the request on with `forward()` (it already adds the internal key). Allow large bodies (Postmark's limit for inbound messages, attachments included) and no CORS.
  - API: `POST /inbound/postmark`, outside the business-scoped routes, checks the basic auth against `INBOUND_WEBHOOK_SECRET` in constant time, finds the business from `OriginalRecipient` (or `To`) token, and answers 200 for an unknown address, so Postmark doesn't retry it forever.
- **Keep the evidence.** Store the raw message (`RawEmail`, when "include raw email content" is on in Postmark) as an `.eml` attachment with owner type `inbound_email`, and write the `inbound_emails` row. A message id seen before is ignored.
- **Who sent it.** Record: the envelope sender, `X-Forwarded-For` / `X-Forwarded-To` (Gmail), the original `From`, and Postmark's SPF result. Check the original sender's DKIM from the raw headers (`Authentication-Results` added by Gmail on forwarding, if present). Confirm against a real forwarded sample what Postmark itself reports, before relying on it. The sender check is `verified` when the forwarder is on `verifiedSenders` and, for a known payment sender, the original domain's DKIM passed. Anything else is `unverified`: kept, shown, never matched automatically.
- **Verifying a forwarder.** `POST /close/senders` adds an address and emails it a code. It counts once the code comes back through the app. The owner's own sign-in email is offered first.
- **Forwarding confirmation.** An email from `forwarding-noreply@google.com` (and Outlook's equivalent) is kept with status `ignored`, reason `forwarding_confirmation`, and makes a notification with the confirmation link and code, so the owner can finish turning the rule on.
- **Fraud.** Any email whose text asks to change bank details or where to pay is kept with status `ignored`, reason `possible_fraud`, and makes a notification. Never matched.
- Queue a `read` job (`queue: "inbound"`, dedupe per email).

Config: `INBOUND_DOMAIN`, `INBOUND_WEBHOOK_SECRET` in `config.ts` and `.env.example`. Without them the address card says inbound email isn't set up, the same way Ask does.

Tests: a recorded Postmark JSON post for a bill.com email reaches the right business, a repeat is skipped, a bad secret is refused, an unknown token is a 200 with nothing stored, the Gmail confirmation makes a notification, and a "we've changed our bank details" email is flagged.

### 4. Reading emails into payment events (2 days, plus samples)

`apps/api/src/agents/close/read.ts`, registered as agent `close` (fast tier) for the model path:

- **Known senders, by code** (`agents/close/senders/*.ts`, each a pure function `(email) => PaymentEvent[] | null`): bill.com (initiated, received, failed), and Dasun's bank. They're written from real samples, which are the blocker: see "Before starting". Each is tested on its anonymised sample.
- **Everyone else, by the model.** A fixed output schema (`source`, `event`, `amount` as printed, `currency`, `payerName`, `reference`, `date`, `isPayment`, `confidence`), the email's text only (no attachments in the first version), at most one model call per email and a second only when the amounts don't add up, as Capture does. Amounts go to minor units with `currencies.ts`.
- Not a payment: status `ignored` with the model's reason.
- Stops at the monthly budget (the runner already does this).

### 5. Grouping and matching (3 days)

`apps/api/src/agents/close/match.ts`, plain code like `statements/match.ts`, with a unit test file of its own:

- **Group** (`groupEvents`): events join an open notice when the payer matches (`mentions()` from `statements/match.ts`, moved to a shared `agents/names.ts`) and the dates are within 7 days, and either the amounts are equal in the same currency or, across currencies, within 3% at the day's rate (`services/fx.ts`). `initiated` makes a `pending` notice, `received` or a bank credit makes it `received`, `failed` or `refunded` makes it `reversed`. The bank amount becomes `home_amount`.
- **Already recorded** (`linkRecorded`): a receipt on an open invoice for the same amount within 5 days, made by hand or from a statement, links the notice (`match_status = 'matched'`, `receipt_id`) and proposes nothing. The statement matcher already skips receipts it finds, so the two paths can't record one payment twice.
- **Score** (`scoreInvoices`), first version over invoices with `recurring_id` set and status `sent` or `part_paid`: invoice number in the reference 50, amount equal to what's still owed 30 (part of it 10), payer in the customer's name or `payer_names` 20, received within 10 days of the due date 10, other currency matches 10. Keep the top three as `best_guesses`.
- **Decide:** the top at 70 or more and at least 15 ahead of the next becomes a `receipt.create` proposal on that invoice (amount, `homeAmount` for another currency, `receivedOn`, method from the source, reference), with sources pointing at the email(s). A tie goes to the model with the three candidates for one line of reason, and it may pick one or none. Anything else stays `unmatched`.
- **Reversed** after it was recorded: a notification and an exception, no automatic void.
- When a person approves the proposal, `proposals.ts` sets the notice to `matched` with the new receipt id, the same way it marks a statement line, and appends the payer name to the customer's `payer_names` when it isn't there.

### 6. Close endpoints (2 days)

`packages/contracts/src/close.ts`, then `apps/api/src/routes/close.ts`, all owner or accountant:

| Endpoint | Does |
|---|---|
| `GET /close/settings`, `PATCH /close/settings` | Address, verified senders, time zone, close day, mode (auto shown, refused for now), accountant email |
| `GET /closes` | The Closes list |
| `POST /closes` `{ month }` | Run close now: makes or refreshes the month's close, status `in_review` |
| `GET /closes/:id` | The pack: totals, invoices by status, the month's proposals, unmatched notices with guesses, the Chaser's drafts for overdue invoices, changes since the last close |
| `POST /closes/:id/notices/:noticeId` `{ invoiceId }` or `{ dismiss, reason }` | Resolve an unmatched notice: propose it against the chosen invoice, or mark it not an invoice payment |
| `POST /closes/:id/close` | Refuses while proposals for the month are pending (or the person accepts they carry over). Freezes `totals` and `counted`, writes the CSV, queues the email, `status = 'closed'`, logs activity |
| `GET /closes/:id/csv` | The CSV |

`services/close.ts` works out the pack from the books, never from its own copies. Settle with the invoices' own `status`, `paid`, `credited` and `due_date`. Received means receipts in the month, not voided, by `received_on`, in home amounts as in `summary.ts`. Billed means invoices issued in the month. Use the same helpers as `summary.ts` where they fit, so the pack and Home agree for the same month. "Changes since the last close" compares the previous close's `counted` with the books now.

CSV with `toCsv` from core. Fixed columns, one row per payment and per invoice still owed: `type, date, customer, invoice, invoice_currency, amount, home_amount, status, source, evidence_link`.

Summary email: plain text like the other non-invoice emails, the headline and the payment list, the CSV attached (step 2), a link to the close in the app.

None of these go in `V1` (the public API) in the first version.

### 7. Close day job (½ day)

`jobs.ts` gains `close-day`, every 15 minutes. For each business with the close agent on, whose local time (`settings.timeZone`, default `Europe/London` for the UK and `Asia/Colombo` for Sri Lanka, required for the US) is past 06:00 on its close day, and whose previous month has no close, make one (`dedupe_key: close:<business>:<month>`) and notify the owner. The time is read with `Intl.DateTimeFormat`, so no new dependency. `BILLINGEASE_TODAY` still sets the date in tests.

### 8. Screens (3 days)

Following the prototype's patterns (`prototype/`) and the existing `check` and `statements` pages:

- `/app/keep/closes`: the Closes list, with **Run close now**.
- `/app/keep/closes/[id]`: the headline, then three blocks: payments to approve (reuse `check/ProposalCard.tsx`, with "Approve all" through `approve-many`), payments it couldn't match (three guesses as buttons, plus "Not an invoice payment"), and overdue invoices with the Chaser's drafts. **Close the month** at the foot. Once closed, the same page read-only, with the CSV download.
- `/app/settings/close`: the forwarding address with a copy button and short Gmail and Outlook steps, verified senders, the confirmation-email notice when one arrived, time zone, close day, and "Close automatically" shown switched off with "Coming later".
- `/app/statements`-style **Inbox** list on the settings page: each forwarded email, what was read from it, and why any was ignored.
- The accountant view (`/app/accountant/view`) lists closed packs.
- The bottom island's Yours to keep section gains Closes. Its badge is the open close's pending count.

### 9. Replay and live run (2 days, with Dasun)

- `scripts/replay-inbound.ts`: reads an `.mbox` or a folder of `.eml` files and posts each to the API as Postmark would (in date order, with `BILLINGEASE_TODAY` stepping along), against a copy of his business. Then runs a close for each month.
- Check every month's matches against his own record and write down misses in the PR. Each miss becomes a test case in `match.test.ts` before it's fixed.
- Then the live December close in early January.

## Tests

- `apps/api/test/close-match.test.ts` (pure): grouping across currencies, duplicates, already recorded, ties, reversed, scores at the thresholds.
- `apps/api/test/close-senders.test.ts`: each known-sender parser on its anonymised sample.
- `apps/api/test/inbound.test.ts`: the webhook cases in step 3.
- `apps/api/test/close.test.ts`: a month end to end with the scripted model from `fake-models.ts`: emails in, proposals made, approve them, close, CSV rows, email queued with the attachment, closed row refuses changes, a payment voided after the close shows in the next pack, the pack's received equals Home's for the month.
- `packages/db/test`: the closed-row trigger.

## Before starting

These block parts of the work, not all of it.

1. **Samples.** One of each, anonymised: bill.com "payment initiated", "payment received" and "payment failed", and a bank credit email for the test client's payment. Steps 4 and 5 are written against them. (Spec open questions 1 and 2.)
2. **Inbound provider.** Postmark inbound needs an inbound domain with an MX record and the webhook URL set in Postmark. If Stalwart is preferred, step 3's webhook becomes a small IMAP poller instead and everything after it stays the same. (Spec open question 7.)
3. **Where the test runs.** The replay needs a copy of his business's data, or a fresh business with his customers and repeating invoice entered and his past invoices made with their real numbers.

## Size

About 17 working days for one person: schema 1, attachments ½, inbound 3, reading 2, matching 3, endpoints 2, job ½, screens 3, replay 2. From 21 December, with the holidays, that ends in mid to late January, not the first week. Two ways to keep December as the first close:

- Start forwarding now. Steps 1 and 3 (schema and inbound, about 4 days) only need to store emails, so December's emails are kept as they arrive. Then close December late, in mid to late January, once the rest is built.
- Or close December by replay (step 9) in late January, and make January, closed in early February, the first live close.

## Risks

- **Thin bank emails.** If the bank email has no payer or reference, two customers paying the same amount can't be told apart. The plan already sends ties to unmatched rather than guessing. An uploaded statement is the fallback.
- **Forwarding breaks quietly.** If the user's forwarding rule stops, nothing arrives and the close looks clean. The close screen should say how many emails arrived this month and when the last one came, and warn when a repeating invoice's usual payment hasn't shown up.
- **Two paths record one payment.** Email matching and statement matching both propose receipts. Each checks for an existing receipt first, but two pending proposals for the same money can still exist at once. Approving the second one should fail with "already recorded". Add that check to `receipt.create` approval for proposals with a source.
- **Time zones.** The first time zone code in the codebase. Keep it to the one job and the one setting.
