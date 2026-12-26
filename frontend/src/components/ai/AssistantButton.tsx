"use client";

import { RiChatSmile3Line } from "@remixicon/react";
import { useAuth } from "@/context/AuthContext";
import { useChat } from "@/context/ChatContext";
import { useJoshine } from "@/lib/joshine";
import { cx } from "@/utils/cx";

/** Topbar button for the assistant's chat. Until it's switched on, only Admin sees it (the panel says what's missing). */
export function AssistantButton() {
  const { user } = useAuth();
  const { enabled, isOpen, toggle } = useChat();
  const name = useJoshine(user?.id).settings.name || "Joshine";
  if (!enabled && !(enabled === false && user?.softwareDesignation === "Admin")) return null;

  return (
    <button
      type="button"
      data-tour="assistant"
      aria-label={`Ask ${name}`}
      aria-expanded={isOpen}
      title={`Ask ${name}`}
      onClick={toggle}
      className={cx(
        "flex size-10 shrink-0 items-center justify-center rounded-full border outline-none transition-colors focus-visible:ring-2 focus-visible:ring-border-focus-ring",
        isOpen
          ? "border-accent-border-strong bg-accent-surface text-accent-text"
          : "border-separator-border bg-background-primary-default text-text-secondary hover:border-accent-border hover:bg-accent-surface-strong hover:text-accent-text",
      )}
    >
      <RiChatSmile3Line className="size-5" aria-hidden />
    </button>
  );
}
