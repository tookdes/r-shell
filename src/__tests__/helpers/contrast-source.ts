import ts from 'typescript';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const colors = 'red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone';
const shade = new RegExp('^!?text-(?:' + colors + ')-(?:200|300|400|500)(?:/[^\\s]+)?!?$');
type Violation = { filePath: string; line: number; column: number; token: string };

// This is a source policy for literal utilities, not an assertion about the
// computed color of arbitrary runtime expressions or user-provided themes.
export function scanSourceText(source: string, filePath = 'inline.tsx') {
  const ast = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, filePath.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.TSX);
  const icons = new Set<string>();
  for (const stmt of ast.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== 'lucide-react') continue;
    const bindings = stmt.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) icons.add(spec.name.text);
    }
  }
  const violations: Violation[] = [];
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      // Ignore ordinary attributes (title, href, aria-label, etc.). Standalone
      // string literals remain checked so class helpers and cn() are covered.
      let current: ts.Node | undefined = node.parent;
      while (current && !ts.isJsxAttribute(current) && !ts.isJsxElement(current) && !ts.isJsxSelfClosingElement(current)) current = current.parent;
      if (current && ts.isJsxAttribute(current)) {
        if (current.name.getText(ast) !== 'className') return;
        const opening = current.parent.parent;
        if (ts.isJsxSelfClosingElement(opening) && ts.isIdentifier(opening.tagName) && icons.has(opening.tagName.text)) return;
      }
      for (const match of node.text.matchAll(/\S+/g)) {
        const parts = match[0].split(':');
        const utility = parts.pop()!;
        const opacity = /^!?text-muted-foreground\/(\d+)!?$/.exec(utility);
        if (!(shade.test(utility) && !parts.includes('dark')) && !(opacity && Number(opacity[1]) < 100)) continue;
        const { line, character } = ast.getLineAndCharacterOfPosition(node.getStart(ast) + 1 + match.index!);
        violations.push({ filePath, line: line + 1, column: character + 1, token: utility });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return violations;
}

export function scanComponentsDir(dir = join(process.cwd(), 'src', 'components')) {
  let fileCount = 0;
  const violations: Violation[] = [];
  function walk(folder: string) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory() && entry.name !== '__tests__') walk(path);
      if (entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        fileCount++;
        violations.push(...scanSourceText(readFileSync(path, 'utf8'), relative(process.cwd(), path)));
      }
    }
  }
  walk(dir);
  return { fileCount, violations };
}
