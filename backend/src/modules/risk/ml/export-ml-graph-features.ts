import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { parseRuleSet } from '../config/rule-set';
import { createCsvRowParser } from '../features/export-features';
import type { TransferEvent } from '../features/feature-provider';
import {
  OfflineFeatureProvider,
  type OfflineTransferFact,
} from '../features/offline-feature-provider';
import { FEATURES_HEADER } from '../graph/graph-batch';
import {
  GraphIndex,
  NOT_IN_GRAPH,
  type GraphEdge,
  type GraphFeatures,
} from '../graph/graph-features';
import { ScoringService } from '../scoring.service';
import {
  ML_RULE_FEATURE_NAMES,
  ML_V2_FEATURE_NAMES,
  ML_V2_FEATURE_VERSION,
  ML_V4_FEATURE_VERSION,
  ML_V5_EXTRA_FEATURE_NAMES,
  ML_V5_FEATURE_VERSION,
  combineMlWithGraphFeatures,
} from './ml-features';
import { deriveRuleFeatures } from './ml-rule-features';
import { OfflineMlFeatures } from './offline-ml-features';

export const ML_V2_OUTPUT_HEADERS = [
  'tx_id',
  'from_customer',
  'scenario',
  ...ML_V2_FEATURE_NAMES,
  'rule_v4_score',
  'rule_v4_flag',
  'is_laundering',
] as const;

/** With `ruleColumns` (ML M10): the six raw rule columns follow the twenty features. */
export const ML_V4_OUTPUT_HEADERS = [
  'tx_id',
  'from_customer',
  'scenario',
  ...ML_V2_FEATURE_NAMES,
  ...ML_RULE_FEATURE_NAMES,
  'rule_v4_score',
  'rule_v4_flag',
  'is_laundering',
] as const;

/** With `reciprocalColumn` (ML M10 lap 5): the 28th column follows the six rule columns. */
export const ML_V5_OUTPUT_HEADERS = [
  'tx_id',
  'from_customer',
  'scenario',
  ...ML_V2_FEATURE_NAMES,
  ...ML_RULE_FEATURE_NAMES,
  ...ML_V5_EXTRA_FEATURE_NAMES,
  'rule_v4_score',
  'rule_v4_flag',
  'is_laundering',
] as const;

const OFFLINE_PER_TX_LIMIT = 500_000_000n;
const HOUR_MS = 3_600_000;

export interface MlGraphExportMeta {
  readonly featureVersion: 2 | 4 | 5;
  readonly featureNames: readonly string[];
  readonly asOfHours: number;
  readonly inputSha256: string;
  readonly graphFeaturesSha256?: string;
  readonly rows: number;
  readonly ruleConfigVersion: number;
  readonly ruleMediumThreshold: number;
}

export interface MlGraphExportOptions {
  readonly inputPath: string;
  readonly outputPath: string;
  readonly ruleConfig: unknown;
  readonly ruleConfigVersion: number;
  /** Cutoff after each transfer (`0` for mark 0 or `24` for the 24h delayed mark). Defaults to `24`. */
  readonly asOfHours?: number;
  /** Optional precomputed Neo4j batch `features.csv` (G2). If omitted, computed in memory via G0 `GraphIndex`. */
  readonly graphFeaturesPath?: string;
  readonly perTxLimit?: bigint;
  /**
   * Add the six raw rule columns (ML M10, `featureVersion: 4`). They come from t = 0 facts and are
   * the same at every `asOfHours`. `rule_v4_flag` stays only to compare with; it is not a feature.
   */
  readonly ruleColumns?: boolean;
  /** ML M10 lap 5: also add `reciprocal_transfers_30d` (`featureVersion: 5`); needs `ruleColumns`. */
  readonly reciprocalColumn?: boolean;
}

interface LoadedTune {
  readonly events: TransferEvent[];
  readonly labels: string[];
  readonly scenarios: string[];
  readonly sha256: string;
}

