import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { allowPurge, connect, type DbHandle } from "../src";
import { businesses, closePeriods, inboundEmails } from "../src/schema";

let h: DbHandle;
let biz: string;

beforeAll(async () => {
  h = await connect({ pgliteDir: "memory://" });
  const [b] = await h.db.insert(businesses).values({
    country: "lk", currency: "LKR", name: "Test", kind: "sole_proprietor", ownerName: "A", basis: "accrual", termsDays: 30,
  }).returning();
  biz = b.id;
});
afterAll(() => h.close());

describe("monthly close in the database", () => {
  it("lets an open close change, but never a closed one", async () => {
    const [c] = await h.db.insert(closePeriods).values({ businessId: biz, fromDate: "2026-12-01", toDate: "2026-12-31" }).returning();
    await h.db.update(closePeriods).set({ status: "in_review" }).where(eq(closePeriods.id, c.id));
    await h.db.update(closePeriods).set({ status: "closed", closedAt: new Date(), totals: { received: 1 } }).where(eq(closePeriods.id, c.id));
    await expect(h.db.update(closePeriods).set({ totals: { received: 2 } }).where(eq(closePeriods.id, c.id))).rejects.toThrow();
    await expect(h.db.delete(closePeriods).where(eq(closePeriods.id, c.id))).rejects.toThrow();
  });

  it("keeps one close per month, and a status that matches its closed date", async () => {
    await expect(h.db.insert(closePeriods).values({ businessId: biz, fromDate: "2026-12-01", toDate: "2026-12-31" })).rejects.toThrow();
    await expect(h.db.insert(closePeriods).values({ businessId: biz, fromDate: "2026-11-01", toDate: "2026-11-30", status: "closed" })).rejects.toThrow();
  });

  it("keeps a forwarded email once, by its Message-ID", async () => {
    const row = { businessId: biz, messageId: "<abc@bill.com>", subject: "Payment received", senderCheck: "verified" as const };
    await h.db.insert(inboundEmails).values(row);
    await expect(h.db.insert(inboundEmails).values(row)).rejects.toThrow();
    await h.db.insert(inboundEmails).values({ ...row, messageId: null });
    await h.db.insert(inboundEmails).values({ ...row, messageId: null });
  });

  it("deletes everything with its business", async () => {
    await h.db.transaction(async (tx) => {
      await allowPurge(tx);
      await tx.delete(businesses).where(eq(businesses.id, biz));
    });
    expect(await h.db.select().from(closePeriods)).toEqual([]);
  });
});
