#!/usr/bin/env node
/**
 * Checks form fields, without starting the app:
 *   npm run check:fields
 *
 * <Field> is a <label> unless it says `group` (components/ui/Field.tsx). A
 * browser ties a label to its FIRST control: when that's a button (route cards,
 * Yes / No, a file's Remove), hovering anywhere in the field shows the button
 * hovered and clicking the field's name or a gap presses it — e.g. the Assign
 * Trip form silently picked the first route. Such a field must say `group`.
 *
 * Fails (exit 1), naming the file, line and label, for any <Field> whose first
 * control is a <button> (or a Segmented switch) and that isn't `group`.
 * Read as text: keep `<Field label="…" …>` on one line, as it is now.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const CONTROL = /<(button|Segmented|GlassCombobox|GlassSelect|DatePickerInput|DecimalInput|input|textarea|select|PillSearch)\b/;
const BUTTONISH = new Set(["button", "Segmented"]);

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (p.endsWith(".tsx")) yield p;
  }
}

const problems = [];
let fields = 0;
for (const path of files(root)) {
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    // A real <Field …> tag: not in a comment ("Not a <Field>: …"), attributes
    // possibly over several lines.
    const t = lines[i].trim();
    if (t.startsWith("{/*") || t.startsWith("*") || t.startsWith("//")) continue;
    const at = lines[i].search(/<Field(\s|$)/);
    if (at < 0) continue;
    let tagText = lines[i].slice(at);
    for (let k = i + 1; !/>/.test(tagText) && k < lines.length; k++) tagText += " " + lines[k].trim();
    const open = tagText.match(/<Field\b[^>]*>/);
    if (!open || /\/>$/.test(open[0])) continue;
    fields++;
    if (/\bgroup\b/.test(open[0])) continue;
    // The field's body, up to its matching </Field>.
    let depth = 0;
    const body = [];
    for (let j = i; j < lines.length; j++) {
      depth += (lines[j].match(/<Field\b/g) || []).length - (lines[j].match(/<\/Field>/g) || []).length;
      body.push(j === i ? lines[j].slice(at + 6) : lines[j]);
      if (depth <= 0) break;
    }
    const first = body.join("\n").match(CONTROL);
    if (first && BUTTONISH.has(first[1])) {
      const label = (open[0].match(/label=(?:"([^"]*)"|\{([^}]*)\})/) || [])[1] ?? "?";
      problems.push(`${relative(root, path).replace(/\\/g, "/")}:${i + 1}  "${label}" starts with a <${first[1]}> — add \`group\``);
    }
  }
}

if (problems.length) {
  console.error(`✗ ${problems.length} field${problems.length === 1 ? "" : "s"} would press a button when the field's name or a gap is clicked:\n  ` + problems.join("\n  "));
  process.exit(1);
}
console.log(`✓ Fields check out: ${fields} fields, none ties its label to a button.`);
