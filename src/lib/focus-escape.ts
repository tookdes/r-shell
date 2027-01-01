/**
 * Shared focus-escape utility for interactive views (PtyTerminal, DesktopViewer, CodeEditor).
 *
 * Implements WCAG 2.2 SC 2.1.2 (No Keyboard Trap) and Technique G21 by providing
 * a consistent Ctrl+F6 / Ctrl+Shift+F6 escape path to the owning tab or adjacent app landmark.
 */

const LANDMARK_SELECTOR =
  'header, nav, main, aside, [role="banner"], [role="navigation"], [role="main"], [role="complementary"]';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export interface FocusEscapeOptions {
  /** Move backward to the previous landmark (Ctrl+Shift+F6). Defaults to false (forward Ctrl+F6). */
  reverse?: boolean;
  /** Optional tab ID fallback when no ancestor tabpanel provides aria-labelledby or data-terminal-tab-host. */
  fallbackTabId?: string;
}

type InputModality = 'keyboard' | 'pointer';

let lastInputModality: InputModality = 'keyboard';
let modalityListenersAttached = false;

function handleGlobalKeyDown(): void {
  lastInputModality = 'keyboard';
}

function handleGlobalPointerDown(): void {
  lastInputModality = 'pointer';
}

/** Lazily attaches global capture listeners to distinguish keyboard vs pointer focus entry. */
export function ensureInputModalityTracking(): void {
  if (modalityListenersAttached || typeof window === 'undefined') {
    return;
  }
  modalityListenersAttached = true;
  window.addEventListener('keydown', handleGlobalKeyDown, true);
  window.addEventListener('pointerdown', handleGlobalPointerDown, true);
  window.addEventListener('mousedown', handleGlobalPointerDown, true);
}

// Observe the pointerdown that precedes the very first focus event, too.
ensureInputModalityTracking();

/** Returns true when the most recent user interaction was keyboard-driven (or default before any pointer event). */
export function isKeyboardInputModality(): boolean {
  ensureInputModalityTracking();
  return lastInputModality === 'keyboard';
}

/** Resets modality tracking to keyboard default (for unit tests). */
export function resetInputModality(): void {
  lastInputModality = 'keyboard';
}

/** Reserve Ctrl+(Shift+)F6 for the host; ordinary F6/Shift+F6 belong to the guest. */
export function isFocusEscapeKey(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'metaKey'>,
): boolean {
  return event.key === 'F6' && event.ctrlKey && !event.altKey && !event.metaKey;
}

function isElementVisible(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
    return false;
  }
  if (el.closest('[hidden], [aria-hidden="true"], [inert]')) {
    return false;
  }
  const view = el.ownerDocument.defaultView;
  if (view) {
    for (let node: HTMLElement | null = el; node; node = node.parentElement) {
      if (view.getComputedStyle(node).display === 'none') return false;
    }
    const visibility = view.getComputedStyle(el).visibility;
    if (visibility === 'hidden' || visibility === 'collapse') return false;
  }
  return true;
}

function moveFocus(el: HTMLElement): boolean {
  el.focus();
  return el.ownerDocument.activeElement === el;
}

function isFocusableCandidate(el: HTMLElement, source: HTMLElement): boolean {
  if (el === source || source.contains(el)) return false;
  return isElementVisible(el);
}

function findOwningTabButton(
  source: HTMLElement,
  fallbackTabId?: string,
): HTMLElement | null {
  const doc = source.ownerDocument;
  const tabPanel = source.closest<HTMLElement>(
    '[role="tabpanel"][aria-labelledby], [data-terminal-tab-host]',
  );

  const labelledBy = tabPanel?.getAttribute('aria-labelledby');
  if (labelledBy) {
    for (const id of labelledBy.split(/\s+/)) {
      if (!id) continue;
      const candidate = doc.getElementById(id);
      if (candidate && isFocusableCandidate(candidate, source)) {
        return candidate;
      }
    }
  }

  const hostTabId = tabPanel?.dataset.terminalTabHost ?? fallbackTabId;
  if (hostTabId) {
    const candidate = doc.getElementById(`terminal-tab-${hostTabId}`);
    if (candidate && isFocusableCandidate(candidate, source)) {
      return candidate;
    }
  }

  return null;
}

function focusFirstControlInLandmark(
  landmark: HTMLElement,
  source: HTMLElement,
): boolean {
  const focusables = landmark.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  for (const el of focusables) {
    if (isFocusableCandidate(el, source) && moveFocus(el)) {
      return true;
    }
  }

  if (
    isFocusableCandidate(landmark, source) &&
    (landmark.hasAttribute('tabindex') || landmark.tabIndex >= 0)
  ) {
    return moveFocus(landmark);
  }

  return false;
}

function focusAdjacentLandmark(source: HTMLElement, reverse: boolean): boolean {
  const doc = source.ownerDocument;
  const landmarks = Array.from(
    doc.querySelectorAll<HTMLElement>(LANDMARK_SELECTOR),
  ).filter((el) => isElementVisible(el));

  if (landmarks.length === 0) return false;

  const currentLandmark = source.closest<HTMLElement>(LANDMARK_SELECTOR);
  const currentIndex = currentLandmark ? landmarks.indexOf(currentLandmark) : -1;
  const step = reverse ? -1 : 1;

  if (currentIndex === -1) {
    const ordered = reverse ? [...landmarks].reverse() : landmarks;
    for (const landmark of ordered) {
      if (focusFirstControlInLandmark(landmark, source)) {
        return true;
      }
    }
    return false;
  }

  for (let offset = 1; offset < landmarks.length; offset++) {
    const nextIndex =
      (currentIndex + step * offset + landmarks.length) % landmarks.length;
    const candidate = landmarks[nextIndex];
    if (candidate && focusFirstControlInLandmark(candidate, source)) {
      return true;
    }
  }

  return false;
}

function focusOutsideControl(source: HTMLElement, reverse: boolean): boolean {
  const doc = source.ownerDocument;
  const focusables = Array.from(
    doc.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter((el) => isFocusableCandidate(el, source));

  if (focusables.length === 0) return false;

  if (reverse) focusables.reverse();
  return focusables.some(moveFocus);
}

/**
 * Moves keyboard focus out of an interactive view (`source`) to the owning tab
 * button (`terminal-tab-<tabId>`) or adjacent application landmark (`header`,
 * `nav`, `main`, `aside`).
 */
export function escapeFocusFromView(
  source: HTMLElement | null,
  options: FocusEscapeOptions = {},
): boolean {
  if (!source) return false;
  const { reverse = false, fallbackTabId } = options;

  if (!reverse) {
    const owningTab = findOwningTabButton(source, fallbackTabId);
    if (owningTab && moveFocus(owningTab)) {
      return true;
    }
    if (focusAdjacentLandmark(source, false)) {
      return true;
    }
  } else {
    if (focusAdjacentLandmark(source, true)) {
      return true;
    }
    const owningTab = findOwningTabButton(source, fallbackTabId);
    if (owningTab && moveFocus(owningTab)) {
      return true;
    }
  }

  if (focusOutsideControl(source, reverse)) {
    return true;
  }

  const active = source.ownerDocument.activeElement;
  if (active instanceof HTMLElement && source.contains(active)) {
    active.blur();
    return !source.contains(source.ownerDocument.activeElement);
  }

  return false;
}
