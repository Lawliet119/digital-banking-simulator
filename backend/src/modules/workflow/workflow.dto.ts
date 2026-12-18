import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsObject, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class DepositAllowanceQueryDto {
  @ApiProperty({ pattern: '^[0-9]{12}$', example: '100000000123' })
  @Matches(/^[0-9]{12}$/)
  accountNumber!: string;
}

export class AccountContextQueryDto extends DepositAllowanceQueryDto {}

export class AccountFraudFlagDto {
  @ApiProperty({
    format: 'uuid',
    description: 'The flagged transfer',
    example: '7d2f4c6e-1a3b-4c5d-8e9f-0a1b2c3d4e5f',
  })
  id!: string;
  @ApiProperty({ example: 'HIGH' }) riskLevel!: string;
  @ApiProperty({ example: 'OPEN' }) status!: string;
  @ApiProperty({ format: 'date-time', example: '2026-12-16T08:30:00.000Z' }) createdAt!: string;
}

export class AccountGraphAlertDto {
  @ApiProperty({ example: '42' }) id!: string;
  @ApiProperty({ example: 'PASS_THROUGH' }) pattern!: string;
  @ApiProperty({ example: 'OPEN' }) status!: string;
  @ApiProperty({ format: 'date-time', example: '2026-12-16T08:30:00.000Z' }) detectedAt!: string;
}

export class AccountContextDto {
  @ApiProperty({
    nullable: true,
    type: String,
    description:
      'Masked, like every staff screen (ADR-22). `null` when no customer has the number.',
    example: 'Nguyễn ••• Anh',
  })
  ownerName!: string | null;
  @ApiProperty({ type: [AccountFraudFlagDto] }) fraudFlags!: AccountFraudFlagDto[];
  @ApiProperty({ type: [AccountGraphAlertDto] }) graphAlerts!: AccountGraphAlertDto[];
}

export class ReviewTransactionDto {
  @ApiProperty({ example: 'DEPOSIT' }) type!: string;
  @ApiProperty({ example: 'CREDIT' }) direction!: string;
  @ApiProperty({ example: '2500000' }) amount!: string;
  @ApiProperty({ nullable: true, type: String, example: 'Tiền hàng' }) note!: string | null;
  @ApiProperty({ format: 'date-time', example: '2026-12-16T08:30:00.000Z' }) createdAt!: string;
}

export class TaskReviewDto {
  @ApiProperty({ example: '2501000', description: 'Whole VND' }) balance!: string;
  @ApiProperty({ type: [ReviewTransactionDto], description: 'Newest first, at most 10' })
  transactions!: ReviewTransactionDto[];
  @ApiProperty({ type: [AccountFraudFlagDto] }) fraudFlags!: AccountFraudFlagDto[];
  @ApiProperty({ type: [AccountGraphAlertDto] }) graphAlerts!: AccountGraphAlertDto[];
}

export class DepositAllowanceDto {
  @ApiProperty({
    description:
      'Whole VND that may still be deposited into the account today without a checker: the approval ' +
      'threshold less today’s counter deposits and the deposits waiting for approval. Never negative.',
    example: '16000000',
  })
  remaining!: string;
}

export class StartWorkflowDto {
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'Values of the fields the Start node declares, as text.',
    example: { accountNumber: '100000000123', amount: '2500000' },
  })
  @IsObject()
  input!: Record<string, string>;
}

export class DecideTaskDto {
  @ApiProperty({ enum: ['approved', 'rejected'] })
  @IsIn(['approved', 'rejected'])
  decision!: 'approved' | 'rejected';

  @ApiPropertyOptional({ maxLength: 500, example: 'Hồ sơ đầy đủ' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'Values of the fields this step fills (`form` of the task), as text.',
    example: { result: 'Đã đối chiếu chứng từ' },
  })
  @IsOptional()
  @IsObject()
  input?: Record<string, string>;
}

export class TaskListQueryDto {
  @ApiProperty({ enum: ['open', 'done'] })
  @IsIn(['open', 'done'])
  status!: 'open' | 'done';
}

export class StaffQueryDto {
  @ApiProperty({ enum: ['operator'] })
  @IsIn(['operator'])
  role!: 'operator';

