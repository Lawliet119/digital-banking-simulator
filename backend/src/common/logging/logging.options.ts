import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { format } from 'node:util';
import pino, { type Level } from 'pino';
import type { Options } from 'pino-http';
import type { RequestWithCorrelationId } from '../middleware/correlation-id.middleware';
import { CORRELATION_ID_HEADER } from '../middleware/correlation-id.middleware';
import { logLevels } from '../utils/log-levels';

export interface LoggingSettings {
  role: 'api' | 'worker' | 'both';
  logLevel?: string;
}

const LEVELS: Record<string, Level> = {
  verbose: 'trace',
  debug: 'debug',
  log: 'info',
  warn: 'warn',
  error: 'error',
  fatal: 'fatal',
};
// Keys are normalised first (lower case, no "_" or "-"). Long, specific words match as a
// substring. Short words that also sit inside harmless keys ("footprint" holds "otp", "span"
// holds "pan") match the whole key, or only as a suffix, so "toAccountNo" and "newPin" are
// caught while "cardNotPresent" and "accountNotFound" are not.
const PRIVATE_KEY =
  /authorization|password|passwd|secret|token|cookie|accountnumber|iban|cardnumber|cvv|credential|apikey|privatekey|pwd|jwt|passphrase|connectionstring|databaseurl|securitycode|idnumber|cccd|idcardqr|nationalid/;
const PRIVATE_EXACT_KEYS = new Set([
  'pan',
  'cardpan',
  'pannumber',
  'otpcode',
  'otpvalue',
  'totp',
  'totpcode',
  'mfacode',
  'smscode',
  'verificationcode',
  'pincode',
  'cardpin',
  'cvc2',
  'sid',
  'sessionid',
  'pass',
  'dsn',
  'signature',
  'auth',
  // Personal data (BL-024): `customers.full_name` and the DTO names built from it.
  'fullname',
  'ownername',
  'customername',
]);
const PRIVATE_KEY_SUFFIXES = ['accountno', 'accountnum', 'cardno', 'cardnum', 'pin', 'otp', 'cvc'];
const OMITTED_KEYS = new Set([
  'body',
  'query',
  'parameters',
  'sql',
  'stack',
  'cause',
  'url',
  'originalurl',
  'raw',
  'headers',
  'rawheaders',
]);
/** A longer string is replaced, not scanned: the scan must stay linear and cheap per log call. */
const MAX_SCANNED_LENGTH = 4096;
/** Total characters scanned in one log call, so many long strings cannot add up to a stall. */
const SCAN_BUDGET = 65_536;
/** Flat cost of scanning one string, on top of its length. */
const STRING_COST = 32;
/** Entries of one array that are kept; a log line is not the place for a huge collection. */
const MAX_ARRAY_ITEMS = 1000;

interface ScanBudget {
  left: number;
}

function isPrivateKey(normalized: string): boolean {
  return (
    PRIVATE_KEY.test(normalized) ||
    PRIVATE_EXACT_KEYS.has(normalized) ||
    PRIVATE_KEY_SUFFIXES.some(suffix => normalized.endsWith(suffix))
  );
}
const METHODS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'CONNECT',
  'TRACE',
]);
const REDACTED = '[Redacted]';

const MAX_CAUSE_DEPTH = 4;
/** A SQLSTATE read from the driver is 5 characters and never carries data. */
const DRIVER_SQLSTATE = /^[0-9A-Z]{5}$/;
/** A bare `code` may come from anywhere, so only classes with no user data are kept. */
const BARE_SQLSTATE = /^(?:08|23|25|28|3D|40|42|53|55|57|58)[A-Z0-9]{3}$/;
const NETWORK_CODE = /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)$/;
/**
 * A Neo4j status code (`Neo.<Classification>.<Category>.<Title>`, BL-458): a fixed name from the server's list,
 * never data. Before this, `Delayed graph scoring poll failed` logged only `errorType` and the load test of
 * 2026-12-04 could not tell a timeout from a lost connection.
 */
