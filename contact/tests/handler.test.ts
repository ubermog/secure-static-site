import { describe, expect, it, vi } from "vitest";
import { handleContact, LIMITS, type ContactEnv } from "../src/handler.js";
import type { SmtpConfig, SmtpMail } from "../src/smtp.js";

const SITE = "https://demo.example";
const ENV: ContactEnv = {
  SMTP_HOST: "smtp.example.com",
  SMTP_USER: "werkstatt@example.com",
  SMTP_PASS: "secret",
  CONTACT_TO: "inbox@example.com"
};
const VALID = { name: "Erika Musterfrau", email: "erika@example.org", message: "Einbauschrank unter der Dachschräge, 3,20 m breit." };

function request(fields: Record<string, string>, { origin = SITE, method = "POST" }: { origin?: string | null; method?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (origin) headers.origin = origin;
  return new Request(`${SITE}/api/contact`, {
    method,
    headers,
    ...(method === "POST" ? { body: new URLSearchParams(fields).toString() } : {})
  });
}

function recorder() {
  const calls: { config: SmtpConfig; mail: SmtpMail }[] = [];
  const send = vi.fn(async (config: SmtpConfig, mail: SmtpMail) => {
    calls.push({ config, mail });
  });
  return { send, calls };
}

const location = (response: Response) => response.headers.get("location");

describe("handleContact", () => {
  it("valid request: sends one mail with Reply-To set to the visitor and redirects to the thank-you page", async () => {
    const { send, calls } = recorder();
    const response = await handleContact(request(VALID), ENV, send);

    expect(response.status).toBe(303);
    expect(location(response)).toBe(`${SITE}/kontakt-danke`);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.config).toEqual({ host: "smtp.example.com", port: 465, user: "werkstatt@example.com", pass: "secret" });
    expect(calls[0]?.mail).toMatchObject({ fromAddr: "werkstatt@example.com", to: "inbox@example.com", replyTo: "erika@example.org" });
    expect(calls[0]?.mail.text).toContain(VALID.message);
  });

  it("demo mode: validates, never sends, still thanks the visitor", async () => {
    const { send } = recorder();
    const response = await handleContact(request(VALID), { DEMO_MODE: "1" }, send);
    expect(location(response)).toBe(`${SITE}/kontakt-danke`);
    expect(send).not.toHaveBeenCalled();
  });

  it("demo mode still rejects invalid input", async () => {
    const { send } = recorder();
    const response = await handleContact(request({ ...VALID, email: "no-at-sign" }), { DEMO_MODE: "1" }, send);
    expect(location(response)).toBe(`${SITE}/kontakt-fehler`);
  });

  it.each([
    ["missing Origin header", null],
    ["foreign origin", "https://evil.example"],
    ["same host over http", "http://demo.example"]
  ])("%s → 403, nothing sent", async (_, origin) => {
    const { send } = recorder();
    const response = await handleContact(request(VALID, { origin }), ENV, send);
    expect(response.status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });

  it("accepts an extra origin from ALLOWED_ORIGINS", async () => {
    const { send } = recorder();
    const response = await handleContact(
      request(VALID, { origin: "https://www.custom-domain.example" }),
      { ...ENV, ALLOWED_ORIGINS: "https://custom-domain.example, https://www.custom-domain.example" },
      send
    );
    expect(location(response)).toBe(`${SITE}/kontakt-danke`);
  });

  it("rejects other methods", async () => {
    const { send } = recorder();
    expect((await handleContact(request(VALID, { method: "GET" }), ENV, send)).status).toBe(405);
  });

  it("rejects oversized bodies before parsing", async () => {
    const { send } = recorder();
    const response = await handleContact(request({ ...VALID, message: "x".repeat(LIMITS.body) }), ENV, send);
    expect(response.status).toBe(413);
    expect(send).not.toHaveBeenCalled();
  });

  it("honeypot filled: answers like a success, sends nothing", async () => {
    const { send } = recorder();
    const response = await handleContact(request({ ...VALID, website: "https://spam.example" }), ENV, send);
    expect(location(response)).toBe(`${SITE}/kontakt-danke`);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["empty name", { name: "" }],
    ["name too long", { name: "x".repeat(LIMITS.name + 1) }],
    ["line break in the name (header injection)", { name: "Erika\r\nBcc: x@y.z" }],
    ["invalid e-mail", { email: "erika.example.org" }],
    ["line break in the e-mail", { email: "erika@example.org\nBcc: x@y.z" }],
    ["message too short", { message: "Hallo" }],
    ["message too long", { message: "x".repeat(LIMITS.messageMax + 1) }]
  ])("%s → error page, nothing sent", async (_, change) => {
    const { send } = recorder();
    const response = await handleContact(request({ ...VALID, ...change }), ENV, send);
    expect(location(response)).toBe(`${SITE}/kontakt-fehler`);
    expect(send).not.toHaveBeenCalled();
  });

  it("incomplete configuration outside demo mode → error page, nothing sent", async () => {
    const { send } = recorder();
    const response = await handleContact(request(VALID), { ...ENV, SMTP_PASS: "" }, send);
    expect(location(response)).toBe(`${SITE}/kontakt-fehler`);
    expect(send).not.toHaveBeenCalled();
  });

  it("sending fails → error page, and the log contains no visitor data", async () => {
    const errors: unknown[][] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });
    const response = await handleContact(request(VALID), ENV, async () => {
      throw new Error("SMTP: unexpected reply 535 Authentication failed");
    });
    spy.mockRestore();

    expect(location(response)).toBe(`${SITE}/kontakt-fehler`);
    const logged = JSON.stringify(errors);
    expect(logged).not.toContain(VALID.email);
    expect(logged).not.toContain(VALID.name);
  });
});
