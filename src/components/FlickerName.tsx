"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import {
  PRELOAD_CONCURRENCY,
  applyLoaded,
  buildSlots,
  getLoaderHandoff,
  letterIndices,
  preferSlowNetwork,
  preloadPool,
  readFlickHeightPx,
  remainingUrls,
  shuffled,
  subscribeLoaderHandoff,
  swapSlotAt,
  wasLoaderSkipped,
  type FlickerSlot,
  type SettledGlyphs,
} from "@/lib/letter-flicker";
import {
  extraVariantUrls,
  firstVariantUrls,
  type LetterVariantMap,
} from "@/lib/letter-urls";
import { useLoaderReady } from "@/components/useLoaderReady";

type Props = {
  text: string;
  variants: LetterVariantMap;
  /** How long the intro shuffle runs after the first glyphs are ready (ms). */
  durationMs?: number;
  /** Base interval between swaps for a single letter (ms). */
  tickMs?: number;
};

/**
 * Name as stacked per-letter images. Intro and hover swaps stagger each letter
 * on its own random timeline; slot width eases between glyph sizes.
 *
 * First visible variant of each letter loads first so the name appears on a
 * slow link. Extra styles stream in afterward and join the shuffle set.
 */
export default function FlickerName({
  text,
  variants,
  durationMs = 2000,
  tickMs = 500,
}: Props) {
  const [slots, setSlots] = useState<FlickerSlot[]>(() =>
    buildSlots(text, variants),
  );
  const [fitScale, setFitScale] = useState(1);
  const [shellHeight, setShellHeight] = useState<number | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const reduceMotion = useRef(false);
  const interacted = useRef(false);
  const handledByLoader = useRef(false);
  const timers = useRef<number[]>([]);
  const widthsRef = useRef<Map<string, number>>(new Map());
  const heightPxRef = useRef(50);
  const restQueued = useRef(false);
  const hostRef = useRef<HTMLHeadingElement>(null);
  const hitRef = useRef<HTMLButtonElement>(null);
  const rowRef = useRef<HTMLSpanElement>(null);
  const loaderReady = useLoaderReady();

  function clearTimers() {
    for (const id of timers.current) window.clearTimeout(id);
    timers.current = [];
  }

  function later(ms: number, fn: () => void) {
    const id = window.setTimeout(fn, ms);
    timers.current.push(id);
    return id;
  }

  function rememberWidth(src: string, img: HTMLImageElement) {
    const heightPx = heightPxRef.current || readFlickHeightPx();
    const ratio =
      img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : 1;
    const width = heightPx * ratio;
    if (widthsRef.current.get(src) === width) return;
    widthsRef.current.set(src, width);
    setSlots((prev) =>
      prev.map((slot) => {
        if (!slot.urls.includes(src)) return slot;
        const activeSrc = slot.urls[slot.active];
        return activeSrc === src ? { ...slot, width } : slot;
      }),
    );
  }

  // Adopt the loader's final settled glyphs so the handoff is pixel-exact.
  useEffect(() => {
    const adopt = (settled: SettledGlyphs | null) => {
      if (!settled || settled.text !== text || interacted.current) return;
      handledByLoader.current = true;
      for (const [src, width] of Object.entries(settled.widths)) {
        widthsRef.current.set(src, width);
      }
      setIsSyncing(true);
      setSlots((prev) =>
        prev.map((slot, i) => {
          const targetSrc = settled.activeSrcs[i];
          const extraUrls = slot.catalog.filter(
            (src) => src in settled.widths && !slot.urls.includes(src),
          );
          const urls = extraUrls.length
            ? [...slot.urls, ...extraUrls]
            : [...slot.urls];
          if (targetSrc && !urls.includes(targetSrc)) {
            urls.push(targetSrc);
          }
          const active = targetSrc
            ? Math.max(0, urls.indexOf(targetSrc))
            : slot.active;
          const activeSrc = active >= 0 ? urls[active] : undefined;
          return {
            ...slot,
            urls,
            active,
            width:
              (activeSrc ? settled.widths[activeSrc] : undefined) ?? slot.width,
          };
        }),
      );
    };

    adopt(getLoaderHandoff());
    return subscribeLoaderHandoff(() => adopt(getLoaderHandoff()));
  }, [text]);

  // Re-enable CSS transitions once the loader has finished handing off.
  useEffect(() => {
    if (!loaderReady || !isSyncing) return;
    const raf = window.requestAnimationFrame(() => setIsSyncing(false));
    return () => window.cancelAnimationFrame(raf);
  }, [loaderReady, isSyncing]);

  // Widths come from the visible glyphs themselves. Cached images are often
  // already complete, so the load event never fires and a skipped intro
  // (reduced motion) would otherwise leave every slot at 0px.
  useLayoutEffect(() => {
    reduceMotion.current = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    heightPxRef.current = readFlickHeightPx();

    const root = hostRef.current;
    if (!root) return;
    for (const img of root.querySelectorAll("img")) {
      if (!img.complete || img.naturalWidth <= 0) continue;
      const src = img.getAttribute("src");
      if (src) rememberWidth(src, img);
    }
  }, [text, variants]);

  useEffect(() => {
    let alive = true;
    heightPxRef.current = readFlickHeightPx();
    restQueued.current = false;

    // Extra styles wait until the first glyphs are on screen and the
    // main thread is idle so they do not contend for the first 48KB.
    const prefetchExtras = () => {
      if (!alive || preferSlowNetwork()) return;
      const extras = extraVariantUrls(
        text,
        variants,
        firstVariantUrls(text, variants),
        1,
      );
      if (!extras.length) return;
      void preloadPool(
        extras,
        heightPxRef.current,
        PRELOAD_CONCURRENCY,
        (result) => {
          if (!alive || !result.ok) return;
          widthsRef.current.set(result.src, result.width);
          setSlots((prev) => applyLoaded(prev, widthsRef.current));
        },
      );
    };

    let idleId = 0;
    const idle = window.requestIdleCallback;
    if (typeof idle === "function") {
      idleId = idle(prefetchExtras, { timeout: 2500 });
    } else {
      idleId = window.setTimeout(prefetchExtras, 1200);
    }

    return () => {
      alive = false;
      if (typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      } else {
        window.clearTimeout(idleId);
      }
    };
  }, [text, variants]);

  useEffect(() => {
    if (
      !loaderReady ||
      reduceMotion.current ||
      interacted.current ||
      handledByLoader.current ||
      wasLoaderSkipped()
    ) {
      return;
    }

    let alive = true;
    const started = performance.now();
    const indices = Array.from(text, (char, i) =>
      char !== " " && (variants[char.toLowerCase()]?.length ?? 0) >= 2
        ? i
        : -1,
    ).filter((i) => i >= 0);

    clearTimers();
    for (const idx of indices) {
      const run = () => {
        if (!alive || interacted.current) return;
        setSlots((prev) => swapSlotAt(prev, idx, widthsRef.current));
        if (!interacted.current && performance.now() - started < durationMs) {
          later(tickMs * (0.45 + Math.random() * 1.1), run);
        }
      };
      later(Math.random() * tickMs * 1.2, run);
    }

    return () => {
      alive = false;
      if (!interacted.current) clearTimers();
    };
  }, [loaderReady, text, variants, durationMs, tickMs]);

  useEffect(() => () => clearTimers(), []);

  // Scale the name down whenever it would overflow the available width.
  useLayoutEffect(() => {
    const host = hostRef.current;
    const row = rowRef.current;
    if (!host || !row) return;

    const measure = () => {
      // offset/scroll sizes ignore parent transforms — natural layout width.
      const naturalW = row.scrollWidth;
      const naturalH = row.offsetHeight;
      const frame = host.closest(".hero") ?? host.parentElement ?? host;
      const available = frame.clientWidth;
      const next =
        naturalW > 0 && available > 0
          ? Math.min(1, (available - 2) / naturalW)
          : 1;
      setFitScale((prev) => (Math.abs(prev - next) < 0.001 ? prev : next));
      setShellHeight(naturalH > 0 ? naturalH * next : null);
    };

    measure();
    const ro = new ResizeObserver(measure);
    const frame = host.closest(".hero") ?? host.parentElement ?? host;
    ro.observe(frame);
    ro.observe(row);
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);

    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
    };
  }, [slots]);

  function queueRemainingVariants() {
    if (restQueued.current || preferSlowNetwork()) return;
    restQueued.current = true;
    const rest = remainingUrls(text, variants, widthsRef.current);
    if (!rest.length) return;
    void preloadPool(
      rest,
      heightPxRef.current,
      PRELOAD_CONCURRENCY,
      (result) => {
        if (!result.ok) return;
        widthsRef.current.set(result.src, result.width);
        setSlots((prev) => applyLoaded(prev, widthsRef.current));
      },
    );
  }

  function swapOnce() {
    queueRemainingVariants();
    if (reduceMotion.current) return;
    interacted.current = true;
    setIsSyncing(false);
    clearTimers();

    const order = shuffled(letterIndices(slots));
    order.forEach((idx, rank) => {
      const delay = rank * (35 + Math.random() * 55) + Math.random() * 160;
      later(delay, () => {
        setSlots((cur) => swapSlotAt(cur, idx, widthsRef.current));
      });
    });
  }

  return (
    <h1
      ref={hostRef}
      className={isSyncing ? "flicker-name is-ready is-syncing" : "flicker-name is-ready"}
      aria-label={text}
    >
      <span className="sr-only">{text}</span>
      <span
        className="flicker-name__shell"
        style={shellHeight != null ? { height: shellHeight } : undefined}
      >
        <button
          ref={hitRef}
          type="button"
          className="flicker-name__hit"
          style={
            fitScale < 1
              ? ({ transform: `scale(${fitScale})` } as CSSProperties)
              : undefined
          }
          onClick={swapOnce}
          onMouseEnter={swapOnce}
          aria-label={`${text} (hover or click to swap letter styles)`}
        >
          <span ref={rowRef} className="flicker-name__row" aria-hidden="true">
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
                      onLoad={(event) =>
                        rememberWidth(src, event.currentTarget)
                      }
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
        </button>
      </span>
    </h1>
  );
}
