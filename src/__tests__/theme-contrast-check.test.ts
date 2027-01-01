import { describe, it, expect } from 'vitest';
import {
  contrastRatio,
  scanComponentsDir,
  scanSourceText,
} from '../../scripts/check-theme-contrast.mjs';
import {
  LOG_LEVELS,
  LOG_LEVEL_LABELS,
  LOG_LEVEL_STYLES,
  getLogLineTextClass,
} from '@/lib/log-level-styles';

describe('theme contrast static source scan', () => {
  it('passes on all files under src/components/', () => {
    const { fileCount, violations } = scanComponentsDir();
    expect(fileCount).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });

  it('rejects uncalibrated Tailwind -200..-500 text shades on text elements', () => {
    const fixture = `
      export function Sample() {
        return <span className="text-yellow-400">Warning</span>;
      }
    `;
    const violations = scanSourceText(fixture, 'fixture.tsx');
    expect(violations).toHaveLength(1);
    expect(violations[0].token).toBe('text-yellow-400');
  });

  it('rejects opacity-reduced text-muted-foreground utilities on text elements', () => {
    const fixture = `
      export function Sample() {
        return <p className="text-xs text-muted-foreground/50">Secondary text</p>;
      }
    `;
    const violations = scanSourceText(fixture, 'fixture.tsx');
    expect(violations).toHaveLength(1);
    expect(violations[0].token).toBe('text-muted-foreground/50');
  });

  it('rejects uncalibrated shades in class helper functions and placeholder modifiers', () => {
    const fixture = `
      const getColor = () => 'text-green-500';
      export const Field = () => <input className="placeholder:text-muted-foreground/60" />;
    `;
    const violations = scanSourceText(fixture, 'fixture.tsx');
    expect(violations.map((v) => v.token)).toEqual([
      'text-green-500',
      'text-muted-foreground/60',
    ]);
  });

  it('allows decorative self-closing icon elements and dark-mode-only paired shades', () => {
    const fixture = `
      export function Sample() {
        return (
          <div>
            <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0" />
            <p className="text-xs text-amber-600 dark:text-amber-400">Paired warning</p>
          </div>
        );
      }
    `;
    expect(scanSourceText(fixture, 'fixture.tsx')).toEqual([]);
  });

  it('computes alpha-composited contrast ratios accurately', () => {
    const ratio = contrastRatio('#b91c1c', 'rgba(220, 38, 38, 0.12)', '#ffffff');
    expect(ratio).not.toBeNull();
    expect(ratio as number).toBeGreaterThanOrEqual(4.5);
  });
});

describe('log-level-styles shared helper', () => {
  it('provides semantic style mappings for every log level', () => {
    for (const level of [...LOG_LEVELS, 'unknown' as const]) {
      expect(LOG_LEVEL_STYLES[level].text).toBeTruthy();
      expect(LOG_LEVEL_STYLES[level].badge).toBeTruthy();
      expect(LOG_LEVEL_LABELS[level]).toBeTruthy();
    }
  });

  it('maps log line keywords to semantic status text classes', () => {
    expect(getLogLineTextClass('ERROR failed to connect')).toBe('text-status-error-fg');
    expect(getLogLineTextClass('WARN disk nearly full')).toBe('text-status-caution-fg');
    expect(getLogLineTextClass('INFO server started')).toBe('text-status-info-fg');
    expect(getLogLineTextClass('DEBUG payload=123')).toBe('text-status-neutral-fg');
    expect(getLogLineTextClass('TRACE entering fn')).toBe('text-status-trace-fg');
    expect(getLogLineTextClass('plain message')).toBe('text-foreground');
  });
});
