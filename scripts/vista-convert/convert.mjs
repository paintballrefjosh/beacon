// One-off conversion of a Vista show to a new Beacon venue and show, through Beacon's API.
// See README.md. Without --apply it only reads the files and prints what it would create.
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { connect } from './beacon.mjs';
import { layOut } from './layout.mjs';
import { readPatch, readShow } from './vista.mjs';

const { values: args } = parseArgs({
  options: {
    config: { type: 'string' },
    url: { type: 'string', default: 'http://127.0.0.1:8080' },
    apply: { type: 'boolean', default: false },
  },
});
if (!args.config) {
  console.error(
    'usage: node scripts/vista-convert/convert.mjs --config <file> [--url U] [--apply]',
  );
  process.exit(2);
}

const config = JSON.parse(readFileSync(args.config, 'utf8'));
const here = (file) => resolve(dirname(args.config), file);

const show = readShow(readFileSync(here(config.showFile)));
const patch = readPatch(readFileSync(here(config.patchFile), 'utf8'));

const numbers = new Set(patch.map((row) => row.number));
if (numbers.size !== patch.length) throw new Error('the patch export repeats a fixture number');
const missing = patch.filter((row) => !show.fixtureNumbers.includes(row.number));
if (missing.length > 0) {
  throw new Error(`not in the show file: ${missing.map((row) => row.number).join(', ')}`);
}
const unmapped = [...new Set(patch.map((row) => row.type))].filter((type) => !config.types[type]);
if (unmapped.length > 0) throw new Error(`no profile configured for: ${unmapped.join('; ')}`);

const { positions, widthM, depthM, unplaced } = layOut(show.positions, numbers, config.layout);
const groups = show.groups.map((group) => ({
  name: group.name,
  members: group.members.filter((number) => numbers.has(number)),
  dropped: group.members.filter((number) => !numbers.has(number)),
}));

const skipped = show.fixtureNumbers.filter((n) => !numbers.has(n)).sort((a, b) => a - b);
console.log(`Patch: ${patch.length} fixtures of ${Object.keys(config.types).length} types`);
if (skipped.length > 0) console.log(`Left out (not in the patch export): ${skipped.join(', ')}`);
console.log(`Plan: ${widthM} x ${depthM} m; without a position: ${unplaced.join(', ') || 'none'}`);
for (const group of groups) {
  const note = group.dropped.length > 0 ? ` (left out ${group.dropped.join(', ')})` : '';
  console.log(`Group "${group.name}": ${group.members.length} fixtures${note}`);
}
if (!args.apply) {
  console.log('\nDry run: nothing was sent to Beacon. Add --apply to create the venue and show.');
  process.exit(0);
}

const beacon = await connect(args.url, process.env);

const venues = await beacon.get('/venues');
if (venues.some((venue) => venue.name === config.venueName)) {
  throw new Error(`a venue called "${config.venueName}" already exists; rename or delete it first`);
}

// Convert every profile before creating anything, so a bad file or mode name stops here.
const types = new Map();
for (const [type, source] of Object.entries(config.types)) {
  const profile = source.library
    ? (await beacon.get(`/library/fixtures/${encodeURIComponent(source.library)}`)).profile
    : await beacon.importFile(basename(source.file), readFileSync(here(source.file)));
  const mode = profile.modes.find((m) => m.name === source.mode);
  if (!mode) {
    const names = profile.modes.map((m) => m.name).join(', ');
    throw new Error(`${type}: no mode "${source.mode}". The profile has: ${names}`);
  }
  types.set(type, { profile, mode });
}

// Two fixtures on the same addresses would be refused half way through.
const used = new Map();
for (const row of patch) {
  const { footprint } = types.get(row.type).mode;
  for (let address = row.address; address < row.address + footprint; address++) {
    const key = `${row.universe}:${address}`;
    if (address > 512 || used.has(key)) {
      throw new Error(
        `fixture ${row.number} does not fit at ${key} (used by ${used.get(key) ?? '-'})`,
      );
    }
    used.set(key, row.number);
  }
}

const venue = await beacon.command('venue.create', { name: config.venueName });
const created = await beacon.command('show.create', { name: config.showName, venueId: venue.id });
await beacon.command('show.open', { showId: created.id });

for (const entry of types.values()) {
  const added = await beacon.command('profile.add', entry.profile);
  entry.profile = added.profile;
  entry.mode = added.profile.modes.find((m) => m.name === entry.mode.name);
}

const ids = new Map();
for (const row of patch) {
  const { profile, mode } = types.get(row.type);
  const result = await beacon.command('fixture.add', {
    profileId: profile.id,
    modeId: mode.id,
    count: 1,
    startNumber: row.number,
    ...(row.name ? { name: row.name } : {}),
    universe: row.universe,
    startAddress: row.address,
    ...(positions.has(row.number) ? { position: positions.get(row.number) } : {}),
  });
  ids.set(row.number, result.fixtures[0].id);
}

await beacon.command('venue.setPlan', { widthM, depthM });
for (const group of groups) {
  if (group.members.length === 0) continue;
  await beacon.command('group.create', {
    name: group.name,
    fixtureIds: group.members.map((number) => ids.get(number)),
  });
}

console.log(
  `\nCreated venue "${config.venueName}" and show "${config.showName}": ` +
    `${ids.size} fixtures, ${groups.length} groups. The new show is now open.`,
);
