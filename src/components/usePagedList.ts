import { useCallback, useEffect, useRef, useState } from 'react';

export interface PageResult<T, M = any> {
  items: T[];
  total: number;
  totalPages: number;
  meta?: M;
}

interface Options<T, M> {
  /** Reads ONE page from the server. Must return the items of that page and the overall total. */
  fetchPage: (page: number, pageSize: number) => Promise<PageResult<T, M>>;
  /** Anything that changes the result set (app, search text, filters...). Resets to page 1 and clears the cache. */
  deps: any[];
  pageSize?: number;
  enabled?: boolean;
}

/**
 * Server-side paging with one page of read-ahead:
 *  - only the page being viewed is read from the DB on demand,
 *  - as soon as a page is shown, the NEXT page is fetched quietly in the background and cached,
 *    so clicking "next" is instant, and that click in turn prefetches the page after it.
 * Nothing further ahead is ever read.
 */
export function usePagedList<T, M = any>({ fetchPage, deps, pageSize = 20, enabled = true }: Options<T, M>) {
  const [page, setPageState] = useState(1);
  const [items, setItems] = useState<T[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [meta, setMeta] = useState<M | undefined>(undefined);
  const [loading, setLoading] = useState(false);

  const cache = useRef<Map<number, PageResult<T, M>>>(new Map());
  const inflight = useRef<Map<number, Promise<PageResult<T, M>>>>(new Map());
  const generation = useRef(0);
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const load = useCallback((p: number): Promise<PageResult<T, M>> => {
    const hit = cache.current.get(p);
    if (hit) return Promise.resolve(hit);
    const pending = inflight.current.get(p);
    if (pending) return pending;
    const gen = generation.current;
    const req = fetchRef.current(p, pageSize)
      .then(res => {
        if (gen === generation.current) cache.current.set(p, res);
        return res;
      })
      .finally(() => { inflight.current.delete(p); });
    inflight.current.set(p, req);
    return req;
  }, [pageSize]);

  const show = useCallback(async (p: number) => {
    const gen = generation.current;
    if (!cache.current.has(p)) setLoading(true);
    try {
      const res = await load(p);
      if (gen !== generation.current) return;
      setItems(res.items);
      setTotal(res.total);
      setTotalPages(res.totalPages);
      setMeta(res.meta);
      setPageState(p);
      // Read-ahead: warm the next page (only that one) so the following click is instant.
      if (p < res.totalPages) {
        load(p + 1).catch(() => { /* prefetch failures are silent; the real click will retry */ });
      }
    } catch (e) {
      console.error('Failed to load page', p, e);
    } finally {
      if (gen === generation.current) setLoading(false);
    }
  }, [load]);

  // Reset when the query changes
  useEffect(() => {
    generation.current += 1;
    cache.current.clear();
    inflight.current.clear();
    if (!enabled) return;
    show(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ...deps]);

  const setPage = useCallback((p: number) => { show(Math.max(1, p)); }, [show]);

  /** Drop everything cached and re-read the current page (call after the data changed, e.g. a rename). */
  const refresh = useCallback(async () => {
    if (!enabledRef.current) return;
    generation.current += 1;
    cache.current.clear();
    inflight.current.clear();
    return show(page);
  }, [show, page]);

  return { items, page, total, totalPages, meta, loading, setPage, refresh, pageSize };
}
