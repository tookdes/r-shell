#!/usr/bin/env node

/**
 * Checks WCAG 2.2 Level AA contrast ratios for light (:root) and dark (.dark)
 * semantic theme tokens in src/styles/globals.css.
 *
 * - Normal text pairs (SC 1.4.3): minimum 4.5:1
 * - Non-text UI pairs (SC 1.4.11): minimum 3.0:1
 *
 * Exits with code 1 if any token is missing/invalid or any pair fails.
 */

import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const cssPath = resolve(__dirname, '..', 'src', 'styles', 'globals.css');

const TEXT_MIN_RATIO = 4.5;
const NON_TEXT_MIN_RATIO = 3.0;

const TEXT_PAIRS = [
  ['--foreground', '--background'],
  ['--card-foreground', '--card'],
  ['--popover-foreground', '--popover'],
  ['--primary-foreground', '--primary'],
  ['--primary-foreground', '--primary-hover'],
  ['--secondary-foreground', '--secondary'],
  ['--muted-foreground', '--background'],
  ['--muted-foreground', '--card'],
  ['--muted-foreground', '--muted'],
  ['--accent-foreground', '--accent'],
  ['--destructive-foreground', '--destructive'],
  ['--destructive-foreground', '--destructive-hover'],
  ['--primary-hover', '--background'], // link buttons
  ['--primary-hover', '--card'],
  ['--success-foreground', '--success'],
  ['--warning-foreground', '--warning'],
  ['--sidebar-foreground', '--sidebar'],
  ['--sidebar-primary-foreground', '--sidebar-primary'],
  ['--sidebar-accent-foreground', '--sidebar-accent'],
  ['--terminal-fg', '--terminal-bg'],
];

const NON_TEXT_PAIRS = [
  ['--border', '--background'],
  ['--border', '--card'],
  ['--sidebar-border', '--sidebar'],
  ['--ring', '--background'],
  ['--ring', '--card'],
  ['--sidebar-ring', '--sidebar'],
  ['--switch-background', '--background'],
  ['--switch-background', '--card'],
  ['--switch-thumb', '--switch-background'],
  ['--success', '--background'], // checked switch track
  ['--success', '--card'],
  ['--success-foreground', '--success'], // checked switch thumb
  ['--status-connected', '--background'],
  ['--status-connecting', '--background'],
  ['--status-disconnected', '--background'],
];

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractThemeTokens(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const blockRegex = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm');
  const match = css.match(blockRegex);
  if (!match) {
    throw new Error(`Could not find "${selector}" block in ${cssPath}`);
  }

  const tokens = {};
  const propRegex = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  for (const propMatch of match[1].matchAll(propRegex)) {
    tokens[propMatch[1].trim()] = propMatch[2].trim();
  }
  return tokens;
}

function parseHexColor(hex) {
  const normalized = hex.trim().toLowerCase();
  const shortMatch = normalized.match(/^#([0-9a-f]{3})$/);
  if (shortMatch) {
    const [r, g, b] = shortMatch[1].split('').map((c) => parseInt(c + c, 16));
    return [r, g, b];
  }
  const fullMatch = normalized.match(/^#([0-9a-f]{6})$/);
  if (fullMatch) {
    const value = fullMatch[1];
    return [
      parseInt(value.slice(0, 2), 16),
      parseInt(value.slice(2, 4), 16),
      parseInt(value.slice(4, 6), 16),
    ];
  }
  return null;
}

function relativeLuminance([r, g, b]) {
  const [rs, gs, bs] = [r, g, b].map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
}

function contrastRatio(hexA, hexB) {
  const rgbA = parseHexColor(hexA);
  const rgbB = parseHexColor(hexB);
  if (!rgbA || !rgbB) {
    return null;
  }
  const lumA = relativeLuminance(rgbA);
  const lumB = relativeLuminance(rgbB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function evaluateTheme(themeName, tokens) {
  const failures = [];
  const categories = [
    { label: 'text (SC 1.4.3)', pairs: TEXT_PAIRS, minRatio: TEXT_MIN_RATIO },
    { label: 'non-text UI (SC 1.4.11)', pairs: NON_TEXT_PAIRS, minRatio: NON_TEXT_MIN_RATIO },
  ];

  for (const { label, pairs, minRatio } of categories) {
    for (const [fgToken, bgToken] of pairs) {
      const fgValue = tokens[fgToken];
      const bgValue = tokens[bgToken];

      if (!fgValue || !bgValue) {
        failures.push(
          `[${themeName}] ${label}: missing token(s) ${!fgValue ? fgToken : ''}${!fgValue && !bgValue ? ', ' : ''}${!bgValue ? bgToken : ''}`,
        );
        continue;
      }

      const ratio = contrastRatio(fgValue, bgValue);
      if (ratio === null) {
        failures.push(
          `[${themeName}] ${label}: invalid hex color for ${fgToken} (${fgValue}) on ${bgToken} (${bgValue})`,
        );
        continue;
      }

      if (ratio < minRatio) {
        failures.push(
          `[${themeName}] ${label}: ${fgToken} (${fgValue}) on ${bgToken} (${bgValue}) = ${ratio.toFixed(2)}:1 (required >= ${minRatio.toFixed(1)}:1)`,
        );
      }
    }
  }

  return failures;
}

const css = stripCssComments(readFileSync(cssPath, 'utf-8'));
const themes = [
  { name: ':root (light)', tokens: extractThemeTokens(css, ':root') },
  { name: '.dark (dark)', tokens: extractThemeTokens(css, '.dark') },
];

const allFailures = themes.flatMap(({ name, tokens }) => evaluateTheme(name, tokens));
const totalChecksPerTheme = TEXT_PAIRS.length + NON_TEXT_PAIRS.length;

if (allFailures.length > 0) {
  console.error(`Theme contrast check failed (${allFailures.length} failure${allFailures.length === 1 ? '' : 's'}):`);
  for (const failure of allFailures) {
    console.error(`  ✗ ${failure}`);
  }
  process.exit(1);
}

console.log(
  `✓ Theme contrast check passed (${TEXT_PAIRS.length} text pairs >= ${TEXT_MIN_RATIO}:1 and ${NON_TEXT_PAIRS.length} non-text UI pairs >= ${NON_TEXT_MIN_RATIO}:1 in both :root and .dark; ${totalChecksPerTheme * themes.length} total checks).`,
);
process.exit(0);
