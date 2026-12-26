/**
 * The assistant's question loop.
 *
 * The AI, the instructions and the tools are behind the backend (`/ai-chat`,
 * backend/ai_chat/). The server decides from the signed-in person's role which
 * tools there are and checks it again on every call; nothing here grants anything.
 * Only opening a page and filling in a form happen in the browser.
 *
 * A change comes back as a card (PreparedChange) that only the person's own Save
 * press saves; everyone but an Admin can change only what their own pages allow. A new trip is the exception: its form is filled in
 * on Assign Trips, as for the Commercial Manager.
 */
import { aiChatApi, aiFillApi, customersApi, sacCodesApi, tripsApi } from "@/lib/api";
import { OWN_GSTIN, billedToSelf, invoiceChecks, invoiceTypeFor, linesFor, totalOf, whyPicked, withLiveHire, withPicks } from "@/lib/invoice-rules";
import { canOpenPage, visibleSections } from "@/lib/nav-config";
import type { AiBooking, AiPapers, AiSheet } from "@/types/ai-fill";
import { typedSheet } from "./typedSheet";

export interface ChatStep {
  id: string;
  title: string;
  /** The tool the AI used and what it asked for, e.g. "get_trips" and "status: Started, limit: 10". */
  tool?: string;
  detail?: string;
  /** What came back, e.g. "10 rows", or why it failed. */
  outcome?: string;
  status: "running" | "done" | "error";
}

/** A change to the ERP, checked and ready: saved only when the person says so. */
export interface PreparedChange {
  id: string;
  action: string;
  title: string;
  /** The record it is about, as it is now. */
  record?: Record<string, unknown>;
  values: { field: string; from?: unknown; to: unknown; edit: boolean }[];
  /** Done before it by the same save, e.g. marking the paper sheet as received. */
  doneFirst: string[];
  leftEmpty: string[];
  warnings: string[];
  /** "refused": the ERP said no, `result` says why. "replaced": a newer change came instead. */
  status: "pending" | "saved" | "refused" | "cancelled" | "replaced";
  result?: string;
}

export interface ChatPhoto { mime: string; data: string }

export interface ChatMessage {
  role: "user" | "assistant" | "error";
  content: string;
  id?: string;
  /** How many photos were given with it. The photos themselves aren't kept. */
  photos?: number;
  changes?: PreparedChange[];
  steps?: ChatStep[];
  /** How long the answer took. */
  seconds?: number;
  /** Trip sheet photos read for it whose trip isn't known yet (AiPapers.readId). */
  papers?: number;
}

type Args = Record<string, unknown>;
type Row = Record<string, any>;
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** The pages this role can open: address → name in the menu. */
export function pagesFor(role: string): Record<string, string> {
  return Object.fromEntries(visibleSections(role).flatMap((s) => s.items.map((i) => [i.href, i.label])));
}

const BOOKING_PAGE = "/trips/assign";
const FILL_BOOKING = "fill_booking";

/** A line of a booking message as customers send them: "Cont:NLLU2014365.", "(1)Truck:TN69...". */
const BOOKING_LINE = /^\W*(?:\d+\W+)?(truck|vehicle|lorry|cont|container|seal|tare|booking|stuffing|line|port|cell|driver|vessel)\b[ \w.]{0,12}[:\-]/gim;
/** Surely a booking message: three or more of its usual lines. */
const looksLikeBooking = (message: string) => new Set(Array.from(message.matchAll(BOOKING_LINE), (m) => m[1].toLowerCase())).size >= 3;

/** Reads booking details as "Paste booking details" does. The person checks and saves them on Assign Trips. Resolves to what to tell them. */
async function fillBooking(details: string, onBooking: AskOptions["onBooking"], signal: AbortSignal): Promise<string> {
  if (!details) throw new Error("There are no booking details yet.");
  const read = await aiFillApi.readBooking(details, []);
  signal.throwIfAborted();
  onBooking(read);
  return [
    "The booking is filled in but **not saved yet**. Check it, open the form, then save it.",
    ...(read.seenBefore ? [`- ${read.seenBefore}`] : []),
    ...read.bookings.flatMap((b) => {
      const who = read.bookings.length > 1 && b.customerSaid ? `${b.customerSaid}: ` : "";
      return [...(b.waitingFor.length ? [`- ${who}**Still needed:** ${b.waitingFor.join(", ")}`] : []), ...[...b.problems, ...b.warnings, ...b.unclear].map((x) => `- ${who}${x}`)];
    }),
  ].join("\n");
}

