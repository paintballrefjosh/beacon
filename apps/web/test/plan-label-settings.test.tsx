import { venuePlanSchema } from '@beacon/core';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import '../src/i18n/index.js';
import { PlanSettingsDialog } from '../src/panels/plan/plan-settings.js';

function open(plan = venuePlanSchema.parse({})) {
  const onSave = vi.fn();
  render(
    <PlanSettingsDialog
      open
      onOpenChange={vi.fn()}
      plan={plan}
      busy={false}
      onSave={onSave}
      onUpload={vi.fn()}
      onRemoveBackground={vi.fn()}
      onCalibrate={vi.fn()}
    />,
  );
  return onSave;
}

describe('plan settings: fixture labels', () => {
  it('starts from the plan: number only, always shown', () => {
    open();
    expect(screen.getByRole('checkbox', { name: 'Fixture number' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Name' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Intensity' })).not.toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Show labels' })).toHaveValue('always');
  });

  it('saves any mix of number, name and intensity, and when to show them', async () => {
    const user = userEvent.setup();
    const onSave = open();
    await user.click(screen.getByRole('checkbox', { name: 'Fixture number' }));
    await user.click(screen.getByRole('checkbox', { name: 'Intensity' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Show labels' }), 'focus');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({
      labels: 'none',
      labelIntensity: true,
      labelVisibility: 'focus',
    });
  });
});
