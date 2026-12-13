import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ChangeCredentialDialog } from '../src/workspace/change-credential-dialog.js';
import { FakeProgram, renderProgram } from './program-helpers.js';

describe('Change PIN or password', () => {
  it('asks for the current one and the new one twice', async () => {
    const user = userEvent.setup();
    const program = new FakeProgram();
    const onOpenChange = vi.fn();
    renderProgram(<ChangeCredentialDialog open onOpenChange={onOpenChange} />, { program });
    const save = await screen.findByRole('button', { name: 'Save' });
    await user.type(screen.getByLabelText('Current PIN or password'), '1234');
    await user.type(screen.getByLabelText('New PIN'), '98a76');
    await user.type(screen.getByLabelText('Repeat it'), '9875');
    expect(screen.getByText('The two entries do not match.')).toBeInTheDocument();
    expect(save).toBeDisabled();
    await user.clear(screen.getByLabelText('Repeat it'));
    await user.type(screen.getByLabelText('Repeat it'), '9876');
    await user.click(save);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(program.credentials).toEqual([{ current: '1234', pin: '9876' }]);
  });
});