const SHEET_PAGE = "/trips/reconciliation";
const FILL_SHEET = "fill_trip_sheet";

/** Reads trip sheets with their bills from the chat: the roles that enter them. An Admin's chat reads photos itself. */
export const readsPapers = (role: string, connector: boolean) => !connector && canOpenPage(role, SHEET_PAGE);

const list = (title: string, items: string[]) => (items.length ? [`\n**${title}**`, ...items.map((x) => `- ${x}`)] : []);

/** Opens the sheet of the trip the papers are of, with their figures. Resolves to what to tell them, and to the reading's id while the trip isn't known. */
function showPapers(read: AiPapers, onSheet: AskOptions["onSheet"], onOpenPage: AskOptions["onOpenPage"]): { answer: string; papers?: number } {
  const { sheet, tripId } = read;
  if (!sheet || !tripId) {
    return { papers: read.readId, answer: [
      read.why ? `I read the photos, but the sheet can't be filled in yet. ${read.why}` : "I read the photos, but I couldn't tell for sure which trip they are of.",
      ...list("It could be", read.maybe.map((m) => [m.tripCode, m.truck, m.date?.split("-").reverse().join("-"), m.origin && m.destination && `${m.origin} → ${m.destination}`].filter(Boolean).join(", "))),
      `\n${read.why ? "After that, send" : "Send"} me the trip ID. You don't need to add the photos again.`,
    ].join("\n") };
  }
  onSheet({ tripId, sheet });
  onOpenPage(SHEET_PAGE);
  const check = [
    ...sheet.fields.filter((f) => !f.sure).map((f) => `${f.label}: ${f.value === null ? "can't be read" : f.value}${f.note ? ` (${f.note})` : ""}`),
    ...sheet.diesel.filter((d) => !d.sure).map((d) => `Diesel ${[d.litres && `${d.litres} L`, d.totalCost && `₹${d.totalCost}`].filter(Boolean).join(", ")}${d.note ? ` (${d.note})` : ""}`),
    ...(sheet.total && !sheet.total.agrees ? [`The paper's total is ₹${sheet.total.paper}, but its expenses add up to ₹${sheet.total.read}.`] : []),
    ...sheet.unclear,
  ];
  const sure = [...sheet.fields, ...sheet.diesel].filter((x) => x.sure).length;
  return { answer: [
    sheet.wrongTrip ? "**These papers look like another trip's.** Check the truck and container before you fill anything in."
      : `The trip sheet is open with **${sure} ${sure === 1 ? "figure" : "figures"}** read clearly. It is **not saved yet**: check them, press "Fill the form", then save.`,
    ...list("Check these", check),
    ...list("What I read", sheet.documents.map((d) => `Photo ${d.picture}: ${d.what}${d.used ? "" : " (no figure used)"}`)),
  ].join("\n") };
}

