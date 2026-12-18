import { resolve } from 'node:path';
import {
  SAMPLE_TRANSACTION_PIN,
  sampleIdCardQr,
  type SampleIdCard,
} from '@common/id-card/id-card-sample';
import { cashCountOf } from '@common/money/cash-count';

/**
 * BL-252: phần lõi của seed, KHÔNG import `dev-auth` (công cụ ký token, bị loại khỏi image production theo ADR-06).
 * Hai điểm vào dùng chung lõi này:
 *   - `seed.ts`       (ts-node, máy dev): thêm đường `--auth local` bằng cách tiêm `mintLocalToken`; không vào image.
 *   - `seed-cloud.ts` (biên dịch vào `dist/`, chạy trong task ECS `dbs-seed`): chỉ `--auth cloud`.
 * Gọi `--auth local` mà không tiêm `mintLocalToken` thì báo lỗi rõ ràng thay vì tự ký token.
 */

export const OPERATOR_SUB = 'demo-operator';

export interface SeedCustomerAccountPlan {
  type: 'CHECKING' | 'SAVINGS';
  initialDeposit: string;
  depositIdempotencyKey: string;
}

export interface SeedCustomerPlan {
  sub: string;
  fullName: string;
  /** The made-up ID card the customer signs up with (fixed, so a re-run sends the same card). */
  idCard: Omit<SampleIdCard, 'fullName'>;
  phoneNumber: string;
  accounts: SeedCustomerAccountPlan[];
}

export interface SeedTransferPlan {
  fromSub: string;
  fromAccountType: 'CHECKING' | 'SAVINGS';
  toSub: string;
  toAccountType: 'CHECKING' | 'SAVINGS';
  amount: string;
  idempotencyKey: string;
}

export const SEED_CUSTOMERS: readonly SeedCustomerPlan[] = [
  {
    sub: 'demo-customer-minh-anh',
    fullName: 'Nguyễn Minh Anh',
    idCard: {
      dateOfBirth: '1994-05-12',
      gender: 'FEMALE',
      province: '001',
      serial: '700001',
      permanentAddress: 'Số 12 Phố Mẫu, Phường Mẫu, Hà Nội',
    },
    phoneNumber: '0901000001',
    accounts: [
      {
        type: 'CHECKING',
        initialDeposit: '50000000',
        depositIdempotencyKey: '70000000-0000-4000-8000-000000000001',
      },
      {
        type: 'SAVINGS',
        initialDeposit: '20000000',
        depositIdempotencyKey: '70000000-0000-4000-8000-000000000002',
      },
    ],
  },
  {
    sub: 'demo-customer-thu-ha',
    fullName: 'Trần Thu Hà',
    idCard: {
      dateOfBirth: '1998-09-03',
      gender: 'FEMALE',
      province: '079',
      serial: '700002',
      permanentAddress: 'Số 34 Đường Mẫu, Phường Mẫu, TP Hồ Chí Minh',
    },
    phoneNumber: '0901000002',
    accounts: [
      {
        type: 'CHECKING',
        initialDeposit: '10000000',
        depositIdempotencyKey: '70000000-0000-4000-8000-000000000003',
      },
    ],
  },
  {
    sub: 'demo-customer-van-binh',
    fullName: 'Nguyễn Văn Bình',
    idCard: {
      dateOfBirth: '1990-01-20',
      gender: 'MALE',
      province: '048',
      serial: '700003',
      permanentAddress: 'Số 56 Đường Mẫu, Phường Mẫu, Đà Nẵng',
    },
    phoneNumber: '0901000003',
    accounts: [
      {
        type: 'CHECKING',
        initialDeposit: '5000000',
        depositIdempotencyKey: '70000000-0000-4000-8000-000000000004',
      },
    ],
  },
] as const;

export const SEED_TRANSFERS: readonly SeedTransferPlan[] = [
  {
    fromSub: 'demo-customer-minh-anh',
    fromAccountType: 'CHECKING',
    toSub: 'demo-customer-thu-ha',
    toAccountType: 'CHECKING',
    amount: '2000000',
    idempotencyKey: '70000000-0000-4000-8000-000000000005',
  },
  {
    fromSub: 'demo-customer-thu-ha',
    fromAccountType: 'CHECKING',
    toSub: 'demo-customer-van-binh',
    toAccountType: 'CHECKING',
    amount: '500000',
    idempotencyKey: '70000000-0000-4000-8000-000000000006',
  },
] as const;

