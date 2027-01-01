"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import {
  applyLoaded,
  buildSlots,
  markLoaderSkipped,
  pickDur,
  pickRot,
  preferSlowNetwork,
  preloadPool,
  publishLoaderHandoff,
  readFlickHeightPx,
  swapSlotAt,
  type FlickerSlot,
} from "@/lib/letter-flicker";
import {
  extraVariantUrls,
  firstVariantUrls,
  type LetterVariantMap,
} from "@/lib/letter-urls";

type Props = {
  text: string;
  variants: LetterVariantMap;
};

/** Max wait for the initial wave of 1 glyph per letter before revealing. */
const FIRST_WAVE_CAP_MS = 900;
/** Brief blank beat before the first letter appears (ms). */
const ENTRANCE_START_MS = 180;
/** Left-to-right stagger between letters appearing sequentially (ms). */
const ENTRANCE_STEP_MS = 110;
/** When the first letter starts its continuous transformation cascade (ms). */
const CASCADE_START_MS = 580;
/** Delay before each next letter joins the continuous cascade (ms). */
const CASCADE_STEP_MS = 125;
/** Base cutoff when the first letter finishes swapping. */
const CASCADE_END_MS = 2350;
/** Gentle left-to-right ripple as letters finish swapping (ms per letter). */
const SETTLE_STEP_MS = 35;
/** Per-letter continuous swap cadence (ms). */
const SWAP_INTERVAL_MIN_MS = 380;
const SWAP_INTERVAL_SPREAD_MS = 100;
/** Let the last glyph transition settle before lifting off to the header. */
const HOLD_SETTLED_MS = 640;
/** Upward glide duration (keep in sync with globals.css). */
const TRANSLATE_MS = 680;
/** Fallback dissolve duration for skip / reduced-motion / timeout. */
const DISSOLVE_MS = 350;
/** Hard cap so a stalled network cannot pin the overlay forever. */
const MAX_WAIT_MS = 8500;
/** Responsive width bounds (px) for the centered loading wordmark. */
const LOADER_MIN_WIDTH_PX = 300;
const LOADER_MAX_WIDTH_PX = 680;
/** Min/max size multipliers relative to the header wordmark width. */
const LOADER_MIN_HEADER_SCALE = 1.08;
const LOADER_MAX_HEADER_SCALE = 1.7;
/** Preferred fraction of viewport width before min/max clamping. */
const LOADER_VIEWPORT_RATIO = 0.68;
/** Minimum horizontal breathing room on each side of the viewport (px). */
const LOADER_SIDE_GUTTER_PX = 14;

type Phase = "playing" | "holding" | "moving" | "dissolving" | "done";
type LoaderSeen = "done" | "skipped";

type MoveTarget = {
  dx: number;
  dy: number;
  scale: number;
  hasTarget: boolean;
};

const LOADER_SEEN_KEY = "loader-seen";

/**
 * Parser-blocking. Hides the overlay before first paint on a repeat visit
 * without changing the SSR tree (sessionStorage is not available on the server).
 */
const LOADER_BYPASS_SCRIPT = `(function(){try{var v=sessionStorage.getItem(${JSON.stringify(LOADER_SEEN_KEY)});if(v!=="done"&&v!=="skipped")return;var d=document;if(d.querySelector("style[data-loader-bypass]"))return;var s=d.createElement("style");s.setAttribute("data-loader-bypass","");s.textContent=".loading-screen{display:none!important}";(d.head||d.documentElement).appendChild(s);}catch(e){}})();`;

function readLoaderSeen(): LoaderSeen | null {
  try {
    const value = sessionStorage.getItem(LOADER_SEEN_KEY);
    if (value === "done" || value === "skipped") return value;
  } catch {
    /* ignore */
  }
  return null;
}

function persistLoaderSeen(state: LoaderSeen) {
  try {
    sessionStorage.setItem(LOADER_SEEN_KEY, state);
  } catch {
    /* ignore */
  }
}

function subscribeLoaderSeen() {
  return () => {};
}