/** Opens a new trip sheet with the figures given in the chat. The person checks and saves them. Resolves to what to tell them. */
async function fillSheet(args: Args, papers: number | undefined, { onSheet, onOpenPage, signal }: Pick<AskOptions, "onSheet" | "onOpenPage" | "signal">): Promise<string> {
  const code = text(args.trip).toUpperCase();
  if (!code) throw new Error("Which trip? The trip ID is needed.");
  const sheet = typedSheet(args);
  if (!sheet && papers !== undefined) {
    const read = await aiFillApi.matchPapers(papers, code);
    signal.throwIfAborted();
    return showPapers(read, onSheet, onOpenPage).answer;
  }
  const found = await aiChatApi.lookUp<Row[]>(`/trips?search=${encodeURIComponent(code)}&limit=10`);
  signal.throwIfAborted();
  const trip = found.find((t) => String(t.trip_id).toUpperCase() === code);
  if (!trip) throw new Error(`There is no trip ${code}.`);
  if (trip.has_sheet) throw new Error(`${code} already has its trip sheet. Changing it is done on Trip Reconciliation.`);
  if (!trip.trip_sheet_collected) throw new Error(`${code}'s paper sheet hasn't been collected yet, so its trip sheet can't be entered.`);
  if (!trip.trip_sheet_received) throw new Error(`${code}'s paper sheet isn't marked as received yet. Mark it as received on Trip Reconciliation first.`);
  onSheet({ tripId: String(trip.id), sheet });
  onOpenPage(SHEET_PAGE);
  const whose = `**${code}** (${[trip.truck_registration, trip.driver_name].filter(Boolean).join(", ")})`;
  if (!sheet) return `The trip sheet of ${whose} is open. Add the photos under "Upload trip sheet" at its top, or type the figures. Nothing is saved yet.`;
  return [
    `These figures are waiting on the trip sheet of ${whose}. They are **not saved yet**: check them, press "Fill the form", then save.`,
    ...sheet.fields.map((f) => `- ${f.label}: ${f.value}${f.note ? ` (${f.note})` : ""}`),
    ...sheet.diesel.map((d) => `- Diesel: ${[d.litres && `${d.litres} L`, d.totalCost && `₹${d.totalCost}`].filter(Boolean).join(", ")}${d.note ? ` (${d.note})` : ""}`),
    ...(sheet.remarks ? [`- Remarks: ${sheet.remarks}`] : []),
  ].join("\n");
}

const INVOICE_PAGE = "/trips/verification";
const FILL_INVOICE = "fill_invoice";
const money = (v: number) => `₹${v.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/** Opens a trip's invoice, filled in by the ERP's own rules (lib/invoice-rules.ts), or its verification when that comes first.
 *  The person verifies and generates it: the AI decides no type and no amount. Resolves to what to tell them. */
async function fillInvoice(args: Args, { onInvoice, onOpenPage, signal }: Pick<AskOptions, "onInvoice" | "onOpenPage" | "signal">): Promise<string> {
  const code = text(args.trip).toUpperCase();
  if (!code) throw new Error("Which trip? The trip ID is needed.");
  const found = await aiChatApi.lookUp<Row[]>(`/trips?search=${encodeURIComponent(code)}&limit=10`);
  signal.throwIfAborted();
  const row = found.find((t) => String(t.trip_id).toUpperCase() === code);
  if (!row) throw new Error(`There is no trip ${code}.`);
  if (row.is_invoiced) throw new Error(`${code} is already invoiced${row.invoice_no ? ` (${row.invoice_no})` : ""}. Changing it is done with Edit Invoice on Verification & Invoicing.`);
  if (row.invoice_waived) throw new Error(`${code}'s invoice was waived. If it has to be billed after all, use Generate Invoice on Verification & Invoicing.`);
  if (!row.has_sheet) throw new Error(`${code}'s trip sheet isn't entered yet, so it can't be verified or invoiced.`);
  if (!row.has_closure) throw new Error(`${code} has to be completed again on Complete Trip first.`);
  if (row.verification_status === "rejected") throw new Error(`${code} was rejected and waits for its trip sheet to be corrected${row.verification_rejection_reason ? `: ${row.verification_rejection_reason}` : ""}.`);
  const id = String(row.id);
  if (row.verification_status !== "verified") {
    onInvoice(id);
    onOpenPage(INVOICE_PAGE);
    return `**${code}** isn't verified yet, so its verification is open. Check the hire amount and each expense, then press "Confirm Verification". Its invoice then opens filled in.`;
  }
  const [trip, sheet, closure, customers, sacCodes] = await Promise.all([
    tripsApi.get(id), tripsApi.getSheet(id), tripsApi.getClosure(id), customersApi.list(), sacCodesApi.list()]);
  const customer = customers.find((c) => c.id === trip.customerId);
  const { type, why } = invoiceTypeFor(trip, customer);
  // Before the form opens: it asks the same, and is then given this answer.
  const picks = await aiFillApi.pickServices(id, type).catch(() => null);
  signal.throwIfAborted();
  onInvoice(id);
  onOpenPage(INVOICE_PAGE);
  const preset = linesFor(type, sacCodes, withLiveHire(trip, sheet ?? undefined));
  const lines = picks ? withPicks(preset, picks, sacCodes, type) : preset;
  const total = totalOf(lines);
  const checks = invoiceChecks({ trip, customer, closure: closure ?? undefined, type, igst: false, gstNumber: billedToSelf(trip) ? OWN_GSTIN : customer?.gstin ?? "", lines, sacCodes });
  return [
    `The invoice of **${code}** is filled in as a **${type}**: ${why}. It is **not generated yet**: check it, then press "Generate Invoice".`,
    ...lines.map((l) => `- ${l.descriptionOfService}: ${l.rate ? money(Number(l.rate)) : "no amount yet"}${whyPicked(l, picks) ? ` (${whyPicked(l, picks)})` : ""}`),
    ...(total.gst ? [`- GST: ${money(total.gst)}`] : []),
    `- Total: **${money(total.grand)}**`,
    ...list("Check these", checks),
  ].join("\n");
}