export interface SeedTokens {
  operator: string;
  customers: Record<string, string>;
}

/** Ký token dev cho `--auth local`; `keyDir` undefined nghĩa là thư mục mặc định của dev-auth. */
export type LocalTokenMinter = (
  role: 'operator' | 'customer',
  sub: string,
  keyDir: string | undefined,
) => Promise<string>;

export interface SeedOptions {
  baseUrl: string;
  authMode?: 'local' | 'cloud';
  keyDir?: string;
  /** Chỉ `seed.ts` (máy dev) tiêm hàm này; bản biên dịch vào image không có. */
  mintLocalToken?: LocalTokenMinter;
  tokens?: SeedTokens;
  quiet?: boolean;
}

export interface SeedAccountResult {
  id: string;
  accountNumber: string;
  type: 'CHECKING' | 'SAVINGS';
  status: string;
  reused: boolean;
  finalBalance: string;
}

export interface SeedCustomerResult {
  sub: string;
  fullName: string;
  customerId: string;
  accounts: SeedAccountResult[];
}

/** Status of a step that the seed did not send because the balance already shows its effect. */
export const SEED_STEP_SKIPPED = 'SKIPPED_ALREADY_APPLIED';

export interface SeedDepositResult {
  toAccountId: string;
  amount: string;
  /** The `counter-deposit` run; `null` when the step was skipped (nothing was sent). */
  instanceId: string | null;
  status: string;
  /** BL-213: the balance already reflected this deposit, so it was not sent again. */
  skipped?: boolean;
}

export interface SeedTransferResult {
  fromAccountId: string;
  toAccountId: string;
  amount: string;
  transferId: string | null;
  status: string;
  skipped?: boolean;
}

export interface SeedReport {
  baseUrl: string;
  customers: SeedCustomerResult[];
  deposits: SeedDepositResult[];
  transfers: SeedTransferResult[];
  /** ADR-28: the transfer of this run a sample request was made about; `null` when none was sent. */
  disputedTransferId: string | null;
}

export class SeedError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly responseBody?: unknown,
  ) {
    super(message);
    this.name = 'SeedError';
  }
}

interface RawAccountDto {
  id: string;
  accountNumber: string;
  type: 'CHECKING' | 'SAVINGS' | 'SYSTEM';
  status: string;
  balance?: string;
  createdAt?: string;
}

interface RawCustomerProfileDto {
  id: string;
  fullName: string;
  createdAt: string;
}

interface RawTransferResultDto {
  transferId: string;
  status: string;
}

function cleanBaseUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

export async function requestJson<T>(
  url: string,
  method: string,
  token: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (idempotencyKey !== undefined) {
    headers['Idempotency-Key'] = idempotencyKey;
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SeedError(`Network request failed for ${method} ${url}: ${message}`);
  }

  const rawText = await response.text();
  let parsed: unknown;
  try {
    parsed = rawText.length > 0 ? JSON.parse(rawText) : null;
  } catch {
    parsed = rawText;
  }

  if (!response.ok) {
    const errorDetail =
      typeof parsed === 'string'
        ? parsed
        : typeof parsed === 'object' && parsed !== null
          ? JSON.stringify(parsed)
          : response.statusText;
    throw new SeedError(
      `HTTP ${response.status} ${response.statusText} from ${method} ${url}: ${errorDetail}`,
      response.status,
      parsed,
    );
  }

  return { status: response.status, data: parsed as T };
}

function errorCodeOf(error: SeedError): unknown {
  return (error.responseBody as { errorCode?: unknown } | null)?.errorCode;
}

function subjectOf(token: string): string {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as {
      sub?: unknown;
    };
    return typeof payload.sub === 'string' ? payload.sub : OPERATOR_SUB;
  } catch {
    return OPERATOR_SUB;
  }
}

/**
 * Puts money into an account the way the counter does (ADR-25): starts the `counter-deposit`
 * workflow as a maker. Demo amounts are below the approval threshold, so the answer must already be
 * COMPLETED; anything else stops the caller.
 */