  @ApiProperty({ enum: ['maker', 'checker'] })
  @IsIn(['maker', 'checker'])
  kind!: 'maker' | 'checker';
}

export class StartFieldDto {
  @ApiProperty({ example: 'amount' }) key!: string;
  @ApiProperty({ example: 'Số tiền (₫)' }) label!: string;
  @ApiProperty({
    enum: [
      'text',
      'email',
      'money',
      'account_number',
      'select',
      'staff',
      'id_number',
      'file',
      'fraud_flag',
      'graph_alert',
      'cash_count',
      'transfer_ref',
    ],
    example: 'money',
  })
  type!:
    | 'text'
    | 'email'
    | 'money'
    | 'account_number'
    | 'select'
    | 'staff'
    | 'id_number'
    | 'file'
    | 'fraud_flag'
    | 'graph_alert'
    | 'cash_count'
    | 'transfer_ref';
  @ApiProperty({ example: true }) required!: boolean;
  @ApiPropertyOptional({
    description: 'A cash_count field only: the key of the money field its notes must add up to',
    example: 'amount',
  })
  matches?: string;
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    description:
      '`{ field, op, value }`: required when the other field matches. `perAccount: true` means `value` is ' +
      'the whole approval threshold and the real bound is `GET /v1/workflow-deposit-allowance`.',
    example: { field: 'amount', op: '>', value: '{{limits.depositApprovalThreshold}}' },
  })
  requiredIf?: { field: string; op: string; value: string; perAccount?: boolean };
  @ApiPropertyOptional({ type: [String], example: ['maker', 'checker'] }) options?: string[];
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    description: '`{ role, kind }`: who may be picked in a staff field.',
    example: { role: 'operator', kind: 'checker' },
  })
  staffFilter?: { role: string; kind: string };
  @ApiPropertyOptional({
    description: 'The heading the field is shown under, when its step has more than one block.',
    example: 'Liên hệ người nhận',
  })
  section?: string;
}

export class StartableWorkflowDto {
  @ApiProperty({ example: 'counter-deposit' }) key!: string;
  @ApiProperty({ example: 'Nạp tiền tại quầy' }) name!: string;
  @ApiProperty({ example: 1 }) version!: number;
  @ApiProperty({ type: [StartFieldDto] }) fields!: StartFieldDto[];
}

export class StartResultDto {
  @ApiProperty({ format: 'uuid', example: '5b0c4c1e-7d7a-4d0e-9a6e-0f1d2b3c4d5e' })
  instanceId!: string;
  @ApiProperty({
    enum: ['RUNNING', 'WAITING', 'COMPLETED', 'REJECTED', 'FAILED'],
    example: 'WAITING',
  })
  status!: string;
}

export class DecideResultDto {
  @ApiProperty({
    enum: ['RUNNING', 'WAITING', 'COMPLETED', 'REJECTED', 'FAILED'],
    example: 'COMPLETED',
  })
  instanceStatus!: string;
}

export class InstanceSummaryDto {
  @ApiProperty({ format: 'uuid', example: '5b0c4c1e-7d7a-4d0e-9a6e-0f1d2b3c4d5e' }) id!: string;
  @ApiProperty({ example: 'counter-deposit' }) workflowKey!: string;
  @ApiProperty({ example: 'Nạp tiền tại quầy' }) workflowName!: string;
  @ApiProperty({
    enum: ['RUNNING', 'WAITING', 'COMPLETED', 'REJECTED', 'FAILED'],
    example: 'WAITING',
  })
  status!: string;
  @ApiProperty({ example: true }) startedByMe!: boolean;
  @ApiProperty({ format: 'date-time', example: '2026-12-15T08:30:00.000Z' }) createdAt!: string;
}

export class StepDto {
  @ApiProperty({ example: 'big' }) nodeId!: string;
  @ApiProperty({ example: 'Vượt ngưỡng?' }) nodeLabel!: string;
  @ApiProperty({ example: 'guard' }) nodeType!: string;
  @ApiProperty({ example: 'true' }) outcome!: string;
  @ApiProperty({ nullable: true, type: String, example: null }) errorCode!: string | null;
  @ApiProperty({ format: 'date-time', example: '2026-12-15T08:30:00.120Z' }) at!: string;
}

