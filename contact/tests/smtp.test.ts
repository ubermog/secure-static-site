import { describe, expect, it } from "vitest";
import { sendSmtp, type SmtpSocket } from "../src/smtp.js";

const CONFIG = { host: "smtp.example.com", port: 465, user: "werkstatt@example.com", pass: "secret" };
const MAIL = {
  fromName: "Website contact form",
  fromAddr: "werkstatt@example.com",
  to: "werkstatt@example.com",
  replyTo: "erika@example.org",
  subject: "Contact form: Jürgen Müller",
  text: "Grüße aus Bochum!\nSecond line.\n.\nA line with only a dot above."
};

type Responder = (command: string) => string | null;

/** Simulated SMTP server: answers line by line; in DATA mode only at the end marker. */
function fakeServer(respond: Responder, greeting = "220 mail.example.com ESMTP ready\r\n") {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const commands: string[] = [];
  let data = "";
  let inData = false;
  let buffer = "";
  let output!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
      if (greeting) controller.enqueue(encoder.encode(greeting));
    }
  });
  const reply = (text: string | null) => {
    if (text !== null && !closed) output.enqueue(encoder.encode(text));
  };
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      buffer += decoder.decode(chunk);
      if (inData) {
        const end = buffer.indexOf("\r\n.\r\n");
        if (end === -1) return;
        data = buffer.slice(0, end);
        buffer = buffer.slice(end + 5);
        inData = false;
        reply(respond("<END-OF-DATA>"));
        return;
      }
      let index: number;
      while ((index = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        commands.push(line);
        const answer = respond(line);
        if (answer?.startsWith("354")) inData = true;
        reply(answer);
        if (inData) break;
      }
    }
  });
  const socket: SmtpSocket = {
    readable,
    writable,
    close: async () => {
      closed = true;
    }
  };
  return { socket, commands, data: () => data };
}

const happy: Responder = (command) => {
  if (command.startsWith("EHLO")) return "250-mail.example.com\r\n250-AUTH LOGIN PLAIN\r\n250 SIZE 140000000\r\n";
  if (command.startsWith("AUTH PLAIN")) return "235 Authentication succeeded\r\n";
  if (command.startsWith("MAIL FROM")) return "250 OK\r\n";
  if (command.startsWith("RCPT TO")) return "250 OK\r\n";
  if (command === "DATA") return "354 Start mail input\r\n";
  if (command === "<END-OF-DATA>") return "250 Mail accepted\r\n";
  if (command === "QUIT") return "221 Bye\r\n";
  return "500 unknown\r\n";
};

function decodeBase64Utf8(value: string) {
  const binary = atob(value.replace(/\r\n/g, ""));
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

describe("sendSmtp", () => {
  it("sends over implicit TLS with AUTH PLAIN in the right order", async () => {
    const server = fakeServer(happy);
    let connectedTo: [string, number] | null = null;
    await sendSmtp(CONFIG, MAIL, (host, port) => ((connectedTo = [host, port]), server.socket));

    expect(connectedTo).toEqual(["smtp.example.com", 465]);
    expect(server.commands.map((command) => command.split(" ")[0])).toEqual(["EHLO", "AUTH", "MAIL", "RCPT", "DATA", "QUIT"]);
    expect(server.commands[1]).toBe(`AUTH PLAIN ${btoa("\0werkstatt@example.com\0secret")}`);
    expect(server.commands[2]).toBe("MAIL FROM:<werkstatt@example.com>");
    expect(server.commands[3]).toBe("RCPT TO:<werkstatt@example.com>");
  });

  it("builds a valid UTF-8 message with Reply-To and an encoded subject", async () => {
    const server = fakeServer(happy);
    await sendSmtp(CONFIG, MAIL, () => server.socket);
    const [headers = "", body = ""] = server.data().split("\r\n\r\n");

    expect(headers).toMatch(/^From: Website contact form <werkstatt@example\.com>$/m);
    expect(headers).toMatch(/^To: <werkstatt@example\.com>$/m);
    expect(headers).toMatch(/^Reply-To: <erika@example\.org>$/m);
    expect(headers).toMatch(/^Date: .+$/m);
    expect(headers).toMatch(/^Message-ID: <[^@\s]+@example\.com>$/m);
    expect(headers).toMatch(/^Content-Type: text\/plain; charset=utf-8$/m);
    expect(headers).toMatch(/^Content-Transfer-Encoding: base64$/m);
    const subject = headers.match(/^Subject: =\?UTF-8\?B\?([^?]+)\?=$/m)?.[1] ?? "";
    expect(decodeBase64Utf8(subject)).toBe(MAIL.subject);
    expect(decodeBase64Utf8(body)).toBe(MAIL.text.replace(/\n/g, "\r\n"));
    for (const line of body.split("\r\n")) expect(line.length).toBeLessThanOrEqual(76);
  });

  it("wrong password: stops after AUTH and sends nothing", async () => {
    const server = fakeServer((command) => (command.startsWith("AUTH") ? "535 Authentication credentials invalid\r\n" : happy(command)));
    await expect(sendSmtp(CONFIG, MAIL, () => server.socket)).rejects.toThrow(/535/);
    expect(server.commands.some((command) => command.startsWith("MAIL FROM"))).toBe(false);
  });

  it("recipient rejected: error, no DATA", async () => {
    const server = fakeServer((command) => (command.startsWith("RCPT") ? "550 No such user\r\n" : happy(command)));
    await expect(sendSmtp(CONFIG, MAIL, () => server.socket)).rejects.toThrow(/550/);
    expect(server.commands).not.toContain("DATA");
  });

  it("silent server: times out instead of hanging", async () => {
    const server = fakeServer(happy, "");
    await expect(sendSmtp(CONFIG, MAIL, () => server.socket, { timeoutMs: 50 })).rejects.toThrow(/timed out/);
  });

  it.each([
    ["line break in Reply-To", { replyTo: "a@b.de\r\nBcc: x@y.z" }],
    ["line break in the subject", { subject: "Hello\r\nBcc: x@y.z" }],
    ["angle bracket in an address", { to: "a@b.de>" }]
  ])("%s is rejected before any connection is opened", async (_, change) => {
    let connected = false;
    await expect(sendSmtp(CONFIG, { ...MAIL, ...change }, () => ((connected = true), fakeServer(happy).socket))).rejects.toThrow();
    expect(connected).toBe(false);
  });
});
