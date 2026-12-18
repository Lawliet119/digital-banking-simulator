import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { CurrentUser, type CurrentUserInfo, Roles } from '@modules/identity';
import type { RequestWithCorrelationId } from '@common/middleware/correlation-id.middleware';
import { ApiErrorCodes } from '@common/openapi/api-error-codes.decorator';
import { ErrorCode } from '@common/errors/error-code.enum';
import {
  AccountContextDto,
  AccountContextQueryDto,
  DecideResultDto,
  DecideTaskDto,
  DepositAllowanceDto,
  DepositAllowanceQueryDto,
  InstanceDetailDto,
  InstanceSummaryDto,
  StaffMeDto,
  StaffMemberDto,
  StaffQueryDto,
  StartableWorkflowDto,
  StartResultDto,
  StartWorkflowDto,
  TaskDetailDto,
  TaskListQueryDto,
  TaskSummaryDto,
} from './workflow.dto';
import { WorkflowService } from './workflow.service';

const correlationOf = (request: RequestWithCorrelationId): string => {
  if (!request.correlationId) throw new Error('Missing server correlation context');
  return request.correlationId;
};

/** Staff routes of the workflow engine (ADR-25). The builder routes of an admin come with W2. */
@ApiTags('workflows')
@ApiBearerAuth('access-token')
@Roles('operator', 'admin')
@Controller()
export class WorkflowController {
  constructor(private readonly workflows: WorkflowService) {}

  @Get('workflows/startable')
  @ApiOperation({ summary: 'The published workflows my role (and maker/checker kind) may start' })
  @ApiOkResponse({ type: [StartableWorkflowDto] })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  startable(@CurrentUser() user: CurrentUserInfo): Promise<StartableWorkflowDto[]> {
    return this.workflows.startable(user);
  }