const NEO4J_CODE =
  /^Neo\.(?:ClientError|ClientNotification|TransientError|DatabaseError)\.[A-Za-z]{1,40}\.[A-Za-z]{1,80}$/;

/** PiiCipherError (ADR-23): a fixed word, so a wrong or missing key is visible in the logs. */
const PII_CODE = /^PII_CIPHER_FAILED$/;

/** First `code` on the error or what it wraps, in the order pg-error.util walks it. */
function findCode(error: unknown): { code: string; fromDriver: boolean } | undefined {
  let current: unknown = error;
  let viaDriver = false;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current && typeof current === 'object'; depth++) {
    const record = current as { code?: unknown; driverError?: unknown; cause?: unknown };
    const driver = record.driverError;
    if (typeof record.code === 'string') {
      // TypeORM's QueryFailedError copies the driver's properties onto itself.
      const copied =
        driver !== null &&
        typeof driver === 'object' &&
        (driver as { code?: unknown }).code === record.code;
      return { code: record.code, fromDriver: viaDriver || copied };
    }
    if (driver != null) {
      current = driver;
      viaDriver = true;
    } else {
      current = record.cause;
    }
  }
  return undefined;
}

/**
 * Error text can contain SQL values and credentials; only a bounded technical code is safe.
 * Total: a hostile value (revoked Proxy, throwing getter) yields `NonError`, never an exception,
 * because callers use it on error paths where a second failure would hide the first.
 */
export function safeErrorMetadata(error: unknown): { errorType: string; code?: string } {
  try {
    const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
    const found = findCode(error);
    const validCode =
      found !== undefined &&
      ((found.fromDriver && DRIVER_SQLSTATE.test(found.code)) ||
        BARE_SQLSTATE.test(found.code) ||
        NETWORK_CODE.test(found.code) ||
        NEO4J_CODE.test(found.code) ||
        PII_CODE.test(found.code));
    return {
      errorType: error instanceof Error || record.errorType === 'Error' ? 'Error' : 'NonError',
      ...(validCode ? { code: found.code } : {}),
    };
  } catch {
    return { errorType: 'NonError' };
  }
}

function requestFields(value: unknown): { method?: string } {
  const method = value && typeof value === 'object' && 'method' in value ? value.method : undefined;
  return typeof method === 'string' && METHODS.has(method) ? { method } : {};
}

function responseFields(value: unknown): { statusCode?: number } {
  const status =
    value && typeof value === 'object' && 'statusCode' in value ? value.statusCode : undefined;
  return typeof status === 'number' && status >= 100 && status <= 599 ? { statusCode: status } : {};
}

function isErrorRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    'message' in value &&
    ('stack' in value || 'code' in value || 'cause' in value || 'name' in value)
  );
}

const OMITTED = '[Omitted]';
const FALLBACK_MESSAGE = 'Log call failed';
/** Keys the logger owns. A caller never sets them: they come from the logger itself. */
const ENVELOPE_KEYS = new Set([
  'level',
  'time',
  'message',
  'msg',
  'appRole',
  'role',
  'correlationId',
]);

/** Reads something a hostile value can make throw (getter, Proxy trap); a failure is not fatal. */
function guarded<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/**
 * Copies a value into a plain, safe structure. A nested value that cannot be read becomes
 * `[Omitted]` on its own, so one bad entry never costs the healthy fields next to it. Only a true
 * cycle (an object inside itself) is cut, a shared object that is not a cycle is kept.
 */
