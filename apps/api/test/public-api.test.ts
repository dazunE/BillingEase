import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { V1 } from "@billingease/contracts";
import { apiCalls, apiTokens, expenses, memberships, outboxEmails, proposals } from "@billingease/db/schema";
import { and, eq } from "drizzle-orm";
import { isPrivateAddress } from "../src/services/client-document";
import { handlerFor } from "../src/lib/route";
import { redirectAllowed } from "../src/public/oauth";
import { signUpWithBusiness } from "./helpers";
import { homeTestApp, seed } from "./home-helpers";

const APP = "http://localhost:3000";
const DOC_URL = "https://notes.example/oauth/client.json";
const documents: Record<string, unknown> = {
  [DOC_URL]: { client_id: DOC_URL, client_name: "Example Notes", client_uri: "https://notes.example", redirect_uris: ["https://notes.example/callback"] },
  "https://bad.example/client.json": { client_id: "https://someone-else.example/client.json", redirect_uris: ["https://bad.example/cb"] },
};

let t: Awaited<ReturnType<typeof homeTestApp>>;
beforeAll(async () => {
  t = await homeTestApp({
    config: (c) => ({ ...c, appUrl: APP, api: { dailyQuota: 40, perMinute: 1000 } }),
    clientDocument: async (url) => {
      if (!(url.toString() in documents)) throw new Error("404");
      return documents[url.toString()];
    },
  });
});
afterAll(() => t.close());

/** A call with an API token, as an outside app makes it. */
async function call(method: string, url: string, token: string | null, body?: unknown, headers: Record<string, string> = {}) {
  const res = await t.app.inject({
    method: method as "GET", url, payload: body as object,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, headers: res.headers };
}

async function form(url: string, fields: Record<string, string>) {
  const res = await t.app.inject({ method: "POST", url, payload: new URLSearchParams(fields).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } });
  return { status: res.statusCode, body: JSON.parse(res.body), headers: res.headers };
}

const expense = { spentOn: "2026-10-09", payee: "Ochre Café", categoryId: "travel", gross: 1240, vat: 0, method: "Card" };