function getServerLoaderSeen(): LoaderSeen | null {
  return null;
}

// Frozen at the first client read so persisting during this visit does not
// abort the glide or dissolve that is still on screen.
let seenAtLoad: LoaderSeen | null | undefined;

function getLoaderSeenSnapshot(): LoaderSeen | null {
  if (seenAtLoad === undefined) seenAtLoad = readLoaderSeen();
  return seenAtLoad;
}

function clearHeaderHandoffAttr() {
  if (typeof document !== "undefined") {
    delete document.documentElement.dataset.loaderHandoff;
  }
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

/**
 * Full-viewport loader: renders the name as per-letter glyphs in the center of
 * the screen, transforms them through hover-style variant swaps, then glides
 * the settled name upward into the default header position.
 */
export default function LoadingScreen({ text, variants }: Props) {
  const [slots, setSlots] = useState<FlickerSlot[]>(() =>
    buildSlots(text, variants, "none"),
  );
  const [transitionsReady, setTransitionsReady] = useState(false);
  const [fitScale, setFitScale] = useState(1);
  const [phase, setPhase] = useState<Phase>("playing");
  const [moveTarget, setMoveTarget] = useState<MoveTarget | null>(null);

  const slotsRef = useRef(slots);
  const phaseRef = useRef<Phase>("playing");
  const widthsRef = useRef<Map<string, number>>(new Map());
  const heightPxRef = useRef(50);
  const finishedRef = useRef(false);
  const timersRef = useRef<number[]>([]);
  const moverRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLSpanElement>(null);

  const seen = useSyncExternalStore(
    subscribeLoaderSeen,
    getLoaderSeenSnapshot,
    getServerLoaderSeen,
  );

  const clearTimers = useCallback(() => {
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current = [];
  }, []);

  const schedule = useCallback((ms: number, fn: () => void) => {
    const id = window.setTimeout(fn, ms);
    timersRef.current.push(id);
    return id;
  }, []);

  const updateSlots = useCallback(
    (updater: (prev: FlickerSlot[]) => FlickerSlot[]) => {
      setSlots((prev) => {
        const next = updater(prev);
        slotsRef.current = next;
        return next;
      });
    },
    [],
  );

  const finishDone = useCallback(
    (state: LoaderSeen = "done") => {
      if (finishedRef.current) return;
      finishedRef.current = true;
      clearTimers();
      clearHeaderHandoffAttr();
      persistLoaderSeen(state);
      phaseRef.current = "done";
      setPhase("done");
    },
    [clearTimers],
  );

  // Scale the centered loading wordmark larger than the header with explicit
  // min/max bounds, and freeze fitScale once the upward glide begins so FLIP stays exact.
  useLayoutEffect(() => {
    if (seen || phase === "done" || phase === "moving") return;
    const row = rowRef.current;
    if (!row) return;

    const measure = () => {
      if (phaseRef.current === "moving" || phaseRef.current === "done") return;
      const naturalW = row.scrollWidth;
      if (naturalW <= 0) return;

      const viewportW = window.innerWidth;
      const hero = document.querySelector(".hero");
      const rem =
        parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const fallbackAvailable = Math.min(28 * rem, viewportW) - 2.5 * rem;
      const heroAvailable =
        hero instanceof HTMLElement && hero.clientWidth > 0
          ? hero.clientWidth
          : fallbackAvailable;
      const headerWidth = Math.max(0, heroAvailable - 2);

      const minWidth = Math.max(
        LOADER_MIN_WIDTH_PX,
        headerWidth * LOADER_MIN_HEADER_SCALE,
      );
      const maxWidth = Math.min(
        LOADER_MAX_WIDTH_PX,
        headerWidth * LOADER_MAX_HEADER_SCALE,
      );
      const maxFitWidth = Math.max(0, viewportW - LOADER_SIDE_GUTTER_PX * 2);
      const desiredWidth = Math.min(
        maxWidth,
        Math.max(minWidth, viewportW * LOADER_VIEWPORT_RATIO),
      );
      const targetWidth = Math.min(desiredWidth, maxFitWidth);
      const next = targetWidth > 0 ? targetWidth / naturalW : 1;

      setFitScale((prev) => (Math.abs(prev - next) < 0.0001 ? prev : next));
    };

    measure();
    const ro = new ResizeObserver(measure);
    const hero = document.querySelector(".hero");
    if (hero) ro.observe(hero);
    ro.observe(row);
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);

    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
    };
  }, [seen, phase, slots]);

  useEffect(() => {
    if (getLoaderSeenSnapshot()) {
      finishedRef.current = true;
      return;
    }

    document.querySelector("style[data-loader-bypass]")?.remove();

    let cancelled = false;
    heightPxRef.current = readFlickHeightPx();

    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    const slowNetwork = preferSlowNetwork();

    const onGlyphLoaded = (result: {
      src: string;
      width: number;
      ok: boolean;
    }) => {
      if (cancelled || !result.ok) return;
      widthsRef.current.set(result.src, result.width);
      updateSlots((prev) => applyLoaded(prev, widthsRef.current));
    };

    const dissolveAndFinish = (holdMs: number) => {
      if (cancelled || finishedRef.current) return;
      persistLoaderSeen("done");
      setPhase("holding");
      schedule(holdMs, () => {
        if (cancelled || finishedRef.current) return;
        setPhase("dissolving");
        schedule(DISSOLVE_MS, () => {
          if (!cancelled) finishDone("done");
        });
      });
    };

    const startMoveToHeader = () => {
      if (cancelled || finishedRef.current) return;

      const row = rowRef.current;
      const mover = moverRef.current;
      if (!row || !mover) {
        dissolveAndFinish(0);
        return;
      }

      const fromRect = row.getBoundingClientRect();
      const moverRect = mover.getBoundingClientRect();
      const targetRow = document.querySelector(".hero .flicker-name__row");
      const toRect = targetRow?.getBoundingClientRect() ?? null;

      const targetVisible =
        toRect !== null &&
        toRect.width > 0 &&
        toRect.height > 0 &&
        toRect.bottom > 0 &&
        toRect.top < window.innerHeight;

      let target: MoveTarget;

      if (targetVisible && toRect) {
        document.documentElement.dataset.loaderHandoff = "true";
        const scale =
          fromRect.width > 0 ? toRect.width / fromRect.width : 1;
        const fromCx = fromRect.left + fromRect.width / 2;
        const fromCy = fromRect.top + fromRect.height / 2;
        const moverCx = moverRect.left + moverRect.width / 2;
        const moverCy = moverRect.top + moverRect.height / 2;
        const toCx = toRect.left + toRect.width / 2;
        const toCy = toRect.top + toRect.height / 2;

        target = {
          dx: toCx - moverCx - scale * (fromCx - moverCx),
          dy: toCy - moverCy - scale * (fromCy - moverCy),
          scale,
          hasTarget: true,
        };
      } else {
        const rem =
          parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
        const compact = window.matchMedia("(max-width: 52rem)").matches;
        const defaultHeaderTop = (compact ? 4.15 : 2.5) * rem;
        const defaultHeaderWidth =
          Math.min(28 * rem, window.innerWidth) - 2.5 * rem - 2;
        const fallbackScale =
          fromRect.width > 0
            ? Math.min(1, defaultHeaderWidth / fromRect.width)
            : 1;
        const finalHeight = fromRect.height * fallbackScale;
        const fromCy = fromRect.top + fromRect.height / 2;
        const toCy = defaultHeaderTop + finalHeight / 2;
        target = {
          dx: 0,
          dy: toCy - fromCy,
          scale: fallbackScale,
          hasTarget: false,
        };
      }

      phaseRef.current = "moving";
      setMoveTarget(target);
      setPhase("moving");

      schedule(TRANSLATE_MS + 60, () => {
        if (!cancelled) finishDone("done");
      });
    };

    const run = async () => {
      const firstUrls = firstVariantUrls(text, variants);

      if (reduceMotion || slowNetwork) {
        await Promise.race([
          preloadPool(firstUrls, heightPxRef.current, 6, onGlyphLoaded),
          waitMs(FIRST_WAVE_CAP_MS),
        ]);
        if (cancelled || finishedRef.current) return;
        updateSlots((prev) =>
          prev.map((slot) => ({
            ...slot,
            active: slot.urls.length ? 0 : -1,
            width:
              (slot.urls[0] ? widthsRef.current.get(slot.urls[0]) : undefined) ??
              slot.width,
          })),
        );
        dissolveAndFinish(240);
        return;
      }

      const maxWaitId = schedule(MAX_WAIT_MS, () => {
        if (!cancelled && !finishedRef.current) {
          dissolveAndFinish(0);
        }
      });

      // Kick off first visible wave, an immediate extra pair per letter, and the rest.
      const firstPromise = preloadPool(
        firstUrls,
        heightPxRef.current,
        8,
        onGlyphLoaded,
      );
      const firstExtraUrls = extraVariantUrls(text, variants, firstUrls, 2);
      const restExtraUrls = extraVariantUrls(
        text,
        variants,
        [...firstUrls, ...firstExtraUrls],
        10,
      );
      const extraUrls = [...firstExtraUrls, ...restExtraUrls];
      if (extraUrls.length) {
        void preloadPool(extraUrls, heightPxRef.current, 6, onGlyphLoaded);
      }

      await Promise.race([firstPromise, waitMs(FIRST_WAVE_CAP_MS)]);
      if (cancelled || finishedRef.current) return;

      // Commit measured widths before enabling CSS transitions so letters enter cleanly.
      updateSlots((prev) => applyLoaded(prev, widthsRef.current));
      await nextFrame();
      await nextFrame();
      if (cancelled || finishedRef.current) return;

      setTransitionsReady(true);

      const nonSpaceIndices = Array.from(text, (char, i) =>
        char !== " " ? i : -1,
      ).filter((i) => i >= 0);

      // Entrance cascade: start with no letters visible, then reveal left-to-right sequentially.
      nonSpaceIndices.forEach((idx, rank) => {
        const delay = ENTRANCE_START_MS + rank * ENTRANCE_STEP_MS;
        schedule(delay, () => {
          if (cancelled || finishedRef.current) return;
          updateSlots((prev) =>
            prev.map((slot, i) => {
              if (i !== idx || !slot.urls.length) return slot;
              const src = slot.urls[0];
              return {
                ...slot,
                active: 0,
                rot: pickRot(slot.rot),
                dur: pickDur(0.42, 0.14),
                width: widthsRef.current.get(src) ?? slot.width,
              };
            }),
          );
        });
      });

      // Cascading continuous transformations: start from letter 0, then 1, 2, ...
      // Once a letter joins the cascade, it keeps changing until its settle cutoff.
      let lastSwapAt = CASCADE_START_MS;
      nonSpaceIndices.forEach((idx, rank) => {
        const startAt = CASCADE_START_MS + rank * CASCADE_STEP_MS;
        const stopAt = CASCADE_END_MS + rank * SETTLE_STEP_MS;
        let t = startAt;
        while (t <= stopAt) {
          const swapAt = t;
          if (swapAt > lastSwapAt) lastSwapAt = swapAt;
          schedule(swapAt, () => {
            if (cancelled || finishedRef.current) return;
            updateSlots((prev) =>
              swapSlotAt(prev, idx, widthsRef.current, [0.44, 0.16]),
            );
          });
          t += SWAP_INTERVAL_MIN_MS + Math.random() * SWAP_INTERVAL_SPREAD_MS;
        }
      });

      // Publish settled glyphs right after the final swap fires so the real
      // header adopts the exact same glyphs and layout while the last letter settles.
      schedule(lastSwapAt + 40, () => {
        if (cancelled || finishedRef.current) return;
        window.clearTimeout(maxWaitId);

        const activeSrcs = slotsRef.current.map((slot) =>
          slot.active >= 0 ? (slot.urls[slot.active] ?? null) : null,
        );
        const widthsObj: Record<string, number> = {};
        for (const [src, w] of widthsRef.current.entries()) {
          widthsObj[src] = w;
        }
        publishLoaderHandoff({
          text,
          activeSrcs,
          widths: widthsObj,
        });

        setPhase("holding");

        schedule(HOLD_SETTLED_MS, () => {
          if (cancelled || finishedRef.current) return;
          startMoveToHeader();
        });
      });
    };

    void run();

    return () => {
      cancelled = true;
      clearTimers();
      clearHeaderHandoffAttr();
    };
  }, [text, variants, clearTimers, finishDone, schedule, updateSlots]);

  const skip = () => {
    if (phase === "dissolving" || phase === "done" || phase === "moving") return;
    finishedRef.current = true;
    clearTimers();
    clearHeaderHandoffAttr();
    markLoaderSkipped();
    persistLoaderSeen("skipped");
    setPhase("dissolving");
    window.setTimeout(() => setPhase("done"), DISSOLVE_MS);
  };

  if (seen || phase === "done") return null;

  const moverStyle: CSSProperties | undefined =
    phase === "moving" && moveTarget
      ? {
          transform: `translate3d(${moveTarget.dx}px, ${moveTarget.dy}px, 0) scale(${moveTarget.scale})`,
        }
      : undefined;

  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: LOADER_BYPASS_SCRIPT }} />
      <div
        className="loading-screen"
        data-phase={phase}
        data-has-target={moveTarget ? String(moveTarget.hasTarget) : undefined}
        role="status"
        aria-label={`Loading ${text}`}
        aria-busy={phase !== "dissolving"}
        aria-live="polite"
      >
        <div className="loading-screen__backdrop" aria-hidden="true" />
        <div className="loading-screen__stage" aria-hidden="true">
          <div
            ref={moverRef}
            className="loading-screen__mover"
            style={moverStyle}
            onTransitionEnd={(event) => {
              if (
                phase === "moving" &&
                event.target === event.currentTarget &&
                event.propertyName === "transform"
              ) {
                finishDone("done");
              }
            }}
          >
            <div
              className={
                transitionsReady
                  ? "flicker-name loading-screen__name is-ready"
                  : "flicker-name loading-screen__name"
              }
            >
              <div
                className="loading-screen__scaler"
                style={
                  Math.abs(fitScale - 1) > 0.0001
                    ? ({ transform: `scale(${fitScale})` } as CSSProperties)
                    : undefined
                }
              >
                <span ref={rowRef} className="flicker-name__row">
                  {slots.map((slot) =>
                    slot.char === " " ? (
                      <span key={slot.key} className="flicker-name__space">
                        {"\u00a0"}
                      </span>
                    ) : slot.urls.length ? (
                      <span
                        key={slot.key}
                        className="flicker-name__slot"
                        style={
                          {
                            "--flick-rot": `${slot.rot}deg`,
                            "--flick-dur": `${slot.dur}s`,
                            ...(slot.width != null
                              ? { width: `${slot.width}px` }
                              : {}),
                          } as CSSProperties
                        }
                      >
                        {slot.urls.map((src, i) => (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            key={src}
                            className={
                              i === slot.active
                                ? "flicker-name__glyph is-on"
                                : "flicker-name__glyph"
                            }
                            src={src}
                            alt=""
                            aria-hidden="true"
                            draggable={false}
                            decoding="async"
                            loading="eager"
                            fetchPriority={i === 0 ? "high" : "low"}
                          />
                        ))}
                      </span>
                    ) : (
                      <span key={slot.key} className="flicker-name__fallback">
                        {slot.char}
                      </span>
                    ),
                  )}
                </span>
              </div>
            </div>
          </div>
        </div>
        {phase === "playing" || phase === "holding" ? (
          <button
            type="button"
            className="loading-screen__skip"
            onClick={skip}
          >
            skip
          </button>
        ) : null}
      </div>
    </>
  );
}
