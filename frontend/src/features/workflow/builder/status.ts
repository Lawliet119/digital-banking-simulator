import type { Tone } from '../../../components/ui';

const STATUS: Record<string, { label: string; tone: Tone }> = {
  draft: { label: 'Bản nháp', tone: 'warn' },
  published: { label: 'Published', tone: 'ok' },
  inactive: { label: 'Đã ngừng', tone: 'info' },
};

export function versionStatus(status: string): { label: string; tone: Tone } {
  return STATUS[status] ?? { label: status, tone: 'info' };
}