export class WorkflowFileDto {
  @ApiProperty({ format: 'uuid', example: '5b0d2a9e-3c41-4f6a-9d2b-7e8f1a2b3c4d' }) id!: string;
  @ApiProperty({ example: 'giay-nop-tien.pdf' }) name!: string;
  @ApiProperty({ example: 'application/pdf' }) contentType!: string;
  @ApiProperty({ example: 48213, description: 'Bytes' }) size!: number;
}

export class FieldValueDto {
  @ApiProperty({ example: 'amount' }) key!: string;
  @ApiProperty({ example: 'Số tiền (₫)' }) label!: string;
  @ApiProperty({ example: 'money' }) type!: string;
  @ApiProperty({
    description:
      'A staff field shows the person’s email, not their id. A citizen id is masked, except to the ' +
      'checker of an open task of the run. A file field shows the file’s name. A cash_count field is ' +
      'the canonical count, largest note first: `500000:10,100000:2`.',
    example: '150000000',
  })
  value!: string;
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'A file field only: the id to download the file with.',
    example: '5b0d2a9e-3c41-4f6a-9d2b-7e8f1a2b3c4d',
  })
  fileId?: string;
  @ApiPropertyOptional({
    description: 'The heading the field is shown under, if it has one.',
    example: 'Điều tra',
  })
  section?: string;
}

export class ProgressStepDto {
  @ApiProperty({ example: 'conclude' }) nodeId!: string;
  @ApiProperty({ example: 'Kết luận' }) label!: string;
  @ApiProperty({ enum: ['start', 'guard', 'human', 'api', 'end'], example: 'human' })
  type!: 'start' | 'guard' | 'human' | 'api' | 'end';
  @ApiProperty({
    enum: ['done', 'current', 'pending', 'failed'],
    example: 'current',
    description: '`pending` steps are the way ahead if every step is approved.',
  })
  state!: 'done' | 'current' | 'pending' | 'failed';
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'The person of a Human step, or the staff member who started the run.',
    example: 'checker@dbs.local',
  })
  by!: string | null;
  @ApiProperty({ nullable: true, type: String, format: 'date-time', example: null })
  at!: string | null;
}

export class OpenTaskDto {
  @ApiProperty({ format: 'uuid', example: '9d1a7f60-5a3e-4c0b-8b6e-1a2b3c4d5e6f' }) id!: string;
  @ApiProperty({ example: 'checker@dbs.local' }) assigneeEmail!: string;
}

export class InstanceDetailDto extends InstanceSummaryDto {
  @ApiProperty({ nullable: true, type: String, example: null }) errorCode!: string | null;
  @ApiProperty({ nullable: true, type: String, format: 'date-time', example: null })
  finishedAt!: string | null;
  @ApiProperty({ type: [FieldValueDto] }) fields!: FieldValueDto[];
  @ApiProperty({ type: [StepDto] }) steps!: StepDto[];
  @ApiProperty({ type: OpenTaskDto, nullable: true }) openTask!: OpenTaskDto | null;
  @ApiProperty({ type: [ProgressStepDto] }) progress!: ProgressStepDto[];
}

export class TaskSummaryDto {
  @ApiProperty({ format: 'uuid', example: '9d1a7f60-5a3e-4c0b-8b6e-1a2b3c4d5e6f' }) id!: string;
  @ApiProperty({ format: 'uuid', example: '5b0c4c1e-7d7a-4d0e-9a6e-0f1d2b3c4d5e' })
  instanceId!: string;
  @ApiProperty({ example: 'Duyệt nạp tiền' }) title!: string;
  @ApiProperty({ example: 'Nạp tiền tại quầy' }) workflowName!: string;
  @ApiProperty({ enum: ['OPEN', 'DONE'], example: 'OPEN' }) status!: string;
  @ApiProperty({ enum: ['approved', 'rejected'], nullable: true, type: String, example: null })
  decision!: string | null;
  @ApiProperty({ nullable: true, type: String, example: 'maker@dbs.local' })
  startedBy!: string | null;
  @ApiProperty({ format: 'date-time', example: '2026-12-15T08:30:00.000Z' }) createdAt!: string;
  @ApiProperty({ nullable: true, type: String, format: 'date-time', example: null })
  decidedAt!: string | null;
  @ApiProperty({ example: false, description: 'This step fills fields of the form.' })
  fillsFields!: boolean;
}

