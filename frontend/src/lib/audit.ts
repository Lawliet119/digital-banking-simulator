import type { Schemas } from '../api/client';
import { ROLE_LABELS, type Role } from '../auth/auth-source';
import { cleanAccountNumber } from './account-number';

export type AuditOutcome = Schemas['AuditEntryDto']['outcome'];

/** Every action of the backend registry (`audit.registry.ts`), most looked-for first. */
export const AUDIT_ACTION_LABEL: Record<string, string> = {
  transfer: 'Chuyển tiền',
  deposit: 'Nạp tiền',
  'approval.request': 'Gửi yêu cầu duyệt',
  'approval.approve': 'Duyệt yêu cầu',
  'approval.reject': 'Từ chối yêu cầu',
  'approval.list': 'Xem hàng chờ duyệt',
  'account.lock': 'Khóa tài khoản',
  'account.unlock': 'Mở khóa tài khoản',
  'fraud.flagged': 'Gắn cờ gian lận',
  'fraud.flagged_delayed': 'Gắn cờ gian lận sau giao dịch',
  'fraud_flag.review': 'Kết luận cờ gian lận',
  'graph_alert.review': 'Kết luận cảnh báo rửa tiền',
  'graph_alert.reopen': 'Mở lại cảnh báo rửa tiền',
  'fraud_flag.reopen': 'Mở lại cờ gian lận',
  'notification.sent': 'Gửi thông báo',
  'access.denied': 'Truy cập không có quyền',
  'customer.suspended_attempt': 'Khách bị khóa thử thao tác',
  'transaction_pin.rejected': 'Nhập sai PIN giao dịch',
  'transaction_pin.locked': 'Khóa PIN giao dịch',
  'transfer_otp.issued': 'Gửi mã OTP chuyển tiền',
  'transfer_otp.rejected': 'Nhập sai mã OTP',
  'ledger.transfer': 'Chuyển từ tài khoản không có quyền',
  'account.open': 'Mở tài khoản',
  'customer.created': 'Tạo hồ sơ khách hàng',
  'account.deferred_credit.enable': 'Bật nhận ủng hộ',
  'account.deferred_credit.disable': 'Tắt nhận ủng hộ',
  'risk_config.create': 'Tạo cấu hình luật',
  'risk_config.request': 'Gửi cấu hình chấm điểm chờ duyệt',
  'risk_config.approve': 'Duyệt cấu hình chấm điểm',
  'risk_config.reject': 'Từ chối cấu hình chấm điểm',
  'risk_config.approvals': 'Xem cấu hình chờ duyệt',
  'pii.reveal': 'Xem tên đầy đủ của khách',
  'pii.id_number.reveal': 'Xem số CCCD của khách',
  'operator.account.search': 'Tìm tài khoản',
  'fraud_flag.search': 'Xem danh sách cờ gian lận',
  'fraud_flag.view': 'Xem cờ gian lận',
  'graph_alert.list': 'Xem danh sách cảnh báo rửa tiền',
  'graph_alert.view': 'Xem cảnh báo rửa tiền',
  'audit.search': 'Tra cứu nhật ký',
  'account.list': 'Xem danh sách tài khoản',
  'account.read': 'Xem tài khoản',
  'account.lookup': 'Tra người nhận',
  'account.transactions': 'Xem lịch sử giao dịch',
  'account.limits': 'Xem hạn mức',
  'account.summary': 'Xem tổng hợp thu chi',
  'account.recipients': 'Xem người nhận gần đây',
  'customer.read': 'Xem hồ sơ khách hàng',
  'transfer.read': 'Xem giao dịch',
  'workflow.start': 'Bắt đầu workflow',
  'workflow.account_context.read': 'Tra tài khoản khi chạy workflow',
  'workflow.task.decide': 'Quyết định task',
  'workflow.transfer.read': 'Xem giao dịch được tra soát',
  'workflow.file.download': 'Tải tệp đính kèm workflow',
  'workflow.version.create': 'Tạo phiên bản workflow',
  'workflow.version.publish': 'Publish phiên bản workflow',
  'workflow.version.deactivate': 'Ngừng phiên bản workflow',
  'staff.create': 'Tạo tài khoản nhân viên',
};

/** An action written by an older version keeps its code. */
export function actionLabel(action: string): string {
  return AUDIT_ACTION_LABEL[action] ?? action;
}

/** The log holds no names: an actor is the role (or roles) and the start of the user id. */
export function actorLabel(roles: string, userId: string | null): string {
  if (!userId) return 'Hệ thống';
  const names = roles.split(',').map(role => ROLE_LABELS[role as Role] ?? role);
  return `${names.join(', ')} · ${userId.slice(0, 8)}`;
}

export interface AuditForm {
  correlation: string;
  account: string;
  actor: string;
  action: string;
  outcome: AuditOutcome | '';
  from: string;
  to: string;
}

export interface AuditFilters {
  correlationId?: string;
  accountNumber?: string;
  actorUserId?: string;
  action?: string;
  outcome?: AuditOutcome;
  from?: string;
  to?: string;
}

/** `datetime-local` (Vietnam time, no seconds) → UTC `Z`, or undefined when empty or invalid. */
function vietnamLocalToUtc(value: string): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return undefined;
  const date = new Date(`${value}:00+07:00`);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function toFilters(form: AuditForm): AuditFilters {
  const all: AuditFilters = {
    correlationId: form.correlation.trim() || undefined,
    accountNumber: cleanAccountNumber(form.account) || undefined,
    actorUserId: form.actor || undefined,
    action: form.action || undefined,
    outcome: form.outcome || undefined,
    from: vietnamLocalToUtc(form.from),
    to: vietnamLocalToUtc(form.to),
  };
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined));
}
