/**
 * Errors of the API are `application/problem+json` with a stable `errorCode` and the
 * `correlationId` the server logged under. The UI branches on `errorCode` and `status`, never on
 * `detail`, which is English and may be reworded.
 */
export class ApiProblem extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string | undefined,
    readonly detail: string | undefined,
    readonly correlationId: string | undefined,
    /** Seconds from `Retry-After`, on a 429 or 503. */
    readonly retryAfterSeconds?: number,
    /** Per-field messages of a 400. */
    readonly errors: string[] = [],
    /** The transfer a 422 rejection was recorded as: its status page explains it. */
    readonly transferId?: string,
    /** Which field of the ID card broke a rule (ID_CARD_INVALID). */
    readonly field?: string,
    /** Wrong tries left before transfers lock (TRANSACTION_PIN_INVALID). */
    readonly attemptsLeft?: number,
    /** Seconds until the PIN lock ends (TRANSACTION_PIN_LOCKED). */
    readonly lockedForSeconds?: number,
    /** What is wrong with a workflow graph, and at which node (WORKFLOW_VALIDATION_FAILED). */
    readonly issues: { code: string; nodeId?: string }[] = [],
    /** TRANSACTION_OTP_REQUIRED: the masked mailbox and when another code may be asked for. */
    readonly otp: { sentTo?: string; resendAfterSeconds?: number } = {},
  ) {
    super(detail ?? errorCode ?? `HTTP ${status}`);
    this.name = 'ApiProblem';
  }
}

function issuesOf(value: unknown): { code: string; nodeId?: string }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (item === null || typeof item !== 'object') return [];
    const { code, nodeId } = item as { code?: unknown; nodeId?: unknown };
    if (typeof code !== 'string') return [];
    return [typeof nodeId === 'string' ? { code, nodeId } : { code }];
  });
}

/** Builds an `ApiProblem` from a response and its already-parsed body (anything, even nothing). */
export function toProblem(response: Response, body: unknown): ApiProblem {
  const record = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const text = (key: string) => (typeof record[key] === 'string' ? record[key] : undefined);
  const retryAfter = Number(response.headers.get('Retry-After'));
  const errors = Array.isArray(record.errors)
    ? record.errors.filter((e): e is string => typeof e === 'string')
    : [];
  return new ApiProblem(
    response.status,
    text('errorCode'),
    text('detail'),
    text('correlationId') ?? response.headers.get('X-Correlation-Id') ?? undefined,
    Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
    errors,
    text('transferId'),
    text('field'),
    typeof record.attemptsLeft === 'number' ? record.attemptsLeft : undefined,
    typeof record.retryAfterSeconds === 'number' ? record.retryAfterSeconds : undefined,
    issuesOf(record.issues),
    {
      sentTo: text('sentTo'),
      resendAfterSeconds:
        typeof record.resendAfterSeconds === 'number' ? record.resendAfterSeconds : undefined,
    },
  );
}

