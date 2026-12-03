const fs = require('fs');
const p = 'src/modules/risk/graph/graph-batch.spec.ts';
let s = fs.readFileSync(p, 'utf8');
const from = `    writeFileSync(
      input,
      [INPUT_HEADER, row(1, A, B, 'cust-1', 'cust-1', '2026-01-01T00:00:00.000Z')].join('\n'),
    );
    await expect(exportGraphEdgesFile(input, output)).rejects.toThrow(/one customer/);
`;
const to = `    writeFileSync(
      input,
      [
        INPUT_HEADER,
        row(1, A, B, 'cust-1', 'cust-1', '2026-01-01T00:00:00.000Z'), // two accounts of one customer
        row(2, A, B, 'cust-1', 'cust-2', '2026-01-01T00:00:01.000Z'),
      ].join('\n'),
    );
    const result = await exportGraphEdgesFile(input, output);
    expect(result).toEqual({ rows: 1, sameOwnerSkipped: 1 });
    expect(parseEdgesCsv(readFileSync(output, 'utf8')).map(e => e.transferId)).toEqual([
      '00000000-0000-4000-8000-000000000002',
    ]);
`;
if (s.split(from).length !== 2) throw new Error('anchor');
fs.writeFileSync(p, s.replace(from, to));
console.log('ok');
