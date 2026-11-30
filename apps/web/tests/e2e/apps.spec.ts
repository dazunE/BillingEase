import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";

/**
 * Outside apps, through the web app's public address: a personal token for a script, and an
 * AI assistant connecting over OAuth (consent screen in the browser) to the MCP server.
 */

const API = "http://127.0.0.1:4200";
const WEB = "http://127.0.0.1:3200";

test("a script's token and an assistant's OAuth sign-in both reach the books, and only suggest", async ({ page, request, context }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  // An owner with a US business, signed in.
  const email = `apps-${Date.now()}@example.com`;
  const signUp = await (await request.post(`${API}/auth/sign-up`, { data: { name: "Jordan Lee", email, password: "correct horse battery" } })).json();
  const biz = await request.post(`${API}/businesses`, {
    headers: { authorization: `Bearer ${signUp.token}` },
    data: { country: "us", kind: "sole_proprietor", name: "Harbor Lane LLC", ownerName: "Jordan Lee", taxId: "12-3456789", vatRegistered: false },
  });
  expect(biz.ok()).toBe(true);
  await context.addCookies([{ name: "be_session", value: signUp.token, url: WEB }]);

  // Settings → Apps and API: make a read-only token.
  await page.goto("/app/settings/apps");
  await expect(page.getByRole("heading", { name: "Apps and API" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "MCP server", exact: true })).toHaveValue(`${WEB}/mcp`);
  await page.getByRole("textbox", { name: /^Name/ }).fill("Monthly report");
  await page.getByRole("button", { name: "Make a token" }).click();
  const tokenField = page.getByRole("textbox", { name: "Token", exact: true });
  await expect(tokenField).toBeVisible();
  const pat = await tokenField.inputValue();
  expect(pat).toMatch(/^be_pat_/);

  // The script calls the public address; the web app forwards it to the API.
  const me = await request.get(`${WEB}/v1/me`, { headers: { authorization: `Bearer ${pat}` } });
  expect(await me.json()).toMatchObject({ business: { name: "Harbor Lane LLC", currency: "USD" }, scopes: ["books:read"] });
  const nope = await request.post(`${WEB}/v1/proposals`, { headers: { authorization: `Bearer ${pat}` }, data: { kind: "expense.create" } });
  expect(nope.status()).toBe(403);
  expect(nope.headers()["www-authenticate"]).toContain("insufficient_scope");
  expect((await request.get(`${WEB}/v1/openapi.json`)).ok()).toBe(true);

  // An assistant finds the sign-in from a 401, registers, and sends the owner to the consent screen.
  const unauth = await request.post(`${WEB}/mcp`, { data: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  expect(unauth.status()).toBe(401);
  const metaUrl = /resource_metadata="([^"]+)"/.exec(unauth.headers()["www-authenticate"])![1];
  const resource = await (await request.get(metaUrl)).json();
  const as = await (await request.get(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
  expect(as.authorization_endpoint).toBe(`${WEB}/oauth/authorize`);
  const reg = await (await request.post(as.registration_endpoint, { data: { client_name: "Desk Assistant", redirect_uris: ["http://127.0.0.1:47123/callback"] } })).json();

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = new URL(as.authorization_endpoint);
  for (const [k, v] of Object.entries({ response_type: "code", client_id: reg.client_id, redirect_uri: "http://127.0.0.1:47123/callback", code_challenge: challenge, code_challenge_method: "S256", state: "st8", resource: resource.resource, scope: "books:read books:propose" })) {
    authorize.searchParams.set(k, v);
  }
  // Nothing listens on the assistant's port: catch the redirect instead.
  let callback = "";
  await page.route("http://127.0.0.1:47123/**", (route) => {
    callback = route.request().url();
    return route.fulfill({ status: 200, body: "ok" });
  });
  await page.goto(authorize.toString());
  await expect(page.getByRole("heading", { name: "Desk Assistant wants to work with your books" })).toBeVisible();
  await expect(page.getByText("Not confirmed")).toBeVisible();
  await expect(page.getByText("Suggest changes for you to approve")).toBeVisible();
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await expect.poll(() => callback).toContain("code=");
  const back = new URL(callback);
  expect(back.searchParams.get("state")).toBe("st8");

  const tokens = await (await request.post(as.token_endpoint, {
    form: { grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: reg.client_id, redirect_uri: "http://127.0.0.1:47123/callback", code_verifier: verifier, resource: resource.resource },
  })).json();
  expect(tokens.access_token).toMatch(/^be_at_/);

  // The assistant suggests an expense over MCP; the owner sees it waiting.
  const mcp = await request.post(`${WEB}/mcp`, {
    headers: { authorization: `Bearer ${tokens.access_token}`, accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
    data: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "propose_expense", arguments: {
      title: "Staples, $53.75", summary: "Printer paper, from the receipt in my email",
      payload: { spentOn: "2026-10-09", payee: "Staples", categoryId: "supplies", gross: 5375, vat: 0, method: "Card" },
    } } },
  });
  const body = await mcp.json();
  expect(body.result.structuredContent).toMatchObject({ status: "pending", agentName: "Desk Assistant" });

  await page.goto("/app/check");
  await expect(page.getByText("Staples, $53.75")).toBeVisible();
  await page.goto("/app/settings/apps");
  await expect(page.getByText("Desk Assistant", { exact: false }).first()).toBeVisible();
  await page.getByRole("button", { name: "Disconnect Desk Assistant" }).click();
  await expect(page.getByText("No apps connected.")).toBeVisible();
  const after = await request.post(`${WEB}/mcp`, { headers: { authorization: `Bearer ${tokens.access_token}` }, data: { jsonrpc: "2.0", id: 3, method: "tools/list" } });
  expect(after.status()).toBe(401);

  expect(errors).toEqual([]);
});

test("an assistant allowed to write makes, sends and downloads an invoice; the person can allow less", async ({ page, request, context }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const email = `writer-${Date.now()}@example.com`;
  const signUp = await (await request.post(`${API}/auth/sign-up`, { data: { name: "Ellie Harper", email, password: "correct horse battery" } })).json();
  const biz = await (await request.post(`${API}/businesses`, {
    headers: { authorization: `Bearer ${signUp.token}` },
    data: { country: "uk", kind: "sole_trader", name: "Harper Studio", ownerName: "Ellie Harper", vatRegistered: false },
  })).json();
  await context.addCookies([{ name: "be_session", value: signUp.token, url: WEB }]);

  // The consent screen: writing starts unticked, so allowing as it stands gives the rest.
  const reg = await (await request.post(`${WEB}/oauth/register`, { data: { client_name: "Careful Assistant", redirect_uris: ["http://127.0.0.1:47124/callback"] } })).json();
  const verifier = randomBytes(32).toString("base64url");
  const authorize = new URL(`${WEB}/oauth/authorize`);
  for (const [k, v] of Object.entries({ response_type: "code", client_id: reg.client_id, redirect_uri: "http://127.0.0.1:47124/callback", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "w1", resource: `${WEB}/mcp` })) {
    authorize.searchParams.set(k, v);
  }
  let callback = "";
  await page.route("http://127.0.0.1:47124/**", (route) => {
    callback = route.request().url();
    return route.fulfill({ status: 200, body: "ok" });
  });
  await page.goto(authorize.toString());
  const write = page.getByRole("checkbox", { name: /Create, change and send records/ });
  await expect(write).not.toBeChecked();
  await expect(page.getByRole("checkbox", { name: /Read your books/ })).toBeChecked();
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await expect.poll(() => callback).toContain("code=");
  const granted = await (await request.post(`${WEB}/oauth/token`, {
    form: { grant_type: "authorization_code", code: new URL(callback).searchParams.get("code")!, client_id: reg.client_id, redirect_uri: "http://127.0.0.1:47124/callback", code_verifier: verifier, resource: `${WEB}/mcp` },
  })).json();
  expect(granted.scope).toBe("books:read books:propose");

  // A token that may write, used over MCP through the public address.
  const made = await request.post(`${API}/api-access/tokens`, {
    headers: { authorization: `Bearer ${signUp.token}`, "x-business-id": biz.id },
    data: { name: "Agent", scopes: ["books:read", "books:write"], expiresInDays: 30 },
  });
  expect(made.ok()).toBe(true);
  const token = (await made.json()).token as string;
  const tool = async (name: string, args: Record<string, unknown>) => {
    const res = await request.post(`${WEB}/mcp`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
      data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    });
    const body = await res.json();
    expect(body.result.isError, `${name}: ${JSON.stringify(body.result.content)}`).toBeFalsy();
    return body.result;
  };
  const customer = (await tool("create_customer", { name: "Ochre Café", email: "sam@ochrecafe.co.uk" })).structuredContent;
  const draft = (await tool("create_invoice", { customerId: customer.id, issueDate: "2026-10-01", lines: [{ description: "Logo design", quantityMilli: 1000, unitPrice: 45000 }] })).structuredContent;
  const issued = (await tool("issue_invoice", { id: draft.id, email: true })).structuredContent;
  expect(issued).toMatchObject({ status: "sent", emailed: true });
  const file = await tool("download_invoice_pdf", { id: draft.id });
  expect(file.content.find((c: { type: string }) => c.type === "resource").resource.mimeType).toBe("application/pdf");

  // The same PDF over REST, as a file.
  const pdf = await request.get(`${WEB}/v1/invoices/${draft.id}/pdf`, { headers: { authorization: `Bearer ${token}` } });
  expect(pdf.headers()["content-type"]).toBe("application/pdf");
  expect(pdf.headers()["content-disposition"]).toContain(".pdf");
  expect((await pdf.body()).subarray(0, 5).toString()).toBe("%PDF-");

  // The owner sees it in the app.
  await page.goto(`/app/in/invoices/${draft.id}`);
  await expect(page.getByText("Ochre Café").first()).toBeVisible();
  expect(errors).toEqual([]);
});
