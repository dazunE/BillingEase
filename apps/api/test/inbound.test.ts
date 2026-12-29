import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { attachments, businesses, inboundEmails, jobs, notifications, outboxEmails } from "@billingease/db/schema";
import { and, eq } from "drizzle-orm";
import { checkSender, dkimFor, forwarderOf, forwardingConfirmation, looksLikeFraud, messageIdOf, textOf, tokenFor, type PostmarkInbound } from "../src/services/inbound";
import { as, signUpWithBusiness, testApp } from "./helpers";

const DOMAIN = "in.billingease.test";
const SECRET = "s3cret-webhook";
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

/** A bill.com "payment received" email, auto-forwarded by Gmail from owner@example.com. */
function billcom(to: string, o: { messageId?: string; forwarder?: string; dkim?: "pass" | "fail" | null; subject?: string; text?: string } = {}): PostmarkInbound {
  const forwarder = o.forwarder ?? "dasun@gmail.com";
  const headers = [
    { Name: "Return-Path", Value: `<${forwarder.split("@")[0]}+caf_=${to.replace("@", "=")}@gmail.com>` },
    { Name: "X-Forwarded-For", Value: `${forwarder} ${to}` },
    { Name: "X-Forwarded-To", Value: to },
    { Name: "Message-ID", Value: `<${o.messageId ?? "pay-1@hq.bill.com"}>` },
  ];
  if (o.dkim !== null) headers.push({ Name: "ARC-Authentication-Results", Value: `i=1; mx.google.com; dkim=${o.dkim ?? "pass"} header.i=@hq.bill.com header.s=s1 header.b=abc; spf=pass` });
  return {
    From: "Bill.com <no-reply@hq.bill.com>", FromFull: { Email: "no-reply@hq.bill.com", Name: "Bill.com" },
    To: forwarder, ToFull: [{ Email: forwarder }], OriginalRecipient: to,
    Subject: o.subject ?? "You've been paid: Acme Corp sent $1,200.00", MessageID: "postmark-uuid-1", Date: "Thu, 3 Dec 2026 09:12:00 +0000",
    TextBody: o.text ?? "Acme Corp sent you a payment of $1,200.00 for invoice SDS-0042.\nIt should arrive in 2-3 business days.",
    Headers: headers,
    RawEmail: "From: Bill.com <no-reply@hq.bill.com>\r\nSubject: You've been paid\r\n\r\nAcme Corp sent you a payment of $1,200.00",
  };
}

