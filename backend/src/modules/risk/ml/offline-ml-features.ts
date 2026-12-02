import { riskTimeMilliseconds, riskTimeNanoseconds } from '../risk-time';
import type { OfflineTransferFact } from '../features/offline-feature-provider';
import type { TransferEvent } from '../features/feature-provider';
import {
  ML_FEATURE_NAMES,
  deriveMlFeatures,
  type MlFeatures,
  type MlRawFacts,
} from './ml-features';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const COLUMNS = ML_FEATURE_NAMES.length;

interface Row {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly ms: number;
  readonly money: bigint;
  readonly amount: string;
  /** Position of this fact in the input, where its fifteen numbers are stored. */
  readonly slot: number;
}

/** Order of one account's transfers: millisecond, then transfer id as plain text. */
const byTimeThenId = (a: Row, b: Row): number =>
  a.ms - b.ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** First index of `ms` values strictly greater than `bound` (the rows are sorted by `ms`). */
function firstAfter(ms: readonly number[], bound: number): number {
  let lo = 0;
  let hi = ms.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ms[mid] <= bound) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** What flows INTO an account: times, and running totals so any window sums in O(log n). */
interface Inbound {
  readonly ms: number[];
  /** `prefix[i]` is the total of the first `i` amounts. */
  readonly prefix: bigint[];
}

/**
 * The fifteen historical ML features (plan §4.1) of every completed transfer of a table, computed in
 * a few sweeps instead of one scan of the history per transfer: sorted by time, every window is two
 * moving pointers, so the cost is O(n log n) for the sort and O(n) for the rest.
 *
 * It computes what `OnlineMlFeatures` (SQL) computes, and both end in `deriveMlFeatures`. The facts
 * are the full history of completed TRANSFERs (no deposits); a transfer's features use only facts of
 * the same millisecond or earlier, never later ones.
 *
 * The values live in one `Float64Array` (15 numbers per transfer), not in an object each, because
 * the main training set has about 1.6 million transfers.
 */
export class OfflineMlFeatures {
  private readonly slots = new Map<string, number>();
  private readonly rows: Row[] = [];
  private readonly values: Float64Array;

  constructor(input: readonly OfflineTransferFact[]) {
    for (const source of input) {
      if (
        !source.id ||
        !source.fromAccountId ||
        !source.toAccountId ||
        !/^[1-9]\d*$/.test(source.amount)
      ) {
        throw new Error('Invalid completed transfer fact');
      }
      const ms = riskTimeMilliseconds(source.createdAt);
      const known = this.slots.get(source.id);
      if (known !== undefined) {
        const earlier = this.rows[known];
        if (
          earlier.from !== source.fromAccountId ||
          earlier.to !== source.toAccountId ||
          earlier.money !== BigInt(source.amount) ||
          earlier.ms !== ms
        ) {
          throw new Error(`Conflicting transfer fact: ${source.id}`);
        }
        riskTimeNanoseconds(source.createdAt); // a malformed repeat is still an error
        continue;
      }
      this.slots.set(source.id, this.rows.length);
      this.rows.push({
        id: source.id,
        from: source.fromAccountId,
        to: source.toAccountId,
        ms,
        money: BigInt(source.amount),
        amount: source.amount,
        slot: this.rows.length,
      });
    }
    this.values = new Float64Array(this.rows.length * COLUMNS);
    this.compute();
  }

  get size(): number {
    return this.rows.length;
  }

  /** The fifteen features of a transfer, by id; the event must be the supplied fact. */
  extract(event: TransferEvent): MlFeatures {
    const slot = this.slots.get(event.transferId);
    const row = slot === undefined ? undefined : this.rows[slot];
    if (
      row === undefined ||
      row.ms !== riskTimeMilliseconds(event.occurredAt) ||
      row.from !== event.fromAccountId ||
      row.to !== event.toAccountId ||
      row.amount !== event.amount
    ) {
      throw new Error('Event does not match a supplied completed transfer fact');
    }
    return this.read(row.slot);
  }

  /** The fifteen numbers of the transfer stored at `slot`, in `ML_FEATURE_NAMES` order. */
  vector(slot: number): Float64Array {
    return this.values.subarray(slot * COLUMNS, (slot + 1) * COLUMNS);
  }

  private read(slot: number): MlFeatures {
    const out: Record<string, number> = {};
    ML_FEATURE_NAMES.forEach((name, i) => {
      out[name] = this.values[slot * COLUMNS + i];
    });
    return out as unknown as MlFeatures;
  }

