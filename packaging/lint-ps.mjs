// A small static check for the Windows scripts, for machines without PowerShell:
//   node packaging/lint-ps.mjs
// It is NOT a PowerShell parser. It checks what has gone wrong before and can be checked
// cheaply: ASCII only, balanced brackets and quotes, syntax newer than Windows PowerShell 5.1,
// and calls to functions that are not defined in the same file or on the known-cmdlet list.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'windows');

// Cmdlets and commands the scripts use (all present in Windows PowerShell 5.1).
const KNOWN = new Set(
  `Add-Content Add-Type Copy-Item Get-ChildItem Get-Content Get-Date Get-Item Get-ItemProperty Get-Process
   Join-Path Measure-Object Move-Item New-Item New-ItemProperty New-Object Out-Null Read-Host
   Remove-Item Remove-ItemProperty Resolve-Path Set-Content Set-ItemProperty Set-Location
   Set-StrictMode Split-Path Start-Process Start-Sleep Stop-Process Test-Path Unblock-File
   Where-Object ForEach-Object Write-Host ConvertFrom-Json`
    .split(/\s+/)
    .filter(Boolean),
);
const FORBIDDEN = [
  [/\?\?/, 'null-coalescing ?? (PowerShell 7)'],
  [/\?\./, 'null-conditional ?. (PowerShell 7)'],
  [/&&|\|\|/, 'pipeline chain && or || (PowerShell 7)'],
  [/-Parallel\b/, 'ForEach-Object -Parallel (PowerShell 7)'],
  [/\$Is(Windows|Linux|MacOS)\b/, '$IsWindows and friends (PowerShell 6+)'],
  [/-AsHashtable\b/, 'ConvertFrom-Json -AsHashtable (PowerShell 6+)'],
  [/-AsByteStream\b/, '-AsByteStream (PowerShell 6+)'],
  [/\bGet-Content\b[^\n]*\s-Encoding\s+(utf8NoBOM|utf8BOM|Oem)\b/i, 'PowerShell 7 encoding name'],
  [/\s\?\s[^\n]*\s:\s/, 'possible ternary operator (PowerShell 7)'],
];

let problems = 0;
const report = (file, line, message) => {
  problems++;
  console.log(`${file}:${line}: ${message}`);
};

for (const file of readdirSync(dir)
  .filter((f) => f.endsWith('.ps1'))
  .sort()) {
  const text = readFileSync(join(dir, file), 'utf8');
  const lines = text.split(/\r?\n/);
  lines.forEach((l, i) => {
    // eslint-disable-next-line no-control-regex
    if (/[^\x00-\x7f]/.test(l))
      report(file, i + 1, 'non-ASCII character (PowerShell 5.1 reads BOM-less files as ANSI)');
  });

  // Strip block comments, line comments and single-quoted strings, keeping line structure.
  let code = '';
  let i = 0;
  let line = 1;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '<' && next === '#') {
      const end = text.indexOf('#>', i + 2);
      if (end < 0) {
        report(file, line, 'unterminated block comment');
        break;
      }
      const chunk = text.slice(i, end + 2);
      line += (chunk.match(/\n/g) ?? []).length;
      code += chunk.replace(/[^\n]/g, ' ');
      i = end + 2;
    } else if (c === '#') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === "'") {
      let j = i + 1;
      for (;;) {
        if (j >= text.length || text[j] === '\n') {
          report(file, line, 'unterminated single-quoted string');
          break;
        }
        if (text[j] === "'" && text[j + 1] === "'") j += 2;
        else if (text[j] === "'") break;
        else j++;
      }
      code += "''";
      i = j + 1;
    } else if (c === '"') {
      report(file, line, 'double-quoted string (this codebase uses single quotes only)');
      i++;
    } else {
      if (c === '\n') line++;
      code += c;
      i++;
    }
  }

  const stack = [];
  const pairs = { ')': '(', '}': '{', ']': '[' };
  let ln = 1;
  for (const ch of code) {
    if (ch === '\n') ln++;
    else if ('({['.includes(ch)) stack.push([ch, ln]);
    else if (pairs[ch]) {
      const top = stack.pop();
      if (!top || top[0] !== pairs[ch]) report(file, ln, `unbalanced "${ch}"`);
    }
  }
  for (const [ch, at] of stack) report(file, at, `unclosed "${ch}"`);

  code.split('\n').forEach((l, idx) => {
    for (const [re, message] of FORBIDDEN) if (re.test(l)) report(file, idx + 1, message);
  });

  const defined = new Set([...code.matchAll(/^\s*function\s+([A-Za-z][\w-]*)/gm)].map((m) => m[1]));
  const called = new Map();
  for (const m of code.matchAll(/(?<![\w$.:'-])([A-Z][a-z]+-[A-Z][A-Za-z]+)\b/g)) {
    if (!called.has(m[1])) called.set(m[1], code.slice(0, m.index).split('\n').length);
  }
  for (const [name, at] of called) {
    if (!defined.has(name) && !KNOWN.has(name))
      report(file, at, `unknown command ${name} (not defined here, not on the known list)`);
  }
  for (const name of defined) {
    if (
      !new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(
        code.replace(new RegExp(`function\\s+${name}`), ''),
      )
    ) {
      report(file, 1, `function ${name} is never used`);
    }
  }
  console.log(`${file}: ${lines.length} lines, ${defined.size} functions checked`);
}

if (problems > 0) {
  console.log(`${problems} problem(s)`);
  process.exit(1);
}
console.log('PowerShell static checks passed');
