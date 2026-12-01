import {
  SAMPLE_TRANSACTION_PIN,
  sampleIdCardQr,
  type SampleIdCard,
} from '../common/id-card/id-card-sample';
import { OPERATOR_SUB, requestJson, SeedError } from './seed-core';

/**
 * ADR-17 demo: a sample fund under "Quỹ" with a few donations, for the local machine only
 * (`--auth local`). On AWS the demo customers are Cognito users and the pool keeps exactly its
 * demo users, so there the operator turns a fund on by hand (Nhân viên → Tài khoản → Nhận ủng hộ).
 *
 * Re-run safe like the core seed (BL-213): each donor has one deposit and one donation, and the
 * donor's balance says which of the two already happened (0, after the deposit, after both). It does
 * not rely on Idempotency-Key rows, which the retention job deletes after a few days.
 */
export interface SeedFundCustomer {
  sub: string;
  fullName: string;
  idCard: Omit<SampleIdCard, 'fullName'>;
  phoneNumber: string;
}

export interface SeedDonorPlan extends SeedFundCustomer {
  deposit: string;
  donation: string;
  message?: string;
  showName: boolean;
  depositKey: string;
  donationKey: string;
}

export const SEED_FUND: SeedFundCustomer = {
  sub: 'demo-fund-tu-thien',
  fullName: 'Quỹ Từ thiện Mẫu',
  idCard: {
    dateOfBirth: '1985-06-01',
    gender: 'MALE',
    province: '001',
    serial: '700101',
    permanentAddress: 'Số 1 Phố Mẫu, Phường Mẫu, Hà Nội',
  },
  phoneNumber: '0901000101',
};

const donor = (
  n: number,
  fullName: string,
  gender: 'MALE' | 'FEMALE',
  donation: string,
  showName: boolean,
  message?: string,
): SeedDonorPlan => ({
  sub: `demo-donor-${n}`,
  fullName,
  idCard: {
    dateOfBirth: `199${n}-0${n}-1${n}`,
    gender,
    province: '001',
    serial: `70011${n}`,
    permanentAddress: `Số ${n} Ngõ Mẫu, Phường Mẫu, Hà Nội`,
  },
  phoneNumber: `090100011${n}`,
  deposit: '3000000',
  donation,
  message,
  showName,
  depositKey: `70000000-0000-4000-8000-00000000012${n}`,
  donationKey: `70000000-0000-4000-8000-00000000013${n}`,
});

export const SEED_DONORS: readonly SeedDonorPlan[] = [
  donor(1, 'Lê Văn Mẫu', 'MALE', '500000', true, 'Ủng hộ đồng bào vùng lũ'),
  donor(2, 'Phạm Thị Thử', 'FEMALE', '200000', false, 'Mong mọi người bình an'),
  donor(3, 'Hoàng Văn Mẫu', 'MALE', '1000000', true),
  donor(4, 'Đỗ Thị Mẫu', 'FEMALE', '100000', true, 'Góp một chút'),
];

export type FundTokenMinter = (role: 'operator' | 'customer', sub: string) => Promise<string>;

export interface SeedFundReport {
  fundAccountId: string;
  fundAccountNumber: string;
  donations: { sub: string; amount: string; skipped: boolean }[];
}

interface Account {
  id: string;
  type: string;
  accountNumber: string;
  balance: string;
}

async function checkingOf(baseUrl: string, token: string, plan: SeedFundCustomer) {
  await requestJson(`${baseUrl}/v1/customers/me`, 'POST', token, {
    idCardQr: sampleIdCardQr({ ...plan.idCard, fullName: plan.fullName }),
    phoneNumber: plan.phoneNumber,
    transactionPin: SAMPLE_TRANSACTION_PIN,
  });
  const listed = await requestJson<Account[]>(`${baseUrl}/v1/accounts`, 'GET', token);
  const found = listed.data.find(account => account.type === 'CHECKING');
  if (found) return found;
  const opened = await requestJson<Account>(`${baseUrl}/v1/accounts`, 'POST', token, {
    type: 'CHECKING',
  });
  return opened.data;
}

export async function runFundSeed(options: {
  baseUrl: string;
  mint: FundTokenMinter;
}): Promise<SeedFundReport> {
  const { baseUrl, mint } = options;
  const operator = await mint('operator', OPERATOR_SUB);
  const fund = await checkingOf(baseUrl, await mint('customer', SEED_FUND.sub), SEED_FUND);
  // Idempotent: turning it on again changes nothing (it is audited again, like lock/unlock).
  await requestJson(
    `${baseUrl}/v1/operator/accounts/${fund.id}/deferred-credit/enable`,
    'POST',
    operator,
    { reason: 'Quỹ mẫu cho demo (seed local)' },
  );

  const donations: SeedFundReport['donations'] = [];
  for (const plan of SEED_DONORS) {
    const token = await mint('customer', plan.sub);
    const account = await checkingOf(baseUrl, token, plan);
    const deposit = BigInt(plan.deposit),
      after = deposit - BigInt(plan.donation),
      balance = BigInt(account.balance);
    if (balance !== 0n && balance !== deposit && balance !== after) {
      throw new SeedError(
        `Donor ${plan.sub} has balance ${account.balance}, which is none of 0, ${plan.deposit} and ` +
          `${after}: the seed cannot tell which steps already ran. Rebuild the database.`,
      );
    }
    if (balance === 0n) {
      await requestJson(
        `${baseUrl}/v1/operator/deposits`,
        'POST',
        operator,
        { toAccountId: account.id, amount: plan.deposit },
        plan.depositKey,
      );
    }
    if (balance !== after) {
      await requestJson(
        `${baseUrl}/v1/transfers`,
        'POST',
        token,
        {
          fromAccountId: account.id,
          toAccountId: fund.id,
          amount: plan.donation,
          transactionPin: SAMPLE_TRANSACTION_PIN,
          ...(plan.message ? { message: plan.message } : {}),
          showName: plan.showName,
        },
        plan.donationKey,
      );
    }
    donations.push({ sub: plan.sub, amount: plan.donation, skipped: balance === after });
  }
  return { fundAccountId: fund.id, fundAccountNumber: fund.accountNumber, donations };
}

export function formatFundReport(report: SeedFundReport): string {
  const lines = [
    '',
    `SAMPLE FUND (ADR-17, local only): ${SEED_FUND.fullName} ${report.fundAccountNumber}`,
    `  Account ID: ${report.fundAccountId} (donation account, shown under "Quỹ")`,
  ];
  for (const d of report.donations) {
    const state = d.skipped ? 'skipped (balance already reflects it)' : 'sent';
    lines.push(`• ${d.sub}: ${Number(d.amount).toLocaleString('vi-VN')} VND, ${state}`);
  }
  return lines.join('\n');
}
