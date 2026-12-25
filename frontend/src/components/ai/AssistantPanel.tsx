"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { RiArrowUpLine, RiCheckLine, RiCloseLine, RiErrorWarningLine, RiLoader4Line, RiRefreshLine, RiStopFill } from "@remixicon/react";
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

function Steps({ steps }: { steps: ChatStep[] }) {
  return (
    <Trace>
      {steps.map((s) => {
        const Icon = STEP_ICON[s.status];
        return (
          <TraceLine key={s.id} status={s.status === "done" ? undefined : s.status}>
            <TraceIcon><Icon className={s.status === "running" ? "animate-spin motion-reduce:animate-none" : undefined} /></TraceIcon>
            <TraceTitle>{s.title}</TraceTitle>
            {s.detail && <TraceDescription className="max-w-40 truncate">{s.detail}</TraceDescription>}
          </TraceLine>
        );
      })}
    </Trace>
  );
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
  const steps = message.steps ?? [];
  return (
    <Message>
      <MessageContent>
        {steps.length > 0 && (
          <TraceCollapsible>
            <TraceCollapsibleTrigger>
              <TraceLine><TraceTitle>{steps.length === 1 ? steps[0].title : `Did ${steps.length} look-ups`}</TraceTitle></TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent><Steps steps={steps} /></TraceCollapsibleContent>
          </TraceCollapsible>
        )}
        <Bubble variant="ghost"><BubbleContent><Markdown>{message.content}</Markdown></BubbleContent></Bubble>
      </MessageContent>
    </Message>
  );
}

/** The assistant's chat (shadcn/ui's AI chat: ui.shadcn.com/docs/ai-elements). */
export function AssistantPanel() {
  const { user } = useAuth();
  const { enabled, isOpen, close, messages, setMessages, clearMessages } = useChat();
  const { settings } = useJoshine(user?.id);
  const router = useRouter();
  const fade = useScrollFade();
  const [draft, setDraft] = useState("");
  /** The look-ups of the answer being worked on; null when idle. */
  const [working, setWorking] = useState<ChatStep[] | null>(null);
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
    const add = (m: ChatMessage) => setMessages((all) => [...all, { ...m, id: crypto.randomUUID() }]);
    setDraft("");
    setWorking([]);
    add({ role: "user", content: question });
    try {
      const answer = await ask({
        question, history, role, signal: controller.signal,
        onSteps: (s) => { steps = s; setWorking(s); },
        onOpenPage: (href) => {
          router.push(href);
          // On a phone the chat covers the page it just opened.
          if (window.matchMedia("(max-width: 767px)").matches) close();
        },
      });
      add({ role: "assistant", content: answer, steps });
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
                    ? "Ask about trips, trucks and pending work. I look things up; I never change a record."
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
                      <div role="status" className="flex flex-col gap-2">
                        {working.length > 0 && <Steps steps={working} />}
                        {!working.some((s) => s.status === "running") && <TraceLine status="running"><TraceTitle>Thinking…</TraceTitle></TraceLine>}
                      </div>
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