/** Who the seed says handed the cash in; the `counter-deposit` form always asks. */
const SEED_PAYER = { payerName: 'Dữ liệu mẫu', payerIdNumber: '000000000000' };

/** The signed slip the `counter-deposit` form asks for, uploaded as the operator of the seed. */
async function uploadSeedSlip(baseUrl: string, token: string): Promise<string> {
  const form = new FormData();
  form.append(
    'file',
    new Blob(['%PDF-1.4\nseed\n%%EOF'], { type: 'application/pdf' }),
    'giay-nop-tien.pdf',
  );
  const url = `${baseUrl}/v1/workflow-files`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const text = await response.text();
  if (response.status !== 201) {
    throw new SeedError(`HTTP ${response.status} from POST ${url}: ${text}`, response.status);
  }
  return (JSON.parse(text) as { id: string }).id;
}

export async function counterDeposit(
  baseUrl: string,
  token: string,
  account: { accountNumber: string },
  amount: string,
  idempotencyKey: string,
): Promise<{ instanceId: string }> {
  let data: { instanceId: string; status: string };
  try {
    ({ data } = await requestJson<{ instanceId: string; status: string }>(
      `${baseUrl}/v1/workflows/counter-deposit/start`,
      'POST',
      token,
      {
        input: {
          accountNumber: account.accountNumber,
          amount,
          cashCount: cashCountOf(BigInt(amount)),
          ...SEED_PAYER,
          depositSlip: await uploadSeedSlip(baseUrl, token),
        },
      },
      idempotencyKey,
    ));
  } catch (error) {
    const body =
      error instanceof SeedError ? (error.responseBody as { errorCode?: string }) : undefined;
    if (error instanceof SeedError && body?.errorCode === 'STAFF_NOT_REGISTERED') {
      throw new SeedError(
        `${error.message}\nThe operator of the seed is not a registered maker. ` +
          `Local: npm run auth:dev-token -- --role operator --kind maker --sub ${subjectOf(token)} ` +
          `(with DATABASE_URL set). Cloud: infra/scripts/seed-staff-directory.sh.`,
        error.status,
        error.responseBody,
      );
    }
    throw error;
  }
  if (data.status !== 'COMPLETED') {
    throw new SeedError(
      `Deposit of ${amount} to ${account.accountNumber} did not complete: counter-deposit run ` +
        `${data.instanceId} is ${data.status}. Open the run to see why.`,
    );
  }
  return { instanceId: data.instanceId };
}

export async function resolveTokens(
  options: SeedOptions,
  cliCloudTokens?: {
    operatorToken?: string;
    customer1Token?: string;
    customer2Token?: string;
    customer3Token?: string;
  },
): Promise<SeedTokens> {
  if (options.tokens) {
    return options.tokens;
  }

  const authMode = options.authMode ?? 'local';
  if (authMode === 'local') {
    const mint = options.mintLocalToken;
    if (!mint) {
      throw new SeedError(
        'Local auth (--auth local) is not available in this build: it signs dev tokens, which the production image does not carry. Use --auth cloud with the DBS_*_TOKEN variables.',
      );
    }
    const operator = await mint('operator', OPERATOR_SUB, options.keyDir);
    const customers: Record<string, string> = {};
    for (const customer of SEED_CUSTOMERS) {
      customers[customer.sub] = await mint('customer', customer.sub, options.keyDir);
    }
    return { operator, customers };
  }

  // Cloud mode
  // BL-252: biến môi trường là đường chính (token trên argv lộ qua `ps` và lịch sử shell); cờ `--*-token` chỉ còn
  // là phương án dự phòng đã lỗi thời (runSeedCli cảnh báo). Biến rỗng coi như chưa đặt.
  const operator = process.env.DBS_OPERATOR_TOKEN || cliCloudTokens?.operatorToken;
  const c1 = process.env.DBS_CUSTOMER_1_TOKEN || cliCloudTokens?.customer1Token;
  const c2 = process.env.DBS_CUSTOMER_2_TOKEN || cliCloudTokens?.customer2Token;
  const c3 = process.env.DBS_CUSTOMER_3_TOKEN || cliCloudTokens?.customer3Token;

  if (!operator) {
    throw new SeedError(
      'Missing operator token for cloud auth. Set DBS_OPERATOR_TOKEN (the deprecated --operator-token flag also works).',
    );
  }
  if (!c1 || !c2 || !c3) {
    throw new SeedError(
      'Missing customer tokens for cloud auth. Set DBS_CUSTOMER_1_TOKEN, DBS_CUSTOMER_2_TOKEN and DBS_CUSTOMER_3_TOKEN (the deprecated --customer{1,2,3}-token flags also work).',
    );
  }

  return {
    operator,
    customers: {
      'demo-customer-minh-anh': c1,
      'demo-customer-thu-ha': c2,
      'demo-customer-van-binh': c3,
    },
  };
}