function sanitize(
  value: unknown,
  path = new Set<object>(),
  depth = 0,
  budget: ScanBudget = { left: SCAN_BUDGET },
): unknown {
  if (typeof value === 'string') return scrubSecrets(value, budget);
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return safeErrorMetadata(value);
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return undefined;
  if (isErrorRecord(value)) return safeErrorMetadata(value);
  if (path.has(value) || depth > 12) return OMITTED;
  path.add(value);
  try {
    const child = (read: () => unknown) =>
      guarded(() => sanitize(read(), path, depth + 1, budget), OMITTED);
    if (Array.isArray(value)) {
      const items = value as unknown[];
      const kept = Math.min(items.length, MAX_ARRAY_ITEMS);
      const copy: unknown[] = Array.from({ length: kept }, (_, index) => child(() => items[index]));
      if (items.length > kept) copy.push(`[+${items.length - kept} omitted]`);
      return copy;
    }
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record).map(key => {
        const normalized = key.toLowerCase().replace(/[_-]/g, '');
        if (isPrivateKey(normalized) || OMITTED_KEYS.has(normalized)) return [key, REDACTED];
        const item = guarded(() => record[key], OMITTED);
        if (key === 'req') return [key, guarded(() => requestFields(item), {})];
        if (key === 'res') return [key, guarded(() => responseFields(item), {})];
        if (key === 'err' || key === 'error') return [key, safeErrorMetadata(item)];
        if ((key === 'message' || key === 'msg') && typeof item === 'string')
          return [key, safeMessage(item, budget)];
        return [key, child(() => item)];
      }),
    );
  } finally {
    path.delete(value);
  }
}

/** New object with the caller's fields minus the envelope keys; the caller's object is untouched. */
function callerFields(value: object): Record<string, unknown> {
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .filter(key => !ENVELOPE_KEYS.has(key))
      .map(key => [key, guarded(() => record[key], OMITTED)]),
  );
}

