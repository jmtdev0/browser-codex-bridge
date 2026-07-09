import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(__dirname);
const configPath = path.join(root, "bridge-config.json");
const examplePath = path.join(root, "bridge-config.example.json");

let config;
try {
  config = JSON.parse(await readFile(configPath, "utf8"));
} catch {
  config = JSON.parse(await readFile(examplePath, "utf8"));
}

const baseUrl = `http://${config.host || "127.0.0.1"}:${config.port || 3010}`;
const headers = { "X-Bridge-Token": config.token || "" };

const health = await getJson(`${baseUrl}/health`);
console.log(JSON.stringify(health, null, 2));

if (!health.ok) {
  throw new Error("Health endpoint did not return ok=true");
}

if (!health.extensionConnected) {
  console.warn("Smoke reached the server, but no browser extension client is connected yet.");
}

async function getJson(url) {
  const response = await fetch(url, { headers });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}: ${JSON.stringify(payload)}`);
  }
  return payload;
}

