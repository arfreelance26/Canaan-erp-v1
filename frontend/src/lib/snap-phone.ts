/** Snap To Fill from a phone (2026-12-25): the phone's side. No login: the QR
 *  code's secret (after the # in the address, so it never reaches a server's
 *  logs) and this phone's own id are sent with every request. Kept apart from
 *  lib/api.ts, whose requests carry a login and go to the login page on 401. */
import { paperForm, type PaperCorners, type PaperSource, type TripPaperKind } from "@/lib/api";

const BASE = (process.env.NEXT_PUBLIC_API_URL ?? "http://127.0.0.1:8000").replace(/\/$/, "");
const DEVICE_KEY = "canaan_snap_device";

/** The phone's page: open to anyone holding a QR code, so no login is asked. */
export function isSnapPage(pathname: string | null): boolean {
  return /^\/snap(\/|$)/.test(pathname ?? "");
}

export type SnapTrip = { trip_code: string; expires_at: string; counts: Record<TripPaperKind, number>; room: number; /** Photos this phone has added. */ added: number };

export class SnapError extends Error {
  /** over: the link has ended; nothing more can be sent with it. */
  constructor(message: string, readonly over: boolean) { super(message); this.name = "SnapError"; }
}

/** The same phone keeps its id, so a refresh or a second scan still works. */
function deviceId(): string {
  let id = "";
  try { id = localStorage.getItem(DEVICE_KEY) ?? ""; } catch { /* private browsing */ }
  if (id.length < 16) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    try { localStorage.setItem(DEVICE_KEY, id); } catch { /* lasts for this page */ }
  }
  return id;
}

export function snapPhone(code: string) {
  const device = deviceId();
  async function go<T>(path: string, method: string, body?: FormData): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${BASE}/snap${path}`, {
        method, body, headers: { "X-Snap-Code": code, "X-Snap-Device": device }, signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new SnapError("No connection. Check the phone's internet, then try again.", false);
    }
    if (!res.ok) {
      const detail = await res.json().then((b: { detail?: unknown }) => b.detail, () => null);
      throw new SnapError(typeof detail === "string" ? detail : "That didn't work. Try again.", res.status === 410 || (path === "/open" && res.status === 409));
    }
    return (res.status === 204 ? undefined : await res.json()) as T;
  }
  return {
    open: () => go<SnapTrip>("/open", "POST"),
    addPaper: (photo: Blob, kind: TripPaperKind, source?: PaperSource) => go<{ id: number }>("/papers", "POST", paperForm(photo, kind, source)),
    recutPaper: (id: number, photo: Blob, corners: PaperCorners) => {
      const form = new FormData();
      form.append("file", photo, "trip-paper.jpg");
      form.append("corners", JSON.stringify(corners));
      return go<{ id: number }>(`/papers/${id}/image`, "PUT", form);
    },
    removePaper: (id: number) => go<void>(`/papers/${id}`, "DELETE"),
    end: () => go<{ ok: boolean }>("/end", "POST"),
  };
}
