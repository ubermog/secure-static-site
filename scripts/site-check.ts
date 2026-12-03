import { createHash } from "node:crypto";

/**
 * Static checks for a site that should score A+ on the MDN HTTP Observatory.
 * Pure functions over file contents, so they are unit-testable and also run against the real
 * site/ folder in CI (scripts/check-site.ts).
 */

export type HeaderRules = Map<string, Map<string, string>>;

/** Parses Cloudflare Pages `_headers`: a path line, then indented `Name: value` lines. */
export function parseHeadersFile(text: string): HeaderRules {
  const rules: HeaderRules = new Map();
  let current: Map<string, string> | undefined;

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      current = new Map();
      rules.set(line.trim(), current);
      continue;
    }
    const separator = line.indexOf(":");
    if (!current || separator === -1) continue;
    current.set(line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim());
  }
  return rules;
}

export function parseCsp(value: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const part of value.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) directives.set(name.toLowerCase(), sources);
  }
  return directives;
}

/** Text content of every inline <script> (JSON-LD included), exactly as the browser hashes it. */
export function inlineScripts(html: string): string[] {
  const scripts: string[] = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attributes = match[1] ?? "";
    if (/\ssrc\s*=/.test(attributes)) continue;
    scripts.push(match[2] ?? "");
  }
  return scripts;
}

export function cspHash(source: string): string {
  return `'sha256-${createHash("sha256").update(source, "utf8").digest("base64")}'`;
}

const REQUIRED_HEADERS: Record<string, (value: string) => boolean> = {
  "content-security-policy": () => true,
  "strict-transport-security": (v) => /max-age=(\d+)/.test(v) && Number(/max-age=(\d+)/.exec(v)?.[1]) >= 31_536_000,
  "x-content-type-options": (v) => v.toLowerCase() === "nosniff",
  "referrer-policy": (v) => /^(no-referrer|same-origin|strict-origin|strict-origin-when-cross-origin)$/.test(v),
  "cross-origin-opener-policy": (v) => v === "same-origin",
  "cross-origin-resource-policy": (v) => v === "same-origin" || v === "same-site",
  "permissions-policy": () => true
};

export interface SiteFile {
  path: string;
  content: string;
}

export interface CheckResult {
  errors: string[];
  /** Hashes the CSP needs for the inline scripts that exist right now. */
  requiredHashes: string[];
}

export function checkSite(headersText: string, htmlFiles: readonly SiteFile[]): CheckResult {
  const errors: string[] = [];
  const rules = parseHeadersFile(headersText);
  const global = rules.get("/*");

  if (!global) {
    return { errors: ["_headers has no /* block"], requiredHashes: [] };
  }

  for (const [name, isValid] of Object.entries(REQUIRED_HEADERS)) {
    const value = global.get(name);
    if (value === undefined) errors.push(`missing header: ${name}`);
    else if (!isValid(value)) errors.push(`weak header: ${name}: ${value}`);
  }

  const csp = parseCsp(global.get("content-security-policy") ?? "");
  if (/'unsafe-(inline|eval|hashes)'/.test(global.get("content-security-policy") ?? "")) {
    errors.push("CSP contains an 'unsafe-*' source");
  }
  if (csp.get("default-src")?.join(" ") !== "'none'") errors.push("CSP default-src must be 'none'");
  for (const directive of ["frame-ancestors", "base-uri"]) {
    if (csp.get(directive)?.join(" ") !== "'none'") errors.push(`CSP ${directive} must be 'none'`);
  }
  if (csp.get("form-action")?.join(" ") !== "'self'") errors.push("CSP form-action must be 'self'");

  const allowedScripts = new Set((csp.get("script-src") ?? []).filter((source) => source.startsWith("'sha256-")));
  const requiredHashes = new Set<string>();

  for (const file of htmlFiles) {
    for (const script of inlineScripts(file.content)) {
      const hash = cspHash(script);
      requiredHashes.add(hash);
      if (!allowedScripts.has(hash)) errors.push(`${file.path}: inline script not allowed by CSP (needs ${hash})`);
    }
    if (/<style[\s>]/i.test(file.content)) errors.push(`${file.path}: <style> block (CSP style-src 'self' blocks it)`);
    if (/\sstyle\s*=/i.test(file.content)) errors.push(`${file.path}: style attribute (CSP style-src 'self' blocks it)`);
    if (/\son[a-z]+\s*=/i.test(file.content)) errors.push(`${file.path}: inline event handler`);

    // Subresources must come from our own origin. Plain <a href> navigation is fine.
    const subresources = [
      ...file.content.matchAll(/<(?:script|img|iframe|source|video|audio)\b[^>]*\ssrc\s*=\s*"([^"]+)"/gi),
      ...file.content.matchAll(/<link\b[^>]*\srel\s*=\s*"(?:stylesheet|preload|icon|modulepreload|manifest)"[^>]*\shref\s*=\s*"([^"]+)"/gi)
    ];
    for (const match of subresources) {
      const url = match[1] ?? "";
      if (/^(https?:)?\/\//i.test(url)) errors.push(`${file.path}: third-party subresource ${url}`);
    }
  }

  for (const hash of allowedScripts) {
    if (!requiredHashes.has(hash)) errors.push(`CSP allows ${hash}, but no page has that script (stale hash)`);
  }

  return { errors, requiredHashes: [...requiredHashes].sort() };
}

/** Rewrites script-src in the /* block to exactly the hashes the pages need. */
export function withScriptHashes(headersText: string, hashes: readonly string[]): string {
  return headersText.replace(/^(\s+Content-Security-Policy:\s*)(.*)$/im, (_, prefix: string, value: string) => {
    const directives = value
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .filter((part) => !/^script-src\b/i.test(part));
    const index = directives.findIndex((part) => /^default-src\b/i.test(part));
    if (hashes.length > 0) directives.splice(index + 1, 0, `script-src ${hashes.join(" ")}`);
    return `${prefix}${directives.join("; ")}`;
  });
}
