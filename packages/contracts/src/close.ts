import { z } from "zod";
import { endpoint } from "./endpoint";

const Email = z.string().trim().toLowerCase().email("Enter an email address").max(254);

/** A business's monthly close settings and its address for forwarded payment emails. */
export const CloseSettings = z.object({
  /** False until this BillingEase has an inbound email domain (INBOUND_DOMAIN). */
  inboundReady: z.boolean(),
  /** pay-<token>@<domain>, or null until the owner makes one. */
  inboundAddress: z.string().nullable(),
  /** Addresses whose forwarded emails are trusted. */
  verifiedSenders: z.array(z.string()),
  /** Waiting for the code emailed to them. */
  pendingSenders: z.array(z.string()),
  /** IANA time zone the close day runs in; null until set (US businesses). */
  timeZone: z.string().nullable(),
  /** Day of the month the previous month closes (1–28). */
  closeDay: z.number().int(),
  mode: z.enum(["approve", "auto"]),
  accountantEmail: z.string().nullable(),
  /** Gmail's forwarding confirmation, when one arrived: the code, and the link if it goes to Google. */
  forwardingConfirmation: z.object({ code: z.string().nullable(), link: z.string().nullable(), receivedAt: z.string() }).nullable(),
  /** The latest forwarded email, to show forwarding is working. */
  lastEmailAt: z.string().nullable(),
});
export type CloseSettings = z.infer<typeof CloseSettings>;

export const InboundEmail = z.object({
  id: z.string(),
  receivedAt: z.string(),
  forwardedBy: z.string().nullable(),
  originalFrom: z.string().nullable(),
  subject: z.string(),
  senderCheck: z.enum(["verified", "unverified"]),
  senderNote: z.string().nullable(),
  status: z.enum(["received", "read", "ignored", "failed"]),
  reason: z.string().nullable(),
});
export type InboundEmail = z.infer<typeof InboundEmail>;

export const close = {
  settings: endpoint({ method: "GET", path: "/close/settings", response: CloseSettings, roles: ["owner", "accountant"] }),
  updateSettings: endpoint({
    method: "PATCH", path: "/close/settings",
    body: z.object({
      timeZone: z.string().trim().max(64).optional(),
      closeDay: z.number().int().min(1, "Pick a day from 1 to 28").max(28, "Pick a day from 1 to 28").optional(),
      /** Auto is shown but not offered yet. */
      mode: z.enum(["approve", "auto"]).optional(),
      accountantEmail: Email.nullable().optional(),
    }),
    response: CloseSettings,
    roles: ["owner"],
  }),
  /** Makes the forwarding address, or a new one in place of the old (which then stops working). */
  newInboundAddress: endpoint({ method: "POST", path: "/close/inbound-address", body: z.object({}), response: CloseSettings, roles: ["owner"] }),
  /** Adds an address that will forward payment emails. Your own verified sign-in email is added at once; others are emailed a code. */
  addSender: endpoint({ method: "POST", path: "/close/senders", body: z.object({ email: Email }), response: CloseSettings, roles: ["owner"] }),
  verifySender: endpoint({
    method: "POST", path: "/close/senders/verify",
    body: z.object({ email: Email, code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code") }),
    response: CloseSettings, roles: ["owner"],
  }),
  removeSender: endpoint({ method: "POST", path: "/close/senders/remove", body: z.object({ email: Email }), response: CloseSettings, roles: ["owner"] }),
  inboundEmails: endpoint({ method: "GET", path: "/inbound-emails", response: z.object({ emails: z.array(InboundEmail) }), roles: ["owner", "accountant"] }),
};

