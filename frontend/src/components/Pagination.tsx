import { PAGE_SIZES, pageCount, pageRange, pageWindow } from '../lib/pagination';
import { Icon } from './Icon';

interface PaginationProps {
  page: number;
  size: number;
  total: number;
  onPage: (page: number) => void;
  onSize: (size: number) => void;
}

/** `‹ 1 2 … 9 ›`, the range shown and the page size; renders nothing for an empty list. */
export function Pagination({ page, size, total, onPage, onSize }: PaginationProps) {
  if (total === 0) return null;
  const pages = pageCount(total, size);
  const { from, to } = pageRange(page, total, size);
  return (
    <nav className="pager" aria-label="Phân trang">
      <span className="muted" data-testid="pager-range">
        Hiển thị {from}–{to} trên {total}
      </span>
      <div className="row nowrap">
        <button
          type="button"
          className="chip pager-step"
          aria-label="Trang trước"
          disabled={page <= 1}
          onClick={() => onPage(page - 1)}
        >
          <Icon name="chevron-left" size={16} />
        </button>
        {pageWindow(page, pages).map((entry, index) =>
          entry === '…' ? (
            <span key={`gap-${index}`} className="muted">
              …
            </span>
          ) : (
            <button
              key={entry}
              type="button"
              className="chip pager-page"
              aria-pressed={entry === page}
              aria-label={`Trang ${entry}`}
              aria-current={entry === page ? 'page' : undefined}
              onClick={() => onPage(entry)}
            >
              {entry}
            </button>
          ),
        )}
        <button
          type="button"
          className="chip pager-step"
          aria-label="Trang sau"
          disabled={page >= pages}
          onClick={() => onPage(page + 1)}
        >
          <Icon name="chevron-right" size={16} />
        </button>
      </div>
      <select
        aria-label="Số dòng mỗi trang"
        value={size}
        onChange={event => onSize(Number(event.target.value))}
      >
        {PAGE_SIZES.map(option => (
          <option key={option} value={option}>
            {option} / trang
          </option>
        ))}
      </select>
    </nav>
  );
}
