import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useApp } from '../context/AppContext';
import Pagination from './Pagination';
import { usePagedList } from './usePagedList';

interface Test {
  id: number;
  name: string;
  description: string;
  locked: boolean;
  isActive: boolean;
  completed: boolean;
  totalPoints: number;
  monthlyRounds?: number;
  maxMonthlyRounds?: number | null;
  isMonthlyLocked?: boolean;
  app_name?: string;
  app_id?: number | null;
}

interface UserWarning {
  id: number;
  message: string;
  created_round: number;
  created_at: string;
}

const Dashboard: React.FC = () => {
  const { token, user } = useAuth();
  const { currentApp } = useApp();
  const navigate = useNavigate();
  const [monthEarned, setMonthEarned] = useState<number | null>(null);
  const [currentVersionId, setCurrentVersionId] = useState<number | null>(null);
  const [warnings, setWarnings] = useState<UserWarning[]>([]);
  const [isWarningsExpanded, setIsWarningsExpanded] = useState(false);

  const API_BASE = '';
  const targetAppId = currentApp ? currentApp.id : 'all';

  const authHeaders = useMemo(() => ({
    Authorization: `Bearer ${token}`,
    'x-app-id': String(targetAppId)
  }), [token, targetAppId]);

  // Tests are read from the DB one page (20) at a time; the next page is prefetched in the background.
  const paged = usePagedList<Test, { activeTest: { id: number; name: string; app_name?: string } | null; allMonthlyLocked: boolean }>({
    pageSize: 20,
    enabled: !!token,
    deps: [token, targetAppId],
    fetchPage: async (page, size) => {
      const res = await fetch(`${API_BASE}/api/tests?appId=${targetAppId}&page=${page}&limit=${size}`, { headers: authHeaders });
      if (!res.ok) throw new Error(`Failed to load tests (${res.status})`);
      const data = await res.json();
      return {
        items: data.items || [],
        total: data.total || 0,
        totalPages: data.totalPages || 1,
        meta: { activeTest: data.activeTest || null, allMonthlyLocked: !!data.allMonthlyLocked }
      };
    }
  });
  const tests = paged.items;
  const loading = paged.loading && paged.items.length === 0;
  const refreshRef = useRef(paged.refresh);
  refreshRef.current = paged.refresh;

  useEffect(() => {
    // Tests load through usePagedList above; points summary and warnings are small single reads.
    fetchSummary(targetAppId);
    fetchWarnings(targetAppId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, targetAppId]);

  useEffect(() => {
    if (!token) return;
    let mounted = true;
    const interval = setInterval(async () => {
      try {
        const headers = { Authorization: `Bearer ${token}`, 'x-app-id': String(targetAppId) };
        const res = await fetch(`${API_BASE}/api/versions/current?appId=${targetAppId}`, { headers });
        if (res.ok && mounted) {
          const data = await res.json();
          const vid = data.version ? data.version.id : null;
          if (vid !== currentVersionId) {
            setCurrentVersionId(vid);
          }
        }
        // Re-read only the page on screen (plus its read-ahead page), never the whole list
        if (mounted) await refreshRef.current();
      } catch (err) {
        console.error('Failed to poll current version and tests:', err);
      }
    }, 15000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, currentVersionId, targetAppId]);

  const fetchSummary = async (appIdToUse = targetAppId) => {
    try {
      const headers = { Authorization: `Bearer ${token}`, 'x-app-id': String(appIdToUse) };
      const res = await fetch(`${API_BASE}/api/test-results/summary?appId=${appIdToUse}`, { headers });
      if (res.ok) {
        const data = await res.json();
        setMonthEarned(data.monthEarned);
      }
    } catch (error) {
      console.error('Error fetching points summary:', error);
    }
  };

  const fetchWarnings = async (appIdToUse = targetAppId) => {
    try {
      const headers = { Authorization: `Bearer ${token}`, 'x-app-id': String(appIdToUse) };
      const res = await fetch(`${API_BASE}/api/test-results/warnings?appId=${appIdToUse}`, { headers });
      if (res.ok) {
        const data = await res.json();
        setWarnings(data.warnings || []);
      }
    } catch (error) {
      console.error('Error fetching warnings:', error);
    }
  };

  if (loading) return <div>Loading tests...</div>;

  if (paged.total === 0 && !paged.loading) {
    return (
      <div className='dashboard-empty'>
        <h2>No Tests Available</h2>
        <p>There are currently no tests assigned to you for {currentApp ? currentApp.name : 'this application'}.</p>
        <p>Contact your administrator for test assignments.</p>
      </div>
    );
  }

  const allMonthlyTestsLocked = !user?.isAdmin && !user?.isApiKey && paged.total > 0 && !!paged.meta?.allMonthlyLocked;

  const handleCardClick = (test: Test) => {
    if (test.locked) return;
    if (user?.isSuspended) return;
    navigate(`/test/${test.id}`);
  };

  const handleContinue = () => {
    const activeTest = paged.meta?.activeTest;
    if (activeTest && !user?.isSuspended) {
      navigate(`/test/${activeTest.id}`);
    }
  };

  return (
    <div className='dashboard'>
      <h2>Available Tests {currentApp ? `— ${currentApp.name}` : ''}</h2>
      <p className='loop-hint'>
        Complete each test in order. Only the current test is unlocked; finish it to unlock the next. The cycle repeats endlessly.
      </p>

      {allMonthlyTestsLocked && (
        <div className='all-tests-locked-banner' style={{
          background: 'rgba(245, 101, 101, 0.12)',
          border: '2px solid #f56565',
          borderRadius: '12px',
          padding: '1.5rem',
          margin: '1.5rem 0',
          textAlign: 'center',
          boxShadow: '0 4px 12px rgba(245, 101, 101, 0.2)'
        }}>
          <div style={{ fontSize: '2.5rem', marginBottom: '0.5rem' }}>⛔</div>
          <h3 style={{ color: '#f56565', margin: '0 0 0.5rem 0', fontSize: '1.4rem' }}>
            All Test Rounds Consumed For This Month
          </h3>
          <p style={{ fontSize: '1.05rem', margin: '0 0 0.5rem 0', fontWeight: 500 }}>
            You have consumed all your allowed test rounds for this month. Please refer to management.
          </p>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem', margin: 0 }}>
            <em>Every assigned test has reached its monthly round limit. Access will reset automatically next month or when updated by an administrator.</em>
          </p>
        </div>
      )}

      {warnings.length > 0 && (
        <div className='user-warnings-area'>
          <div
            className='warning-banner warning-banner-collapsible'
            onClick={() => setIsWarningsExpanded(!isWarningsExpanded)}
            style={{ cursor: 'pointer', display: 'flex', flexDirection: 'column' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
                <span className='warning-icon'>⚠️</span>
                <div className='warning-content'>
                  <strong style={{ margin: 0, fontSize: '0.98rem' }}>Points Not Counted ({warnings.length})</strong>
                  <p style={{ margin: 0, fontSize: '0.84rem', opacity: 0.85 }}>
                    {isWarningsExpanded ? 'Click to collapse penalty details ▲' : 'Click to view non-counted step penalties ▼'}
                  </p>
                </div>
              </div>
              <span className='btn btn-sm' style={{ fontSize: '0.8rem', padding: '0.2rem 0.6rem', background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.2)', color: 'inherit' }}>
                {isWarningsExpanded ? 'Close ▲' : 'View Penalties ▼'}
              </span>
            </div>

            {isWarningsExpanded && (
              <div style={{ marginTop: '0.85rem', paddingTop: '0.85rem', borderTop: '1px solid rgba(239, 68, 68, 0.3)', display: 'flex', flexDirection: 'column', gap: '0.6rem', width: '100%' }} onClick={e => e.stopPropagation()}>
                {warnings.map(w => (
                  <div key={w.id} style={{ background: 'rgba(0, 0, 0, 0.25)', border: '1px solid rgba(239, 68, 68, 0.25)', padding: '0.65rem 0.85rem', borderRadius: '6px', fontSize: '0.88rem' }}>
                    <p style={{ margin: '0 0 0.25rem 0', color: '#fef2f2', lineHeight: 1.4 }}>{w.message}</p>
                    {w.created_at && (
                      <span style={{ fontSize: '0.78rem', color: 'rgba(254, 242, 242, 0.65)' }}>
                        Logged in Round {w.created_round} on {new Date(w.created_at).toLocaleString()}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <div className='points-summary'>
        Points earned this month: <strong>{monthEarned !== null ? monthEarned : '—'}</strong>
      </div>
      {(() => {
        const activeTest = paged.meta?.activeTest;
        if (!activeTest || user?.isSuspended) return null;
        return (
          <button className='btn btn-continue' onClick={handleContinue} style={{ marginBottom: '1rem' }}>
            Continue {activeTest.name} {activeTest.app_name ? `(${activeTest.app_name})` : ''} →
          </button>
        );
      })()}
      <div className='tests-list'>
        {tests.map(test => (
          <div
            key={test.id}
            className={`test-card ${test.locked ? 'locked' : ''} ${test.isActive ? 'active' : ''}`}
            onClick={() => handleCardClick(test)}
          >
            {test.locked && (
              <div className='lock-overlay' title={test.isMonthlyLocked ? 'Monthly test round limit reached' : 'Locked — finish the previous test first'}>
                <svg width='34' height='34' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round'>
                  <rect x='3' y='11' width='18' height='11' rx='2' ry='2' />
                  <path d='M7 11V7a5 5 0 0 1 10 0v4' />
                </svg>
              </div>
            )}
            <div className='test-card-body'>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', marginBottom: '0.45rem' }}>
                <span style={{
                  fontSize: '0.72rem',
                  fontWeight: 600,
                  background: 'rgba(59, 130, 246, 0.15)',
                  color: '#60a5fa',
                  border: '1px solid rgba(59, 130, 246, 0.35)',
                  borderRadius: '4px',
                  padding: '0.12rem 0.45rem',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.25rem'
                }}>
                  <span>📱</span> {test.app_name || 'TopStor'}
                </span>
              </div>
              <h3>{test.name}</h3>
              <p>{test.description}</p>
            </div>
            <div className='test-card-footer'>
              {test.isActive && <span className='badge badge-current'>Current</span>}
              {test.completed && !test.isActive && <span className='badge badge-done'>Completed</span>}
              {typeof test.monthlyRounds === 'number' && (
                <span className={`badge ${test.isMonthlyLocked ? 'badge-monthly-locked' : 'badge-rounds'}`} style={{
                  background: test.isMonthlyLocked ? 'rgba(245, 101, 101, 0.2)' : 'rgba(255, 255, 255, 0.08)',
                  color: test.isMonthlyLocked ? '#feb2b2' : 'inherit',
                  border: test.isMonthlyLocked ? '1px solid #f56565' : '1px solid rgba(255, 255, 255, 0.15)'
                }}>
                  {test.isMonthlyLocked
                    ? `🔒 Monthly Limit (${test.monthlyRounds}/${test.maxMonthlyRounds})`
                    : (typeof test.maxMonthlyRounds === 'number'
                        ? `🔄 Rounds: ${test.monthlyRounds}/${test.maxMonthlyRounds}`
                        : `🔄 Rounds: ${test.monthlyRounds}`)}
                </span>
              )}
              <span className='badge badge-points'>★ {test.totalPoints} pts</span>
              {test.locked || user?.isSuspended ? (
                <span className='btn btn-locked' aria-disabled='true'>{user?.isSuspended ? '🚫 Suspended' : (test.isMonthlyLocked ? '🔒 Limit Reached' : '🔒 Locked')}</span>
              ) : (
                <span className='btn'>Start Test</span>
              )}
            </div>
          </div>
        ))}
      </div>
      <Pagination page={paged.page} total={paged.total} pageSize={paged.pageSize} onChange={paged.setPage} busy={paged.loading} label="tests" />
    </div>
  );
};

export default Dashboard;