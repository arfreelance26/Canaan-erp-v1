"use client";

import { createContext, useContext, useEffect, type ReactNode } from "react";
import { useAuth } from "./AuthContext";
import { isRealtimeConnected, setRealtimeToken, subscribeRealtime } from "@/lib/realtime";

type EventHandler = (payload: Record<string, unknown>) => void;

type WSContextType = {
  subscribe: (eventType: string, handler: EventHandler) => () => void;
  /** True while the live connection is open (read at call time, no re-render). */
  isConnected: () => boolean;
};

// The connection itself is in lib/realtime.ts: one for the whole tab.
const live: WSContextType = {
  subscribe: (eventType, handler) => subscribeRealtime((e) => { if (e.type === eventType) handler(e.payload); }),
  isConnected: isRealtimeConnected,
};
const WebSocketContext = createContext<WSContextType | null>(null);

/** Keeps the live connection signed in as the current person. */
export function WebSocketProvider({ children }: { children: ReactNode }) {
  const token = useAuth().user?.token ?? null;
  useEffect(() => setRealtimeToken(token), [token]);
  return <WebSocketContext.Provider value={live}>{children}</WebSocketContext.Provider>;
}

export function useWebSocket() {
  const ctx = useContext(WebSocketContext);
  if (!ctx) throw new Error("useWebSocket must be used within WebSocketProvider");
  return ctx;
}
