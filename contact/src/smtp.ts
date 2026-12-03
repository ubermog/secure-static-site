// A minimal SMTP client with one job: send one plain-text mail through one mailbox.
// Implicit TLS (port 465), AUTH PLAIN, one message, QUIT. No dependencies; the socket is
// injected (`connect` from `cloudflare:sockets` in production, a fake in tests).

export interface SmtpSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
}
export type Connect = (host: string, port: number) => SmtpSocket;

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
}

export interface SmtpMail {
  fromName: string;
  fromAddr: string;
  to: string;
  replyTo: string;
  subject: string;
  text: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Addresses without whitespace, brackets or control characters: rules out header and command injection.
const ADDRESS = /^[^\s<>()[\]\\,;:"@]+@[^\s<>()[\]\\,;:"@]+\.[^\s<>()[\]\\,;:"@]+$/;
const CONTROL = /[\r\n\0]/;

function validateMail(mail: SmtpMail): void {
  for (const address of [mail.fromAddr, mail.to, mail.replyTo]) {
    if (!ADDRESS.test(address)) throw new Error("SMTP: invalid address");
  }
  if (CONTROL.test(mail.fromName) || CONTROL.test(mail.subject)) {
    throw new Error("SMTP: control character in header");
  }
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
const b64 = (text: string) => base64(encoder.encode(text));
const encodedWord = (text: string) => `=?UTF-8?B?${b64(text)}?=`;
// Plain ASCII names stay readable, everything else becomes an RFC 2047 encoded word.
const displayName = (text: string) => (/^[A-Za-z0-9 .-]+$/.test(text) ? text : encodedWord(text));

export function buildMessage(mail: SmtpMail, now = new Date(), id = crypto.randomUUID()): string {
  const body = b64(mail.text.replace(/\r?\n/g, "\r\n")).replace(/.{1,76}/g, "$&\r\n").trimEnd();
  const domain = mail.fromAddr.split("@")[1];
  return [
    `From: ${displayName(mail.fromName)} <${mail.fromAddr}>`,
    `To: <${mail.to}>`,
    `Reply-To: <${mail.replyTo}>`,
    `Subject: ${encodedWord(mail.subject)}`,
    `Date: ${now.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${id}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    body
  ].join("\r\n");
}

/** Reads SMTP replies line by line; multi-line replies ("250-…") until the final line ("250 …"). */
class Replies {
  private buffer = "";

  constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private readonly deadline: number
  ) {}

  async next(): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    for (;;) {
      let index: number;
      while ((index = this.buffer.indexOf("\r\n")) !== -1) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 2);
        lines.push(line);
        if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
          return { code: Number(line.slice(0, 3)), text: lines.join("\n") };
        }
      }
      if (Date.now() > this.deadline) throw new Error("SMTP: timed out");
      const remaining = this.deadline - Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const { value, done } = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("SMTP: timed out")), remaining);
        })
      ]).finally(() => clearTimeout(timer));
      if (done) throw new Error("SMTP: connection closed by server");
      this.buffer += decoder.decode(value, { stream: true });
    }
  }
}

export async function sendSmtp(
  config: SmtpConfig,
  mail: SmtpMail,
  connect: Connect,
  options: { timeoutMs?: number } = {}
): Promise<void> {
  validateMail(mail);
  if (CONTROL.test(config.user) || CONTROL.test(config.pass)) throw new Error("SMTP: invalid credentials");

  const socket = connect(config.host, config.port);
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  const replies = new Replies(reader, Date.now() + (options.timeoutMs ?? 15_000));

  const expect = async (...codes: number[]) => {
    const reply = await replies.next();
    // Server replies never contain the credentials; pass on code and text only.
    if (!codes.includes(reply.code)) throw new Error(`SMTP: unexpected reply ${reply.code} ${reply.text.slice(0, 120)}`);
  };
  const send = (line: string) => writer.write(encoder.encode(`${line}\r\n`));

  try {
    await expect(220);
    await send(`EHLO ${mail.fromAddr.split("@")[1]}`);
    await expect(250);
    await send(`AUTH PLAIN ${b64(`\0${config.user}\0${config.pass}`)}`);
    await expect(235);
    await send(`MAIL FROM:<${mail.fromAddr}>`);
    await expect(250);
    await send(`RCPT TO:<${mail.to}>`);
    await expect(250, 251);
    await send("DATA");
    await expect(354);
    // Base64 body and encoded headers never start with "." → no dot-stuffing needed.
    await writer.write(encoder.encode(`${buildMessage(mail)}\r\n.\r\n`));
    await expect(250);
    await send("QUIT").catch(() => {});
  } finally {
    reader.releaseLock();
    writer.releaseLock();
    await socket.close().catch(() => {});
  }
}
