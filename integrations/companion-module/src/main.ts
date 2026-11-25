import { DEFAULT_ROLE_PERMISSIONS } from '@beacon/core';
import type { CommandDescriptor } from '@beacon/core';
import { InstanceBase, InstanceStatus } from '@companion-module/base';
import type {
  CompanionStaticUpgradeScript,
  CompanionVariableValues,
  SomeCompanionConfigField,
} from '@companion-module/base';
import { buildActionDefinitions } from './actions.js';
import { createBeaconApi } from './api.js';
import { builtInCommands, commandChoices } from './commands.js';
import { getConfigFields, validateConfig } from './config.js';
import type { BeaconConfig, BeaconSecrets } from './config.js';
import { BeaconConnection } from './connection.js';
import type { StatusKind } from './connection.js';
import { buildFeedbackDefinitions } from './feedbacks.js';
import { buildPresets } from './presets.js';
import { BeaconStore } from './store.js';
import type { StoreChange } from './store.js';
import type { BeaconFeedbackId, BeaconTypes } from './types.js';
import {
  buildVariableDefinitions,
  cuelistVariableValues,
  globalVariableValues,
} from './variables.js';

/** No upgrade scripts yet: this is the first version of the module's actions and feedbacks. */
export const UpgradeScripts: CompanionStaticUpgradeScript<BeaconConfig, BeaconSecrets>[] = [];

const STATUS: Record<StatusKind, InstanceStatus> = {
  ok: InstanceStatus.Ok,
  connecting: InstanceStatus.Connecting,
  disconnected: InstanceStatus.Disconnected,
  connection_failure: InstanceStatus.ConnectionFailure,
  authentication_failure: InstanceStatus.AuthenticationFailure,
  insufficient_permissions: InstanceStatus.InsufficientPermissions,
  unknown_error: InstanceStatus.UnknownError,
};

const CUELIST_FEEDBACKS: [BeaconFeedbackId, ...BeaconFeedbackId[]] = [
  'cuelist_active',
  'cuelist_running',
  'cuelist_paused',
  'cuelist_has_next',
  'cuelist_master_above',
  'cuelist_status',
];

/**
 * The Beacon connection module. Companion's module API (2.x) loads the default export.
 * Everything with logic lives in the other files; this class wires them to Companion.
 */
// eslint-disable-next-line no-restricted-exports -- required by the Companion module API
export default class BeaconInstance extends InstanceBase<BeaconTypes> {
  readonly #store = new BeaconStore();
  #connection: BeaconConnection | null = null;
  #commands: CommandDescriptor[] = builtInCommands();
  #beatInUse = false;
  #lastValues = new Map<string, unknown>();

  constructor(internal: unknown) {
    super(internal);
    this.#store.subscribe((change) => {
      this.#onChange(change);
    });
  }

  getConfigFields(): SomeCompanionConfigField[] {
    return getConfigFields();
  }

  async init(config: BeaconConfig, _isFirstInit: boolean, secrets: BeaconSecrets): Promise<void> {
    await Promise.resolve();
    this.#configure(config, secrets);
  }

  async configUpdated(config: BeaconConfig, secrets: BeaconSecrets): Promise<void> {
    await Promise.resolve();
    this.#configure(config, secrets);
  }

  async destroy(): Promise<void> {
    await Promise.resolve();
    this.#connection?.stop();
    this.#connection = null;
  }

  #configure(config: BeaconConfig, secrets: BeaconSecrets | undefined): void {
    this.#connection?.stop();
    this.#connection = null;
    this.#lastValues.clear();
    this.#defineAll();

    const result = validateConfig(config, secrets);
    if (!result.ok) {
      this.#store.setConnection('error', result.message);
      this.updateStatus(InstanceStatus.BadConfig, result.message);
      return;
    }
    const connection = new BeaconConnection(
      createBeaconApi(result.options),
      this.#store,
      {
        status: (kind, message) => {
          this.updateStatus(STATUS[kind], message);
        },
        log: (level, message) => {
          this.log(level, message);
        },
        commandsLoaded: (commands) => {
          this.#commands = commands;
          this.#defineActions();
        },
      },
      result.options.display,
    );
    this.#connection = connection;
    connection.start();
  }

  // ---- definitions --------------------------------------------------------------------------

  #defineAll(): void {
    this.#defineActions();
    this.#defineFeedbacks();
    this.setVariableDefinitions(buildVariableDefinitions(this.#store));
    this.#pushVariables();
    const { structure, presets } = buildPresets(this.label);
    this.setPresetDefinitions(structure, presets);
  }

  #defineActions(): void {
    this.setActionDefinitions(
      buildActionDefinitions({
        store: this.#store,
        run: (name, input) => {
          const connection = this.#connection;
          if (!connection) return Promise.reject(new Error('Beacon is not configured'));
          return connection.run(name, input);
        },
        commands: () =>
          commandChoices(
            this.#commands,
            this.#store.permissions.length > 0
              ? this.#store.permissions
              : DEFAULT_ROLE_PERMISSIONS.operator,
          ),
      }),
    );
  }

  #defineFeedbacks(): void {
    this.setFeedbackDefinitions(
      buildFeedbackDefinitions({
        store: this.#store,
        beatInUse: () => {
          this.#beatInUse = true;
        },
      }),
    );
  }

  // ---- state changes ------------------------------------------------------------------------

  #onChange(change: StoreChange): void {
    if (change.structure) {
      this.#defineActions();
      this.#defineFeedbacks();
      this.setVariableDefinitions(buildVariableDefinitions(this.#store));
    }
    this.#pushVariables();
    if (change.connection || change.show) {
      this.checkAllFeedbacks();
      return;
    }
    if (change.structure) {
      this.checkAllFeedbacks();
      return;
    }
    if (change.cuelists) this.checkFeedbacks(...CUELIST_FEEDBACKS);
    if (change.masters) this.checkFeedbacks('grand_master_above', 'blackout');
    if (change.beat && this.#beatInUse) this.checkFeedbacks('beat');
  }

  /** Send only the variables whose value changed. */
  #pushVariables(): void {
    const all: CompanionVariableValues = {
      ...globalVariableValues(this.#store),
      ...cuelistVariableValues(this.#store),
    };
    const changed: CompanionVariableValues = {};
    for (const [id, value] of Object.entries(all)) {
      if (this.#lastValues.get(id) === value && this.#lastValues.has(id)) continue;
      this.#lastValues.set(id, value);
      changed[id] = value;
    }
    if (Object.keys(changed).length > 0) this.setVariableValues(changed);
  }
}