/** Bindings that identify the context. They are bound once and then never replaced. */
const CONTEXT_KEYS = ['role', 'correlationId'] as const;
/** What a correlationId bound by other code becomes when it is not a UUID. */
export const INVALID_CORRELATION = '[Invalid]';
const BINDING_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseChindings(chindings: unknown): Record<string, unknown> {
  if (typeof chindings !== 'string' || chindings === '') return {};
  const parsed: unknown = JSON.parse(`{${chindings.slice(1)}}`);
  return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

function isBound(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function validContextValue(key: (typeof CONTEXT_KEYS)[number], value: unknown): boolean {
  return key === 'role'
    ? value === 'api' || value === 'worker'
    : typeof value === 'string' && BINDING_UUID.test(value);
}

/**
 * Pino writes the bindings of `child()` as given, joined to the parent's, so two bindings of
 * `correlationId` would be two keys in the line, and a secret in a binding would be written in
 * every later line. `onChild` runs right after a child is made: this rebuilds its bindings as one
 * object. `role` and `correlationId` keep the value the parent already bound (a context is bound
 * once), take the child's only when it is valid and the parent had none; an invalid role is left to
 * the mixin and an invalid correlationId becomes the marker `[Invalid]`; the envelope keys of the line are dropped; everything else is masked like a log
 * object. Failing means the child keeps only what its parent had: it must never throw into the
 * code that asked for a child.
 */
function cleanChildBindings(child: unknown): void {
  const record = child as Record<symbol, unknown>;
  const parent = Object.getPrototypeOf(child) as Record<symbol, unknown>;
  try {
    const inherited = parseChindings(parent[pino.symbols.chindingsSym]);
    const own = parseChindings(record[pino.symbols.chindingsSym]);
    const merged = sanitize(own) as Record<string, unknown>;
    for (const key of ['level', 'time', 'message', 'msg', 'appRole']) delete merged[key];
    for (const key of CONTEXT_KEYS) {
      delete merged[key];
      if (isBound(inherited[key])) merged[key] = inherited[key];
      else if (validContextValue(key, own[key])) merged[key] = own[key];
      else if (key === 'correlationId' && own[key] === null) merged[key] = null;
      // Not written (it could be anything), but not silently dropped either: the outbox writer
      // reads the binding and must refuse a producer running in a broken context (TC-57-07).
      else if (key === 'correlationId' && own[key] !== undefined) merged[key] = INVALID_CORRELATION;
    }
    if (isBound(inherited.appRole)) merged.appRole = inherited.appRole;
    const text = JSON.stringify(merged).slice(1, -1);
    record[pino.symbols.chindingsSym] = text === '' ? '' : `,${text}`;
  } catch {
    record[pino.symbols.chindingsSym] = parent[pino.symbols.chindingsSym];
  }
}

function placeholderCount(template: string): number {
  return (template.replace(/%%/g, '').match(/%[sdifjoOc]/g) ?? []).length;
}

/** Renders a format string, dropping arguments that fill no placeholder instead of appending them. */
function render(template: string, extras: unknown[]): string {
  const budget: ScanBudget = { left: SCAN_BUDGET };
  const used = extras
    .slice(0, placeholderCount(template))
    .map(arg => guarded(() => sanitize(arg, undefined, 0, budget), OMITTED));
  return safeMessage(format(template, ...used), budget);
}

/**
 * Fixed messages that Nest and TypeORM write about their own failures (BL-026), by the `context`
 * they log under. The error text of such a failure can hold SQL or a credential, so by default only
 * `Diagnostic event` is written; a message that matches here is the exception and is written word
 * for word. A pattern may hold no free text: only the digits of a retry counter and identifiers
 * (`[\w$]`, class names) fill its gaps, never `=`, quotes, URIs or spaces beyond the fixed words.
 * A pattern that is not closed with `$` is a prefix: the text after the match is dropped.
 */
const INTERNAL_MESSAGES: Readonly<Record<string, readonly RegExp[]>> = {
  TypeOrmModule: [/^Unable to connect to the database\. Retrying \(\d{1,3}\)\.\.\.$/],
  ExceptionHandler: [
    /^Nest can't resolve dependencies of the [\w$]+ \([\w$?+, ]*\)\. Please make sure that the argument (?:[\w$.]+ )?at index \[\d{1,3}\] is available in the [\w$]+ module\./,
    /^Nest cannot create the [\w$]+ instance\./,
    /^Nest cannot export a provider\/module that is not a part of the currently processed module \([\w$]+\)\./,
  ],
};
const MAX_INTERNAL_MESSAGE = 2048;

/** The allowlisted text of `fields.err` for `fields.context`, or undefined. Never throws. */
function internalMessage(fields: Record<string, unknown>): string | undefined {
  return guarded(() => {
    const context = fields.context;
    const error = fields.err;
    if (typeof context !== 'string' || !Object.hasOwn(INTERNAL_MESSAGES, context)) return undefined;
    if (!(error instanceof Error) || typeof error.message !== 'string') return undefined;
    if (error.message.length > MAX_INTERNAL_MESSAGE) return undefined;
    for (const pattern of INTERNAL_MESSAGES[context]) {
      const match = pattern.exec(error.message);
      if (match) return safeMessage(match[0]);
    }
    return undefined;
  }, undefined);
}

/** The one place a log call's arguments are rebuilt: always `[message]` or `[fields, message]`. */
function prepareArgs(args: unknown[]): [string] | [object, string] {
  const [first, second] = args;
  if (typeof first === 'string') return [render(first, args.slice(1))];
  if (typeof first === 'number' || typeof first === 'boolean' || typeof first === 'bigint')
    return [safeMessage(String(first))];
  if (first === null || typeof first !== 'object') return ['Diagnostic event'];
  const fields =
    first instanceof Error || isErrorRecord(first) ? { err: first } : callerFields(first);
  return [
    fields,
    typeof second === 'string'
      ? render(second, args.slice(2))
      : (internalMessage(fields) ?? 'Diagnostic event'),
  ];
}

/**
 * Defence in depth for any string: credentials in URIs, Bearer and Basic headers, password=… and
 * "password":"…" pairs, and raw JWTs. Callers must still keep secrets out of logs. Every pattern
 * is anchored or bounded so the scan stays linear; a string over MAX_SCANNED_LENGTH is not scanned.
 */
function scrubSecrets(text: string, budget?: ScanBudget): string {
  if (text.length > MAX_SCANNED_LENGTH) return OMITTED;
  if (budget) {
    // A flat cost per string as well, so many tiny strings also run the budget down.
    const cost = text.length + STRING_COST;
    if (cost > budget.left) return OMITTED;
    budget.left -= cost;
  }
  return (
    text
      .replace(/\b(?:https?|postgres(?:ql)?|rediss?):\/\/[^\s]+/gi, '[Redacted URI]')
      .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [Redacted]')
      .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [Redacted]')
      // No leading \b below: the secret word often sits inside a longer name (PGPASSWORD,
      // db_password, client_secret, access_token). A scheme such as "Token x" follows the header.
      .replace(/authorization(?:\\?")?\s*[:=]\s*[^,;\n]+/gi, 'authorization=[Redacted]')
      // The same words as PRIVATE_KEY, plus a short suffix (secretKey, tokenValue, password_hash),
      // and JSON that was serialized twice (\"password\":\"x\"). "tokenizer" and "secretary" stay.
      .replace(
        /(password|passwd|pwd|\bpass(?![A-Za-z0-9_])|secret|token|credentials?|passphrase|jwt|api[ _-]?key|private[ _-]?key)(?:[_-]?(?:key|value|hash|id|code|secret|token))?(?:\\?")?\s*[:=]\s*(?:\\?"[^"]*"|'[^']*'|[^\s,;]+)/gi,
        '$1=[Redacted]',
      )
      // Find each run of token characters once (the look-behind), so a hostile "eyJ-eyJ-…" cannot
      // make the scan quadratic, then keep only runs whose first segment holds an "eyJ" header.
      .replace(/(?<![\w-])[\w-]{8,}\.[\w-]{5,}\.[\w-]+/g, run =>
        /(?:^|[-_])eyJ/.test(run.slice(0, run.indexOf('.'))) ? '[Redacted JWT]' : run,
      )
  );
}

/** Defence in depth for diagnostic text; callers must still use fixed, non-sensitive messages. */
function safeMessage(message: string, budget?: ScanBudget): string {
  return scrubSecrets(message, budget).replace(/\b\d{8,}\b/g, '[Redacted number]');
}

export function requestId(req: IncomingMessage, res: ServerResponse): string {
  const request = req as RequestWithCorrelationId;
  // configureHttpApp normally assigned it already; the fallback is also server-generated.
  if (!request.correlationId) {
    request.correlationId = randomUUID();
    res.setHeader(CORRELATION_ID_HEADER, request.correlationId);
  }
  return request.correlationId;
}

export function createLoggingOptions(settings: LoggingSettings): Options {
  const enabled = logLevels(settings.logLevel);
  return {
    level: LEVELS[enabled[enabled.length - 1]],
    messageKey: 'message',
    timestamp: pino.stdTimeFunctions.isoTime,
    base: { appRole: settings.role },
    mixin(_context, _level, logger) {
      const bindings = logger.bindings();
      return {
        ...(!('role' in bindings) ? { role: settings.role === 'worker' ? 'worker' : 'api' } : {}),
        ...(!('correlationId' in bindings) ? { correlationId: null } : {}),
      };
    },
    // Pino runs a `bindings` formatter only on `base` and resets it for every child logger, so
    // bindings added by `child()`, `assign()` or `runInContext` never reach it. `onChild` is the
    // hook that does: it rebuilds each child's bindings once (see cleanChildBindings).
    onChild: cleanChildBindings,
    formatters: {
      log: object =>
        guarded(() => sanitize(object) as Record<string, unknown>, {
          role: guarded(() => object.role, 'api'),
          correlationId: guarded(() => object.correlationId, null),
        }),
    },
    hooks: {
      // Rebuild the arguments before Pino merges the envelope; a failure must never reach the
      // caller (a log call sits on error and retry paths), so fall back to a fixed line, and if
      // even that cannot be written, drop the line.
      logMethod(args, method) {
        try {
          method.apply(this, prepareArgs(args));
        } catch {
          try {
            method.call(this, FALLBACK_MESSAGE);
          } catch {
            /* the line is lost, the caller is not */
          }
        }
      },
    },
    wrapSerializers: false,
    serializers: {
      req: requestFields,
      res: responseFields,
      // formatters.log already removes raw Error data, so do not re-expand it here.
      err: (value: unknown) => value,
    },
    genReqId: requestId,
    customProps: (req, res) => ({ role: 'api', correlationId: requestId(req, res) }),
    customSuccessMessage: () => 'Request completed',
    customErrorMessage: () => 'Request failed',
    customLogLevel: (_req, res, error) =>
      error || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
  };
}
