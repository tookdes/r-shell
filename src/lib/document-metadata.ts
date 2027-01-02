import { useEffect } from 'react';
import type { TFunction } from 'i18next';

const DEFAULT_LANGUAGE = 'en';

/**
 * Synchronize the root HTML element's `lang` attribute with the active locale
 * (WCAG 2.2 SC 3.1.1 / Technique H57). Safe to call in non-DOM environments.
 */
export function syncDocumentLanguage(language: string | null | undefined): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const resolved = language?.trim() || DEFAULT_LANGUAGE;
  if (document.documentElement.lang !== resolved) {
    document.documentElement.lang = resolved;
  }
}

/**
 * Synchronize `document.title` with the provided non-empty title
 * (WCAG 2.2 SC 2.4.2 / Technique G88). Safe to call in non-DOM environments
 * and skips redundant writes to avoid unnecessary assistive-tech chatter.
 */
export function syncDocumentTitle(title: string): void {
  if (typeof document === 'undefined') return;
  const trimmed = title.trim();
  if (!trimmed) return;
  if (document.title !== trimmed) {
    document.title = trimmed;
  }
}

/**
 * Format the localized document title for a window, including the active
 * context (such as the active tab or file name) alongside the app name
 * (WCAG 2.2 Technique G88 & Advisory Technique G127).
 */
export function formatDocumentTitle(t: TFunction, context?: string | null): string {
  const trimmedContext = context?.trim();
  if (trimmedContext) {
    return t('app.documentTitleWithContext', {
      name: trimmedContext,
      appName: t('app.title'),
    });
  }
  return t('app.documentTitleDefault');
}

/**
 * Format the localized title for a detached file viewer window, falling back
 * to a localized untitled label when no file name is present.
 */
export function formatFileViewerTitle(t: TFunction, fileName?: string | null): string {
  const resolvedFileName = fileName?.trim() || t('app.untitledFile');
  return formatDocumentTitle(t, resolvedFileName);
}

/**
 * React hook that keeps `document.title` synchronized with the given title
 * string whenever the active context or locale changes.
 */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    syncDocumentTitle(title);
  }, [title]);
}
