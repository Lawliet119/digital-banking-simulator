import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { AuditReason, AuditService } from '@modules/audit';
import type { EntityManager } from 'typeorm';
import type { TransactionService } from '@database/transaction.service';
import {
  MAX_REASON_LENGTH,
  fingerprintReason,
  parseAccountUuid,
  parseStatusReason,
} from './operator-account-status.dto';

describe('operator-account-status.dto (TC-113-12)', () => {
  describe('parseAccountUuid', () => {
    it('normalizes valid uppercase/mixed-case UUIDs to canonical lowercase', () => {
      expect(parseAccountUuid('2E859A80-D4D0-471D-8CEE-E9D0DE9D4BC7')).toBe(
        '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7',
      );
      expect(parseAccountUuid('  2e859a80-d4d0-471d-8cee-e9d0de9d4bc7  ')).toBe(
        '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7',
      );
    });

    it.each(['', 'not-a-uuid', '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7; DROP TABLE accounts'])(
      'rejects malformed account UUID %j with BadRequestException',
      value => {
        expect(() => parseAccountUuid(value)).toThrow(BadRequestException);
      },
    );
  });

  describe('parseStatusReason', () => {
    it('accepts valid reason strings, trims whitespace, and normalizes NFC', () => {
      const decomposed = 'Kh\u0061\u0301ch y\u00eau c\u1ea7u kh\u00f3a';
      const normalized = parseStatusReason({ reason: `  ${decomposed}  ` });
      expect(normalized).toBe('Khách yêu cầu khóa');
    });

    it('accepts boundary lengths of 1 character and 200 characters (code points)', () => {
      expect(parseStatusReason({ reason: 'A' })).toBe('A');
      const maxReason = 'Đ'.repeat(MAX_REASON_LENGTH);
      expect(parseStatusReason({ reason: maxReason })).toBe(maxReason);
    });

    it('rejects missing, non-object, array, or extra properties on body', () => {
      expect(() => parseStatusReason(null)).toThrow(BadRequestException);
      expect(() => parseStatusReason(undefined)).toThrow(BadRequestException);
      expect(() => parseStatusReason('CONFIRMED_FRAUD')).toThrow(BadRequestException);
      expect(() => parseStatusReason(['CONFIRMED_FRAUD'])).toThrow(BadRequestException);
      expect(() => parseStatusReason({})).toThrow(BadRequestException);
      expect(() => parseStatusReason({ reason: 'CONFIRMED_FRAUD', status: 'ACTIVE' })).toThrow(
        BadRequestException,
      );
    });

    it('rejects non-string, empty/whitespace, > 200 chars, control chars, and lone surrogates', () => {
      expect(() => parseStatusReason({ reason: 123 })).toThrow(BadRequestException);
      expect(() => parseStatusReason({ reason: '' })).toThrow(BadRequestException);
      expect(() => parseStatusReason({ reason: '   \t  ' })).toThrow(BadRequestException);
      expect(() => parseStatusReason({ reason: 'A'.repeat(MAX_REASON_LENGTH + 1) })).toThrow(
        BadRequestException,
      );
      expect(() => parseStatusReason({ reason: 'Line1\nLine2' })).toThrow(BadRequestException);
      expect(() => parseStatusReason({ reason: 'Null\u0000byte' })).toThrow(BadRequestException);
      expect(() => parseStatusReason({ reason: 'C1\u0085control' })).toThrow(BadRequestException);
      expect(() => parseStatusReason({ reason: 'Lone\uD800surrogate' })).toThrow(
        BadRequestException,
      );
    });
  });

  describe('fingerprintReason', () => {
    it('computes 32-hex SHA-256 over the exact NFC+trimmed reason and passes AuditService.record metadata guard', async () => {
      const reason = 'Đã xác minh chính chủ tại quầy';
      const fp = fingerprintReason(reason);
      const expected = createHash('sha256').update(reason, 'utf8').digest('hex').slice(0, 32);
      expect(fp).toBe(expected);
      expect(fp).toMatch(/^[0-9a-f]{32}$/);

      const query = jest.fn().mockResolvedValue([]);
      const manager = { query } as unknown as EntityManager;
      const audit = new AuditService({} as TransactionService);

      await expect(
        audit.record(manager, {
          actor: '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7',
          role: 'operator',
          action: 'account.lock',
          outcome: 'SUCCESS',
          target: { type: 'account', id: '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7' },
          correlationId: '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7',
          metadata: { id: fp, reason: AuditReason.OPERATOR_DEFERRED_CREDIT },
        }),
      ).resolves.toBeUndefined();

      await expect(
        audit.record(manager, {
          actor: '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7',
          role: 'operator',
          action: 'account.unlock',
          outcome: 'SUCCESS',
          target: { type: 'account', id: '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7' },
          correlationId: '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7',
          metadata: { id: fp, reason: AuditReason.OPERATOR_DEFERRED_CREDIT },
        }),
      ).resolves.toBeUndefined();
      expect(query).toHaveBeenCalledTimes(2);
    });
  });
});