const accountKey = (sub: string, type: string): string => `${sub}:${type}`;

export interface SeedBalanceTrail {
  /** Per account: the balances it passes through, index 0 = empty, 1 = after the deposit, then one per transfer that touches it. */
  trails: Map<string, bigint[]>;
  /** Per transfer: the index in the trail of the sender and of the receiver once that transfer is applied. */
  transferPositions: { from: number; to: number }[];
}

/**
 * BL-213: the seed decides from the balance whether a step already happened, so it must know which
 * balance each step leaves behind. Deposits come first, then the transfers in order (the order
 * `runSeed` executes them in).
 */
export function planBalanceTrail(
  customers: readonly SeedCustomerPlan[] = SEED_CUSTOMERS,
  transfers: readonly SeedTransferPlan[] = SEED_TRANSFERS,
): SeedBalanceTrail {
  const trails = new Map<string, bigint[]>();
  for (const customer of customers) {
    for (const account of customer.accounts) {
      trails.set(accountKey(customer.sub, account.type), [0n, BigInt(account.initialDeposit)]);
    }
  }
  const transferPositions = transfers.map(transfer => {
    const fromKey = accountKey(transfer.fromSub, transfer.fromAccountType);
    const toKey = accountKey(transfer.toSub, transfer.toAccountType);
    const fromTrail = trails.get(fromKey);
    const toTrail = trails.get(toKey);
    if (!fromTrail || !toTrail) {
      throw new SeedError(
        `Transfer plan references an account missing from the plan: ${fromKey} -> ${toKey}`,
      );
    }
    const amount = BigInt(transfer.amount);
    fromTrail.push(fromTrail[fromTrail.length - 1] - amount);
    toTrail.push(toTrail[toTrail.length - 1] + amount);
    return { from: fromTrail.length - 1, to: toTrail.length - 1 };
  });
  return { trails, transferPositions };
}

function divergence(what: string, key: string, balance: bigint, trail: bigint[]): SeedError {
  return new SeedError(
    `Seed stopped before ${what}: the balance of ${key} is ${balance}, which is not one of the ` +
      `balances the demo plan passes through (${trail.join(', ')}). Something else changed this ` +
      `account, so the seed cannot tell which steps already ran and will not move money. ` +
      `Rebuild the database (or fix the account) and run the seed again.`,
  );
}

