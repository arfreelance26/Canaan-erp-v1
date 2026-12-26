/**
 * The assistant's look-ups and its question loop.
 *
 * The AI itself is behind the backend (`/ai-chat`, backend/ai_chat/), which holds
 * the key, the instructions and the list of look-ups. The look-ups run here, with
 * the signed-in person's own login, and each only for a role that has the page
 * showing the same records. What they return goes to Google with the question:
 * never phone numbers, emails, licence or GST numbers.
 */
import { aiChatApi, aiFillApi } from "@/lib/api";
import { todayIst } from "@/lib/format-date";
import { canOpenPage, visibleSections } from "@/lib/nav-config";
import type { AiBooking, AiSheet } from "@/types/ai-fill";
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

export interface ChatMessage {
  role: "user" | "assistant" | "error";
  content: string;
  id?: string;
  steps?: ChatStep[];
  /** How long the answer took. */
  seconds?: number;
}

type Args = Record<string, unknown>;
type Row = Record<string, any>;
type LookUp = {
  title: string;
  /** Open to a role that has any of these pages. */
  pages: string[];
  run: (args: Args, role: string) => Promise<unknown>;
};

const TRIP_PAGES = ["/trips/assign", "/trips/current", "/trips/history", "/trips/sheet-collection", "/trips/reconciliation", "/trips/verification"];
const TRIP_MONEY_PAGES = ["/trips/assign", "/trips/history", "/trips/reconciliation", "/trips/verification"];
const opensAny = (role: string, pages: string[]) => pages.some((p) => canOpenPage(role, p));

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const count = (v: unknown, usual: number, most: number) => Math.min(Math.max(Math.trunc(Number(v)) || usual, 1), most);

/** `?search=…&limit=…`, leaving out what is empty. */
function query(values: Record<string, string | number>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(values)) if (v !== "" && v !== 0) q.set(k, String(v));
  return `?${q}`;
}

/** One page of a list, saying whether there may be more. */
async function page(path: string, args: Args, extra: Record<string, string>, row: (r: Row) => Row) {
  const limit = count(args.limit, 10, 50);
  const offset = Math.max(Math.trunc(Number(args.offset)) || 0, 0);
  const rows = await aiChatApi.lookUp<Row[]>(`${path}${query({ search: text(args.search), ...extra, limit, offset })}`);
  return { rows: rows.map(row), more_may_exist: rows.length === limit, next_offset: rows.length === limit ? offset + limit : null };
}

