#!/usr/bin/env node

/**
 * Checks WCAG 2.2 Level AA contrast ratios for light (:root) and dark (.dark)
 * semantic theme tokens in src/styles/globals.css, and runs a static source scan
 * over src/components/ to reject uncalibrated Tailwind text shades (-200..-500)
 * and opacity-reduced text-muted-foreground utilities on text elements.
 *
 * - Normal text pairs (SC 1.4.3): minimum 4.5:1
 * - Non-text UI pairs (SC 1.4.11): minimum 3.0:1
 *
 * Exits with code 1 if any token is missing/invalid, any pair fails, or any
 * disallowed utility class is found on a text element.
 */

import { readdirSync, readFileSync } from 'fs';
import { resolve, dirname, relative, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const cssPath = resolve(repoRoot, 'src', 'styles', 'globals.css');
const componentsDir = resolve(repoRoot, 'src', 'components');

export const TEXT_MIN_RATIO = 4.5;
export const NON_TEXT_MIN_RATIO = 3.0;

const SEMANTIC_STATUS_ROLES = [
  'error',
  'warning',
  'caution',
  'info',
  'success',
  'neutral',
  'trace',
];

/**
 * Pair tuple format:
 * - [fgToken, bgToken]
 * - [fgToken, overlayBgToken, baseBgToken] (overlayBgToken alpha-composited over baseBgToken)
 */
export const TEXT_PAIRS = [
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
  // Semantic status foregrounds on base surfaces and alpha-composited badge/row tints
  ...SEMANTIC_STATUS_ROLES.flatMap((role) => [
    [`--status-${role}-fg`, '--background'],
    [`--status-${role}-fg`, '--card'],
    [`--status-${role}-fg`, '--muted'],
    [`--status-${role}-fg`, `--status-${role}-bg`, '--background'],
    [`--status-${role}-fg`, `--status-${role}-bg`, '--card'],
    [`--status-${role}-fg`, `--status-${role}-row`, '--background'],
    [`--status-${role}-fg`, `--status-${role}-row`, '--card'],
  ]),
  // Search match highlight (<mark>)
  ['--highlight-fg', '--highlight-bg', '--background'],
  ['--highlight-fg', '--highlight-bg', '--card'],
];

export const NON_TEXT_PAIRS = [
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
  // Semantic status badge borders
  ...SEMANTIC_STATUS_ROLES.flatMap((role) => [
    [`--status-${role}-border`, '--background'],
    [`--status-${role}-border`, '--card'],
  ]),
];

const TAILWIND_PALETTE_PATTERN =
  'red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone';

const DISALLOWED_TEXT_PATTERNS = [
  new RegExp(
    `(?<!dark:)(?<![\\w-])text-(?:${TAILWIND_PALETTE_PATTERN})-(?:200|300|400|500)\\b`,
    'g',
  ),
  /(?<![\w-])text-muted-foreground\/\d+\b/g,
];

const SELF_CLOSING_COMPONENT_REGEX = /<[A-Z][A-Za-z0-9]*\b[^>]*\/>/g;
const ICON_SIZE_REGEX = /\b(?:h|w|size)-(?:\d+(?:\.\d+)?|\[[^\]]+\])\b/;
const TEXT_SIZE_REGEX = /\btext-(?:xs|sm|base|lg|xl|\d*xl|\[[^\]]+\])\b/;

export function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

