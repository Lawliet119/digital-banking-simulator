/**
 * Machine-readable error codes carried in the `errorCode` field of an error response.
 *
 * Why this exists: the human `detail` text is reworded and translated over time, so a client
 * (or a test) that branches on it breaks the next time someone improves the wording. A client
 * that must behave differently for two errors sharing an HTTP status needs a value that is
 * stable by contract. Tests assert on these codes, never on message text.
 *
 * Rule: add a member only when a client must branch on it. An error nobody branches on needs a
 * good `detail`, not a code.
 *
 * The first six members double as the stored `transfers.reject_reason` of a REJECTED transfer
 * (see reject-reason.ts), so the value in the database equals the value on the wire.
 */
export enum ErrorCode {
  // ── Business rejections of a transfer / deposit (HTTP 422, status = REJECTED) ──
  /** Source or destination account is not ACTIVE (locked or missing). BR-05, BR-12. */
  ACCOUNT_NOT_ACTIVE = 'ACCOUNT_NOT_ACTIVE',
  /** Amount exceeds the per-transaction limit. BR-06. */
  LIMIT_PER_TX_EXCEEDED = 'LIMIT_PER_TX_EXCEEDED',
  /** Amount would push today's outgoing total over the daily limit. BR-06. */
  LIMIT_PER_DAY_EXCEEDED = 'LIMIT_PER_DAY_EXCEEDED',
  /** Source balance is lower than the amount. BR-03. */
  INSUFFICIENT_FUNDS = 'INSUFFICIENT_FUNDS',
  /** No longer returned (ADR-17): a fund takes transfers after its drive. Kept for transfers stored with it. */
  FUND_CLOSED = 'FUND_CLOSED',
  /** The source is a donation account still in its drive: it may pay out from `funds_available_at`. ADR-17. */
  FUND_NOT_AVAILABLE = 'FUND_NOT_AVAILABLE',

  // ── Counter deposits and maker-checker (four eyes) ──
  /** A counter deposit above `DEPOSIT_LIMIT_PER_TX` (HTTP 422). Nothing is written but the audit row. */
  DEPOSIT_LIMIT_EXCEEDED = 'DEPOSIT_LIMIT_EXCEEDED',
  /** ADR-25: the account's counter deposits today, with this one, are over the approval threshold and no checker approved. */
  DEPOSIT_APPROVAL_REQUIRED = 'DEPOSIT_APPROVAL_REQUIRED',
  /** A workflow attachment is larger than the limit. */
  WORKFLOW_FILE_TOO_LARGE = 'WORKFLOW_FILE_TOO_LARGE',
  /** A workflow attachment is not a PDF, PNG or JPEG. */
  WORKFLOW_FILE_TYPE_NOT_ALLOWED = 'WORKFLOW_FILE_TYPE_NOT_ALLOWED',
  /** This environment has nowhere to keep workflow attachments. */
  WORKFLOW_FILE_STORAGE_UNAVAILABLE = 'WORKFLOW_FILE_STORAGE_UNAVAILABLE',
  /** The approval request was already approved or rejected (HTTP 409). */
  APPROVAL_ALREADY_DECIDED = 'APPROVAL_ALREADY_DECIDED',
  /** The operator who filed a request tried to approve or reject it (HTTP 422): four eyes. */
  APPROVAL_SELF_DECISION = 'APPROVAL_SELF_DECISION',