export async function runSeed(
  options: SeedOptions,
  cliCloudTokens?: {
    operatorToken?: string;
    customer1Token?: string;
    customer2Token?: string;
    customer3Token?: string;
  },
): Promise<SeedReport> {
  const baseUrl = cleanBaseUrl(options.baseUrl);
  const tokens = await resolveTokens(options, cliCloudTokens);

  const customerResults: SeedCustomerResult[] = [];
  const accountLookup = new Map<string, SeedAccountResult>(); // `${sub}:${type}` -> account result

  // 1. Onboarding & Account setup
  for (const plan of SEED_CUSTOMERS) {
    const customerToken = tokens.customers[plan.sub];
    if (!customerToken) {
      throw new SeedError(`No token provided for customer ${plan.sub}`);
    }

    // Sign-up: POST /v1/customers/me with the made-up ID card QR (the name comes from the card)
    const profileRes = await requestJson<RawCustomerProfileDto>(
      `${baseUrl}/v1/customers/me`,
      'POST',
      customerToken,
      {
        idCardQr: sampleIdCardQr({ ...plan.idCard, fullName: plan.fullName }),
        phoneNumber: plan.phoneNumber,
        // ADR-18: every demo customer gets the same documented PIN (docs/demos); a customer who
        // signs up for real picks their own.
        transactionPin: SAMPLE_TRANSACTION_PIN,
      },
    );
    const customerId = profileRes.data.id;

    // List existing accounts: GET /v1/accounts
    const accountsListRes = await requestJson<RawAccountDto[]>(
      `${baseUrl}/v1/accounts`,
      'GET',
      customerToken,
    );

    // Sort accounts deterministically: createdAt ASC, id ASC
    const existingAccounts = (accountsListRes.data || []).slice().sort((a, b) => {
      const timeCmp = (a.createdAt || '').localeCompare(b.createdAt || '');
      if (timeCmp !== 0) return timeCmp;
      return a.id.localeCompare(b.id);
    });

    const accountResults: SeedAccountResult[] = [];

    for (const accPlan of plan.accounts) {
      const match = existingAccounts.find(a => a.type === accPlan.type);
      let accountId: string;
      let accountNumber: string;
      let status: string;
      let reused: boolean;

      if (match) {
        accountId = match.id;
        accountNumber = match.accountNumber;
        status = match.status;
        reused = true;
      } else {
        const openRes = await requestJson<RawAccountDto>(
          `${baseUrl}/v1/accounts`,
          'POST',
          customerToken,
          { type: accPlan.type },
        );
        accountId = openRes.data.id;
        accountNumber = openRes.data.accountNumber;
        status = openRes.data.status;
        reused = false;
        existingAccounts.push(openRes.data);
      }

      const accResult: SeedAccountResult = {
        id: accountId,
        accountNumber,
        type: accPlan.type,
        status,
        reused,
        finalBalance: '0',
      };
      accountResults.push(accResult);
      accountLookup.set(`${plan.sub}:${accPlan.type}`, accResult);
    }

    customerResults.push({
      sub: plan.sub,
      fullName: plan.fullName,
      customerId,
      accounts: accountResults,
    });
  }

  // BL-213: the fixed Idempotency-Key only protects a re-run until the key row is cleaned up
  // (DBS-136, 7 days by default). So each step first reads the balance through the API and
  // compares it with the balances the plan passes through: a step whose effect is already there
  // is skipped, a balance outside the plan stops the seed before it moves any money.
  const { trails, transferPositions } = planBalanceTrail();
  const readBalance = async (sub: string, accountId: string): Promise<bigint> => {
    const token = tokens.customers[sub];
    if (!token) {
      throw new SeedError(`No token provided for customer ${sub}`);
    }
    const res = await requestJson<RawAccountDto[]>(`${baseUrl}/v1/accounts`, 'GET', token);
    const match = (res.data || []).find(a => a.id === accountId);
    if (!match || match.balance === undefined) {
      throw new SeedError(`Cannot read the balance of account ${accountId} (${sub}) from the API`);
    }
    return BigInt(match.balance);
  };
  const positionOf = (
    what: string,
    sub: string,
    type: string,
    balance: bigint,
  ): { position: number; trail: bigint[] } => {
    const key = accountKey(sub, type);
    const trail = trails.get(key);
    if (!trail) {
      throw new SeedError(`Account ${key} is not part of the demo plan`);
    }
    const position = trail.indexOf(balance);
    if (position < 0) {
      throw divergence(what, key, balance, trail);
    }
    return { position, trail };
  };

  // 2. Operator deposits
  const depositResults: SeedDepositResult[] = [];
  for (const plan of SEED_CUSTOMERS) {
    for (const accPlan of plan.accounts) {
      const acc = accountLookup.get(accountKey(plan.sub, accPlan.type));
      if (!acc) {
        throw new SeedError(`Missing account lookup for ${plan.sub}:${accPlan.type}`);
      }

      const balance = await readBalance(plan.sub, acc.id);
      const { position } = positionOf('the deposit', plan.sub, accPlan.type, balance);
      if (position >= 1) {
        // Balance already past "empty": the deposit (or what followed it) is in the ledger.
        depositResults.push({
          toAccountId: acc.id,
          amount: accPlan.initialDeposit,
          instanceId: null,
          status: SEED_STEP_SKIPPED,
          skipped: true,
        });
        continue;
      }

      const { instanceId } = await counterDeposit(
        baseUrl,
        tokens.operator,
        acc,
        accPlan.initialDeposit,
        accPlan.depositIdempotencyKey,
      );

      depositResults.push({
        toAccountId: acc.id,
        amount: accPlan.initialDeposit,
        instanceId,
        status: 'COMPLETED',
      });
    }
  }

  // 3. Customer transfers
  const transferResults: SeedTransferResult[] = [];
  for (const [index, txPlan] of SEED_TRANSFERS.entries()) {
    const fromAcc = accountLookup.get(`${txPlan.fromSub}:${txPlan.fromAccountType}`);
    const toAcc = accountLookup.get(`${txPlan.toSub}:${txPlan.toAccountType}`);
    if (!fromAcc) {
      throw new SeedError(
        `Source account not found for transfer: ${txPlan.fromSub}:${txPlan.fromAccountType}`,
      );
    }
    if (!toAcc) {
      throw new SeedError(
        `Destination account not found for transfer: ${txPlan.toSub}:${txPlan.toAccountType}`,
      );
    }

    const senderToken = tokens.customers[txPlan.fromSub];
    if (!senderToken) {
      throw new SeedError(`No token provided for sender customer ${txPlan.fromSub}`);
    }

    const expected = transferPositions[index];
    const label = `transfer #${index + 1}`;
    const from = positionOf(
      label,
      txPlan.fromSub,
      txPlan.fromAccountType,
      await readBalance(txPlan.fromSub, fromAcc.id),
    );
    const to = positionOf(
      label,
      txPlan.toSub,
      txPlan.toAccountType,
      await readBalance(txPlan.toSub, toAcc.id),
    );
    const fromDone = from.position >= expected.from;
    const toDone = to.position >= expected.to;
    if (fromDone !== toDone) {
      throw new SeedError(
        `Seed stopped before ${label}: the sender ${accountKey(txPlan.fromSub, txPlan.fromAccountType)} ` +
          `${fromDone ? 'already shows' : 'does not show'} the transfer but the receiver ` +
          `${accountKey(txPlan.toSub, txPlan.toAccountType)} ${toDone ? 'does' : 'does not'}. ` +
          `The two sides disagree, so the seed will not move money. Rebuild the database and run the seed again.`,
      );
    }
    if (fromDone && toDone) {
      transferResults.push({
        fromAccountId: fromAcc.id,
        toAccountId: toAcc.id,
        amount: txPlan.amount,
        transferId: null,
        status: SEED_STEP_SKIPPED,
        skipped: true,
      });
      continue;
    }

    const transferRes = await requestJson<RawTransferResultDto>(
      `${baseUrl}/v1/transfers`,
      'POST',
      senderToken,
      {
        fromAccountId: fromAcc.id,
        toAccountId: toAcc.id,
        amount: txPlan.amount,
        transactionPin: SAMPLE_TRANSACTION_PIN,
      },
      txPlan.idempotencyKey,
    );

    transferResults.push({
      fromAccountId: fromAcc.id,
      toAccountId: toAcc.id,
      amount: txPlan.amount,
      transferId: transferRes.data.transferId,
      status: transferRes.data.status,
    });
  }

  // ADR-28: one request waiting in the demo maker's tasks, about a transfer this run sent.
  const sampled = transferResults.findIndex(t => t.transferId !== null && t.status === 'COMPLETED');
  let disputedTransferId = sampled < 0 ? null : transferResults[sampled].transferId;
  if (disputedTransferId) {
    try {
      await requestJson<unknown>(
        `${baseUrl}/v1/transfers/${disputedTransferId}/dispute`,
        'POST',
        tokens.customers[SEED_TRANSFERS[sampled].fromSub],
        { reason: 'WRONG_AMOUNT', description: 'Yêu cầu tra soát mẫu: cần đối chiếu lại số tiền.' },
        `seed-dispute-${disputedTransferId}`,
      );
    } catch (error) {
      // The flow needs a checker too, and the cloud demo makes that one by hand: the seed goes on.
      if (!(error instanceof SeedError) || errorCodeOf(error) !== 'WORKFLOW_NO_ASSIGNEE')
        throw error;
      disputedTransferId = null;
    }
  }

  // 4. Update final balances
  for (const cust of customerResults) {
    const token = tokens.customers[cust.sub];
    const latestAccounts = await requestJson<RawAccountDto[]>(
      `${baseUrl}/v1/accounts`,
      'GET',
      token,
    );
    for (const acc of cust.accounts) {
      const match = latestAccounts.data.find(a => a.id === acc.id);
      if (match && match.balance !== undefined) {
        acc.finalBalance = String(match.balance);
      }
    }
  }

  return {
    baseUrl,
    customers: customerResults,
    deposits: depositResults,
    transfers: transferResults,
    disputedTransferId,
  };
}

