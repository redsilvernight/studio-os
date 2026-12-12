// Runs `e2e/transfer-resume-live.spec.ts` against a real, throwaway API stack
// (`desktop/e2e/gate_stack.py`: scratch database, random admin), then tears it
// down. PostgreSQL (CREATEDB) and MinIO with the `studio-transfers` bucket must
// already be running.
//
//   STUDIO_GATE_PG_ADMIN_URL=postgresql://… node scripts/transfer-resume-live.mjs
//
// STUDIO_TRANSFER_LIVE_MIB sets the file size (default 1024, above 128 = multipart).

import { spawn, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const dashboardDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(dashboardDir, "..");
const storage = process.env.STUDIO_S3_ENDPOINT_URL ?? "http://127.0.0.1:9000";
const shell = process.platform === "win32";
if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(storage).hostname)) {
  throw new Error(`STUDIO_S3_ENDPOINT_URL must be a local storage, got ${storage}`);
}

function run(command, args, env = {}) {
  const done = spawnSync(command, args, { cwd: dashboardDir, stdio: "inherit", shell, env: { ...process.env, ...env } });
  return done.status ?? 1;
}

async function startStack() {
  const child = spawn("uv", ["run", "--all-packages", "python", join(repoRoot, "desktop", "e2e", "gate_stack.py")], {
    cwd: repoRoot,
    env: { ...process.env, STUDIO_ENVIRONMENT: "dev", STUDIO_S3_ENDPOINT_URL: storage, STUDIO_S3_PUBLIC_ENDPOINT_URL: storage },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const line = await new Promise((res, rej) => {
    createInterface({ input: child.stdout }).on("line", (l) => l.startsWith("{") && res(l));
    child.on("exit", (code) => rej(new Error(`gate stack exited early (${code})`)));
    setTimeout(() => rej(new Error("gate stack timeout")), 180_000).unref();
  });
  return { child, info: JSON.parse(line) };
}

/** The free plan caps a file at 100 MB, below the multipart threshold: lift it
 * in the scratch database only. */
function liftFileSizeLimit(database) {
  const admin = process.env.STUDIO_GATE_PG_ADMIN_URL ?? "postgresql://studio:studio@localhost:5432/postgres";
  const url = new URL(admin);
  url.pathname = `/${database}`;
  const code =
    "import asyncio,asyncpg,os\n" +
    "async def m():\n" +
    "    c=await asyncpg.connect(os.environ['LIVE_DB_URL'])\n" +
    "    print(await c.execute(\"UPDATE plan_limits SET max_value=NULL WHERE limit_key='file_size_bytes'\"))\n" +
    "    await c.close()\n" +
    "asyncio.run(m())\n";
  const done = spawnSync("uv", ["run", "--all-packages", "python", "-"], {
    cwd: repoRoot,
    input: code,
    stdio: ["pipe", "inherit", "inherit"],
    env: { ...process.env, LIVE_DB_URL: url.toString() },
  });
  if (done.status !== 0) throw new Error("could not lift the file size limit");
}

async function main() {
  // Same-origin `/api`, proxied by `vite preview`: build without VITE_STUDIO_API_URL.
  if (run("npx", ["vite", "build"], { VITE_STUDIO_API_URL: "" }) !== 0) throw new Error("dashboard build failed");
  const stack = await startStack();
  console.log(`stack up: ${stack.info.api} (database ${stack.info.database})`);
  let status = 1;
  try {
    liftFileSizeLimit(stack.info.database);
    const live = { api: stack.info.api, email: stack.info.email, password: stack.info.password };
    status = run("npx", ["playwright", "test", "e2e/transfer-resume-live.spec.ts", "--reporter=line", ...process.argv.slice(2)], {
      STUDIO_TRANSFER_LIVE: JSON.stringify(live),
      VITE_STUDIO_API_PROXY: live.api,
    });
  } finally {
    stack.child.stdin.end();
    await new Promise((r) => {
      stack.child.on("exit", r);
      setTimeout(r, 30_000).unref();
    });
  }
  process.exit(status);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
