/**
 * The undo group of the plan gesture in progress. A drag can run several commands (fixtures,
 * the room objects they carry, group icons); every command sent between the press and the end
 * of the release carries the same group, so the server keeps the gesture as ONE undo step.
 */
let current: string | null = null;
let counter = 0;

export const planGesture = {
  /** A press started a gesture. */
  start(): void {
    counter += 1;
    // Not `crypto.randomUUID`: that is missing on plain http (a LAN address).
    current = `plan-${Date.now().toString(36)}-${counter}-${Math.random().toString(36).slice(2, 8)}`;
  },
  /** The gesture and the commands it sent are done. */
  end(): void {
    current = null;
  },
  /** Options for `client.command`: the gesture's undo group, if one is in progress. */
  options(): { undoGroup?: string } {
    return current ? { undoGroup: current } : {};
  },
};