async function loadTune(inputPath: string): Promise<LoadedTune> {
  const hash = createHash('sha256');
  const input = createReadStream(inputPath);
  input.on('data', chunk => hash.update(chunk));
  const events: TransferEvent[] = [];
  const labels: string[] = [];
  const scenarios: string[] = [];
  let parseRow: ReturnType<typeof createCsvRowParser> | undefined;
  let number = 0;
  for await (const text of createInterface({ input, crlfDelay: Infinity })) {
    number++;
    if (text.trim().length === 0) continue;
    if (parseRow === undefined) {
      parseRow = createCsvRowParser(text);
      continue;
    }
    const row = parseRow(text, number);
    events.push(row.event);
    labels.push(row.label);
    scenarios.push(row.scenario);
  }
  if (parseRow === undefined) throw new Error('Empty CSV file');
  return { events, labels, scenarios, sha256: hash.digest('hex') };
}

interface PrecomputedGraphFeatures {
  readonly byKey: Map<string, GraphFeatures>;
  readonly sha256: string;
}

async function loadPrecomputedGraphFeatures(path: string): Promise<PrecomputedGraphFeatures> {
  const hash = createHash('sha256');
  const input = createReadStream(path);
  input.on('data', chunk => hash.update(chunk));
  const byKey = new Map<string, GraphFeatures>();
  let lineNo = 0;
  for await (const rawLine of createInterface({ input, crlfDelay: Infinity })) {
    lineNo++;
    if (lineNo === 1) {
      if (rawLine !== FEATURES_HEADER) {
        throw new Error(`graph-features CSV header must be "${FEATURES_HEADER}"`);
      }
      continue;
    }
    if (rawLine.trim().length === 0) continue;
    const cols = rawLine.split(',');
    if (cols.length !== 8) {
      throw new Error(`graph-features CSV line ${lineNo}: expected 8 columns, got ${cols.length}`);
    }
    const [tid, asOfStr, inGraphStr, cycleStr, muleStr, dwellStr, fwdStr, reachStr] = cols;
    const inGraph = inGraphStr === '1';
    const fwd = Number(fwdStr);
    if (fwd !== 0 && fwd !== 1) {
      throw new Error(`graph-features CSV line ${lineNo}: forwarded_amount_match must be 0 or 1`);
    }
    byKey.set(`${tid}:${asOfStr}`, {
      inGraph,
      cycleLength: Number(cycleStr),
      parallelMuleCount: Number(muleStr),
      dwellTimeMin: Number(dwellStr),
      forwardedAmountMatch: fwd,
      receiverOnwardReach7d: Number(reachStr),
    });
  }
  if (lineNo === 0) throw new Error('Empty graph-features CSV file');
  return { byKey, sha256: hash.digest('hex') };
}

/**
 * Exports the 20-feature ML v2 training table (plan §4.1–§4.3, M7): 15 historical features + 5 graph
 * features computed strictly at `as_of_ms = occurred_at_ms + asOfHours * 3,600,000` (zero future
 * leakage beyond the cutoff).
 */
