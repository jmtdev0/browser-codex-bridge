import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const packageLock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
const manifest = JSON.parse(await readFile(path.join(root, "extension", "manifest.json"), "utf8"));
const worker = await readFile(path.join(root, "extension", "service_worker.js"), "utf8");

const workerVersion = worker.match(/const EXTENSION_VERSION = "([^"]+)";/)?.[1];
const versions = [
  packageJson.version,
  packageLock.version,
  packageLock.packages?.[""]?.version,
  manifest.version,
  workerVersion,
];
if (versions.some((version) => version !== versions[0])) {
  throw new Error(`Version mismatch: ${versions.join(", ")}`);
}

for (const file of ["server.mjs", "extension/service_worker.js", "scripts/smoke-test.mjs"]) {
  execFileSync(process.execPath, ["--check", path.join(root, file)], { stdio: "inherit" });
}

if (/replaceFocusedEditorText\(tab\.id, action\.text\)/.test(worker)) {
  throw new Error("Same-origin request flow contains an unrelated editor mutation");
}

const forbiddenNames = new Set([
  "bridge-config.json",
  "bridge_settings.js",
]);
const allowedImages = new Set([
  "extension/icons/icon16.png",
  "extension/icons/icon32.png",
  "extension/icons/icon48.png",
  "extension/icons/icon128.png",
]);
const imageExtensions = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const forbiddenExtensions = new Set([".msg", ".xlsx"]);
const forbiddenContent = [
  /pexels/i,
  /bugcrowd/i,
  /intigriti/i,
  /kuleuven/i,
  /168\.119\.231\.76/,
  /[A-Z]:\\Users\\/i,
  /[A-Z]:\\Software\\/i,
  /\/home\/browser\//i,
];

for (const file of await listFiles(root)) {
  const relative = path.relative(root, file).replaceAll("\\", "/");
  if (relative.startsWith(".git/") || relative.startsWith("node_modules/")) continue;
  if (forbiddenNames.has(path.basename(file))) throw new Error(`Private config must not be published: ${relative}`);
  if (imageExtensions.has(path.extname(file).toLowerCase())) {
    if (!allowedImages.has(relative)) throw new Error(`Unapproved image artifact must not be published: ${relative}`);
    continue;
  }
  if (forbiddenExtensions.has(path.extname(file).toLowerCase())) throw new Error(`Capture or binary artifact must not be published: ${relative}`);

  if (relative === "scripts/check-release.mjs") continue;

  const text = await readFile(file, "utf8");
  for (const pattern of forbiddenContent) {
    if (pattern.test(text)) throw new Error(`Private or target-specific content in ${relative}: ${pattern}`);
  }
}

console.log(`Release checks passed for Browser-Codex Bridge ${versions[0]}.`);

async function listFiles(directory) {
  const output = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) output.push(...await listFiles(fullPath));
    else if (entry.isFile()) output.push(fullPath);
  }
  return output;
}
