import { defaultOutputConfig } from '@beacon/core';
import type { OutputConfig, TlsStatus } from '@beacon/core';
import type { BeaconClient } from '@beacon/client';
import { DEFAULT_PRESET_CATEGORIES, newId } from '@beacon/core';
import type {
  Compliance,
  ComplianceItem,
  LimitActivity,
  CueId,
  CueRecord,
  CuelistId,
  CuelistWithCues,
  FixtureId,
  Group,
  GroupId,
  Limits,
  Preset,
  PresetCategory,
  PresetCategoryId,
  PlaybackState,
  PresetId,
  ProgrammerBuffer,
  Role,
} from '@beacon/core';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { RenderResult } from '@testing-library/react';
import type { ReactElement } from 'react';
import { createQueryClient } from '../src/api/query-client.js';
import { AuthProvider, useAuth } from '../src/api/session.js';
import { ToastProvider } from '../src/ui/toast.js';
import { FakeSocket, makeMe } from './helpers.js';
import { FakeRig } from './rig-helpers.js';
import type { RecordedCall } from './rig-helpers.js';

export function makeGroup(
  number: number,
  name: string,
  fixtureIds: FixtureId[],
  color?: string,
): Group {
  return {
    id: newId<GroupId>(),
    number,
    name,
    members: fixtureIds.map((fixtureId) => ({ fixtureId })),
    ...(color ? { color } : {}),
  };
}

export function makePreset(
  category: PresetCategoryId,
  number: number,
  name: string,
  fixtureValues: Preset['values']['byFixture'] = {},
  scope: Preset['scope'] = 'show',
): Preset {
  return {
    id: newId<PresetId>(),
    number,
    name,
    category,
    scope,
    values: { byFixture: fixtureValues, byProfile: {} },
  };
}

export function makeCue(
  cuelistId: CuelistId,
  number: string,
  fields: Partial<CueRecord> = {},
): CueRecord {
  return {
    id: newId<CueId>(),
    cuelistId,
    number,
    name: '',
    mode: 'blocked',
    values: {},
    effects: [],
    timing: { fadeSec: 2 },
    trigger: { kind: 'go' },
    markEnabled: true,
    ...fields,
  };
}

export function makeCuelist(
  number: number,
  name: string,
  cues: (id: CuelistId) => CueRecord[] = () => [],
  fields: Partial<CuelistWithCues> = {},
): CuelistWithCues {
  const id = newId<CuelistId>();
  return {
    id,
    number,
    name,
    priority: 0,
    intensityMerge: 'HTP',
    unrecordedFixtures: 'release',
    releaseTimeSec: 2,
    wrap: false,
    backFromFirst: 'default',
    masterLevel: 1,
    autoPlay: false,
    macrosOnDirect: false,
    effectSync: 'cuelist',
    ...fields,
    cues: cues(id),
  };
}

type CommandHandler = (input: Record<string, unknown>) => unknown;

/**
 * A scripted server for the programming panels: the rig (fixtures, profiles, history) from
 * {@link FakeRig} plus groups, presets, cuelists and cues, served from in-memory lists. It
 * records every command; a test scripts the answer to a command (or a failure) with `on`.
 */
