// @vitest-environment node
import { expect, it, vi } from 'vitest';

it('defaults to English without browser or native locale APIs', async () => {
  vi.stubGlobal('navigator', undefined);
  vi.stubGlobal('localStorage', undefined);
  try {
    const { default: i18n, applyLanguageFromPreference, getLanguagePreference, AUTO } =
      await import('../lib/i18n');
    expect(getLanguagePreference()).toBe(AUTO);
    expect(i18n.t('common.cancel')).toBe('Cancel');

    await i18n.changeLanguage('zh-CN');
    await applyLanguageFromPreference();
    expect(i18n.language).toBe('en');

    const { syncDocumentLanguage, syncDocumentTitle } = await import('../lib/document-metadata');
    expect(() => syncDocumentLanguage('zh-CN')).not.toThrow();
    expect(() => syncDocumentTitle('R-Shell')).not.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
});
