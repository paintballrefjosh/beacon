import { LIMIT_AUDIT_COMMAND, limitAuditOf, summarizeActor } from '@beacon/core';
import type { CommandMiddleware, LimitHit } from '@beacon/core';
import { recordAudit } from '../commands/audit.js';
import type { ServerContext } from '../services.js';

/** A fader held against a limit is one entry, not thirty a second. */
const GESTURE_MS = 2000;

/**
 * Tells the person (on the `limits` topic) and the audit log what limits did to a command. A
 * gesture gets one audit entry, written when it ends, with the furthest value asked for. `flush`
 * ends all of them now, for a server that shuts down.
 */
export function limitsMiddleware(): CommandMiddleware<ServerContext> & { flush(): void } {
  interface Open {
    hits: Map<string, LimitHit>;
    timer: NodeJS.Timeout;
    end: () => void;
  }
  const open = new Map<string, Open>();
  const keyOf = (hit: LimitHit) => `${hit.ruleId}|${hit.fixtureId}|${hit.attribute}|${hit.outcome}`;
  const distance = (hit: LimitHit) => Math.abs((hit.asked ?? 0) - (hit.allowed ?? 0));
  return {
    name: 'limits',
    flush() {
      for (const gesture of [...open.values()]) gesture.end();
    },
    after(call) {
      const { ctx } = call;
      const { services, actor, limitHits } = ctx;
      if (limitHits.length === 0) return;
      const command = call.def.name;
      // A console has no screen of its own: whoever runs playback sees what it was held at.
      services.bus.publish(
        actor.kind === 'surface'
          ? {
              topic: 'limits',
              data: { command, by: actor.displayName, hits: limitHits },
              requires: 'playback.run',
            }
          : {
              topic: 'limits',
              data: { command, hits: limitHits },
              actor: { kind: actor.kind, id: actor.id },
            },
      );
      const key = `${actor.kind}:${actor.id}:${command}`;
      let gesture = open.get(key);
      if (gesture) gesture.timer.refresh();
      else {
        const hits = new Map<string, LimitHit>();
        const end = () => {
          clearTimeout(timer);
          open.delete(key);
          const all = [...hits.values()];
          recordAudit(services, {
            actor: summarizeActor(actor),
            command: LIMIT_AUDIT_COMMAND,
            showId: ctx.showId ?? null,
            input: limitAuditOf(command, all),
            ok: all.every((hit) => hit.outcome !== 'refused' && hit.outcome !== 'kept'),
          });
        };
        const timer = setTimeout(end, GESTURE_MS);
        timer.unref();
        gesture = { hits, timer, end };
        open.set(key, gesture);
      }
      for (const hit of limitHits) {
        const was = gesture.hits.get(keyOf(hit));
        if (!was || distance(hit) >= distance(was)) gesture.hits.set(keyOf(hit), hit);
      }
    },
  };
}