  // ── Workflow engine (ADR-25) ──
  /** The workflow, instance or task does not exist, or is not the caller's to see (HTTP 404). */
  WORKFLOW_NOT_FOUND = 'WORKFLOW_NOT_FOUND',
  /** The caller's role or maker/checker kind may not start this workflow (HTTP 403). */
  WORKFLOW_NOT_STARTABLE = 'WORKFLOW_NOT_STARTABLE',
  /** The start form did not pass validation; `issues` lists each field (HTTP 422). */
  WORKFLOW_INPUT_INVALID = 'WORKFLOW_INPUT_INVALID',
  /** The graph cannot be saved or published; `issues` lists what is wrong, with the node (HTTP 422). */
  WORKFLOW_VALIDATION_FAILED = 'WORKFLOW_VALIDATION_FAILED',
  /** The version is not in the status the request needs: edit and publish need a draft, retiring needs the published one (HTTP 409). */
  WORKFLOW_VERSION_LOCKED = 'WORKFLOW_VERSION_LOCKED',
  /** A workflow with this key already exists (HTTP 409). */
  WORKFLOW_KEY_TAKEN = 'WORKFLOW_KEY_TAKEN',
  /** ADR-26: a run would end while a customer account is still locked for its review. */
  WORKFLOW_REVIEW_UNRESOLVED = 'WORKFLOW_REVIEW_UNRESOLVED',
  WORKFLOW_NO_ASSIGNEE = 'WORKFLOW_NO_ASSIGNEE',
  /** ADR-28: not a transfer the caller may still dispute. */
  DISPUTE_NOT_ELIGIBLE = 'DISPUTE_NOT_ELIGIBLE',
  DISPUTE_ALREADY_OPEN = 'DISPUTE_ALREADY_OPEN',
  /** The caller is not the person the task was given to (HTTP 403). */
  TASK_NOT_ASSIGNEE = 'TASK_NOT_ASSIGNEE',
  /** The task was already decided (HTTP 409). */
  TASK_ALREADY_DECIDED = 'TASK_ALREADY_DECIDED',
  /** The person named to decide is not a checker (instance error code). */
  ASSIGNEE_NOT_CHECKER = 'ASSIGNEE_NOT_CHECKER',
  /** A workflow that needs a maker or checker was started by a staff member with no directory row (HTTP 403). */
  STAFF_NOT_REGISTERED = 'STAFF_NOT_REGISTERED',
  /** The email already has a staff account (instance error code). */
  STAFF_ALREADY_EXISTS = 'STAFF_ALREADY_EXISTS',
  /** A review lock was asked for an account that is already locked (instance error code, ADR-26). */
  ACCOUNT_ALREADY_LOCKED = 'ACCOUNT_ALREADY_LOCKED',
  /** The run no longer holds the review lock it wants to confirm or lift (instance error code, ADR-26). */
  ACCOUNT_NOT_UNDER_REVIEW = 'ACCOUNT_NOT_UNDER_REVIEW',
  /** A lock step does not match what the checker decided, or has no decision at all (instance error code, ADR-26). */
  HUMAN_DECISION_REQUIRED = 'HUMAN_DECISION_REQUIRED',

  // ── Idempotency ──
  /** A transfer or deposit was sent without the `Idempotency-Key` header (HTTP 400). */
  IDEMPOTENCY_KEY_REQUIRED = 'IDEMPOTENCY_KEY_REQUIRED',
  /** The same `Idempotency-Key` was reused with a different request body (HTTP 422). BR-07. */
  IDEMPOTENCY_KEY_REUSED = 'IDEMPOTENCY_KEY_REUSED',

  // ── Accounts ──
  /** The customer already has the maximum number of accounts (HTTP 409). BR-14. */
  ACCOUNT_LIMIT_REACHED = 'ACCOUNT_LIMIT_REACHED',

  /**
   * `GET /v1/accounts/lookup` found no customer account with that number (HTTP 404). A SYSTEM
   * account answers the same, so the response cannot tell the two apart.
   */
  ACCOUNT_NOT_FOUND = 'ACCOUNT_NOT_FOUND',

  // ── Authentication (token verification, HTTP 401) ──
  /**
   * No bearer token, a malformed token, a bad signature, an unknown signing key, or a wrong
   * `iss` / `client_id` / `token_use`. The client must sign in again — retrying the same
   * request will never succeed. DBS-50.
   */
  UNAUTHENTICATED = 'UNAUTHENTICATED',
  /**
   * The access token's `exp` is in the past. Distinct from UNAUTHENTICATED: a client holding a
   * refresh token may retry via silent refresh instead of forcing a full re-login. DBS-50.
   */
  TOKEN_EXPIRED = 'TOKEN_EXPIRED',

