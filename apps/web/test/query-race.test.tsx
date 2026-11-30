import type { BeaconClient } from '@beacon/client';
import type { CuelistWithCues } from '@beacon/core';
import { QueryObserver } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { LiveSync } from '../src/api/live-sync.js';
import { createQueryClient, setPushedData } from '../src/api/query-client.js';
import { aiReviewPanel } from '../src/panels/ai-review.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { FakeProgram, makeCuelist, renderProgram } from './program-helpers.js';
import { reviewedCue } from './review-helpers.js';

/**
 * An answer to a request sent BEFORE a change must not end up being treated as current. The
 * server is scripted: `GET /cuelists/{id}` reads the data when the request arrives (as the real
 * server does) and the test decides when the answer gets back to the browser.
 */
const AiReviewPanel = aiReviewPanel.component;
const panelProps = {} as PanelProps;

class SlowProgram extends FakeProgram {
  /** While true, answers to `GET /cuelists/{id}` wait for {@link answer}. */
  slow = false;
  cuelistRequests = 0;
  #waiting: (() => void)[] = [];

  constructor() {
    super();
    const make = this.client;
    // `client` is a read-only instance field of the fake; this subclass wraps it.
    (this as { client: () => BeaconClient }).client = (): BeaconClient => {
      const client = make();
      const request = client.request.bind(client) as (...args: unknown[]) => Promise<unknown>;
      (client as unknown as { request: unknown }).request = async (...args: unknown[]) => {
        if (!/^\/cuelists\/[^/?]+$/.test(String(args[1]))) return request(...args);
        this.cuelistRequests += 1;
        const answer = (await request(...args)) as CuelistWithCues;
        if (this.slow) await new Promise<void>((resolve) => this.#waiting.push(resolve));
        return answer;
      };
      return client;
    };
  }

  async answer(): Promise<void> {
    this.slow = false;
    await act(async () => {
      for (const resolve of this.#waiting.splice(0)) resolve();
      await Promise.resolve();
    });
  }
}

function setup() {
  const program = new SlowProgram();
  program.cuelists = [
    makeCuelist(1, 'Worship Set', (id) => [reviewedCue(id, '1', { name: 'First' }, null)]),
  ];
  const list = program.cuelists[0] as CuelistWithCues;
  /** The AI records a cue: the server stores it and then publishes the change. */
  const record = (number: string, name: string, emit: (event: unknown) => void) => {
    const cue = reviewedCue(list.id, number, { name }, null);
    list.cues = [...list.cues, cue];
    act(() =>
      emit({
        entity: 'cue',
        op: 'create',
        ids: [cue.id],
        parentId: list.id,
        patch: [],
        actor: { kind: 'token', id: 'tok-1', displayName: 'AI assistant', via: 'mcp' },
        at: new Date().toISOString(),
      }),
    );
  };
  return { program, record };
}

/** The panel behind a tab: hidden means unmounted, as a dock tab that is not in front. */
function Dock() {
  const [shown, setShown] = useState(true);
  return (
    <>
      <LiveSync />
      <button type="button" onClick={() => setShown((on) => !on)}>
        toggle panel
      </button>
      {shown ? <AiReviewPanel {...panelProps} /> : null}
    </>
  );
}

const render = (program: FakeProgram) =>
  renderProgram(<Dock />, {
    program,
    // The app's settings: data stays fresh for 5 s and stays cached while nothing shows it.
    queryClient: createQueryClient({ queries: { retry: false, staleTime: 5_000 } }),
  });

const itemButton = (cue: string) =>
  document.querySelector<HTMLElement>(
    `ul[aria-label="AI changes waiting for review"] [data-cue="${cue}"]`,
  );

beforeEach(() => cueFocus.clear());

describe('a change while a request is on its way', () => {
  it('during the first load of a cuelist: the cue just recorded still appears', async () => {
    const user = userEvent.setup();
    const { program, record } = setup();
    program.slow = true;
    const { socket } = render(program);
    await waitFor(() => expect(program.cuelistRequests).toBe(1));

    record('2', 'Quiet blue', (event) => socket.emit('show.changes', event));
    await waitFor(() => expect(itemButton('2')).not.toBeNull());
    await program.answer();

    await user.click(itemButton('2') as HTMLElement);
    expect(await screen.findByTestId('review-diff')).toHaveTextContent('created this cue');
  });

  it('while the panel is hidden mid-refetch: shown again, it asks anew', async () => {
    const user = userEvent.setup();
    const { program, record } = setup();
    const { socket } = render(program);
    const emit = (event: unknown) => socket.emit('show.changes', event);
    await screen.findByTestId('review-diff');

    // A refetch is on its way when the panel is hidden, and a cue is recorded after that.
    program.slow = true;
    record('2', 'Spare', emit);
    await waitFor(() => expect(program.cuelistRequests).toBe(2));
    await user.click(screen.getByRole('button', { name: 'toggle panel' }));
    record('3', 'Quiet blue', emit);
    await program.answer();

    await user.click(screen.getByRole('button', { name: 'toggle panel' }));
    await waitFor(() => expect(itemButton('3')).not.toBeNull());
    await user.click(itemButton('3') as HTMLElement);
    expect(await screen.findByTestId('review-diff')).toHaveTextContent('created this cue');
  });
});

describe('a pushed value while a request is on its way', () => {
  /** A request the test answers by hand. */
  function slowFetch() {
    let answer: (value: string) => void = () => undefined;
    const queryFn = () => new Promise<string>((resolve) => (answer = resolve));
    return { queryFn, answer: (value: string) => answer(value) };
  }

  it.each([
    ['during the first load', undefined],
    ['during a refetch', 'first'],
  ])('%s: the older answer does not replace it', async (_name, cached) => {
    const queryClient = createQueryClient({ queries: { retry: false } });
    const queryKey = ['pushed'];
    if (cached) queryClient.setQueryData(queryKey, cached);
    const slow = slowFetch();
    const observer = new QueryObserver(queryClient, { queryKey, queryFn: slow.queryFn });
    const stop = observer.subscribe(() => undefined);
    await waitFor(() => expect(observer.getCurrentResult().fetchStatus).toBe('fetching'));

    setPushedData(queryClient, queryKey, 'pushed');
    slow.answer('older');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(queryClient.getQueryData(queryKey)).toBe('pushed');
    expect(observer.getCurrentResult().fetchStatus).toBe('idle');
    stop();
  });
});