describe("reading forwarded emails", () => {
  const to = `pay-${"a".repeat(24)}@${DOMAIN}`;

  it("finds the business's token among the recipients, whatever the case or plus part", () => {
    expect(tokenFor({ OriginalRecipient: to }, DOMAIN)).toBe("a".repeat(24));
    expect(tokenFor({ To: `Someone <PAY-${"a".repeat(24)}+x@IN.BILLINGEASE.TEST>` }, DOMAIN)).toBe("a".repeat(24));
    expect(tokenFor({ OriginalRecipient: `pay-${"a".repeat(24)}@elsewhere.test` }, DOMAIN)).toBeNull();
    expect(tokenFor({ OriginalRecipient: `pay-short@${DOMAIN}` }, DOMAIN)).toBeNull();
  });

  it("knows who forwarded it, from Gmail's headers or, forwarded by hand, the From", () => {
    expect(forwarderOf(billcom(to))).toEqual({ forwardedBy: "dasun@gmail.com", auto: true });
    const byReturnPath = billcom(to);
    byReturnPath.Headers = byReturnPath.Headers!.filter((h) => h.Name !== "X-Forwarded-For");
    expect(forwarderOf(byReturnPath)).toEqual({ forwardedBy: "dasun@gmail.com", auto: true });
    expect(forwarderOf({ From: "Dasun <dasun@example.com>" })).toEqual({ forwardedBy: "dasun@example.com", auto: false });
  });

  it("trusts a verified forwarder, and checks a payment company's signature when it can", () => {
    expect(checkSender(billcom(to), "", ["dasun@gmail.com"])).toMatchObject({ check: "verified", originalFrom: "no-reply@hq.bill.com", note: "From bill.com, signature checked, forwarded by dasun@gmail.com." });
    expect(checkSender(billcom(to, { dkim: null }), "", ["dasun@gmail.com"])).toMatchObject({ check: "verified", note: expect.stringContaining("couldn't be checked") });
    expect(checkSender(billcom(to, { dkim: "fail" }), "", ["dasun@gmail.com"])).toMatchObject({ check: "unverified", note: expect.stringContaining("didn't check out") });
    expect(checkSender(billcom(to), "", ["someone@else.com"])).toMatchObject({ check: "unverified", forwardedBy: "dasun@gmail.com" });
    expect(dkimFor(billcom(to), "hq.bill.com")).toBe("pass");
  });

  it("finds the original sender of an email forwarded by hand", () => {
    const text = "FYI\n\n---------- Forwarded message ---------\nFrom: Bill.com <no-reply@hq.bill.com>\nDate: Thu, Dec 3\nSubject: You've been paid";
    expect(checkSender({ From: "dasun@example.com", TextBody: text }, text, ["dasun@example.com"])).toMatchObject({ check: "verified", forwardedBy: "dasun@example.com", originalFrom: "no-reply@hq.bill.com" });
  });

  it("reads HTML-only emails as text, and the Message-ID header before Postmark's own id", () => {
    expect(textOf({ HtmlBody: "<style>p{}</style><p>Paid &amp; done</p><p>$1,200.00</p>" })).toBe("Paid & done\n $1,200.00");
    expect(messageIdOf(billcom(to, { messageId: "x@y" }))).toBe("x@y");
    expect(messageIdOf({ MessageID: "pm-1" })).toBe("pm-1");
  });

  it("spots Gmail's forwarding confirmation, keeping only a link that goes to Google", () => {
    const text = "Confirmation code: 812345678\n\nTo allow forwarding, click https://mail-settings.google.com/mail/vf-abc123 . Not you? https://evil.example/x";
    expect(forwardingConfirmation({ From: "Gmail Team <forwarding-noreply@google.com>" }, text)).toEqual({ code: "812345678", link: "https://mail-settings.google.com/mail/vf-abc123" });
    expect(forwardingConfirmation({ From: "forwarding-noreply@google.com" }, "Click https://evil.example/confirm")).toEqual({ code: null, link: null });
    expect(forwardingConfirmation({ From: "no-reply@hq.bill.com" }, text)).toBeNull();
  });

  it("flags requests to change bank details, not ordinary payment emails", () => {
    expect(looksLikeFraud("Important: updated bank details", "Please note our banking details have changed.")).toBe(true);
    expect(looksLikeFraud("Invoice", "From now on please pay into our new account at Sampath Bank.")).toBe(true);
    expect(looksLikeFraud("Change of bank details", "Please note our bank account details have changed.")).toBe(true);
    expect(looksLikeFraud("You've been paid", "Acme Corp sent you a payment of $1,200.00. To update your payment details or account information, sign in to Bill.com.")).toBe(false);
    expect(looksLikeFraud("Payment received", "We received your payment of LKR 150,000.00. Thank you.")).toBe(false);
  });
});

