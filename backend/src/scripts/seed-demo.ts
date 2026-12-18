import { readFileSync } from 'node:fs';
import { DEFAULT_KEY_DIR, mintDevToken } from './dev-auth';
import { counterDeposit, requestJson, SeedError } from './seed-core';
import {
  checkingOf,
  formatFundReport,
  runFundSeed,
  SEED_DONORS,
  SEED_FUND,
  type SeedFundCustomer,
} from './seed-fund';
import { SAMPLE_TRANSACTION_PIN } from '../common/id-card/id-card-sample';

/**
 * Demo scenes for an environment that is already seeded: the sample fund with its donors, a money
 * loop of three people (LAYERING_CYCLE) and one payer who reaches one receiver through five accounts
 * (SMURF_GATHER). Only the public API; every step has a fixed idempotency key, so it can be run again.
 *
 *   npm run seed:demo -- --url http://localhost:3000                       (local auth)
 *   npm run seed:demo -- --url <web_url> --tokens <file>                   (AWS dev)
 *
 * `<file>` is what `infra/scripts/loadgen-fanin-users.mjs create 13 <file>` writes: `{ operator, users }`
 * with at least 15 customers. `... delete` removes those Cognito users after the demo.
 */
const person = (n: number, fullName: string): SeedFundCustomer => ({
  sub: `demo-scene-${n}`,
  fullName,
  idCard: {
    dateOfBirth: `1988-03-${10 + n}`,
    gender: n % 2 ? 'MALE' : 'FEMALE',
    province: '001',
    serial: `7002${10 + n}`,
    permanentAddress: `Số ${n} Đường Mẫu, Phường Mẫu, Hà Nội`,
  },
  phoneNumber: `09010002${10 + n}`,
});

const LOOP = [person(1, 'Vũ Văn Mẫu'), person(2, 'Bùi Thị Mẫu'), person(3, 'Đặng Văn Thử')];
const PAYER = person(4, 'Hồ Thị Thử');
const MULES = ['Ngô Văn Mẫu', 'Dương Thị Mẫu', 'Lý Văn Thử', 'Mai Thị Thử', 'Trịnh Văn Mẫu'].map(
  (name, i) => person(5 + i, name),
);
const RECEIVER = person(10, 'Đinh Văn Mẫu');
const PEOPLE = [SEED_FUND, ...SEED_DONORS, ...LOOP, PAYER, ...MULES, RECEIVER];

type Minter = (role: 'operator' | 'customer', sub: string) => Promise<string>;

/** The customers of the file, in order, play the people above. */
function fileMinter(path: string): Minter {
  const file = JSON.parse(readFileSync(path, 'utf8')) as {
    operator: string;
    users: Record<string, string>;
  };
  const tokens = Object.values(file.users);
  if (tokens.length < PEOPLE.length)
    throw new Error(`${path} has ${tokens.length} customers, ${PEOPLE.length} are needed`);
  return (role, sub) =>
    Promise.resolve(
      role === 'operator' ? file.operator : tokens[PEOPLE.findIndex(p => p.sub === sub)],
    );
}

async function run(baseUrl: string, mint: Minter): Promise<void> {
  process.stdout.write(`${formatFundReport(await runFundSeed({ baseUrl, mint }))}\n`);

  let step = 0;
  const key = () => `70000000-0000-4000-8000-0000000002${String(step++).padStart(2, '0')}`;
  const operator = await mint('operator', 'demo-operator');
  const open = async (p: SeedFundCustomer) => {
    const token = await mint('customer', p.sub);
    const { id, accountNumber } = await checkingOf(baseUrl, token, p);
    return { token, id, accountNumber };
  };
  type Party = Awaited<ReturnType<typeof open>>;
  const deposit = (to: Party, amount: string) =>
    counterDeposit(baseUrl, operator, to, amount, key());
  const pay = (from: Party, to: Party, amount: string) =>
    requestJson(
      `${baseUrl}/v1/transfers`,
      'POST',
      from.token,
      {
        fromAccountId: from.id,
        toAccountId: to.id,
        amount,
        transactionPin: SAMPLE_TRANSACTION_PIN,
      },
      key(),
    );

  const loop: Party[] = [];
  for (const p of LOOP) loop.push(await open(p));
  // ADR-27: not above ten million, so no emailed code is asked (a seed cannot read mail in the cloud).
  await deposit(loop[0], '10000000');
  await pay(loop[0], loop[1], '10000000');
  await pay(loop[1], loop[2], '9850000');
  await pay(loop[2], loop[0], '9700000');
  process.stdout.write('Money loop of 3 people: sent\n');

  const payer = await open(PAYER);
  const receiver = await open(RECEIVER);
  // ADR-27: one payer's total of the day stays at 20 million, so no emailed code is asked either.
  await deposit(payer, '20000000');
  const mules: Party[] = [];
  for (const p of MULES) mules.push(await open(p));
  for (const mule of mules) await pay(payer, mule, '4000000');
  for (const mule of mules) await pay(mule, receiver, '3900000');
  process.stdout.write('Gathering through 5 accounts: sent\n');
}

const option = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};

/** The API allows 100 requests a minute per IP: wait for the next window and run every step again. */
async function main(): Promise<void> {
  const baseUrl = (option('--url') ?? 'http://localhost:3000').replace(/\/+$/, '');
  const tokens = option('--tokens');
  const mint: Minter = tokens
    ? fileMinter(tokens)
    : (role, sub) => mintDevToken({ role, sub, dir: DEFAULT_KEY_DIR });
  for (let attempt = 1; ; attempt++) {
    try {
      return await run(baseUrl, mint);
    } catch (error) {
      if (!(error instanceof SeedError && error.status === 429) || attempt === 4) throw error;
      process.stdout.write('Rate limited, trying again in a minute\n');
      await new Promise(resolve => setTimeout(resolve, 61_000));
    }
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