export interface SeedCliIo {
  /** Xem SeedOptions.mintLocalToken. */
  mintLocalToken?: LocalTokenMinter;
  nodeEnv?: string;
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export interface ParsedCliArgs {
  help: boolean;
  baseUrl: string;
  authMode: 'local' | 'cloud';
  keyDir?: string;
  operatorToken?: string;
  customer1Token?: string;
  customer2Token?: string;
  customer3Token?: string;
  quiet: boolean;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  let help = false;
  let quiet = false;
  let baseUrl = process.env.DBS_API_URL || process.env.API_URL || 'http://127.0.0.1:3000';
  let authMode: 'local' | 'cloud' =
    process.env.AUTH_MODE === 'cognito' || process.env.AUTH_MODE === 'cloud' ? 'cloud' : 'local';
  let keyDir: string | undefined;
  let operatorToken: string | undefined;
  let customer1Token: string | undefined;
  let customer2Token: string | undefined;
  let customer3Token: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--quiet' || arg === '-q') {
      quiet = true;
    } else if (arg === '--url') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new SeedError('--url requires a URL parameter');
      baseUrl = val;
    } else if (arg === '--auth') {
      const val = argv[++i];
      if (val !== 'local' && val !== 'cloud') {
        throw new SeedError('--auth must be "local" or "cloud"');
      }
      authMode = val;
    } else if (arg === '--key-dir') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new SeedError('--key-dir requires a directory path');
      keyDir = val;
    } else if (arg === '--operator-token') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new SeedError('--operator-token requires a token');
      operatorToken = val;
    } else if (arg === '--customer1-token') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new SeedError('--customer1-token requires a token');
      customer1Token = val;
    } else if (arg === '--customer2-token') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new SeedError('--customer2-token requires a token');
      customer2Token = val;
    } else if (arg === '--customer3-token') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new SeedError('--customer3-token requires a token');
      customer3Token = val;
    } else {
      throw new SeedError(`Unknown CLI argument: ${arg}`);
    }
  }

  return {
    help,
    baseUrl,
    authMode,
    keyDir,
    operatorToken,
    customer1Token,
    customer2Token,
    customer3Token,
    quiet,
  };
}