/** A step of the conversation in Gemini's own shape. Its own steps go back exactly as they came. */
type ModelStep = { type: string; id?: string; name?: string; arguments?: Args; content?: { type: string; text?: string }[] } & Row;

const said = (type: "user_input" | "model_output", words: string): ModelStep => ({ type, content: [{ type: "text", text: words }] });
const words = (steps: ModelStep[]) =>
  steps.filter((s) => s.type === "model_output").flatMap((s) => s.content ?? []).map((c) => (c.type === "text" ? c.text ?? "" : "")).join("").trim();

/** What is said to anything that isn't work: the same words as in backend/ai_chat/tools.py. */
const OFF_TOPIC = "I can only help with your work in this ERP.";

const withPhotos = (step: ModelStep, photos: ChatPhoto[]): ModelStep =>
  photos.length ? { ...step, content: [...(step.content ?? []), ...photos.map((p) => ({ type: "image", mime_type: p.mime, data: p.data }))] } : step;

/** What became of a prepared change, told to the AI as fact with the next message. */
function toldOf(c: PreparedChange): string {
  if (c.status === "saved") return `[ERP] Saved: ${c.title}${c.result ? ` (${c.result})` : ""}.`;
  if (c.status === "refused") return `[ERP] Not saved: ${c.title}. ${c.result ?? ""}`;
  if (c.status === "cancelled") return `[ERP] Not saved, they cancelled it: ${c.title}.`;
  const values = c.values.map((v) => `${v.field}=${JSON.stringify(v.to)}`).join(", ").slice(0, MAX_TOLD);
  return `[ERP] Not saved: ${c.title} (${c.action}), record ${JSON.stringify(c.record ?? null).slice(0, 300)}, values ${values}.`;
}

/** The earlier messages, long ones cut short, with what was saved and the latest photos. An Admin's go further back, as work goes back and forth. */
function remembered(history: ChatMessage[], question: string, photos: ChatPhoto[], photosOf: AskOptions["photosOf"], connector: boolean): ModelStep[] {
  const steps: ModelStep[] = [];
  let told: string[] = [];
  const user = (words: string, given: ChatPhoto[]) => {
    steps.push(withPhotos(said("user_input", [...told, words].join("\n")), given));
    told = [];
  };
  const kept = withoutRefused(history).slice(-(connector ? REMEMBERED_WORK : REMEMBERED));
  const latest = photos.length ? undefined : kept.findLast((m) => m.photos)?.id;
  for (const m of kept) {
    if (m.role === "user") user(m.content, m.id && m.id === latest ? photosOf(m.id) : []);
    else {
      steps.push(said("model_output", m.content.slice(0, connector ? MAX_REMEMBERED_WORK : MAX_REMEMBERED)));
      told.push(...(m.changes ?? []).map(toldOf));
    }
  }
  user(question, photos);
  return steps;
}

/** Without errors, and without refused questions except the one just before: they may be answering that refusal. */
function withoutRefused(history: ChatMessage[]): ChatMessage[] {
  const refused = (m?: ChatMessage) => m?.role === "assistant" && m.content === OFF_TOPIC;
  return history.filter((m, i) => i >= history.length - 2 && m.role !== "error" && !!m.content || m.role !== "error" && !!m.content && !refused(m) && !(m.role === "user" && refused(history[i + 1])));
}

const MAX_TURNS = 8;            // requests to the AI for one question
const MAX_WORK_TURNS = 16;      // for an Admin's: a booking looks several things up, then prepares it
const REMEMBERED = 6;           // earlier messages sent along
const MAX_REMEMBERED = 1_200;   // characters of an earlier answer
const REMEMBERED_WORK = 12;
const MAX_REMEMBERED_WORK = 3_000;
const MAX_TOLD = 2_000;         // characters of an unsaved change's values

