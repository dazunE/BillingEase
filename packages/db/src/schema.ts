import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// Money is always whole minor units (pence, cents) in a bigint, never a float.
const money = (name: string) => bigint(name, { mode: "number" });
const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();
/**
 * An exchange rate: units of the home currency per unit of the document's currency, exact to 10
 * decimal places. Read back as a string ("0.7912000000"), never a float.
 */
const fxRate = (name = "fx_rate") => numeric(name, { precision: 22, scale: 10 });
/**
 * What a document is written in, and the same amounts in the business's home currency for the
 * books. For a document in the home currency the rate is 1 and the home amounts are the same.
 */
const homeMoney = (name: string) => money(name).notNull().default(0);
const businessId = () => uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" });
/** Cheque details, kept for Sri Lanka (and UK cheques). */
const cheque = {
  chequeNumber: text("cheque_number"),
  chequeDate: date("cheque_date"),
  chequeBank: text("cheque_bank"),
};

// ---------------------------------------------------------------------------
// People and businesses

export const users = pgTable("users", {
  id: id(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  // Null for someone who has only ever signed in with Google.
  passwordHash: text("password_hash"),
  emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
  // Two-step sign-in with an authenticator app: the shared secret (base32), set while setting
  // up, and when it was turned on. Off when totpEnabledAt is null.
  totpSecret: text("totp_secret"),
  totpEnabledAt: timestamp("totp_enabled_at", { withTimezone: true }),
  // The last 30-second step a code was accepted for, so one code can't be used twice.
  totpLastStep: integer("totp_last_step"),
  createdAt: createdAt(),
});

/** One-time backup codes for two-step sign-in (sha256 of each code). */
export const backupCodes = pgTable(
  "backup_codes",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    hash: text("hash").notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("backup_codes_user").on(t.userId)],
);

/**
 * A password (or Google) that was right, waiting for the second step. The raw ticket goes to
 * the browser; only its hash is kept. Short-lived, and a few wrong codes end it.
 */
export const signInChallenges = pgTable("sign_in_challenges", {
  id: text("id").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  method: text("method").$type<"password" | "google" | "reset">().notNull(),
  attempts: integer("attempts").notNull().default(0),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/** Every sign-in and failed attempt on a known account, for Security and data → Recent sign-ins. */
export const signIns = pgTable(
  "sign_ins",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    userAgent: text("user_agent"),
    // password, google, password+code, google+code, password+backup, google+backup, reset
    method: text("method").notNull(),
    ok: boolean("ok").notNull(),
    // Why it failed: wrong_password, wrong_code.
    reason: text("reason"),
  },
  (t) => [index("sign_ins_user_at").on(t.userId, t.at)],
);

export const sessions = pgTable(
  "sessions",
  {
    // sha256 of the token; the raw token never touches the database
    id: text("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
    // When this session last made a request (updated at most every few minutes), for Security and data.
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  },
  (t) => [index("sessions_user").on(t.userId)],
);

/**
 * Other ways a person signs in (Google today). `subject` is the provider's stable id for the
 * person (Google's `sub`), never the email, which can change.
 */
export const userIdentities = pgTable(
  "user_identities",
  {
    provider: text("provider").$type<"google">().notNull(),
    subject: text("subject").notNull(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.subject] }),
    // One Google account per person.
    uniqueIndex("user_identities_user_provider").on(t.userId, t.provider),
    check("user_identities_provider", sql`${t.provider} in ('google')`),
  ],
);

