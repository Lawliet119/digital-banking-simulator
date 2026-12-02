import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { parseRuleSet } from '../config/rule-set';
import { createCsvRowParser } from '../features/export-features';
import {
  OfflineFeatureProvider,
  type OfflineTransferFact,
} from '../features/offline-feature-provider';
import type { TransferEvent } from '../features/feature-provider';
import { ScoringService } from '../scoring.service';
import { ML_FEATURE_NAMES, ML_FEATURE_VERSION } from './ml-features';
import { OfflineMlFeatures } from './offline-ml-features';

/**
 * The training table of the ML model (plan M2): one row per completed transfer of the tune CSV.
 *
 * Columns: `tx_id`, `from_customer` and `scenario` (kept only to split by customer and to report per
 * scenario; the model never reads them), the fifteen features, `rule_v4_score` and `rule_v4_flag`
 * (the six rules under rule set v4, so rules and model are compared on the very same rows), and
 * `is_laundering` (the CSV's `is_fraud`). No time and no account id is written: they are not needed
 * to train and would only make a label leak easier.
 *
 * The CSV is read as a stream and the table is written as a stream, so a file larger than the
 * string limit of V8 (about 512 MB) is fine; the transfers themselves stay in memory because every
 * feature looks backwards in time.
 */
export const ML_OUTPUT_HEADERS = [
  'tx_id',
  'from_customer',
  'scenario',
  ...ML_FEATURE_NAMES,
  'rule_v4_score',
  'rule_v4_flag',
  'is_laundering',
] as const;

/** Same value and reason as `export-features`: no rule R1–R6 reads it, so it never changes a score. */
const OFFLINE_PER_TX_LIMIT = 500_000_000n;

export interface MlExportMeta {
  readonly featureVersion: number;
  readonly featureNames: readonly string[];
  readonly inputSha256: string;
  readonly rows: number;
  /** The rule set the two rule columns were scored with. */
  readonly ruleConfigVersion: number;
  readonly ruleMediumThreshold: number;
}

export interface MlExportOptions {
  readonly inputPath: string;
  readonly outputPath: string;
  /** The JSON of a `risk_rule_sets.config` row (v4 for the training table). */
  readonly ruleConfig: unknown;
  readonly ruleConfigVersion: number;
  readonly perTxLimit?: bigint;
}

interface Loaded {
  readonly events: TransferEvent[];
  readonly labels: string[];
  readonly scenarios: string[];
  readonly sha256: string;
}

async function load(inputPath: string): Promise<Loaded> {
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

/** Writes `<output>` and `<output>.meta.json`; returns the meta. */
export async function exportMlFeaturesFile(options: MlExportOptions): Promise<MlExportMeta> {
  const ruleSet = parseRuleSet(options.ruleConfigVersion, options.ruleConfig);
  const { events, labels, scenarios, sha256 } = await load(options.inputPath);

  let facts: OfflineTransferFact[] | null = events.map(event => ({
    id: event.transferId,
    fromAccountId: event.fromAccountId,
    toAccountId: event.toAccountId,
    createdAt: event.occurredAt,
    amount: event.amount,
  }));
  const ml = new OfflineMlFeatures(facts);
  const rules = new OfflineFeatureProvider(facts, options.perTxLimit ?? OFFLINE_PER_TX_LIMIT);
  facts = null; // both indexes hold what they need; let the input copy go

  const scoring = new ScoringService();
  const out = createWriteStream(options.outputPath, { encoding: 'utf8' });
  let buffer = ML_OUTPUT_HEADERS.join(',') + '\n';
  let rows = 0;
  const flush = async (): Promise<void> => {
    if (!out.write(buffer)) await once(out, 'drain');
    buffer = '';
  };
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    const features = ml.extract(event);
    const result = scoring.score(event, await rules.extract(event), ruleSet);
    if (result === null) throw new Error(`Not a TRANSFER: ${event.transferId}`);
    const line: string[] = [event.transferId, event.fromUserId, scenarios[i]];
    // `String(number)` is the shortest text that reads back as the same double: nothing is rounded.
    for (const name of ML_FEATURE_NAMES) line.push(String(features[name]));
    line.push(String(result.score), result.level === 'LOW' ? '0' : '1', labels[i]);
    buffer += line.join(',') + '\n';
    rows++;
    if (buffer.length > 1 << 20) await flush();
  }
  await flush();
  out.end();
  await once(out, 'finish');

  const meta: MlExportMeta = {
    featureVersion: ML_FEATURE_VERSION,
    featureNames: ML_FEATURE_NAMES,
    inputSha256: sha256,
    rows,
    ruleConfigVersion: options.ruleConfigVersion,
    ruleMediumThreshold: ruleSet.thresholds.medium,
  };
  writeFileSync(`${options.outputPath}.meta.json`, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  return meta;
}
