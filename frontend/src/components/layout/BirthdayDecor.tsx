"use client";

import { useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { useDecorCanvas } from "./decorCanvas";

// Party decorations for a staff birthday (see BirthdayContext). All of it is
// pointer-events-none decoration; motion is CSS (bday-* keyframes in
// globals.css) and stops under prefers-reduced-motion.

// ── Bunting ────────────────────────────────────────────────────────────────
// Drawn in PAGE coordinates (the strip's own left edge is measured), so the
// sidebar's and the topbar's strings line up into one garland across the
// screen, and the breeze (animation delay by page x) travels across both.

const FLAG_FILLS = [
  { top: "#f2c64e", tip: "#c08a0e" },   // gold
  { top: "#f7a65a", tip: "#d66f12" },   // orange
  { top: "#7b93f8", tip: "#3451d1" },   // blue
];

type StringSpec = {
  span: number;      // distance between pins
  phase: number;     // pin offset (page px)
  pinY: number;      // pin height
  sag: number;       // drop at the middle of a loop
  gap: number;       // distance between flags
  flagW: number;
  flagH: number;
  opacity: number;
};

const STRINGS: StringSpec[] = [
  { span: 300, phase: 0, pinY: 2, sag: 16, gap: 36, flagW: 18, flagH: 19, opacity: 1 },
];

function stringY(s: StringSpec, x: number) {
  const t = (((x - s.phase) % s.span) + s.span) % s.span / s.span;
  return { y: s.pinY + s.sag * 4 * t * (1 - t), slope: (s.sag * 4 * (1 - 2 * t)) / s.span };
}

function usePageStrip<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [box, setBox] = useState({ left: 0, width: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setBox((b) => (Math.round(r.left) === b.left && Math.round(r.width) === b.width ? b : { left: Math.round(r.left), width: Math.round(r.width) }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener("resize", measure);
    return () => { ro.disconnect(); window.removeEventListener("resize", measure); };
  }, []);
  return { ref, ...box };
}

/** Draped triangle pennants hanging from the top edge of the parent. */
export function Bunting({ className }: { className?: string }) {
  const uid = useId().replace(/:/g, "");
  const { ref, left, width } = usePageStrip<HTMLDivElement>();
  const H = 40;

  return (
    <div ref={ref} aria-hidden className={cn("pointer-events-none absolute inset-x-0 top-0 overflow-hidden", className)} style={{ height: H }}>
      {width > 0 && (
        <>
          <svg width={0} height={0} className="absolute">
            <defs>
              {FLAG_FILLS.map((f, i) => (
                <linearGradient key={i} id={`${uid}-f${i}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" stopColor={f.top} />
                  <stop offset="1" stopColor={f.tip} />
                </linearGradient>
              ))}
            </defs>
          </svg>
          {STRINGS.map((s, si) => {
            // String: one smooth parabola per loop, drawn across the visible range.
            const first = Math.floor((left - s.phase) / s.span) * s.span + s.phase;
            let d = "";
            for (let a = first; a < left + width; a += s.span) {
              d += `M${a} ${s.pinY} Q${a + s.span / 2} ${s.pinY + s.sag * 2} ${a + s.span} ${s.pinY} `;
            }
            const flags: number[] = [];
            const startFlag = Math.floor((left - s.phase) / s.gap) * s.gap + s.phase + s.gap / 2;
            for (let x = startFlag; x < left + width + s.gap; x += s.gap) {
              const t = (((x - s.phase) % s.span) + s.span) % s.span;
              if (t > 8 && t < s.span - 8) flags.push(x);   // keep pins clear
            }
            const w = s.flagW / 2;
            const bw = s.flagW + 4, bh = s.flagH + 6;   // a flag's box, 2px spare round it
            return (
              <div key={si} className="absolute inset-0" style={{ opacity: s.opacity }}>
                <svg width={width} height={H} viewBox={`${left} 0 ${width} ${H}`} className="absolute inset-0 block">
                  <path d={d} fill="none" className="stroke-[#b8892f] dark:stroke-[#e2bd6c]" strokeWidth={1.2} strokeLinecap="round" />
                </svg>
                {/* Each flag its own small layer: hung at its angle on the
                    string, and swung by the compositor (no repaint) from the
                    top centre of its drawing, as before. */}
                {flags.map((x) => {
                  const { y, slope } = stringY(s, x);
                  const angle = (Math.atan(slope) * 180) / Math.PI;
                  const fi = Math.abs(Math.round(x / s.gap)) % FLAG_FILLS.length;
                  return (
                    <div key={x} className="absolute" style={{
                      left: x - left - w - 2, top: y - 2, width: bw, height: bh,
                      transformOrigin: `${w + 2}px 2px`, transform: `rotate(${angle.toFixed(2)}deg)`,
                    }}>
                      <div className="bday-flag absolute inset-0" style={{ transformOrigin: `${w + 2.3}px 2px`, animationDelay: `${-(6 - ((((x / 700) % 6) + 6) % 6))}s` }}>
                        <svg width={bw} height={bh} viewBox={`${x - w - 2} ${y - 2} ${bw} ${bh}`} className="block overflow-visible">
                          {/* own soft shadow — a filter would cost a re-run on every frame */}
                          <path d={`M${x - w + 0.6} ${y + 1.4} L${x + w + 0.6} ${y + 1.4} L${x + 0.6} ${y + s.flagH + 1.6} Z`} className="fill-[rgba(15,23,42,0.14)] dark:fill-[rgba(0,0,0,0.45)]" />
                          <path d={`M${x - w} ${y} L${x + w} ${y} L${x} ${y + s.flagH} Z`} fill={`url(#${uid}-f${fi})`} />
                          <path d={`M${x - w + 3} ${y + 2.4} L${x + w - 3} ${y + 2.4}`} stroke="rgba(255,255,255,0.55)" strokeWidth={0.8} strokeDasharray="1.6 1.6" />
                        </svg>
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}

// ── String lights ──────────────────────────────────────────────────────────
// Warm bulbs on a thin wire drooping in two loops under the sidebar header.
// Wind: every gust (same 6s rhythm as the flags, travelling left → right)
// lifts each loop a little and swings its bulbs like pendulums. Character:
// a mix of teardrop and globe bulbs on uneven leads with a resting tilt, a
// glowing filament, a glass highlight, the odd flicker, and a warm pool of
// light below.

const GUST_S = 6;
/** Same phase formula as the flags: negative delays rising with page x. */
const gustDelay = (x: number) => `${-(GUST_S - ((((x / 700) % GUST_S) + GUST_S) % GUST_S))}s`;

type Bulb = { x: number; y: number; lead: number; tilt: number; globe: boolean; gold: boolean; depth: number };

const LIGHTS_W = 310, LIGHTS_H = 44, PIN_Y = 2, SAG = 13;

// Fixed "random" so every render (and every user) gets the same string.
const BULB_LAYOUT = [
  { t: 0.18, lead: 3, tilt: -3, globe: false },
  { t: 0.39, lead: 5, tilt: 2, globe: true },
  { t: 0.61, lead: 2, tilt: -1, globe: false },
  { t: 0.83, lead: 4, tilt: 3, globe: true },
];

function lightsBulbs(): { loops: number[]; span: number; bulbs: Bulb[] } {
  const span = LIGHTS_W / 2;
  const loops = [0, span];
  const bulbs: Bulb[] = [];
  loops.forEach((a, li) => BULB_LAYOUT.forEach((b, bi) => {
    const t = li ? 1 - b.t : b.t;            // mirror the second loop so it isn't a copy
    const depth = SAG * 4 * t * (1 - t);
    bulbs.push({
      x: a + span * t, y: PIN_Y + depth, depth,
      lead: li ? BULB_LAYOUT[(bi + 2) % 4].lead : b.lead,
      tilt: li ? -b.tilt : b.tilt,
      globe: li ? !b.globe : b.globe,
      gold: (li * 4 + bi) % 2 === 1,
    });
  }));
  return { loops, span, bulbs };
}

const LIGHTS = lightsBulbs();
// One drawing per moving piece, all the strip's size and stacked (see StringLights).
const LIGHT_LAYER = "absolute left-0 top-0 block overflow-visible";
/** A layer box the strip's size, with the strip's coordinates (top-left 0,0). */
const PIECE = "absolute left-0 top-0";
const PIECE_SIZE = { width: LIGHTS_W, height: LIGHTS_H };

type Tone = "warm" | "gold" | "red" | "green" | "blue";
const XMAS_TONES: Tone[] = ["warm", "red", "green", "gold"];
// Founding Day — the brand's navy and gold, with warm white between.
const BRAND_TONES: Tone[] = ["gold", "blue", "warm", "blue"];
const GLOW: Record<Tone, string> = { warm: "#ffe7a3", gold: "#ffd772", red: "#ff7b7b", green: "#7fe0a3", blue: "#8fa8ff" };
const GLASS: Record<Tone, [string, string]> = {
  warm: ["#fffaf0", "#ffd98a"], gold: ["#fde7aa", "#e3a52f"],
  red: ["#ffb3a8", "#d92b2b"], green: ["#b8f0c8", "#1f9a52"], blue: ["#c3d0ff", "#2c46b8"],
};

// Christmas baubles hang between the bulbs (positions along each loop).
const BAUBLES = [{ t: 0.29, red: true }, { t: 0.72, red: false }];

/** In-flow strip under the sidebar header — expanded sidebar only.
 *  "christmas" swaps in red/green/gold/white bulbs plus swinging baubles. */
/** `intense` (Christmas Day): bigger glows twinkling faster and brighter. */
export function StringLights({ variant = "birthday", intense = false }: { variant?: "birthday" | "christmas" | "brand"; intense?: boolean }) {
  const xmas = variant === "christmas";
  const uid = useId().replace(/:/g, "");
  const [flicker, setFlicker] = useState<number | null>(null);

  // The odd flicker: every ~10s one bulb stutters, like a real old string.
  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    let off: number | undefined;
    const id = window.setInterval(() => {
      setFlicker(Math.floor(Math.random() * LIGHTS.bulbs.length));
      off = window.setTimeout(() => setFlicker(null), 700);
    }, 9000 + Math.random() * 3000);
    return () => { window.clearInterval(id); window.clearTimeout(off); };
  }, []);

  const { loops, span, bulbs } = LIGHTS;
  // Each moving piece is its own layer: a <div> the strip's size holding its
  // own small drawing, so every coordinate and pivot is the same as one picture.
  // The divs carry the motion, with keyframes that use no CSS variables, so the
  // browser's compositor runs them with no main-thread work per frame. Before,
  // the bulbs swung *inside* one SVG with var()-based keyframes, so the strip
  // was restyled and repainted on the main thread every frame, on every page,
  // all December. The wind is the same: the tilt is a still rotate with the
  // swing on top (turns about one point add up), and the lift box is the
  // bulb's depth tall, so translateY(-28%) is the old -0.28 x depth.
  const svgProps = { width: LIGHTS_W, height: LIGHTS_H, className: LIGHT_LAYER } as const;
  return (
    <div aria-hidden className={cn("pointer-events-none relative shrink-0 overflow-hidden", intense && "bday-lights-intense")} style={{ height: LIGHTS_H }}>
      {/* The gradients every layer below uses (ids are page-wide). */}
      <svg {...svgProps}>
        <defs>
          {(Object.keys(GLOW) as Tone[]).map((t) => (
            <radialGradient key={`g-${t}`} id={`${uid}-glow-${t}`}>
              <stop offset="0" stopColor={GLOW[t]} stopOpacity="0.95" />
              <stop offset="1" stopColor={GLOW[t]} stopOpacity="0" />
            </radialGradient>
          ))}
          {(Object.keys(GLASS) as Tone[]).map((t) => (
            <linearGradient key={`l-${t}`} id={`${uid}-${t}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor={GLASS[t][0]} />
              <stop offset="1" stopColor={GLASS[t][1]} />
            </linearGradient>
          ))}
          <radialGradient id={`${uid}-bauble-red`} cx="35%" cy="30%">
            <stop offset="0" stopColor="#ff8a80" />
            <stop offset="0.55" stopColor="#c62828" />
            <stop offset="1" stopColor="#7f1010" />
          </radialGradient>
          <radialGradient id={`${uid}-bauble-gold`} cx="35%" cy="30%">
            <stop offset="0" stopColor="#fff1c4" />
            <stop offset="0.55" stopColor="#d4a017" />
            <stop offset="1" stopColor="#8a6610" />
          </radialGradient>
          <radialGradient id={`${uid}-pool`}>
            <stop offset="0" stopColor="#ffcf6b" stopOpacity="1" />
            <stop offset="1" stopColor="#ffcf6b" stopOpacity="0" />
          </radialGradient>
        </defs>
      </svg>

      {/* warm light pooling under each loop */}
      {loops.map((a) => (
        <div key={`pool-${a}`} className={cn(PIECE, "bday-pool opacity-[0.1] dark:opacity-[0.3]")}
          style={{ ...PIECE_SIZE, transformOrigin: `${a + span / 2}px ${LIGHTS_H - 8}px` }}>
          <svg {...svgProps}><ellipse cx={a + span / 2} cy={LIGHTS_H - 8} rx={span * 0.42} ry={9} fill={`url(#${uid}-pool)`} /></svg>
        </div>
      ))}

      {/* wire — each loop lifts with the gust (scaled toward its pins) */}
      {loops.map((a) => (
        <div key={`wire-${a}`} className={cn(PIECE, "bday-wire")}
          style={{ ...PIECE_SIZE, transformOrigin: `${a}px ${PIN_Y}px`, animationDelay: gustDelay(a + span / 2) }}>
          <svg {...svgProps}>
            <path d={`M${a} ${PIN_Y} Q${a + span / 2} ${PIN_Y + SAG * 2} ${a + span} ${PIN_Y}`} fill="none"
              className="stroke-[#6b5a3a] dark:stroke-[#9c8656]" strokeWidth={0.9} />
          </svg>
        </div>
      ))}

      {bulbs.map((b, i) => {
        const top = b.y + b.lead;                // socket top
        const glassTop = top + 3;
        const cy = b.globe ? glassTop + 4.4 : glassTop + 5.5;
        const loopMid = b.x < span ? span / 2 : span * 1.5;
        const tone: Tone = xmas ? XMAS_TONES[i % XMAS_TONES.length]
          : variant === "brand" ? BRAND_TONES[i % BRAND_TONES.length]
          : b.gold ? "gold" : "warm";
        return (
          // rides the wire's lift…
          <div key={i} className={cn(PIECE, "bday-lift")} style={{ width: LIGHTS_W, height: b.depth, animationDelay: gustDelay(loopMid) }}>
            {/* …and swings from where it hangs (resting tilt, the swing on top) */}
            <div className={PIECE} style={{ ...PIECE_SIZE, transformOrigin: `${b.x}px ${b.y}px`, transform: `rotate(${b.tilt}deg)` }}>
            <div className={cn(PIECE, "bday-sway")} style={{ ...PIECE_SIZE, transformOrigin: `${b.x}px ${b.y}px`, animationDelay: gustDelay(b.x) }}>
              <div className={cn(PIECE, flicker === i && "bday-flicker")} style={PIECE_SIZE}>
                {/* the glow twinkles on its own layer */}
                <div className={cn(PIECE, "bday-glow")} style={{ ...PIECE_SIZE, animationDelay: `${(i * 0.73) % 3.6}s` }}>
                  <svg {...svgProps}><circle cx={b.x} cy={cy} r={intense ? 13 : 10} fill={`url(#${uid}-glow-${tone})`} /></svg>
                </div>
                <svg {...svgProps}>
                  <line x1={b.x} y1={b.y} x2={b.x} y2={top} className="stroke-[#6b5a3a] dark:stroke-[#9c8656]" strokeWidth={0.8} />
                  <rect x={b.x - 1.7} y={top} width={3.4} height={3.2} rx={0.6} className="fill-[#4a3d26] dark:fill-[#7d6a44]" />
                  {b.globe ? (
                    <circle cx={b.x} cy={cy} r={4.3} fill={`url(#${uid}-${tone})`} className="stroke-[#d9a441]/70 dark:stroke-transparent" strokeWidth={0.5} />
                  ) : (
                    <path d={`M${b.x} ${glassTop} C${b.x + 3.8} ${glassTop + 2} ${b.x + 3.6} ${glassTop + 8} ${b.x} ${glassTop + 9.6} C${b.x - 3.6} ${glassTop + 8} ${b.x - 3.8} ${glassTop + 2} ${b.x} ${glassTop} Z`}
                      fill={`url(#${uid}-${tone})`} className="stroke-[#d9a441]/70 dark:stroke-transparent" strokeWidth={0.5} />
                  )}
                  {/* filament + glass highlight */}
                  <path d={`M${b.x - 1.3} ${cy + 0.6} L${b.x - 0.4} ${cy - 0.8} L${b.x + 0.4} ${cy + 0.6} L${b.x + 1.3} ${cy - 0.8}`}
                    fill="none" stroke="#ff9d2e" strokeWidth={0.6} strokeLinecap="round" strokeLinejoin="round" />
                  <ellipse cx={b.x - 1.6} cy={cy - 1.8} rx={0.8} ry={1.4} fill="#ffffff" opacity={0.75} />
                </svg>
              </div>
            </div>
            </div>
          </div>
        );
      })}

      {xmas && loops.flatMap((a, li) => BAUBLES.map((bb, bi) => {
        const t = li ? 1 - bb.t : bb.t;
        const depth = SAG * 4 * t * (1 - t);
        const x = a + span * t, y = PIN_Y + depth;
        const red = li ? !bb.red : bb.red;
        const cy = y + 9.5;
        return (
          <div key={`bauble-${li}-${bi}`} className={cn(PIECE, "bday-lift")} style={{ width: LIGHTS_W, height: depth, animationDelay: gustDelay(a + span / 2) }}>
            <div className={PIECE} style={{ ...PIECE_SIZE, transformOrigin: `${x}px ${y}px`, transform: `rotate(${li ? 2 : -2}deg)` }}>
            <div className={cn(PIECE, "bday-sway")} style={{ ...PIECE_SIZE, transformOrigin: `${x}px ${y}px`, animationDelay: gustDelay(x) }}>
            <svg {...svgProps}>
              <line x1={x} y1={y} x2={x} y2={cy - 6} stroke="#c9a227" strokeWidth={0.6} />
              <rect x={x - 1.6} y={cy - 6.4} width={3.2} height={2} rx={0.5} fill="#d4a017" />
              <circle cx={x} cy={cy} r={4.8} fill={`url(#${uid}-bauble-${red ? "red" : "gold"})`} />
              <ellipse cx={x - 1.7} cy={cy - 1.8} rx={1} ry={1.6} fill="#ffffff" opacity={0.6} />
            </svg>
            </div>
            </div>
          </div>
        );
      }))}
    </div>
  );
}

/** 🥳 on the birthday person's avatar. */
export function BirthdayBadge({ className }: { className?: string }) {
  return (
    <span aria-hidden className={cn("pointer-events-none absolute -right-1.5 -top-1.5 text-[14px] leading-none drop-shadow", className)}>
      🥳
    </span>
  );
}

// ── Rising balloons ─────────────────────────────────────────────────────────
// The birthday counterpart of the December snow: a few small balloons drifting
// up through the parent (sidebar / topbar), swaying on their strings. Canvas,
// moved by elapsed time (no stutter on a dropped frame), off under reduced motion.

export function Balloons({ count = 8, className }: { count?: number; className?: string }) {
  // Drawn off the main thread (see decorCanvas.ts).
  const ref = useRef<HTMLDivElement>(null);
  useDecorCanvas(ref, "balloons", count);
  return <div ref={ref} aria-hidden className={cn("pointer-events-none absolute inset-0 h-full w-full", className)} />;
}