export const passwordResets = pgTable("password_resets", {
  id: text("id").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

export const COUNTRIES = ["uk", "lk", "us"] as const;
export const BUSINESS_KINDS = ["sole_trader", "landlord", "both", "sole_proprietor", "partnership"] as const;

export const businesses = pgTable(
  "businesses",
  {
    id: id(),
    // Fixed at sign-up: a business in another country is a new business.
    country: text("country").$type<(typeof COUNTRIES)[number]>().notNull(),
    currency: text("currency").$type<"GBP" | "LKR" | "USD">().notNull(),
    name: text("name").notNull(),
    legalName: text("legal_name"),
    kind: text("kind").$type<(typeof BUSINESS_KINDS)[number]>().notNull(),
    ownerName: text("owner_name").notNull(),
    email: text("email"),
    phone: text("phone"),
    addressLine1: text("address_line1"),
    addressLine2: text("address_line2"),
    town: text("town"),
    region: text("region"),
    postcode: text("postcode"),
    // UTR in the UK, TIN in Sri Lanka, EIN in the US
    taxId: text("tax_id"),
    vatRegistered: boolean("vat_registered").notNull().default(false),
    vatNumber: text("vat_number"),
    ssclRegistered: boolean("sscl_registered").notNull().default(false),
    basis: text("basis").$type<"cash" | "accrual">().notNull(),
    quarterType: text("quarter_type").$type<"standard" | "calendar">().notNull().default("standard"),
    invoicePrefix: text("invoice_prefix").notNull().default("INV-"),
    nextInvoiceNo: integer("next_invoice_no").notNull().default(1),
    nextQuoteNo: integer("next_quote_no").notNull().default(1),
    nextCreditNo: integer("next_credit_no").notNull().default(1),
    termsDays: integer("terms_days").notNull(),
    invoiceNote: text("invoice_note"),
    // Bank details printed on invoices so customers can pay by transfer.
    paymentDetails: text("payment_details"),
    accent: text("accent").notNull().default("#7A5AF8"),
    // How invoices, quotes and credit notes look: the layout, the typeface, a line printed at the
    // foot of every page, and the business's own logo (PNG or JPEG, kept in file storage).
    template: text("template").$type<"classic" | "modern" | "minimal">().notNull().default("classic"),
    font: text("font").$type<"sans" | "serif" | "mono">().notNull().default("sans"),
    footer: text("footer"),
    logoKey: text("logo_key"),
    logoMime: text("logo_mime"),
    // The logo's height on documents, in points on the PDF (CSS px on the preview).
    logoSize: integer("logo_size").notNull().default(48),
    // A VAT-registered business can title its invoices "VAT invoice" / "Tax Invoice" (tax) or plain "Invoice".
    titleStyle: text("title_style").$type<"tax" | "plain">().notNull().default("tax"),
    // Optional settings that don't need their own column (WhatsApp reminders, invoice language, ...).
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
    // The secret part of the business's address for forwarded payment emails (pay-<token>@...).
    // Its own column, not a setting, so it is unique and only the close settings can change it.
    inboundToken: text("inbound_token").unique(),
    // Closed by the owner: read-only and exportable until purgeAfter, then everything is deleted.
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closedBy: uuid("closed_by").references(() => users.id, { onDelete: "set null" }),
    purgeAfter: timestamp("purge_after", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("businesses_country", sql`${t.country} in ('uk','lk','us')`),
    check("businesses_currency", sql`(${t.country} = 'uk' and ${t.currency} = 'GBP') or (${t.country} = 'lk' and ${t.currency} = 'LKR') or (${t.country} = 'us' and ${t.currency} = 'USD')`),
    check("businesses_basis", sql`${t.basis} in ('cash','accrual')`),
    check("businesses_terms", sql`${t.termsDays} between 0 and 365`),
    check("businesses_template", sql`${t.template} in ('classic','modern','minimal')`),
    check("businesses_font", sql`${t.font} in ('sans','serif','mono')`),
    check("businesses_logo_size", sql`${t.logoSize} between 24 and 96`),
    check("businesses_title_style", sql`${t.titleStyle} in ('tax','plain')`),
  ],
);

export const ROLES = ["owner", "accountant", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const memberships = pgTable(
  "memberships",
  {
    businessId: businessId(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    role: text("role").$type<Role>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.businessId, t.userId] }),
    index("memberships_user").on(t.userId),
    check("memberships_role", sql`${t.role} in ('owner','accountant','admin')`),
  ],
);

/**
 * An invitation to open a business's books (People and access): the owner invites an accountant
 * or an office admin by email. Only a sha256 of the link's token is kept. Accepting adds a
 * membership for whoever is signed in with that email.
 */
export const invites = pgTable(
  "invites",
  {
    id: id(),
    businessId: businessId(),
    tokenHash: text("token_hash").notNull().unique(),
    email: text("email").notNull(),
    role: text("role").$type<Exclude<Role, "owner">>().notNull(),
    invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    index("invites_business").on(t.businessId),
    check("invites_role", sql`${t.role} in ('accountant','admin')`),
  ],
);

// ---------------------------------------------------------------------------
// Chart of accounts and the ledger

export const accounts = pgTable(
  "accounts",
  {
    id: id(),
    businessId: businessId(),
    code: text("code").notNull(),
    name: text("name").notNull(),
    type: text("type").$type<"asset" | "liability" | "equity" | "income" | "expense">().notNull(),
    // bank | cash | receivable | payable | vat_input | vat_output | sscl | sales | ... (see core/ledger.ts)
    role: text("role"),
    // The country category this expense account is for.
    categoryId: text("category_id"),
    official: text("official"),
    allowable: boolean("allowable"),
    scope: text("scope").$type<"business" | "property">(),
    archived: boolean("archived").notNull().default(false),
  },
  (t) => [
    uniqueIndex("accounts_business_code").on(t.businessId, t.code),
    check("accounts_type", sql`${t.type} in ('asset','liability','equity','income','expense')`),
  ],
);

export const journalEntries = pgTable(
  "journal_entries",
  {
    id: id(),
    businessId: businessId(),
    entryDate: date("entry_date").notNull(),
    memo: text("memo").notNull(),
    // invoice | credit_note | receipt | expense | bill | bill_payment | journal | opening
    sourceType: text("source_type").notNull(),
    sourceId: uuid("source_id"),
    // Corrections never edit an entry: they post its reversal and a new entry.
    reversesEntryId: uuid("reverses_entry_id"),
    reversedAt: timestamp("reversed_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("journal_entries_business_date").on(t.businessId, t.entryDate), index("journal_entries_source").on(t.sourceType, t.sourceId)],
);

export const journalLines = pgTable(
  "journal_lines",
  {
    id: id(),
    entryId: uuid("entry_id").notNull().references(() => journalEntries.id, { onDelete: "cascade" }),
    businessId: businessId(),
    accountId: uuid("account_id").notNull().references(() => accounts.id),
    debit: money("debit").notNull().default(0),
    credit: money("credit").notNull().default(0),
  },
  (t) => [
    index("journal_lines_entry").on(t.entryId),
    index("journal_lines_account").on(t.accountId),
    check("journal_lines_one_side", sql`${t.debit} >= 0 and ${t.credit} >= 0 and ((${t.debit} = 0) <> (${t.credit} = 0))`),
  ],
);

/** A filed period: the database refuses ledger entries dated inside it. */
export const lockedPeriods = pgTable(
  "locked_periods",
  {
    id: id(),
    businessId: businessId(),
    fromDate: date("from_date").notNull(),
    toDate: date("to_date").notNull(),
    label: text("label").notNull(),
    reference: text("reference"),
    lockedBy: uuid("locked_by").references(() => users.id, { onDelete: "set null" }),
    lockedAt: timestamp("locked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("locked_periods_business").on(t.businessId), check("locked_periods_range", sql`${t.fromDate} <= ${t.toDate}`)],
);

// ---------------------------------------------------------------------------
// Payroll (Sri Lanka: worked out here; UK: records from the payroll software)

export const employees = pgTable(
  "employees",
  {
    id: id(),
    businessId: businessId(),
    name: text("name").notNull(),
    job: text("job"),
    startedOn: date("started_on"),
    endedOn: date("ended_on"),
    // NIC in Sri Lanka, National Insurance number in the UK.
    idNumber: text("id_number"),
    // EPF member number (Sri Lanka).
    epfNumber: text("epf_number"),
    // PAYE tax code (UK), e.g. 1257L.
    taxCode: text("tax_code"),
    // Monthly basic pay and fixed allowances (Sri Lanka); the UK takes each run's figures from the software.
    basic: money("basic").notNull().default(0),
    allowances: jsonb("allowances").$type<{ name: string; amount: number; epf: boolean }[]>().notNull().default([]),
    pension: boolean("pension").notNull().default(false),
    // Free text from before the bank fields below; still shown when they're empty.
    bankDetails: text("bank_details"),
    // Where net pay goes: for the bank transfer list (Sri Lanka) and your own reference.
    bankName: text("bank_name"),
    bankBranch: text("bank_branch"),
    bankAccount: text("bank_account"),
    createdAt: createdAt(),
  },
  (t) => [index("employees_business").on(t.businessId)],
);

export const payRuns = pgTable(
  "pay_runs",
  {
    id: id(),
    businessId: businessId(),
    // YYYY-MM: the month the run pays for.
    month: text("month").notNull(),
    payDate: date("pay_date").notNull(),
    status: text("status").$type<"draft" | "approved">().notNull().default("draft"),
    gross: money("gross").notNull().default(0),
    net: money("net").notNull().default(0),
    // What the employer adds on top of gross (EPF 12% and ETF 3%, or employer NI and pension).
    employer: money("employer").notNull().default(0),
    entryId: uuid("entry_id"),
    approvedBy: uuid("approved_by").references(() => users.id, { onDelete: "set null" }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("pay_runs_business_month").on(t.businessId, t.month),
    check("pay_runs_status", sql`${t.status} in ('draft','approved')`),
  ],
);

export const payRunLines = pgTable(
  "pay_run_lines",
  {
    id: id(),
    businessId: businessId(),
    runId: uuid("run_id").notNull().references(() => payRuns.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id").notNull().references(() => employees.id),
    // As the person was when the run was made, so a payslip never changes.
    name: text("name").notNull(),
    job: text("job"),
    basic: money("basic").notNull().default(0),
    allowances: money("allowances").notNull().default(0),
    overtime: money("overtime").notNull().default(0),
    gross: money("gross").notNull(),
    epfBase: money("epf_base").notNull().default(0),
    epfEe: money("epf_ee").notNull().default(0),
    epfEr: money("epf_er").notNull().default(0),
    etf: money("etf").notNull().default(0),
    apit: money("apit").notNull().default(0),
    paye: money("paye").notNull().default(0),
    eeNi: money("ee_ni").notNull().default(0),
    erNi: money("er_ni").notNull().default(0),
    pensionEe: money("pension_ee").notNull().default(0),
    pensionEr: money("pension_er").notNull().default(0),
    net: money("net").notNull(),
  },
  (t) => [index("pay_run_lines_run").on(t.runId)],
);

/** What an approved run owes: net pay, then the tax office and the funds. */
export const payrollDues = pgTable(
  "payroll_dues",
  {
    id: id(),
    businessId: businessId(),
    runId: uuid("run_id").notNull().references(() => payRuns.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"net" | "apit" | "epf" | "etf" | "hmrc" | "pension">().notNull(),
    label: text("label").notNull(),
    payTo: text("pay_to").notNull(),
    amount: money("amount").notNull(),
    dueOn: date("due_on").notNull(),
    paidOn: date("paid_on"),
    method: text("method"),
    reference: text("reference"),
    entryId: uuid("entry_id"),
  },
  (t) => [
    index("payroll_dues_business").on(t.businessId, t.dueOn),
    check("payroll_dues_kind", sql`${t.kind} in ('net','apit','epf','etf','hmrc','pension')`),
  ],
);

// ---------------------------------------------------------------------------
// UK property, mileage, and working with your accountant

/** A home the business lets (UK). Its rent and costs are kept apart from the trade's. */
export const properties = pgTable(
  "properties",
  {
    id: id(),
    businessId: businessId(),
    name: text("name").notNull(),
    address: text("address"),
    // The owner's share, in percent: rent and costs are entered at their full amount and taken at this share.
    sharePct: integer("share_pct").notNull().default(100),
    monthlyRent: money("monthly_rent").notNull().default(0),
    rentDay: integer("rent_day"),
    agent: text("agent"),
    archived: boolean("archived").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("properties_business").on(t.businessId), check("properties_share", sql`${t.sharePct} between 1 and 100`)],
);

/** Rent received and costs paid for a property, each posted to the ledger. */
export const propertyEntries = pgTable(
  "property_entries",
  {
    id: id(),
    businessId: businessId(),
    propertyId: uuid("property_id").notNull().references(() => properties.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"rent" | "cost">().notNull(),
    on: date("on_date").notNull(),
    description: text("description").notNull(),
    payee: text("payee"),
    // A UK property category (p-running, p-repairs, p-finance ...) for a cost.
    categoryId: text("category_id"),
    // The full amount; the owner's share of it is what's posted.
    amount: money("amount").notNull(),
    share: money("share").notNull(),
    method: text("method").notNull(),
    entryId: uuid("entry_id"),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("property_entries_property").on(t.propertyId, t.on), check("property_entries_kind", sql`${t.kind} in ('rent','cost')`)],
);

/** A business trip in your own vehicle, claimed at HMRC's flat rate per mile. */
export const trips = pgTable(
  "trips",
  {
    id: id(),
    businessId: businessId(),
    on: date("on_date").notNull(),
    fromPlace: text("from_place").notNull(),
    toPlace: text("to_place").notNull(),
    purpose: text("purpose"),
    // Tenths of a mile.
    miles: integer("miles").notNull(),
    vehicle: text("vehicle").$type<"car" | "motorcycle" | "bicycle">().notNull().default("car"),
    amount: money("amount").notNull(),
    entryId: uuid("entry_id"),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("trips_business_date").on(t.businessId, t.on), check("trips_vehicle", sql`${t.vehicle} in ('car','motorcycle','bicycle')`), check("trips_miles", sql`${t.miles} > 0`)],
);

/** Something the accountant asks the owner for, open until marked done. */
export const practiceRequests = pgTable(
  "practice_requests",
  {
    id: id(),
    businessId: businessId(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    title: text("title").notNull(),
    body: text("body"),
    link: text("link"),
    status: text("status").$type<"open" | "done">().notNull().default("open"),
    doneAt: timestamp("done_at", { withTimezone: true }),
    doneBy: uuid("done_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("practice_requests_business").on(t.businessId, t.status), check("practice_requests_status", sql`${t.status} in ('open','done')`)],
);

export const practiceMessages = pgTable(
  "practice_messages",
  {
    id: id(),
    businessId: businessId(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    body: text("body").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("practice_messages_business").on(t.businessId, t.createdAt)],
);

// ---------------------------------------------------------------------------
// Coming in

export const customers = pgTable(
  "customers",
  {
    id: id(),
    businessId: businessId(),
    name: text("name").notNull(),
    contactName: text("contact_name"),
    email: text("email"),
    phone: text("phone"),
    address: text("address"),
    taxId: text("tax_id"),
    vatNumber: text("vat_number"),
    notes: text("notes"),
    // The currency new quotes and invoices for this customer start in. Null: the home currency.
    currency: text("currency"),
    // Names this customer's payments arrive under ("KANDYAN SPICE PVT"), learned from approved matches.
    payerNames: text("payer_names").array().notNull().default(sql`'{}'::text[]`),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("customers_business").on(t.businessId)],
);

/** The price list: products and services. */
export const items = pgTable(
  "items",
  {
    id: id(),
    businessId: businessId(),
    name: text("name").notNull(),
    description: text("description"),
    unit: text("unit"),
    unitPrice: money("unit_price").notNull(),
    vatRateId: text("vat_rate_id"),
    sscl: boolean("sscl").notNull().default(true),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("items_business").on(t.businessId), check("items_price", sql`${t.unitPrice} >= 0`)],
);

export const INVOICE_STATUSES = ["draft", "sent", "part_paid", "paid", "void"] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

/** What the seller and buyer looked like when the invoice was issued, so later edits don't change it. */
export type InvoiceSnapshot = {
  title: string;
  seller: { name: string; legalName?: string | null; address: string; taxId?: string | null; vatNumber?: string | null; email?: string | null; phone?: string | null };
  buyer: { name: string; address?: string | null; taxId?: string | null; vatNumber?: string | null; email?: string | null };
  paymentDetails?: string | null;
  note?: string | null;
};

export const invoices = pgTable(
  "invoices",
  {
    id: id(),
    businessId: businessId(),
    kind: text("kind").$type<"invoice" | "credit_note">().notNull().default("invoice"),
    // How it's billed: items (quantity × price), time and materials, or one fixed price.
    billing: text("billing").$type<"items" | "time_materials" | "fixed">().notNull().default("items"),
    number: text("number"),
    customerId: uuid("customer_id").notNull().references(() => customers.id),
    status: text("status").$type<InvoiceStatus>().notNull().default("draft"),
    issueDate: date("issue_date").notNull(),
    // Time of supply / date of delivery, when it differs from the issue date.
    supplyDate: date("supply_date"),
    dueDate: date("due_date").notNull(),
    reference: text("reference"),
    notes: text("notes"),
    // Amounts below are in `currency`; home_* are the same in the home currency, at `fx_rate`.
    currency: text("currency").notNull(),
    fxRate: fxRate().notNull().default("1"),
    net: money("net").notNull().default(0),
    vat: money("vat").notNull().default(0),
    sscl: money("sscl").notNull().default(0),
    total: money("total").notNull().default(0),
    paid: money("paid").notNull().default(0),
    credited: money("credited").notNull().default(0),
    homeNet: homeMoney("home_net"),
    homeVat: homeMoney("home_vat"),
    homeSscl: homeMoney("home_sscl"),
    homeTotal: homeMoney("home_total"),
    // How much of home_total payments and credit notes have cleared from what customers owe you.
    homeCleared: homeMoney("home_cleared"),
    vatRegistered: boolean("vat_registered").notNull().default(false),
    // For a credit note: the invoice it reduces.
    creditForId: uuid("credit_for_id"),
    quoteId: uuid("quote_id"),
    recurringId: uuid("recurring_id"),
    snapshot: jsonb("snapshot").$type<InvoiceSnapshot>(),
    publicToken: text("public_token").notNull().unique(),
    journalEntryId: uuid("journal_entry_id"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    remindersSent: integer("reminders_sent").notNull().default(0),
    lastReminderAt: timestamp("last_reminder_at", { withTimezone: true }),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("invoices_billing", sql`${t.billing} in ('items','time_materials','fixed')`),
    uniqueIndex("invoices_business_number").on(t.businessId, t.number),
    index("invoices_business_status").on(t.businessId, t.status),
    index("invoices_customer").on(t.customerId),
    check("invoices_status", sql`${t.status} in ('draft','sent','part_paid','paid','void')`),
    check("invoices_kind", sql`${t.kind} in ('invoice','credit_note')`),
    check("invoices_amounts", sql`${t.total} >= 0 and ${t.paid} >= 0 and ${t.credited} >= 0 and ${t.paid} + ${t.credited} <= ${t.total}`),
    check("invoices_numbered", sql`${t.status} = 'draft' or ${t.number} is not null`),
    check("invoices_fx", sql`${t.fxRate} > 0 and ${t.homeCleared} >= 0 and ${t.homeCleared} <= ${t.homeTotal}`),
  ],
);

const lineColumns = () => ({
  id: id(),
  businessId: businessId(),
  position: integer("position").notNull().default(0),
  itemId: uuid("item_id").references(() => items.id, { onDelete: "set null" }),
  description: text("description").notNull(),
  quantityMilli: integer("quantity_milli").notNull(),
  unitPrice: money("unit_price").notNull(),
  discount: money("discount").notNull().default(0),
  vatRateId: text("vat_rate_id"),
  vatBps: integer("vat_bps").notNull().default(0),
  ssclApplies: boolean("sscl_applies").notNull().default(true),
  // Time and materials: which part of the invoice the line is in, when the work was done and by whom.
  section: text("section").$type<"time" | "materials">(),
  workDate: date("work_date"),
  person: text("person"),
  // Materials bought in: their cost and the markup on it (basis points). unit_price is cost plus markup.
  costPrice: money("cost_price"),
  markupBps: integer("markup_bps"),
  net: money("net").notNull(),
  sscl: money("sscl").notNull().default(0),
  vat: money("vat").notNull().default(0),
  total: money("total").notNull(),
});

export const invoiceLines = pgTable("invoice_lines", {
  ...lineColumns(),
  invoiceId: uuid("invoice_id").notNull().references(() => invoices.id, { onDelete: "cascade" }),
}, (t) => [index("invoice_lines_invoice").on(t.invoiceId)]);

export const QUOTE_STATUSES = ["draft", "sent", "accepted", "declined", "invoiced"] as const;

export const quotes = pgTable(
  "quotes",
  {
    id: id(),
    businessId: businessId(),
    number: text("number"),
    customerId: uuid("customer_id").notNull().references(() => customers.id),
    status: text("status").$type<(typeof QUOTE_STATUSES)[number]>().notNull().default("draft"),
    issueDate: date("issue_date").notNull(),
    expiryDate: date("expiry_date").notNull(),
    notes: text("notes"),
    currency: text("currency").notNull(),
    // Indicative only: the invoice takes the rate on its own date.
    fxRate: fxRate().notNull().default("1"),
    homeTotal: homeMoney("home_total"),
    net: money("net").notNull().default(0),
    vat: money("vat").notNull().default(0),
    sscl: money("sscl").notNull().default(0),
    total: money("total").notNull().default(0),
    vatRegistered: boolean("vat_registered").notNull().default(false),
    invoiceId: uuid("invoice_id"),
    snapshot: jsonb("snapshot").$type<InvoiceSnapshot>(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("quotes_business_number").on(t.businessId, t.number),
    index("quotes_business_status").on(t.businessId, t.status),
    check("quotes_status", sql`${t.status} in ('draft','sent','accepted','declined','invoiced')`),
  ],
);

export const quoteLines = pgTable("quote_lines", {
  ...lineColumns(),
  quoteId: uuid("quote_id").notNull().references(() => quotes.id, { onDelete: "cascade" }),
}, (t) => [index("quote_lines_quote").on(t.quoteId)]);

export type RecurringTemplate = {
  lines: { itemId?: string | null; description: string; quantityMilli: number; unitPrice: number; discount?: number; vatRateId?: string | null; sscl?: boolean }[];
  notes?: string | null;
  reference?: string | null;
  termsDays: number;
  /** The day of the month to bill on (1–31), so the 31st doesn't drift to the 28th after February. */
  billDay?: number;
};

export const recurringInvoices = pgTable(
  "recurring_invoices",
  {
    id: id(),
    businessId: businessId(),
    customerId: uuid("customer_id").notNull().references(() => customers.id),
    name: text("name").notNull(),
    frequency: text("frequency").$type<"weekly" | "monthly" | "quarterly" | "yearly">().notNull(),
    nextRun: date("next_run").notNull(),
    endDate: date("end_date"),
    // draft: each run makes a draft for you to check and send. send: emailed on the day.
    mode: text("mode").$type<"draft" | "send">().notNull().default("draft"),
    // Each run's invoice is in this currency, at the rate on its date.
    currency: text("currency").notNull(),
    template: jsonb("template").$type<RecurringTemplate>().notNull(),
    active: boolean("active").notNull().default(true),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("recurring_business").on(t.businessId),
    check("recurring_frequency", sql`${t.frequency} in ('weekly','monthly','quarterly','yearly')`),
    check("recurring_mode", sql`${t.mode} in ('draft','send')`),
  ],
);

/** Money received against an invoice, recorded by hand. */
export const receipts = pgTable(
  "receipts",
  {
    id: id(),
    businessId: businessId(),
    invoiceId: uuid("invoice_id").notNull().references(() => invoices.id),
    // In the invoice's currency: what it takes off the invoice.
    amount: money("amount").notNull(),
    // In the home currency: what reached the bank, and how much of the invoice's home value it
    // cleared. Any difference is an exchange rate gain or loss.
    homeAmount: homeMoney("home_amount"),
    homeCleared: homeMoney("home_cleared"),
    method: text("method").notNull(),
    receivedOn: date("received_on").notNull(),
    reference: text("reference"),
    ...cheque,
    // manual | agent | api: how the row was made; proposal_id when an approved proposal made it.
    createdVia: text("created_via").$type<"manual" | "agent" | "api">().notNull().default("manual"),
    proposalId: uuid("proposal_id"),
    journalEntryId: uuid("journal_entry_id"),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("receipts_business_date").on(t.businessId, t.receivedOn), index("receipts_invoice").on(t.invoiceId), check("receipts_positive", sql`${t.amount} > 0`)],
);

// ---------------------------------------------------------------------------
// Going out

export const suppliers = pgTable(
  "suppliers",
  {
    id: id(),
    businessId: businessId(),
    name: text("name").notNull(),
    contactName: text("contact_name"),
    email: text("email"),
    phone: text("phone"),
    address: text("address"),
    vatNumber: text("vat_number"),
    defaultCategoryId: text("default_category_id"),
    notes: text("notes"),
    // The currency new bills and expenses from this supplier start in. Null: the home currency.
    currency: text("currency"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("suppliers_business").on(t.businessId)],
);

export const expenses = pgTable(
  "expenses",
  {
    id: id(),
    businessId: businessId(),
    spentOn: date("spent_on").notNull(),
    supplierId: uuid("supplier_id").references(() => suppliers.id, { onDelete: "set null" }),
    // Who was paid, when there's no supplier record.
    payee: text("payee").notNull(),
    // Null until sorted: it then posts to "Spending to sort".
    categoryId: text("category_id"),
    // What left the account, including VAT.
    gross: money("gross").notNull(),
    // Input VAT on the receipt (VAT-registered businesses only).
    vat: money("vat").notNull().default(0),
    // Share used for the business, 1–100.
    bizPct: integer("biz_pct").notNull().default(100),
    // gross and vat above are what left your account, in the home currency. When the receipt was in
    // another currency, it and its amounts are kept here with the rate used.
    currency: text("currency"),
    fxRate: fxRate(),
    originalGross: money("original_gross"),
    originalVat: money("original_vat"),
    method: text("method").notNull(),
    ...cheque,
    note: text("note"),
    monthlyCostId: uuid("monthly_cost_id"),
    // manual | agent | api: how the row was made; proposal_id when an approved proposal made it.
    createdVia: text("created_via").$type<"manual" | "agent" | "api">().notNull().default("manual"),
    proposalId: uuid("proposal_id"),
    journalEntryId: uuid("journal_entry_id"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("expenses_business_date").on(t.businessId, t.spentOn),
    check("expenses_amounts", sql`${t.gross} > 0 and ${t.vat} >= 0 and ${t.vat} < ${t.gross}`),
    check("expenses_biz_pct", sql`${t.bizPct} between 1 and 100`),
  ],
);

export const BILL_STATUSES = ["unpaid", "part_paid", "paid", "void"] as const;

export const bills = pgTable(
  "bills",
  {
    id: id(),
    businessId: businessId(),
    supplierId: uuid("supplier_id").notNull().references(() => suppliers.id),
    reference: text("reference"),
    billDate: date("bill_date").notNull(),
    dueDate: date("due_date").notNull(),
    description: text("description").notNull(),
    // Amounts below are in `currency`; home_* are the same in the home currency, at `fx_rate`.
    currency: text("currency").notNull(),
    fxRate: fxRate().notNull().default("1"),
    net: money("net").notNull(),
    vat: money("vat").notNull().default(0),
    total: money("total").notNull(),
    paid: money("paid").notNull().default(0),
    homeNet: homeMoney("home_net"),
    homeVat: homeMoney("home_vat"),
    homeTotal: homeMoney("home_total"),
    homeCleared: homeMoney("home_cleared"),
    status: text("status").$type<(typeof BILL_STATUSES)[number]>().notNull().default("unpaid"),
    // manual | agent | api: how the row was made; proposal_id when an approved proposal made it.
    createdVia: text("created_via").$type<"manual" | "agent" | "api">().notNull().default("manual"),
    proposalId: uuid("proposal_id"),
    journalEntryId: uuid("journal_entry_id"),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("bills_business_status").on(t.businessId, t.status),
    check("bills_status", sql`${t.status} in ('unpaid','part_paid','paid','void')`),
    check("bills_amounts", sql`${t.total} > 0 and ${t.paid} >= 0 and ${t.paid} <= ${t.total} and ${t.total} = ${t.net} + ${t.vat}`),
    check("bills_fx", sql`${t.fxRate} > 0 and ${t.homeCleared} >= 0 and ${t.homeCleared} <= ${t.homeTotal}`),
  ],
);

export const billLines = pgTable("bill_lines", {
  id: id(),
  businessId: businessId(),
  billId: uuid("bill_id").notNull().references(() => bills.id, { onDelete: "cascade" }),
  position: integer("position").notNull().default(0),
  description: text("description").notNull(),
  categoryId: text("category_id").notNull(),
  net: money("net").notNull(),
  vat: money("vat").notNull().default(0),
}, (t) => [index("bill_lines_bill").on(t.billId)]);

export const billPayments = pgTable(
  "bill_payments",
  {
    id: id(),
    businessId: businessId(),
    billId: uuid("bill_id").notNull().references(() => bills.id),
    // In the bill's currency: what it takes off the bill.
    amount: money("amount").notNull(),
    // In the home currency: what left the bank, and how much of the bill's home value it cleared.
    homeAmount: homeMoney("home_amount"),
    homeCleared: homeMoney("home_cleared"),
    paidOn: date("paid_on").notNull(),
    method: text("method").notNull(),
    ...cheque,
    reference: text("reference"),
    // manual | agent | api: how the row was made; proposal_id when an approved proposal made it.
    createdVia: text("created_via").$type<"manual" | "agent" | "api">().notNull().default("manual"),
    proposalId: uuid("proposal_id"),
    journalEntryId: uuid("journal_entry_id"),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("bill_payments_bill").on(t.billId), check("bill_payments_positive", sql`${t.amount} > 0`)],
);

/** Exchange rates fetched from the rates service, one per day and pair, so each is fetched once. */
export const fxRates = pgTable(
  "fx_rates",
  {
    day: date("day").notNull(),
    base: text("base").notNull(),
    quote: text("quote").notNull(),
    rate: fxRate("rate").notNull(),
    source: text("source").notNull(),
    fetchedAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.day, t.base, t.quote] }), check("fx_rates_positive", sql`${t.rate} > 0`)],
);

/** Costs that come round every month: you record each one with a tap. */
export const monthlyCosts = pgTable(
  "monthly_costs",
  {
    id: id(),
    businessId: businessId(),
    name: text("name").notNull(),
    supplierId: uuid("supplier_id").references(() => suppliers.id, { onDelete: "set null" }),
    categoryId: text("category_id").notNull(),
    amount: money("amount").notNull(),
    vat: money("vat").notNull().default(0),
    method: text("method").notNull(),
    dayOfMonth: integer("day_of_month").notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index("monthly_costs_business").on(t.businessId), check("monthly_costs_day", sql`${t.dayOfMonth} between 1 and 28`), check("monthly_costs_amount", sql`${t.amount} > 0`)],
);

/**
 * A photo or PDF kept with an expense, a bill or the business. A "capture" is one sent for the
 * capture agent to read: it moves to the expense or bill when the proposal is approved.
 */
export const attachments = pgTable(
  "attachments",
  {
    id: id(),
    businessId: businessId(),
    ownerType: text("owner_type").$type<"expense" | "bill" | "invoice" | "business" | "capture" | "statement" | "inbound_email" | "close">().notNull(),
    ownerId: uuid("owner_id").notNull(),
    storageKey: text("storage_key").notNull(),
    filename: text("filename").notNull(),
    mime: text("mime").notNull(),
    size: integer("size").notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("attachments_owner").on(t.ownerType, t.ownerId)],
);

// ---------------------------------------------------------------------------
// Activity, notifications, email, Ask

export const activity = pgTable(
  "activity",
  {
    id: id(),
    businessId: businessId(),
    actorId: uuid("actor_id").references(() => users.id, { onDelete: "set null" }),
    // user | agent | api_client | practice; actor_id is the user who acted or approved.
    actorKind: text("actor_kind").$type<"user" | "agent" | "api_client" | "practice">().notNull().default("user"),
    message: text("message").notNull(),
    link: text("link"),
    // clock_timestamp (not now()) so several entries in one transaction keep their order
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [index("activity_business_created").on(t.businessId, t.createdAt)],
);

export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    businessId: businessId(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body"),
    link: text("link"),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("notifications_business").on(t.businessId, t.createdAt)],
);

export type OutboxStatus = "kept" | "queued" | "sending" | "sent" | "failed";

export const outboxEmails = pgTable(
  "outbox_emails",
  {
    id: id(),
    businessId: uuid("business_id").references(() => businesses.id, { onDelete: "cascade" }),
    toEmail: text("to_email").notNull(),
    replyTo: text("reply_to"),
    subject: text("subject").notNull(),
    bodyText: text("body_text").notNull(),
    link: text("link"),
    // The invoice or quote attached as a PDF, if any.
    attachInvoiceId: uuid("attach_invoice_id").references(() => invoices.id, { onDelete: "set null" }),
    attachQuoteId: uuid("attach_quote_id").references(() => quotes.id, { onDelete: "set null" }),
    // Any other stored file attached (a close's CSV): its storage key, name and type.
    attachmentKey: text("attachment_key"),
    attachmentName: text("attachment_name"),
    attachmentMime: text("attachment_mime"),
    // kept = stored only (no email provider set up); queued → sending → sent | failed
    status: text("status").$type<OutboxStatus>().notNull().default("queued"),
    error: text("error"),
    attempts: integer("attempts").notNull().default(0),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("outbox_status").on(t.status), check("outbox_status_valid", sql`${t.status} in ('kept','queued','sending','sent','failed')`)],
);

export type AskSource = { n: number; title: string; url?: string; kind: "books" | "official" };

export const askMessages = pgTable(
  "ask_messages",
  {
    id: id(),
    businessId: businessId(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    threadId: uuid("thread_id").notNull(),
    role: text("role").$type<"user" | "assistant">().notNull(),
    content: text("content").notNull(),
    sources: jsonb("sources").$type<AskSource[]>().notNull().default([]),
    model: text("model"),
    runId: uuid("run_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [index("ask_messages_thread").on(t.threadId, t.createdAt), index("ask_messages_business").on(t.businessId, t.createdAt)],
);

// ---------------------------------------------------------------------------
// Agents: runs, their ADK sessions and steps, proposals waiting for a person, usage

/** Durable background work. Workers claim rows with FOR UPDATE SKIP LOCKED. */
export type JobStatus = "queued" | "running" | "done" | "failed";
export const jobs = pgTable(
  "jobs",
  {
    id: id(),
    queue: text("queue").notNull(),
    businessId: uuid("business_id").references(() => businesses.id, { onDelete: "cascade" }),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    // At most one queued or running job per key (e.g. one run per business per agent).
    dedupeKey: text("dedupe_key"),
    status: text("status").$type<JobStatus>().notNull().default("queued"),
    runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    lockedBy: text("locked_by"),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    error: text("error"),
    createdAt: createdAt(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("jobs_due").on(t.status, t.runAt),
    uniqueIndex("jobs_dedupe_open").on(t.dedupeKey).where(sql`${t.status} in ('queued','running') and ${t.dedupeKey} is not null`),
    check("jobs_status", sql`${t.status} in ('queued','running','done','failed')`),
  ],
);

/** Per business: which agents are on, and the monthly spend cap (in micro-units of USD). */
export const agentSettings = pgTable(
  "agent_settings",
  {
    businessId: businessId(),
    agent: text("agent").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    // Cost cap per calendar month, in millionths of a US dollar (Vertex AI bills in USD).
    monthlyBudgetMicros: bigint("monthly_budget_micros", { mode: "number" }),
    autoRules: jsonb("auto_rules").$type<Record<string, unknown>>().notNull().default({}),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.businessId, t.agent] })],
);

export type AgentTrigger = "user" | "schedule" | "event" | "api" | "practice";
export type AgentRunStatus = "queued" | "running" | "done" | "failed" | "stopped";
export const agentRuns = pgTable(
  "agent_runs",
  {
    id: id(),
    businessId: businessId(),
    agent: text("agent").notNull(),
    version: text("version").notNull(),
    trigger: text("trigger").$type<AgentTrigger>().notNull(),
    startedByUserId: uuid("started_by_user_id").references(() => users.id, { onDelete: "set null" }),
    apiClientId: uuid("api_client_id"),
    practiceId: uuid("practice_id"),
    status: text("status").$type<AgentRunStatus>().notNull().default("queued"),
    input: jsonb("input").$type<Record<string, unknown>>().notNull().default({}),
    output: jsonb("output").$type<Record<string, unknown>>(),
    model: text("model"),
    tokensIn: integer("tokens_in").notNull().default(0),
    tokensOut: integer("tokens_out").notNull().default(0),
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("agent_runs_business").on(t.businessId, t.createdAt),
    check("agent_runs_status", sql`${t.status} in ('queued','running','done','failed','stopped')`),
    check("agent_runs_trigger", sql`${t.trigger} in ('user','schedule','event','api','practice')`),
  ],
);

/** One ADK session per run, kept by our own session service (tenancy checks, works on PGlite). */
export const agentSessions = pgTable(
  "agent_sessions",
  {
    id: text("id").primaryKey(),
    appName: text("app_name").notNull(),
    userId: text("user_id").notNull(),
    businessId: businessId(),
    runId: uuid("run_id").references(() => agentRuns.id, { onDelete: "cascade" }),
    state: jsonb("state").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("agent_sessions_user").on(t.appName, t.userId, t.updatedAt)],
);

/** ADK events of a session, in order. Append-only. */
export const agentEvents = pgTable(
  "agent_events",
  {
    sessionId: text("session_id").notNull().references(() => agentSessions.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    author: text("author"),
    event: jsonb("event").$type<Record<string, unknown>>().notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.seq] })],
);

/** Every model call and tool call of a run, with tokens and time. */
export const agentSteps = pgTable(
  "agent_steps",
  {
    id: id(),
    runId: uuid("run_id").notNull().references(() => agentRuns.id, { onDelete: "cascade" }),
    businessId: businessId(),
    seq: integer("seq").notNull(),
    kind: text("kind").$type<"model" | "tool">().notNull(),
    name: text("name").notNull(),
    input: jsonb("input").$type<unknown>(),
    output: jsonb("output").$type<unknown>(),
    tokensIn: integer("tokens_in").notNull().default(0),
    tokensOut: integer("tokens_out").notNull().default(0),
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
    ms: integer("ms").notNull().default(0),
    error: text("error"),
    at: timestamp("at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [uniqueIndex("agent_steps_run_seq").on(t.runId, t.seq), check("agent_steps_kind", sql`${t.kind} in ('model','tool')`)],
);

export const PROPOSAL_STATUSES = ["pending", "applying", "applied", "rejected", "expired", "failed"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
export type ProposalSource = { kind: "attachment" | "statement_line" | "invoice" | "bill" | "expense" | "note"; id?: string; label: string; page?: number };

/** Something an agent wants to do. Nothing happens until a person approves it. */
export const proposals = pgTable(
  "proposals",
  {
    id: id(),
    businessId: businessId(),
    runId: uuid("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    agent: text("agent").notNull(),
    // What it would do, e.g. "expense.create"; payload is that endpoint's body.
    kind: text("kind").notNull(),
    // The invoice or bill the endpoint acts on (its :id), for kinds like "receipt.create".
    targetId: uuid("target_id"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    // 0–100
    confidence: integer("confidence"),
    sources: jsonb("sources").$type<ProposalSource[]>().notNull().default([]),
    status: text("status").$type<ProposalStatus>().notNull().default("pending"),
    proposedByKind: text("proposed_by_kind").$type<"agent" | "api_client" | "practice">().notNull().default("agent"),
    // For proposals from an outside app: its name, and the token it used.
    sourceName: text("source_name"),
    apiTokenId: uuid("api_token_id"),
    // What a person changed before approving, as {field: [before, after]}.
    edits: jsonb("edits").$type<Record<string, [unknown, unknown]>>(),
    decidedByUserId: uuid("decided_by_user_id").references(() => users.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    reason: text("reason"),
    appliedTable: text("applied_table"),
    appliedId: uuid("applied_id"),
    // What the endpoint said when it was applied, when it's worth showing (e.g. a WhatsApp link).
    result: jsonb("result").$type<Record<string, unknown>>(),
    error: text("error"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("proposals_business_status").on(t.businessId, t.status, t.createdAt),
    check("proposals_status", sql`${t.status} in ('pending','applying','applied','rejected','expired','failed')`),
    check("proposals_confidence", sql`${t.confidence} is null or ${t.confidence} between 0 and 100`),
  ],
);

/** Spend per business per month and agent, kept up to date as steps are recorded. */
export const usageMonthly = pgTable(
  "usage_monthly",
  {
    businessId: businessId(),
    // First day of the month
    month: date("month").notNull(),
    agent: text("agent").notNull(),
    runs: integer("runs").notNull().default(0),
    tokensIn: bigint("tokens_in", { mode: "number" }).notNull().default(0),
    tokensOut: bigint("tokens_out", { mode: "number" }).notNull().default(0),
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.businessId, t.month, t.agent] })],
);

/** Results of an agent's eval set on a model: a release is switched on only when it passes. */
export const agentEvals = pgTable(
  "agent_evals",
  {
    id: id(),
    agent: text("agent").notNull(),
    version: text("version").notNull(),
    country: text("country").$type<"uk" | "lk">().notNull(),
    model: text("model").notNull(),
    evalSet: text("eval_set").notNull(),
    score: jsonb("score").$type<Record<string, unknown>>().notNull(),
    passed: boolean("passed").notNull(),
    runAt: createdAt(),
  },
  (t) => [index("agent_evals_agent").on(t.agent, t.country, t.runAt)],
);

export type CaptureStatus = "queued" | "reading" | "done" | "failed";
export type CaptureFields = {
  kind: "receipt" | "bill";
  supplierName: string | null;
  date: string | null;
  dueDate: string | null;
  reference: string | null;
  currency: string | null;
  total: number | null;
  vat: number;
  sscl: number;
  paymentMethod: string | null;
  categoryId: string | null;
  lines: { description: string; net: number; vat: number; categoryId: string | null }[];
  confidence: number;
  checks: string[];
};

/** What the capture agent read from a photo or PDF, and the proposal it made. */
export const documentExtractions = pgTable(
  "document_extractions",
  {
    id: id(),
    businessId: businessId(),
    attachmentId: uuid("attachment_id").notNull().references(() => attachments.id, { onDelete: "cascade" }),
    runId: uuid("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    status: text("status").$type<CaptureStatus>().notNull().default("queued"),
    fields: jsonb("fields").$type<CaptureFields>(),
    model: text("model"),
    error: text("error"),
    proposalId: uuid("proposal_id").references(() => proposals.id, { onDelete: "set null" }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("document_extractions_business").on(t.businessId, t.createdAt),
    check("document_extractions_status", sql`${t.status} in ('queued','reading','done','failed')`),
  ],
);

export type StatementStatus = "queued" | "reading" | "matching" | "done" | "failed";

/** A bank statement the owner uploaded (CSV or PDF): not a feed. */
export const bankStatements = pgTable(
  "bank_statements",
  {
    id: id(),
    businessId: businessId(),
    attachmentId: uuid("attachment_id").notNull().references(() => attachments.id, { onDelete: "cascade" }),
    status: text("status").$type<StatementStatus>().notNull().default("queued"),
    format: text("format").$type<"csv" | "pdf">().notNull(),
    // How the CSV columns were read: by the header, or by the model.
    readBy: text("read_by").$type<"header" | "model">(),
    accountLabel: text("account_label"),
    periodFrom: date("period_from"),
    periodTo: date("period_to"),
    openingBalance: money("opening_balance"),
    closingBalance: money("closing_balance"),
    lineCount: integer("line_count").notNull().default(0),
    // Running balances that don't follow from the lines (a sign of a misread line).
    balanceProblems: integer("balance_problems").notNull().default(0),
    error: text("error"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("bank_statements_business").on(t.businessId, t.createdAt), check("bank_statements_status", sql`${t.status} in ('queued','reading','matching','done','failed')`)],
);

export type StatementLineStatus = "unmatched" | "matched" | "proposed" | "ignored";

/** One line of a statement: money in is positive, money out negative. Never edited after import. */
export const bankStatementLines = pgTable(
  "bank_statement_lines",
  {
    id: id(),
    statementId: uuid("statement_id").notNull().references(() => bankStatements.id, { onDelete: "cascade" }),
    businessId: businessId(),
    seq: integer("seq").notNull(),
    date: date("date").notNull(),
    description: text("description").notNull(),
    amount: money("amount").notNull(),
    balance: money("balance"),
    reference: text("reference"),
    status: text("status").$type<StatementLineStatus>().notNull().default("unmatched"),
    matchedTable: text("matched_table"),
    matchedId: uuid("matched_id"),
    proposalId: uuid("proposal_id"),
    categoryId: text("category_id"),
    note: text("note"),
  },
  (t) => [
    uniqueIndex("bank_statement_lines_seq").on(t.statementId, t.seq),
    index("bank_statement_lines_business_date").on(t.businessId, t.date),
    check("bank_statement_lines_status", sql`${t.status} in ('unmatched','matched','proposed','ignored')`),
    check("bank_statement_lines_amount", sql`${t.amount} <> 0`),
  ],
);

// ---------------------------------------------------------------------------
// Public API: apps, tokens and calls

/** What a token may do: read, suggest changes a person approves, or (books:write) create and change records directly. None deletes. */
export type ApiScope = "books:read" | "books:propose" | "books:write";

/**
 * An app that signs in with OAuth. Registered by the app itself (dynamic registration), or
 * known by the URL of its metadata document (the client id is that URL).
 */
export const oauthClients = pgTable("oauth_clients", {
  // "bec_…" for registered apps; the https URL for metadata-document apps
  id: text("id").primaryKey(),
  kind: text("kind").$type<"registered" | "metadata_url">().notNull(),
  name: text("name").notNull(),
  uri: text("uri"),
  logoUri: text("logo_uri"),
  redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
  // When a metadata document was last read; it is read again after a day.
  fetchedAt: timestamp("fetched_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [check("oauth_clients_kind", sql`${t.kind} in ('registered','metadata_url')`)]);

/** A one-time code from the consent screen, swapped for tokens within minutes. */
export const oauthCodes = pgTable("oauth_codes", {
  // sha256 of the code
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull().references(() => oauthClients.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  businessId: businessId(),
  scopes: jsonb("scopes").$type<ApiScope[]>().notNull(),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  resource: text("resource"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: createdAt(),
});

/**
 * Personal access tokens and OAuth access and refresh tokens. Each acts for one person in one
 * business, with their role at the time of each call. Only a sha256 of the token is kept.
 */
export const apiTokens = pgTable(
  "api_tokens",
  {
    id: id(),
    hash: text("hash").notNull(),
    kind: text("kind").$type<"personal" | "access" | "refresh">().notNull(),
    // The first characters, to tell tokens apart in the list.
    prefix: text("prefix").notNull(),
    name: text("name").notNull(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    businessId: businessId(),
    clientId: text("client_id").references(() => oauthClients.id, { onDelete: "cascade" }),
    scopes: jsonb("scopes").$type<ApiScope[]>().notNull(),
    // The API it may be used with (…/mcp or …/v1); null for either.
    resource: text("resource"),
    // An OAuth grant: the access and refresh tokens from one consent share it, so revoking one revokes all.
    grantId: uuid("grant_id"),
    // A refresh token once swapped; presenting it again revokes the grant.
    usedAt: timestamp("used_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("api_tokens_hash").on(t.hash),
    index("api_tokens_business").on(t.businessId, t.createdAt),
    index("api_tokens_grant").on(t.grantId),
    check("api_tokens_kind", sql`${t.kind} in ('personal','access','refresh')`),
  ],
);

/** Every call to the public API and MCP server, kept for 90 days. */
export const apiCalls = pgTable(
  "api_calls",
  {
    id: id(),
    businessId: businessId(),
    tokenId: uuid("token_id").references(() => apiTokens.id, { onDelete: "set null" }),
    clientId: text("client_id"),
    surface: text("surface").$type<"rest" | "mcp">().notNull(),
    // The route pattern (GET /v1/invoices/:id) or the MCP tool's name.
    operation: text("operation").notNull(),
    status: integer("status").notNull(),
    ms: integer("ms").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("api_calls_business").on(t.businessId, t.createdAt), index("api_calls_token").on(t.tokenId, t.createdAt)],
);

/** Calls per business per day, for the daily quota. */
export const apiUsageDaily = pgTable(
  "api_usage_daily",
  {
    businessId: businessId(),
    day: date("day").notNull(),
    calls: integer("calls").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.businessId, t.day] })],
);

// ---------------------------------------------------------------------------
// Monthly close: forwarded payment emails, the payments read from them, and each month's close

export type InboundEmailStatus = "received" | "read" | "ignored" | "failed";
export type SenderCheck = "verified" | "unverified";

/**
 * An email forwarded to the business's payment address (bill.com, bank, Stripe, PayPal...).
 * The raw message is kept as an attachment: it is the evidence for any payment read from it.
 */
export const inboundEmails = pgTable(
  "inbound_emails",
  {
    id: id(),
    businessId: businessId(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    // The Message-ID header, so the same email forwarded twice is kept once.
    messageId: text("message_id"),
    // Who forwarded it (an address on the business's verified list, if all is well) and who wrote it.
    forwardedBy: text("forwarded_by"),
    originalFrom: text("original_from"),
    subject: text("subject").notNull().default(""),
    // The Date header, when it could be read.
    sentAt: timestamp("sent_at", { withTimezone: true }),
    bodyText: text("body_text").notNull().default(""),
    attachmentId: uuid("attachment_id").references(() => attachments.id, { onDelete: "set null" }),
    senderCheck: text("sender_check").$type<SenderCheck>().notNull(),
    // Why the sender check came out as it did, in words for the owner.
    senderNote: text("sender_note"),
    status: text("status").$type<InboundEmailStatus>().notNull().default("received"),
    // Why it was ignored or failed: forwarding_confirmation, possible_fraud, not_a_payment...
    reason: text("reason"),
    createdAt: createdAt(),
  },
  (t) => [
    index("inbound_emails_business").on(t.businessId, t.receivedAt),
    uniqueIndex("inbound_emails_message").on(t.businessId, t.messageId).where(sql`${t.messageId} is not null`),
    check("inbound_emails_status", sql`${t.status} in ('received','read','ignored','failed')`),
    check("inbound_emails_sender_check", sql`${t.senderCheck} in ('verified','unverified')`),
  ],
);

export type PaymentSource = "billcom" | "bank" | "stripe" | "paypal" | "other";
export type PaymentEventKind = "initiated" | "received" | "failed" | "refunded";

/** One fact read from one email: "bill.com: Acme initiated a payment of $1,200". */
export const paymentEvents = pgTable(
  "payment_events",
  {
    id: id(),
    businessId: businessId(),
    inboundEmailId: uuid("inbound_email_id").notNull().references(() => inboundEmails.id, { onDelete: "cascade" }),
    noticeId: uuid("notice_id").references(() => paymentNotices.id, { onDelete: "set null" }),
    source: text("source").$type<PaymentSource>().notNull(),
    event: text("event").$type<PaymentEventKind>().notNull(),
    // In `currency`'s minor units, as the email states it.
    amount: money("amount").notNull(),
    currency: text("currency").notNull(),
    payerName: text("payer_name"),
    reference: text("reference"),
    occurredOn: date("occurred_on").notNull(),
    // Read by our own code for a known sender, or by the model.
    readBy: text("read_by").$type<"rules" | "model">().notNull(),
    // 0–100
    confidence: integer("confidence").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("payment_events_business").on(t.businessId, t.occurredOn),
    index("payment_events_notice").on(t.noticeId),
    check("payment_events_source", sql`${t.source} in ('billcom','bank','stripe','paypal','other')`),
    check("payment_events_event", sql`${t.event} in ('initiated','received','failed','refunded')`),
    check("payment_events_read_by", sql`${t.readBy} in ('rules','model')`),
    check("payment_events_amount", sql`${t.amount} > 0`),
    check("payment_events_confidence", sql`${t.confidence} between 0 and 100`),
  ],
);

export type NoticeStatus = "pending" | "received" | "reversed";
export type NoticeMatch = "unmatched" | "proposed" | "matched" | "dismissed";
export type NoticeGuess = { invoiceId: string; score: number };

/**
 * One real movement of money, grouped from the events about it (bill.com's "initiated" and
 * "received" and the bank credit). Becomes a payment on an invoice when a person approves it.
 */
export const paymentNotices = pgTable(
  "payment_notices",
  {
    id: id(),
    businessId: businessId(),
    customerId: uuid("customer_id").references(() => customers.id, { onDelete: "set null" }),
    // In `currency`: what the payer sent.
    amount: money("amount").notNull(),
    currency: text("currency").notNull(),
    // What reached the bank in the home currency, when a bank email says.
    homeAmount: money("home_amount"),
    payerName: text("payer_name"),
    reference: text("reference"),
    receivedOn: date("received_on").notNull(),
    status: text("status").$type<NoticeStatus>().notNull().default("pending"),
    matchStatus: text("match_status").$type<NoticeMatch>().notNull().default("unmatched"),
    receiptId: uuid("receipt_id").references(() => receipts.id, { onDelete: "set null" }),
    proposalId: uuid("proposal_id").references(() => proposals.id, { onDelete: "set null" }),
    bestGuesses: jsonb("best_guesses").$type<NoticeGuess[]>().notNull().default([]),
    note: text("note"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("payment_notices_business").on(t.businessId, t.receivedOn),
    check("payment_notices_status", sql`${t.status} in ('pending','received','reversed')`),
    check("payment_notices_match", sql`${t.matchStatus} in ('unmatched','proposed','matched','dismissed')`),
    check("payment_notices_amount", sql`${t.amount} > 0 and (${t.homeAmount} is null or ${t.homeAmount} > 0)`),
  ],
);

export type CloseStatus = "open" | "in_review" | "closed";

/**
 * One month's close. Closing freezes its figures (totals) and what it counted; it doesn't lock
 * the ledger (that's locked_periods, for filed quarters and years). A closed row never changes.
 */
export const closePeriods = pgTable(
  "close_periods",
  {
    id: id(),
    businessId: businessId(),
    fromDate: date("from_date").notNull(),
    toDate: date("to_date").notNull(),
    status: text("status").$type<CloseStatus>().notNull().default("open"),
    mode: text("mode").$type<"approve" | "auto">().notNull().default("approve"),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closedBy: uuid("closed_by").references(() => users.id, { onDelete: "set null" }),
    totals: jsonb("totals").$type<Record<string, unknown>>(),
    // The receipts, invoices and notices the closed pack counted, to find later changes.
    counted: jsonb("counted").$type<Record<string, unknown>>(),
    csvAttachmentId: uuid("csv_attachment_id").references(() => attachments.id, { onDelete: "set null" }),
    emailId: uuid("email_id").references(() => outboxEmails.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("close_periods_month").on(t.businessId, t.fromDate),
    check("close_periods_status", sql`${t.status} in ('open','in_review','closed')`),
    check("close_periods_mode", sql`${t.mode} in ('approve','auto')`),
    check("close_periods_range", sql`${t.fromDate} <= ${t.toDate}`),
    check("close_periods_closed", sql`(${t.status} = 'closed') = (${t.closedAt} is not null)`),
  ],
);
