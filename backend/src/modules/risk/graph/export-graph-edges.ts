import { createReadStream, createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createCsvRowParser } from '../features/export-features';
import { EDGES_HEADER } from './graph-batch';

/**
 * Writes `edges.csv` for the graph side from a generated data set (the `tune.csv` of the fraud data
 * generator). The columns are exactly those of the view `v_graph_edges`
 * (`transfer_id,from_account,to_account,amount,at_ms`): no label, no scenario, no customer. A graph
 * built from this file and one built from the view hold the same edges.
 *
 * The filters of the plan apply here too, on the columns the CSV has. The generated data has no
 * deposit and no donation account, but it does have transfers between two accounts of ONE customer
 * (the hard negative `HN_SELF_TRANSFER`, one per data set): the view leaves those out (condition 4), so
 * this file does too, and the count of what was left out is returned and printed. The plan said the
 * generator had none (1.3); it has a few, and the filter is what handles them.
 *
 * Streaming: the main data set is about 470 MB.
 */
export interface ExportEdgesResult {
  /** Edges written. */
  readonly rows: number;
  /** Transfers left out because both accounts belong to one customer. */
  readonly sameOwnerSkipped: number;
}

export async function exportGraphEdgesFile(
  inputPath: string,
  outputPath: string,
): Promise<ExportEdgesResult> {
  const input = createInterface({ input: createReadStream(inputPath), crlfDelay: Infinity });
  const output = createWriteStream(outputPath, { encoding: 'utf8' });
  let parse: ReturnType<typeof createCsvRowParser> | undefined;
  let rows = 0;
  let sameOwnerSkipped = 0;
  let lineNumber = 0;
  const seen = new Set<string>();
  try {
    output.write(EDGES_HEADER + '\n');
    for await (const text of input) {
      lineNumber++;
      if (lineNumber === 1) {
        parse = createCsvRowParser(text);
        continue;
      }
      if (text.trim() === '') continue;
      const row = parse!(text, lineNumber);
      const { fact, event } = row;
      if (seen.has(fact.id)) throw new Error(`Line ${lineNumber}: duplicate transfer ${fact.id}`);
      seen.add(fact.id);
      if (event.sameOwner) {
        sameOwnerSkipped++;
        continue;
      }
      const atMs = Date.parse(fact.createdAt);
      if (!Number.isFinite(atMs)) throw new Error(`Line ${lineNumber}: not a time`);
      if (
        !output.write(
          `${fact.id},${fact.fromAccountId},${fact.toAccountId},${fact.amount},${atMs}\n`,
        )
      ) {
        await once(output, 'drain');
      }
      rows++;
    }
  } finally {
    input.close();
    output.end();
    await once(output, 'finish');
  }
  return { rows, sameOwnerSkipped };
}
