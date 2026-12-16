import React from 'react';

export const PAGE_SIZE = 20;

/** Slice a list for the given 1-based page; the page is clamped into range. */
export function paginate<T>(items: T[], page: number, pageSize: number = PAGE_SIZE): T[] {
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  return items.slice((safePage - 1) * pageSize, safePage * pageSize);
}

interface PaginationProps {
  page: number;
  total: number;
  pageSize?: number;
  onChange: (page: number) => void;
  label?: string;
  busy?: boolean;
}

/** Compact pager: « ‹ Page x of y › » with an "a–b of N" summary. Renders nothing for a single page. */
const Pagination: React.FC<PaginationProps> = ({ page, total, pageSize = PAGE_SIZE, onChange, label = 'items', busy = false }) => {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize) return null;
  const current = Math.min(Math.max(1, page), totalPages);
  const from = (current - 1) * pageSize + 1;
  const to = Math.min(current * pageSize, total);
  const btn: React.CSSProperties = { padding: '0.25rem 0.6rem', minWidth: '2rem' };
  return (
    <div
      className="pagination-bar"
      style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem', flexWrap: 'wrap', margin: '0.9rem 0' }}
      onClick={e => e.stopPropagation()}
    >
      <button type="button" className="btn-secondary" style={btn} disabled={busy || current <= 1} onClick={() => onChange(1)} title="First page">«</button>
      <button type="button" className="btn-secondary" style={btn} disabled={busy || current <= 1} onClick={() => onChange(current - 1)} title="Previous page">‹</button>
      <span style={{ fontSize: '0.88rem' }}>
        Page <strong>{current}</strong> of <strong>{totalPages}</strong>
        <span style={{ opacity: 0.7 }}> &nbsp;({from}–{to} of {total} {label})</span>
      </span>
      <button type="button" className="btn-secondary" style={btn} disabled={busy || current >= totalPages} onClick={() => onChange(current + 1)} title="Next page">›</button>
      <button type="button" className="btn-secondary" style={btn} disabled={busy || current >= totalPages} onClick={() => onChange(totalPages)} title="Last page">»</button>
    </div>
  );
};

export default Pagination;
