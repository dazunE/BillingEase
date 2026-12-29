import { close } from "@billingease/contracts";
import type { Metadata } from "next";
import { BizShell } from "@/components/app/BizShell";
import { ago } from "@/components/home/format";
import { Badge, Button } from "@/components/ui";
import { load } from "@/lib/api";
import { requireBusiness } from "@/lib/session";
import { CopyField } from "../apps/CopyField";
import { makeAddress, removeSender } from "./actions";
import { AddSenderForm, CloseSettingsForm, VerifySenderForm } from "./Forms";

export const metadata: Metadata = { title: "Payment emails" };

const H2 = "font-display text-[22px] font-bold tracking-[-0.02em]";
const BOX = "flex flex-col gap-4 rounded-[20px] border border-line bg-white p-5";

const REASON: Record<string, string> = {
  forwarding_confirmation: "Gmail's forwarding confirmation",
  possible_fraud: "Asks to change bank details: possible fraud",
};

export default async function PaymentEmailsPage() {
  const { business } = await requireBusiness();
  if (business.role === "admin") {
    return (
      <BizShell here="business">
        <p className="rounded-3xl border border-dashed border-input p-6 text-sm text-ink2">Payment emails are set up by the owner.</p>
      </BizShell>
    );
  }
  const owner = business.role === "owner";
  const [s, { emails }] = await Promise.all([load(close.settings), load(close.inboundEmails)]);
  const zones = Intl.supportedValuesOf("timeZone");

  return (
    <BizShell here="close">
      <div className="flex w-full max-w-[860px] flex-col gap-6">
        <div className="flex flex-col gap-2">
          <span className="text-sm font-semibold text-muted">Your business</span>
          <h1 className="font-display text-[clamp(30px,4vw,40px)] font-bold tracking-[-0.03em]">Payment emails</h1>
          <p className="text-ink2">
            Forward the emails that say you&apos;ve been paid (bill.com, your bank, Stripe, PayPal) to {business.name}&apos;s own address. Each month BillingEase checks them against your invoices and gets the month ready to close. Nothing is recorded until you approve it.
          </p>
        </div>

        <section aria-labelledby="address-h" className={BOX}>
          <h2 id="address-h" className={H2}>Your forwarding address</h2>
          {!s.inboundReady ? (
            <p className="text-sm text-ink2">Forwarding payment emails isn&apos;t set up on this BillingEase yet.</p>
          ) : s.inboundAddress ? (
            <>
              <CopyField label="Forward payment emails to" value={s.inboundAddress} />
              <div className="flex flex-col gap-1 text-sm text-ink2">
                <p><strong className="text-ink">Gmail:</strong> Settings → Forwarding and POP/IMAP → Add a forwarding address. Gmail sends a confirmation here; it will show on this page. Then make a filter (from: bill.com, your bank&apos;s address…) that forwards to it.</p>
                <p><strong className="text-ink">Outlook:</strong> Settings → Mail → Rules → Add new rule, with “Forward to” this address.</p>
                <p>{s.lastEmailAt ? `Last email arrived ${ago(s.lastEmailAt)}.` : "No emails have arrived yet."}</p>
              </div>
              {owner && (
                <form action={makeAddress}>
                  <Button type="submit" variant="secondary">Make a new address</Button>
                  <span className="ml-3 text-xs text-muted">The old one stops working at once. Use this if it got out.</span>
                </form>
              )}
            </>
          ) : owner ? (
            <form action={makeAddress}><Button type="submit" variant="dark">Make my forwarding address</Button></form>
          ) : (
            <p className="text-sm text-ink2">The owner hasn&apos;t made one yet.</p>
          )}
          {s.forwardingConfirmation && (
            <div role="status" className="flex flex-col gap-1 rounded-2xl bg-due-bg p-4 text-sm">
              <strong>Gmail asked to confirm forwarding {ago(s.forwardingConfirmation.receivedAt)}</strong>
              {s.forwardingConfirmation.code && <span>Confirmation code: <code className="font-mono text-[15px] font-bold">{s.forwardingConfirmation.code}</code></span>}
              {s.forwardingConfirmation.link && <a href={s.forwardingConfirmation.link} target="_blank" rel="noreferrer noopener" className="font-semibold underline underline-offset-4">Confirm in Gmail</a>}
            </div>
          )}
        </section>

        <section aria-labelledby="senders-h" className={BOX}>
          <h2 id="senders-h" className={H2}>Who can forward</h2>
          <p className="text-sm text-ink2">Only emails forwarded from these addresses are matched to invoices. Others are kept here for you to look at.</p>
          {s.verifiedSenders.length > 0 && (
            <ul className="flex flex-col overflow-hidden rounded-2xl border border-line">
              {s.verifiedSenders.map((e) => (
                <li key={e} className="flex items-center gap-3 border-b border-divider px-4 py-2.5 last:border-0">
                  <span className="min-w-0 flex-1 truncate text-[15px]">{e}</span>
                  <Badge tone="pos">Verified</Badge>
                  {owner && (
                    <form action={removeSender}>
                      <input type="hidden" name="email" value={e} />
                      <Button type="submit" variant="ghost" aria-label={`Remove ${e}`}>Remove</Button>
                    </form>
                  )}
                </li>
              ))}
            </ul>
          )}
          {owner && s.pendingSenders.map((e) => <VerifySenderForm key={e} email={e} />)}
          {owner && <AddSenderForm />}
        </section>

        <section aria-labelledby="close-h" className={BOX}>
          <h2 id="close-h" className={H2}>Monthly close</h2>
          <CloseSettingsForm zones={zones} timeZone={s.timeZone} closeDay={s.closeDay} accountantEmail={s.accountantEmail} owner={owner} />
        </section>

        <section aria-labelledby="inbox-h" className="flex flex-col gap-3">
          <h2 id="inbox-h" className={H2}>Emails received</h2>
          {emails.length === 0 ? (
            <p className="rounded-3xl border border-dashed border-input p-6 text-sm text-ink2">None yet. Forwarded emails show here as they arrive.</p>
          ) : (
            <ul className="flex flex-col overflow-hidden rounded-[20px] border border-line bg-white">
              {emails.map((e) => (
                <li key={e.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-divider px-4 py-3 last:border-0">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-[15px] font-semibold">{e.subject || "(no subject)"}</span>
                    <span className="text-xs text-muted">{[e.originalFrom, e.forwardedBy && e.forwardedBy !== e.originalFrom ? `forwarded by ${e.forwardedBy}` : null, ago(e.receivedAt)].filter(Boolean).join(" · ")}</span>
                    {(e.reason || e.senderCheck === "unverified") && <span className="text-xs text-ink2">{e.reason ? REASON[e.reason] ?? e.reason : e.senderNote}</span>}
                  </div>
                  {e.reason === "possible_fraud" ? <Badge tone="late">Not read</Badge>
                    : e.status === "ignored" ? <Badge>Not a payment</Badge>
                    : e.senderCheck === "unverified" ? <Badge tone="due">Unverified</Badge>
                    : e.status === "read" ? <Badge tone="pos">Read</Badge>
                    : <Badge>Waiting to be read</Badge>}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </BizShell>
  );
}
