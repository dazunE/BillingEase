/**
 * Payment emails forwarded to a business's address: who sent them, whether to trust them, and
 * which ones are not payments at all (Gmail's forwarding confirmation, a request to change bank
 * details). Pure: the route stores what this decides.
 *
 * The address's token is what keeps strangers out. The sender check is a second line: an email
 * must come through an address the owner verified, and a known payment company's own signature
 * (DKIM) must not have failed on the way.
 */

/** What Postmark posts for an inbound email (the fields used here). */
export type PostmarkInbound = {
  From?: string;
  FromFull?: { Email?: string; Name?: string };
  To?: string;
  ToFull?: { Email?: string }[];
  CcFull?: { Email?: string }[];
  BccFull?: { Email?: string }[];
  OriginalRecipient?: string;
  Subject?: string;
  MessageID?: string;
  Date?: string;
  TextBody?: string;
  HtmlBody?: string;
  Headers?: { Name?: string; Value?: string }[];
  RawEmail?: string;
};

export const TOKEN_PATTERN = /^[a-z2-7]{24}$/;

/** The token from pay-<token>@<domain> among the email's recipients, if one is ours. */
export function tokenFor(p: PostmarkInbound, domain: string): string | null {
  const candidates = [p.OriginalRecipient, ...(p.ToFull ?? []).map((x) => x.Email), ...(p.CcFull ?? []).map((x) => x.Email), ...(p.BccFull ?? []).map((x) => x.Email), ...(p.To ?? "").split(",")];
  const d = domain.toLowerCase();
  for (const c of candidates) {
    const m = (c ?? "").trim().toLowerCase().match(/<?([^<>\s@]+)@([^<>\s@]+)>?$/);
    if (!m || m[2] !== d) continue;
    // pay-<token>, also with plus addressing (pay-<token>+anything).
    const local = m[1].split("+")[0];
    if (!local.startsWith("pay-")) continue;
    const token = local.slice(4);
    if (TOKEN_PATTERN.test(token)) return token;
  }
  return null;
}

const header = (p: PostmarkInbound, name: string) =>
  (p.Headers ?? []).filter((h) => h.Name?.toLowerCase() === name.toLowerCase()).map((h) => h.Value ?? "");

/** "Acme <billing@acme.com>" → "billing@acme.com", lower case. */
export function emailOf(s: string | null | undefined): string | null {
  const m = (s ?? "").match(/<([^<>\s]+@[^<>\s]+)>/) ?? (s ?? "").match(/([^\s<>",;]+@[^\s<>",;]+)/);
  return m ? m[1].toLowerCase() : null;
}
const domainOf = (email: string | null) => email?.split("@")[1] ?? null;

/**
 * Gmail rewrites the envelope sender of a forwarded email to name+caf_=...@gmail.com, and adds
 * X-Forwarded-For: <who forwarded it> <where to>. Either says who forwarded it. With neither, it
 * was forwarded by hand, so the From is the person who forwarded it.
 */
export function forwarderOf(p: PostmarkInbound): { forwardedBy: string | null; auto: boolean } {
  const xff = header(p, "X-Forwarded-For")[0];
  const fromXff = xff ? emailOf(xff.trim().split(/\s+/)[0]) : null;
  if (fromXff) return { forwardedBy: fromXff, auto: true };
  for (const rp of header(p, "Return-Path")) {
    const m = emailOf(rp)?.match(/^([^+@]+)\+caf_=[^@]*@(gmail\.com|googlemail\.com)$/);
    if (m) return { forwardedBy: `${m[1]}@${m[2]}`, auto: true };
  }
  return { forwardedBy: emailOf(p.FromFull?.Email ?? p.From), auto: false };
}

/** In an email forwarded by hand, the original sender is on the "From:" line of the quoted message. */
function quotedFrom(text: string): string | null {
  const block = text.split(/-{5,}\s*Forwarded message\s*-{5,}|Begin forwarded message:|-{3,}\s*Original Message\s*-{3,}/i)[1];
  if (!block) return null;
  const m = block.match(/^\s*From:\s*(.+)$/im);
  return m ? emailOf(m[1]) : null;
}

/** Senders whose emails say money moved. Their DKIM signature must not have failed. */
export const PAYMENT_SENDERS: Record<string, string> = {
  "bill.com": "bill.com", "hq.bill.com": "bill.com", "stripe.com": "Stripe", "paypal.com": "PayPal", "paypal.co.uk": "PayPal", "intl.paypal.com": "PayPal",
};
const paymentSender = (domain: string | null) => {
  if (!domain) return null;
  const hit = Object.keys(PAYMENT_SENDERS).find((d) => domain === d || domain.endsWith(`.${d}`));
  return hit ? PAYMENT_SENDERS[hit] : null;
};

/**
 * What the receiving servers said about DKIM for a domain: "pass", "fail", or null when no
 * Authentication-Results (Gmail adds ARC-Authentication-Results when it forwards) mention it.
 */