export function printHelp(): string {
  return [
    'Digital Banking Simulator — Demo Data Seed Script (DBS-70)',
    '',
    'Usage: npm run seed -- [options]',
    '',
    'Options:',
    '  --url <url>              API base URL (default: http://127.0.0.1:3000 or DBS_API_URL)',
    '  --auth <local|cloud>     Authentication mode: local | cloud (default: local)',
    '  --key-dir <path>         Local JWT signing key directory (default: .auth-local)',
    '  --operator-token <jwt>   DEPRECATED, use DBS_OPERATOR_TOKEN (a token on argv shows up in `ps`)',
    '  --customer1-token <jwt>  DEPRECATED, use DBS_CUSTOMER_1_TOKEN',
    '  --customer2-token <jwt>  DEPRECATED, use DBS_CUSTOMER_2_TOKEN',
    '  --customer3-token <jwt>  DEPRECATED, use DBS_CUSTOMER_3_TOKEN',
    '  --quiet, -q              Suppress summary output on success',
    '  --help, -h               Show this help message',
    '',
    'Environment variables:',
    '  DBS_API_URL / API_URL    Default API base URL',
    '  AUTH_MODE                Set to "local" or "cognito" (mapped to cloud)',
    '  DBS_OPERATOR_TOKEN       Operator token for cloud auth (required; wins over the flag)',
    '  DBS_CUSTOMER_1_TOKEN     Customer 1 token, Nguyễn Minh Anh (required for cloud)',
    '  DBS_CUSTOMER_2_TOKEN     Customer 2 token, Trần Thu Hà (required for cloud)',
    '  DBS_CUSTOMER_3_TOKEN     Customer 3 token, Nguyễn Văn Bình (required for cloud)',
    '                           Get them with infra/scripts/demo-token.sh --role operator|customer1|customer2|customer3',
    '',
  ].join('\n');
}

