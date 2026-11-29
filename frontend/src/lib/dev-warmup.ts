/**
 * Development only: compile the sidebar's pages before they are clicked.
 *
 * `next dev` compiles a page the first time it is opened, which on this
 * machine takes about 5 s per page (the second visit is instant). This asks
 * the dev server for each page, and the scripts and styles it uses, one page
 * at a time in idle moments, so the compile has already happened by the time
 * someone clicks. Nothing is shown and nothing runs on the page: the HTML is
 * only read for its script and style links.
 *
 * In a production build `process.env.NODE_ENV` is "production", so this whole
 * function is removed at build time; the live site already has every page
 * built ahead of time and doesn't need it.
 */

const DONE_KEY = "canaan_dev_warmed";
const START_DELAY_MS = 2500;

function idle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(() => resolve(), { timeout: 1500 });
    else window.setTimeout(resolve, 100);
  });
}

function readDone(): Set<string> {
  try {
    return new Set(JSON.parse(sessionStorage.getItem(DONE_KEY) || "[]") as string[]);
  } catch {
    return new Set();
  }
}

function saveDone(done: Set<string>) {
  try {
    sessionStorage.setItem(DONE_KEY, JSON.stringify([...done]));
  } catch {
    /* private mode: warms again next time, harmless */
  }
}

const withSlash = (href: string) => (href.endsWith("/") ? href : `${href}/`);

/** Start warming `hrefs` (in order); returns a function that stops it. */
export function warmRoutes(hrefs: string[]): () => void {
  if (process.env.NODE_ENV !== "development" || typeof window === "undefined") return () => {};

  const controller = new AbortController();
  const { signal } = controller;
  const done = readDone();
  const here = withSlash(window.location.pathname);
  const todo = [...new Set(hrefs.filter((h) => h.startsWith("/")).map(withSlash))].filter((h) => h !== here && !done.has(h));
  done.add(here); // the page that is open is compiled already
  if (!todo.length) return () => {};

  const assets = new Set<string>();
  const run = async () => {
    await new Promise((r) => window.setTimeout(r, START_DELAY_MS));
    for (const href of todo) {
      if (signal.aborted) return;
      await idle();
      try {
        const html = await (await fetch(href, { signal, credentials: "same-origin" })).text();
        // The page's own scripts and styles: Turbopack builds a chunk when it
        // is first asked for, so ask now rather than on the click.
        const links = [...html.matchAll(/(?:src|href)="(\/_next\/static\/[^"?]+\.(?:js|css))"/g)].map((m) => m[1]);
        for (const url of links) {
          if (signal.aborted) return;
          if (assets.has(url)) continue;
          assets.add(url);
          await fetch(url, { signal, credentials: "same-origin" }).catch(() => {});
        }
        done.add(href);
        saveDone(done);
      } catch {
        if (signal.aborted) return;
        // dev server restarting or the page failed to compile: skip it, the
        // click will show the real error
      }
    }
  };
  void run();
  return () => controller.abort();
}
