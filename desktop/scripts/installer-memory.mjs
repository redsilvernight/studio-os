// The NSIS installer remembers its folder in HKCU\Software\<publisher>\<product>
// and keeps it after an uninstall: a throwaway test folder left there would be
// reused by the next silent install of a real user. Call before installing; run
// the returned function once the test install is gone.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Scratch roots of install-test.mjs.
const TEST_ROOT = /studio-(install|update)-test-/;

const runReg = (...args) => spawnSync("reg", args, { encoding: "utf8" });

export function preserveInstallMemory(publisher, product, reg = runReg) {
  const key = `HKCU\\Software\\${publisher}\\${product}`;
  const dir = mkdtempSync(join(tmpdir(), "studio-install-memory-"));
  // export/import rather than query/add: no console code page on the way.
  const file = join(dir, "key.reg");
  // Absent is proven by a query: a failed export must never lead to a delete.
  const existed = reg("query", key).status === 0;
  if (existed && reg("export", key, file, "/y").status !== 0) throw new Error(`could not save ${key}; nothing changed`);
  return () => {
    // A folder left by an earlier test run is not worth bringing back.
    const restore = existed && !TEST_ROOT.test(readFileSync(file, "utf16le"));
    reg("delete", key, "/f");
    if (restore && reg("import", file).status !== 0) throw new Error(`could not restore ${key}; saved copy: ${file}`);
    rmSync(dir, { recursive: true, force: true });
  };
}
