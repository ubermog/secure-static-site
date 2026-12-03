import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const PAGES = ["/", "/kontakt", "/kontakt-danke", "/kontakt-fehler", "/impressum", "/datenschutz"];

/** Collects console errors (CSP violations end up there) and requests that leave our origin. */
function watch(page: Page, origin: string) {
  const consoleErrors: string[] = [];
  const foreignRequests: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  page.on("request", (request) => {
    const url = request.url();
    if (!url.startsWith(origin) && !url.startsWith("data:")) foreignRequests.push(url);
  });
  return { consoleErrors, foreignRequests };
}

for (const scheme of ["light", "dark"] as const) {
  test.describe(`${scheme} mode`, () => {
    test.use({ colorScheme: scheme });

    for (const path of PAGES) {
      test(`${path}: WCAG 2.2 AA (axe), no CSP errors, no third-party requests`, async ({ page, baseURL }) => {
        const seen = watch(page, baseURL ?? "");
        const response = await page.goto(path);
        expect(response?.status()).toBe(200);
        await page.evaluate(() => document.fonts.ready);

        const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
        expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
        // Colour contrast must actually be measured, not skipped as "incomplete".
        expect(results.incomplete.filter((r) => r.id === "color-contrast").flatMap((r) => r.nodes.map((n) => n.target.join(" ")))).toEqual([]);

        expect(seen.consoleErrors).toEqual([]);
        expect(seen.foreignRequests).toEqual([]);
      });
    }
  });
}

test("every page sends the security headers", async ({ request }) => {
  for (const path of PAGES) {
    const response = await request.get(path);
    const headers = response.headers();
    expect(headers["content-security-policy"], path).toContain("default-src 'none'");
    expect(headers["strict-transport-security"], path).toContain("max-age=63072000");
    expect(headers["x-content-type-options"], path).toBe("nosniff");
    expect(headers["x-robots-tag"], path).toBe("noindex, nofollow");
  }
});

test("the JSON-LD block runs under the CSP (hash matches)", async ({ page }) => {
  const violations: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy/i.test(message.text())) violations.push(message.text());
  });
  await page.goto("/");
  const data = await page.locator('script[type="application/ld+json"]').textContent();
  expect(JSON.parse(data ?? "{}")["@type"]).toBe("WebSite");
  expect(violations).toEqual([]);
});

test("unknown paths get the 404 page with status 404", async ({ page }) => {
  const response = await page.goto("/gibt-es-nicht");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Diese Seite gibt es nicht.");
});

test("keyboard: the skip link is the first stop and moves focus to the content", async ({ page }) => {
  await page.goto("/");
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Zum Inhalt springen" });
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#inhalt$/);
});

test("internal links have no .html suffix and all resolve", async ({ page, request }) => {
  await page.goto("/");
  const hrefs = await page.locator("a[href^='/']").evaluateAll((links) => links.map((link) => link.getAttribute("href") ?? ""));
  for (const href of new Set(hrefs)) {
    expect(href, href).not.toMatch(/\.html(#|$)/);
    expect((await request.get(href.split("#")[0] || "/")).status(), href).toBe(200);
  }
});

test.describe("contact form (no JavaScript, demo mode)", () => {
  test("a valid enquiry ends on the thank-you page", async ({ page }) => {
    await page.goto("/kontakt");
    await page.getByLabel("Name").fill("Erika Musterfrau");
    await page.getByLabel("E-Mail-Adresse").fill("erika@example.org");
    await page.getByLabel("Ihr Vorhaben").fill("Einbauschrank unter der Dachschräge, 3,20 m breit.");
    await page.getByRole("button", { name: "Anfrage senden" }).click();
    await expect(page).toHaveURL(/\/kontakt-danke$/);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Danke");
  });

  test("the browser blocks an empty form before it is sent", async ({ page }) => {
    await page.goto("/kontakt");
    await page.getByRole("button", { name: "Anfrage senden" }).click();
    await expect(page).toHaveURL(/\/kontakt$/);
    expect(await page.getByLabel("Name").evaluate((input: HTMLInputElement) => input.validity.valueMissing)).toBe(true);
  });

  test("invalid input that bypasses the browser ends on the error page", async ({ page, baseURL }) => {
    await page.goto("/kontakt");
    const response = await page.request.post("/api/contact", {
      headers: { origin: baseURL ?? "" },
      form: { name: "Erika", email: "kein-at-zeichen", message: "Hallo Welt, hier ist eine Anfrage." },
      maxRedirects: 0
    });
    expect(response.status()).toBe(303);
    expect(response.headers().location).toMatch(/\/kontakt-fehler$/);
  });

  test("a post from a foreign origin is refused", async ({ request }) => {
    const response = await request.post("/api/contact", {
      headers: { origin: "https://evil.example" },
      form: { name: "Erika", email: "erika@example.org", message: "Hallo Welt, hier ist eine Anfrage." },
      maxRedirects: 0
    });
    expect(response.status()).toBe(403);
  });
});

test("layout holds at 320 px: no horizontal scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  for (const path of ["/", "/kontakt"]) {
    await page.goto(path);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, path).toBeLessThanOrEqual(0);
  }
});