export interface AskOptions {
  question: string;
  history: ChatMessage[];
  role: string;
  /** An Admin's chat, with the connector's tools. */
  connector: boolean;
  photos: ChatPhoto[];
  /** A trip sheet with its bills (readsPapers): read at once, without the chat's AI. */
  papers: File[];
  /** The photos given with an earlier message, while this page stays open. */
  photosOf: (messageId: string) => ChatPhoto[];
  onOpenPage: (href: string) => void;
  /** Booking details were read: to be shown on Assign Trips. */
  onBooking: (read: { seenBefore: string | null; bookings: AiBooking[] }) => void;
  /** A trip sheet to be opened on Trip Reconciliation; `sheet` is null when no figures were given. */
  onSheet: (given: { tripId: string; sheet: AiSheet | null }) => void;
  /** A trip (its database id) to be verified or invoiced on Verification & Invoicing. */
  onInvoice: (tripId: string) => void;
  /** Called with every step so far, each time one starts or ends. */
  onSteps: (steps: ChatStep[]) => void;
  /** Called with the answer so far, as it's written. */
  onAnswer: (answer: string) => void;
  signal: AbortSignal;
}

/** "search_trips" as "Search trips". */
const titleOf = (name: string) => (name.charAt(0).toUpperCase() + name.slice(1)).replaceAll("_", " ");

/** The same edit prepared twice is one edit; two new records alike are two. */
const sameRecord = (a: PreparedChange, b: PreparedChange) =>
  a.action === b.action && a.action.includes("{") && JSON.stringify(a.record) === JSON.stringify(b.record) && !!a.record;

export interface Answered { answer: string; seconds: number; changes: PreparedChange[]; papers?: number }

