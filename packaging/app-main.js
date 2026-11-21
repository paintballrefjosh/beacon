// Entry point of the packaged server:  node.exe app\main.js [serve | create-admin ...]
// The package layout is  <root>\node.exe, <root>\app\ (this file), <root>\web\, <root>\library\.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
process.env.BEACON_WEB_DIR ??= join(root, 'web');
if (existsSync(join(root, 'library'))) process.env.BEACON_LIBRARY_DIR ??= join(root, 'library');

await import('./dist/main.js');