  // ── Authorization (role check, HTTP 403) ──
  /**
   * The token is valid but none of the caller's roles may use this endpoint (HTTP 403). Retrying
   * with the same token will never succeed; the client should not offer the action at all. The
   * response never says which role was needed. Another user's resource is a 404, not this. DBS-51.
   */
  FORBIDDEN = 'FORBIDDEN',
  /**
   * The caller is a customer who has an account LOCKED by an operator (ML M10): every customer endpoint
   * answers this (HTTP 403) until the lock is lifted. The client shows the suspension screen and signs
   * out; it never says why the account was locked.
   */
  ACCOUNT_SUSPENDED = 'ACCOUNT_SUSPENDED',

  // ── Session ──
  /**
   * The presented token was issued before the user's sessions were revoked, e.g. an operator
   * locked the account (HTTP 401). Distinct from an expired token: re-using the same token
   * will never work, so the client must sign in again. BR-12.
   */
  SESSION_REVOKED = 'SESSION_REVOKED',

  // ── Sign-up with the ID card QR ──
  /** The QR text is not an ID card's QR at all (HTTP 422). */
  ID_CARD_UNREADABLE = 'ID_CARD_UNREADABLE',
  /** A field of the card breaks a rule (number, name, dates, sex, address); `field` names it (HTTP 422). */
  ID_CARD_INVALID = 'ID_CARD_INVALID',
  /** The holder is younger than 18 (HTTP 422). */
  ID_CARD_UNDERAGE = 'ID_CARD_UNDERAGE',
  /** Another customer already signed up with this card (HTTP 409). */
  ID_CARD_ALREADY_USED = 'ID_CARD_ALREADY_USED',
  /** The phone number is not a Vietnamese mobile number (HTTP 422). */
  PHONE_NUMBER_INVALID = 'PHONE_NUMBER_INVALID',

  // ── Transaction PIN (ADR-18) ──
  /** The six-digit PIN is not a valid new PIN: wrong length, repeated or sequential digits, or a birth date (HTTP 422). */
  TRANSACTION_PIN_WEAK = 'TRANSACTION_PIN_WEAK',
  /** A transfer arrived without the six-digit PIN (HTTP 422). */
  TRANSACTION_PIN_REQUIRED = 'TRANSACTION_PIN_REQUIRED',
  /** The PIN typed to confirm a transfer is wrong; `attemptsLeft` says how many tries remain (HTTP 422). */
  TRANSACTION_PIN_INVALID = 'TRANSACTION_PIN_INVALID',
  /** Too many wrong PINs: transfers are refused until the lock ends; `retryAfterSeconds` says when (HTTP 422). */
  TRANSACTION_PIN_LOCKED = 'TRANSACTION_PIN_LOCKED',
  /** The customer has no PIN (a profile made before ADR-18); the database has to be rebuilt (HTTP 422). */
  TRANSACTION_PIN_NOT_SET = 'TRANSACTION_PIN_NOT_SET',

  // ── Email code of a large transfer (ADR-27) ──
  /** A transfer above the threshold needs the code mailed to the customer; `sentTo`, `expiresInSeconds`, `resendAfterSeconds` (HTTP 422). */
  TRANSACTION_OTP_REQUIRED = 'TRANSACTION_OTP_REQUIRED',
  /** The code is wrong; `attemptsLeft` says how many tries remain (HTTP 422). */
  TRANSACTION_OTP_INVALID = 'TRANSACTION_OTP_INVALID',
  /** The code is too old, used up, or belongs to another request; ask for a new one (HTTP 422). */
  TRANSACTION_OTP_EXPIRED = 'TRANSACTION_OTP_EXPIRED',
  /** Too many codes mailed in a short time; `retryAfterSeconds` says when (HTTP 422). */
  TRANSACTION_OTP_LIMITED = 'TRANSACTION_OTP_LIMITED',

  // ── Fraud review ──
  /** The fraud flag already has a conclusion; a second review is refused (HTTP 409). AC-10.1. */
  FLAG_ALREADY_REVIEWED = 'FLAG_ALREADY_REVIEWED',

  // ── Protection ──
  /** Too many requests (HTTP 429). */
  RATE_LIMITED = 'RATE_LIMITED',
  /**
   * A transient database failure (deadlock that survived retries, lost connection). The request
   * made no change; the client should retry with the SAME `Idempotency-Key` (HTTP 503 +
   * `Retry-After`).
   */
  SERVICE_TEMPORARILY_UNAVAILABLE = 'SERVICE_TEMPORARILY_UNAVAILABLE',
}
