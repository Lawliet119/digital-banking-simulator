import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { TransactionService } from '@database/transaction.service';
import { actorRoleOf, AuditService, type AuditAction } from '@modules/audit';
import type { CurrentUserInfo } from '@modules/identity';
import { ErrorCode } from '@common/errors/error-code.enum';
import { ActionCatalogService } from '../actions/catalog';
import { parseGraphShape } from '../graph/graph-shape';
import { validateGraph, type GraphIssue, type Starters } from '../graph/graph.validator';
import type { WorkflowGraph } from '../graph/graph.types';
import type {
  AdminWorkflowDto,
  CreatedVersionDto,
  CreatedWorkflowDto,
  CreateWorkflowDto,
  SavedVersionDto,
  ValidationResultDto,
  VersionDetailDto,
  VersionRefDto,
  VersionSummaryDto,
} from './admin-workflow.dto';

const gone = (message: string) =>
  new NotFoundException({ errorCode: ErrorCode.WORKFLOW_NOT_FOUND, message });
const locked = (message: string) =>
  new ConflictException({ errorCode: ErrorCode.WORKFLOW_VERSION_LOCKED, message });
const invalid = (issues: GraphIssue[]) =>
  new UnprocessableEntityException({
    errorCode: ErrorCode.WORKFLOW_VALIDATION_FAILED,
    message: 'The workflow graph has problems',
    issues,
  });

const violates = (error: unknown, constraint: string): boolean => {
  const driver = (error as { driverError?: { code?: string; constraint?: string } } | null)
    ?.driverError;
  return driver?.code === '23505' && driver.constraint === constraint;
};

/** What a workflow with no version to copy starts from: its Start and one End, not yet connected. */
const emptyGraph = (): WorkflowGraph => ({
  nodes: [
    {
      id: 'start',
      type: 'start',
      label: 'Bắt đầu',
      position: { x: 40, y: 200 },
      config: { fields: [] },
    },
    {
      id: 'end_1',
      type: 'end',
      label: 'Kết thúc',
      position: { x: 420, y: 200 },
      config: { result: 'completed' },
    },
  ],
  edges: [],
});

interface VersionRow {
  id: string;
  definitionId: string;
  key: string;
  name: string;
  version: number;
  status: string;
  graph: WorkflowGraph;
  startRoles: string[];
  startKind: 'maker' | 'checker' | null;
  /** md5 of the stored graph: what a save or a publish can be conditioned on. */
  revision: string;
}

const VERSION_SELECT = `SELECT v.id, v.definition_id AS "definitionId", d.key, d.name, v.version, v.status, v.graph,
       md5(v.graph::text) AS revision,
       d.start_roles AS "startRoles", d.start_kind AS "startKind"
  FROM workflow_versions v JOIN workflow_definitions d ON d.id = v.definition_id
 WHERE v.id = $1`;

/**
 * The builder's side of the workflows (ADR-25, W2): definitions, their versions, and the only way a graph
 * becomes `published`. A draft may hold an unfinished graph; publishing runs every check of `validateGraph`
 * with the starters of the definition. The API role has no UPDATE on `workflow_definitions`, so no
 * statement here changes or row-locks a definition.
 */
@Injectable()
export class AdminWorkflowService {
  constructor(
    private readonly tx: TransactionService,
    private readonly catalog: ActionCatalogService,
    private readonly audit: AuditService,
  ) {}

  list(): Promise<AdminWorkflowDto[]> {
    return this.tx.run(async manager => {
      const rows = await manager.query<
        (Omit<AdminWorkflowDto, 'createdAt'> & { createdAt: Date })[]
      >(
        `SELECT d.id, d.key, d.name, d.description, d.start_roles AS "startRoles", d.start_kind AS "startKind",
                v.version AS "publishedVersion", d.created_at AS "createdAt"
           FROM workflow_definitions d
           LEFT JOIN workflow_versions v ON v.definition_id = d.id AND v.status = 'published'
          ORDER BY d.created_at, d.key`,
      );
      return rows.map(row => ({ ...row, createdAt: row.createdAt.toISOString() }));
    });
  }

