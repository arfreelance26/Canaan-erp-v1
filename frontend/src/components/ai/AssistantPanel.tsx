"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { RiArrowUpLine, RiAttachment2, RiCheckboxCircleLine, RiCheckLine, RiCloseLine, RiErrorWarningLine, RiLoader4Line, RiRefreshLine, RiStopFill } from "@remixicon/react";
import { ScrollFade, useScrollFade } from "@/components/foundations/scroll-fade/scroll-fade";
import { JoshineFace } from "@/components/joshine/JoshineFace";
import { Bubble, BubbleContent } from "@/components/shadcn/bubble";
import { Button } from "@/components/shadcn/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/shadcn/empty";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "@/components/shadcn/input-group";
import { Message, MessageContent } from "@/components/shadcn/message";
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
} from "@/components/shadcn/message-scroller";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "@/components/shadcn/trace";
import { useAuth } from "@/context/AuthContext";
import { useChat } from "@/context/ChatContext";
import { ask, readsPapers, saysTo, type ChatMessage, type ChatPhoto, type ChatStep, type PreparedChange } from "@/lib/ai/erpAgent";
import { aiChatApi } from "@/lib/api";
import { showError } from "@/lib/feedback";
import { shrinkImage } from "@/lib/image-shrink";
import { useJoshine } from "@/lib/joshine";
import { canOpenPage } from "@/lib/nav-config";
import { ChangeCard, savedAs } from "./ChangeCard";
import { Markdown } from "./Markdown";

/** Offered on an empty chat, to roles that have the page behind them: the first four that fit. */
const SUGGESTIONS = [
  { text: "Book a trip", page: "/trips/assign" },
  { text: "Which trucks and drivers are free now?", page: "/trips/assign" },
  { text: "Show today's trips", page: "/trips/history" },
  { text: "Which truck documents expire this month?", page: "/resources/fleet" },
  { text: "How much work is waiting for me?", page: "/trips/sheet-collection" },
  { text: "How much work is waiting for me?", page: "/trips/reconciliation" },
  { text: "Enter a trip sheet", page: "/trips/reconciliation" },
  { text: "How much work is waiting for me?", page: "/trips/verification" },
  { text: "Make a trip's invoice", page: "/trips/verification" },
  { text: "Which detention charges are unpaid?", page: "/finance/customer-detention" },
  { text: "Which truck documents expire this month?", page: "/maintenance/compliance" },
  { text: "Which maintenance jobs are active?", page: "/maintenance/active" },
  { text: "Show this month's diesel by truck", page: "/maintenance/fuel-history" },
  { text: "What can you help me with?", page: null },
];

/** For an Admin, whose chat works in the ERP itself. */
const ADMIN_SUGGESTIONS = ["Book a trip", "Enter a trip sheet from its photo", "How did the company do this month?", "Which truck documents expire soon?"];

const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_PHOTOS = 4;
/** A trip sheet with its bills: more of them, and PDFs too. As routers/ai_fill.py takes them. */
const PAPER_TYPES = [...PHOTO_TYPES, "application/pdf"];
const MAX_PAPERS = 8;

/** Something added to the message: a photo for the chat's AI, or a paper to be read on its own. */
type Attached = { name: string; photo?: ChatPhoto; paper?: File };

/** Handwriting needs more detail than other photos. */
const readPaper = async (file: File): Promise<Attached> => ({ name: file.name, paper: file.type === "application/pdf" ? file : await shrinkImage(file, 2400, 0.85) });

/** A photo small enough to send, with handwriting still readable. */
async function readPhoto(file: File): Promise<Attached> {
  const small = await shrinkImage(file, 2000, 0.85);
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("The photo couldn't be opened."));
    reader.readAsDataURL(small);
  });
  return { name: file.name, photo: { mime: small.type, data: url.slice(url.indexOf(",") + 1) } };
}

const STEP_ICON = { running: RiLoader4Line, done: RiCheckLine, error: RiErrorWarningLine };

