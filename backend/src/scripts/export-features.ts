import { resolve } from 'node:path';
import { exportFeaturesFile } from '../modules/risk/features/export-features';
import { exportGraphEdgesFile } from '../modules/risk/graph/export-graph-edges';
import { exportMlGraphFeaturesFile } from '../modules/risk/ml/export-ml-graph-features';

const USAGE =
  'Usage: export-features --input <file> --output <file> [--per-tx-limit <amount>] ' +
  '[--ml-graph [--as-of-hours <0..168>] [--graph-features <features.csv>] [--rule-columns [--reciprocal-column]] | ' +
  '--graph-edges]';

export async function runExportFeatures(args: string[]): Promise<void> {
  let input: string | undefined;
  let output: string | undefined;
  let perTxLimit: bigint | undefined;
  let mlGraph = false;
  let graphEdges = false;
  let asOfHours: number | undefined;
  let graphFeatures: string | undefined;
  let ruleColumns = false;
  let reciprocalColumn = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--input') {
      input = args[++i];
    } else if (arg === '--output') {
      output = args[++i];
    } else if (arg === '--per-tx-limit') {
      const val = args[++i];
      if (!val || !/^[1-9]\d*$/.test(val)) {
        throw new Error('Invalid --per-tx-limit: must be a positive integer');
      }
      perTxLimit = BigInt(val);
    } else if (arg === '--ml-graph') {
      mlGraph = true;
    } else if (arg === '--graph-edges') {
      graphEdges = true;
    } else if (arg === '--as-of-hours') {
      const val = args[++i];
      if (!val || !/^(0|[1-9]\d*)$/.test(val)) {
        throw new Error('Invalid --as-of-hours: must be a non-negative integer');
      }
      asOfHours = Number(val);
    } else if (arg === '--graph-features') {
      graphFeatures = args[++i];
      if (!graphFeatures) throw new Error('Missing value for --graph-features');
    } else if (arg === '--rule-columns') {
      ruleColumns = true;
    } else if (arg === '--reciprocal-column') {
      reciprocalColumn = true;
    } else {
      throw new Error(`Unknown option '${arg}'. ${USAGE}`);
    }
  }

  if (!input) {
    throw new Error('Missing required option: --input <path>');
  }
  if (!output) {
    throw new Error('Missing required option: --output <path>');
  }

  if (mlGraph && graphEdges) {
    throw new Error(`--ml-graph and --graph-edges are different outputs; choose one. ${USAGE}`);
  }
  if (
    graphEdges &&
    (perTxLimit !== undefined || asOfHours !== undefined || graphFeatures !== undefined)
  ) {
    throw new Error(`--graph-edges takes only --input and --output. ${USAGE}`);
  }
  if (!mlGraph && (asOfHours !== undefined || graphFeatures !== undefined || ruleColumns)) {
    throw new Error(
      `--as-of-hours, --graph-features and --rule-columns only apply with --ml-graph. ${USAGE}`,
    );
  }

  if (reciprocalColumn && !ruleColumns) {
    throw new Error(`--reciprocal-column needs --rule-columns. ${USAGE}`);
  }

  const inputPath = resolve(process.cwd(), input);
  const outputPath = resolve(process.cwd(), output);

  const start = performance.now();
  let rowCount: number;
  if (graphEdges) {
    const edges = await exportGraphEdgesFile(inputPath, outputPath);
    rowCount = edges.rows;
    if (edges.sameOwnerSkipped > 0) {
      console.log(
        `[export-features] Left out ${edges.sameOwnerSkipped} transfer(s) between two accounts of one customer (not graph edges)`,
      );
    }
  } else if (mlGraph) {
    const meta = await exportMlGraphFeaturesFile({
      inputPath,
      outputPath,
      asOfHours,
      graphFeaturesPath: graphFeatures ? resolve(process.cwd(), graphFeatures) : undefined,
      perTxLimit,
      ruleColumns,
      reciprocalColumn,
    });
    rowCount = meta.rows;
  } else {
    ({ rowCount } = await exportFeaturesFile(inputPath, outputPath, perTxLimit));
  }
  const elapsed = ((performance.now() - start) / 1000).toFixed(2);

  console.log(`[export-features] Processed ${rowCount} transactions in ${elapsed}s`);
  console.log(`[export-features] Output written to: ${outputPath}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  await runExportFeatures(args);
}

if (require.main === module) {
  void main().catch(error => {
    console.error(`[export-features] Error: ${(error as Error).message}`);
    process.exitCode = 1;
  });
}
