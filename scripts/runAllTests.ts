import { readdirSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptsDirectory, "..");
const testFilePattern = /\.test\.(?:ts|tsx)$/;
const maxBufferBytes = 16 * 1024 * 1024;

function discoverTests(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) return discoverTests(absolutePath);
    return entry.isFile() && testFilePattern.test(entry.name) ? [absolutePath] : [];
  });
}

const testFiles = discoverTests(scriptsDirectory).sort((a, b) => a.localeCompare(b));
if (testFiles.length === 0) {
  console.error("No test files were discovered under scripts/.");
  process.exit(1);
}

// Each test file already runs in its own process, so parallel scheduling does
// not change isolation; it only overlaps process startup and transpilation.
// FANFANJI_TEST_CONCURRENCY=1 reproduces the old serial behavior exactly.
function resolveConcurrency(): number {
  const raw = process.env.FANFANJI_TEST_CONCURRENCY;
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 1) return parsed;
  }
  return Math.max(1, Math.min(4, os.availableParallelism()));
}

interface TestResult {
  relativePath: string;
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

const running = new Set<ChildProcess>();
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    interrupted = true;
    for (const child of running) child.kill(signal);
  });
}

function runTest(testFile: string): Promise<TestResult> {
  const relativePath = path.relative(projectRoot, testFile);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", testFile], {
      cwd: projectRoot,
      env: { ...process.env, NODE_ENV: "test" },
    });
    running.add(child);
    let stdout = "";
    let stderr = "";
    let bufferedBytes = 0;
    let overflowError: Error | undefined;
    const collect = (chunk: Buffer, append: (text: string) => void) => {
      bufferedBytes += chunk.length;
      if (bufferedBytes > maxBufferBytes) {
        if (!overflowError) {
          overflowError = new Error(`Test output exceeded ${maxBufferBytes} bytes: ${relativePath}`);
          child.kill();
        }
        return;
      }
      append(chunk.toString("utf8"));
    };
    child.stdout.on("data", (chunk: Buffer) => collect(chunk, (text) => { stdout += text; }));
    child.stderr.on("data", (chunk: Buffer) => collect(chunk, (text) => { stderr += text; }));
    child.on("error", (error) => {
      running.delete(child);
      resolve({ relativePath, status: null, stdout, stderr, error });
    });
    child.on("close", (status) => {
      running.delete(child);
      resolve({ relativePath, status, stdout, stderr, error: overflowError });
    });
  });
}

const startedAt = Date.now();
let passed = 0;
const failures: string[] = [];
let nextIndex = 0;

async function worker(): Promise<void> {
  while (!interrupted && nextIndex < testFiles.length) {
    const testFile = testFiles[nextIndex];
    nextIndex += 1;
    const result = await runTest(testFile);
    if (result.status === 0 && !result.error) {
      passed += 1;
      process.stdout.write(`PASS ${result.relativePath}\n`);
      continue;
    }
    failures.push(result.relativePath);
    // Print the whole failure block at once so parallel output never splices.
    let block = `FAIL ${result.relativePath}\n`;
    if (result.stdout) block += result.stdout;
    if (result.stderr) block += result.stderr;
    if (result.error) block += `${result.error.stack || result.error.message}\n`;
    process.stderr.write(block);
  }
}

const concurrency = Math.min(resolveConcurrency(), testFiles.length);
await Promise.all(Array.from({ length: concurrency }, () => worker()));

const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(`\nTest summary: ${passed}/${testFiles.length} passed in ${elapsedSeconds}s.`);
if (interrupted) {
  console.error("Test run interrupted.");
  process.exit(1);
}
if (failures.length > 0) {
  failures.sort((a, b) => a.localeCompare(b));
  console.error(`Failed tests:\n${failures.map((file) => `- ${file}`).join("\n")}`);
  process.exit(1);
}
