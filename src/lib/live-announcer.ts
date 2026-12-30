/** Screen-reader live region announcer supporting polite and assertive channels. */
export type AnnouncementPoliteness = 'polite' | 'assertive';

export interface AnnounceOptions {
  politeness?: AnnouncementPoliteness;
  /** Optional key to rate-limit rapid repeated updates (e.g., transfer progress). */
  throttleKey?: string;
  /** Minimum interval in ms between announcements sharing the same throttleKey (default: 1000ms). */
  throttleMs?: number;
}

const DEFAULT_THROTTLE_MS = 1000;
const MAX_THROTTLE_KEYS = 256;

let politeRegion: HTMLElement | null = null;
let assertiveRegion: HTMLElement | null = null;
const lastAnnouncedByKey = new Map<string, number>();
const pendingMessages = new WeakMap<HTMLElement, string[]>();

function ensureRegion(politeness: AnnouncementPoliteness): HTMLElement {
  const existing = politeness === 'assertive' ? assertiveRegion : politeRegion;
  if (existing?.isConnected) return existing;

  const region = document.createElement('div');
  region.setAttribute('role', politeness === 'assertive' ? 'alert' : 'status');
  region.setAttribute('aria-live', politeness);
  region.setAttribute('aria-atomic', 'true');
  region.className = 'sr-only';
  document.body.appendChild(region);

  if (politeness === 'assertive') {
    assertiveRegion = region;
  } else {
    politeRegion = region;
  }
  return region;
}

export function announce(
  message: string,
  options?: AnnouncementPoliteness | AnnounceOptions,
): void {
  const trimmed = message.trim();
  if (!trimmed) return;

  const resolved: AnnounceOptions =
    typeof options === 'string' ? { politeness: options } : (options ?? {});
  const politeness: AnnouncementPoliteness = resolved.politeness ?? 'polite';
  const throttleKey = resolved.throttleKey;
  const throttleMs = resolved.throttleMs ?? DEFAULT_THROTTLE_MS;

  if (throttleKey && throttleMs > 0) {
    const now = Date.now();
    const last = lastAnnouncedByKey.get(throttleKey);
    if (last !== undefined && now - last < throttleMs) {
      return;
    }
    // Transfer IDs are unbounded in a long-running desktop session.
    lastAnnouncedByKey.delete(throttleKey);
    if (lastAnnouncedByKey.size >= MAX_THROTTLE_KEYS) {
      const oldest = lastAnnouncedByKey.keys().next();
      if (!oldest.done) lastAnnouncedByKey.delete(oldest.value);
    }
    lastAnnouncedByKey.set(throttleKey, now);
  }

  const el = ensureRegion(politeness);
  const pending = pendingMessages.get(el);
  if (pending) {
    // A hidden window may suspend RAF for hours; keep only recent updates.
    if (pending.length >= 16) pending.shift();
    pending.push(trimmed);
    return;
  }
  const messages = [trimmed];
  pendingMessages.set(el, messages);
  el.textContent = '';
  window.requestAnimationFrame(() => {
    pendingMessages.delete(el);
    el.textContent = messages.join(' ');
  });
}

/** Clears throttle history and cached region references (for unit tests). */
export function resetAnnouncer(): void {
  politeRegion?.remove();
  assertiveRegion?.remove();
  politeRegion = null;
  assertiveRegion = null;
  lastAnnouncedByKey.clear();
}
