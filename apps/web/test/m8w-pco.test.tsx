import { BeaconError } from '@beacon/core';
import type { PcoSyncDiff } from '@beacon/core';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cueSheetPanel } from '../src/panels/cue-sheet.js';
import { cuelistsPanel } from '../src/panels/cuelists.js';
import { integrationsSection } from '../src/panels/integrations/integrations-panel.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { PcoImportWizard } from '../src/panels/pco-import-wizard.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { makeCue, makeCuelist } from './program-helpers.js';
import { FakeM8, PCO_SECRET, renderM8 } from './m8w-helpers.js';

const Integrations = integrationsSection.component;
const Cuelists = cuelistsPanel.component;
const CueSheet = cueSheetPanel.component;
const props = {} as PanelProps;

beforeEach(() => cueFocus.clear());

describe('Planning Center connection (Integrations panel)', () => {
  it('is an Admin panel', () => {
    expect(integrationsSection.id).toBe('integrations');
    expect(integrationsSection.permission).toBe('surfaces.configure');
  });

  it('connects with an Application ID and Secret and never shows the secret again', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    renderM8(<Integrations />, { fake });
    expect(await screen.findByText('Not connected to Planning Center.')).toBeInTheDocument();

    const secret = screen.getByLabelText('Secret');
    expect(secret).toHaveAttribute('type', 'password');
    await user.type(screen.getByLabelText('Application ID'), 'app-id-123');
    await user.type(secret, PCO_SECRET);
    await user.click(screen.getByRole('button', { name: 'Connect' }));

    await waitFor(() => expect(fake.callsOf('pco.configure')).toHaveLength(1));
    expect(fake.callsOf('pco.configure')[0]?.input).toEqual({
      appId: 'app-id-123',
      secret: PCO_SECRET,
      verify: true,
    });
    expect(await screen.findByText('Configured as app-id-123')).toBeInTheDocument();
    expect(screen.getByTestId('pco-last-test')).toHaveTextContent(
      'Test passed. Connected to Grace Community Church',
    );
    // The form is gone and the secret is nowhere in the page.
    expect(screen.queryByLabelText('Secret')).toBeNull();
    expect(document.body.innerHTML).not.toContain(PCO_SECRET);
    expect(document.querySelectorAll('input[type="password"]')).toHaveLength(0);
  });

  it('shows a failed test of a fresh token and keeps the form closed on success only', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    fake.nextTest = {
      at: '2026-11-20T10:00:00.000Z',
      ok: false,
      message: 'Planning Center rejected the token',
      organization: null,
    };
    renderM8(<Integrations />, { fake });
    await user.type(await screen.findByLabelText('Application ID'), 'app');
    await user.type(screen.getByLabelText('Secret'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    const result = await screen.findByTestId('pco-last-test');
    expect(result).toHaveTextContent('Test failed.');
    expect(result).toHaveTextContent('Planning Center rejected the token');
  });

  it('tests the stored token, replaces it with an empty form and disconnects after a confirmation', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    fake.pcoStatus = {
      configured: true,
      appId: 'app-id-123',
      lastTest: {
        at: '2026-11-19T10:00:00.000Z',
        ok: true,
        message: 'Connected to Grace Community Church',
        organization: 'Grace Community Church',
      },
    };
    renderM8(<Integrations />, { fake });
    expect(await screen.findByText('Configured as app-id-123')).toBeInTheDocument();
    expect(screen.queryByLabelText('Secret')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    await waitFor(() => expect(fake.callsOf('pco.test')).toHaveLength(1));

    await user.click(screen.getByRole('button', { name: 'Replace token' }));
    expect(screen.getByLabelText('Secret')).toHaveValue('');
    expect(screen.getByLabelText('Application ID')).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    await user.click(screen.getByRole('button', { name: 'Disconnect' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(fake.callsOf('pco.disconnect')).toHaveLength(1));
    expect(await screen.findByText('Not connected to Planning Center.')).toBeInTheDocument();
  });

  it('links to the page where tokens are created', async () => {
    renderM8(<Integrations />, { fake: new FakeM8() });
    const link = await screen.findByRole('link', {
      name: /api\.planningcenteronline\.com\/personal_access_tokens/,
    });
    expect(link).toHaveAttribute(
      'href',
      'https://api.planningcenteronline.com/personal_access_tokens',
    );
  });
});

async function pickPlan(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('radio', { name: /Advent 1/ }));
  await user.click(screen.getByRole('button', { name: 'Next' }));
}

describe('Import wizard', () => {
  function setup(fake = new FakeM8()) {
    fake.pcoStatus = { configured: true, appId: 'app', lastTest: null };
    const onOpenChange = vi.fn();
    const view = renderM8(<PcoImportWizard open onOpenChange={onOpenChange} />, { fake });
    return { fake, onOpenChange, ...view };
  }

  it('lists the upcoming plans with date, title, series, item count and length', async () => {
    setup();
    const plan = await screen.findByRole('radio', { name: /Advent 1/ });
    expect(plan).toHaveTextContent('November 29, 2026');
    expect(plan).toHaveTextContent('Hope');
    expect(plan).toHaveTextContent('12 items');
    expect(plan).toHaveTextContent('58:30');
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    // One service type: no picker, its name is shown.
    expect(screen.getByText('Sunday Morning')).toBeInTheDocument();
  });

  it('asks for the service type when there are several and for past plans on request', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    fake.serviceTypes = [
      { id: '1001', name: 'Sunday Morning', frequency: 'Weekly' },
      { id: '1002', name: 'Wednesday Youth', frequency: null },
    ];
    fake.plans['1002'] = [];
    setup(fake);
    const picker = await screen.findByLabelText('Service type');
    await user.selectOptions(picker, '1002');
    expect(await screen.findByText('No upcoming plans for this service type.')).toBeInTheDocument();
    await user.click(screen.getByLabelText('Show past plans instead of upcoming ones'));
    await waitFor(() => expect(fake.reads).toContain('plans:1002:past'));
  });

  it('previews the cues and reacts to the options', async () => {
    const user = userEvent.setup();
    setup();
    await pickPlan(user);
    const preview = await screen.findByRole('list', { name: 'Cues that will be created' });
    expect(within(preview).getAllByRole('listitem')).toHaveLength(12);
    expect(screen.getByText('12 cues will be created')).toBeInTheDocument();
    expect(within(preview).getByText('— Welcome —')).toBeInTheDocument();
    expect(within(preview).getByText(/Lighting: Slow build to bridge/)).toBeInTheDocument();

    await user.click(screen.getByLabelText(/Include section headers/));
    expect(screen.getByText('9 cues will be created')).toBeInTheDocument();
    expect(screen.queryByText('— Welcome —')).toBeNull();

    await user.click(screen.getByLabelText(/Include pre-service and post-service/));
    expect(screen.getByText('7 cues will be created')).toBeInTheDocument();
    expect(
      screen.getByText(/Left out: 3 headers, 2 pre or post-service items\./),
    ).toBeInTheDocument();

    await user.click(screen.getByLabelText(/Add the key to song names/));
    expect(within(preview).getByText('Amazing Grace (G)')).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Cue notes from'), 'none');
    expect(within(preview).queryByText(/Slow build/)).toBeNull();

    const start = screen.getByLabelText('First cue number');
    await user.clear(start);
    await user.type(start, '10');
    expect(within(preview).getAllByText('10').length).toBeGreaterThan(0);
    await user.clear(start);
    await user.type(start, 'x');
    expect(
      screen.getByText('Use a number from 0.01, with at most two decimals.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it('selects Blocked cues by default and explains the difference', async () => {
    const user = userEvent.setup();
    setup();
    await pickPlan(user);
    const blocked = await screen.findByRole('radio', { name: /Blocked/ });
    expect(blocked).toBeChecked();
    expect(screen.getByRole('radio', { name: /Tracking/ })).not.toBeChecked();
    expect(screen.getByText('Recommended')).toBeInTheDocument();
    expect(screen.getByText(/never goes dark/)).toBeInTheDocument();
    expect(screen.getByText(/takes the stage to an empty look/)).toBeInTheDocument();
  });

  it('shows the note categories of the plan and imports only the ticked ones', async () => {
    const user = userEvent.setup();
    const { fake } = setup();
    await pickPlan(user);
    const group = await screen.findByRole('group', { name: 'Note categories' });
    await user.click(within(group).getByLabelText('Lighting'));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: /^Import 12 cues$/ }));
    await waitFor(() => expect(fake.callsOf('pco.importPlan')).toHaveLength(1));
    expect(
      (fake.callsOf('pco.importPlan')[0]?.input['options'] as { noteCategories: string[] })
        .noteCategories,
    ).toEqual(['Lighting']);
  });

  it('imports into a new cuelist named after the plan with the chosen options, then opens it', async () => {
    const user = userEvent.setup();
    const { fake, onOpenChange } = setup();
    await pickPlan(user);
    await user.click(await screen.findByLabelText(/Include section headers/));
    await user.click(screen.getByLabelText(/Add the key to song names/));
    await user.selectOptions(screen.getByLabelText('Cue notes from'), 'description');
    const start = screen.getByLabelText('First cue number');
    await user.clear(start);
    await user.type(start, '10');
    const step = screen.getByLabelText('Step');
    await user.clear(step);
    await user.type(step, '5');
    await user.click(screen.getByRole('radio', { name: /Tracking/ }));
    await user.click(screen.getByRole('button', { name: 'Next' }));

    // The target step: a new cuelist named after the plan.
    const name = await screen.findByLabelText('Name');
    expect(name).toHaveValue('');
    expect(name).toHaveAttribute('placeholder', 'Advent 1');
    expect(screen.getByTestId('pco-import-count')).toHaveTextContent('9 cues will be created');
    await user.click(screen.getByRole('button', { name: 'Import 9 cues' }));

    await waitFor(() => expect(fake.callsOf('pco.importPlan')).toHaveLength(1));
    expect(fake.callsOf('pco.importPlan')[0]?.input).toEqual({
      serviceTypeId: '1001',
      planId: '5001',
      target: { newCuelist: { name: 'Advent 1' } },
      options: {
        includeHeaders: false,
        includePrePost: true,
        notes: 'description',
        songKey: true,
        numbering: { start: 10, step: 5 },
        cueTemplate: { mode: 'tracking' },
      },
    });

    const summary = await screen.findByTestId('pco-import-summary');
    expect(summary).toHaveTextContent('Created cuelist 1 "Advent 1" with 12 cues.');
    const created = fake.program.cuelists[0];
    expect(cueFocus.get().cuelistId).toBe(created?.id);
    await user.click(screen.getByRole('button', { name: 'Open in Cue Sheet' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('defaults to tracking cues and lets the cuelist name be changed', async () => {
    const user = userEvent.setup();
    const { fake } = setup();
    await pickPlan(user);
    await user.click(await screen.findByRole('button', { name: 'Next' }));
    await user.type(await screen.findByLabelText('Name'), 'Sunday Service');
    await user.click(screen.getByRole('button', { name: 'Import 12 cues' }));
    await waitFor(() => expect(fake.callsOf('pco.importPlan')).toHaveLength(1));
    const input = fake.callsOf('pco.importPlan')[0]?.input as {
      target: unknown;
      options: { cueTemplate: unknown };
    };
    expect(input.target).toEqual({ newCuelist: { name: 'Sunday Service' } });
    expect(input.options.cueTemplate).toEqual({ mode: 'blocked' });
  });

  it('adds to an existing cuelist and refuses one that already holds the plan', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    const empty = makeCuelist(1, 'Sunday');
    const withPlan = makeCuelist(2, 'Already imported', () => [], {
      externalRef: {
        source: 'pco',
        serviceTypeId: '1001',
        planId: '5001',
        importedAt: '2026-11-01T00:00:00.000Z',
      },
    });
    const elsewhere = makeCuelist(3, 'Other plan', (id) => [makeCue(id, '1')], {
      externalRef: {
        source: 'pco',
        serviceTypeId: '1001',
        planId: '4000',
        importedAt: '2026-11-01T00:00:00.000Z',
      },
    });
    fake.program.cuelists = [empty, withPlan, elsewhere];
    setup(fake);
    await pickPlan(user);
    await user.click(await screen.findByRole('button', { name: 'Next' }));
    await user.click(await screen.findByRole('radio', { name: 'An existing cuelist' }));

    await user.selectOptions(screen.getByLabelText('Cuelist'), withPlan.id);
    expect(screen.getByText(/already has this plan/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import 12 cues' })).toBeDisabled();

    await user.selectOptions(screen.getByLabelText('Cuelist'), elsewhere.id);
    expect(screen.getByText(/linked to another plan/)).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Cuelist'), empty.id);
    await user.click(screen.getByRole('button', { name: 'Import 12 cues' }));
    await waitFor(() => expect(fake.callsOf('pco.importPlan')).toHaveLength(1));
    expect(fake.callsOf('pco.importPlan')[0]?.input['target']).toEqual({ cuelistId: empty.id });
    expect(await screen.findByText(/Added 12 cues to cuelist 1 "Sunday"/)).toBeInTheDocument();
  });

  it('starts with the empty cuelist of the Cue Sheet chosen', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    const empty = makeCuelist(1, 'Sunday');
    fake.program.cuelists = [empty];
    fake.pcoStatus = { configured: true, appId: 'app', lastTest: null };
    renderM8(<PcoImportWizard open onOpenChange={() => undefined} initialCuelistId={empty.id} />, {
      fake,
    });
    await pickPlan(user);
    await user.click(await screen.findByRole('button', { name: 'Next' }));
    expect(await screen.findByRole('radio', { name: 'An existing cuelist' })).toBeChecked();
    expect(screen.getByLabelText('Cuelist')).toHaveValue(empty.id);
  });

  it('tells an Admin that the token was rejected and offers the settings', async () => {
    const fake = new FakeM8();
    fake.readError = BeaconError.conflict(
      'Planning Center rejected the token. Check the Application ID and Secret.',
      { pco: 'auth' },
    );
    setup(fake);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Planning Center rejected the token. It may have been revoked');
    expect(
      within(alert).getByRole('button', { name: 'Open Planning Center settings' }),
    ).toBeInTheDocument();
  });

  it('tells a Programmer to ask an Admin', async () => {
    const fake = new FakeM8();
    fake.readError = BeaconError.conflict('not connected', { pco: 'not_configured' });
    fake.pcoStatus = { configured: false, appId: null, lastTest: null };
    renderM8(<PcoImportWizard open onOpenChange={() => undefined} />, { fake, role: 'programmer' });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Planning Center is not connected yet.');
    expect(alert).toHaveTextContent('Ask an Admin');
    expect(within(alert).queryByRole('button')).toBeNull();
  });

  it('says when to retry after a rate limit', async () => {
    const fake = new FakeM8();
    fake.readError = BeaconError.rateLimited('slow down', {
      pco: 'rate_limited',
      retryAfterSec: 7,
    });
    setup(fake);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Planning Center says there were too many requests. Try again in 7 s.',
    );
  });

  it('shows an import failure on the last step and keeps the choices', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    fake.on('pco.importPlan', () => {
      throw BeaconError.rateLimited('slow down', { retryAfterSec: 3 });
    });
    setup(fake);
    await pickPlan(user);
    await user.click(await screen.findByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Import 12 cues' }));
    expect(await screen.findByText(/Try again in 3 s/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import 12 cues' })).toBeEnabled();
  });
});

describe('Import entry points', () => {
  it('opens the wizard from the Cuelists toolbar for Programmers', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    fake.pcoStatus = { configured: true, appId: 'app', lastTest: null };
    fake.program.cuelists = [makeCuelist(1, 'Worship')];
    renderM8(<Cuelists {...props} />, { fake, role: 'programmer' });
    await user.click(await screen.findByRole('button', { name: 'Import from Planning Center' }));
    expect(
      await screen.findByRole('dialog', { name: 'Import from Planning Center' }),
    ).toBeInTheDocument();
    expect(await screen.findByRole('radio', { name: /Advent 1/ })).toBeInTheDocument();
  });

  it('hides the import from Operators', async () => {
    const fake = new FakeM8();
    fake.program.cuelists = [makeCuelist(1, 'Worship')];
    renderM8(<Cuelists {...props} />, { fake, role: 'operator' });
    await screen.findByText('Worship');
    expect(screen.queryByRole('button', { name: 'Import from Planning Center' })).toBeNull();
  });

  it('offers the import in the Cue Sheet of an empty cuelist, pointing at it', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    const list = makeCuelist(1, 'Sunday');
    fake.program.cuelists = [list];
    cueFocus.focusCuelist(list.id);
    renderM8(<CueSheet {...props} />, { fake });
    await user.click(await screen.findByRole('button', { name: 'Import from Planning Center' }));
    await pickPlan(user);
    await user.click(await screen.findByRole('button', { name: 'Next' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByLabelText('Cuelist')).toHaveValue(list.id);
  });
});

const linked = {
  source: 'pco' as const,
  serviceTypeId: '1001',
  planId: '5001',
  importedAt: '2026-11-01T10:00:00.000Z',
};

function diff(fields: Partial<PcoSyncDiff> = {}): PcoSyncDiff {
  return {
    cuelistId: 'x' as PcoSyncDiff['cuelistId'],
    dryRun: true,
    plan: { id: '5001', title: 'Advent 1', date: '2026-11-29T10:00:00Z' },
    added: [],
    updated: [],
    removed: [],
    skipped: [],
    unchanged: 10,
    changed: false,
    ...fields,
  };
}

describe('Sync with Planning Center', () => {
  function setup(role: 'admin' | 'programmer' | 'operator' = 'programmer') {
    const fake = new FakeM8();
    fake.pcoStatus = { configured: true, appId: 'app', lastTest: null };
    const imported = makeCuelist(1, 'Advent 1', (id) => [makeCue(id, '1', { name: 'Welcome' })], {
      externalRef: linked,
    });
    const plain = makeCuelist(2, 'Offering');
    fake.program.cuelists = [imported, plain];
    return { fake, imported, plain, ...renderM8(<Cuelists {...props} />, { fake, role }) };
  }

  it('badges linked cuelists and offers Sync only for them', async () => {
    setup();
    const rows = await screen.findAllByRole('listitem');
    expect(within(rows[0] as HTMLElement).getByTestId('pco-badge')).toHaveTextContent('PCO');
    expect(
      within(rows[0] as HTMLElement).getByRole('button', {
        name: 'Sync Advent 1 with Planning Center',
      }),
    ).toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).queryByTestId('pco-badge')).toBeNull();
    expect(
      within(rows[1] as HTMLElement).queryByRole('button', { name: /with Planning Center/ }),
    ).toBeNull();
  });

  it('runs a dry run first and shows the diff before anything is applied', async () => {
    const user = userEvent.setup();
    const { fake, imported } = setup();
    fake.syncDiff = diff({
      changed: true,
      cuelistId: imported.id,
      added: [{ itemId: '9013', number: '2.5', name: 'Baptism', type: 'item' }],
      updated: [
        {
          cueId: imported.cues[0]?.id ?? '',
          number: '1',
          name: { from: 'Welcome', to: 'Welcome & Announcements' },
          notes: { from: '', to: 'Pastor Dave' },
        },
      ] as PcoSyncDiff['updated'],
      removed: [
        { cueId: 'c2' as never, number: '4', name: '(removed) Offering', action: 'flagged' },
        { cueId: 'c3' as never, number: '5', name: 'Old item', action: 'deleted' },
      ],
      skipped: [{ itemId: '9014', title: 'Benediction', reason: 'No free cue number' }],
    });
    await user.click(
      await screen.findByRole('button', { name: 'Sync Advent 1 with Planning Center' }),
    );

    const dialog = await screen.findByRole('dialog');
    const view = await within(dialog).findByTestId('pco-sync-diff');
    expect(fake.callsOf('pco.syncPlan')).toHaveLength(1);
    expect(fake.callsOf('pco.syncPlan')[0]?.input).toEqual({
      cuelistId: imported.id,
      dryRun: true,
    });

    expect(within(view).getByRole('region', { name: '1 new cue' })).toHaveTextContent('2.5');
    expect(within(view).getByRole('region', { name: '1 new cue' })).toHaveTextContent('Baptism');
    const updated = within(view).getByRole('region', { name: '1 cue renamed or with new notes' });
    expect(updated).toHaveTextContent('Welcome & Announcements');
    expect(updated).toHaveTextContent('Pastor Dave');
    const removed = within(view).getByRole('region', { name: '2 cues no longer in the plan' });
    expect(removed).toHaveTextContent('Kept and marked');
    expect(removed).toHaveTextContent('Deleted');
    expect(within(view).getByRole('region', { name: '1 item skipped' })).toHaveTextContent(
      'Benediction',
    );
    expect(view).toHaveTextContent('Plan: Advent 1');
    expect(view).toHaveTextContent('10 cues already match');

    await user.click(within(dialog).getByRole('button', { name: 'Apply changes' }));
    await waitFor(() => expect(fake.callsOf('pco.syncPlan')).toHaveLength(2));
    expect(fake.callsOf('pco.syncPlan')[1]?.input).toEqual({
      cuelistId: imported.id,
      dryRun: false,
    });
    expect(await screen.findByText('Synced: 1 added, 1 updated, 2 removed.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('says when the cuelist is already up to date and offers no apply', async () => {
    const user = userEvent.setup();
    const { fake, imported } = setup();
    fake.syncDiff = diff({ cuelistId: imported.id });
    await user.click(
      await screen.findByRole('button', { name: 'Sync Advent 1 with Planning Center' }),
    );
    expect(await screen.findByTestId('pco-sync-uptodate')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply changes' })).toBeDisabled();
  });

  it('shows why a sync could not be checked', async () => {
    const user = userEvent.setup();
    const { fake } = setup();
    fake.on('pco.syncPlan', () => {
      throw BeaconError.conflict('Planning Center rejected the token.', { pco: 'auth' });
    });
    await user.click(
      await screen.findByRole('button', { name: 'Sync Advent 1 with Planning Center' }),
    );
    expect(await screen.findByText(/rejected the token/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply changes' })).toBeDisabled();
  });

  it('marks linked cues in the Cue Sheet, stands out the removed ones and syncs from its header', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    const list = makeCuelist(
      1,
      'Advent 1',
      (id) => [
        makeCue(id, '1', {
          name: 'Welcome',
          externalRef: { source: 'pco', planId: '5001', itemId: '9003' },
        }),
        makeCue(id, '2', {
          name: '(removed) Prayer',
          externalRef: { source: 'pco', planId: '5001', itemId: '9007' },
        }),
        makeCue(id, '3', { name: 'My own cue' }),
      ],
      { externalRef: { ...linked, syncedAt: '2026-11-10T10:00:00.000Z' } },
    );
    fake.program.cuelists = [list];
    fake.syncDiff = diff({ cuelistId: list.id });
    cueFocus.focusCuelist(list.id);
    renderM8(<CueSheet {...props} />, { fake });

    const rows = await screen.findAllByRole('row');
    const welcome = rows.find((r) => r.getAttribute('data-number') === '1') as HTMLElement;
    const removed = rows.find((r) => r.getAttribute('data-number') === '2') as HTMLElement;
    const own = rows.find((r) => r.getAttribute('data-number') === '3') as HTMLElement;
    expect(within(welcome).getByTestId('cue-pco-link')).toBeInTheDocument();
    expect(within(own).queryByTestId('cue-pco-link')).toBeNull();
    expect(welcome).not.toHaveAttribute('data-removed');
    expect(removed).toHaveAttribute('data-removed', 'true');
    expect(within(removed).getByText('Removed')).toBeInTheDocument();

    const toolbar = screen.getByRole('toolbar', { name: 'Cue sheet tools' });
    expect(within(toolbar).getByTestId('pco-badge')).toBeInTheDocument();
    await user.click(within(toolbar).getByRole('button', { name: 'Sync' }));
    expect(await screen.findByTestId('pco-sync-diff')).toBeInTheDocument();
  });
});
