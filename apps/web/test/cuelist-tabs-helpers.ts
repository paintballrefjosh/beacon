import { screen } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';

/** Open the options menu of the selected cuelist tab and pick an item (for example "Delete…"). */
export async function pickCuelistOption(
  user: UserEvent,
  cuelistName: string,
  item: string,
): Promise<void> {
  await user.click(
    await screen.findByRole('button', { name: `Options for cuelist ${cuelistName}` }),
  );
  await user.click(await screen.findByRole('menuitem', { name: item }));
}
