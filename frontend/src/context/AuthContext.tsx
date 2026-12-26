"use client";

import {
  createContext,
  useContext,
  useState,
  useEffect,
  type ReactNode,
} from "react";
import { useRouter, usePathname } from "next/navigation";
import { setRealtimeToken } from "@/lib/realtime";
import { cacheClear } from "@/lib/api-cache";
import { greetingUserKey, markLoginGreeting } from "@/lib/greetings";
import { isSnapPage } from "@/lib/snap-phone";

export type AuthUser = {
  id: number | null;
  name: string;
  email: string;
  softwareDesignation: string;
  staffId: string | null;
  photoUrl: string | null;
  /** What greetings call them; use callName(user.name, user.preferredName). */
  preferredName?: string | null;
  token?: string;
};

type AuthContextType = {
  user: AuthUser | null;
  ready: boolean;
  login: (username: string, password: string, preventRedirect?: boolean, deviceOS?: string) => Promise<AuthUser | void>;
  completeLogin: (user: AuthUser) => void;
  logout: () => void;
};

const AuthContext = createContext<AuthContextType | null>(null);
const STORAGE_KEY = "canaan_erp_user";
const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://127.0.0.1:8000").replace(/\/$/, "");

// Keeping a login alive while it's used (2026-12-10). A token lasts 12 hours;
// people working longer were thrown out mid-entry. While someone is using the
// app, a token with under RENEW_LEFT_MS to go is swapped for a fresh one
// (POST /auth/refresh; the server stops renewing 7 days after the password was
// typed). A tab nobody has touched for ACTIVE_MS isn't renewed, so a computer
// left logged in still signs itself out when its token runs out.
const RENEW_LEFT_MS = 6 * 60 * 60 * 1000;
const RENEW_CHECK_MS = 5 * 60 * 1000;
const ACTIVE_MS = 30 * 60 * 1000;

/** When a token runs out (ms), read from its payload; null if unreadable. */
function tokenExpiry(token: string): number | null {
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const exp = (JSON.parse(atob(part)) as { exp?: unknown }).exp;
    return typeof exp === "number" ? exp * 1000 : null;
  } catch {
    return null;
  }
}

function storedUser(): AuthUser | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as AuthUser) : null;
  } catch {
    return null;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [ready, setReady] = useState(false);
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored) as Partial<AuthUser>;
        // Reject sessions missing critical fields — forces a clean re-login
        if (parsed.token && parsed.softwareDesignation && parsed.name) {
          setUser(parsed as AuthUser);
        } else {
          localStorage.removeItem(STORAGE_KEY);
        }
      }
    } catch {
      localStorage.removeItem(STORAGE_KEY);
    }
    setReady(true);
  }, []);

  // Redirect unauthenticated users to /login, authenticated users away from /login
  useEffect(() => {
    if (!ready) return;
    if (isSnapPage(pathname)) return;   // a phone with a trip's QR code: no login
    if (!user && pathname !== "/login") {
      router.replace("/login");
    } else if (user) {
      // Every role now has a dashboard at "/" — send authenticated users there.
      if (pathname === "/login") {
        router.replace("/");
      }
    }
  }, [user, ready, pathname, router]);

  // Renew the login while it's in use (see RENEW_LEFT_MS).
  useEffect(() => {
    if (!user?.token) return;
    let lastInput = Date.now();
    let busy = false;
    const onInput = () => { lastInput = Date.now(); };
    const check = async () => {
      if (busy || document.visibilityState !== "visible" || Date.now() - lastInput > ACTIVE_MS) return;
      const token = storedUser()?.token;
      const exp = token ? tokenExpiry(token) : null;
      if (!token || exp == null || exp <= Date.now() || exp - Date.now() > RENEW_LEFT_MS) return;
      busy = true;
      try {
        const res = await fetch(`${API_URL}/auth/refresh`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(20_000),
        });
        // Refused or lost: keep the current token; it still works until it runs out.
        if (!res.ok) return;
        const fresh = ((await res.json()) as { access_token?: string }).access_token;
        const now = storedUser();
        if (!fresh || !now || now.token !== token) return;   // logged out, or another tab renewed first
        const next: AuthUser = {
          ...now,
          token: fresh,
          photoUrl: now.photoUrl ? now.photoUrl.replace(/token=[^&]*/, `token=${encodeURIComponent(fresh)}`) : now.photoUrl,
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        setUser(next);
      } catch {
        /* weak connection: try again at the next check */
      } finally {
        busy = false;
      }
    };
    // Another tab renewed it: use the new token here too.
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY || !e.newValue) return;
      try {
        const next = JSON.parse(e.newValue) as AuthUser;
        setUser((cur) => (cur && next.token && next.id === cur.id && next.token !== cur.token ? next : cur));
      } catch {}
    };
    const onVisible = () => { if (document.visibilityState === "visible") void check(); };
    window.addEventListener("pointerdown", onInput, { passive: true });
    window.addEventListener("keydown", onInput, { passive: true });
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(() => void check(), RENEW_CHECK_MS);
    void check();
    return () => {
      window.removeEventListener("pointerdown", onInput);
      window.removeEventListener("keydown", onInput);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, [user?.token]);

  async function login(username: string, password: string, preventRedirect: boolean = false, deviceOS?: string) {
    const res = await fetch(`${API_URL}/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Tag the device-lock binding with the OS so admins can identify devices.
        ...(deviceOS ? { "X-Device-OS": deviceOS } : {}),
      },
      credentials: "include", // send/receive the device-lock httpOnly cookie
      body: JSON.stringify({ username, password }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as { detail?: string }).detail ?? "Invalid credentials");
    }
    const data = await res.json();
    // data.photo_url from the login response is just the original uploaded
    // filename (metadata), not a servable path — the actual bytes live behind
    // the authenticated GET /files/staff/{id}/photo endpoint (see lib/api.ts's
    // fileUrl helper, used the same way everywhere else a staff photo shows).
    // Built inline (not via fileUrl()) because the token isn't in localStorage
    // yet at this point in login — it's only written below, in completeLogin.
    const authUser: AuthUser = {
      id: data.id ?? null,
      name: data.name,
      email: data.email,
      softwareDesignation: data.software_designation,
      staffId: data.staff_id ?? null,
      preferredName: data.preferred_name ?? null,
      photoUrl: data.photo_url
        ? `${API_URL}/files/staff/${data.id}/photo?token=${encodeURIComponent(data.access_token)}`
        : null,
      token: data.access_token,
    };
    
    if (preventRedirect) {
      return authUser;
    }
    
    completeLogin(authUser);
  }

  function completeLogin(authUser: AuthUser) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(authUser));
    // Drop any cached data from a previous session, so this user never sees another user's snapshot.
    cacheClear();
    // Every login gets Joshine's hello on the first page (lib/greetings.ts).
    markLoginGreeting(greetingUserKey(authUser));
    setUser(authUser);
    // All roles land on their dashboard at "/".
    router.replace("/");
  }

  function logout() {
    // Best-effort server-side token revocation so a stolen-but-unexpired token
    // can't be reused after logout (SECURITY_PLAN.md MEDIUM-2). Fire-and-forget.
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      const token = stored ? (JSON.parse(stored) as { token?: string }).token : undefined;
      if (token) {
        void fetch(`${API_URL}/auth/logout`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          keepalive: true,
        }).catch(() => {});
      }
    } catch {}
    localStorage.removeItem(STORAGE_KEY);
    setRealtimeToken(null);
    cacheClear();
    setUser(null);
    router.replace("/login");
  }

  return (
    <AuthContext.Provider value={{ user, ready, login, completeLogin, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}
