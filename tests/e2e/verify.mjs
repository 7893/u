import assert from "node:assert/strict";

const origin = (process.env.U_ORIGIN || "").replace(/\/$/, "");
const pass = process.env.U_PASS || "";
const adminPass = process.env.U_ADMIN_PASS || "";
const playwrightPath = process.env.PLAYWRIGHT_PATH || "/home/ubuntu/suizhou/node_modules/playwright/index.mjs";

if (!origin || !pass) {
  console.log("Skipping live E2E: set U_ORIGIN and U_PASS to run against a deployed host.");
  process.exit(0);
}

const { chromium } = await import(playwrightPath);
const browser = await chromium.launch({ headless: true });

try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (m) => {
    if (m.type() === "error" && !m.text().includes("401")) errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(`${origin}/u/`, { waitUntil: "networkidle" });
  await page.fill("#pwd-input", pass);
  await page.click("#btn-unlock");
  await page.waitForSelector("#view-ws:not([hidden])", { timeout: 10000 });
  await page.waitForSelector("#delivery-root details, #delivery-root .delivery-state", { timeout: 10000 });

  // Verify friends never see Admin bar or Delete button
  assert.equal(await page.locator("#admin-space-wrap").isVisible(), false, "friend must not see admin bar");
  assert.equal(await page.locator(".receipt-btn.is-danger").count(), 0, "friend must not see delete button");

  if (adminPass) {
    await page.click("#btn-lock");
    await page.waitForSelector("#view-gate:not([hidden])", { timeout: 10000 });
    await page.fill("#pwd-input", adminPass);
    await page.click("#btn-unlock");
    await page.waitForSelector("#admin-space-wrap:not([hidden])", { timeout: 10000 });
  }

  assert.deepEqual(errors, []);
  console.log("E2E OK");
} finally {
  await browser.close();
}
