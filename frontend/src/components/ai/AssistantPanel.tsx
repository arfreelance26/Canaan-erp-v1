"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { RiArrowUpLine, RiCheckboxCircleLine, RiCheckLine, RiCloseLine, RiErrorWarningLine, RiLoader4Line, RiRefreshLine, RiStopFill } from "@remixicon/react";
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
import { ask, lookUpsFor, type ChatMessage, type ChatStep } from "@/lib/ai/erpAgent";
import { useJoshine } from "@/lib/joshine";
import { Markdown } from "./Markdown";

/** Offered on an empty chat, to roles that have the look-up behind them. */
const SUGGESTIONS = [
  { text: "How much work is pending at each step?", needs: "get_pending_work" },
  { text: "Which truck documents expire soon?", needs: "get_compliance_alerts" },
  { text: "Show the last 5 trips", needs: "get_trips" },
  { text: "Show the latest diesel fills", needs: "get_fuel_log" },
  { text: "What can you help me with?", needs: null },
];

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

function ChatEntry({ message }: { message: ChatMessage }) {
  if (message.role === "user") {
    return (
      <Message align="end" className="motion-safe:animate-in motion-safe:slide-in-from-bottom-4 motion-safe:fade-in motion-safe:duration-300">
        <MessageContent>
          <Bubble variant="muted" align="end"><BubbleContent className="whitespace-pre-wrap">{message.content}</BubbleContent></Bubble>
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
      </MessageContent>
    </Message>
  );
}

/** The assistant's chat (shadcn/ui's AI chat: ui.shadcn.com/docs/ai-elements). */
export function AssistantPanel() {
  const { user } = useAuth();
  const { enabled, isOpen, close, messages, setMessages, clearMessages, setBooking, setSheet } = useChat();
  const { settings } = useJoshine(user?.id);
  const router = useRouter();
  const fade = useScrollFade();
  const [draft, setDraft] = useState("");
  /** The answer being worked on: its look-ups and its words so far; null when idle. */
  const [working, setWorking] = useState<{ steps: ChatStep[]; answer: string } | null>(null);
  const request = useRef<AbortController | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { if (isOpen) box.current?.focus({ preventScroll: true }); }, [isOpen]);
  useEffect(() => () => request.current?.abort(), []);

  if (!user) return null;
  const name = settings.name || "Joshine";
  const role = user.softwareDesignation;
  const available = lookUpsFor(role);

  const send = async (words: string) => {
    const question = words.trim();
    if (!question || working || !enabled) return;
    const history = messages;
    const controller = new AbortController();
    request.current = controller;
    let steps: ChatStep[] = [];
    let answer = "";
    const update = () => setWorking({ steps, answer });
    const add = (m: ChatMessage) => setMessages((all) => [...all, { ...m, id: crypto.randomUUID() }]);
    setDraft("");
    update();
    add({ role: "user", content: question });
    try {
      const done = await ask({
        question, history, role, signal: controller.signal,
        onBooking: setBooking,
        onSheet: setSheet,
        onSteps: (s) => { steps = s; update(); },
        onAnswer: (a) => { answer = a; update(); },
        onOpenPage: (href) => {
          router.push(href);
          // On a phone the chat covers the page it just opened.
          if (window.matchMedia("(max-width: 767px)").matches) close();
        },
      });
      add({ role: "assistant", content: done.answer, steps, seconds: done.seconds });
    } catch (e) {
      if (controller.signal.aborted) return;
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
          onClick={() => { stop(); clearMessages(); box.current?.focus(); }}>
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
                <EmptyTitle>{enabled ? "What would you like to know?" : "Not switched on yet"}</EmptyTitle>
                <EmptyDescription>
                  {enabled
                    ? "Ask about trips, trucks and pending work, or give me a booking or a trip sheet to fill in. You always check and save it yourself."
                    : "The server needs the latest backend and GEMINI_API_KEY in its .env file, then a restart. Only Admin sees this button until then."}
                </EmptyDescription>
              </EmptyHeader>
              {enabled && (
                <EmptyContent className="gap-2">
                  {SUGGESTIONS.filter((s) => !s.needs || available.includes(s.needs)).slice(0, 4).map((s) => (
                    <Button key={s.text} variant="outline" size="sm" className="h-auto w-full justify-start py-2 text-start whitespace-normal" onClick={() => send(s.text)}>
                      {s.text}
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
                    <MessageScrollerItem key={m.id ?? i} messageId={m.id ?? String(i)} scrollAnchor={m.role === "user"}><ChatEntry message={m} /></MessageScrollerItem>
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
        <InputGroup>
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
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              void send(draft);
            }}
          />
          <InputGroupAddon align="block-end">
            {working ? (
              <InputGroupButton key="stop" variant="secondary" size="icon-sm" className="ms-auto rounded-full" aria-label="Stop" title="Stop" onClick={stop}><RiStopFill aria-hidden /></InputGroupButton>
            ) : (
              <InputGroupButton key="send" type="submit" variant="default" size="icon-sm" className="ms-auto rounded-full" aria-label="Send" title="Send" disabled={!enabled || !draft.trim()}><RiArrowUpLine aria-hidden /></InputGroupButton>
            )}
          </InputGroupAddon>
        </InputGroup>
        <p className="mt-2 text-center text-caption-1-regular text-text-tertiary">Answers can be wrong. Check important figures on their page.</p>
      </form>
    </section>
  );
}