export class TaskAccountDto {
  @ApiProperty({ example: '100000000123' }) accountNumber!: string;
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'Masked, like every staff screen (ADR-22).',
    example: 'Nguyễn ••• Anh',
  })
  ownerName!: string | null;
}

export class TaskTransferDto {
  @ApiProperty({ format: 'uuid', example: '9b2f6d1a-3c4e-4f5a-8b7c-1d2e3f4a5b6c' })
  transferId!: string;
  @ApiProperty({ example: '1500000' }) amount!: string;
  @ApiProperty({ format: 'date-time', example: '2026-12-17T02:15:00.000Z' }) createdAt!: string;
  @ApiProperty({ enum: ['COMPLETED', 'REJECTED'], example: 'COMPLETED' }) status!: string;
  @ApiProperty({ nullable: true, type: String, example: '100000000456' })
  recipientAccountNumber!: string | null;
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'Masked, like every staff screen (ADR-22).',
    example: 'Trần ••• Hà',
  })
  recipientName!: string | null;
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'The risk level of the fraud flag on this transfer, if it has one.',
    example: 'HIGH',
  })
  fraudRiskLevel!: string | null;
}

export class TaskHistoryDto {
  @ApiProperty({ example: 'Kết luận' }) title!: string;
  @ApiProperty({ example: 'Trả lại', description: 'The button that was pressed' }) answer!: string;
  @ApiProperty({ nullable: true, type: String, example: 'Thiếu sao kê của người nhận' })
  note!: string | null;
  @ApiProperty({ example: 'checker@dbs.local' }) by!: string;
  @ApiProperty({ format: 'date-time', example: '2026-12-18T09:00:00.000Z' }) at!: string;
  @ApiProperty({ type: [FieldValueDto], description: 'What this step filled' })
  fields!: FieldValueDto[];
}

export class TaskDetailDto extends TaskSummaryDto {
  @ApiProperty({ type: TaskTransferDto, nullable: true }) transfer!: TaskTransferDto | null;
  @ApiProperty({ type: [TaskHistoryDto], description: 'The steps of the run answered so far' })
  history!: TaskHistoryDto[];
  @ApiProperty({ type: [ProgressStepDto] }) progress!: ProgressStepDto[];
  @ApiProperty({ example: true, description: 'This step can be turned down' }) canReject!: boolean;
  @ApiProperty({ example: false }) requireNote!: boolean;
  @ApiProperty({ nullable: true, type: String, example: 'Khóa thật' }) approveLabel!: string | null;
  @ApiProperty({ nullable: true, type: String, example: 'Bỏ khóa' }) rejectLabel!: string | null;
  @ApiProperty({ nullable: true, type: String, example: null }) note!: string | null;
  @ApiProperty({ type: [FieldValueDto], description: 'What is filled so far; read only' })
  fields!: FieldValueDto[];
  @ApiProperty({
    type: [StartFieldDto],
    description: 'What I fill to complete this step; empty unless it is my open task.',
  })
  form!: StartFieldDto[];
  @ApiProperty({ type: TaskAccountDto, nullable: true }) account!: TaskAccountDto | null;
  @ApiProperty({ example: false, description: 'A note is required to approve, not to reject.' })
  requireApproveNote!: boolean;
  @ApiProperty({
    type: TaskReviewDto,
    nullable: true,
    description:
      'The account’s money and risk, for the checker of this open task; `null` otherwise.',
  })
  review!: TaskReviewDto | null;
}

export class StaffMemberDto {
  @ApiProperty({ format: 'uuid', example: '3f2504e0-4f89-41d3-9a0c-0305e82c3301' })
  userId!: string;
  @ApiProperty({ example: 'checker@dbs.local' }) email!: string;
}

export class StaffMeDto {
  @ApiProperty({ enum: ['operator', 'auditor', 'admin'], example: 'operator' }) role!: string;
  @ApiProperty({ enum: ['maker', 'checker'], nullable: true, type: String, example: 'maker' })
  kind!: 'maker' | 'checker' | null;
}