export class FakeProgram {
  readonly rig = new FakeRig();
  groups: Group[] = [];
  presets: Preset[] = [];
  /** `GET /preset-categories`: the built-in categories unless a test changes them. */
  categories: PresetCategory[] = structuredClone([...DEFAULT_PRESET_CATEGORIES]);
  cuelists: CuelistWithCues[] = [];
  /** `GET /limits`, `GET /compliance` and `POST /limits/preview`. */
  limits: Limits = { rules: [], masters: [] };
  compliance: ComplianceItem[] = [];
  /** `GET /compliance/activity`, all on one page. */
  limitActivity: LimitActivity[] = [];
  approvalsLost: Compliance['approvalsLost'] = [];
  limitPreview = { stored: 0, live: 0, unchecked: 0, fixable: 0 };
  readonly calls: RecordedCall[] = [];
  /** How many times `GET /playback` was fetched (the polling fallback). */
  playbackPolls = 0;
  readonly handlers = new Map<string, CommandHandler>();
  /** The effect library: `GET /effects` (the `effect.*` commands edit it unless scripted). */
  library: { id: string; name: string; effect: Record<string, unknown> }[] = [];
  /** `GET /programmer`; push changes to a panel with `socket.emit('programmer', buffer)`. */
  programmer: ProgrammerBuffer & { effects?: unknown[]; programEffects?: unknown[] } = {
    selection: [],
    stepping: null,
    values: {},
    effects: [],
    mode: 'live',
    highlight: false,
  };
  /** The global tempo `GET /playback` reports (`null`: it sends none; unset: 120 BPM). */
  tempo: { bpm: number; beatPhase: number } | null | undefined = undefined;
  /** `GET /playback`; `null` derives an idle state from the cuelists. */
  playback: PlaybackState | null = null;
  /** `GET /settings/ui` (readable by every role); `null` answers with a failure. */
  settings: Record<string, unknown> | null = null;
  /** Who turned Show Lock on, when `showLocked` is set. */
  lockedBy: { displayName: string; at: string } | null = null;
  /** `GET /status`. */
  showLocked = false;
  /** The Shows panel: `GET /shows` and `/venues`, and the open show in `GET /status`. */
  shows: unknown[] = [];
  venues: unknown[] = [];
  /** `GET /snapshots` (the Shows panel's restore points). */
  snapshots: unknown[] = [];
  currentShowId: string | null = null;
  /** Every `changeCredential` call. */
  readonly credentials: unknown[] = [];
  /** Options of every `importShow` call. */
  readonly imports: unknown[] = [];
  /** `GET /shows/{id}/parts` and `POST /shows/parts`. */
  parts: unknown = null;
  /** `GET /tls`. */
  tls: TlsStatus = { active: false, ownCertificate: false, fingerprint: null, error: null };
  /** The Admin screens' data: `GET /users`, `/tokens`, `/roles/permissions`, `/settings`. */
  users: unknown[] = [];
  tokens: unknown[] = [];
  rolePermissions: unknown = { overrides: {}, defaults: {}, effective: {} };
  adminSettings: Record<string, unknown> = {};
  /** `GET/PUT /outputs`. */
  outputs: OutputConfig = defaultOutputConfig();
  /** `GET /outputs/interfaces` (the Phone remote dialog's LAN addresses). */
  interfaces: unknown[] = [];
  /** `GET /audit`: pages by cursor; every call is recorded in `auditQueries`. */
  auditPages: { entries: unknown[]; nextCursor: string | null }[] = [];
  readonly auditQueries: Record<string, unknown>[] = [];

  on(name: string, handler: CommandHandler): void {
    this.handlers.set(name, handler);
  }

  callsOf(name: string): RecordedCall[] {
    return this.calls.filter((c) => c.name === name);
  }

  private idlePlayback(): PlaybackState {
    return {
      programVersion: 1,
      grandMaster: 1,
      blackout: false,
      tempo: { bpm: 120, beatPhase: 0 },
      cuelists: this.cuelists.map((list) => ({
        cuelistId: list.id,
        number: list.number,
        name: list.name,
        activeCueId: null,
        activeCueNumber: null,
        activeCueName: null,
        nextCueId: list.cues[0]?.id ?? null,
        nextCueNumber: list.cues[0]?.number ?? null,
        progress: 1,
        pendingTriggerSec: null,
        master: list.masterLevel,
        releasing: false,
        paused: false,
        leavingCueId: null,
        leavingFrom: 1,
      })),
    };
  }

  /** `GET /reviews`: the cues of the cuelists that carry a pending `review`. */
  private reviewItems() {
    return this.cuelists.flatMap((list) =>
      list.cues.flatMap((cue) => {
        const review = (cue as { review?: { status: string } }).review;
        return review && review.status === 'pending'
          ? [
              {
                cuelistId: list.id,
                cuelistNumber: list.number,
                cuelistName: list.name,
                cueId: cue.id,
                cueNumber: cue.number,
                cueName: cue.name,
                review,
              },
            ]
          : [];
      }),
    );
  }

  /** What the server does for `cue.approve` / `cue.reject` unless a test scripts it. */
  private review(verdict: 'approve' | 'reject', input: Record<string, unknown>) {
    const list = this.cuelists.find((l) => l.id === input['cuelistId']);
    const ids = new Set(input['cueIds'] as string[]);
    if (!list) return {};
    list.cues = list.cues.flatMap((cue) => {
      if (!ids.has(cue.id)) return [cue];
      const { review, ...rest } = cue as CueRecord & { review?: { previous: CueRecord | null } };
      if (verdict === 'approve') return [rest];
      return review?.previous ? [{ ...review.previous, cuelistId: list.id }] : [];
    });
    return {};
  }

