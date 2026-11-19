/**
 * The E1.20 binary-search discovery algorithm (§7) over an {@link RdmLink}.
 *
 * 1. Broadcast DISC_UN_MUTE so every responder takes part.
 * 2. Send DISC_UNIQUE_BRANCH for the whole UID space. Responders whose UID lies in the range answer
 *    at the same time:
 *    - silence: no device in the range,
 *    - one valid response: a lone device; DISC_MUTE it (it stops answering branches) and test the
 *      same range again,
 *    - anything else (corrupt data / bad checksum): a collision; split the range in two.
 * 3. Devices that answer cleanly but do not acknowledge DISC_MUTE (flaky) are retried, then
 *    excluded from the search by splitting the range around their UID so discovery terminates.
 *
 * Incremental discovery passes the UIDs already known: after un-muting, each is verified with a
 * unicast DISC_MUTE, so only new devices (and the disappearance of old ones) cost branches.
 */
import type { RdmLink } from './link.js';
import {
  RDM_COMMAND_CLASS,
  decodeDiscoveryResponse,
  decodeRdmFrame,
  encodeDiscUniqueBranch,
  encodeRdmFrame,
  interpretResponse,
} from './packet.js';
import { RDM_PID } from './pids.js';
import {
  RDM_BROADCAST_UID,
  RDM_MAX_DEVICE_UID,
  uidFromNumber,
  uidToNumber,
  type RdmUid,
} from './uid.js';

export const RDM_DEFAULT_SOURCE_UID: RdmUid = '7ff0:00beac01';

export interface RdmDiscoveryProgress {
  phase: 'unmute' | 'verify' | 'search' | 'done';
  /** Devices found (muted) so far. */
  found: number;
  /** DISC_UNIQUE_BRANCH frames sent. */
  branches: number;
  /** Ranges still to be tested. */
  pending: number;
  /** The range being tested (search phase). */
  range?: { lower: RdmUid; upper: RdmUid };
  /** Set when a device was just added. */
  uid?: RdmUid;
}

export interface RdmDiscoveryOptions {
  link: RdmLink;
  /** Controller UID used as the source of the discovery frames. */
  source?: RdmUid;
  /** UIDs from an earlier run: they are verified with DISC_MUTE instead of being searched for. */
  known?: Iterable<RdmUid>;
  signal?: AbortSignal;
  onProgress?: (progress: RdmDiscoveryProgress) => void;
  /** Timeout handed to the link for each frame (default: the link's own). */
  timeoutMs?: number;
  /** Broadcast DISC_UN_MUTE this many times (default 3: it has no response to confirm it). */
  unmuteRepeats?: number;
  /** DISC_MUTE attempts for one device before it is treated as flaky (default 3). */
  maxMuteAttempts?: number;
  /** Retries of a garbled response from a single-address range (default 3). */
  maxCollisionRetries?: number;
  /**
   * Extra attempts when a range that must contain a device gets no answer (default 1): the whole
   * space on a fresh search, or the sibling of an empty half of a collided range. Guards against a
   * lost response hiding devices.
   */
  emptyRetries?: number;
  /** Safety cap on DISC_UNIQUE_BRANCH frames (default 50000). */
  maxBranches?: number;
  /** Transaction number source; default is a private counter. */
  nextTransactionNumber?: () => number;
}

export interface RdmDiscoveryResult {
  /** Every device that answered, sorted by UID (includes `unmutable`). */
  uids: RdmUid[];
  /** Known UIDs that no longer acknowledge DISC_MUTE. */
  lost: RdmUid[];
  /** Real devices that responded to branches but never acknowledged DISC_MUTE (they answer a GET). */
  unmutable: RdmUid[];
  /**
   * UIDs that decoded cleanly from a branch but belong to no device: two colliding responses can
   * accidentally form a valid frame (the OR of two UIDs with a matching checksum). They answer
   * neither DISC_MUTE nor a GET and are left out of `uids`.
   */
  ghosts: RdmUid[];
  /** Single-address ranges that kept answering with garbage (bus noise or a broken responder). */
  unresolved: RdmUid[];
  aborted: boolean;
  /** True when the branch cap stopped the search early. */
  truncated: boolean;
  branches: number;
}

