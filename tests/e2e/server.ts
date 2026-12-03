// A small local stand-in for Cloudflare Pages: serves site/ with the headers from site/_headers,
// clean URLs (/kontakt → kontakt.html), the 404 page, and POST /api/contact through the real
// handler in demo mode. Lets the end-to-end tests see exactly what the CSP allows or blocks.
import { createServer, type IncomingMessage } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { handleContact } from "../../contact/src/handler.js";
import { parseHeadersFile } from "../../scripts/site-check.js";

const root = path.resolve(import.meta.dirname, "..", "..", "site");
const port = Number(process.env.PORT ?? 4173);

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8"
};

const rules = parseHeadersFile(await readFile(path.join(root, "_headers"), "utf8"));

function headersFor(urlPath: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [pattern, headers] of rules) {
    const matches = pattern.endsWith("*") ? urlPath.startsWith(pattern.slice(0, -1)) : urlPath === pattern;
    if (matches) for (const [name, value] of headers) result[name] = value;
  }
  return result;
}

async function resolveFile(urlPath: string): Promise<string | undefined> {
  const clean = path.normalize(decodeURIComponent(urlPath)).replace(/^([/\\])+/, "");
  const candidates = urlPath.endsWith("/") ? [path.join(clean, "index.html")] : [clean, `${clean}.html`];
  for (const candidate of candidates) {
    const full = path.join(root, candidate);
    if (!full.startsWith(root) || path.basename(full) === "_headers") continue;
    try {
      if ((await stat(full)).isFile()) return full;
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host}`);

  if (url.pathname === "/api/contact") {
    const result = await handleContact(
      new Request(url, {
        method: request.method,
        headers: Object.entries(request.headers).flatMap(([name, value]) =>
          typeof value === "string" ? [[name, value] as [string, string]] : []
        ),
        ...(request.method === "POST" ? { body: await body(request) } : {})
      }),
      { DEMO_MODE: "1" },
      async () => {
        throw new Error("demo mode never sends");
      }
    );
    response.writeHead(result.status, Object.fromEntries(result.headers));
    response.end(await result.text());
    return;
  }

  // Cloudflare Pages redirects /page.html to /page; mirror that so tests catch .html links.
  if (url.pathname.endsWith(".html")) {
    const target = url.pathname === "/index.html" ? "/" : url.pathname.slice(0, -5);
    response.writeHead(308, { location: target });
    response.end();
    return;
  }

  const file = await resolveFile(url.pathname);
  const status = file ? 200 : 404;
  const served = file ?? path.join(root, "404.html");
  response.writeHead(status, {
    "content-type": TYPES[path.extname(served)] ?? "application/octet-stream",
    ...headersFor(url.pathname)
  });
  response.end(await readFile(served));
}).listen(port, () => {
  process.stdout.write(`Serving site/ on http://localhost:${port}\n`);
});