describe("the payment email address", () => {
  let t: Awaited<ReturnType<typeof testApp>>;
  let owner: Awaited<ReturnType<typeof signUpWithBusiness>>;
  let address: string;

  const post = (payload: unknown, auth = basic("postmark", SECRET)) =>
    t.app.inject({ method: "POST", url: "/inbound/postmark", payload: payload as object, headers: { authorization: auth } });

  beforeAll(async () => {
    t = await testApp();
    t.app.be.config.inbound = { domain: DOMAIN, webhookSecret: SECRET };
    owner = await signUpWithBusiness(t.app, "lk");
  });
  afterAll(() => t.close());

  it("isn't offered until the owner makes one, and is pay-<24 letters>@ the domain", async () => {
    const s = await owner.api.get("/close/settings");
    expect(s.body).toMatchObject({ inboundReady: true, inboundAddress: null, verifiedSenders: [], timeZone: "Asia/Colombo", closeDay: 1, mode: "approve" });
    const made = await owner.api.post("/close/inbound-address");
    expect(made.status).toBe(200);
    address = made.body.inboundAddress;
    expect(address).toMatch(new RegExp(`^pay-[a-z2-7]{24}@${DOMAIN.replace(/\./g, "\\.")}$`));
  });

  it("keeps the close settings out of the business's own settings, and out of reach of PATCH /business", async () => {
    await owner.api.post("/close/senders", { email: "dasun@gmail.com" });
    const b = await owner.api.patch("/business", { settings: { close: { verifiedSenders: ["evil@example.com"] }, whatsapp: true } });
    expect(b.status).toBe(200);
    expect(b.body.settings).toEqual({ whatsapp: true });
    expect(JSON.stringify(b.body)).not.toContain("inbound");
    const s = await owner.api.get("/close/settings");
    expect(s.body.verifiedSenders).toEqual([]);
    expect(s.body.pendingSenders).toEqual(["dasun@gmail.com"]);
  });

  it("verifies a forwarding address with the code emailed to it", async () => {
    const [mail] = await t.db.select().from(outboxEmails).where(eq(outboxEmails.toEmail, "dasun@gmail.com"));
    const code = mail.subject.match(/(\d{6})$/)![1];
    const wrong = await owner.api.post("/close/senders/verify", { email: "dasun@gmail.com", code: code === "000000" ? "111111" : "000000" });
    expect(wrong.status).toBe(400);
    const ok = await owner.api.post("/close/senders/verify", { email: "Dasun@Gmail.com", code });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ verifiedSenders: ["dasun@gmail.com"], pendingSenders: [] });
  });

  it("refuses a webhook call without the secret", async () => {
    expect((await post(billcom(address))).statusCode).toBe(200);
    expect((await post(billcom(address, { messageId: "other" }), basic("postmark", "wrong"))).statusCode).toBe(401);
    expect((await t.app.inject({ method: "POST", url: "/inbound/postmark", payload: billcom(address) as object })).statusCode).toBe(401);
  });

  it("keeps a verified payment email with its raw message, and queues it to be read", async () => {
    const [e] = await t.db.select().from(inboundEmails).where(eq(inboundEmails.businessId, owner.business.id));
    expect(e).toMatchObject({
      messageId: "pay-1@hq.bill.com", forwardedBy: "dasun@gmail.com", originalFrom: "no-reply@hq.bill.com", senderCheck: "verified", status: "received", reason: null,
      subject: "You've been paid: Acme Corp sent $1,200.00",
    });
    expect(e.bodyText).toContain("$1,200.00");
    const [a] = await t.db.select().from(attachments).where(eq(attachments.id, e.attachmentId!));
    expect(a).toMatchObject({ ownerType: "inbound_email", ownerId: e.id, mime: "message/rfc822", filename: "email.eml" });
    expect(Buffer.from(await t.app.be.services.storage.get(a.storageKey)).toString()).toContain("Acme Corp sent you a payment");
    const queued = await t.db.select().from(jobs).where(and(eq(jobs.queue, "inbound"), eq(jobs.businessId, owner.business.id)));
    expect(queued.map((j) => j.payload)).toEqual([{ inboundEmailId: e.id }]);
  });

  it("keeps an email forwarded twice once", async () => {
    const res = await post(billcom(address));
    expect(res.json()).toMatchObject({ kept: false, duplicate: true });
    expect(await t.db.select().from(inboundEmails).where(eq(inboundEmails.businessId, owner.business.id))).toHaveLength(1);
  });

  it("answers 200 and keeps nothing for an address that isn't anyone's, or was replaced", async () => {
    const stranger = await post(billcom(`pay-${"b".repeat(24)}@${DOMAIN}`, { messageId: "s1" }));
    expect(stranger.statusCode).toBe(200);
    expect(stranger.json()).toMatchObject({ kept: false });
    const old = address;
    address = (await owner.api.post("/close/inbound-address")).body.inboundAddress;
    expect(address).not.toBe(old);
    expect((await post(billcom(old, { messageId: "s2" }))).json()).toMatchObject({ kept: false });
    expect((await post(billcom(address, { messageId: "s3" }))).json()).toMatchObject({ kept: true });
  });

  it("keeps an email from an unverified forwarder, tells the owner once, and still queues it", async () => {
    await post(billcom(address, { messageId: "u1", forwarder: "stranger@gmail.com" }));
    await post(billcom(address, { messageId: "u2", forwarder: "stranger@gmail.com" }));
    const rows = await t.db.select().from(inboundEmails).where(and(eq(inboundEmails.businessId, owner.business.id), eq(inboundEmails.forwardedBy, "stranger@gmail.com")));
    expect(rows.map((r) => r.senderCheck)).toEqual(["unverified", "unverified"]);
    const told = await t.db.select().from(notifications).where(and(eq(notifications.businessId, owner.business.id), eq(notifications.title, "A payment email came from an address you haven't verified")));
    expect(told).toHaveLength(1);
  });

  it("shows Gmail's forwarding confirmation to the owner instead of reading it", async () => {
    await post({
      From: "Gmail Team <forwarding-noreply@google.com>", OriginalRecipient: address, Subject: "(#812345678) Gmail Forwarding Confirmation - Receive Mail from dasun@gmail.com",
      TextBody: "dasun@gmail.com has requested to automatically forward mail to your email address.\nConfirmation code: 812345678\nhttps://mail-settings.google.com/mail/vf-%5Babc%5D", Headers: [{ Name: "Message-ID", Value: "<fwd-1@google.com>" }],
    });
    const s = await owner.api.get("/close/settings");
    expect(s.body.forwardingConfirmation).toMatchObject({ code: "812345678", link: "https://mail-settings.google.com/mail/vf-%5Babc%5D" });
    const [e] = await t.db.select().from(inboundEmails).where(eq(inboundEmails.messageId, "fwd-1@google.com"));
    expect(e).toMatchObject({ status: "ignored", reason: "forwarding_confirmation" });
    expect(await t.db.select().from(jobs).where(eq(jobs.dedupeKey, `inbound:${e.id}`))).toEqual([]);
  });

  it("flags a request to change bank details as possible fraud and doesn't read it", async () => {
    await post(billcom(address, { messageId: "f1", subject: "Change of bank details", text: "Please note our bank account details have changed. Send future payments to the new account below." }));
    const [e] = await t.db.select().from(inboundEmails).where(eq(inboundEmails.messageId, "f1"));
    expect(e).toMatchObject({ status: "ignored", reason: "possible_fraud" });
    const [n] = await t.db.select().from(notifications).where(eq(notifications.title, "Possible fraud in a forwarded email"));
    expect(n.body).toContain("Change of bank details");
  });

  it("lists forwarded emails for the owner and the accountant, newest first", async () => {
    const list = await owner.api.get("/inbound-emails");
    expect(list.status).toBe(200);
    expect(list.body.emails[0]).toMatchObject({ subject: "Change of bank details", reason: "possible_fraud" });
    expect(list.body.emails.every((e: { senderCheck: string }) => ["verified", "unverified"].includes(e.senderCheck))).toBe(true);
    const s = await owner.api.get("/close/settings");
    expect(s.body.lastEmailAt).toBeTruthy();
  });

  it("checks the settings it's given", async () => {
    expect((await owner.api.patch("/close/settings", { timeZone: "Mars/Olympus" })).status).toBe(400);
    expect((await owner.api.patch("/close/settings", { closeDay: 31 })).status).toBe(400);
    expect((await owner.api.patch("/close/settings", { mode: "auto" })).status).toBe(409);
    const ok = await owner.api.patch("/close/settings", { timeZone: "Europe/London", closeDay: 3, accountantEmail: "Books@Example.com" });
    expect(ok.body).toMatchObject({ timeZone: "Europe/London", closeDay: 3, accountantEmail: "books@example.com", verifiedSenders: ["dasun@gmail.com"] });
    const removed = await owner.api.post("/close/senders/remove", { email: "dasun@gmail.com" });
    expect(removed.body.verifiedSenders).toEqual([]);
  });

  it("keeps the address away from other businesses", async () => {
    const other = await signUpWithBusiness(t.app, "uk");
    const s = await other.api.get("/close/settings");
    expect(s.body).toMatchObject({ inboundAddress: null, timeZone: "Europe/London" });
    expect((await other.api.get("/inbound-emails")).body.emails).toEqual([]);
    const [row] = await t.db.select({ token: businesses.inboundToken }).from(businesses).where(eq(businesses.id, other.business.id));
    expect(row.token).toBeNull();
    expect((await as(t.app).get("/close/settings")).status).toBe(401);
  });
});

describe("without an inbound domain", () => {
  it("says forwarding isn't set up, and the webhook isn't there", async () => {
    const t = await testApp();
    const owner = await signUpWithBusiness(t.app, "uk");
    expect((await owner.api.get("/close/settings")).body).toMatchObject({ inboundReady: false, inboundAddress: null });
    expect((await owner.api.post("/close/inbound-address")).status).toBe(503);
    expect((await t.app.inject({ method: "POST", url: "/inbound/postmark", payload: {} })).statusCode).toBe(404);
    await t.close();
  });
});
