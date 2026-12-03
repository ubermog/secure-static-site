#!/usr/bin/env tsx
// Usage: npm run check:site          → fails on any problem
//        npm run check:site -- --fix → rewrites script-src in site/_headers to the current hashes
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkSite, withScriptHashes, type SiteFile } from "./site-check.js";

const root = path.resolve(import.meta.dirname, "..", "site");

async function htmlFiles(dir: string): Promise<SiteFile[]> {
  const files: SiteFile[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await htmlFiles(full)));
    else if (entry.name.endsWith(".html")) {
      files.push({ path: path.relative(root, full).replaceAll("\\", "/"), content: await readFile(full, "utf8") });
    }
  }
  return files;
}

const headersPath = path.join(root, "_headers");
const pages = await htmlFiles(root);
let headers = await readFile(headersPath, "utf8");

if (process.argv.includes("--fix")) {
  const { requiredHashes } = checkSite(headers, pages);
  headers = withScriptHashes(headers, requiredHashes);
  await writeFile(headersPath, headers, "utf8");
  process.stdout.write(`script-src set to ${requiredHashes.length} hash(es)\n`);
}

const { errors } = checkSite(headers, pages);
if (errors.length > 0) {
  process.stderr.write(`${errors.map((error) => `✗ ${error}`).join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(`✓ ${pages.length} pages: headers complete, CSP strict, every inline script hashed, no third-party subresources\n`);