const MESSAGES: Record<string, string> = {
  ACCOUNT_NOT_ACTIVE: 'Tài khoản nguồn hoặc tài khoản nhận đang bị khóa hoặc không tồn tại.',
  LIMIT_PER_TX_EXCEEDED: 'Số tiền vượt hạn mức cho một giao dịch.',
  LIMIT_PER_DAY_EXCEEDED: 'Số tiền vượt hạn mức chuyển trong ngày.',
  INSUFFICIENT_FUNDS: 'Số dư không đủ.',
  FUND_CLOSED: 'Quỹ đã hết đợt nhận ủng hộ.',
  FUND_NOT_AVAILABLE: 'Quỹ chưa đến thời điểm được chi.',
  IDEMPOTENCY_KEY_REQUIRED: 'Yêu cầu thiếu mã chống gửi trùng. Hãy tải lại trang và thử lại.',
  IDEMPOTENCY_KEY_REUSED: 'Yêu cầu này đã được gửi với nội dung khác. Hãy bắt đầu lại.',
  ACCOUNT_LIMIT_REACHED: 'Bạn đã có đủ số tài khoản tối đa.',
  ACCOUNT_NOT_FOUND: 'Không tìm thấy tài khoản với số này.',
  UNAUTHENTICATED: 'Phiên đã hết hạn hoặc bị thu hồi. Hãy đăng nhập lại.',
  TOKEN_EXPIRED: 'Phiên đã hết hạn hoặc bị thu hồi. Hãy đăng nhập lại.',
  SESSION_REVOKED: 'Phiên đã hết hạn hoặc bị thu hồi. Hãy đăng nhập lại.',
  FORBIDDEN: 'Bạn không có quyền thực hiện thao tác này.',
  FLAG_ALREADY_REVIEWED: 'Cờ này đã được review.',
  DEPOSIT_LIMIT_EXCEEDED: 'Số tiền vượt trần một lệnh nạp tại quầy.',
  DEPOSIT_APPROVAL_REQUIRED: 'Tổng nạp trong ngày vượt ngưỡng, cần người duyệt.',
  WORKFLOW_FILE_TOO_LARGE: 'Tệp tối đa 5 MB.',
  WORKFLOW_FILE_TYPE_NOT_ALLOWED: 'Chỉ nhận tệp PDF, PNG hoặc JPEG.',
  WORKFLOW_FILE_STORAGE_UNAVAILABLE: 'Chưa lưu được tệp. Hãy thử lại sau.',
  APPROVAL_ALREADY_DECIDED: 'Yêu cầu này đã được xử lý.',
  APPROVAL_SELF_DECISION: 'Bạn không thể tự duyệt yêu cầu do mình gửi.',
  ID_CARD_UNREADABLE: 'Mã QR này không phải mã trên CCCD gắn chip.',
  ID_CARD_INVALID: 'Thông tin trên CCCD không hợp lệ.',
  ID_CARD_UNDERAGE: 'Bạn cần đủ 18 tuổi để mở tài khoản.',
  ID_CARD_ALREADY_USED: 'CCCD này đã được dùng để mở tài khoản khác.',
  PHONE_NUMBER_INVALID: 'Số điện thoại không phải số di động Việt Nam.',
  TRANSACTION_PIN_WEAK:
    'Mã PIN quá dễ đoán. Tránh các số giống nhau, dãy liên tiếp hoặc ngày sinh của bạn.',
  TRANSACTION_PIN_REQUIRED: 'Hãy nhập mã PIN giao dịch.',
  TRANSACTION_PIN_NOT_SET:
    'Tài khoản này chưa có mã PIN giao dịch nên chưa chuyển tiền được. Hãy liên hệ nhân viên.',
  WORKFLOW_NOT_FOUND: 'Không tìm thấy workflow, lượt chạy hoặc task này.',
  WORKFLOW_NOT_STARTABLE: 'Tài khoản của bạn không được bắt đầu workflow này.',
  WORKFLOW_INPUT_INVALID: 'Thông tin nhập chưa hợp lệ. Hãy kiểm tra lại các ô trong biểu mẫu.',
  WORKFLOW_VALIDATION_FAILED: 'Workflow chưa hợp lệ.',
  WORKFLOW_VERSION_LOCKED: 'Phiên bản này đã bị thay đổi ở nơi khác. Hãy tải lại trang.',
  WORKFLOW_KEY_TAKEN: 'Mã workflow này đã tồn tại.',
  WORKFLOW_NO_ASSIGNEE: 'Chưa có nhân viên nào nhận được bước tiếp theo.',
  DISPUTE_NOT_ELIGIBLE: 'Giao dịch này không còn tra soát được.',
  DISPUTE_ALREADY_OPEN: 'Giao dịch này đang được tra soát.',
  WORKFLOW_REVIEW_UNRESOLVED:
    'Workflow này kết thúc mà không quyết định khóa của tài khoản, nên chưa có gì thay đổi.',
  TASK_NOT_ASSIGNEE: 'Task này không được giao cho bạn.',
  TASK_ALREADY_DECIDED: 'Task này đã được xử lý.',
  ASSIGNEE_NOT_CHECKER: 'Người được chọn không phải checker.',
  STAFF_NOT_REGISTERED:
    'Tài khoản của bạn chưa có trong danh bạ nhân viên nên chưa biết là maker hay checker. Hãy liên hệ admin.',
  STAFF_ALREADY_EXISTS: 'Email này đã có tài khoản nhân viên.',
  ACCOUNT_ALREADY_LOCKED: 'Tài khoản này đang bị khóa.',
  ACCOUNT_NOT_UNDER_REVIEW: 'Tài khoản này không còn do lượt xem xét này giữ.',
  HUMAN_DECISION_REQUIRED: 'Bước khóa này không khớp với quyết định của checker.',
  TRANSACTION_OTP_REQUIRED: 'Hãy nhập mã OTP đã gửi tới email.',
  TRANSACTION_OTP_EXPIRED: 'Mã OTP đã hết hiệu lực. Hãy gửi lại mã. Tiền chưa bị trừ.',
  RATE_LIMITED: 'Bạn thao tác quá nhanh. Hãy chờ một lát rồi thử lại.',
  SERVICE_TEMPORARILY_UNAVAILABLE: 'Hệ thống tạm thời bận. Hãy thử lại sau ít giây.',
};