  private compute(): void {
    const outgoing = new Map<string, Row[]>();
    const incoming = new Map<string, Row[]>();
    for (const row of this.rows) {
      const sent = outgoing.get(row.from);
      if (sent) sent.push(row);
      else outgoing.set(row.from, [row]);
      const received = incoming.get(row.to);
      if (received) received.push(row);
      else incoming.set(row.to, [row]);
    }

    // Who sent to this recipient in the last 24 h: one sweep per receiving account.
    const sendersInDay = new Int32Array(this.rows.length);
    const inbound = new Map<string, Inbound>();
    for (const [account, rows] of incoming) {
      rows.sort(byTimeThenId);
      const ms: number[] = [];
      const prefix: bigint[] = [0n];
      for (const row of rows) {
        ms.push(row.ms);
        prefix.push(prefix[prefix.length - 1] + row.money);
      }
      inbound.set(account, { ms, prefix });

      const senders = new Map<string, number>();
      let left = 0;
      for (let start = 0; start < rows.length; ) {
        const at = rows[start].ms;
        let end = start;
        while (end < rows.length && rows[end].ms === at) end++;
        for (let i = start; i < end; i++) {
          senders.set(rows[i].from, (senders.get(rows[i].from) ?? 0) + 1);
        }
        while (left < end && rows[left].ms <= at - DAY) {
          const sender = rows[left++].from;
          const count = senders.get(sender)! - 1;
          if (count) senders.set(sender, count);
          else senders.delete(sender);
        }
        for (let i = start; i < end; i++) sendersInDay[rows[i].slot] = senders.size;
        start = end;
      }
    }

    // Everything about the sender, one sweep per sending account.
    for (const rows of outgoing.values()) {
      rows.sort(byTimeThenId);
      const recipients1h = new Map<string, number>();
      const recipients24h = new Map<string, number>();
      const firstSeen = new Set<string>();
      let left1m = 0;
      let left1h = 0;
      let left24h = 0;
      let sum1h = 0n;
      let sum24h = 0n;
      for (let start = 0; start < rows.length; ) {
        const at = rows[start].ms;
        let end = start;
        while (end < rows.length && rows[end].ms === at) end++;
        for (let i = start; i < end; i++) {
          const row = rows[i];
          sum1h += row.money;
          sum24h += row.money;
          recipients1h.set(row.to, (recipients1h.get(row.to) ?? 0) + 1);
          recipients24h.set(row.to, (recipients24h.get(row.to) ?? 0) + 1);
        }
        while (left1m < end && rows[left1m].ms <= at - MINUTE) left1m++;
        while (left1h < end && rows[left1h].ms <= at - HOUR) {
          const row = rows[left1h++];
          sum1h -= row.money;
          const count = recipients1h.get(row.to)! - 1;
          if (count) recipients1h.set(row.to, count);
          else recipients1h.delete(row.to);
        }
        while (left24h < end && rows[left24h].ms <= at - DAY) {
          const row = rows[left24h++];
          sum24h -= row.money;
          const count = recipients24h.get(row.to)! - 1;
          if (count) recipients24h.set(row.to, count);
          else recipients24h.delete(row.to);
        }
        for (let i = start; i < end; i++) {
          const row = rows[i];
          const before = i === 0 ? null : rows[i - 1];
          const received = inbound.get(row.from);
          let inflow24h = 0n;
          if (received) {
            const hi = firstAfter(received.ms, at);
            const lo = firstAfter(received.ms, at - DAY);
            inflow24h = received.prefix[hi] - received.prefix[lo];
            // A transfer to oneself is in the window but is not "money that arrived before it".
            if (row.to === row.from) inflow24h -= row.money;
          }
          const facts: MlRawFacts = {
            occMs: at,
            amount: row.money,
            count1m: end - left1m,
            count1h: end - left1h,
            sum1h,
            previous: before === null ? null : { atMs: before.ms, amount: before.money },
            uniqueRecipients1h: recipients1h.size,
            uniqueRecipients24h: recipients24h.size,
            uniqueSenders24h: sendersInDay[row.slot],
            // Recipients seen in an EARLIER millisecond only: this group is added after the loop.
            firstTime: !firstSeen.has(row.to),
            inflow24h,
            outflow24h: sum24h,
          };
          const features = deriveMlFeatures(facts);
          const base = row.slot * COLUMNS;
          ML_FEATURE_NAMES.forEach((name, column) => {
            this.values[base + column] = features[name];
          });
        }
        for (let i = start; i < end; i++) firstSeen.add(rows[i].to);
        start = end;
      }
    }
  }
}
