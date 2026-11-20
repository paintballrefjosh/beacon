import type { BeaconClient } from '@beacon/client';
import { BeaconError, newId } from '@beacon/core';
import type {
  PcoImportSummary,
  PcoPlanItem,
  PcoPlanSummary,
  PcoServiceType,
  PcoStatus,
  PcoSyncDiff,
  Role,
  TimecodeSourceStatus,
} from '@beacon/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { RenderResult } from '@testing-library/react';
import type { ReactElement } from 'react';
import { AuthProvider, useAuth } from '../src/api/session.js';
import { ToastProvider } from '../src/ui/toast.js';
import { FakeSocket, makeMe } from './helpers.js';
import { FakeM7 } from './m7-helpers.js';
import { makeCuelist } from './program-helpers.js';

export const PCO_SECRET = 'pco-secret-do-not-leak-0123456789';

export function makeItem(
  fields: Partial<PcoPlanItem> & { id: string; title: string },
): PcoPlanItem {
  return {
    sequence: 1,
    type: 'item',
    length: 0,
    description: '',
    servicePosition: 'during',
    notes: [],
    ...fields,
  };
}

/** The 12-item Sunday plan of the server's M8 exit test, in the shape the REST route returns. */
export function sundayItems(): PcoPlanItem[] {
  return [
    makeItem({
      id: '9001',
      title: 'Pre-Service Countdown',
      type: 'media',
      sequence: 1,
      length: 300,
      servicePosition: 'pre',
      description: '5 minute countdown video',
      notes: [{ category: 'Lighting', text: 'House to half, stage warm wash' }],
    }),
    makeItem({ id: '9002', title: 'Welcome', type: 'header', sequence: 2 }),
    makeItem({
      id: '9003',
      title: 'Welcome & Announcements',
      sequence: 3,
      length: 180,
      description: 'Pastor Dave',
      notes: [{ category: 'Audio', text: 'Lapel mic' }],
    }),
    makeItem({ id: '9004', title: 'Worship', type: 'header', sequence: 4 }),
    makeItem({
      id: '9005',
      title: 'Amazing Grace',
      type: 'song',
      sequence: 5,
      length: 270,
      songKey: 'G',
      notes: [
        { category: 'Lighting', text: 'Slow build to bridge' },
        { category: 'Audio', text: 'Acoustic intro' },
      ],
    }),
    makeItem({
      id: '9006',
      title: 'Great Are You Lord',
      type: 'song',
      sequence: 6,
      length: 300,
      songKey: 'D',
    }),
    makeItem({
      id: '9007',
      title: 'Opening Prayer',
      sequence: 7,
      length: 120,
      description: 'Prayer, low wash',
      notes: [{ category: 'Lighting', text: 'Dim to 30%' }],
    }),
    makeItem({ id: '9008', title: 'Message', type: 'header', sequence: 8 }),
    makeItem({
      id: '9009',
      title: 'Sermon: Hope in Advent',
      sequence: 9,
      length: 1800,
      description: 'Pastor Dave',
    }),
    makeItem({ id: '9010', title: 'Sermon Video', type: 'media', sequence: 10, length: 240 }),
    makeItem({
      id: '9011',
      title: 'Closing Song',
      type: 'song',
      sequence: 11,
      length: 240,
      songKey: 'A',
    }),
    makeItem({
      id: '9012',
      title: 'Post-Service Playlist',
      type: 'media',
      sequence: 12,
      servicePosition: 'post',
      length: 600,
    }),
  ];
}

export function sundayPlan(): PcoPlanSummary {
  return {
    id: '5001',
    title: 'Advent 1',
    seriesTitle: 'Hope',
    date: '2026-11-29T10:00:00Z',
    datesText: 'November 29, 2026',
    itemsCount: 12,
    totalLengthSec: 3510,
  };
}

export const INTERNAL_SOURCE: TimecodeSourceStatus = {
  id: 'internal',
  kind: 'internal',
  name: 'Internal generator',
  running: false,
  timecode: null,
  frames: null,
  rate: null,
  direction: null,
  lastAt: null,
};

/**
 * A scripted server for the M8 web panels: the control-surface and program fakes of the M7
 * helpers plus Planning Center (status, service types, plans, items, the `pco.*` commands) and
 * timecode (`GET /timecode`, the internal generator commands).
 */