export function extractThemeTokens(css, selector) {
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

export function parseColor(value) {
  const normalized = value.trim().toLowerCase();
  const shortMatch = normalized.match(/^#([0-9a-f]{3})$/);
  if (shortMatch) {
    const [r, g, b] = shortMatch[1].split('').map((c) => parseInt(c + c, 16));
    return [r, g, b, 1];
  }
  const fullMatch = normalized.match(/^#([0-9a-f]{6})$/);
  if (fullMatch) {
    const hex = fullMatch[1];
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
      1,
    ];
  }
  const rgbaMatch = normalized.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/,
  );
  if (rgbaMatch) {
    const r = Number(rgbaMatch[1]);
    const g = Number(rgbaMatch[2]);
    const b = Number(rgbaMatch[3]);
    const a = rgbaMatch[4] === undefined ? 1 : Number(rgbaMatch[4]);
    if (
      [r, g, b].every((n) => Number.isFinite(n) && n >= 0 && n <= 255) &&
      Number.isFinite(a) &&
      a >= 0 &&
      a <= 1
    ) {
      return [r, g, b, a];
    }
  }
  return null;
}

export function compositeOver(fgRgba, bgRgb) {
  const alpha = fgRgba[3];
  return [
    fgRgba[0] * alpha + bgRgb[0] * (1 - alpha),
    fgRgba[1] * alpha + bgRgb[1] * (1 - alpha),
    fgRgba[2] * alpha + bgRgb[2] * (1 - alpha),
    1,
  ];
}

export function relativeLuminance([r, g, b]) {
  const [rs, gs, bs] = [r, g, b].map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
}

export function contrastRatio(colorA, colorB, baseColor = null) {
  const parsedA = typeof colorA === 'string' ? parseColor(colorA) : colorA;
  const parsedB = typeof colorB === 'string' ? parseColor(colorB) : colorB;
  if (!parsedA || !parsedB) {
    return null;
  }

  let effectiveBg = parsedB;
  if (baseColor !== null) {
    const parsedBase = typeof baseColor === 'string' ? parseColor(baseColor) : baseColor;
    if (!parsedBase) {
      return null;
    }
    effectiveBg = parsedB[3] < 1 ? compositeOver(parsedB, parsedBase) : parsedB;
  } else if (parsedB[3] < 1) {
    return null;
  }

  const effectiveFg = parsedA[3] < 1 ? compositeOver(parsedA, effectiveBg) : parsedA;
  const lumA = relativeLuminance(effectiveFg);
  const lumB = relativeLuminance(effectiveBg);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

export function evaluateTheme(themeName, tokens) {
  const failures = [];
  const categories = [
    { label: 'text (SC 1.4.3)', pairs: TEXT_PAIRS, minRatio: TEXT_MIN_RATIO },
    { label: 'non-text UI (SC 1.4.11)', pairs: NON_TEXT_PAIRS, minRatio: NON_TEXT_MIN_RATIO },
  ];

  for (const { label, pairs, minRatio } of categories) {
    for (const pair of pairs) {
      const [fgToken, bgToken, baseToken] = pair;
      const fgValue = tokens[fgToken];
      const bgValue = tokens[bgToken];
      const baseValue = baseToken ? tokens[baseToken] : null;

      const missing = [];
      if (!fgValue) missing.push(fgToken);
      if (!bgValue) missing.push(bgToken);
      if (baseToken && !baseValue) missing.push(baseToken);

      if (missing.length > 0) {
        failures.push(`[${themeName}] ${label}: missing token(s) ${missing.join(', ')}`);
        continue;
      }

      const ratio = contrastRatio(fgValue, bgValue, baseValue);
      const surfaceLabel = baseToken
        ? `${bgToken} (${bgValue}) over ${baseToken} (${baseValue})`
        : `${bgToken} (${bgValue})`;

      if (ratio === null) {
        failures.push(
          `[${themeName}] ${label}: invalid color for ${fgToken} (${fgValue}) on ${surfaceLabel}`,
        );
        continue;
      }

      if (ratio < minRatio) {
        failures.push(
          `[${themeName}] ${label}: ${fgToken} (${fgValue}) on ${surfaceLabel} = ${ratio.toFixed(2)}:1 (required >= ${minRatio.toFixed(1)}:1)`,
        );
      }
    }
  }

  return failures;
}

function isInsideDecorativeIcon(line, matchIndex) {
  for (const tagMatch of line.matchAll(SELF_CLOSING_COMPONENT_REGEX)) {
    const start = tagMatch.index;
    const end = start + tagMatch[0].length;
    if (matchIndex >= start && matchIndex < end) {
      const tagText = tagMatch[0];
      if (ICON_SIZE_REGEX.test(tagText) && !TEXT_SIZE_REGEX.test(tagText)) {
        return true;
      }
    }
  }
  return false;
}

function stripLineComments(line, state) {
  let result = '';
  let i = 0;
  while (i < line.length) {
    if (state.inBlockComment) {
      const endIdx = line.indexOf('*/', i);
      if (endIdx === -1) {
        return result;
      }
      state.inBlockComment = false;
      i = endIdx + 2;
      continue;
    }

    if (line[i] === '/' && line[i + 1] === '/') {
      break;
    }

    if (line[i] === '/' && line[i + 1] === '*') {
      state.inBlockComment = true;
      i += 2;
      continue;
    }

    result += line[i];
    i += 1;
  }
  return result;
}

/**
 * Scans a TSX/TS source string for disallowed uncalibrated Tailwind text shades
 * (-200 through -500) and opacity-reduced text-muted-foreground/* classes on
 * non-icon elements.
 */
export function scanSourceText(source, filePath = '<inline>') {
  const violations = [];
  const lines = source.split(/\r?\n/);
  const commentState = { inBlockComment: false };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const rawLine = lines[lineIdx];
    const codeLine = stripLineComments(rawLine, commentState);
    if (!codeLine.trim()) continue;

    for (const pattern of DISALLOWED_TEXT_PATTERNS) {
      pattern.lastIndex = 0;
      for (const match of codeLine.matchAll(pattern)) {
        const matchIndex = match.index ?? 0;
        if (isInsideDecorativeIcon(codeLine, matchIndex)) {
          continue;
        }
        violations.push({
          filePath,
          line: lineIdx + 1,
          column: matchIndex + 1,
          token: match[0],
          lineText: rawLine.trim(),
        });
      }
    }
  }

  return violations;
}

function collectSourceFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      files.push(...collectSourceFiles(fullPath));
    } else if (
      (entry.name.endsWith('.tsx') || entry.name.endsWith('.ts')) &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test.tsx')
    ) {
      files.push(fullPath);
    }
  }
  return files;
}