export function dkimFor(p: PostmarkInbound, domain: string): "pass" | "fail" | null {
  const results = [...header(p, "ARC-Authentication-Results"), ...header(p, "Authentication-Results")];
  let seen: "pass" | "fail" | null = null;
  for (const r of results) {
    for (const m of r.matchAll(/dkim=(\w+)[^;]*?header\.(?:d|i)=@?([^\s;]+)/gi)) {
      const d = m[2].toLowerCase();
      if (d !== domain && !domain.endsWith(`.${d}`) && !d.endsWith(`.${domain}`)) continue;
      if (m[1].toLowerCase() === "pass") return "pass";
      seen = "fail";
    }
  }
  return seen;
}

/** Plain text of the email: the text part, or the HTML with its tags taken out. */
export function textOf(p: PostmarkInbound): string {
  const t = p.TextBody?.trim()
    ? p.TextBody
    : (p.HtmlBody ?? "")
      .replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
      .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n");
  return t.trim().slice(0, 200_000);
}

/** Gmail's "confirm forwarding" email: the code, and its link when it goes to Google. */
export function forwardingConfirmation(p: PostmarkInbound, text: string): { code: string | null; link: string | null } | null {
  const from = emailOf(p.FromFull?.Email ?? p.From);
  if (from !== "forwarding-noreply@google.com") return null;
  const code = text.match(/confirmation code:?\s*(\d{6,12})/i)?.[1] ?? null;
  const link = text.match(/https:\/\/(?:mail-settings\.google\.com|mail\.google\.com)\/[^\s<>"')]+/i)?.[0] ?? null;
  return { code, link };
}

/**
 * An email asking to send money somewhere new: the commonest invoice fraud. Never read for
 * payments; the owner is told instead.
 */
export function looksLikeFraud(subject: string, text: string): boolean {
  const s = `${subject}\n${text}`.replace(/\s+/g, " ");
  // Bank or remittance details that changed. Not "update your payment details": platforms' footers say that.
  const changed = /\b(chang(e|ed|es|ing)|updat(e|ed|ing)|new)\b[^.?!]{0,40}\b(bank(ing)?|remittance|wire)\s+(account\s+)?(details|information|info|instructions)\b/i;
  const changedAfter = /\b(bank(ing)?|remittance|wire)\s+(account\s+)?(details|information|info|instructions)\b[^.?!]{0,30}\b(have|has)\s+(changed|been\s+updated)\b/i;
  const newAccount = /\b(pay|send|remit|transfer)\b[^.?!]{0,30}\b(to|into)\b[^.?!]{0,15}\bnew\b[^.?!]{0,15}\b(account|bank)\b/i;
  return changed.test(s) || changedAfter.test(s) || newAccount.test(s);
}

export type SenderResult = {
  forwardedBy: string | null;
  originalFrom: string | null;
  check: "verified" | "unverified";
  note: string;
};

/** Who forwarded it and who wrote it, and whether to trust it. */
export function checkSender(p: PostmarkInbound, text: string, verified: string[]): SenderResult {
  const { forwardedBy, auto } = forwarderOf(p);
  const from = emailOf(p.FromFull?.Email ?? p.From);
  const originalFrom = auto ? from : quotedFrom(text) ?? from;
  const list = verified.map((v) => v.toLowerCase());
  if (!forwardedBy || !list.includes(forwardedBy)) {
    return { forwardedBy, originalFrom, check: "unverified", note: forwardedBy ? `Forwarded by ${forwardedBy}, which isn't on your list of verified addresses.` : "Couldn't tell who forwarded it." };
  }
  const company = paymentSender(domainOf(originalFrom));
  if (company && auto) {
    const dkim = dkimFor(p, domainOf(originalFrom)!);
    if (dkim === "fail") return { forwardedBy, originalFrom, check: "unverified", note: `Says it's from ${company}, but ${company}'s signature on it didn't check out.` };
    return { forwardedBy, originalFrom, check: "verified", note: dkim === "pass" ? `From ${company}, signature checked, forwarded by ${forwardedBy}.` : `From ${company}, forwarded by ${forwardedBy}. Its signature couldn't be checked.` };
  }
  return { forwardedBy, originalFrom, check: "verified", note: `Forwarded by ${forwardedBy}.` };
}

/** The Date header as a timestamp, when it can be read. */
export function sentAtOf(p: PostmarkInbound): Date | null {
  const d = p.Date ? new Date(p.Date) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

/**
 * The email's own Message-ID header, without its angle brackets: the same email forwarded twice
 * has the same one. Postmark's MessageID (its own id for this delivery) is the fallback.
 */
export function messageIdOf(p: PostmarkInbound): string | null {
  const id = (header(p, "Message-ID")[0] ?? p.MessageID ?? "").trim().replace(/^<|>$/g, "");
  return id ? id.slice(0, 500) : null;
}