export class FakeM8 extends FakeM7 {
  pcoStatus: PcoStatus = { configured: false, appId: null, lastTest: null };
  serviceTypes: PcoServiceType[] = [{ id: '1001', name: 'Sunday Morning', frequency: 'Weekly' }];
  plans: Record<string, PcoPlanSummary[]> = { '1001': [sundayPlan()] };
  items: Record<string, PcoPlanItem[]> = { '5001': sundayItems() };
  /** Reads fail with this while set (a revoked token, a rate limit). */
  readError: Error | null = null;
  /** The next `pco.configure` / `pco.test` result. */
  nextTest: NonNullable<PcoStatus['lastTest']> = {
    at: '2026-11-20T10:00:00.000Z',
    ok: true,
    message: 'Connected to Grace Community Church',
    organization: 'Grace Community Church',
  };
  syncDiff: PcoSyncDiff | null = null;
  timecode: TimecodeSourceStatus[] = [{ ...INTERNAL_SOURCE }];
  readonly reads: string[] = [];

  constructor() {
    super();
    this.on('pco.configure', (input) => {
      this.pcoStatus = {
        configured: true,
        appId: input['appId'] as string,
        lastTest: this.nextTest,
      };
      return structuredClone(this.pcoStatus);
    });
    this.on('pco.test', () => {
      this.pcoStatus = { ...this.pcoStatus, lastTest: this.nextTest };
      return structuredClone(this.pcoStatus);
    });
    this.on('pco.disconnect', () => {
      this.pcoStatus = { configured: false, appId: null, lastTest: null };
      return structuredClone(this.pcoStatus);
    });
    this.on('pco.importPlan', (input) => {
      const target = input['target'] as { cuelistId?: string; newCuelist?: { name: string } };
      const list = target.newCuelist
        ? makeCuelist(this.program.cuelists.length + 1, target.newCuelist.name)
        : this.program.cuelists.find((l) => l.id === target.cuelistId);
      if (!list) throw BeaconError.notFound('Cuelist not found');
      if (target.newCuelist) this.program.cuelists.push(list);
      const summary: PcoImportSummary = {
        cuelist: {
          id: list.id,
          number: list.number,
          name: list.name,
          created: target.newCuelist !== undefined,
          linked: true,
        },
        plan: { id: '5001', title: 'Advent 1', date: '2026-11-29T10:00:00Z' },
        cues: [],
        counts: { created: 12, items: 12, skippedHeaders: 0, skippedPrePost: 0 },
      };
      return summary;
    });
    this.on('pco.syncPlan', (input) => {
      if (!this.syncDiff) throw new Error('no scripted diff');
      return { ...structuredClone(this.syncDiff), dryRun: input['dryRun'] === true };
    });
    const generator = () => this.timecode.find((s) => s.id === 'internal') as TimecodeSourceStatus;
    this.on('timecode.internal.start', (input) => {
      const s = generator();
      s.running = true;
      s.rate = (input['rate'] as TimecodeSourceStatus['rate']) ?? s.rate ?? 30;
      if (typeof input['frame'] === 'string') s.timecode = input['frame'];
      s.timecode ??= '00:00:00:00';
      s.frames ??= 0;
      return structuredClone(s);
    });
    this.on('timecode.internal.stop', () => {
      generator().running = false;
      return structuredClone(generator());
    });
    this.on('timecode.internal.locate', (input) => {
      generator().timecode = input['frame'] as string;
      return structuredClone(generator());
    });
  }

  /** The client the M8 panels run against. */
  readonly m8Client = (): BeaconClient => {
    const base = this.client() as unknown as Record<string, unknown>;
    const reading = <T,>(label: string, value: () => T) => {
      this.reads.push(label);
      return this.readError
        ? Promise.reject(this.readError)
        : Promise.resolve(structuredClone(value()));
    };
    return {
      ...base,
      pcoStatus: () => Promise.resolve(structuredClone(this.pcoStatus)),
      pcoServiceTypes: () => reading('service-types', () => this.serviceTypes),
      pcoPlans: (id: string, options: { future?: boolean } = {}) =>
        reading(
          `plans:${id}:${options.future === false ? 'past' : 'future'}`,
          () => this.plans[id] ?? [],
        ),
      pcoPlanItems: (_serviceTypeId: string, planId: string) =>
        reading(`items:${planId}`, () => this.items[planId] ?? []),
      timecodeSources: () => Promise.resolve(structuredClone(this.timecode)),
    } as unknown as BeaconClient;
  };
}

function Gate({ children }: { children: ReactElement }) {
  const auth = useAuth();
  return auth.state.status === 'authenticated' ? children : null;
}

/** Render `ui` as a signed-in user of `role` (default Admin) against a FakeM8. */
export function renderM8(
  ui: ReactElement,
  options: { fake: FakeM8; role?: Role },
): RenderResult & { queryClient: QueryClient; socket: FakeSocket } {
  const client = options.fake.m8Client();
  const role = options.role ?? 'admin';
  const me = makeMe(role, role === 'admin' ? 'Admin' : `${role}-user`);
  (client as unknown as { me: () => Promise<unknown> }).me = () => Promise.resolve(me);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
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

/** An id for places a test needs a throwaway one. */
export const someId = (): string => newId();