export function formatReport(report: SeedReport): string {
  const lines: string[] = [];
  lines.push('============================================================');
  lines.push('Digital Banking Simulator — Demo Seed Complete (DBS-70)');
  lines.push(`API Base URL: ${report.baseUrl}`);
  lines.push('============================================================');
  lines.push('');
  lines.push('CUSTOMERS & ACCOUNTS:');

  for (const c of report.customers) {
    lines.push(`• ${c.fullName} (${c.sub})`);
    lines.push(`  Customer ID: ${c.customerId}`);
    for (const a of c.accounts) {
      const state = a.reused ? 'Reused' : 'Created';
      const formattedBalance = `${Number(a.finalBalance).toLocaleString('vi-VN')} VND`;
      lines.push(`  - [${a.type}] ${a.id} (${state}, Balance: ${formattedBalance})`);
    }
  }

  lines.push('');
  lines.push(`OPERATOR DEPOSITS (${report.deposits.length} transactions):`);
  for (const d of report.deposits) {
    const amountStr = `${Number(d.amount).toLocaleString('vi-VN')} VND`;
    const run = d.skipped ? 'skipped (balance already reflects it)' : d.instanceId;
    lines.push(`• Target: ${d.toAccountId} | Amount: ${amountStr} | Run: ${run}`);
  }

  lines.push('');
  lines.push(`CUSTOMER TRANSFERS (${report.transfers.length} transactions):`);
  for (const t of report.transfers) {
    const amountStr = `${Number(t.amount).toLocaleString('vi-VN')} VND`;
    const note = t.skipped ? ' | skipped (balance already reflects it)' : '';
    lines.push(`• From: ${t.fromAccountId} -> To: ${t.toAccountId} | Amount: ${amountStr}${note}`);
  }

  if (report.disputedTransferId) {
    lines.push('');
    lines.push(`SAMPLE DISPUTE: transfer ${report.disputedTransferId}`);
  }

  lines.push('');
  lines.push(
    'Re-run safe: each deposit/transfer is sent only when the API balance shows it has not happened yet, so it holds even after the Idempotency-Key rows were cleaned up.',
  );
  lines.push('Ledger invariant: System funding covers all deposits; total ledger balance = 0.');
  lines.push('============================================================');
  return lines.join('\n');
}

export async function runSeedCli(argv: string[], io?: SeedCliIo): Promise<number> {
  const stdout = io?.stdout ?? (text => process.stdout.write(text));
  const stderr = io?.stderr ?? (text => process.stderr.write(text));
  const cwd = io?.cwd ?? process.cwd();

  try {
    const args = parseCliArgs(argv);
    if (args.help) {
      stdout(`${printHelp()}\n`);
      return 0;
    }

    const usedFlags = (
      [
        ['--operator-token', args.operatorToken],
        ['--customer1-token', args.customer1Token],
        ['--customer2-token', args.customer2Token],
        ['--customer3-token', args.customer3Token],
      ] as const
    )
      .filter(([, value]) => value !== undefined)
      .map(([flag]) => flag);
    if (usedFlags.length > 0) {
      // Chỉ nêu tên cờ, không bao giờ in giá trị token.
      stderr(
        `Warning: ${usedFlags.join(', ')} is deprecated: a token on the command line is visible in \`ps\` and shell history. ` +
          'Use DBS_OPERATOR_TOKEN and DBS_CUSTOMER_{1,2,3}_TOKEN instead.\n',
      );
    }

    const report = await runSeed(
      {
        baseUrl: args.baseUrl,
        authMode: args.authMode,
        keyDir: args.keyDir ? resolve(cwd, args.keyDir) : undefined,
        mintLocalToken: io?.mintLocalToken,
        quiet: args.quiet,
      },
      {
        operatorToken: args.operatorToken,
        customer1Token: args.customer1Token,
        customer2Token: args.customer2Token,
        customer3Token: args.customer3Token,
      },
    );

    if (!args.quiet) {
      stdout(`${formatReport(report)}\n`);
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr(`Error: ${msg}\n`);
    return 1;
  }
}
