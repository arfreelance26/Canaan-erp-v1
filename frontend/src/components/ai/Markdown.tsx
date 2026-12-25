"use client";

import Link from "next/link";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

/** An answer from the AI: text, lists and tables. No pictures or outside links, so an answer can't send data out or lead elsewhere. */
const PARTS: Components = {
  p: ({ children }) => <p className="text-body-regular">{children}</p>,
  h1: ({ children }) => <h3 className="text-headline-semibold">{children}</h3>,
  h2: ({ children }) => <h3 className="text-headline-semibold">{children}</h3>,
  h3: ({ children }) => <h3 className="text-headline-semibold">{children}</h3>,
  ul: ({ children }) => <ul className="list-disc space-y-1 ps-5">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal space-y-1 ps-5">{children}</ol>,
  a: ({ href, children }) => (href && /^\/(?!\/)/.test(href) ? <Link href={href} className="text-accent-text underline underline-offset-4">{children}</Link> : <>{children}</>),
  img: () => null,
  hr: () => <hr className="border-separator-border" />,
  blockquote: ({ children }) => <blockquote className="border-s-2 border-separator-border ps-3 text-text-secondary">{children}</blockquote>,
  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  pre: ({ children }) => <pre className="overflow-x-auto rounded-md bg-fill-1 p-3">{children}</pre>,
  code: ({ children }) => <code className="font-mono">{children}</code>,
  table: ({ children }) => <div className="overflow-x-auto rounded-md border border-border-table"><table className="w-full text-start tabular-nums [&_tbody_tr:last-child_td]:border-b-0">{children}</table></div>,
  th: ({ children }) => <th className="border-b border-border-table bg-fill-1 px-3 py-2 text-start text-caption-1-semibold whitespace-nowrap">{children}</th>,
  td: ({ children }) => <td className="border-b border-border-table px-3 py-2 align-top text-body-2-regular first:whitespace-nowrap">{children}</td>,
};

export function Markdown({ children }: { children: string }) {
  return <div className="flex flex-col gap-3 text-text-primary"><ReactMarkdown remarkPlugins={[remarkGfm]} components={PARTS}>{children}</ReactMarkdown></div>;
}
