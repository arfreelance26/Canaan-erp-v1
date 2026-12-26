import type { Trip } from "./trip";
import type { DieselEntry, TripSheetData } from "./trip-sheet";

/** How sure the reading is of one line (backend ai_fill/booking.py). */
export type AiLineStatus = "ok" | "check" | "pick" | "missing" | "info";

export type AiLine = {
  key: string;
  label: string;
  status: AiLineStatus;
  /** What the message says. */
  said: string | null;
  /** What it is in the ERP. */
  shows: string | null;
  note: string | null;
  options: { value: string; label: string }[];
  /** The route has no saved price yet. */
  addPrice: boolean;
};

/** A booking message with trips still to book. */
export type AiJob = {
  id: number;
  status: "open" | "done" | "dropped";
  total: number;
  left: number;
  booked: { id: number; code: string }[];
  text: string | null;
  files: number[];
  customerSaid: string | null;
  by: string | null;
  at: string;
  /** The first trip booked: the others are booked like it. */
  like: { code: string; customer: string; origin: string; destination: string; container: string } | null;
};

export type AiNewRoute = {
  customerId: string;
  originAddress: string;
  originState: string;
  destinationAddress: string;
  cargoClassification: string;
  containerType: string;
};

/** One booking matched to the ERP's records, for the review screen. */
export type AiBooking = AiJob & {
  /** Which truck of the message this is (0 = the first). */
  n: number;
  lines: AiLine[];
  /** The Assign Trip form's values. */
  prefill: Partial<Trip>;
  problems: string[];
  warnings: string[];
  unclear: string[];
  waitingFor: string[];
  newCustomer: { name: string } | null;
  newRoute: AiNewRoute | null;
};

/** What the person picked on the review screen. */
export type AiPicked = Partial<Record<"customer_id" | "route_id" | "container_specification" | "cargo_classification" | "trip_category" | "vehicle_id", string>>;

export type AiRestRow = { n: number; vehicleId: string; containerNumber: string; containerNumber2: string; note: string | null };
export type AiRest = AiJob & { rows: AiRestRow[]; both: boolean; trucks: { value: string; label: string }[] };
export type AiRestCheck = { problems: string[]; warnings: string[] };

/** The sheet's boxes the AI can offer a value for. */
export type AiSheetKey = keyof Pick<TripSheetData, "startKm" | "endKm" | "portPassExpense" | "weightSheetExpense" | "mamolExpense" | "claimableMamolExpense"
  | "trafficRtoExpense" | "liftOnOffExpense" | "craneOperatorExpense" | "parkingExpense" | "otherExpenses" | "tollCharges">;

export type AiSheet = {
  pictures: number;
  sameTrip: { key: string; label: string; paper: string | null; trip: string | null; status: "same" | "differs" | "unread" }[];
  /** Papers saved with the trip that didn't fit in this reading. */
  papersLeft: number;
  /** The paper names another truck or container. */
  wrongTrip: boolean;
  /** Nothing on the paper says which trip it is. */
  notSureOfTrip: boolean;
  fields: { key: AiSheetKey; label: string; value: string | null; said: string | null; sure: boolean; note: string | null }[];
  diesel: (DieselEntry & { sure: boolean; note: string | null })[];
  otherLines: { label: string; amount: string | null }[];
  total: { paper: string; read: string; agrees: boolean } | null;
  remarks: string | null;
  unclear: string[];
  /** What each picture was taken for. */
  documents: { picture: number; what: string; used: boolean }[];
};

/** A trip sheet and its bills given in the chat: read, and the trip they are of if it could be told. */
export type AiPapers = {
  /** To name the trip later without reading the photos again. */
  readId: number;
  tripId: string | null;
  sheet: AiSheet | null;
  /** Why the trip's sheet can't be entered yet. */
  why: string | null;
  maybe: { tripCode: string; date: string | null; truck: string | null; origin: string | null; destination: string | null; why: string | null }[];
};
