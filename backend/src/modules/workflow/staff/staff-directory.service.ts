import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

export type StaffKind = 'maker' | 'checker';
export type StaffRoleName = 'operator' | 'auditor' | 'admin';

export interface StaffRow {
  userId: string;
  email: string;
  role: StaffRoleName;
  kind: StaffKind | null;
  viaInstance: string | null;
  fullName?: string | null;
  employeeCode?: string | null;
  branch?: string | null;
}

/**
 * Who the staff are: email, role and (for an operator) maker or checker (ADR-25). Append-only: a row is
 * written when the account is created and never changes. `users` holds none of this by design.
 */
@Injectable()
export class StaffDirectoryService {
  async insert(manager: EntityManager, row: StaffRow): Promise<void> {
    await manager.query(
      `INSERT INTO staff_directory
         (user_id, email, role, kind, created_via_instance, full_name, employee_code, branch)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        row.userId,
        row.email,
        row.role,
        row.kind,
        row.viaInstance,
        row.fullName ?? null,
        row.employeeCode ?? null,
        row.branch ?? null,
      ],
    );
  }

  async hasEmployeeCode(manager: EntityManager, code: string): Promise<boolean> {
    const rows = await manager.query<unknown[]>(
      'SELECT 1 FROM staff_directory WHERE lower(employee_code) = lower($1)',
      [code],
    );
    return rows.length > 0;
  }

  async find(
    manager: EntityManager,
    userId: string,
  ): Promise<{ email: string; role: string; kind: StaffKind | null } | undefined> {
    const rows = await manager.query<{ email: string; role: string; kind: StaffKind | null }[]>(
      'SELECT email, role, kind FROM staff_directory WHERE user_id = $1',
      [userId],
    );
    return rows[0];
  }

  async findByEmail(
    manager: EntityManager,
    email: string,
  ): Promise<{ userId: string } | undefined> {
    const rows = await manager.query<{ userId: string }[]>(
      'SELECT user_id AS "userId" FROM staff_directory WHERE lower(email) = lower($1)',
      [email],
    );
    return rows[0];
  }

  /** The operators of a kind, for the "Người duyệt" picker, never including the person asking. */
  list(
    manager: EntityManager,
    filter: { role: 'operator'; kind: StaffKind },
    excludeUserId: string,
  ): Promise<{ userId: string; email: string }[]> {
    return manager.query<{ userId: string; email: string }[]>(
      `SELECT user_id AS "userId", email FROM staff_directory
        WHERE role = $1 AND kind = $2 AND user_id <> $3
        ORDER BY lower(email)`,
      [filter.role, filter.kind, excludeUserId],
    );
  }
}