/** A sentence for the person in front of the screen. Unknown codes get a generic sentence. */
const ID_CARD_FIELD: Record<string, string> = {
  idNumber: 'Số CCCD không hợp lệ hoặc không khớp ngày sinh, giới tính.',
  fullName: 'Họ tên trên CCCD không hợp lệ.',
  dateOfBirth: 'Ngày sinh trên CCCD không hợp lệ.',
  gender: 'Giới tính trên CCCD không hợp lệ.',
  permanentAddress: 'Nơi thường trú trên CCCD không hợp lệ.',
  issuedOn: 'Ngày cấp CCCD không hợp lệ.',
};

/** `14 phút 52 giây`, for a lock that has minutes left. */
export function formatWait(seconds: number): string {
  const total = Math.max(1, Math.ceil(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes === 0) return `${rest} giây`;
  return rest === 0 ? `${minutes} phút` : `${minutes} phút ${rest} giây`;
}

export function describeProblem(problem: ApiProblem): string {
  if (problem.errorCode === 'TRANSACTION_PIN_INVALID') {
    const left = problem.attemptsLeft;
    return left === undefined
      ? 'Mã PIN không đúng. Tiền chưa bị trừ.'
      : `Mã PIN không đúng. Bạn còn ${left} lần thử. Tiền chưa bị trừ.`;
  }
  if (problem.errorCode === 'TRANSACTION_PIN_LOCKED') {
    const wait = problem.lockedForSeconds
      ? ` Thử lại sau ${formatWait(problem.lockedForSeconds)}.`
      : '';
    return `Bạn đã nhập sai mã PIN quá nhiều lần nên chuyển tiền bị tạm khóa.${wait} Tiền chưa bị trừ.`;
  }
  if (problem.errorCode === 'TRANSACTION_OTP_INVALID') {
    const left = problem.attemptsLeft;
    return left === undefined
      ? 'Mã OTP không đúng. Tiền chưa bị trừ.'
      : `Mã OTP không đúng. Bạn còn ${left} lần thử. Tiền chưa bị trừ.`;
  }
  if (problem.errorCode === 'TRANSACTION_OTP_LIMITED') {
    const wait = problem.lockedForSeconds
      ? ` Thử lại sau ${formatWait(problem.lockedForSeconds)}.`
      : '';
    return `Bạn đã yêu cầu quá nhiều mã OTP.${wait} Tiền chưa bị trừ.`;
  }
  const cardField = problem.field ? ID_CARD_FIELD[problem.field] : undefined;
  if (problem.errorCode === 'ID_CARD_INVALID' && cardField) return cardField;
  const known = problem.errorCode ? MESSAGES[problem.errorCode] : undefined;
  if (known) {
    if (problem.status === 429 && problem.retryAfterSeconds) {
      return `${known} Thử lại sau ${problem.retryAfterSeconds} giây.`;
    }
    return known;
  }
  if (problem.status === 404) return 'Không tìm thấy.';
  if (problem.status === 400) return 'Dữ liệu gửi lên không hợp lệ.';
  if (problem.status === 413) return 'Dữ liệu gửi lên quá lớn.';
  const trace = problem.correlationId ? ` Mã truy vết: ${problem.correlationId}.` : '';
  return `Đã có lỗi xảy ra (HTTP ${problem.status}).${trace}`;
}

/** A network failure or anything that is not an `ApiProblem`. */
export function describeError(error: unknown): string {
  if (error instanceof ApiProblem) return describeProblem(error);
  return 'Không kết nối được tới máy chủ. Kiểm tra mạng rồi thử lại.';
}
