import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { close, type CloseSettings } from "@billingease/contracts";
import { attachments, businesses, inboundEmails, users } from "@billingease/db/schema";
import type { Exec } from "@billingease/db";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { enqueue } from "../agents/platform/queue";
import { logActivity, notify } from "../lib/activity";
import type { BizCtx, BusinessRow } from "../lib/context";
import { AppError, badRequest } from "../lib/errors";
import { route } from "../lib/route";
import {
  checkSender, forwardingConfirmation, looksLikeFraud, messageIdOf, sentAtOf, textOf, tokenFor, type PostmarkInbound,
} from "../services/inbound";

/** Read by the inbound reader (step 4 of the close pack plan) once it's registered. */
export const INBOUND_QUEUE = "inbound";

const PENDING_DAYS = 2;
const MAX_TRIES = 5;
const MAX_SENDERS = 10;

type Pending = { email: string; codeHash: string; expiresAt: string; tries: number };
/** What's kept in businesses.settings.close. */
type Stored = {
  verifiedSenders?: string[];
  pendingSenders?: Pending[];
  timeZone?: string;
  closeDay?: number;
  mode?: "approve" | "auto";
  accountantEmail?: string | null;
  forwardingConfirmation?: { code: string | null; link: string | null; receivedAt: string } | null;
};

const stored = (b: BusinessRow): Stored => (b.settings.close ?? {}) as Stored;

/** Where the close day runs when the owner hasn't picked: the country's own zone (the US has several). */
export const DEFAULT_ZONE: Record<string, string | null> = { uk: "Europe/London", lk: "Asia/Colombo", us: null };

const validZone = (z: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: z });
    return z.includes("/") || z === "UTC";
  } catch {
    return false;
  }
};

const codeHash = (businessId: string, email: string, code: string) => createHash("sha256").update(`${businessId}:${email}:${code}`).digest("hex");

