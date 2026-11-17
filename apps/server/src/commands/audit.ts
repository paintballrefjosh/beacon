import type { ActorSummary, AuditEntry, ErrorCode, ShowId } from '@beacon/core';
import type { Services } from '../services.js';

export interface AuditRecordInput {
  actor: ActorSummary;
  command: string;
  input?: unknown;
  ok: boolean;
  errorCode?: ErrorCode | undefined;
  showId?: ShowId | null | undefined;
  undoable?: boolean;
  durationMs?: number | undefined;
}

/** Write an audit row and publish it on the `audit` topic. Never throws into the caller's flow. */
export function recordAudit(services: Services, entry: AuditRecordInput): AuditEntry | undefined {
  try {
    const row = services.system.audit.record({
      at: new Date(services.now()).toISOString(),
      actor: entry.actor,
      command: entry.command,
      showId: entry.showId ?? null,
      input: entry.input,
      ok: entry.ok,
      errorCode: entry.errorCode,
      undoable: entry.undoable ?? false,
      durationMs: entry.durationMs,
    });
    services.bus.publish({ topic: 'audit', data: row, requires: 'users.manage' });
    return row;
  } catch (error) {
    services.logger.error({ err: error, command: entry.command }, 'failed to write audit entry');
    return undefined;
  }
}
