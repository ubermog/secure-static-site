// Contact form endpoint. Runs as a Cloudflare Pages Function (functions/api/contact.ts) and, for
// the end-to-end tests, inside a plain Node server. No client-side JavaScript: the form posts,
// the answer is always a 303 redirect to a static page.

import type { SmtpConfig, SmtpMail } from "./smtp.js";

export interface ContactEnv {
  /** "1" = validate and redirect, but never send. The public demo runs like this. */
  DEMO_MODE?: string;
  /** Mailbox that sends (login and sender address). */
  SMTP_USER?: string;
  /** Password of that mailbox. Secret, never in the repository. */
  SMTP_PASS?: string;
  SMTP_HOST?: string;
  /** Default 465 (implicit TLS). */
  SMTP_PORT?: string;
  /** Where the message goes. */
  CONTACT_TO?: string;
  /** Extra allowed origins, comma-separated (e.g. a custom domain). The site's own origin is always allowed. */
  ALLOWED_ORIGINS?: string;
}

export type Sender = (config: SmtpConfig, mail: SmtpMail) => Promise<void>;

export const LIMITS = { body: 20_000, name: 100, email: 254, messageMin: 10, messageMax: 5000 } as const;

const PAGES = { thanks: "/kontakt-danke", error: "/kontakt-fehler" } as const;
const LINE_BREAK = /[\r\n]/;
// Deliberately simple: one @, no whitespace, a dot in the domain. The SMTP layer checks again, stricter.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ContactMessage {
  name: string;
  email: string;
  message: string;
}

function originAllowed(request: Request, env: ContactEnv): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  if (origin === new URL(request.url).origin) return true;
  const extra = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return extra.includes(origin);
}

function redirect(request: Request, path: string): Response {
  return new Response(null, {
    status: 303,
    headers: { location: new URL(path, request.url).toString(), "cache-control": "no-store" }
  });
}

function plain(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }
  });
}

export function validate(form: FormData): ContactMessage | null {
  const field = (key: string) => {
    const value = form.get(key);
    return typeof value === "string" ? value.trim() : "";
  };
  const name = field("name");
  const email = field("email");
  const message = field("message");

  if (!name || name.length > LIMITS.name || LINE_BREAK.test(name)) return null;
  if (email.length > LIMITS.email || LINE_BREAK.test(email) || !EMAIL.test(email)) return null;
  if (message.length < LIMITS.messageMin || message.length > LIMITS.messageMax) return null;
  return { name, email, message };
}

export async function handleContact(request: Request, env: ContactEnv, send: Sender): Promise<Response> {
  if (request.method !== "POST") return plain(405, "Method not allowed.");
  if (!originAllowed(request, env)) return plain(403, "Forbidden.");

  const raw = await request.text();
  if (raw.length > LIMITS.body) return plain(413, "Too large.");

  let form: FormData;
  try {
    form = await new Request(request.url, {
      method: "POST",
      headers: { "content-type": request.headers.get("content-type") ?? "application/x-www-form-urlencoded" },
      body: raw
    }).formData();
  } catch {
    return redirect(request, PAGES.error);
  }

  // Honeypot: humans never see the field. Bots get the same answer as humans.
  const trap = form.get("website");
  if (typeof trap === "string" && trap.trim() !== "") return redirect(request, PAGES.thanks);

  const message = validate(form);
  if (!message) return redirect(request, PAGES.error);

  if (env.DEMO_MODE === "1") return redirect(request, PAGES.thanks);

  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS || !env.CONTACT_TO) {
    console.error("contact: configuration incomplete");
    return redirect(request, PAGES.error);
  }

  try {
    await send(
      { host: env.SMTP_HOST, port: Number(env.SMTP_PORT || 465), user: env.SMTP_USER, pass: env.SMTP_PASS },
      {
        fromName: "Website contact form",
        fromAddr: env.SMTP_USER,
        to: env.CONTACT_TO,
        replyTo: message.email,
        subject: `Contact form: ${message.name}`,
        text: `Name: ${message.name}\nE-mail: ${message.email}\n\n${message.message}\n`
      }
    );
  } catch (error) {
    // Log the failure, never the visitor's data.
    console.error("contact: sending failed", error instanceof Error ? error.message : error);
    return redirect(request, PAGES.error);
  }

  return redirect(request, PAGES.thanks);
}