export async function exportMlGraphFeaturesFile(
  options: MlGraphExportOptions,
): Promise<MlGraphExportMeta> {
  const asOfHours = options.asOfHours ?? 24;
  if (!Number.isSafeInteger(asOfHours) || asOfHours < 0 || asOfHours > 168) {
    throw new Error('asOfHours must be an integer between 0 and 168');
  }
  const asOfOffsetMs = asOfHours * HOUR_MS;

  const ruleSet = parseRuleSet(options.ruleConfigVersion, options.ruleConfig);
  const { events, labels, scenarios, sha256 } = await loadTune(options.inputPath);

  let facts: OfflineTransferFact[] | null = events.map(event => ({
    id: event.transferId,
    fromAccountId: event.fromAccountId,
    toAccountId: event.toAccountId,
    createdAt: event.occurredAt,
    amount: event.amount,
  }));
  const ml = new OfflineMlFeatures(facts);
  const rules = new OfflineFeatureProvider(facts, options.perTxLimit ?? OFFLINE_PER_TX_LIMIT);
  facts = null;

  let graphIndex: GraphIndex | undefined;
  let precomputed: PrecomputedGraphFeatures | undefined;
  if (options.graphFeaturesPath) {
    precomputed = await loadPrecomputedGraphFeatures(options.graphFeaturesPath);
  } else {
    const edges: GraphEdge[] = [];
    for (const event of events) {
      // Plan §1: graph includes only customer-to-customer transfers (sameOwner excluded).
      if (event.sameOwner) continue;
      const atMs = Math.trunc(Date.parse(event.occurredAt));
      edges.push({
        transferId: event.transferId,
        from: event.fromAccountId,
        to: event.toAccountId,
        amount: BigInt(event.amount),
        atMs,
      });
    }
    graphIndex = new GraphIndex(edges);
  }

  if (precomputed) {
    for (const event of events) {
      const asOfMs = Math.trunc(Date.parse(event.occurredAt)) + asOfOffsetMs;
      if (!precomputed.byKey.has(`${event.transferId}:${asOfMs}`)) {
        throw new Error(
          `Missing graph features for transfer ${event.transferId} at as_of_ms=${asOfMs}`,
        );
      }
    }
  }

  const scoring = new ScoringService();
  const out = createWriteStream(options.outputPath, { encoding: 'utf8' });
  const ruleColumns = options.ruleColumns === true;
  const reciprocal = options.reciprocalColumn === true;
  if (reciprocal && !ruleColumns) throw new Error('reciprocalColumn needs ruleColumns');
  const ruleNames = reciprocal
    ? [...ML_RULE_FEATURE_NAMES, ...ML_V5_EXTRA_FEATURE_NAMES]
    : [...ML_RULE_FEATURE_NAMES];
  const featureNames = ruleColumns
    ? [...ML_V2_FEATURE_NAMES, ...ruleNames]
    : [...ML_V2_FEATURE_NAMES];
  const headers = reciprocal
    ? ML_V5_OUTPUT_HEADERS
    : ruleColumns
      ? ML_V4_OUTPUT_HEADERS
      : ML_V2_OUTPUT_HEADERS;
  let buffer = headers.join(',') + '\n';
  let rows = 0;
  const flush = async (): Promise<void> => {
    if (!out.write(buffer)) await once(out, 'drain');
    buffer = '';
  };

  try {
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      const historical = ml.extract(event);
      const atMs = Math.trunc(Date.parse(event.occurredAt));
      const asOfMs = atMs + asOfOffsetMs;

      let graph: GraphFeatures;
      if (precomputed) {
        graph = precomputed.byKey.get(`${event.transferId}:${asOfMs}`)!;
      } else if (event.sameOwner) {
        graph = NOT_IN_GRAPH;
      } else {
        graph = graphIndex!.features(event.transferId, asOfMs);
      }

      const v2 = combineMlWithGraphFeatures(historical, graph);
      const ruleFacts = await rules.extract(event);
      const result = scoring.score(event, ruleFacts, ruleSet);
      if (result === null) throw new Error(`Not a TRANSFER: ${event.transferId}`);

      const line: string[] = [event.transferId, event.fromUserId, scenarios[i]];
      for (const name of ML_V2_FEATURE_NAMES) line.push(String(v2[name]));
      if (ruleColumns) {
        const rule = deriveRuleFeatures(event, ruleFacts);
        for (const name of ruleNames) line.push(String(rule[name]));
      }
      line.push(String(result.score), result.level === 'LOW' ? '0' : '1', labels[i]);
      buffer += line.join(',') + '\n';
      rows++;
      if (buffer.length > 1 << 20) await flush();
    }
    await flush();
    out.end();
    await once(out, 'finish');
  } catch (error) {
    out.on('error', () => undefined);
    out.destroy();
    throw error;
  }

  const meta: MlGraphExportMeta = {
    featureVersion: reciprocal
      ? ML_V5_FEATURE_VERSION
      : ruleColumns
        ? ML_V4_FEATURE_VERSION
        : ML_V2_FEATURE_VERSION,
    featureNames,
    asOfHours,
    inputSha256: sha256,
    ...(precomputed ? { graphFeaturesSha256: precomputed.sha256 } : {}),
    rows,
    ruleConfigVersion: options.ruleConfigVersion,
    ruleMediumThreshold: ruleSet.thresholds.medium,
  };
  writeFileSync(`${options.outputPath}.meta.json`, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  return meta;
}