  /** `effect.create` / `update` / `delete` on the library, as the server would. */
  private effectCommand(name: string, input: Record<string, unknown>) {
    if (name === 'effect.create') {
      const entry = {
        id: newId(),
        name: input['name'] as string,
        effect: input['effect'] as Record<string, unknown>,
      };
      this.library.push(entry);
      return structuredClone(entry);
    }
    const entry = this.library.find((e) => e.id === input['effectId']);
    if (name === 'effect.update' && entry) {
      Object.assign(entry, input['patch'] as object);
      return structuredClone(entry);
    }
    if (name === 'effect.delete') this.library = this.library.filter((e) => e !== entry);
    return {};
  }

  /** `programmer.setEffect` / `removeEffect` / `clearEffects` on the programmer buffer. */
  private programmerEffectCommand(name: string, input: Record<string, unknown>) {
    const list = (this.programmer.effects ??= []);
    if (name === 'programmer.setEffect') {
      const effect = input['effect'] as (typeof list)[number];
      const at = list.findIndex((e) => e.id === effect.id);
      if (at >= 0) list[at] = effect;
      else list.push(effect);
      return { effect, mode: this.programmer.mode };
    } else if (name === 'programmer.removeEffect') {
      this.programmer.effects = list.filter((e) => e.id !== input['effectId']);
    } else if (name === 'programmer.clearEffects') {
      this.programmer.effects = [];
    }
    return {};
  }

  private listItem(list: CuelistWithCues, withCues: boolean) {
    const { cues, ...rest } = list;
    return { ...rest, cueCount: cues.length, ...(withCues ? { cues } : {}) };
  }

