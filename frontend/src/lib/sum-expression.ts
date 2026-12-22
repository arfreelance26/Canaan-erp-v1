/** Sums typed into an amount box ("120+80+45", "12.5 x 4", "1000-150"):
 *  + − × ÷ with the usual order (× and ÷ first), no brackets. Used by
 *  DecimalInput's allowSums. */

/** Characters an amount box with sums allows while typing. */
export const SUM_CHARS = /^[0-9.+\-*/×÷xX ]*$/;

const OPS = /[+\-*/×÷xX]/;

/** True when the text is a sum to work out, not just a number ("-5" isn't). */
export function hasOperator(text: string): boolean {
  return OPS.test(text.trim().replace(/^-/, ""));
}

/** The sum's answer, or null when it isn't a complete sum (e.g. "120+"). */
export function evaluateSum(text: string): number | null {
  const s = text.replace(/\s+/g, "").replace(/[xX*]/g, "×").replace(/\//g, "÷");
  if (!s) return null;
  // number (op number)*, a leading minus allowed on the first number only.
  const tokens = s.match(/^-?\d*\.?\d+|[+\-×÷]|\d*\.?\d+/g);
  if (!tokens || tokens.join("") !== s) return null;
  const nums: number[] = [];
  const ops: string[] = [];
  tokens.forEach((t, i) => (i % 2 === 0 ? nums.push(Number(t)) : ops.push(t)));
  if (nums.length !== ops.length + 1 || nums.some((n) => !Number.isFinite(n))) return null;
  if (tokens.some((t, i) => (i % 2 === 0) === /^[+\-×÷]$/.test(t))) return null;
  // × and ÷ first, then + and − left to right.
  const terms: number[] = [nums[0]];
  const signs: string[] = [];
  ops.forEach((op, i) => {
    const next = nums[i + 1];
    if (op === "×") terms[terms.length - 1] *= next;
    else if (op === "÷") terms[terms.length - 1] = next === 0 ? NaN : terms[terms.length - 1] / next;
    else {
      signs.push(op);
      terms.push(next);
    }
  });
  let total = terms[0];
  signs.forEach((op, i) => (total = op === "+" ? total + terms[i + 1] : total - terms[i + 1]));
  return Number.isFinite(total) ? Math.round(total * 100) / 100 : null;
}
