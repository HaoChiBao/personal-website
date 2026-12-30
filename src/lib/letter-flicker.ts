import type { LetterVariantMap } from "@/lib/letter-urls";

export type FlickerSlot = {
  char: string;
  key: string;
  /** Every known variant for this character. */
  catalog: string[];
  /** Variants that have loaded (or are seeded for immediate render). */
  urls: string[];
  /** Index into urls; -1 = hidden/plain fallback */
  active: number;
  /** Exit/enter lean in degrees (sign flips the tilt). */
  rot: number;
  /** Per-letter transition length (seconds). */
  dur: number;
  /** Display width of the active glyph (px); animated via CSS. */
  width: number | null;
};

/** Give up on a single glyph so a hung request cannot stall the name. */
export const PRELOAD_TIMEOUT_MS = 6000;
/** Parallel downloads after the first visible wave. */
export const PRELOAD_CONCURRENCY = 3;

export function pickIndex(len: number, avoid: number): number {
  if (len <= 1) return 0;
  let next = Math.floor(Math.random() * len);
  let guard = 0;
  while (next === avoid && guard++ < 8) {
    next = Math.floor(Math.random() * len);
  }
  return next;
}

export function pickRot(avoid = 0): number {
  const mag = 16 + Math.random() * 10; // 16–26deg
  const next = Math.random() < 0.5 ? -mag : mag;
  return Math.sign(next) === Math.sign(avoid) ? -next : next;
}

export function pickDur(min = 0.4, spread = 0.28): number {
  return min + Math.random() * spread; // default 0.40–0.68s
}

export function glyphWidth(
  src: string,
  widths: Map<string, number>,
): number | null {
  return widths.get(src) ?? null;
}

export function swapSlotAt(
  slots: FlickerSlot[],
  index: number,
  widths: Map<string, number>,
  durRange?: [number, number],
): FlickerSlot[] {
  return slots.map((slot, i) => {
    if (i !== index || slot.urls.length < 2) return slot;
    const active = pickIndex(slot.urls.length, slot.active);
    const src = slot.urls[active];
    return {
      ...slot,
      active,
      rot: pickRot(slot.rot),
      dur: durRange ? pickDur(durRange[0], durRange[1]) : pickDur(),
      width: glyphWidth(src, widths) ?? slot.width,
    };
  });
}

export function letterIndices(slots: FlickerSlot[]): number[] {
  const out: number[] = [];
  slots.forEach((slot, i) => {
    if (slot.urls.length >= 2) out.push(i);
  });
  return out;
}

/** Fisher–Yates shuffle. */
export function shuffled<T>(items: T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** First glyph is in the HTML so the browser starts it during parse. */
export function buildSlots(
  text: string,
  variants: LetterVariantMap,
  initialActive: "first" | "none" = "first",
): FlickerSlot[] {
  return Array.from(text).map((char, i) => {
    const key = char.toLowerCase();
    const catalog =
      char === " " || !variants[key]?.length ? [] : variants[key];
    const first = catalog[0];
    return {
      char,
      key: `${i}-${char}`,
      catalog,
      urls: first ? [first] : [],
      active: first && initialActive === "first" ? 0 : -1,
      rot: i % 2 === 0 ? -18 : 18,
      dur: 0.52,
      width: null,
    };
  });
}

export function applyLoaded(
  slots: FlickerSlot[],
  loaded: Map<string, number>,
): FlickerSlot[] {
  return slots.map((slot) => {
    const extras = slot.catalog.filter(
      (src) => loaded.has(src) && !slot.urls.includes(src),
    );
    if (!extras.length) {
      const current = slot.active >= 0 ? slot.urls[slot.active] : slot.urls[0];
      return current && loaded.has(current)
        ? { ...slot, width: loaded.get(current) ?? slot.width }
        : slot;
    }
    const urls = [...slot.urls, ...extras];
    const prevSrc = slot.active >= 0 ? slot.urls[slot.active] : undefined;
    const active = prevSrc ? Math.max(0, urls.indexOf(prevSrc)) : slot.active;
    const widthSrc = active >= 0 ? urls[active] : urls[0];
    return {
      ...slot,
      urls,
      active,
      width: (widthSrc ? loaded.get(widthSrc) : undefined) ?? slot.width,
    };
  });
}

export function remainingUrls(
  text: string,
  variants: LetterVariantMap,
  loaded: Map<string, number>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const char of text) {
    const urls = variants[char.toLowerCase()];
    if (!urls) continue;
    for (const src of urls) {
      if (loaded.has(src) || seen.has(src)) continue;
      seen.add(src);
      out.push(src);
    }
  }
  return out;
}

export function preferSlowNetwork(): boolean {
  const conn = (
    navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string };
    }
  ).connection;
  if (!conn) return false;
  return (
    Boolean(conn.saveData) ||
    conn.effectiveType === "slow-2g" ||
    conn.effectiveType === "2g"
  );
}

/** Load, decode, and record display width at the given glyph height. */
export function preloadMeasured(
  src: string,
  heightPx: number,
  timeoutMs = PRELOAD_TIMEOUT_MS,
): Promise<{ src: string; width: number; ok: boolean }> {
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = "async";
    let settled = false;

    const done = (ok: boolean, width: number) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve({ src, width, ok });
    };

    const timer = window.setTimeout(
      () => done(false, heightPx),
      timeoutMs,
    );

    const finish = () => {
      const ratio =
        img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : 1;
      done(img.naturalWidth > 0, heightPx * ratio);
    };

    img.onload = () => {
      if (typeof img.decode === "function") {
        img.decode().then(finish).catch(finish);
      } else {
        finish();
      }
    };
    img.onerror = () => done(false, heightPx);
    img.src = src;
  });
}

export async function preloadPool(
  srcs: string[],
  heightPx: number,
  concurrency: number,
  onEach?: (result: { src: string; width: number; ok: boolean }) => void,
): Promise<{ src: string; width: number; ok: boolean }[]> {
  const results: { src: string; width: number; ok: boolean }[] = [];
  let cursor = 0;

  async function worker() {
    while (cursor < srcs.length) {
      const index = cursor++;
      const result = await preloadMeasured(srcs[index], heightPx);
      results[index] = result;
      onEach?.(result);
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, srcs.length) },
    () => worker(),
  );
  await Promise.all(workers);
  return results;
}

export function readFlickHeightPx(): number {
  if (typeof document === "undefined") return 50;
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:absolute;visibility:hidden;height:var(--flick-size);pointer-events:none";
  document.body.appendChild(probe);
  const h = probe.getBoundingClientRect().height || 50;
  probe.remove();
  return h;
}

export type SettledGlyphs = {
  text: string;
  activeSrcs: (string | null)[];
  widths: Record<string, number>;
};

let settledHandoff: SettledGlyphs | null = null;
let loaderWasSkipped = false;
const handoffListeners = new Set<() => void>();

export function publishLoaderHandoff(settled: SettledGlyphs) {
  settledHandoff = settled;
  for (const fn of handoffListeners) fn();
}

export function getLoaderHandoff(): SettledGlyphs | null {
  return settledHandoff;
}

export function subscribeLoaderHandoff(listener: () => void): () => void {
  handoffListeners.add(listener);
  return () => {
    handoffListeners.delete(listener);
  };
}

export function markLoaderSkipped() {
  loaderWasSkipped = true;
}

export function wasLoaderSkipped(): boolean {
  return loaderWasSkipped;
}
