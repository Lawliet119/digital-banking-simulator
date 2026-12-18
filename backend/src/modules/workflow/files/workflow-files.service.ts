import { createHash, randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { actorRoleOf, AuditService } from '@modules/audit';
import type { CurrentUserInfo } from '@modules/identity';
import { ErrorCode } from '@common/errors/error-code.enum';
import { TransactionService } from '@database/transaction.service';
import type { StartField } from '../graph/graph.types';
import type { WorkflowFileDto } from '../workflow.dto';
import { FILE_STORAGE, type FileStorage } from './file-storage';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a file is, from its first bytes; the name and the type the browser claims are not evidence. */
const SIGNATURES: [string, number[]][] = [
  ['application/pdf', [0x25, 0x50, 0x44, 0x46, 0x2d]],
  ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ['image/jpeg', [0xff, 0xd8, 0xff]],
];

function contentTypeOf(bytes: Buffer): string | null {
  for (const [type, magic] of SIGNATURES) {
    if (magic.every((byte, index) => bytes[index] === byte)) return type;
  }
  return null;
}

const EXTENSIONS: Record<string, string[]> = {
  'application/pdf': ['.pdf'],
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
};

/**
 * The name as it is shown and offered for download: no path, no control or direction-changing
 * characters, and always ending in what the file is. The checker's computer picks the program that
 * opens a saved file from this ending, so it is not the uploader's to choose.
 */
function cleanName(raw: string, contentType: string): string {
  // multer reads the header bytes as latin1; browsers send UTF-8.
  const decoded = Buffer.from(raw, 'latin1').toString('utf8');
  const base = (decoded.split(/[/\\]/).pop() ?? '')
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim();
  const allowed = EXTENSIONS[contentType];
  const own = allowed.find(ext => base.toLowerCase().endsWith(ext));
  const ending = own ? base.slice(-own.length) : allowed[0];
  const stem = own ? base.slice(0, -own.length) : base;
  return ([...stem].slice(-(200 - ending.length)).join('') || 'tep') + ending;
}

export interface Download {
  name: string;
  contentType: string;
  bytes: Buffer;
}

/**
 * Attachments of workflow runs (ADR-25). A file is uploaded on its own, then bound to exactly one run by
 * that run's start, in the start's transaction. Only the starter and the assignees of the run read it.
 */
@Injectable()
export class WorkflowFiles {
  constructor(
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
  ) {}

  async upload(
    userId: string,
    file: { buffer: Buffer; originalname: string },
  ): Promise<WorkflowFileDto> {
    const contentType = contentTypeOf(file.buffer);
    if (!contentType) {
      throw new UnsupportedMediaTypeException({
        errorCode: ErrorCode.WORKFLOW_FILE_TYPE_NOT_ALLOWED,
        message: 'Only PDF, PNG and JPEG files are accepted',
      });
    }
    const name = cleanName(file.originalname, contentType);
    const storageKey = `workflow-files/${randomUUID()}`;
    // Bytes first: a row always points at bytes that exist.
    await this.storage.put(storageKey, file.buffer, contentType);
    const sha256 = createHash('sha256').update(file.buffer).digest('hex');
    const id = await this.tx.run(async manager => {
      const rows = await manager.query<{ id: string }[]>(
        `INSERT INTO workflow_files (uploaded_by, name, content_type, size_bytes, sha256, storage_key)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [userId, name, contentType, file.buffer.length, sha256, storageKey],
      );
      return rows[0].id;
    });
    return { id, name, contentType, size: file.buffer.length };
  }

  /** How many files of this person, uploaded in the last day, are attached to nothing. */
  waiting(userId: string): Promise<number> {
    return this.tx.run(async manager => {
      const [row] = await manager.query<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM workflow_files
          WHERE uploaded_by = $1 AND instance_id IS NULL AND created_at > clock_timestamp() - interval '1 day'`,
        [userId],
      );
      return row.n;
    });
  }

  /** Whether the starter may attach this file to the run being started. */
  async attachable(manager: EntityManager, id: string, userId: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const rows = await manager.query<unknown[]>(
      `SELECT 1 FROM workflow_files WHERE id = $1 AND uploaded_by = $2 AND instance_id IS NULL`,
      [id, userId],
    );
    return rows.length > 0;
  }

  /** Binds the files the input names to the run; a file taken meanwhile refuses the whole start. */
  async bind(
    manager: EntityManager,
    instanceId: string,
    userId: string,
    fields: StartField[],
    input: Record<string, string>,
  ): Promise<void> {
    for (const field of fields) {
      if (field.type !== 'file') continue;
      if (!Object.prototype.hasOwnProperty.call(input, field.key)) continue;
      // TypeORM answers a bare UPDATE ... RETURNING with [rows, count]; the CTE makes it a SELECT.
      const rows = await manager.query<unknown[]>(
        `WITH bound AS (
           UPDATE workflow_files SET instance_id = $2, field_key = $3
            WHERE id = $1 AND uploaded_by = $4 AND instance_id IS NULL RETURNING 1)
         SELECT 1 FROM bound`,
        [input[field.key], instanceId, field.key, userId],
      );
      if (rows.length === 0) {
        throw new UnprocessableEntityException({
          errorCode: ErrorCode.WORKFLOW_INPUT_INVALID,
          message: 'The form has errors',
          issues: [{ field: field.key, code: 'INVALID_FILE' }],
        });
      }
    }
  }

  /**
   * The input with every file id replaced by the hash of that file, so a retry that uploaded the same
   * bytes again is still the same request. An id the user has no file for stays as it is.
   */
  async byContent(
    manager: EntityManager,
    userId: string,
    fields: StartField[],
    input: Record<string, string>,
  ): Promise<Record<string, string>> {
    const out = { ...input };
    for (const field of fields) {
      if (field.type !== 'file') continue;
      const id = out[field.key];
      if (id === undefined || !UUID.test(id)) continue;
      const rows = await manager.query<{ sha256: string }[]>(
        `SELECT sha256 FROM workflow_files WHERE id = $1 AND uploaded_by = $2`,
        [id, userId],
      );
      if (rows[0]) out[field.key] = `sha256:${rows[0].sha256}`;
    }
    return out;
  }

  async nameOf(manager: EntityManager, id: string): Promise<string | null> {
    if (!UUID.test(id)) return null;
    const rows = await manager.query<{ name: string }[]>(
      `SELECT name FROM workflow_files WHERE id = $1`,
      [id],
    );
    return rows[0]?.name ?? null;
  }

  async download(user: CurrentUserInfo, id: string, correlationId: string): Promise<Download> {
    const found = await this.tx.run(async manager => {
      const rows = await manager.query<
        { name: string; contentType: string; storageKey: string; instanceId: string }[]
      >(
        `SELECT f.name, f.content_type AS "contentType", f.storage_key AS "storageKey",
                f.instance_id AS "instanceId"
           FROM workflow_files f
           JOIN workflow_instances i ON i.id = f.instance_id
          WHERE f.id = $1 AND (i.started_by = $2
             OR EXISTS (SELECT 1 FROM workflow_tasks t WHERE t.instance_id = i.id AND t.assignee_id = $2))`,
        [id, user.userId],
      );
      const row = rows[0];
      if (!row) {
        throw new NotFoundException({
          errorCode: ErrorCode.WORKFLOW_NOT_FOUND,
          message: 'File not found',
        });
      }
      await this.audit.record(manager, {
        actor: user.userId,
        role: actorRoleOf(user.roles),
        action: 'workflow.file.download',
        outcome: 'SUCCESS',
        target: { type: 'workflow_instance', id: row.instanceId },
        correlationId,
      });
      return row;
    });
    return {
      name: found.name,
      contentType: found.contentType,
      bytes: await this.storage.get(found.storageKey),
    };
  }
}