/** 15 random bytes as 24 lower-case base32 letters: pay-<token>@<domain>. */
function newInboundToken() {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const bytes = randomBytes(15);
  let bits = 0, value = 0, out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

async function lastEmailAt(ctx: BizCtx) {
  const [r] = await ctx.db.select({ at: inboundEmails.receivedAt }).from(inboundEmails).where(eq(inboundEmails.businessId, ctx.business.id)).orderBy(desc(inboundEmails.receivedAt)).limit(1);
  return r?.at.toISOString() ?? null;
}

async function settingsOut(ctx: BizCtx, b: BusinessRow = ctx.business): Promise<CloseSettings> {
  const s = stored(b);
  const inbound = ctx.config.inbound;
  const now = new Date().toISOString();
  return {
    inboundReady: !!inbound,
    inboundAddress: inbound && b.inboundToken ? `pay-${b.inboundToken}@${inbound.domain}` : null,
    verifiedSenders: s.verifiedSenders ?? [],
    pendingSenders: (s.pendingSenders ?? []).filter((p) => p.expiresAt > now && p.tries < MAX_TRIES).map((p) => p.email),
    timeZone: s.timeZone ?? DEFAULT_ZONE[b.country] ?? null,
    closeDay: s.closeDay ?? 1,
    mode: s.mode ?? "approve",
    accountantEmail: s.accountantEmail ?? null,
    forwardingConfirmation: s.forwardingConfirmation ?? null,
    lastEmailAt: await lastEmailAt(ctx),
  };
}

/** Writes settings.close, keeping the business's other settings and anything not in `patch`. */
async function saveClose(db: Exec, b: BusinessRow, patch: Partial<Stored>, extra: Partial<Pick<BusinessRow, "inboundToken">> = {}) {
  const next = { ...stored(b), ...patch };
  const [row] = await db.update(businesses)
    .set({ settings: sql`jsonb_set(${businesses.settings}, '{close}', ${JSON.stringify(next)}::jsonb, true)`, ...extra, updatedAt: new Date() })
    .where(eq(businesses.id, b.id)).returning();
  return row;
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Postmark sends the webhook URL's user and password as basic auth: postmark:<secret>. */
function webhookAuthorised(req: FastifyRequest, secret: string) {
  const h = req.headers.authorization ?? "";
  if (!h.startsWith("Basic ")) return false;
  return safeEqual(Buffer.from(h.slice(6), "base64").toString("utf8"), `postmark:${secret}`);
}

/** The first time an address we don't trust forwards something, the owner hears about it. */
async function firstFromUnverified(db: Exec, businessId: string, forwardedBy: string | null) {
  const [seen] = await db.select({ id: inboundEmails.id }).from(inboundEmails)
    .where(and(eq(inboundEmails.businessId, businessId), forwardedBy ? eq(inboundEmails.forwardedBy, forwardedBy) : isNull(inboundEmails.forwardedBy), eq(inboundEmails.senderCheck, "unverified"))).limit(1);
  return !seen;
}

/**
 * Payment emails forwarded to the business's address, and the close settings. The webhook is
 * outside the business-scoped routes: Postmark calls it (through the web app, which adds the
 * internal key), and the business comes from the address the email was sent to.
 */
export async function closeRoutes(app: FastifyInstance) {
  app.post("/inbound/postmark", { bodyLimit: 40 * 1024 * 1024 }, async (req, reply) => {
    const { db, config, services } = app.be;
    const key = config.internalKey;
    if (key && (typeof req.headers["x-internal-key"] !== "string" || !safeEqual(req.headers["x-internal-key"], key))) throw new AppError(401, "unauthorised", "Call BillingEase's public address, not the API directly.");
    if (!config.inbound) throw new AppError(404, "not_found", "Inbound email isn't set up here.");
    if (!webhookAuthorised(req, config.inbound.webhookSecret)) {
      reply.header("www-authenticate", 'Basic realm="inbound"');
      throw new AppError(401, "unauthorised", "Wrong webhook credentials.");
    }
    const p = (req.body ?? {}) as PostmarkInbound;
    // An address we don't know (or a retired one) is answered 200 so Postmark stops retrying it.
    const token = tokenFor(p, config.inbound.domain);
    if (!token) return { ok: true, kept: false };
    const [b] = await db.select().from(businesses).where(and(eq(businesses.inboundToken, token), isNull(businesses.closedAt)));
    if (!b) return { ok: true, kept: false };

    const messageId = messageIdOf(p);
    if (messageId) {
      const [dup] = await db.select({ id: inboundEmails.id }).from(inboundEmails).where(and(eq(inboundEmails.businessId, b.id), eq(inboundEmails.messageId, messageId)));
      if (dup) return { ok: true, kept: false, duplicate: true };
    }

    const s = stored(b);
    const text = textOf(p);
    const subject = (p.Subject ?? "").slice(0, 500);
    const sender = checkSender(p, text, s.verifiedSenders ?? []);
    const confirmation = forwardingConfirmation(p, text);
    const fraud = !confirmation && looksLikeFraud(subject, text);
    const [status, reason] = confirmation ? ["ignored", "forwarding_confirmation"] as const : fraud ? ["ignored", "possible_fraud"] as const : ["received", null] as const;

    // The evidence: the whole message as it arrived, else Postmark's JSON of it.
    const raw = p.RawEmail ? Buffer.from(p.RawEmail, "utf8") : Buffer.from(JSON.stringify({ ...p, Attachments: undefined }), "utf8");
    const ext = p.RawEmail ? ".eml" : ".json";
    const storageKey = await services.storage.put(b.id, raw, ext);

    const row = await db.transaction(async (tx) => {
      const id = crypto.randomUUID();
      const firstUnverified = sender.check === "unverified" && await firstFromUnverified(tx, b.id, sender.forwardedBy);
      const [a] = await tx.insert(attachments).values({
        businessId: b.id, ownerType: "inbound_email", ownerId: id, storageKey, filename: `email${ext}`,
        mime: p.RawEmail ? "message/rfc822" : "application/json", size: raw.length,
      }).returning();
      const inserted = await tx.insert(inboundEmails).values({
        id, businessId: b.id, messageId, forwardedBy: sender.forwardedBy, originalFrom: sender.originalFrom, subject, sentAt: sentAtOf(p), bodyText: text,
        attachmentId: a.id, senderCheck: sender.check, senderNote: sender.note, status, reason,
      }).onConflictDoNothing().returning();
      if (!inserted.length) return null;
      const link = "/app/settings/close";
      if (confirmation) {
        await saveClose(tx, b, { forwardingConfirmation: { ...confirmation, receivedAt: new Date().toISOString() } });
        await notify(tx, b.id, "Confirm forwarding in Gmail", {
          body: confirmation.code ? `Gmail sent a confirmation code for your payment email address: ${confirmation.code}. Enter it in Gmail's forwarding settings to start forwarding.` : "Gmail sent a confirmation for your payment email address. Open the close settings to finish turning forwarding on.",
          link,
        });
      } else if (fraud) {
        await notify(tx, b.id, "Possible fraud in a forwarded email", { body: `“${subject || "(no subject)"}” asks to change bank or payment details. BillingEase won't act on it. Check with the sender by phone, using a number you already have.`, link });
      } else if (firstUnverified) {
        await notify(tx, b.id, "A payment email came from an address you haven't verified", { body: `${sender.note} It's kept, but won't be matched to invoices until you verify the address.`, link });
      }
      await logActivity(tx, b.id, `Payment email received: ${subject || "(no subject)"}`, { link });
      return inserted[0];
    });
    if (!row) {
      await services.storage.remove(storageKey).catch(() => undefined);
      return { ok: true, kept: false, duplicate: true };
    }
    if (row.status === "received") await enqueue(db, { queue: INBOUND_QUEUE, businessId: b.id, payload: { inboundEmailId: row.id }, dedupeKey: `inbound:${row.id}` });
    return { ok: true, kept: true };
  });

  route(app, close.settings, async ({ ctx }) => settingsOut(ctx));

  route(app, close.updateSettings, async ({ body, ctx }) => {
    const patch: Partial<Stored> = {};
    if (body.timeZone !== undefined) {
      if (!validZone(body.timeZone)) throw badRequest("Pick a time zone from the list.", { timeZone: "Not a time zone" });
      patch.timeZone = body.timeZone;
    }
    if (body.closeDay !== undefined) patch.closeDay = body.closeDay;
    if (body.mode !== undefined) {
      if (body.mode === "auto") throw new AppError(409, "not_yet", "Closing automatically isn't available yet. Each match waits for you to approve it.", { mode: "Coming later" });
      patch.mode = body.mode;
    }
    if (body.accountantEmail !== undefined) patch.accountantEmail = body.accountantEmail;
    const row = await saveClose(ctx.db, ctx.business, patch);
    await logActivity(ctx.db, row.id, "Monthly close settings changed", { actorId: ctx.user.id, link: "/app/settings/close" });
    return settingsOut(ctx, row);
  });

  route(app, close.newInboundAddress, async ({ ctx }) => {
    if (!ctx.config.inbound) throw new AppError(503, "inbound_not_set_up", "Forwarding payment emails isn't set up on this BillingEase yet.");
    const replacing = !!ctx.business.inboundToken;
    const row = await saveClose(ctx.db, ctx.business, {}, { inboundToken: newInboundToken() });
    await logActivity(ctx.db, row.id, replacing ? "New payment email address made; the old one stopped working" : "Payment email address made", { actorId: ctx.user.id, link: "/app/settings/close" });
    return settingsOut(ctx, row);
  });

  route(app, close.addSender, async ({ body, ctx }) => {
    const s = stored(ctx.business);
    const verified = s.verifiedSenders ?? [];
    if (verified.includes(body.email)) return settingsOut(ctx);
    if (verified.length >= MAX_SENDERS) throw badRequest(`You can verify up to ${MAX_SENDERS} addresses. Remove one first.`);
    const [me] = await ctx.db.select({ email: users.email, verifiedAt: users.emailVerifiedAt }).from(users).where(eq(users.id, ctx.user.id));
    if (me && me.email.toLowerCase() === body.email && me.verifiedAt) {
      const row = await saveClose(ctx.db, ctx.business, { verifiedSenders: [...verified, body.email], pendingSenders: (s.pendingSenders ?? []).filter((p) => p.email !== body.email) });
      await logActivity(ctx.db, row.id, `${body.email} can forward payment emails`, { actorId: ctx.user.id, link: "/app/settings/close" });
      return settingsOut(ctx, row);
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const pending: Pending = { email: body.email, codeHash: codeHash(ctx.business.id, body.email, code), expiresAt: new Date(Date.now() + PENDING_DAYS * 86_400_000).toISOString(), tries: 0 };
    const { row, emailId } = await ctx.db.transaction(async (tx) => {
      const row = await saveClose(tx, ctx.business, { pendingSenders: [...(s.pendingSenders ?? []).filter((p) => p.email !== body.email), pending].slice(-MAX_SENDERS) });
      const emailId = await ctx.services.email.queue(tx, {
        businessId: ctx.business.id, to: body.email,
        subject: `Your code for ${ctx.business.name} on BillingEase: ${code}`,
        text: `${ctx.user.name} wants to forward payment emails from this address to ${ctx.business.name}'s books on BillingEase.\n\nYour code is ${code}. It works for ${PENDING_DAYS} days.\n\nIf you didn't expect this, ignore it: nothing is forwarded until the code is entered.`,
      });
      return { row, emailId };
    });
    await ctx.services.email.deliver(ctx.db, [emailId]);
    return settingsOut(ctx, row);
  }, { rateLimit: { max: 10, timeWindow: "1 hour" } });

  route(app, close.verifySender, async ({ body, ctx }) => {
    const s = stored(ctx.business);
    const now = new Date().toISOString();
    const pending = (s.pendingSenders ?? []).find((p) => p.email === body.email && p.expiresAt > now && p.tries < MAX_TRIES);
    if (!pending) throw badRequest("That code has run out. Send a new one.", { code: "Send a new code" });
    if (!safeEqual(pending.codeHash, codeHash(ctx.business.id, body.email, body.code))) {
      await saveClose(ctx.db, ctx.business, { pendingSenders: (s.pendingSenders ?? []).map((p) => (p === pending ? { ...p, tries: p.tries + 1 } : p)) });
      throw badRequest("That code isn't right.", { code: "Wrong code" });
    }
    const verified = [...new Set([...(s.verifiedSenders ?? []), body.email])];
    const row = await saveClose(ctx.db, ctx.business, { verifiedSenders: verified, pendingSenders: (s.pendingSenders ?? []).filter((p) => p.email !== body.email) });
    await logActivity(ctx.db, row.id, `${body.email} can forward payment emails`, { actorId: ctx.user.id, link: "/app/settings/close" });
    return settingsOut(ctx, row);
  }, { rateLimit: { max: 20, timeWindow: "1 hour" } });

  route(app, close.removeSender, async ({ body, ctx }) => {
    const s = stored(ctx.business);
    const row = await saveClose(ctx.db, ctx.business, {
      verifiedSenders: (s.verifiedSenders ?? []).filter((e) => e !== body.email),
      pendingSenders: (s.pendingSenders ?? []).filter((p) => p.email !== body.email),
    });
    await logActivity(ctx.db, row.id, `${body.email} can no longer forward payment emails`, { actorId: ctx.user.id, link: "/app/settings/close" });
    return settingsOut(ctx, row);
  });

  route(app, close.inboundEmails, async ({ ctx }) => {
    const rows = await ctx.db.select().from(inboundEmails).where(eq(inboundEmails.businessId, ctx.business.id)).orderBy(desc(inboundEmails.receivedAt)).limit(100);
    return {
      emails: rows.map((r) => ({
        id: r.id, receivedAt: r.receivedAt.toISOString(), forwardedBy: r.forwardedBy, originalFrom: r.originalFrom, subject: r.subject,
        senderCheck: r.senderCheck, senderNote: r.senderNote, status: r.status, reason: r.reason,
      })),
    };
  });
}