describe("Personal access tokens and /v1", () => {
  it("reads the books with a token, and nothing without one", async () => {
    const { api, business } = await signUpWithBusiness(t.app, "uk");
    const s = seed(t.db, business.id);
    const c = await s.customer("Acme Ltd");
    const inv = await s.invoice({ customerId: c.id, number: "INV-0001", issueDate: "2026-10-01", dueDate: "2026-10-31", total: 12000 });

    const made = await api.post("/api-access/tokens", { name: "My script", scopes: ["books:read"], expiresInDays: 90 });
    expect(made.status).toBe(200);
    expect(made.body.token).toMatch(/^be_pat_/);
    expect(made.body.info).toMatchObject({ name: "My script", scopes: ["books:read"], mine: true, prefix: made.body.token.slice(0, 11) });
    const token = made.body.token as string;

    const me = await call("GET", "/v1/me", token);
    expect(me.body).toMatchObject({ business: { id: business.id, country: "uk", currency: "GBP" }, user: { role: "owner" }, scopes: ["books:read"], token: { kind: "personal", name: "My script" } });

    const list = await call("GET", "/v1/invoices?status=unpaid", token);
    expect(list.status).toBe(200);
    expect(list.body.invoices.map((i: { id: string }) => i.id)).toEqual([inv.id]);
    const one = await call("GET", `/v1/invoices/${inv.id}`, token);
    expect(one.body.number).toBe("INV-0001");

    const none = await call("GET", "/v1/invoices", null);
    expect(none.status).toBe(401);
    expect(none.headers["www-authenticate"]).toBe(`Bearer resource_metadata="${APP}/.well-known/oauth-protected-resource/v1"`);
    const wrong = await call("GET", "/v1/invoices", "be_pat_nope");
    expect(wrong.status).toBe(401);
    expect(wrong.headers["www-authenticate"]).toContain('error="invalid_token"');

    // A web session is not an API token.
    const session = await call("GET", "/v1/invoices", (await signUpWithBusiness(t.app, "uk")).token);
    expect(session.status).toBe(401);

    // Read-only means read-only.
    const p = await call("POST", "/v1/proposals", token, { kind: "expense.create", payload: expense, title: "Ochre Café, £12.40", summary: "Card receipt" });
    expect(p.status).toBe(403);
    expect(p.headers["www-authenticate"]).toContain('error="insufficient_scope", scope="books:propose"');

    // Revoked: gone at once.
    const listed = await api.get("/api-access");
    expect(listed.body.tokens).toHaveLength(1);
    expect(listed.body.calls.length).toBeGreaterThanOrEqual(3);
    expect(listed.body.calls[0]).toMatchObject({ surface: "rest", by: "My script" });
    await api.post(`/api-access/tokens/${made.body.info.id}/revoke`, {});
    expect((await call("GET", "/v1/me", token)).status).toBe(401);
    expect((await api.get("/api-access")).body.tokens).toHaveLength(0);
  });

  it("proposes, and nothing changes until a person approves", async () => {
    const { api, business } = await signUpWithBusiness(t.app, "uk");
    const token = (await api.post("/api-access/tokens", { name: "Receipts bot", scopes: ["books:read", "books:propose"], expiresInDays: null })).body.token;

    const bad = await call("POST", "/v1/proposals", token, { kind: "expense.create", payload: { ...expense, gross: -5 }, title: "Ochre Café", summary: "x" });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields)).toContain("payload.gross");

    const p = await call("POST", "/v1/proposals", token, { kind: "expense.create", payload: expense, title: "Ochre Café, £12.40", summary: "Card receipt from 9 October", confidence: 90 });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ status: "pending", agentName: "Receipts bot", proposedBy: "api_client", kind: "expense.create" });
    expect(await t.db.select().from(expenses).where(eq(expenses.businessId, business.id))).toHaveLength(0);
    // Who sent it is part of the record.
    const renamed = await t.db.update(proposals).set({ sourceName: "Someone else" }).where(eq(proposals.id, p.body.id)).then(() => null, (e: Error & { cause?: Error }) => e.cause?.message ?? e.message);
    expect(renamed).toMatch(/never changes/);

    const waiting = await api.get("/proposals");
    expect(waiting.body.proposals[0]).toMatchObject({ id: p.body.id, agentName: "Receipts bot" });
    const ok = await api.post(`/proposals/${p.body.id}/approve`, {});
    expect(ok.body.status).toBe("applied");
    const [e] = await t.db.select().from(expenses).where(eq(expenses.businessId, business.id));
    expect(e).toMatchObject({ gross: 1240, payee: "Ochre Café", createdVia: "agent", proposalId: p.body.id });
    expect((await call("GET", `/v1/proposals/${p.body.id}`, token)).body).toMatchObject({ status: "applied", appliedHref: `/app/out/expenses/${e.id}` });

    // Another business's invoice is nobody's business here.
    const other = await signUpWithBusiness(t.app, "uk");
    const theirs = await seed(t.db, other.business.id).invoice({ customerId: (await seed(t.db, other.business.id).customer()).id, issueDate: "2026-10-01", dueDate: "2026-10-31", total: 500 });
    const cross = await call("POST", "/v1/proposals", token, { kind: "receipt.create", invoiceId: theirs.id, payload: { amount: 500, receivedOn: "2026-10-10", method: "Bank transfer" }, title: "Paid", summary: "x" });
    expect(cross.status).toBe(404);
  });

  it("stops at the daily quota, and stops working when the person leaves the business", async () => {
    const { api, business, token: session } = await signUpWithBusiness(t.app, "lk");
    const token = (await api.post("/api-access/tokens", { name: "Busy", scopes: ["books:read"], expiresInDays: 30 })).body.token;
    let last = 200;
    for (let i = 0; i < 41 && last === 200; i++) last = (await call("GET", "/v1/business", token)).status;
    expect(last).toBe(429);
    const r = await call("GET", "/v1/business", token);
    expect(r.body.error.code).toBe("quota_reached");
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);

    const other = await api.post("/api-access/tokens", { name: "Second", scopes: ["books:read"], expiresInDays: 30 });
    const [u] = await t.db.select({ userId: apiTokens.userId }).from(apiTokens).where(eq(apiTokens.id, other.body.info.id));
    await t.db.delete(memberships).where(and(eq(memberships.userId, u.userId), eq(memberships.businessId, business.id)));
    expect((await call("GET", "/v1/me", other.body.token)).status).toBe(401);
    expect(session).toBeTruthy();
  });

  it("publishes an OpenAPI document made from the contracts", async () => {
    const doc = await call("GET", "/v1/openapi.json", null);
    expect(doc.status).toBe(200);
    expect(doc.body.openapi).toBe("3.1.0");
    expect(doc.body.servers).toEqual([{ url: APP }]);
    expect(doc.body.paths["/v1/invoices/{id}"].get).toMatchObject({ operationId: "get_invoice", "x-scope": "books:read" });
    expect(doc.body.paths["/v1/proposals"].post.operationId).toBe("propose");
    expect(doc.body.components.securitySchemes.oauth.flows.authorizationCode.tokenUrl).toBe(`${APP}/oauth/token`);
  });
});