  async create(
    user: CurrentUserInfo,
    body: CreateWorkflowDto,
    correlationId: string,
  ): Promise<CreatedWorkflowDto> {
    try {
      return await this.tx.run(async manager => {
        const [{ id }] = await manager.query<{ id: string }[]>(
          `INSERT INTO workflow_definitions (key, name, description, start_roles, start_kind, created_by)
           VALUES ($1, $2, $3, $4::text[], $5, $6) RETURNING id`,
          [
            body.key,
            body.name.trim(),
            body.description?.trim() ?? '',
            body.startRoles,
            body.startKind ?? null,
            user.userId,
          ],
        );
        const version = await this.insertDraft(manager, user, id, 1, emptyGraph(), correlationId);
        return { id, versionId: version.id };
      });
    } catch (error) {
      if (violates(error, 'workflow_definitions_key_key')) {
        throw new ConflictException({
          errorCode: ErrorCode.WORKFLOW_KEY_TAKEN,
          message: 'A workflow with this key already exists',
        });
      }
      throw error;
    }
  }

  versions(definitionId: string): Promise<VersionSummaryDto[]> {
    return this.tx.run(async manager => {
      const rows = await manager.query<
        {
          id: string;
          version: number;
          status: string;
          createdAt: Date;
          publishedAt: Date | null;
          createdBy: string | null;
        }[]
      >(
        `SELECT v.id, v.version, v.status, v.created_at AS "createdAt", v.published_at AS "publishedAt",
                s.email AS "createdBy"
           FROM workflow_versions v
           LEFT JOIN staff_directory s ON s.user_id = v.created_by
          WHERE v.definition_id = $1
          ORDER BY v.version DESC`,
        [definitionId],
      );
      // Every definition is created with its version 1, so no rows means no definition.
      if (rows.length === 0) throw gone('Workflow not found');
      return rows.map(row => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        publishedAt: row.publishedAt?.toISOString() ?? null,
      }));
    });
  }

  newDraft(
    user: CurrentUserInfo,
    definitionId: string,
    fromVersionId: string | undefined,
    correlationId: string,
  ): Promise<CreatedVersionDto> {
    return this.tx.run(async manager => {
      // Two drafts asked for at once would both read the same highest number. The API role cannot
      // row-lock a definition, so the numbering takes an advisory lock for the transaction.
      await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 25))', [
        definitionId.toLowerCase(),
      ]);
      const [{ last }] = await manager.query<{ last: number | null }[]>(
        'SELECT max(version) AS last FROM workflow_versions WHERE definition_id = $1',
        [definitionId],
      );
      if (last === null) throw gone('Workflow not found');
      const source = await manager.query<{ graph: WorkflowGraph }[]>(
        fromVersionId
          ? 'SELECT graph FROM workflow_versions WHERE definition_id = $1 AND id = $2'
          : `SELECT graph FROM workflow_versions WHERE definition_id = $1 AND status = 'published'`,
        fromVersionId ? [definitionId, fromVersionId] : [definitionId],
      );
      if (fromVersionId && !source[0]) throw gone('This workflow has no such version');
      return this.insertDraft(
        manager,
        user,
        definitionId,
        last + 1,
        source[0]?.graph ?? emptyGraph(),
        correlationId,
      );
    });
  }

  version(id: string): Promise<VersionDetailDto> {
    return this.tx.run(async manager => {
      const row = await this.find(manager, id);
      return {
        id: row.id,
        definitionId: row.definitionId,
        workflowKey: row.key,
        workflowName: row.name,
        version: row.version,
        status: row.status,
        graph: row.graph as unknown as Record<string, unknown>,
        revision: row.revision,
      };
    });
  }

  async save(id: string, raw: unknown, revision?: string): Promise<SavedVersionDto> {
    const shape = parseGraphShape(raw);
    if (!shape.ok) throw invalid([{ code: shape.code, message: shape.detail }]);
    return this.tx.run(async manager => {
      // The status is in the WHERE: the trigger would let the same graph through on a published version.
      // So is the revision: a save that waited behind another one is checked against what that one left.
      const rows = await manager.query<SavedVersionDto[]>(
        `WITH saved AS (
           UPDATE workflow_versions SET graph = $2::jsonb
            WHERE id = $1 AND status = 'draft' AND ($3::text IS NULL OR md5(graph::text) = $3)
           RETURNING id, md5(graph::text) AS revision
         ) SELECT id, revision FROM saved`,
        [id, JSON.stringify(shape.graph), revision ?? null],
      );
      if (rows[0]) return rows[0];
      const row = await this.find(manager, id);
      throw locked(
        row.status === 'draft'
          ? 'This draft was changed by someone else'
          : 'Only a draft can be changed',
      );
    });
  }

  validate(id: string): Promise<ValidationResultDto> {
    return this.tx.run(async manager => ({ issues: this.check(await this.find(manager, id)) }));
  }

  async publish(
    user: CurrentUserInfo,
    id: string,
    revision: string | undefined,
    correlationId: string,
  ): Promise<CreatedVersionDto> {
    try {
      return await this.tx.run(async manager => {
        const rows = await manager.query<VersionRow[]>(`${VERSION_SELECT} FOR UPDATE OF v`, [id]);
        const row = rows[0];
        if (!row) throw gone('Workflow version not found');
        if (row.status !== 'draft') throw locked('Only a draft can be published');
        if (revision !== undefined && revision !== row.revision) {
          throw locked('This draft was changed by someone else');
        }
        const issues = this.check(row);
        if (issues.length > 0) throw invalid(issues);
        // Retire first: the index of "one published version per workflow" is not deferrable.
        const retired = await manager.query<{ id: string }[]>(
          `WITH retired AS (
             UPDATE workflow_versions SET status = 'inactive'
              WHERE definition_id = $1 AND status = 'published' RETURNING id
           ) SELECT id FROM retired`,
          [row.definitionId],
        );
        for (const old of retired) {
          await this.record(manager, user, 'workflow.version.deactivate', old.id, correlationId);
        }
        await manager.query(
          `UPDATE workflow_versions SET status = 'published', published_at = clock_timestamp() WHERE id = $1`,
          [id],
        );
        await this.record(manager, user, 'workflow.version.publish', id, correlationId);
        return { id, version: row.version };
      });
    } catch (error) {
      // Another draft of this workflow was published while this transaction waited.
      if (violates(error, 'workflow_versions_one_published')) {
        throw locked('Another version of this workflow was just published');
      }
      throw error;
    }
  }

  deactivate(user: CurrentUserInfo, id: string, correlationId: string): Promise<VersionRefDto> {
    return this.tx.run(async manager => {
      const retired = await manager.query<{ id: string }[]>(
        `WITH retired AS (
           UPDATE workflow_versions SET status = 'inactive' WHERE id = $1 AND status = 'published' RETURNING id
         ) SELECT id FROM retired`,
        [id],
      );
      if (retired.length === 0) {
        await this.find(manager, id);
        throw locked('Only a published version can be retired');
      }
      await this.record(manager, user, 'workflow.version.deactivate', id, correlationId);
      return { id };
    });
  }

  actions(): { name: string; requiredParams: string[] }[] {
    return this.catalog.list();
  }

  private check(row: VersionRow): GraphIssue[] {
    const starters: Starters = { roles: row.startRoles, kind: row.startKind };
    return validateGraph(row.graph, this.catalog, starters);
  }

  private async find(manager: EntityManager, id: string): Promise<VersionRow> {
    const rows = await manager.query<VersionRow[]>(VERSION_SELECT, [id]);
    if (!rows[0]) throw gone('Workflow version not found');
    return rows[0];
  }

  private async insertDraft(
    manager: EntityManager,
    user: CurrentUserInfo,
    definitionId: string,
    version: number,
    graph: WorkflowGraph,
    correlationId: string,
  ): Promise<CreatedVersionDto> {
    const [{ id }] = await manager.query<{ id: string }[]>(
      `INSERT INTO workflow_versions (definition_id, version, status, graph, created_by)
       VALUES ($1, $2, 'draft', $3::jsonb, $4) RETURNING id`,
      [definitionId, version, JSON.stringify(graph), user.userId],
    );
    await this.record(manager, user, 'workflow.version.create', id, correlationId);
    return { id, version };
  }

  private async record(
    manager: EntityManager,
    user: CurrentUserInfo,
    action: AuditAction,
    versionId: string,
    correlationId: string,
  ): Promise<void> {
    await this.audit.record(manager, {
      actor: user.userId,
      role: actorRoleOf(user.roles),
      action,
      outcome: 'SUCCESS',
      target: { type: 'workflow_version', id: versionId.toLowerCase() },
      correlationId,
    });
  }
}
