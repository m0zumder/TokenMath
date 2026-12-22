import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";

const root = resolve(process.cwd(), "dist");
const baseUrl = "https://tokenmath.dev";
const issues = [];
const warnings = [];

async function listFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name);
      return entry.isDirectory() ? listFiles(path) : [path];
    }),
  );
  return nested.flat();
}

function textContent(value) {
  return value.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').trim();
}

function metaContent(html, key, attribute) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = html.match(new RegExp(`<meta\\s+${attribute}=["']${escaped}["'][^>]*content=["']([^"']*)["'][^>]*>`, "i"))
    ?? html.match(new RegExp(`<meta\\s+content=["']([^"']*)["'][^>]*${attribute}=["']${escaped}["'][^>]*>`, "i"));
  return match?.[1]?.trim() ?? "";
}

function routeFromFile(path) {
  const pathFromRoot = relative(root, path).split(sep).join("/");
  if (pathFromRoot === "index.html") return "/";
  if (pathFromRoot.endsWith("/index.html")) return `/${pathFromRoot.slice(0, -"index.html".length)}`;
  return `/${pathFromRoot}`;
}

function outputPathForUrl(url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    pathname = url.pathname;
  }
  if (extname(pathname)) return join(root, pathname.replace(/^\/+/, ""));
  const route = pathname.endsWith("/") ? pathname : `${pathname}/`;
  return join(root, route.replace(/^\/+/, ""), "index.html");
}

if (!(await stat(root).catch(() => undefined))) {
  console.error("Missing dist/. Run npm run build before npm run verify.");
  process.exit(1);
}

const files = await listFiles(root);
const htmlFiles = files.filter((path) => extname(path).toLowerCase() === ".html");
const pageRecords = await Promise.all(
  htmlFiles.map(async (path) => ({
    path,
    route: routeFromFile(path),
    html: await readFile(path, "utf8"),
  })),
);
const pagesByRoute = new Map(pageRecords.map((page) => [page.route, page]));
const linkedRoutes = new Set(["/"]);
let internalLinks = 0;
let checkedSchemas = 0;
const titles = new Map();
const descriptions = new Map();

for (const page of pageRecords) {
  const { route, html } = page;
  const title = textContent(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  const description = metaContent(html, "description", "name");
  const canonical = html.match(/<link\b(?=[^>]*\brel=["']canonical["'])(?=[^>]*\bhref=["']([^"']+)["'])[^>]*>/i)?.[1];
  const h1Count = [...html.matchAll(/<h1\b/gi)].length;
  const isNotIndexed = /<meta\s+name=["']robots["']\s+content=["'][^"']*noindex/i.test(html);

  if (!title) issues.push(`${route}: missing title`);
  if (!description) issues.push(`${route}: missing meta description`);
  if (!isNotIndexed && (!canonical || new URL(canonical, baseUrl).href !== new URL(route, baseUrl).href)) {
    issues.push(`${route}: canonical is missing or not self-referencing`);
  }
  if (!metaContent(html, "og:title", "property")) issues.push(`${route}: missing Open Graph title`);
  if (!metaContent(html, "og:description", "property")) issues.push(`${route}: missing Open Graph description`);
  if (h1Count !== 1) issues.push(`${route}: expected one H1, found ${h1Count}`);

  if (!isNotIndexed) {
    if (title.length < 45 || title.length > 62) warnings.push(`${route}: title is ${title.length} characters (target 45–62)`);
    if (description.length < 120 || description.length > 158) warnings.push(`${route}: description is ${description.length} characters (target 120–158)`);
    if (title) titles.set(title, [...(titles.get(title) ?? []), route]);
    if (description) descriptions.set(description, [...(descriptions.get(description) ?? []), route]);
  }

  const schemaScripts = [...html.matchAll(/<script\b(?=[^>]*\btype=["']application\/ld\+json["'])[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const [, json] of schemaScripts) {
    checkedSchemas += 1;
    try {
      JSON.parse(json);
    } catch (error) {
      issues.push(`${route}: invalid JSON-LD (${error.message})`);
    }
  }

  for (const [, href] of html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>/gi)) {
    if (!href || href.startsWith("#") || /^(mailto:|tel:|javascript:|data:)/i.test(href)) continue;
    let url;
    try {
      url = new URL(href, new URL(route, baseUrl));
    } catch {
      issues.push(`${route}: invalid href ${href}`);
      continue;
    }
    if (url.origin !== baseUrl) continue;
    internalLinks += 1;
    const target = outputPathForUrl(url);
    if (!(await stat(target).catch(() => undefined))) {
      issues.push(`${route}: broken internal link ${url.pathname}`);
      continue;
    }
    if (!extname(url.pathname)) {
      if (!url.pathname.endsWith("/")) issues.push(`${route}: internal page URL lacks trailing slash: ${url.pathname}`);
      linkedRoutes.add(url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`);
    }
  }
}

for (const [title, routes] of titles) {
  if (routes.length > 1) warnings.push(`duplicate title on ${routes.join(", ")}`);
}
for (const [description, routes] of descriptions) {
  if (routes.length > 1) warnings.push(`duplicate description on ${routes.join(", ")}`);
}

for (const page of pageRecords) {
  if (page.route === "/404/" || page.route === "/404.html") continue;
  if (!linkedRoutes.has(page.route)) warnings.push(`${page.route}: no internal links point to this page`);
}

const xmlFiles = files.filter((path) => extname(path).toLowerCase() === ".xml");
const sitemapText = (await Promise.all(xmlFiles.map((path) => readFile(path, "utf8")))).join("\n");
if (sitemapText.includes(`${baseUrl}/404/`)) issues.push("404 route appears in generated sitemap");
if (!sitemapText.includes(`${baseUrl}/`)) issues.push("could not find homepage in generated sitemap");
for (const resource of ["robots.txt", "llms.txt"]) {
  if (!(await stat(join(root, resource)).catch(() => undefined))) issues.push(`missing public/${resource} in build output`);
}

const summary = {
  htmlPages: pageRecords.length,
  internalLinksChecked: internalLinks,
  jsonLdBlocksParsed: checkedSchemas,
  errors: issues.length,
  warnings: warnings.length,
};
console.table([summary]);
for (const issue of issues) console.error(`ERROR ${issue}`);
for (const warning of warnings) console.warn(`WARN  ${warning}`);
if (issues.length || warnings.length) {
  console.log(`SEO verification finished with ${issues.length} error(s) and ${warnings.length} warning(s).`);
} else {
  console.log("SEO verification passed with no errors or warnings.");
}

if (issues.length) process.exitCode = 1;