// ---------------------------------------------------------------------------

const verifier = () => randomBytes(32).toString("base64url");
const challengeOf = (v: string) => createHash("sha256").update(v).digest("base64url");

/** Signs in an app the whole way: consent, code, tokens. */
async function connect(api: Awaited<ReturnType<typeof signUpWithBusiness>>["api"], clientId: string, redirectUri: string, extra: Record<string, string> = {}) {
  const v = verifier();
  const params = { response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: challengeOf(v), code_challenge_method: "S256", state: "xyz", ...extra };
  const decided = await api.post("/oauth/authorize/decide", { ...params, allow: true });
  expect(decided.status).toBe(200);
  const back = new URL(decided.body.redirect);
  expect(back.searchParams.get("state")).toBe("xyz");
  expect(back.searchParams.get("iss")).toBe(APP);
  const code = back.searchParams.get("code")!;
  const tokens = await form("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: v, ...(extra.resource ? { resource: extra.resource } : {}) });
  return { code, v, tokens };
}

describe("OAuth for outside apps", () => {
  it("describes itself the way MCP clients look for it", async () => {
    const pr = await call("GET", "/.well-known/oauth-protected-resource/mcp", null);
    expect(pr.body).toMatchObject({ resource: `${APP}/mcp`, authorization_servers: [APP], scopes_supported: ["books:read", "books:propose", "books:write"] });
    const as = await call("GET", "/.well-known/oauth-authorization-server", null);
    expect(as.body).toMatchObject({
      issuer: APP, authorization_endpoint: `${APP}/oauth/authorize`, token_endpoint: `${APP}/oauth/token`, registration_endpoint: `${APP}/oauth/register`,
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], client_id_metadata_document_supported: true,
    });
  });

  it("registers an app, asks the person, and swaps the code for tokens with PKCE", async () => {
    const { api, business } = await signUpWithBusiness(t.app, "uk");
    const reg = await call("POST", "/oauth/register", null, { client_name: "Desk Assistant", redirect_uris: ["http://127.0.0.1:33418/callback"] });
    expect(reg.status).toBe(201);
    expect(reg.body).toMatchObject({ client_name: "Desk Assistant", token_endpoint_auth_method: "none" });
    const clientId = reg.body.client_id as string;

    const check = await api.post("/oauth/authorize/check", { response_type: "code", client_id: clientId, redirect_uri: "http://127.0.0.1:50123/callback", code_challenge: challengeOf(verifier()), code_challenge_method: "S256", scope: "books:read" });
    expect(check.status).toBe(200);
    expect(check.body).toMatchObject({ client: { name: "Desk Assistant", verified: false }, scopes: ["books:read"], redirectHost: "127.0.0.1:50123", errorRedirect: null });
    expect(check.body.businesses).toEqual([{ id: business.id, name: "Harper Studio", role: "owner" }]);

    // Loopback redirects may use any port (RFC 8252).
    const { code, v, tokens } = await connect(api, clientId, "http://127.0.0.1:50123/callback", { resource: `${APP}/mcp` });
    expect(tokens.status).toBe(200);
    expect(tokens.headers["cache-control"]).toBe("no-store");
    expect(tokens.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "books:read books:propose books:write" });
    expect(tokens.body.access_token).toMatch(/^be_at_/);

    // Each code works once.
    const again = await form("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: "http://127.0.0.1:50123/callback", code_verifier: v });
    expect(again.body.error).toBe("invalid_grant");

    // The token is for the MCP server it was asked for, not the REST API.
    const mcp = await mcpCall(tokens.body.access_token, "tools/call", { name: "whoami", arguments: {} });
    expect(mcp.result.structuredContent).toMatchObject({ business: { id: business.id }, token: { kind: "access", app: "Desk Assistant" } });
    expect((await call("GET", "/v1/me", tokens.body.access_token)).status).toBe(401);

    // Refresh tokens rotate; using an old one again ends the connection.
    const r1 = await form("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.body.refresh_token, client_id: clientId });
    expect(r1.status).toBe(200);
    expect(r1.body.refresh_token).not.toBe(tokens.body.refresh_token);
    expect((await mcpCall(r1.body.access_token, "tools/call", { name: "whoami", arguments: {} })).result.isError).toBeFalsy();
    const listed = await api.get("/api-access");
    expect(listed.body.apps).toHaveLength(1);
    expect(listed.body.apps[0]).toMatchObject({ name: "Desk Assistant", mine: true });

    const reused = await form("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.body.refresh_token, client_id: clientId });
    expect(reused.body.error).toBe("invalid_grant");
    expect((await mcpRaw(r1.body.access_token, "tools/list")).status).toBe(401);
    expect((await api.get("/api-access")).body.apps).toHaveLength(0);
  });

  it("refuses a wrong verifier, a strange redirect, and requests without PKCE", async () => {
    const { api } = await signUpWithBusiness(t.app, "uk");
    const clientId = (await call("POST", "/oauth/register", null, { client_name: "Thing", redirect_uris: ["https://thing.example/cb"] })).body.client_id;

    const v = verifier();
    const decided = await api.post("/oauth/authorize/decide", { response_type: "code", client_id: clientId, redirect_uri: "https://thing.example/cb", code_challenge: challengeOf(v), code_challenge_method: "S256", allow: true });
    const code = new URL(decided.body.redirect).searchParams.get("code")!;
    const wrong = await form("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: "https://thing.example/cb", code_verifier: verifier() });
    expect(wrong.body.error).toBe("invalid_grant");

    // An address the app didn't register is shown to the person, never followed.
    const evil = await api.post("/oauth/authorize/check", { response_type: "code", client_id: clientId, redirect_uri: "https://evil.example/cb", code_challenge: challengeOf(v), code_challenge_method: "S256" });
    expect(evil.status).toBe(400);
    expect(evil.body.error.code).toBe("invalid_redirect");

    const plain = await api.post("/oauth/authorize/check", { response_type: "code", client_id: clientId, redirect_uri: "https://thing.example/cb", code_challenge: "abc", code_challenge_method: "plain" });
    expect(new URL(plain.body.errorRedirect).searchParams.get("error")).toBe("invalid_request");

    const denied = await api.post("/oauth/authorize/decide", { response_type: "code", client_id: clientId, redirect_uri: "https://thing.example/cb", code_challenge: challengeOf(v), code_challenge_method: "S256", state: "s1", allow: false });
    expect(Object.fromEntries(new URL(denied.body.redirect).searchParams)).toMatchObject({ error: "access_denied", state: "s1" });

    expect((await call("POST", "/oauth/register", null, { redirect_uris: ["http://thing.example/cb"] })).status).toBe(400);
    expect((await call("POST", "/oauth/register", null, { redirect_uris: ["javascript:alert(1)"] })).status).toBe(400);
  });

  it("knows an app by its metadata document's URL, and checks the document names itself", async () => {
    const { api } = await signUpWithBusiness(t.app, "us");
    const check = await api.post("/oauth/authorize/check", { response_type: "code", client_id: DOC_URL, redirect_uri: "https://notes.example/callback", code_challenge: challengeOf(verifier()), code_challenge_method: "S256" });
    expect(check.status).toBe(200);
    expect(check.body.client).toEqual({ name: "Example Notes", host: "notes.example", logoUri: null, verified: true });
    const { tokens } = await connect(api, DOC_URL, "https://notes.example/callback");
    expect((await call("GET", "/v1/me", tokens.body.access_token)).body.token.app).toBe("Example Notes");

    const bad = await api.post("/oauth/authorize/check", { response_type: "code", client_id: "https://bad.example/client.json", redirect_uri: "https://bad.example/cb", code_challenge: challengeOf(verifier()), code_challenge_method: "S256" });
    expect(bad.body.error.code).toBe("invalid_client");

    // Revoking from the app's side ends it too.
    await form("/oauth/revoke", { token: tokens.body.refresh_token, client_id: DOC_URL });
    expect((await call("GET", "/v1/me", tokens.body.access_token)).status).toBe(401);
  });

  it("only fetches documents from public addresses, and only redirects to safe ones", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "::1", "fd00::1", "::ffff:10.0.0.1", "0.0.0.0"]) expect(isPrivateAddress(ip)).toBe(true);
    for (const ip of ["8.8.8.8", "142.250.180.14", "2a00:1450:4009::200e"]) expect(isPrivateAddress(ip)).toBe(false);
    expect(redirectAllowed("https://app.example/cb")).toBe(true);
    expect(redirectAllowed("http://localhost:8080/cb")).toBe(true);
    expect(redirectAllowed("cursor://anysphere.cursor-retrieval/oauth/callback")).toBe(true);
    expect(redirectAllowed("http://app.example/cb")).toBe(false);
    expect(redirectAllowed("https://app.example/cb#x")).toBe(false);
    expect(redirectAllowed("data:text/html,hi")).toBe(false);
  });
});