const trucks = () => aiChatApi.lookUp<Row[]>("/trucks");
const plain = (reg: unknown) => String(reg ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** The truck asked for (as the filter) and every truck's registration number by id. */
async function truckFilter(args: Args) {
  const all = await trucks();
  const names = new Map(all.map((t) => [String(t.id), t.registration_number]));
  const wanted = plain(args.truck);
  if (!wanted) return { filter: {} as Record<string, string>, names };
  const truck = all.find((t) => plain(t.registration_number) === wanted);
  if (!truck) throw new Error(`No truck has the number ${wanted}.`);
  return { filter: { truck_id: String(truck.id) }, names };
}

/** Document → [name, days of notice before it expires]. */
const TRUCK_DOCUMENTS: Record<string, [string, number]> = {
  fc_expiry_date: ["FC (Fitness Certificate)", 30],
  national_permit_date: ["National Permit", 10],
  local_permit_date: ["Local Permit", 10],
  pollution_certificate_date: ["PUC", 7],
  road_tax_date: ["Road Tax", 10],
  insurance_expiry_date: ["Insurance", 7],
};

/** Same names as backend/ai_chat/tools.py, where the AI is told what each one does. */
const LOOK_UPS: Record<string, LookUp> = {
  get_overview: {
    title: "Checked the overview",
    pages: ["/"],
    run: async () => {
      const d = await aiChatApi.lookUp<Row>("/dashboard/overview");
      const { active_trips, total_trips, trip_status_counts, completed_pending_closure, compliance_expired, compliance_expiring_soon, pending_leave_requests, total_trucks, total_drivers } = d;
      return { active_trips, total_trips, trip_status_counts, completed_pending_closure, compliance_expired, compliance_expiring_soon, pending_leave_requests, total_trucks, total_drivers };
    },
  },
  get_pending_work: {
    title: "Counted the pending work",
    pages: TRIP_PAGES,
    run: () => aiChatApi.lookUp("/trips/ai-counts"),
  },
  get_trips: {
    title: "Looked up trips",
    pages: TRIP_PAGES,
    run: (args, role) => {
      const money = opensAny(role, TRIP_MONEY_PAGES);
      return page("/trips", args, { status: text(args.status) }, (t) => ({
        trip_id: t.trip_id, status: t.status, customer: t.shipper_consignee, cargo: t.cargo_classification, container_size: t.container_specification, truck: t.truck_registration, driver: t.driver_name,
        from: t.origin, to: t.destination, scheduled_date: t.scheduled_date, trip_type: t.trip_category,
        containers: [t.container_number, t.container_number_1, t.container_number_2].filter(Boolean),
        approx_km: t.approx_km ?? null,
        sheet_collected: t.trip_sheet_collected, sheet_received: t.trip_sheet_received,
        verification: t.verification_status, invoiced: t.is_invoiced,
        ...(money ? { hire_amount: t.sheet_hire_amount ?? null, booked_hire: t.transport_hire_amount ?? null } : {}),
      }));
    },
  },
  get_compliance_alerts: {
    title: "Checked truck documents",
    pages: ["/maintenance/compliance", "/resources/fleet"],
    run: async () => {
      const today = Date.parse(todayIst());
      const alerts = (await trucks()).flatMap((t) =>
        Object.entries(TRUCK_DOCUMENTS).flatMap(([field, [document, notice]]) => {
          if (!t[field]) return [];
          const days_left = Math.round((Date.parse(String(t[field]).slice(0, 10)) - today) / 86_400_000);
          return days_left <= notice ? [{ truck: t.registration_number, document, expiry_date: t[field], days_left, expired: days_left < 0 }] : [];
        }));
      return { total: alerts.length, alerts: alerts.sort((a, b) => a.days_left - b.days_left) };
    },
  },
  get_fuel_log: {
    title: "Looked up diesel fills",
    pages: ["/maintenance/fuel-history"],
    run: async (args) => {
      const { filter, names } = await truckFilter(args);
      const rows = await aiChatApi.lookUp<Row[]>(`/maintenance/fuel-logs${query({ ...filter, limit: count(args.limit, 10, 50) })}`);
      return rows.map((l) => ({
        date: l.date, truck: names.get(String(l.truck_id)) ?? null, litres: l.litres, price_per_litre: l.price_per_litre,
        total_cost: l.total_cost, odometer: l.odometer, fuel_station: l.fuel_station, mileage: l.mileage,
      }));
    },
  },
  search_customers: {
    title: "Looked up customers",
    pages: ["/resources/customers"],
    run: (args) => page("/customers", args, {}, (c) => ({ name: c.name, customer_type: c.customer_type, is_gta: c.is_gta })),
  },
  search_drivers: {
    title: "Looked up drivers",
    pages: ["/resources/drivers"],
    run: (args) => page("/drivers", args, {}, (d) => ({ driver_id: d.driver_id, name: d.name, license_expiry_date: d.license_expiry_date })),
  },
  get_maintenance_records: {
    title: "Looked up maintenance",
    pages: ["/maintenance/history"],
    run: async (args) => {
      const { filter, names } = await truckFilter(args);
      return page("/maintenance/records", args, filter, (r) => ({
        date: r.date, truck: names.get(String(r.truck_id)) ?? null, type: r.maintenance_type, description: r.description, cost: r.cost, odometer: r.odometer,
      }));
    },
  },
  get_maintenance_summary: {
    title: "Added up maintenance",
    pages: ["/maintenance/history"],
    run: () => aiChatApi.lookUp("/maintenance/ai-counts"),
  },
  get_attendance_summary: {
    title: "Checked attendance",
    pages: ["/attendance/drivers", "/attendance/staff"],
    run: async (args, role) => {
      const category = args.category === "staff" ? "staff" : "driver";
      if (!canOpenPage(role, category === "staff" ? "/attendance/staff" : "/attendance/drivers")) {
        throw new Error(`This person's role doesn't show ${category} attendance.`);
      }
      const from = text(args.from_date) || todayIst();
      const rows = await aiChatApi.lookUp<Row[]>(`/attendance/summary${query({ category, from, to: text(args.to_date) || from })}`);
      return rows.map(({ id: _id, code: _code, ...rest }) => rest);
    },
  },
};

/** The pages this role can open: address → name in the menu. */
export function pagesFor(role: string): Record<string, string> {
  return Object.fromEntries(visibleSections(role).flatMap((s) => s.items.map((i) => [i.href, i.label])));
}

export const lookUpsFor = (role: string) => Object.keys(LOOK_UPS).filter((name) => opensAny(role, LOOK_UPS[name].pages));

const BOOKING_PAGE = "/trips/assign";
const FILL_BOOKING = "fill_booking";

/** Reads booking details as "Paste booking details" does. The person checks and saves them on Assign Trips. */
async function fillBooking(details: string, onBooking: AskOptions["onBooking"], signal: AbortSignal) {
  if (!details) throw new Error("There are no booking details yet.");
  const read = await aiFillApi.readBooking(details, []);
  signal.throwIfAborted();
  onBooking(read);
  return {
    saved: false,
    read_before: read.seenBefore,
    bookings: read.bookings.map((b) => ({
      customer: b.customerSaid, trips: b.total, still_needed: b.waitingFor, problems: b.problems, check: b.warnings, not_clear: b.unclear,
      matched: b.lines.filter((l) => l.status === "ok").map((l) => l.label),
    })),
  };
}

const SHEET_PAGE = "/trips/reconciliation";
const FILL_SHEET = "fill_trip_sheet";

/** Opens a new trip sheet with the figures given in the chat. The person checks and saves them. */
async function fillSheet(args: Args, onSheet: AskOptions["onSheet"], signal: AbortSignal) {
  const code = text(args.trip).toUpperCase();
  if (!code) throw new Error("Which trip? The trip ID is needed.");
  const found = await aiChatApi.lookUp<Row[]>(`/trips${query({ search: code, limit: 10 })}`);
  signal.throwIfAborted();
  const trip = found.find((t) => String(t.trip_id).toUpperCase() === code);
  if (!trip) throw new Error(`There is no trip ${code}.`);
  if (trip.has_sheet) throw new Error(`${code} already has its trip sheet. Changing it is done on Trip Reconciliation.`);
  if (!trip.trip_sheet_collected) throw new Error(`${code}'s paper sheet hasn't been collected yet, so its trip sheet can't be entered.`);
  if (!trip.trip_sheet_received) throw new Error(`${code}'s paper sheet isn't marked as received yet. Mark it as received on Trip Reconciliation first.`);
  const sheet = typedSheet(args);
  onSheet({ tripId: String(trip.id), sheet });
  return {
    saved: false, trip: code, truck: trip.truck_registration, driver: trip.driver_name,
    waiting_on_the_sheet: sheet ? [...sheet.fields.map((f) => `${f.label}: ${f.value}`), ...sheet.diesel.map((d) => `Diesel: ${d.litres || "?"} L`), ...(sheet.remarks ? ["Remarks"] : [])] : [],
    check: sheet ? [...sheet.fields, ...sheet.diesel].flatMap((f) => f.note ?? []) : [],
  };
}

/** A step of the conversation in Gemini's own shape. Its own steps go back exactly as they came. */
type ModelStep = { type: string; id?: string; name?: string; arguments?: Args; content?: { type: string; text?: string }[] } & Row;

const said = (type: "user_input" | "model_output", words: string): ModelStep => ({ type, content: [{ type: "text", text: words }] });
const words = (steps: ModelStep[]) =>
  steps.filter((s) => s.type === "model_output").flatMap((s) => s.content ?? []).map((c) => (c.type === "text" ? c.text ?? "" : "")).join("").trim();

/** "10 rows", when a look-up gives a list. */
function rowsIn(result: unknown): string | undefined {
  const r = result as Row | null;
  const list = Array.isArray(r) ? r : r?.rows ?? r?.alerts;
  return Array.isArray(list) ? `${list.length} ${list.length === 1 ? "row" : "rows"}` : undefined;
}

const MAX_TURNS = 8;            // requests to the AI for one question
const REMEMBERED = 10;          // earlier messages sent along
const MAX_RESULT = 40_000;      // characters of one look-up's result

export interface AskOptions {
  question: string;
  history: ChatMessage[];
  role: string;
  onOpenPage: (href: string) => void;
  /** Booking details were read: to be shown on Assign Trips. */
  onBooking: (read: { seenBefore: string | null; bookings: AiBooking[] }) => void;
  /** A trip sheet to be opened on Trip Reconciliation; `sheet` is null when no figures were given. */
  onSheet: (given: { tripId: string; sheet: AiSheet | null }) => void;
  /** Called with every step so far, each time one starts or ends. */
  onSteps: (steps: ChatStep[]) => void;
  /** Called with the answer so far, as it's written. */
  onAnswer: (answer: string) => void;
  signal: AbortSignal;
}

/** Ask a question; look-ups run as the AI asks for them. Resolves to the answer and how long it took. */
export async function ask({ question, history, role, onOpenPage, onBooking, onSheet, onSteps, onAnswer, signal }: AskOptions): Promise<{ answer: string; seconds: number }> {
  const began = performance.now();
  const pages = pagesFor(role);
  const tools = [...lookUpsFor(role), ...(canOpenPage(role, BOOKING_PAGE) ? [FILL_BOOKING] : []), ...(canOpenPage(role, SHEET_PAGE) ? [FILL_SHEET] : [])];
  const conversation: ModelStep[] = [
    ...history.filter((m) => m.role !== "error" && m.content).slice(-REMEMBERED).map((m) => said(m.role === "user" ? "user_input" : "model_output", m.content)),
    said("user_input", question),
  ];
  let shown: ChatStep[] = [];

  const run = async (call: ModelStep): Promise<ModelStep> => {
    const args = call.arguments ?? {};
    const name = call.name ?? "";
    const href = text(args.page);
    const lookUp = tools.includes(name) ? LOOK_UPS[name] : undefined;
    const step: ChatStep = {
      id: crypto.randomUUID(),
      title: name === "open_page" ? "Opened a page" : name === FILL_BOOKING ? "Filled in the booking" : name === FILL_SHEET ? "Opened the trip sheet" : lookUp?.title ?? "Looked something up",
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
    let result: unknown;
    show("running");
    try {
      if (name === "open_page") {
        if (!pages[href]) throw new Error("This person can't open that page.");
        if (!signal.aborted) onOpenPage(href);
        result = { opened: pages[href] };
      } else if (name === FILL_BOOKING && tools.includes(name)) {
        // The page opens while the details are read.
        if (!signal.aborted) onOpenPage(BOOKING_PAGE);
        result = await fillBooking(text(args.details), onBooking, signal);
      } else if (name === FILL_SHEET && tools.includes(name)) {
        result = await fillSheet(args, onSheet, signal);
        onOpenPage(SHEET_PAGE);
      } else if (lookUp) {
        result = await lookUp.run(args, role);
      } else {
        throw new Error("That look-up isn't available to this person.");
      }
      show("done", rowsIn(result));
    } catch (e) {
      const error = e instanceof Error ? e.message : "It couldn't be looked up.";
      result = { error };
      show("error", error);
    }
    let sent = JSON.stringify(result);
    if (sent.length > MAX_RESULT) sent = `${sent.slice(0, MAX_RESULT)}… (cut short: ask for fewer rows)`;
    return { type: "function_result", name, call_id: call.id, result: [{ type: "text", text: sent }] };
  };

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    let answer = "";
    const steps = await aiChatApi.turn<ModelStep>({ steps: conversation, tools, pages }, signal, (piece) => {
      answer += piece;
      if (!signal.aborted) onAnswer(answer);
    });
    signal.throwIfAborted();
    const calls = steps.filter((s) => s.type === "function_call");
    if (!calls.length) return { answer: words(steps), seconds: Math.max(1, Math.round((performance.now() - began) / 1000)) };
    onAnswer("");          // words said before a look-up aren't the answer
    conversation.push(...steps, ...(await Promise.all(calls.map(run))));
    signal.throwIfAborted();
  }
  throw new Error("That took too many look-ups. Try asking for one thing at a time.");
}