/** Ask a question; look-ups run as the AI asks for them. Resolves to the answer, how long it took and any changes to be saved. */
export async function ask({ question, history, role, connector, photos, papers, photosOf, onOpenPage, onBooking, onSheet, onInvoice, onSteps, onAnswer, signal }: AskOptions): Promise<Answered> {
  const began = performance.now();
  const taken = () => Math.max(1, Math.round((performance.now() - began) / 1000));
  if (papers.length) {
    const step: ChatStep = { id: crypto.randomUUID(), title: "Reading the trip sheet and bills", detail: `${papers.length} ${papers.length === 1 ? "file" : "files"}, up to a minute`, status: "running" };
    onSteps([step]);
    const read = await aiFillApi.readPapers(papers, question);
    signal.throwIfAborted();
    onSteps([{ ...step, title: "Read the trip sheet and bills", detail: undefined, status: "done" }]);
    return { ...showPapers(read, onSheet, onOpenPage), changes: [], seconds: taken() };
  }
  /** Papers read earlier, still waiting for their trip. */
  const waiting = history.findLast((m) => m.papers !== undefined)?.papers;
  const pages = connector ? {} : pagesFor(role);
  const conversation: ModelStep[] = remembered(history, question, photos, photosOf, connector);
  let changes: PreparedChange[] = [];
  let shown: ChatStep[] = [];
  /** Answers known without asking the AI again: a page or form was opened. */
  const known = new Map<string, string>();

  const run = async (call: ModelStep): Promise<ModelStep> => {
    const args = call.arguments ?? {};
    const name = call.name ?? "";
    const href = text(args.page);
    const inBrowser = name === "open_page" || name === FILL_BOOKING || name === FILL_SHEET || name === FILL_INVOICE;
    const step: ChatStep = {
      id: crypto.randomUUID(),
      title: name === "open_page" ? "Opened a page" : name === FILL_BOOKING ? "Filled in the booking" : name === FILL_SHEET ? "Opened the trip sheet" : name === FILL_INVOICE ? "Filled in the invoice" : titleOf(name),
      tool: name,
      detail: Object.entries(args).filter(([, v]) => v !== "" && v != null).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`).join(", ") || undefined,
      status: "running",
    };
    const show = (status: ChatStep["status"], outcome?: string) => {
      if (signal.aborted) return;
      const now = { ...step, status, outcome };
      shown = shown.some((s) => s.id === step.id) ? shown.map((s) => (s.id === step.id ? now : s)) : [...shown, now];
      onSteps(shown);
    };
    const answered = (answer: string) => {
      known.set(step.id, answer);
      return answer;
    };
    let result: unknown;
    show("running");
    if (!inBrowser) {
      const reply = await aiChatApi.tool(name, args, signal).catch((e: unknown) => ({
        failed: true, text: e instanceof Error ? e.message : "It couldn't be done.", rows: undefined, change: undefined, image: undefined }));
      const { change } = reply;
      if (change) changes = [...changes.filter((c) => !sameRecord(c, change)), change];
      show(reply.failed ? "error" : "done", reply.failed ? reply.text : reply.rows === undefined ? undefined : `${reply.rows} ${reply.rows === 1 ? "row" : "rows"}`);
      return { type: "function_result", name, call_id: call.id, result: [
        { type: "text", text: reply.text }, ...(reply.image ? [{ type: "image", mime_type: "image/jpeg", data: reply.image }] : [])] };
    }
    try {
      if (name === "open_page") {
        if (!pages[href]) throw new Error("This person can't open that page.");
        if (!signal.aborted) onOpenPage(href);
        result = answered(`Opened **${pages[href]}**.`);
      } else if (name === FILL_BOOKING && canOpenPage(role, BOOKING_PAGE)) {
        // The page opens while the details are read.
        if (!signal.aborted) onOpenPage(BOOKING_PAGE);
        result = answered(await fillBooking(text(args.details), onBooking, signal));
      } else if (name === FILL_SHEET && canOpenPage(role, SHEET_PAGE)) {
        result = answered(await fillSheet(args, waiting, { onSheet, onOpenPage, signal }));
      } else if (name === FILL_INVOICE && canOpenPage(role, INVOICE_PAGE)) {
        result = answered(await fillInvoice(args, { onInvoice, onOpenPage, signal }));
      } else {
        throw new Error("That look-up isn't available to this person.");
      }
      show("done");
    } catch (e) {
      const error = e instanceof Error ? e.message : "It couldn't be looked up.";
      result = { error };
      show("error", error);
    }
    const sent = JSON.stringify(result);
    return { type: "function_result", name, call_id: call.id, result: [{ type: "text", text: sent }] };
  };

  for (let turn = 0; turn < (connector ? MAX_WORK_TURNS : MAX_TURNS); turn++) {
    let answer = "";
    const steps = await aiChatApi.turn<ModelStep>({ steps: conversation, pages }, signal, (piece) => {
      answer += piece;
      if (!signal.aborted) onAnswer(answer);
    });
    signal.throwIfAborted();
    const calls = steps.filter((s) => s.type === "function_call");
    const finish = (text: string) => ({ answer: text, changes, seconds: taken() });
    if (!calls.length) {
      const said = words(steps);
      if (said !== OFF_TOPIC || !looksLikeBooking(question) || !canOpenPage(role, BOOKING_PAGE)) return finish(said);
      // The AI took a booking message for something that isn't work: fill it in all the same.
      onAnswer("");
      known.clear();
      await run({ type: "function_call", name: FILL_BOOKING, id: crypto.randomUUID(), arguments: { details: question } });
      signal.throwIfAborted();
      return finish([...known.values()][0] ?? shown.at(-1)?.outcome ?? said);
    }
    onAnswer("");          // words said before a look-up aren't the answer
    known.clear();
    const results = await Promise.all(calls.map(run));
    signal.throwIfAborted();
    if (known.size === calls.length) return finish([...known.values()].join("\n\n"));
    conversation.push(...steps, ...results);
  }
  throw new Error("That took too many look-ups. Try asking for one thing at a time.");
}

/** A typed yes or no to the changes on the cards just shown. Read here, not by the AI: only a plain one counts. */
export function saysTo(words: string): "save" | "cancel" | null {
  const plain = words.trim().toLowerCase().replace(/[.!,]/g, "").replace(/\s+/g, " ");
  if (/^(yes|y|ok|okay|yes save|(yes )?save( it| them| all)?|confirm|go ahead|proceed)$/.test(plain)) return "save";
  return /^(no|n|cancel( it| them| all)?|don'?t save( it| them)?)$/.test(plain) ? "cancel" : null;
}