  @Post('workflows/:key/start')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiErrorCodes({
    400: [ErrorCode.IDEMPOTENCY_KEY_REQUIRED],
    403: [ErrorCode.WORKFLOW_NOT_STARTABLE, ErrorCode.STAFF_NOT_REGISTERED],
    404: [ErrorCode.WORKFLOW_NOT_FOUND],
    422: [
      ErrorCode.WORKFLOW_INPUT_INVALID,
      ErrorCode.IDEMPOTENCY_KEY_REUSED,
      ErrorCode.WORKFLOW_REVIEW_UNRESOLVED,
      ErrorCode.WORKFLOW_NO_ASSIGNEE,
    ],
  })
  @ApiOperation({
    summary: 'Start a workflow',
    description:
      'Idempotent: the same Idempotency-Key returns the instance the first call made. The workflow runs until it ends or waits for a person; a business failure (unknown account, locked account) is a 202 with status FAILED and the instance explains it.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 1, maxLength: 128 },
  })
  @ApiAcceptedResponse({ type: StartResultDto })
  @ApiBadRequestResponse({ description: 'IDEMPOTENCY_KEY_REQUIRED or invalid body' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'WORKFLOW_NOT_STARTABLE or STAFF_NOT_REGISTERED' })
  @ApiNotFoundResponse({ description: 'WORKFLOW_NOT_FOUND' })
  @ApiUnprocessableEntityResponse({
    description:
      'WORKFLOW_INPUT_INVALID, with `issues`; IDEMPOTENCY_KEY_REUSED when the key was used for a different request',
  })
  start(
    @CurrentUser() user: CurrentUserInfo,
    @Param('key') key: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: StartWorkflowDto,
    @Req() request: RequestWithCorrelationId,
  ): Promise<StartResultDto> {
    if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      throw new BadRequestException({
        errorCode: ErrorCode.IDEMPOTENCY_KEY_REQUIRED,
        message: 'Idempotency-Key is required',
      });
    }
    if ([...idempotencyKey].length > 128) {
      throw new BadRequestException('Idempotency-Key must contain at most 128 characters');
    }
    return this.workflows.start(user, key, idempotencyKey, body.input, correlationOf(request));
  }

  @Get('workflow-instances')
  @ApiOperation({ summary: 'Instances I started or hold a task of' })
  @ApiOkResponse({ type: [InstanceSummaryDto] })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  listInstances(@CurrentUser() user: CurrentUserInfo): Promise<InstanceSummaryDto[]> {
    return this.workflows.listInstances(user);
  }

  @Get('workflow-instances/:id')
  @ApiErrorCodes({ 404: [ErrorCode.WORKFLOW_NOT_FOUND] })
  @ApiOperation({ summary: 'One instance with its input, its steps and its open task' })
  @ApiOkResponse({ type: InstanceDetailDto })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  @ApiNotFoundResponse({ description: 'WORKFLOW_NOT_FOUND' })
  getInstance(
    @CurrentUser() user: CurrentUserInfo,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<InstanceDetailDto> {
    return this.workflows.getInstance(user, id);
  }

  @Get('workflow-tasks')
  @ApiOperation({ summary: 'Tasks given to me' })
  @ApiOkResponse({ type: [TaskSummaryDto] })
  @ApiBadRequestResponse({ description: 'status is open or done' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  listTasks(
    @CurrentUser() user: CurrentUserInfo,
    @Query() query: TaskListQueryDto,
  ): Promise<TaskSummaryDto[]> {
    return this.workflows.listTasks(user, query.status);
  }

  @Get('workflow-tasks/:id')
  @ApiErrorCodes({ 404: [ErrorCode.WORKFLOW_NOT_FOUND] })
  @ApiOperation({
    summary: 'One task, with the account holder masked like every staff screen (ADR-22)',
  })
  @ApiOkResponse({ type: TaskDetailDto })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  @ApiNotFoundResponse({ description: 'WORKFLOW_NOT_FOUND' })
  getTask(
    @CurrentUser() user: CurrentUserInfo,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: RequestWithCorrelationId,
  ): Promise<TaskDetailDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.workflows.getTask(user, id, request.correlationId);
  }

  @Post('workflow-tasks/:id/decide')
  @HttpCode(HttpStatus.OK)
  @ApiErrorCodes({
    403: [ErrorCode.TASK_NOT_ASSIGNEE],
    404: [ErrorCode.WORKFLOW_NOT_FOUND],
    409: [ErrorCode.TASK_ALREADY_DECIDED],
    422: [
      ErrorCode.WORKFLOW_INPUT_INVALID,
      ErrorCode.WORKFLOW_REVIEW_UNRESOLVED,
      ErrorCode.WORKFLOW_NO_ASSIGNEE,
    ],
  })
  @ApiOperation({
    summary: 'Approve or reject a task given to me',
    description:
      'A task is decided once. `input` holds the fields this step fills (`form` of the task); they are required only to approve. Approving continues the workflow, which can fail afterwards (the answer then says FAILED).',
  })
  @ApiOkResponse({ type: DecideResultDto })
  @ApiBadRequestResponse({ description: 'Invalid body' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'TASK_NOT_ASSIGNEE' })
  @ApiNotFoundResponse({ description: 'WORKFLOW_NOT_FOUND' })
  @ApiUnprocessableEntityResponse({
    description:
      'WORKFLOW_INPUT_INVALID (a note or a field of the step) / WORKFLOW_REVIEW_UNRESOLVED / WORKFLOW_NO_ASSIGNEE',
  })
  decide(
    @CurrentUser() user: CurrentUserInfo,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: DecideTaskDto,
    @Req() request: RequestWithCorrelationId,
  ): Promise<DecideResultDto> {
    return this.workflows.decide(user, id, body, correlationOf(request));
  }

  @Get('workflow-deposit-allowance')
  @Roles('operator')
  @ApiOperation({
    summary: 'What may still be deposited into an account today without a checker',
    description:
      'For the start form, to know whether it must ask for an approver. The start itself checks again.',
  })
  @ApiOkResponse({ type: DepositAllowanceDto })
  @ApiBadRequestResponse({ description: 'accountNumber is 12 digits' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  depositAllowance(
    @CurrentUser() user: CurrentUserInfo,
    @Query() query: DepositAllowanceQueryDto,
  ): Promise<DepositAllowanceDto> {
    return this.workflows.depositAllowance(user, query.accountNumber);
  }

  @Get('workflow-account-context')
  @Roles('operator')
  @ApiOperation({
    summary:
      'Who holds an account number (masked), with its fraud flags and money-laundering alerts',
    description:
      'For the start form: the name under the number, and the flag or alert a lock is about.',
  })
  @ApiOkResponse({ type: AccountContextDto })
  @ApiBadRequestResponse({ description: 'accountNumber is 12 digits' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  accountContext(
    @CurrentUser() user: CurrentUserInfo,
    @Query() query: AccountContextQueryDto,
    @Req() request: RequestWithCorrelationId,
  ): Promise<AccountContextDto> {
    return this.workflows.accountContext(user, query.accountNumber, correlationOf(request));
  }

  @Get('workflow-staff')
  @ApiOperation({ summary: 'Operators of a kind, for the "approver" picker; never myself' })
  @ApiOkResponse({ type: [StaffMemberDto] })
  @ApiBadRequestResponse({ description: 'role must be operator and kind maker or checker' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  staff(
    @CurrentUser() user: CurrentUserInfo,
    @Query() query: StaffQueryDto,
  ): Promise<StaffMemberDto[]> {
    return this.workflows.staffForPicker(user, query);
  }

  @Get('workflow-staff/me')
  @ApiOperation({ summary: 'My role and maker/checker kind, to know which menu to show' })
  @ApiOkResponse({ type: StaffMeDto })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  me(@CurrentUser() user: CurrentUserInfo): Promise<StaffMeDto> {
    return this.workflows.me(user);
  }
}
