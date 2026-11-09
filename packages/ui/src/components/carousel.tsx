"use client";

import { type KeyboardEvent, type PointerEvent, type ReactNode, useRef, useState } from "react";
import { cn } from "../lib/cn";

/** How far a drag must go (share of the width) or how fast it must flick (px/ms) to change photo. */
const DISTANCE = 0.2;
const FLICK = 0.35;

/** The photo a swipe lands on: one step on a long or fast drag, never past either end. */
export function snapIndex(index: number, dx: number, width: number, velocity: number, count: number): number {
  const far = width > 0 && Math.abs(dx) > width * DISTANCE;
  const fast = Math.abs(velocity) > FLICK && Math.abs(dx) > 10;
  if (!far && !fast) return index;
  const next = index + (dx < 0 ? 1 : -1);
  return Math.max(0, Math.min(count - 1, next));
}

/** Drag offset with resistance past the first and last photo, like a native carousel. */
export function resist(dx: number, index: number, count: number): number {
  const atEdge = (index === 0 && dx > 0) || (index === count - 1 && dx < 0);
  return atEdge ? dx * 0.3 : dx;
}

type Drag = { id: number; x: number; y: number; t: number; dx: number; v: number; axis: "x" | "y" | null };

/**
 * Photos side by side: swipe or drag (the strip follows the finger and snaps), arrow buttons,
 * arrow keys when focused, and dots. Only the current photo and its neighbours render.
 */
export function Carousel({
  count,
  index,
  onIndex,
  slide,
  ratio,
  label = "Photos",
  className,
  dots = true,
}: {
  count: number;
  index: number;
  onIndex: (i: number) => void;
  slide: (i: number) => ReactNode;
  /** Width / height of the photo area. */
  ratio: number;
  label?: string;
  className?: string;
  dots?: boolean;
}): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const go = (i: number) => onIndex(Math.max(0, Math.min(count - 1, i)));

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (count < 2 || (e.pointerType === "mouse" && e.button !== 0)) return;
    if ((e.target as HTMLElement).closest("button,a")) return;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, dx: 0, v: 0, axis: null };
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const mx = e.clientX - d.x;
    const my = e.clientY - d.y;
    if (!d.axis) {
      if (Math.abs(mx) < 6 && Math.abs(my) < 6) return;
      d.axis = Math.abs(mx) > Math.abs(my) ? "x" : "y";
      if (d.axis === "y") return void (drag.current = null); // a page scroll, not a swipe
      try {
        e.currentTarget.setPointerCapture(e.pointerId); // keep the drag when the finger leaves the photo
      } catch {
        // pointer already gone
      }
      setDragging(true);
    }
    const dt = e.timeStamp - d.t;
    if (dt > 0) d.v = (mx - d.dx) / dt;
    d.dx = mx;
    d.t = e.timeStamp;
    setDx(resist(mx, index, count));
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (d.axis === "x") {
      // A finger that stopped before lifting is not a flick.
      const v = e.timeStamp - d.t > 80 ? 0 : d.v;
      go(e.type === "pointercancel" ? index : snapIndex(index, d.dx, box.current?.clientWidth ?? 0, v, count));
    }
    setDx(0);
    setDragging(false);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft" && index > 0) (e.preventDefault(), go(index - 1));
    if (e.key === "ArrowRight" && index < count - 1) (e.preventDefault(), go(index + 1));
  };

  return (
    <div className={className}>
      <div
        ref={box}
        role="region"
        aria-roledescription="carousel"
        aria-label={label}
        tabIndex={count > 1 ? 0 : undefined}
        onKeyDown={key}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        className={cn("relative touch-pan-y select-none overflow-hidden bg-zinc-900 outline-none focus-visible:ring-2 focus-visible:ring-sky-400", count > 1 && (dragging ? "cursor-grabbing" : "cursor-grab"))}
        style={{ aspectRatio: String(ratio) }}
      >
        <div
          className={cn("flex h-full", !dragging && "transition-transform duration-300 ease-out")}
          style={{ transform: `translateX(calc(${-index * 100}% + ${dx}px))` }}
        >
          {Array.from({ length: count }, (_, i) => (
            <div key={i} className="relative h-full w-full flex-none" aria-hidden={i !== index} aria-roledescription="slide" aria-label={`${i + 1} of ${count}`}>
              {Math.abs(i - index) <= 1 ? slide(i) : null}
            </div>
          ))}
        </div>
        {count > 1 && (
          <>
            <span className="pointer-events-none absolute right-2 top-2 rounded-full bg-black/60 px-2 py-0.5 text-xs text-white">
              {index + 1}/{count}
            </span>
            {index > 0 && (
              <button onClick={() => go(index - 1)} className="absolute left-2 top-1/2 h-8 w-8 -translate-y-1/2 rounded-full bg-white/80 text-black" aria-label="Previous photo">
                ‹
              </button>
            )}
            {index < count - 1 && (
              <button onClick={() => go(index + 1)} className="absolute right-2 top-1/2 h-8 w-8 -translate-y-1/2 rounded-full bg-white/80 text-black" aria-label="Next photo">
                ›
              </button>
            )}
          </>
        )}
      </div>
      {dots && count > 1 && (
        <div className="flex justify-center pt-1">
          {Array.from({ length: count }, (_, i) => (
            <button key={i} onClick={() => go(i)} className="p-1" aria-label={`Photo ${i + 1}`} aria-current={i === index}>
              <span className={cn("block h-1.5 w-1.5 rounded-full", i === index ? "bg-sky-400" : "bg-zinc-600")} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
