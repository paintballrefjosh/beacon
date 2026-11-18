import { BeaconError } from '@beacon/core';

// MCP prompts (SPEC §11.3): ready-made starting points a user can pick in their MCP client.
// Each one tells the model how to use Beacon's tools safely for a common job.

export interface PromptArgument {
  name: string;
  title?: string;
  description: string;
  required: boolean;
}

export interface McpPrompt {
  name: string;
  title: string;
  description: string;
  arguments: PromptArgument[];
  build(args: Record<string, string | undefined>): {
    description: string;
    messages: { role: 'user'; content: { type: 'text'; text: string } }[];
  };
}

function user(text: string): { role: 'user'; content: { type: 'text'; text: string } } {
  return { role: 'user', content: { type: 'text', text } };
}

function required(args: Record<string, string | undefined>, name: string): string {
  const value = args[name]?.trim();
  if (!value) throw BeaconError.validation(`The "${name}" argument is required`);
  return value;
}

const SAFETY =
  'Work blind: build looks with create_look (your programmer is blind, so nothing changes on stage) and store them with record_cue, which marks the cues "pending review" for a person to approve. Do not run go/back/jump/release or touch live output unless the user asked. If a call fails with SHOW_LOCKED, stop and tell the user.';

const buildLookForSong: McpPrompt = {
  name: 'build-look-for-song',
  title: 'Build a look for a song',
  description: 'Design and record lighting cues for one song, in blind, for the user to review.',
  arguments: [
    { name: 'song', description: 'The song title (and artist, if useful).', required: true },
    {
      name: 'mood',
      description: 'The feel of the song: e.g. reverent, joyful, building, intimate.',
      required: false,
    },
    {
      name: 'key_moments',
      description:
        'Moments that need a change: e.g. "soft intro, big chorus at 1:10, quiet bridge".',
      required: false,
    },
  ],
  build(args) {
    const song = required(args, 'song');
    const mood = args['mood']?.trim();
    const moments = args['key_moments']?.trim();
    return {
      description: `Lighting for "${song}"`,
      messages: [
        user(
          `Build lighting cues in Beacon for the song "${song}".${mood ? ` Mood: ${mood}.` : ''}${moments ? ` Key moments: ${moments}.` : ''}

Steps:
1. Call describe_rig to learn the fixtures, groups, presets and where things are on stage. Use list_cuelists to see what exists; put the cues in a cuelist named after the song (or ask which cuelist to use).
2. Plan the look for each part of the song (intro, verse, chorus, bridge, ending) as a short list: which groups, what colour, what intensity. Prefer the rig's groups and presets; warm, low-saturation colours for intimate moments, saturated and brighter for climaxes.
3. For each part: call create_look, read the preview text it returns, adjust if needed, then record_cue with a clear name (e.g. "${song} - Chorus") and sensible fade times (slow fades for gentle moments, quick for hits).
4. Verify with get_cue_state for each cue.
5. Finish with a short summary: the cues you recorded (number, name, what it does) and that they are pending review. Ask the user to review them in Beacon.

${SAFETY}`,
        ),
      ],
    };
  },
};

const serviceCuelistFromOrder: McpPrompt = {
  name: 'service-cuelist-from-order',
  title: 'Create a service cuelist from the order of service',
  description:
    'Turn an order of service into a cuelist with one placeholder look per element, in blind.',
  arguments: [
    {
      name: 'order',
      description:
        'The order of service, one item per line (e.g. "Welcome, Worship set, Announcements, Sermon, Closing song").',
      required: true,
    },
    {
      name: 'cuelist_name',
      description: 'Name for the cuelist. Default: "Service".',
      required: false,
    },
  ],
  build(args) {
    const order = required(args, 'order');
    const name = args['cuelist_name']?.trim() || 'Service';
    return {
      description: `Service cuelist "${name}"`,
      messages: [
        user(
          `Create a service cuelist named "${name}" in Beacon from this order of service:

${order}

Steps:
1. Call describe_rig and list_cuelists. Check whether a cuelist named "${name}" exists; if it does, ask before adding to it.
2. Give every item its own cue, numbered in order (1, 2, 3, ... leave gaps of 1 so cues can be inserted later), named after the item.
3. For each item choose a fitting look: e.g. a bright, warm general wash for welcome and announcements; richer colour and more contrast for worship songs; a calm, focused look on the speaker position for the sermon; a gentle close. Use the rig's groups and presets (a "Pulpit"/"Speaker" position preset for the sermon if one exists).
4. Build each look with create_look and store it with record_cue ("createCuelist": true for the first one). Use "follow"-free manual cues (the operator presses GO) unless the user asked otherwise.
5. Check the whole list with get_cuelist and summarise: cue number, name and one line about the look. Remind the user that every cue is pending review and that nothing was played.

${SAFETY}`,
        ),
      ],
    };
  },
};

const diagnoseFixtures: McpPrompt = {
  name: 'diagnose-fixtures',
  title: 'Diagnose fixture problems',
  description: 'Look for likely causes when fixtures are not behaving, without changing anything.',
  arguments: [
    {
      name: 'symptom',
      description:
        'What is wrong, e.g. "the front wash does not turn on" or "fixture 204 is the wrong colour".',
      required: false,
    },
  ],
  build(args) {
    const symptom = args['symptom']?.trim();
    return {
      description: 'Fixture diagnosis',
      messages: [
        user(
          `Help diagnose lighting fixture problems in Beacon.${symptom ? ` The reported problem: ${symptom}.` : ''}

Investigate read-only:
1. describe_rig: look for fixtures that are unpatched, share DMX addresses, have no position, are in no group, or use an unexpected mode. find_fixtures can narrow things down.
2. get_live_state: is Show Lock on, is blackout on, is the Grand Master down, is the cuelist that should light them playing, are those fixtures lit at all?
3. get_cuelist / get_cue_state for the relevant cue: does the cue actually set those fixtures (and is a tracking cue inheriting something unexpected)?
4. rdm_status for device errors and lamp hours (it may report that RDM is not available yet).
5. Report likely causes in order of probability, with what you saw as evidence, and what a person should check at the fixture (DMX address, mode, cabling, universe).

Do NOT change anything: no recording, no playback, no programmer changes. This is an investigation only.`,
        ),
      ],
    };
  },
};

export const PROMPTS: readonly McpPrompt[] = [
  buildLookForSong,
  serviceCuelistFromOrder,
  diagnoseFixtures,
];

export function findPrompt(name: string): McpPrompt {
  const prompt = PROMPTS.find((p) => p.name === name);
  if (!prompt) throw BeaconError.notFound(`Unknown prompt "${name}"`);
  return prompt;
}
