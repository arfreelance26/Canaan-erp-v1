"use client";

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
  type ReactNode,
  type Dispatch,
  type SetStateAction,
} from "react";
import { useAuth } from "./AuthContext";
import { aiChatApi } from "@/lib/api";
import { todayIst } from "@/lib/format-date";
import { setVisibleInterval } from "@/lib/visible-interval";
import type { ChatMessage } from "@/lib/ai/erpAgent";
import type { AiBooking, AiSheet } from "@/types/ai-fill";

/** The assistant's chat: open or closed, and the conversation (kept in this browser, per person). */
interface ChatContextType {
  /** Switched on at the server (GEMINI_API_KEY). null until known. */
  enabled: boolean | null;
  /** An Admin's chat: it can work in the ERP itself, as the Claude connector does. */
  connector: boolean;
  isOpen: boolean;
  toggle: () => void;
  close: () => void;
  messages: ChatMessage[];
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  clearMessages: () => void;
  /** Booking details the assistant read, waiting to be checked on Assign Trips. */
  booking: ReadBooking | null;
  setBooking: (booking: ReadBooking | null) => void;
  /** A trip sheet the assistant was asked to enter, to be opened on Trip Reconciliation. */
  sheet: GivenSheet | null;
  setSheet: (sheet: GivenSheet | null) => void;
  /** The trip (its database id) the assistant was asked to invoice, to be opened on Verification & Invoicing. */
  invoiceTrip: string | null;
  setInvoiceTrip: (tripId: string | null) => void;
}

export type GivenSheet = { tripId: string; sheet: AiSheet | null };
export type ReadBooking = { seenBefore: string | null; bookings: AiBooking[] };

const ChatContext = createContext<ChatContextType | null>(null);

const MAX_STORED_MESSAGES = 100;
/** Someone still talking at midnight isn't cut off: the new day's chat waits for a pause this long. */
const PAUSE_MS = 10 * 60_000;

/** The India day a person's stored chat is from. Each day starts with a new one. */
const dayKey = (storageKey: string) => `${storageKey}_day`;

export function ChatProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [connector, setConnector] = useState(false);
  const [booking, setBooking] = useState<ReadBooking | null>(null);
  const [sheet, setSheet] = useState<GivenSheet | null>(null);
  const [invoiceTrip, setInvoiceTrip] = useState<string | null>(null);

  /** The day of the conversation on screen, and when it last changed. */
  const latest = useRef({ day: "", at: 0 });

  const storageKey = user ? `canaan_chat_${user.id ?? "admin"}` : null;

  // Rehydrate from localStorage when user is known
  useEffect(() => {
    if (!storageKey) {
      setMessages([]);
      setIsOpen(false);
      setEnabled(null);
      setConnector(false);
      setBooking(null);
      setSheet(null);
      setInvoiceTrip(null);
      setHydrated(true);
      return;
    }
    let current = true;
    aiChatApi.status().then((s) => { if (current) { setEnabled(s.enabled); setConnector(!!s.connector); } }).catch(() => { if (current) setEnabled(false); });
    try {
      // Yesterday's chat isn't carried on.
      const stored = localStorage.getItem(dayKey(storageKey)) === todayIst() ? localStorage.getItem(storageKey) : null;
      setMessages(stored ? (JSON.parse(stored) as ChatMessage[]) : []);
    } catch {
      setMessages([]); // corrupt data — start fresh
    }
    setHydrated(true);
    return () => { current = false; };
  }, [storageKey]);

  // Persist to localStorage on every change (after initial hydration)
  useEffect(() => {
    if (!hydrated || !storageKey) return;
    latest.current = { day: todayIst(), at: Date.now() };
    try {
      localStorage.setItem(dayKey(storageKey), latest.current.day);
      // Keep only the most recent messages to avoid localStorage quota issues
      localStorage.setItem(
        storageKey,
        JSON.stringify(messages.slice(-MAX_STORED_MESSAGES))
      );
    } catch {
      /* quota exceeded — silently skip */
    }
  }, [messages, storageKey, hydrated]);

  const toggle = useCallback(() => setIsOpen((v) => !v), []);
  const close = useCallback(() => setIsOpen(false), []);
  const clearMessages = useCallback(() => {
    setMessages([]);
    if (storageKey) {
      try { localStorage.removeItem(storageKey); } catch { /* ignore */ }
    }
  }, [storageKey]);

  // The ERP left open overnight: a new day, a new chat.
  useEffect(() => {
    if (!storageKey) return;
    const check = () => {
      const { day, at } = latest.current;
      if (day && day !== todayIst() && Date.now() - at > PAUSE_MS) clearMessages();
    };
    return setVisibleInterval(check, 60_000);
  }, [storageKey, clearMessages]);

  return (
    <ChatContext.Provider
      value={{ enabled, connector, isOpen, toggle, close, messages, setMessages, clearMessages, booking, setBooking, sheet, setSheet, invoiceTrip, setInvoiceTrip }}
    >
      {children}
    </ChatContext.Provider>
  );
}

export function useChat() {
  const ctx = useContext(ChatContext);
  if (!ctx) throw new Error("useChat must be used inside <ChatProvider>");
  return ctx;
}