  readonly client = (): BeaconClient => {
    const base = this.rig.client() as unknown as {
      request: (
        method: string,
        path: string,
        options?: Record<string, unknown>,
      ) => Promise<unknown>;
    };
    const rigClient = this.rig.client() as unknown as Record<string, unknown>;
    const impl = {
      ...rigClient,
      getUiSettings: () =>
        this.settings
          ? Promise.resolve(structuredClone(this.settings))
          : Promise.reject(new Error('unavailable')),
      listShows: () => Promise.resolve(structuredClone(this.shows)),
      getOutputs: () => Promise.resolve(structuredClone(this.outputs)),
      putOutputs: (config: OutputConfig) => {
        this.outputs = config;
        return Promise.resolve(config);
      },
      updateSettings: (patch: Record<string, unknown>) => {
        Object.assign(this.adminSettings, patch);
        return Promise.resolve(this.adminSettings);
      },
      changeCredential: (input: unknown) => {
        this.credentials.push(input);
        return Promise.resolve({});
      },
      tlsStatus: () => Promise.resolve(structuredClone(this.tls)),
      showParts: () => Promise.resolve(structuredClone(this.parts)),
      uploadShowParts: () => Promise.resolve(structuredClone(this.parts)),
      importShow: (_file: Blob, options: unknown) => {
        this.imports.push(options);
        return Promise.resolve({ show: { id: 's-new', name: 'Christmas' }, venueImported: false });
      },
      listVenues: () => Promise.resolve(structuredClone(this.venues)),
      listSnapshots: () => Promise.resolve(structuredClone(this.snapshots)),
      listUsers: () => Promise.resolve(structuredClone(this.users)),
      listTokens: () => Promise.resolve(structuredClone(this.tokens)),
      getRolePermissions: () => Promise.resolve(structuredClone(this.rolePermissions)),
      getSettings: () => Promise.resolve(structuredClone(this.adminSettings)),
      outputInterfaces: () => Promise.resolve(structuredClone(this.interfaces)),
      listAudit: (query: Record<string, unknown> = {}) => {
        this.auditQueries.push(query);
        const index = query['before']
          ? this.auditPages.findIndex(
              (_, i) => this.auditPages[i - 1]?.nextCursor === query['before'],
            )
          : 0;
        return Promise.resolve(
          structuredClone(this.auditPages[Math.max(index, 0)] ?? { entries: [], nextCursor: null }),
        );
      },
      status: () =>
        Promise.resolve({
          showLocked: this.showLocked,
          showLock: {
            locked: this.showLocked,
            by:
              this.showLocked && this.lockedBy
                ? { kind: 'user', id: 'u1', displayName: this.lockedBy.displayName, via: 'ui' }
                : null,
            at: this.showLocked && this.lockedBy ? this.lockedBy.at : null,
          },
          currentShowId: this.currentShowId,
        }),
      request: (method: string, path: string, options?: Record<string, unknown>) => {
        if (method === 'GET') {
          if (path === '/programmer') return Promise.resolve(structuredClone(this.programmer));
          if (path === '/playback') {
            this.playbackPolls++;
            return Promise.resolve(
              structuredClone({
                ...(this.playback ?? this.idlePlayback()),
                ...(this.tempo === undefined ? {} : { tempo: this.tempo ?? undefined }),
              }),
            );
          }
          if (path === '/limits') return Promise.resolve(structuredClone(this.limits));
          if (path === '/compliance/activity') {
            return Promise.resolve({
              entries: structuredClone(this.limitActivity),
              nextCursor: null,
            });
          }
          if (path === '/compliance') {
            return Promise.resolve({
              items: structuredClone(this.compliance),
              approvalsLost: structuredClone(this.approvalsLost),
            });
          }
          if (path === '/effects') return Promise.resolve(structuredClone(this.library));
          if (path === '/reviews') return Promise.resolve({ items: this.reviewItems() });
          if (path === '/groups') return Promise.resolve(structuredClone(this.groups));
          if (path === '/presets') return Promise.resolve(structuredClone(this.presets));
          if (path === '/preset-categories') {
            return Promise.resolve(structuredClone(this.categories));
          }
          if (path === '/cuelists') {
            const withCues = (options?.['query'] as { include?: string } | undefined)?.include;
            return Promise.resolve(
              structuredClone(this.cuelists.map((l) => this.listItem(l, withCues === 'cues'))),
            );
          }
          const one = /^\/cuelists\/([^/]+)$/.exec(path);
          if (one) {
            const list = this.cuelists.find((l) => l.id === decodeURIComponent(one[1] ?? ''));
            return list
              ? Promise.resolve(structuredClone(list))
              : Promise.reject(new Error('no such cuelist'));
          }
        }
        if (method === 'POST' && path === '/limits/preview') {
          return Promise.resolve({ ...this.limitPreview });
        }
        return base.request(method, path, options);
      },
      command: (def: { name: string }, input: Record<string, unknown>) => {
        this.calls.push({ name: def.name, input });
        const handler = this.handlers.get(def.name);
        try {
          if (!handler && def.name.startsWith('effect.'))
            return Promise.resolve(this.effectCommand(def.name, input));
          if (!handler && def.name.startsWith('programmer.') && /Effect/.test(def.name)) {
            return Promise.resolve(this.programmerEffectCommand(def.name, input));
          }
          if (!handler && (def.name === 'cue.approve' || def.name === 'cue.reject')) {
            return Promise.resolve(
              this.review(def.name === 'cue.approve' ? 'approve' : 'reject', input),
            );
          }
          return Promise.resolve(handler ? handler(input) : {});
        } catch (error) {
          return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
      },
    };
    return impl as unknown as BeaconClient;
  };
}

function Gate({ children }: { children: ReactElement }) {
  const auth = useAuth();
  return auth.state.status === 'authenticated' ? children : null;
}

/** Render `ui` as a signed-in user of `role` against a FakeProgram (default: admin). */
export function renderProgram(
  ui: ReactElement,
  options: {
    program: FakeProgram;
    role?: Role;
    layoutLocked?: boolean;
    without?: string[];
    /** The app's own cache settings instead of the quick test ones. */
    queryClient?: QueryClient;
  },
): RenderResult & { queryClient: QueryClient; socket: FakeSocket } {
  const role = options.role ?? 'admin';
  const client = options.program.client();
  const base = makeMe(role, role === 'admin' ? 'Admin' : `${role}-user`);
  const me = {
    ...base,
    actor: {
      ...base.actor,
      permissions: base.actor.permissions.filter((p) => !(options.without ?? []).includes(p)),
    },
    ...(options.layoutLocked ? { layoutLocked: true } : {}),
  };
  (client as unknown as { me: () => Promise<unknown> }).me = () => Promise.resolve(me);
  const queryClient =
    options.queryClient ??
    createQueryClient({ queries: { retry: false, gcTime: 0 }, mutations: { retry: false } });
  const socket = new FakeSocket();
  const result = render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <AuthProvider client={client} createSocket={() => socket.asSocket()}>
          <Gate>{ui}</Gate>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return Object.assign(result, { queryClient, socket });
}