/** What the assistant did before answering: each tool it used, what it asked for and what came back. */
function Thinking({ steps, running = false, seconds }: { steps: ChatStep[]; running?: boolean; seconds?: number }) {
  const [open, setOpen] = useState(true);
  if (!steps.length) return running ? <TraceLine status="running"><TraceIcon><RiLoader4Line className="animate-spin motion-reduce:animate-none" /></TraceIcon><TraceTitle>Thinking…</TraceTitle></TraceLine> : null;
  const tools = `${steps.length} ${steps.length === 1 ? "tool" : "tools"}`;
  const Icon = running ? RiLoader4Line : RiCheckboxCircleLine;
  return (
    <TraceCollapsible open={open} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger>
        <TraceLine status={running ? "running" : undefined}>
          <TraceIcon><Icon className={running ? "animate-spin motion-reduce:animate-none" : undefined} /></TraceIcon>
          <TraceTitle>{running ? "Thinking…" : seconds ? `Thought for ${seconds}s` : "Thought"}</TraceTitle>
          <TraceDescription>used {tools}</TraceDescription>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <Trace className="gap-3">
          {steps.map((s) => {
            const StepIcon = STEP_ICON[s.status];
            return (
              <div key={s.id} className="flex min-w-0 flex-col gap-0.5">
                <TraceLine status={s.status === "done" ? undefined : s.status}>
                  <TraceIcon><StepIcon className={s.status === "running" ? "animate-spin motion-reduce:animate-none" : undefined} /></TraceIcon>
                  <TraceTitle>{s.title}</TraceTitle>
                  {s.outcome && s.status === "done" && <TraceDescription>{s.outcome}</TraceDescription>}
                </TraceLine>
                {s.tool && <code className="ps-6 font-mono text-caption-1-regular text-text-tertiary">{s.tool}{s.detail && ` (${s.detail})`}</code>}
                {s.status === "error" && s.outcome && <p className="ps-6 text-caption-1-regular text-text-error-primary">{s.outcome}</p>}
              </div>
            );
          })}
        </Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function Answer({ children }: { children: string }) {
  return <Bubble variant="ghost" className="w-full"><BubbleContent className="w-full"><Markdown>{children}</Markdown></BubbleContent></Bubble>;
}

type ChangeActions = { saving: string | null; onSave: (changes: PreparedChange[]) => void; onCancel: (changes: PreparedChange[]) => void };

/** The changes an answer prepared, each with its Save button, and one for all of them. */
function Changes({ changes, saving, onSave, onCancel }: { changes: PreparedChange[] } & ChangeActions) {
  const pending = changes.filter((c) => c.status === "pending");
  return (
    <div className="flex w-full flex-col gap-3">
      {changes.map((c) => <ChangeCard key={c.id} change={c} saving={saving === c.id} disabled={!!saving} onSave={() => onSave([c])} onCancel={() => onCancel([c])} />)}
      {pending.length > 1 && <Button size="sm" disabled={!!saving} onClick={() => onSave(pending)}>Save all {pending.length}</Button>}
    </div>
  );
}

function ChatEntry({ message, ...actions }: { message: ChatMessage } & ChangeActions) {
  if (message.role === "user") {
    return (
      <Message align="end" className="motion-safe:animate-in motion-safe:slide-in-from-bottom-4 motion-safe:fade-in motion-safe:duration-300">
        <MessageContent>
          <Bubble variant="muted" align="end"><BubbleContent className="whitespace-pre-wrap">{message.content}</BubbleContent></Bubble>
          {!!message.photos && <span className="text-caption-1-regular text-text-tertiary">{message.photos} {message.photos === 1 ? "file" : "files"}</span>}
        </MessageContent>
      </Message>
    );
  }
  if (message.role === "error") {
    return <Message role="alert"><MessageContent><Bubble variant="destructive"><BubbleContent>{message.content}</BubbleContent></Bubble></MessageContent></Message>;
  }
  return (
    <Message>
      <MessageContent>
        <Thinking steps={message.steps ?? []} seconds={message.seconds} />
        <Answer>{message.content}</Answer>
        {!!message.changes?.length && <Changes changes={message.changes} {...actions} />}
      </MessageContent>
    </Message>
  );
}

/** The assistant's chat (shadcn/ui's AI chat: ui.shadcn.com/docs/ai-elements). */
export function AssistantPanel() {
  const { user } = useAuth();
  const { enabled, connector, isOpen, close, messages, setMessages, clearMessages, setBooking, setSheet, setInvoiceTrip } = useChat();
  const { settings } = useJoshine(user?.id);
  const router = useRouter();
  const fade = useScrollFade();
  const [draft, setDraft] = useState("");
  /** The answer being worked on: its look-ups and its words so far; null when idle. */
  const [working, setWorking] = useState<{ steps: ChatStep[]; answer: string } | null>(null);
  const [photos, setPhotos] = useState<Attached[]>([]);
  /** The change being saved now. */
  const [saving, setSaving] = useState<string | null>(null);
  /** Photos already sent, for follow-up questions; gone when the page is reloaded. */
  const sentPhotos = useRef(new Map<string, ChatPhoto[]>());
  const picker = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { if (isOpen) box.current?.focus({ preventScroll: true }); }, [isOpen]);
  useEffect(() => () => request.current?.abort(), []);

  if (!user) return null;
  const name = settings.name || "Joshine";
  const role = user.softwareDesignation;
  const suggestions = [...new Set(SUGGESTIONS.filter((s) => !s.page || canOpenPage(role, s.page)).map((s) => s.text))].slice(0, 4);

  const papers = readsPapers(role, connector);
  const types = papers ? PAPER_TYPES : PHOTO_TYPES;
  const most = papers ? MAX_PAPERS : MAX_PHOTOS;
  const addPhotos = async (files: File[]) => {
    const good = files.filter((f) => types.includes(f.type));
    if (good.length < files.length) showError(`Only photos (JPG, PNG, WEBP)${papers ? " and PDFs" : ""} can be read here.`);
    if (photos.length + good.length > most) showError(`Only the first ${most} are kept.`);
    try {
      const ready = await Promise.all(good.slice(0, most).map(papers ? readPaper : readPhoto));
      setPhotos((now) => [...now, ...ready].slice(0, most));
    } catch (e) {
      showError(e instanceof Error ? e.message : "The photo couldn't be opened.");
    }
  };

  const setChange = (id: string, now: Partial<PreparedChange>) =>
    setMessages((all) => all.map((m) => (m.changes?.some((c) => c.id === id) ? { ...m, changes: m.changes.map((c) => (c.id === id ? { ...c, ...now } : c)) } : m)));
  const cancelChanges = (changes: PreparedChange[]) => changes.forEach((c) => setChange(c.id, { status: "cancelled" }));
  /** One after another; stops at the first the ERP refuses, so the rest can be looked at again. */
  const saveChanges = async (changes: PreparedChange[]) => {
    if (saving || working) return;
    for (const c of changes) {
      setSaving(c.id);
      try {
        const { record } = await aiChatApi.save(c.id);
        setChange(c.id, { status: "saved", result: savedAs(record ?? c.record) });
      } catch (e) {
        // No reply at all: it may have been saved. Pressing Save again is safe, the server saves it only once.
        if (e instanceof Error && e.name === "NetworkError") showError(e.message);
        else setChange(c.id, { status: "refused", result: e instanceof Error ? e.message : "It couldn't be saved." });
        break;
      }
    }
    setSaving(null);
  };

  const send = async (words: string) => {
    const given = photos;
    const question = words.trim() || (!given.length ? "" : papers ? "Fill in the trip sheet from these." : "Read this photo.");
    if (!question || working || saving || !enabled) return;
    const waiting = messages.at(-1)?.changes?.filter((c) => c.status === "pending") ?? [];
    const said = waiting.length && !given.length ? saysTo(question) : null;
    if (said) {
      setDraft("");
      if (said === "save") await saveChanges(waiting);
      else cancelChanges(waiting);
      return;
    }
    const history = messages;
    const controller = new AbortController();
    request.current = controller;
    let steps: ChatStep[] = [];
    let answer = "";
    const update = () => setWorking({ steps, answer });
    const add = (m: ChatMessage) => {
      const id = crypto.randomUUID();
      // A newer change takes the place of those not saved yet, so a corrected one can't be saved twice.
      const older = (all: ChatMessage[]) => (m.changes?.length
        ? all.map((o) => (o.changes?.some((c) => c.status === "pending") ? { ...o, changes: o.changes.map((c) => (c.status === "pending" ? { ...c, status: "replaced" as const } : c)) } : o))
        : all);
      setMessages((all) => [...older(all), { ...m, id }]);
      return id;
    };
    setDraft("");
    setPhotos([]);
    update();
    const id = add({ role: "user", content: question, photos: given.length || undefined });
    const pictures = given.flatMap((g) => g.photo ?? []);
    if (pictures.length) sentPhotos.current.set(id, pictures);
    try {
      const done = await ask({
        question, history, role, connector, photos: pictures, papers: given.flatMap((g) => g.paper ?? []), signal: controller.signal,
        photosOf: (messageId) => sentPhotos.current.get(messageId) ?? [],
        onBooking: setBooking,
        onSheet: setSheet,
        onInvoice: setInvoiceTrip,
        onSteps: (s) => { steps = s; update(); },
        onAnswer: (a) => { answer = a; update(); },
        onOpenPage: (href) => {
          router.push(href);
          // On a phone the chat covers the page it just opened.
          if (window.matchMedia("(max-width: 767px)").matches) close();
        },
      });
      add({ role: "assistant", content: done.answer, steps, seconds: done.seconds, changes: done.changes.length ? done.changes : undefined, papers: done.papers });
    } catch (e) {
      if (controller.signal.aborted) return;
      if (papers && given.length) setPhotos(given);         // to try again without adding them again
      add({ role: "error", content: e instanceof Error ? e.message : "Something went wrong. Try again." });
    } finally {
      if (request.current === controller) {
        request.current = null;
        setWorking(null);
      }
    }
  };

  const stop = () => {
    request.current?.abort();
    request.current = null;
    setWorking(null);
  };

  return (
    <section className="flex h-full flex-col bg-background-primary-default" aria-label={`Chat with ${name}`}>
      <header className="flex shrink-0 items-center gap-2 border-b border-separator-border px-4 py-3">
        <JoshineFace shape={settings.shape} color={settings.color} expression={working ? "focused" : settings.expression} size={32} />
        <h2 className="min-w-0 flex-1 truncate text-headline-semibold text-text-primary">{name}</h2>
        <Button variant="ghost" size="icon-sm" aria-label="Start a new chat" title="Start a new chat" disabled={!messages.length && !working}
          onClick={() => { stop(); clearMessages(); setPhotos([]); sentPhotos.current.clear(); box.current?.focus(); }}>
          <RiRefreshLine aria-hidden />
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label="Close the chat" title="Close" onClick={close}><RiCloseLine aria-hidden /></Button>
      </header>

      <div className="relative min-h-0 flex-1">
        {messages.length === 0 && !working ? (
          <div className="flex h-full overflow-y-auto">
            <Empty className="md:p-6">
              <EmptyHeader>
                <EmptyMedia><JoshineFace shape={settings.shape} color={settings.color} expression="happy" size={64} lively={settings.lively} /></EmptyMedia>
                <EmptyTitle>{enabled ? (connector ? "What should I do?" : "What would you like to know?") : "I'm not available right now"}</EmptyTitle>
                <EmptyDescription>
                  {enabled && connector
                    ? "I work in the ERP for you: fill in bookings, enter trip sheets, add, change or delete records, and answer from live data. Nothing is saved until you press Save."
                    : enabled
                    ? papers
                    ? "Add the photos of a trip sheet and its bills with the paper clip, and I'll fill in the sheet for you to check. I only see and change what your login can, and nothing is saved until you press Save."
                    : "Ask about your own work, or tell me what to change. I only see and change what your login can, and nothing is saved until you press Save."
                    : "Please try again in a while. If I'm still away, let the Admin know."}
                </EmptyDescription>
              </EmptyHeader>
              {enabled && (
                <EmptyContent className="gap-2">
                  {(connector ? ADMIN_SUGGESTIONS : suggestions).map((text) => (
                    <Button key={text} variant="outline" size="sm" className="h-auto w-full justify-start py-2 text-start whitespace-normal" onClick={() => send(text)}>
                      {text}
                    </Button>
                  ))}
                </EmptyContent>
              )}
            </Empty>
          </div>
        ) : (
          <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
            <MessageScroller>
              <MessageScrollerViewport onScroll={fade.onScroll} aria-label="Messages">
                <MessageScrollerContent className="gap-6 p-4">
                  {messages.map((m, i) => (
                    <MessageScrollerItem key={m.id ?? i} messageId={m.id ?? String(i)} scrollAnchor={m.role === "user"}><ChatEntry message={m} saving={saving} onSave={(c) => void saveChanges(c)} onCancel={cancelChanges} /></MessageScrollerItem>
                  ))}
                  {working && (
                    <MessageScrollerItem messageId="working">
                      <Message>
                        <MessageContent aria-busy>
                          <Thinking steps={working.steps} running={!working.answer} />
                          {working.answer && <Answer>{working.answer}</Answer>}
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  )}
                </MessageScrollerContent>
              </MessageScrollerViewport>
              <MessageScrollerButton />
            </MessageScroller>
          </MessageScrollerProvider>
        )}
        <ScrollFade progress={messages.length ? fade.progress : 0} />
      </div>

      <form className="shrink-0 p-4 pt-2" onSubmit={(e) => { e.preventDefault(); void send(draft); }}>
        {photos.length > 0 && (
          <ul className="mb-2 flex flex-wrap gap-2">
            {photos.map((p, i) => (
              <li key={`${p.name}-${i}`} className="flex items-center gap-1 rounded-full border border-border-button-default py-1 ps-3 pe-1 text-caption-1-regular text-text-secondary">
                <span className="max-w-40 truncate">{p.name}</span>
                <Button type="button" variant="ghost" size="icon-xs" className="rounded-full" aria-label={`Remove ${p.name}`} onClick={() => setPhotos((all) => all.filter((_, j) => j !== i))}><RiCloseLine aria-hidden /></Button>
              </li>
            ))}
          </ul>
        )}
        {/* Light theme: a thin, pale outline while typing, not the heavy navy one. */}
        <InputGroup className="not-dark:has-[[data-slot=input-group-control]:focus-visible]:border-accent-border not-dark:has-[[data-slot=input-group-control]:focus-visible]:ring-1 not-dark:has-[[data-slot=input-group-control]:focus-visible]:ring-accent-border">
          <InputGroupTextarea
            ref={box}
            // Typed text stays as typed (the app's forms turn it into capitals).
            className="input-no-transform max-h-40 min-h-14"
            aria-label={`Message ${name}`}
            placeholder={`Ask ${name}…`}
            value={draft}
            disabled={!enabled}
            maxLength={4000}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (!(connector || papers) || !files.length) return;
              e.preventDefault();
              e.stopPropagation();        // an open trip sheet takes pasted photos too
              void addPhotos(files);
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              void send(draft);
            }}
          />
          <InputGroupAddon align="block-end">
            {(connector || papers) && (
              <>
                <input ref={picker} type="file" multiple accept={types.join(",")} className="hidden" onChange={(e) => { void addPhotos(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
                <InputGroupButton size="icon-sm" className="rounded-full" aria-label={papers ? "Add the trip sheet and bills" : "Add photos"} title={papers ? "Add the trip sheet and bills" : "Add photos"} disabled={!enabled || photos.length >= most} onClick={() => picker.current?.click()}><RiAttachment2 aria-hidden /></InputGroupButton>
              </>
            )}
            {working ? (
              <InputGroupButton key="stop" variant="secondary" size="icon-sm" className="ms-auto rounded-full" aria-label="Stop" title="Stop" onClick={stop}><RiStopFill aria-hidden /></InputGroupButton>
            ) : (
              <InputGroupButton key="send" type="submit" variant="default" size="icon-sm" className="ms-auto rounded-full" aria-label="Send" title="Send" disabled={!enabled || !!saving || (!draft.trim() && !photos.length)}><RiArrowUpLine aria-hidden /></InputGroupButton>
            )}
          </InputGroupAddon>
        </InputGroup>
        <p className="mt-2 text-center text-caption-1-regular text-text-tertiary">Answers can be wrong. Check important figures on their page.</p>
      </form>
    </section>
  );
}
