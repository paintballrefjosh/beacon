import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * i18n audit: user-visible text must go through i18next (`t('key')`), never be typed into JSX.
 * This test parses every `src/**` .tsx file and fails on
 *   - JSX text that contains a letter, and
 *   - string-literal values of attributes people read or hear (`title`, `aria-label`,
 *     `placeholder`, `alt`, `label`).
 * Anything that is deliberately not translatable (a brand name, a unit symbol, a code sample)
 * goes in ALLOWED below with a reason. There is no ESLint i18n plugin in the dependencies,
 * which is why this is a test.
 */

const SRC = join(__dirname, '..', 'src');
const TEXT_ATTRIBUTES = new Set(['title', 'aria-label', 'placeholder', 'alt', 'label']);

/** `relative/path.tsx` -> texts that are allowed to stay literal. */
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  // Protocol names and the IP acronym are the same in every language.
  'panels/output-settings.tsx': ['sACN (E1.31)', 'Art-Net', 'IP'],
  // A shell command the user copies verbatim.
  'screens/setup-screen.tsx': ['beacon-server create-admin --name Admin --pin 1234'],
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.tsx') ? [path] : [];
  });
}

const hasLetter = (text: string): boolean => /\p{L}/u.test(text);

export interface Finding {
  file: string;
  line: number;
  text: string;
}

export function scanSource(file: string, source: string): Finding[] {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const found: Finding[] = [];
  const add = (node: ts.Node, text: string) => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    found.push({ file, line: line + 1, text: text.trim() });
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) {
      const text = node.getText(sourceFile).replace(/\s+/g, ' ').trim();
      if (hasLetter(text)) add(node, text);
    } else if (
      ts.isJsxAttribute(node) &&
      TEXT_ATTRIBUTES.has(node.name.getText(sourceFile)) &&
      node.initializer &&
      ts.isStringLiteral(node.initializer) &&
      hasLetter(node.initializer.text)
    ) {
      add(node, node.initializer.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

describe('i18n scan', () => {
  it('finds literals in JSX text and in text attributes', () => {
    const findings = scanSource(
      'x.tsx',
      `export const X = () => <div title="Hello" aria-label={t('k')} data-x="skip">Plain text {t('a')} <b>·</b></div>;`,
    );
    expect(findings.map((f) => f.text)).toEqual(['Hello', 'Plain text']);
  });

  it('leaves no hard-coded user-visible text in src/**/*.tsx', () => {
    const offenders: string[] = [];
    for (const file of files(SRC)) {
      const name = relative(SRC, file).split('\\').join('/');
      const allowed = ALLOWED[name] ?? [];
      for (const finding of scanSource(file, readFileSync(file, 'utf8'))) {
        if (!allowed.includes(finding.text))
          offenders.push(`${name}:${finding.line} "${finding.text}"`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
