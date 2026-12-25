"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { useChat } from "@/context/ChatContext";
import { cx } from "@/utils/cx";

const AssistantPanel = dynamic(() => import("./AssistantPanel").then((m) => m.AssistantPanel), { ssr: false });

/** Where the assistant's chat sits: a column on the right that the page makes room for; the whole screen on phones. */
export function AssistantChat() {
  const { isOpen } = useChat();
  // Loaded the first time it's opened, then kept, so an answer still arrives while it's closed.
  const [wanted, setWanted] = useState(false);
  if (isOpen && !wanted) setWanted(true);

  // Joshine stands beside the chat, not on top of the message box.
  useEffect(() => {
    if (!isOpen) return;
    const root = document.documentElement;
    root.style.setProperty("--chat-space", "24rem");
    return () => { root.style.removeProperty("--chat-space"); };
  }, [isOpen]);

  return (
    <aside
      aria-label="Assistant"
      inert={!isOpen}
      className={cx(
        "shrink-0 overflow-hidden bg-background-primary-default transition-[width] duration-300 ease-out motion-reduce:transition-none",
        "max-md:fixed max-md:inset-y-0 max-md:end-0 max-md:z-overlay",
        isOpen ? "w-full border-s border-separator-border md:w-96" : "w-0",
      )}
    >
      <div className="h-full w-screen md:w-96">{wanted && <AssistantPanel />}</div>
    </aside>
  );
}
