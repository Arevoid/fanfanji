import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function replaceServiceWorkerCacheName(source: string, cacheName: string): string {
  const declaration = /const CACHE_NAME\s*=\s*["'][^"']+["'];/;
  if (!declaration.test(source)) throw new Error("Service Worker CACHE_NAME declaration is missing");
  return source.replace(declaration, `const CACHE_NAME = "${cacheName}";`);
}

export function createServiceWorkerCacheName(version: string, sourceMaterial: string): string {
  const digest = createHash("sha256").update(sourceMaterial).digest("hex").slice(0, 12);
  return `fanfan-phone-${version}-${digest}`;
}

/**
 * Files that must not feed the fingerprint: sw.js carries the cache name
 * itself (self-reference), and release-manifest.json is generated after this
 * step and embeds the cache name plus a timestamp.
 */
const FINGERPRINT_EXCLUDED_FILES = new Set(["dist/sw.js", "dist/release-manifest.json", "public/sw.js"]);

/** Every file under the given directories, as sorted root-relative paths. */
export function collectFingerprintFiles(root: string, directories: readonly string[]): string[] {
  const files: string[] = [];
  const walk = (relativeDir: string): void => {
    const absoluteDir = path.join(root, relativeDir);
    if (!existsSync(absoluteDir)) return;
    for (const entry of readdirSync(absoluteDir).sort()) {
      const relativePath = `${relativeDir}/${entry}`;
      if (statSync(path.join(root, relativePath)).isDirectory()) walk(relativePath);
      else if (!FINGERPRINT_EXCLUDED_FILES.has(relativePath)) files.push(relativePath);
    }
  };
  for (const directory of directories) walk(directory);
  return files.sort();
}

/** Hashes path + raw bytes of every listed file, so any artifact change flips the cache name. */
export function fingerprintFiles(root: string, files: readonly string[]): string {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file);
    hash.update("\0");
    hash.update(readFileSync(path.join(root, file)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const root = process.cwd();
  const packageJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version?: string };
  // The build runs this after vite/esbuild, so fingerprint every build
  // artifact. Run standalone (no dist yet), fall back to hashing all build
  // inputs instead of the previous four hand-picked files.
  const artifactFiles = collectFingerprintFiles(root, ["dist", "server-dist"]);
  const files = artifactFiles.length > 0
    ? artifactFiles
    : [...collectFingerprintFiles(root, ["src", "public"]), "index.html", "vite.config.ts", "package.json"]
      .filter((file) => existsSync(path.join(root, file))).sort();
  const cacheName = createServiceWorkerCacheName(packageJson.version || "0", fingerprintFiles(root, files));
  const serviceWorkerPath = path.join(root, "public/sw.js");
  const updated = replaceServiceWorkerCacheName(readFileSync(serviceWorkerPath, "utf8"), cacheName);
  writeFileSync(serviceWorkerPath, updated);
  // Vite already copied public/sw.js into dist before this step ran; keep the
  // deployed copy in sync with the fingerprinted name.
  const distServiceWorkerPath = path.join(root, "dist/sw.js");
  if (existsSync(distServiceWorkerPath)) writeFileSync(distServiceWorkerPath, updated);
  console.log(`Updated Service Worker cache: ${cacheName} (${files.length} files fingerprinted)`);
}