interface Range {
  lo: number;
  hi: number;
  /** A device must answer here (its sibling was empty, or it is the whole space of a fresh search). */
  must: boolean;
  /** This is the lower half of a collided range; `sibling` is its upper half. */
  lowerHalf: boolean;
  sibling?: Range;
  /** The empty lower half whose loss would explain an empty `must` range (re-probed once). */
  peer?: Range;
  retries: number;
}

/**
 * Run discovery. Resolves with whatever was found if aborted (`aborted: true`).
 */
export async function runRdmDiscovery(options: RdmDiscoveryOptions): Promise<RdmDiscoveryResult> {
  const { link, signal, onProgress, timeoutMs } = options;
  const source = options.source ?? RDM_DEFAULT_SOURCE_UID;
  const unmuteRepeats = options.unmuteRepeats ?? 3;
  const maxMuteAttempts = options.maxMuteAttempts ?? 3;
  const maxCollisionRetries = options.maxCollisionRetries ?? 3;
  const emptyRetries = options.emptyRetries ?? 1;
  const maxBranches = options.maxBranches ?? 50_000;
  let counter = 0;
  const nextTn = options.nextTransactionNumber ?? ((): number => counter++ & 0xff);

  const found = new Set<RdmUid>();
  const unmutable: RdmUid[] = [];
  const unresolved: RdmUid[] = [];
  const ghosts: RdmUid[] = [];
  const lost: RdmUid[] = [];
  let branches = 0;
  let truncated = false;
  const stack: Range[] = [];

  const aborted = (): boolean => signal?.aborted === true;
  const emit = (
    phase: RdmDiscoveryProgress['phase'],
    extra: Partial<RdmDiscoveryProgress> = {},
  ): void => {
    onProgress?.({ phase, found: found.size, branches, pending: stack.length, ...extra });
  };

  const finish = (): RdmDiscoveryResult => {
    const uids = [...found].sort((a, b) => uidToNumber(a) - uidToNumber(b));
    emit('done');
    return {
      uids,
      lost,
      unmutable,
      ghosts,
      unresolved,
      aborted: aborted(),
      truncated,
      branches,
    };
  };

  /** Unicast DISC_MUTE with retries. True once the device acknowledged. */
  const mute = async (uid: RdmUid): Promise<boolean> => {
    for (let attempt = 0; attempt < maxMuteAttempts; attempt++) {
      if (aborted()) return false;
      const frame = encodeRdmFrame({
        destination: uid,
        source,
        transactionNumber: nextTn(),
        commandClass: RDM_COMMAND_CLASS.discovery,
        pid: RDM_PID.discMute,
      });
      const raw = await link.request(frame, timeoutMs);
      if (!raw) continue;
      const decoded = decodeRdmFrame(raw);
      if (!decoded.ok) continue;
      const f = decoded.frame;
      if (
        f.source !== uid ||
        f.destination !== source ||
        f.pid !== RDM_PID.discMute ||
        f.commandClass !== RDM_COMMAND_CLASS.discoveryResponse
      ) {
        continue;
      }
      try {
        if (interpretResponse(f).kind === 'ack') return true;
      } catch {
        // malformed response type: try again
      }
    }
    return false;
  };

  /** A device that will not be muted: does it exist at all? (E1.20 DEVICE_INFO GET.) */
  const exists = async (uid: RdmUid): Promise<boolean> => {
    for (let attempt = 0; attempt < maxMuteAttempts; attempt++) {
      if (aborted()) return false;
      const raw = await link.request(
        encodeRdmFrame({
          destination: uid,
          source,
          transactionNumber: nextTn(),
          commandClass: RDM_COMMAND_CLASS.get,
          pid: RDM_PID.deviceInfo,
        }),
        timeoutMs,
      );
      const decoded = raw ? decodeRdmFrame(raw) : null;
      if (decoded?.ok && decoded.frame.source === uid && decoded.frame.destination === source)
        return true;
    }
    return false;
  };

  // 1. un-mute everything
  emit('unmute');
  for (let i = 0; i < unmuteRepeats && !aborted(); i++) {
    await link.request(
      encodeRdmFrame({
        destination: RDM_BROADCAST_UID,
        source,
        transactionNumber: nextTn(),
        commandClass: RDM_COMMAND_CLASS.discovery,
        pid: RDM_PID.discUnMute,
      }),
      timeoutMs,
    );
  }

  // 2. verify devices known from an earlier run
  if (options.known) {
    emit('verify');
    for (const uid of options.known) {
      if (aborted()) return finish();
      if (await mute(uid)) {
        found.add(uid);
        emit('verify', { uid });
      } else if (!aborted()) {
        lost.push(uid);
      }
    }
  }

  // 3. binary search for the rest
  const freshSearch = found.size === 0;
  stack.push({ lo: 0, hi: RDM_MAX_DEVICE_UID, must: freshSearch, lowerHalf: false, retries: 0 });
  const collisionRetries = new Map<number, number>();

  while (stack.length > 0) {
    if (aborted()) return finish();
    if (branches >= maxBranches) {
      truncated = true;
      break;
    }
    const range = stack.pop();
    if (!range) break;
    const { lo, hi } = range;
    const rangeInfo = { lower: uidFromNumber(lo), upper: uidFromNumber(hi) };
    emit('search', { range: rangeInfo });

    branches++;
    const raw = await link.discoveryBranch(
      encodeDiscUniqueBranch(source, rangeInfo.lower, rangeInfo.upper, nextTn()),
      timeoutMs,
    );
    const decoded = decodeDiscoveryResponse(raw);

    if (decoded.kind === 'none') {
      if (range.must && range.retries < emptyRetries) {
        stack.push({ ...range, retries: range.retries + 1 });
      } else if (range.must && range.peer) {
        // Both halves of a collided range look empty: one answer was lost. Ask the lower again.
        const peer = range.peer;
        range.peer = undefined;
        stack.push({ ...peer, must: true, retries: 0, sibling: undefined });
      } else if (range.lowerHalf && range.sibling) {
        // The devices that collided are all in the other half.
        range.sibling.must = true;
        range.sibling.peer = range;
      }
      continue;
    }

    if (decoded.kind === 'uid') {
      const n = uidToNumber(decoded.uid);
      if (n >= lo && n <= hi) {
        const uid = decoded.uid;
        if (!found.has(uid) && (await mute(uid))) {
          found.add(uid);
          emit('search', { range: rangeInfo, uid });
          stack.push(range); // more devices may remain in this range
          continue;
        }
        if (aborted()) return finish();
        // Not muted. Either a flaky device that still answers branches, or a ghost formed by a
        // collision; a GET tells them apart. Either way, exclude it from the rest of the search.
        if (found.has(uid) || (await exists(uid))) {
          found.add(uid);
          if (!unmutable.includes(uid)) unmutable.push(uid);
        } else if (!aborted()) {
          ghosts.push(uid);
        }
        if (n < hi) stack.push({ lo: n + 1, hi, must: false, lowerHalf: false, retries: 0 });
        if (n > lo) stack.push({ lo, hi: n - 1, must: false, lowerHalf: false, retries: 0 });
        continue;
      }
      // A clean answer from outside the range is not trustworthy: treat it like a collision.
    }

    // Collision / garbage.
    if (lo === hi) {
      const tries = (collisionRetries.get(lo) ?? 0) + 1;
      collisionRetries.set(lo, tries);
      if (tries <= maxCollisionRetries) stack.push(range);
      else unresolved.push(rangeInfo.lower);
      continue;
    }
    const mid = Math.floor((lo + hi) / 2);
    const upperHalf: Range = { lo: mid + 1, hi, must: false, lowerHalf: false, retries: 0 };
    stack.push(upperHalf);
    stack.push({ lo, hi: mid, must: false, lowerHalf: true, sibling: upperHalf, retries: 0 });
  }

  return finish();
}
