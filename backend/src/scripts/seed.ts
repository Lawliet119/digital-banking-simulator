import { resolve } from 'node:path';
import { DEFAULT_KEY_DIR, mintDevToken } from './dev-auth';
import {
  parseCliArgs,
  runSeed as coreRunSeed,
  runSeedCli as coreRunSeedCli,
  resolveTokens as coreResolveTokens,
  type LocalTokenMinter,
  type SeedCliIo,
} from './seed-core';
import { formatFundReport, runFundSeed } from './seed-fund';

/**
 * Điểm vào của máy dev (`npm run seed`, ts-node): lõi ở `seed-core.ts` cộng đường `--auth local` ký token bằng
 * `dev-auth`. File này (và `dev-auth*`) bị loại khỏi bản build production (tsconfig.build.json): image không được
 * mang công cụ ký token. Seed chạy trong task ECS dùng `seed-cloud.ts` (BL-252).
 *
 * Mọi export của lõi được chuyển tiếp; ba hàm có đường local được bọc để tự tiêm `mintLocalToken`.
 */
export * from './seed-core';

const mintLocalToken: LocalTokenMinter = (role, sub, keyDir) =>
  mintDevToken({ role, sub, dir: keyDir ?? DEFAULT_KEY_DIR });

export const resolveTokens: typeof coreResolveTokens = (options, cliCloudTokens) =>
  coreResolveTokens({ mintLocalToken, ...options }, cliCloudTokens);

export const runSeed: typeof coreRunSeed = (options, cliCloudTokens) =>
  coreRunSeed({ mintLocalToken, ...options }, cliCloudTokens);

/**
 * The core seed, then (local only, ADR-17) the sample fund of `seed-fund.ts`: a donation account
 * under "Quỹ" with four donations. Not run with `--auth cloud`: see seed-fund.ts.
 */
export async function runSeedCli(argv: string[], io?: SeedCliIo): Promise<number> {
  const mint = io?.mintLocalToken ?? mintLocalToken;
  const code = await coreRunSeedCli(argv, { ...io, mintLocalToken: mint });
  if (code !== 0) return code;
  const args = parseCliArgs(argv);
  if (args.help || args.authMode !== 'local') return code;
  const keyDir = args.keyDir ? resolve(io?.cwd ?? process.cwd(), args.keyDir) : undefined;
  try {
    const report = await runFundSeed({
      baseUrl: args.baseUrl,
      mint: (role, sub) => mint(role, sub, keyDir),
    });
    if (!args.quiet)
      (io?.stdout ?? (text => process.stdout.write(text)))(`${formatFundReport(report)}\n`);
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    (io?.stderr ?? (text => process.stderr.write(text)))(`Error (sample fund): ${msg}\n`);
    return 1;
  }
}

if (require.main === module) {
  void runSeedCli(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}
