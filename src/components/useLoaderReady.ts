"use client";

import { useSyncExternalStore } from "react";

const LOADER_SELECTOR = ".loading-screen";
/** Past LoadingScreen's max wait and dissolve, so a stuck overlay cannot block the intro. */
const LOADER_CAP_MS = 10000;

let forcedReady = false;

function loaderFinished(): boolean {
  if (forcedReady) return true;
  if (typeof document === "undefined") return false;
  const el = document.querySelector(LOADER_SELECTOR);
  if (!el) return true;
  return el.getAttribute("data-phase") === "done";
}

function serverSnapshot(): boolean {
  return false;
}

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-phase"],
  });
  const timer = window.setTimeout(() => {
    forcedReady = true;
    onChange();
  }, LOADER_CAP_MS);
  return () => {
    observer.disconnect();
    window.clearTimeout(timer);
  };
}

/**
 * True after the page loader dissolves, or immediately when it was skipped
 * or never mounted. Server render stays false so hydration matches the overlay.
 */
export function useLoaderReady(): boolean {
  return useSyncExternalStore(subscribe, loaderFinished, serverSnapshot);
}
