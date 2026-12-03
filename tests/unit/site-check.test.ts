import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkSite, cspHash, inlineScripts, parseCsp, parseHeadersFile, withScriptHashes } from "../../scripts/site-check.js";

const GOOD_HEADERS = `# comment
/*
  Content-Security-Policy: default-src 'none'; script-src HASH; img-src 'self'; style-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
  Strict-Transport-Security: max-age=63072000; includeSubDomains; preload
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Resource-Policy: same-origin
  Permissions-Policy: camera=()
`;

const JSON_LD = '{"@context":"https://schema.org","@type":"WebSite"}';
const PAGE = `<html><head><script type="application/ld+json">${JSON_LD}</script><link rel="stylesheet" href="/styles.css"></head><body><a href="https://github.com">ok</a></body></html>`;
const headersWith = (hash: string) => GOOD_HEADERS.replace("HASH", hash);

describe("parsers", () => {
  it("reads _headers blocks and lower-cases header names", () => {
    const rules = parseHeadersFile(GOOD_HEADERS);
    expect([...rules.keys()]).toEqual(["/*"]);
    expect(rules.get("/*")?.get("x-content-type-options")).toBe("nosniff");
  });

  it("splits a CSP into directives", () => {
    expect(parseCsp("default-src 'none'; img-src 'self' data:").get("img-src")).toEqual(["'self'", "data:"]);
  });

  it("finds inline scripts but skips external ones", () => {
    expect(inlineScripts('<script src="/a.js"></script><script>x()</script>')).toEqual(["x()"]);
  });

  it("hashes like the browser: SHA-256 of the exact text, base64", () => {
    // echo -n 'alert(1)' | openssl dgst -sha256 -binary | base64
    expect(cspHash("alert(1)")).toBe("'sha256-bhHHL3z2vDgxUt0W3dWQOrprscmda2Y5pLsLg4GF+pI='");
  });
});

describe("checkSite", () => {
  it("passes a strict, complete configuration", () => {
    expect(checkSite(headersWith(cspHash(JSON_LD)), [{ path: "index.html", content: PAGE }]).errors).toEqual([]);
  });

  it("catches a changed inline script whose hash was not updated", () => {
    const { errors } = checkSite(headersWith(cspHash(JSON_LD)), [{ path: "index.html", content: PAGE.replace("WebSite", "Organization") }]);
    expect(errors.some((error) => error.includes("inline script not allowed"))).toBe(true);
    expect(errors.some((error) => error.includes("stale hash"))).toBe(true);
  });

  it.each([
    ["'unsafe-inline'", (h: string) => h.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'"), "unsafe"],
    ["missing HSTS", (h: string) => h.replace(/^.*Strict-Transport-Security.*$/m, ""), "missing header: strict-transport-security"],
    ["short HSTS", (h: string) => h.replace("max-age=63072000", "max-age=300"), "weak header: strict-transport-security"],
    ["loose default-src", (h: string) => h.replace("default-src 'none'", "default-src 'self'"), "default-src"],
    ["framing allowed", (h: string) => h.replace("frame-ancestors 'none'", "frame-ancestors *"), "frame-ancestors"]
  ])("rejects %s", (_, mutate, expected) => {
    const { errors } = checkSite(mutate(headersWith(cspHash(JSON_LD))), [{ path: "index.html", content: PAGE }]);
    expect(errors.join("\n")).toContain(expected);
  });

  it.each([
    ["a style attribute", '<p style="color:red">x</p>', "style attribute"],
    ["a <style> block", "<style>p{}</style>", "<style> block"],
    ["an inline event handler", '<button onclick="x()">x</button>', "inline event handler"],
    ["a third-party script", '<script src="https://cdn.example/x.js"></script>', "third-party subresource"],
    ["Google Fonts", '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">', "third-party subresource"],
    ["a protocol-relative image", '<img src="//cdn.example/x.png" alt="">', "third-party subresource"]
  ])("rejects %s in a page", (_, snippet, expected) => {
    const { errors } = checkSite(headersWith(cspHash(JSON_LD)), [{ path: "index.html", content: PAGE.replace("<body>", `<body>${snippet}`) }]);
    expect(errors.join("\n")).toContain(expected);
  });

  it("allows plain links to other sites", () => {
    const { errors } = checkSite(headersWith(cspHash(JSON_LD)), [{ path: "index.html", content: PAGE }]);
    expect(errors).toEqual([]);
  });
});

describe("withScriptHashes", () => {
  it("replaces script-src with exactly the hashes the pages need", () => {
    const updated = withScriptHashes(headersWith("'sha256-old='"), ["'sha256-new='"]);
    expect(updated).toContain("default-src 'none'; script-src 'sha256-new='; img-src 'self'");
    expect(updated).not.toContain("sha256-old");
  });

  it("adds script-src where there was none", () => {
    const updated = withScriptHashes(GOOD_HEADERS.replace("script-src HASH; ", ""), ["'sha256-a='"]);
    expect(updated).toContain("default-src 'none'; script-src 'sha256-a='");
  });
});

describe("the real site/ folder", () => {
  it("passes all checks", async () => {
    const root = path.resolve(import.meta.dirname, "..", "..", "site");
    const files = (await readdir(root)).filter((name) => name.endsWith(".html"));
    const pages = await Promise.all(files.map(async (name) => ({ path: name, content: await readFile(path.join(root, name), "utf8") })));
    const { errors } = checkSite(await readFile(path.join(root, "_headers"), "utf8"), pages);
    expect(errors).toEqual([]);
  });
});
