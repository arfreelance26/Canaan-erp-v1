// Runs check-doc-detect.mjs in parts side by side (each a process of its own):
// npm run check:doc-detect. SEED=n tries other random shakes.
import { spawn } from "node:child_process";
import { cpus } from "node:os";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-doc-detect.mjs", import.meta.url));
const n = Math.max(2, Math.min(8, Math.floor(cpus().length / 2)));
const codes = await Promise.all(Array.from({ length: n }, (_, i) => new Promise((done) => {
  const p = spawn(process.execPath, [script], { env: { ...process.env, PART: `${i}/${n - 1}` }, stdio: "inherit" });
  p.on("exit", (code) => done(code ?? 1));
})));
process.exit(codes.some(Boolean) ? 1 : 0);
