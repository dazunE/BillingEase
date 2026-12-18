# Monthly close pack: spec

14 Dec 2026, Dasun. Revised 18 Dec 2026 against the codebase (`main` at `7467e0a`).

This is the 14 December spec checked against what BillingEase already does. Where the code already has a piece, the spec now uses it. Where the original's assumptions were wrong, they're corrected and marked **Changed**. The build plan is in [close-pack-plan.md](close-pack-plan.md).

## What changed from the first draft

| Draft said | The code has | What the spec now does |
|---|---|---|
| Invoices don't store payments yet | `receipts` (one row per payment, voidable), `invoices.paid` / `credited` / `home_cleared`, status `sent` → `part_paid` → `paid` | Matches become ordinary payments through `POST /invoices/:id/payments`. No `payment_allocation` table. |
| A new review screen with approve / auto modes | **For you to check** (`/app/check`): agents make `proposals`, a person approves one or many, and approving calls the real endpoint as that person | Proposed matches are `receipt.create` proposals. The close screen shows the ones for its month and approves through the same path. |
| A new `agent_action_log` table for audit and undo | `agent_runs`, `agent_steps` (every model and tool call), `proposals` (who decided, what they edited), `activity`, and voiding a payment | No new log table. Undo is voiding the payment, which reverses its ledger entry. |
| Drafted reminders are new | The Chaser agent drafts `invoice.remind` proposals for late invoices | The close lists the Chaser's drafts for its month. Nothing new to build. |
| "Lock" the month | `locked_periods` makes the database refuse any ledger entry in a period. It's used for filed MTD quarters, VAT periods and tax years | **Changed:** a close *closes* the month and freezes its figures. It does not write `locked_periods`. See "Closed, not locked" below. |
| Income only, so MTD's expenses are an open gap | Going out records expenses, bills, payroll, property costs and mileage. Filing periods already show MTD quarters with income and costs by category | MTD expenses are no longer an open question. The pack carries month totals that already exist for quarters. |
| Which basis leads is an open question | `businesses.basis` is `cash` or `accrual`, set at setup | The pack leads with the business's own basis and shows the other beside it. |
| Accountant copy by email | Accountants already have access (`/app/accountant`, the "what they see" view, requests and messages) | The closed pack shows in the accountant's view. An email copy is optional. |
| The time zone is a setting | No time zone anywhere | **Added:** a `timeZone` business setting, defaulting from the country (`Europe/London`, `Asia/Colombo`; US businesses pick one). |
| The summary email has a CSV attached | `outbox_emails` can attach only an invoice or quote PDF | **Added:** a general file attachment on outgoing email (a stored file's key). |
| Inbound email per account | Not built. The research notes put "one inbound address per business through SES or Postmark inbound" at 2–3 weeks | Still new: it is the biggest piece of the first version. |
| Seven new tables | | Four new tables (`inbound_emails`, `payment_events`, `payment_notices`, `close_periods`) and a few new columns. |

## Problem and outcome

Each month BillingEase closes the books for the user. It checks every invoice against the payments it saw, settles what was paid in full, part paid or paid late, and hands over a summary an accountant can file from.

- **Today:** users issue invoices in BillingEase but record payments by hand, from bill.com and bank emails or from an uploaded bank statement. Records drift, and catching up later is the work people pay bookkeepers for.
- **Outcome:** within the first days of each month, every invoice from the month before is paid, part paid, overdue or not yet due, each payment with the email that proves it, and a summary is ready to send.
- **Why it matters:** unpaid invoices show up early, so users get paid faster, and a closed monthly record keeps them ready for tax.

## Who it's for first

Recurring invoices first, because the amount and date are known in advance, so matching is mostly a check, not a guess. In the code these are invoices with `recurring_id` set, made by a repeating invoice (`recurring_invoices`, `frequency = 'monthly'`).

- **Landlords:** rent per property or tenant, the same each month. **Note:** UK rent recorded under Properties (`property_entries`) is not an invoice. A landlord who invoices tenants through Coming in is covered. One who only records rent under Properties is not, until rent entries can be matched too (later).
- **Freelancers and agencies on retainers:** the same fee each month, often paid through a platform such as bill.com. Dasun's own recurring client is the test bed.
- **Later:** time and materials, fixed price and items invoices. Their amounts vary, so matching leans on the invoice number in the payment reference. The statement matcher already does this (`match.ts`).

## Monthly flow

Two loops: payments are captured and matched all month as emails arrive, and the close runs once, on close day.

### All month: capture and match

1. **Forward.** The user sets an auto-forward rule in their inbox that sends payment emails (bill.com, bank, Stripe, PayPal) to their own BillingEase address: one unguessable address per business, `pay-<token>@in.<domain>`. **Added:** Gmail and Outlook send a confirmation email to the new forwarding address before forwarding starts. BillingEase must show that email (or its confirmation link) to the user, or the rule never turns on.
2. **Extract.** Each email becomes one or more payment events: source, event type (initiated, received, failed, refunded), amount, currency, payer name, reference, date and a confidence score. **Changed:** known senders are read by our own code first, the way bank CSVs are, and the model only reads the rest (fast tier, fixed output schema, like Capture). bill.com and bank emails are templated, so most never need the model. The raw email is kept as evidence.
3. **Group.** Events about the same money become one payment notice. A bill.com "payment initiated", the bill.com "payment received" and the bank credit for the same payer within about 7 days are linked, not counted three times. **Added:** when the invoice is in another currency (a USD invoice paid into an LKR account), the bill.com amount and the bank amount differ. They group on payer, timing and an amount within a few percent at the day's rate, and the bank amount becomes the payment's `homeAmount`.
4. **Match.** Each notice is scored against invoices still owed. Rules first: the invoice number in the reference (strongest), the amount equal to what's still owed, the payer name against the customer's name and known payer names, and the date near the due date. The model only breaks ties and writes the one-line reason. Above the threshold it becomes a `receipt.create` proposal on that invoice. Below it, the notice goes on the unmatched list. **Changed:** a notice already recorded as a payment, by hand or from a bank statement, is marked matched to that receipt and not proposed again. The statement matcher works the same way in reverse.

### Close day: settle, review, close

5. **Trigger.** On the 1st of the month at 06:00 in the business's time zone (close day configurable), for the previous calendar month. **Run close now** does the same on demand.
6. **Settle.** Every invoice issued or due in the month, plus any still owed from earlier months, gets a status: paid, part paid, overdue or not yet due. These come from the invoice's own status and due date. Nothing is stored twice.
7. **Review.** One screen shows that month's proposed matches to approve, exceptions to resolve and the Chaser's reminder drafts for overdue invoices. In approve mode nothing changes until the user approves.
8. **Close and send.** The user closes the month, its figures are frozen and the summary goes out.

### Closed, not locked

**Changed.** Closing a month freezes the pack (its totals, its CSV and the list of what it counted). It does not lock the ledger. `locked_periods` stays what it is: the lock for a filed MTD quarter, VAT period or tax year.

The reason: if a close wrote `locked_periods`, a December payment found in January could never be recorded on its real date, and fixing a wrong match would need a reversal the database refuses. Instead:

- A payment that arrives after the close is recorded on the date it arrived (in the new month), as it is today.
- A change to anything the closed pack counted (a payment voided, a match moved to another invoice, an invoice voided) shows in the next pack under **Changes since last close**, found by comparing the frozen list to the books now.
- The quarter's lock (`POST /books/locks`) is still where the books become final.

## Edge cases

| Situation | What it does | Needs the user | In the first version |
|---|---|---|---|
| Part payment | Proposes a payment for what was received. The invoice becomes `part_paid` with its balance and carries into next month's pack | Yes, in approve mode | Yes |
| Late payment, after the close | Matches it to the original invoice and lists it under "late payments received" in the next pack | Only to approve the match | Yes |
| Unmatched payment | Lists it with the best three invoice guesses. The user picks one, marks it as not an invoice payment (deposit, refund, transfer), or creates an invoice, only if it was for work actually done | Always | Pick or dismiss only |
| Duplicate emails | Groups them into one notice and keeps the extras as evidence | No | Yes |
| Already recorded by hand or from a statement | Links the notice to that payment and proposes nothing | No | Yes |
| One payment for several invoices | Proposes one `receipt.create` per invoice, oldest first | Yes | Later |
| Overpayment | **Changed:** an invoice can't be paid more than it's owed (database check). Proposes paying the invoice in full and lists the rest as an exception until customer credits exist | Yes | Listed only |
| Failed or reversed payment | Marks the notice reversed. If it was already recorded, proposes voiding that payment, so the invoice is owed again, and flags it | Yes | Flag only |
| Fees or currency difference | For an invoice in another currency, the bank amount is `homeAmount` and the difference is already an exchange gain or loss (4800). For a fee on a home-currency invoice, within a tolerance (for example 2%) it proposes the full payment plus a bank-charges expense for the fee | Only above the tolerance | Currency: yes. Fee: later |
| Email that isn't a payment | Ignores it and keeps the reason | No | Yes |
| Email asking to change bank or payment details | Flags it as possible fraud and does nothing with it | Always | Yes |
| Forwarding confirmation email (Gmail, Outlook) | Shows it to the user with its link | Yes, once | Yes |

## The close summary

One page plus a CSV, emailed to the user when the month closes, and kept in the app under **Closes**.

- **Headline:** billed this month, received this month, still owed at month end, number of overdue invoices.
- **By customer** (or by property, once rent entries are matched): invoiced, received, still owed, status.
- **Payments received:** date, payer, amount, the invoice it paid, and a link to the source email (or the statement line, or "recorded by hand").
- **Exceptions:** resolved this month, and still open.
- **Carried over:** late payments for earlier months, and changes since the last close.
- **Tax totals:** income on the business's basis (cash or accrual) and the other, VAT and SSCL on invoices, and year-to-date for the tax year (`periodsFor` and `taxYearOf` in core).
- **Next actions:** reminders drafted or sent for overdue invoices.

Amounts are in the home currency, as reports are today. A payment on an invoice in another currency shows both.

Sent by email with the CSV attached (to the owner, and optionally to an accountant's address). The pack also shows in the accountant's view in the app. A PDF can follow later.

## Ready for tax

The pack keeps a closed, evidenced monthly record, which is what quarterly and year-end filing is built from.

- **Both bases:** cash (money received) and accrual (money billed). The business's `basis` decides which leads.
- **Tax year:** year-to-date follows the country's tax year from core: 6 April to 5 April in the UK, 1 April to 31 March in Sri Lanka.
- **Evidence:** each payment links to its email, its statement line or the person who recorded it, and each change after a close shows in the next pack.
- **Export:** a CSV with fixed columns an accountant can import (`toCsv` in core, so formula-like text stays text).

**UK Making Tax Digital for Income Tax.** It started on 6 April 2026 for sole traders and landlords with qualifying income over £50,000, then applies over £30,000 from April 2027 and over £20,000 from April 2028. Records must be digital and quarterly updates go through compatible software. **Changed:** BillingEase already shows MTD quarters with income and costs by category (Yours to keep, Filing periods) and locks them when sent. The monthly packs add evidence for the income side. They don't replace the quarter view. Sending updates to HMRC is a separate decision (open question 5).

**Sri Lanka.** Monthly closes line up with the monthly VAT and SSCL periods already in Filing periods. One idea: send the year's income totals to TaxWise Lanka for the income tax return.

## Guardrails and trust

The user picks approve or auto. Exceptions always wait for a person, in either mode.

| Mode | Matches | Reminders | Summary |
|---|---|---|---|
| Approve (default) | Proposed; the user approves each one or approves many | Drafted by the Chaser; the user sends them | Sent when the user closes the month |
| Auto | Applied when confidence is above the threshold, the amount is exact and the customer is certain; the rest are proposed | Sent automatically | Sent on close day, with exceptions listed as open |

**Changed:** auto mode applies a proposal through the same approve path, as the business owner, marked as automatic. It never writes the books by another route. Its threshold and mode live in `agent_settings.auto_rules` for the close agent.

In both modes:

- It never creates an invoice from a payment unless the user says it was for work the business actually did.
- It never marks an invoice paid without a payment record and the evidence behind it.
- It never edits an issued invoice's amount. Differences go on separate payment, expense or credit lines.
- A closed month's pack never changes. Later changes show in the next pack.
- Every action is recorded with its reason, its source and whether it was automatic or approved (the existing proposals, agent runs and activity), and a payment can be voided.
- It reads forwarded email only from addresses the user has verified, and flags any email asking to change bank or payment details as possible fraud, without acting on it.
- It stops at the business's monthly AI budget, like every agent.

## Data model

Four new tables and a few new columns. Names follow `packages/db/src/schema.ts`: snake_case tables, `business_id` on every row, money as `bigint` minor units, check constraints for each status.

| Table | Key columns | Purpose |
|---|---|---|
| `inbound_emails` | business, received at, envelope from, forwarded by, original from, subject, message id, raw file (`attachments`, owner type `inbound_email`), sender check, status (`received`, `read`, `ignored`, `failed`), reason | Evidence for every payment |
| `payment_events` | inbound email, source (`billcom`, `bank`, `stripe`, `paypal`, `other`), event (`initiated`, `received`, `failed`, `refunded`), amount, currency, payer name, reference, occurred on, read by (`rules`, `model`), confidence, notice | One fact read from one email |
| `payment_notices` | business, customer, amount, currency, home amount, received on, status (`pending`, `received`, `reversed`), match status (`unmatched`, `proposed`, `matched`, `dismissed`), receipt, proposal, best guesses, note | One real movement of money, grouped from events |
| `close_periods` | business, from, to, status (`open`, `in_review`, `closed`), closed at, closed by, mode, totals (jsonb), counted (jsonb: the receipts, invoices and notices the pack counted), CSV (`attachments`, owner type `close`), email | One monthly close |

New columns:

- `businesses.settings` (jsonb, no migration): `timeZone`, `closeDay`, `inboundToken`, `verifiedSenders`, `accountantEmail`.
- `agent_settings` for the new `close` agent: `enabled`, budget, and `auto_rules` (`mode`, `threshold`).
- `customers.payer_names` (`text[]`): payer names learned from approved matches.
- `outbox_emails.attachment_key`, `attachment_name`, `attachment_mime`: any stored file, for the CSV.
- `attachments.owner_type` gains `inbound_email` and `close`.

Invoices need nothing new: `paid`, `credited`, `status` and `due_date` already give paid, balance and overdue.

**Dropped from the draft:** `payment` (it's `payment_notices` before approval and `receipts` after), `payment_allocation` (a `receipt.create` proposal and then a receipt), `close_exception` (an unmatched or flagged notice, or a pending proposal, is the exception), `agent_action_log` (proposals, agent runs, agent steps, activity).

## Success metrics

Proposals to set against a baseline once the first version runs. Most come from tables that exist or are added here.

| Metric | Target | Source |
|---|---|---|
| Time the user spends on a close (median) | Under 5 minutes | First view of the close screen to closed |
| Proposed matches approved without change | 95% or more | `proposals.edits` empty, status `applied` |
| Wrong automatic matches | Under 1% | Auto-applied payments later voided |
| Payments matched within 24 hours of the email | 90% or more | `inbound_emails.received_at` to proposal |
| Businesses with a closed month by the 5th | 80% or more | `close_periods.closed_at` |
| Days from due date to payment, recurring invoices | Lower than before | `receipts.received_on` against `invoices.due_date` |
| Businesses that switch to auto within 3 months | Tracked, no target yet | `agent_settings.auto_rules` |

## First version

One real close for Dasun's recurring client: December 2026, closed in early January 2027, in approve mode only.

In scope:

- [ ] One forwarding address for his business, with his bill.com and bank emails forwarded to it, and the Gmail confirmation shown in the app
- [ ] Reading each email into payment events: bill.com and his bank by our own code, anything else by the model, with a confidence score
- [ ] Grouping bill.com "initiated" and "received" with the bank credit into one notice, across currencies
- [ ] Matching to invoices made by a repeating invoice only, by amount, customer and date, as `receipt.create` proposals; notices already recorded are linked, not proposed
- [ ] **Run close now** and a close screen to approve each match
- [ ] A summary email with billed, received, still owed, the payment list and a CSV
- [ ] The auto setting shown but switched off

Left for later: auto mode, sending reminders from the close (the Chaser's drafts are listed), splits, overpayments as credits, fees, the MTD quarterly view in the pack, the accountant email copy, and the PDF.

**Test it twice.** First, replay the last 6 to 12 months of his bill.com and bank emails (exported as `.eml` or `.mbox`) through the same pipeline into a copy of his books, and check every match against what he knows was paid. This also tests catching up a backlog. Then run the live December close.

It passes when every payment in the test period matches the right invoice, the close takes him under 5 minutes, and he would send the summary to an accountant as it stands.

## Open questions

The first two decide how well matching works.

1. **What do the bank emails contain?** If they show only "credit of X" with no payer or reference, matching rests on amount and timing, and two customers paying the same rent could be confused. If they're thin, an uploaded bank statement is the better second source, and it already exists.
2. **Which currencies are involved for the test client?** If bill.com pays in USD and the bank credits LKR or GBP, grouping needs the rate tolerance described above. A sample of each email settles it.
3. **Should a close happen by itself?** For example in auto mode close after 3 days with exceptions carried forward, and in approve mode remind instead.
4. **How is it priced?** In the plan, or in a paid tier. Model cost per email is small if known senders are read by code.
5. **HMRC route:** become recognised MTD software, or export to bridging software. Not needed for the first version.
6. **How long are raw emails kept?** After a set period they could be cut down to the payment events and a hash. The business's existing purge after closing still deletes them.
7. **Inbound provider:** Postmark inbound (the same account as outbound, a webhook with the email parsed to JSON) or the self-hosted Stalwart server the SMTP setting already points at. The plan assumes Postmark.
8. **Rent under Properties:** should UK landlords who record rent as property entries, not invoices, be in scope soon? It's a different matching target.
