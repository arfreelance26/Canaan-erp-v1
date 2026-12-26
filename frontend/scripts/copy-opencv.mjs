// Puts OpenCV (npm @techstark/opencv-js) into public/vendor/opencv/ so the
// Snap To Fill camera's worker (public/vendor/opencv/doc-detect.worker.js) can
// load it from our own site. Runs after npm install; the copies aren't in git.
//
// The package is one 11 MB script with the compiled program inside it as text.
// Here they're split: a small opencv.js and opencv.wasm (the program itself).
// Browsers compile a .wasm while it downloads and keep the compiled form, so it
// is a quarter smaller to fetch, starts sooner, and doesn't hold an 11 MB text
// in memory, which matters most on weak phones and computers.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const from = join(root, "node_modules", "@techstark", "opencv-js", "dist", "opencv.js");
const to = join(root, "public", "vendor", "opencv");
const MARK = "data:application/octet-stream;base64,";

if (!existsSync(from)) {
  console.warn("copy-opencv: @techstark/opencv-js is not installed; Snap To Fill auto lock will be off.");
} else {
  const js = readFileSync(from, "utf8");
  const at = js.indexOf(`wasmBinaryFile="${MARK}`), start = at < 0 ? 0 : at + "wasmBinaryFile=\"".length, end = js.indexOf('"', start);
  const wasm = start > 0 ? Buffer.from(js.slice(start + MARK.length, end), "base64") : Buffer.alloc(0);
  // "\0asm": every compiled program starts with it. Anything else: the package changed, look again.
  if (wasm.length < 1_000_000 || wasm.readUInt32BE(0) !== 0x0061736d) throw new Error("copy-opencv: the program inside opencv.js wasn't found.");
  mkdirSync(to, { recursive: true });
  writeFileSync(join(to, "opencv.js"), js.slice(0, start) + "opencv.wasm?v=4.12.0" + js.slice(end));
  writeFileSync(join(to, "opencv.wasm"), wasm);
  console.log(`copy-opencv: public/vendor/opencv/opencv.js and opencv.wasm (${(wasm.length / 1048576).toFixed(1)} MB) ready`);
}
