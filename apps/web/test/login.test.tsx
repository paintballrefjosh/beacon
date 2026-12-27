import { BeaconError } from '@beacon/core';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LoginScreen } from '../src/screens/login-screen.js';
import { Keypad } from '../src/screens/keypad.js';
import { fakeClient, makeMe, FakeSocket } from './helpers.js';
import { renderWithProviders } from './helpers.js';

function KeypadHarness({ onSubmit }: { onSubmit?: (value: string) => void }) {
  const [value, setValue] = useState('');
  return (
    <>
      <output data-testid="value">{value}</output>
      <Keypad
        value={value}
        onChange={setValue}
        onSubmit={() => onSubmit?.(value)}
        submitLabel="Enter"
        maxLength={6}
      />
    </>
  );
}

describe('Keypad', () => {
  it('types digits, deletes the last one and submits', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<KeypadHarness onSubmit={onSubmit} />);
    await user.click(screen.getByRole('button', { name: '1' }));
    await user.click(screen.getByRole('button', { name: '2' }));
    await user.click(screen.getByRole('button', { name: '0' }));
    expect(screen.getByTestId('value')).toHaveTextContent('120');
    await user.click(screen.getByRole('button', { name: 'Delete last digit' }));
    expect(screen.getByTestId('value')).toHaveTextContent('12');
    await user.click(screen.getByRole('button', { name: 'Enter' }));
    expect(onSubmit).toHaveBeenCalledWith('12');
  });

  it('stops at the maximum length and disables delete/enter when empty', async () => {
    const user = userEvent.setup();
    render(<KeypadHarness />);
    expect(screen.getByRole('button', { name: 'Delete last digit' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Enter' })).toBeDisabled();
    for (let i = 0; i < 8; i++) await user.click(screen.getByRole('button', { name: '7' }));
    expect(screen.getByTestId('value')).toHaveTextContent('777777');
  });

  it('has 12 touch-sized keys', () => {
    render(<KeypadHarness />);
    expect(screen.getAllByRole('button')).toHaveLength(12);
  });
});

describe('Login screen', () => {
  function setup(loginImpl: (input: unknown) => Promise<void>) {
    let signedIn = false;
    const login = vi.fn((input: unknown) => loginImpl(input).then(() => void (signedIn = true)));
    const client = fakeClient({
      me: () =>
        signedIn ? Promise.resolve(makeMe('operator')) : Promise.reject(BeaconError.unauthorized()),
      login,
    });
    renderWithProviders(<LoginScreen />, { client, socket: new FakeSocket() });
    return login;
  }

  it('signs in with name and the on-screen PIN keypad', async () => {
    const user = userEvent.setup();
    const login = setup(() => Promise.resolve());
    await user.type(screen.getByLabelText('Name'), 'Sarah');
    for (const digit of ['1', '2', '3', '4']) {
      await user.click(screen.getByRole('button', { name: digit }));
    }
    expect(screen.getByLabelText('PIN')).toHaveValue('1234');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() =>
      expect(login).toHaveBeenCalledWith({ name: 'Sarah', pin: '1234' }, expect.anything()),
    );
  });

  it('keeps Sign in disabled until a name and PIN are entered', async () => {
    const user = userEvent.setup();
    setup(() => Promise.resolve());
    const submit = screen.getByRole('button', { name: 'Sign in' });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText('Name'), 'Sarah');
    expect(submit).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '5' }));
    expect(submit).toBeEnabled();
  });

  it('shows a clear message and clears the PIN after a wrong PIN', async () => {
    const user = userEvent.setup();
    setup(() => Promise.reject(BeaconError.unauthorized('nope')));
    await user.type(screen.getByLabelText('Name'), 'Sarah');
    await user.click(screen.getByRole('button', { name: '9' }));
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Wrong name or PIN/password.')).toBeInTheDocument();
    expect(screen.getByLabelText('PIN')).toHaveValue('');
  });

  it('switches to a password field', async () => {
    const user = userEvent.setup();
    const login = setup(() => Promise.resolve());
    await user.click(screen.getByRole('button', { name: 'Use a password instead' }));
    expect(screen.queryByRole('group', { name: 'PIN keypad' })).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Name'), 'Sarah');
    await user.type(screen.getByLabelText('Password'), 'correct horse');
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(login).toHaveBeenCalledWith(
        { name: 'Sarah', password: 'correct horse' },
        expect.anything(),
      ),
    );
  });
});
