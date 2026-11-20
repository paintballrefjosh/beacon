export interface FakeDefinition {
  name: string;
  options: { id: string; type: string; [key: string]: unknown }[];
  callback: (event: { options: Record<string, unknown> }, context: unknown) => unknown;
  [key: string]: unknown;
}

/** A stand-in for Companion's `InstanceBase` that records what the module tells Companion. */
export class FakeInstanceBase {
  label = 'beacon';
  readonly statuses: { status: string; message: string | null | undefined }[] = [];
  readonly logs: { level: string; message: string }[] = [];
  actionDefs: Record<string, FakeDefinition> = {};
  feedbackDefs: Record<string, FakeDefinition> = {};
  variableDefs: Record<string, { name: string }> = {};
  variableValues: Record<string, unknown> = {};
  /** Every `setVariableValues` call, to check that only changes are sent. */
  readonly variableUpdates: Record<string, unknown>[] = [];
  presetStructure: unknown[] = [];
  presetDefs: Record<string, unknown> = {};
  readonly checked: string[][] = [];
  checkAllCount = 0;

  constructor(_internal: unknown) {
    void _internal;
  }

  updateStatus(status: string, message?: string | null): void {
    this.statuses.push({ status, message });
  }
  get lastStatus(): { status: string; message: string | null | undefined } | undefined {
    return this.statuses.at(-1);
  }
  log(level: string, message: string): void {
    this.logs.push({ level, message });
  }
  setActionDefinitions(defs: Record<string, FakeDefinition>): void {
    this.actionDefs = defs;
  }
  setFeedbackDefinitions(defs: Record<string, FakeDefinition>): void {
    this.feedbackDefs = defs;
  }
  setVariableDefinitions(defs: Record<string, { name: string }>): void {
    this.variableDefs = defs;
  }
  setVariableValues(values: Record<string, unknown>): void {
    this.variableUpdates.push(values);
    Object.assign(this.variableValues, values);
  }
  getVariableValue(id: string): unknown {
    return this.variableValues[id];
  }
  setPresetDefinitions(structure: unknown[], defs: Record<string, unknown>): void {
    this.presetStructure = structure;
    this.presetDefs = defs;
  }
  checkFeedbacks(...ids: string[]): void {
    this.checked.push(ids);
  }
  checkAllFeedbacks(): void {
    this.checkAllCount++;
  }
}