export function scanComponentsDir(dir = componentsDir) {
  const files = collectSourceFiles(dir);
  const violations = [];
  for (const file of files) {
    const content = readFileSync(file, 'utf-8');
    const relPath = relative(repoRoot, file).replace(/\\/g, '/');
    violations.push(...scanSourceText(content, relPath));
  }
  return { fileCount: files.length, violations };
}

function runCli() {
  const css = stripCssComments(readFileSync(cssPath, 'utf-8'));
  const themes = [
    { name: ':root (light)', tokens: extractThemeTokens(css, ':root') },
    { name: '.dark (dark)', tokens: extractThemeTokens(css, '.dark') },
  ];

  const tokenFailures = themes.flatMap(({ name, tokens }) => evaluateTheme(name, tokens));
  const { fileCount, violations: sourceViolations } = scanComponentsDir(componentsDir);
  const totalChecksPerTheme = TEXT_PAIRS.length + NON_TEXT_PAIRS.length;

  const totalFailures = tokenFailures.length + sourceViolations.length;
  if (totalFailures > 0) {
    console.error(
      `Theme contrast check failed (${totalFailures} failure${totalFailures === 1 ? '' : 's'}):`,
    );
    for (const failure of tokenFailures) {
      console.error(`  ✗ ${failure}`);
    }
    for (const violation of sourceViolations) {
      console.error(
        `  ✗ [source] ${violation.filePath}:${violation.line}:${violation.column}: disallowed low-contrast text utility "${violation.token}"`,
      );
    }
    process.exit(1);
  }

  console.log(
    `✓ Theme contrast check passed (${TEXT_PAIRS.length} text pairs >= ${TEXT_MIN_RATIO}:1 and ${NON_TEXT_PAIRS.length} non-text UI pairs >= ${NON_TEXT_MIN_RATIO}:1 in both :root and .dark; ${totalChecksPerTheme * themes.length} token checks; ${fileCount} component files scanned with 0 violations).`,
  );
  process.exit(0);
}

const isMainModule =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  runCli();
}