// ---------------------------------------------------------------------------

async function mcpRaw(token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await t.app.inject({
    method: "POST", url: "/mcp",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
    payload: { jsonrpc: "2.0", id: 1, method, params },
  });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, headers: res.headers };
}
const mcpCall = async (token: string, method: string, params: Record<string, unknown> = {}) => (await mcpRaw(token, method, params)).body;

describe("MCP server", () => {
  it("answers initialize and lists the tools", async () => {
    const { api } = await signUpWithBusiness(t.app, "uk");
    const token = (await api.post("/api-access/tokens", { name: "Claude", scopes: ["books:read", "books:propose"], expiresInDays: 30 })).body.token;
    const init = await mcpRaw(token, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(init.status).toBe(200);
    expect(init.body.result).toMatchObject({ protocolVersion: "2025-11-25", serverInfo: { name: "billingease" }, capabilities: { tools: {} } });
    expect(init.body.result.instructions).toContain("minor units");

    const list = await mcpCall(token, "tools/list");
    const names = list.result.tools.map((x: { name: string }) => x.name);
    expect(names).toEqual(expect.arrayContaining(["whoami", "list_invoices", "get_invoice", "list_categories", "propose_expense", "propose_payment_received", "propose_reminder"]));
    const getInvoice = list.result.tools.find((x: { name: string }) => x.name === "get_invoice");
    expect(getInvoice.inputSchema).toMatchObject({ type: "object", required: ["id"] });
    expect(getInvoice.annotations.readOnlyHint).toBe(true);
  });

  it("reads and proposes through tools, with errors the model can act on", async () => {
    const { api, business } = await signUpWithBusiness(t.app, "uk");
    const s = seed(t.db, business.id);
    const inv = await s.invoice({ customerId: (await s.customer("Acme Ltd")).id, number: "INV-0042", issueDate: "2026-09-01", dueDate: "2026-09-30", total: 30000 });
    const token = (await api.post("/api-access/tokens", { name: "Claude", scopes: ["books:read", "books:propose"], expiresInDays: 30 })).body.token;

    const got = await mcpCall(token, "tools/call", { name: "get_invoice", arguments: { id: inv.id } });
    expect(got.result.structuredContent).toMatchObject({ number: "INV-0042", total: 30000 });
    expect(JSON.parse(got.result.content[0].text).number).toBe("INV-0042");

    const missing = await mcpCall(token, "tools/call", { name: "propose_payment_received", arguments: { invoiceId: inv.id, payload: { receivedOn: "2026-10-02" }, title: "Acme paid", summary: "Bank" } });
    expect(missing.result.isError).toBe(true);
    expect(missing.result.content[0].text).toMatch(/payload\.amount/);

    const paid = await mcpCall(token, "tools/call", {
      name: "propose_payment_received",
      arguments: { invoiceId: inv.id, payload: { amount: 30000, receivedOn: "2026-10-02", method: "Bank transfer", reference: "ACME OCT" }, title: "Acme Ltd paid INV-0042", summary: "Seen on the bank statement" },
    });
    expect(paid.result.structuredContent).toMatchObject({ kind: "receipt.create", targetId: inv.id, status: "pending", agentName: "Claude" });
    const approved = await api.post(`/proposals/${paid.result.structuredContent.id}/approve`, {});
    expect(approved.body.status).toBe("applied");
    expect((await mcpCall(token, "tools/call", { name: "get_invoice", arguments: { id: inv.id } })).result.structuredContent.status).toBe("paid");

    const logged = await t.db.select().from(apiCalls).where(and(eq(apiCalls.businessId, business.id), eq(apiCalls.surface, "mcp")));
    expect(logged.map((l) => l.operation)).toEqual(expect.arrayContaining(["get_invoice", "propose_payment_received"]));
    expect(logged.find((l) => l.operation === "propose_payment_received" && l.status === 400)).toBeTruthy();

    const readOnly = (await api.post("/api-access/tokens", { name: "Reader", scopes: ["books:read"], expiresInDays: 30 })).body.token;
    const refused = await mcpCall(readOnly, "tools/call", { name: "propose_expense", arguments: { payload: expense, title: "Ochre Café", summary: "x" } });
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toMatch(/can't suggest changes/);
  });

  it("asks for sign-in the way MCP clients expect", async () => {
    const res = await t.app.inject({ method: "POST", url: "/mcp", headers: { "content-type": "application/json" }, payload: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    expect(res.statusCode).toBe(401);
    expect(res.headers["www-authenticate"]).toBe(`Bearer resource_metadata="${APP}/.well-known/oauth-protected-resource/mcp"`);
    expect((await t.app.inject({ method: "GET", url: "/mcp" })).statusCode).toBe(405);
  });
});

// ---------------------------------------------------------------------------

describe("books:write: creating, sending and updating directly", () => {
  const lines = [{ description: "Design hours", quantityMilli: 6000, unitPrice: 5500 }, { description: "A-board artwork", quantityMilli: 1000, unitPrice: 12000 }];

  it("has a handler for every operation, wherever it was registered", () => {
    const missing = V1.filter((op) => {
      try {
        handlerFor(t.app, op.endpoint);
        return false;
      } catch {
        return true;
      }
    });
    expect(missing.map((op) => op.name)).toEqual([]);
  });

  it("never offers a delete, and keeps writes behind books:write", async () => {
    expect(V1.filter((op) => op.endpoint.method === "DELETE")).toEqual([]);
    expect(V1.filter((op) => op.endpoint.method !== "GET" && op.scope !== "books:write").map((op) => op.name)).toEqual(["propose"]);

    const { api } = await signUpWithBusiness(t.app, "uk");
    const reader = (await api.post("/api-access/tokens", { name: "Reader", scopes: ["books:read"], expiresInDays: 30 })).body.token;
    const writer = (await api.post("/api-access/tokens", { name: "Agent", scopes: ["books:read", "books:write"], expiresInDays: 30 })).body.token;

    const refused = await call("POST", "/v1/customers", reader, { name: "Ochre Café" });
    expect(refused.status).toBe(403);
    expect(refused.headers["www-authenticate"]).toContain('scope="books:write"');
    expect(refused.body.error.message).toMatch(/can't create or change records/);

    // Each token only sees the tools it may use.
    const names = async (tok: string) => (await mcpCall(tok, "tools/list")).result.tools.map((x: { name: string }) => x.name) as string[];
    const readerTools = await names(reader);
    expect(readerTools).toContain("download_invoice_pdf");
    expect(readerTools).not.toContain("create_invoice");
    expect(readerTools).not.toContain("propose_expense");
    const writerTools = await names(writer);
    expect(writerTools).toEqual(expect.arrayContaining(["create_customer", "update_customer", "create_invoice", "update_invoice", "issue_invoice", "email_invoice", "send_reminder", "record_payment", "void_invoice", "create_quote", "send_quote", "decide_quote", "create_expense", "create_bill", "pay_bill", "download_invoice_pdf"]));
    expect(writerTools.some((n) => /delete|remove/.test(n))).toBe(false);
    const tools = (await mcpCall(writer, "tools/list")).result.tools as { name: string; annotations: Record<string, boolean> }[];
    expect(tools.find((x) => x.name === "void_invoice")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.find((x) => x.name === "run_recurring_invoice")!.annotations).toMatchObject({ destructiveHint: true });
    expect(tools.find((x) => x.name === "create_customer")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.find((x) => x.name === "list_invoices")!.annotations).toMatchObject({ readOnlyHint: true });

    // And a write tool called anyway is refused.
    const tried = await mcpCall(reader, "tools/call", { name: "create_customer", arguments: { name: "Ochre Café" } });
    expect(tried.result.isError).toBe(true);
    expect(tried.result.content[0].text).toMatch(/can't create or change records/);
  });

  it("runs the whole invoice life over MCP: customer, draft, edit, send, PDF, nudge, payment", async () => {
    const { api, business } = await signUpWithBusiness(t.app, "uk");
    const token = (await api.post("/api-access/tokens", { name: "Claude", scopes: ["books:read", "books:write"], expiresInDays: 30 })).body.token;
    const tool = async (name: string, args: Record<string, unknown>) => {
      const r = (await mcpCall(token, "tools/call", { name, arguments: args })).result;
      if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
      return r;
    };

    const c = (await tool("create_customer", { name: "Ochre Café", email: "sam@ochrecafe.co.uk" })).structuredContent;
    expect(c).toMatchObject({ name: "Ochre Café", email: "sam@ochrecafe.co.uk" });
    const updated = (await tool("update_customer", { id: c.id, name: "Ochre Café Ltd", email: "sam@ochrecafe.co.uk", phone: "020 7946 0000" })).structuredContent;
    expect(updated).toMatchObject({ name: "Ochre Café Ltd", phone: "020 7946 0000" });

    const draft = (await tool("create_invoice", { customerId: c.id, issueDate: "2026-09-01", dueDate: "2026-09-15", lines })).structuredContent;
    expect(draft).toMatchObject({ status: "draft", number: null, total: 45000 });
    const edited = (await tool("update_invoice", { id: draft.id, customerId: c.id, issueDate: "2026-09-01", dueDate: "2026-09-15", notes: "Thanks!", lines })).structuredContent;
    expect(edited.notes).toBe("Thanks!");

    const issued = (await tool("issue_invoice", { id: draft.id, email: true })).structuredContent;
    expect(issued).toMatchObject({ status: "sent", emailed: true, number: "HS-0001" });
    const mail = await t.db.select().from(outboxEmails).where(and(eq(outboxEmails.businessId, business.id), eq(outboxEmails.attachInvoiceId, draft.id)));
    expect(mail.map((m) => m.subject)).toContain("Invoice HS-0001 from Harper Studio");
    await tool("email_invoice", { id: draft.id, message: "Here it is again" });

    // The PDF comes back as a file the client can save.
    const pdf = await tool("download_invoice_pdf", { id: draft.id });
    expect(pdf.structuredContent).toMatchObject({ filename: expect.stringMatching(/HS-0001.*\.pdf$/), contentType: "application/pdf" });
    const blob = pdf.content.find((x: { type: string }) => x.type === "resource").resource;
    expect(blob.mimeType).toBe("application/pdf");
    expect(Buffer.from(blob.blob, "base64").subarray(0, 5).toString()).toBe("%PDF-");

    // A nudge about the late invoice.
    const nudged = (await tool("send_reminder", { id: draft.id })).structuredContent;
    expect(nudged).toMatchObject({ emailed: true });
    expect((await tool("get_invoice", { id: draft.id })).structuredContent.remindersSent).toBe(1);

    // Paid in part, then the rest.
    const part = (await tool("record_payment", { id: draft.id, amount: 20000, receivedOn: "2026-10-02", method: "Bank transfer" })).structuredContent;
    expect(part).toMatchObject({ status: "part_paid", open: 25000 });
    const paid = (await tool("record_payment", { id: draft.id, amount: 25000, receivedOn: "2026-10-03", method: "Bank transfer" })).structuredContent;
    expect(paid.status).toBe("paid");

    // It all shows in the call log as MCP calls from this token.
    const logged = await t.db.select().from(apiCalls).where(and(eq(apiCalls.businessId, business.id), eq(apiCalls.surface, "mcp")));
    expect(logged.map((l) => l.operation)).toEqual(expect.arrayContaining(["create_invoice", "issue_invoice", "send_reminder", "record_payment", "download_invoice_pdf"]));
  });

  it("does the same over REST, with the PDF as a file", async () => {
    const { api } = await signUpWithBusiness(t.app, "uk");
    const token = (await api.post("/api-access/tokens", { name: "Script", scopes: ["books:read", "books:write"], expiresInDays: 30 })).body.token;
    const c = (await call("POST", "/v1/customers", token, { name: "Acme Ltd" })).body;
    const d = await call("POST", "/v1/invoices", token, { customerId: c.id, issueDate: "2026-10-01", lines });
    expect(d.status).toBe(200);
    const sent = await call("POST", `/v1/invoices/${d.body.id}/issue`, token, { email: false });
    expect(sent.body).toMatchObject({ status: "sent", emailed: false });

    const pdf = await t.app.inject({ method: "GET", url: `/v1/invoices/${d.body.id}/pdf`, headers: { authorization: `Bearer ${token}` } });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.headers["content-disposition"]).toMatch(/^attachment; filename=".+\.pdf"$/);
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");

    const voided = await call("POST", `/v1/invoices/${d.body.id}/void`, token, { reason: "Sent to the wrong customer" });
    expect(voided.body.status).toBe("void");

    // Quotes: draft, send, accept, turn into an invoice.
    const q = (await call("POST", "/v1/quotes", token, { customerId: c.id, issueDate: "2026-10-01", lines })).body;
    await call("POST", `/v1/quotes/${q.id}/send`, token, { email: false });
    expect((await call("POST", `/v1/quotes/${q.id}/decision`, token, { decision: "accepted" })).body.status).toBe("accepted");
    const conv = await call("POST", `/v1/quotes/${q.id}/convert`, token, {});
    expect((await call("GET", `/v1/invoices/${conv.body.invoiceId}`, token)).body).toMatchObject({ status: "draft", total: 45000 });

    // Going out: an expense, and a bill paid.
    const ex = await call("POST", "/v1/out/expenses", token, expense);
    expect(ex.status).toBe(200);
    const bill = await call("POST", "/v1/out/bills", token, { supplierName: "Paper Co", billDate: "2026-10-01", dueDate: "2026-10-31", lines: [{ description: "Posters", categoryId: "advertising", net: 5000 }] });
    expect(bill.status).toBe(200);
    const pb = await call("POST", `/v1/out/bills/${bill.body.id}/payments`, token, { amount: 5000, paidOn: "2026-10-05", method: "Bank transfer" });
    expect(pb.body.status).toBe("paid");

    // No delete route exists on /v1.
    expect((await call("DELETE", `/v1/invoices/${conv.body.invoiceId}`, token)).status).toBe(404);
    expect((await call("DELETE", `/v1/out/expenses/${ex.body.id}`, token)).status).toBe(404);
  });

  it("connects a hosted assistant (like Grok) that registers itself and asks for no BillingEase scopes", async () => {
    const { api } = await signUpWithBusiness(t.app, "uk");
    const redirect = "https://assistant.example/connectors/oauth/callback";
    const reg = await call("POST", "/oauth/register", null, { client_name: "Grok", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], token_endpoint_auth_method: "none" });
    expect(reg.status).toBe(201);
    const v = verifier();
    const params = { response_type: "code", client_id: reg.body.client_id, redirect_uri: redirect, code_challenge: challengeOf(v), code_challenge_method: "S256", state: "g1", scope: "openid offline_access", resource: `${APP}/mcp` };
    const check = await api.post("/oauth/authorize/check", params);
    expect(check.body).toMatchObject({ errorRedirect: null, scopes: ["books:read", "books:propose", "books:write"] });
    // The consent screen leaves writing unticked: the person allows read and propose.
    const decided = await api.post("/oauth/authorize/decide", { ...params, allow: true, grant: ["books:read", "books:propose"] });
    const code = new URL(decided.body.redirect).searchParams.get("code")!;
    const tokens = await form("/oauth/token", { grant_type: "authorization_code", code, client_id: reg.body.client_id, redirect_uri: redirect, code_verifier: v, resource: `${APP}/mcp` });
    expect(tokens.body.scope).toBe("books:read books:propose");
    // Resending its first scopes (or all of ours) on refresh keeps what was granted, never more.
    const r1 = await form("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.body.refresh_token, client_id: reg.body.client_id, scope: "openid offline_access" });
    expect(r1.body.scope).toBe("books:read books:propose");
    const r2 = await form("/oauth/token", { grant_type: "refresh_token", refresh_token: r1.body.refresh_token, client_id: reg.body.client_id, scope: "books:read books:write" });
    expect(r2.body.scope).toBe("books:read");
    const tools = (await mcpCall(r2.body.access_token, "tools/list")).result.tools.map((x: { name: string }) => x.name);
    expect(tools).toContain("list_invoices");
    expect(tools).not.toContain("create_invoice");
  });

  it("lets the person allow less than the app asked for", async () => {
    const { api } = await signUpWithBusiness(t.app, "uk");
    const reg = await call("POST", "/oauth/register", null, { client_name: "Cautious", redirect_uris: ["http://127.0.0.1:40000/cb"] });
    const v = verifier();
    const params = { response_type: "code", client_id: reg.body.client_id, redirect_uri: "http://127.0.0.1:40000/cb", code_challenge: challengeOf(v), code_challenge_method: "S256" };
    const check = await api.post("/oauth/authorize/check", params);
    expect(check.body.scopes).toEqual(["books:read", "books:propose", "books:write"]);
    const decided = await api.post("/oauth/authorize/decide", { ...params, allow: true, grant: ["books:read"] });
    const code = new URL(decided.body.redirect).searchParams.get("code")!;
    const tokens = await form("/oauth/token", { grant_type: "authorization_code", code, client_id: reg.body.client_id, redirect_uri: "http://127.0.0.1:40000/cb", code_verifier: v });
    expect(tokens.body.scope).toBe("books:read");
    // Ticking nothing the app asked for is refused.
    const none = await api.post("/oauth/authorize/decide", { ...params, scope: "books:read", allow: true, grant: ["books:write"] });
    expect(none.status).toBe(400);
  });
});
