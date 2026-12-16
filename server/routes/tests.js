const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const XLSX = require('xlsx');
const { testsDb, bumpRound, getRound, cache } = require('../db/db');
const { authenticateToken, requireAdmin, requireDeveloper } = require('../middleware/auth');
const { saveUploadedFile } = require('../utils/fileStorage');
const { getAppId, canUserAccessApp, isGlobalAdminUser, getUserAssignedApps } = require('../utils/appContext');

const upload = multer({ 
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 }
});

const uploadStepAttachment = (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'Uploaded file exceeds the 100MB size limit.' });
      }
      return res.status(400).json({ error: err.message || 'File upload failed' });
    }
    next();
  });
};

// Ordered list of tests assigned to a user (loop order = test id ascending)
async function getAssignedTestsOrdered(userId, appId = 1) {
  if (appId === 'all') {
    return await testsDb.prepare(`
      SELECT t.*, COALESCE(a.name, 'TopStor') as app_name
      FROM tests t
      INNER JOIN test_assignments ta ON ta.test_id = t.id
      LEFT JOIN apps a ON t.app_id = a.id
      WHERE ta.user_id = ? AND COALESCE(t.is_deleted, 0) = 0
        AND t.app_id IN (SELECT app_id FROM user_apps WHERE user_id = ?)
        AND (a.is_deleted IS NULL OR a.is_deleted = 0)
      ORDER BY COALESCE(t.app_id, 1), t.id
    `).all(userId, userId);
  }
  const cleanAppId = parseInt(appId, 10) || 1;
  return await testsDb.prepare(`
    SELECT t.*, COALESCE(a.name, 'TopStor') as app_name
    FROM tests t
    INNER JOIN test_assignments ta ON ta.test_id = t.id
    LEFT JOIN apps a ON t.app_id = a.id
    WHERE ta.user_id = ? AND t.app_id = ? AND COALESCE(t.is_deleted, 0) = 0
    ORDER BY t.id
  `).all(userId, cleanAppId);
}

async function getCurrentVersionId(appId = 1) {
  const cleanAppId = parseInt(appId, 10) || 1;
  const cacheKey = `currentVersionId:${cleanAppId}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;
  const row = await testsDb.prepare('SELECT id FROM versions WHERE is_current = 1 AND app_id = ? LIMIT 1').get(cleanAppId);
  const val = row ? row.id : null;
  cache.set(cacheKey, val);
  return val;
}

// Get maximum allowed monthly test rounds setting (default 8)
async function getMaxMonthlyTestRounds() {
  const cached = cache.get('settings');
  if (cached && cached.max_monthly_test_rounds) {
    return parseInt(cached.max_monthly_test_rounds.value, 10) || 8;
  }
  const row = await testsDb.prepare("SELECT value FROM settings WHERE key = 'max_monthly_test_rounds'").get();
  return row ? (parseInt(row.value, 10) || 8) : 8;
}

// Count distinct rounds for a specific test and user in the current calendar month where at least half the steps were completed
async function getTestMonthlyRounds(userId, testId) {
  const distinctRow = await testsDb.prepare(`
    SELECT COUNT(*) AS c FROM (
      SELECT r_id FROM (
        SELECT round_id AS r_id, step_id FROM test_submissions WHERE user_id = ? AND test_id = ? AND strftime('%Y-%m', executed_at) = strftime('%Y-%m', 'now')
        UNION
        SELECT round_id AS r_id, step_id FROM test_results WHERE user_id = ? AND test_id = ? AND strftime('%Y-%m', executed_at) = strftime('%Y-%m', 'now')
      )
      GROUP BY r_id
      HAVING (SELECT COUNT(*) FROM test_steps WHERE test_id = ? AND COALESCE(points, value, 0) != -1) > 0
         AND COUNT(DISTINCT step_id) * 2 >= (SELECT COUNT(*) FROM test_steps WHERE test_id = ? AND COALESCE(points, value, 0) != -1)
    )
  `).get(userId, testId, userId, testId, testId, testId);

  return distinctRow ? (distinctRow.c || 0) : 0;
}

// Batch: get monthly rounds for multiple tests at once (eliminates N+1)
// Only rounds where the user made at least half the steps are counted towards the limit.
async function getBatchMonthlyRounds(userId, testIds) {
  if (testIds.length === 0) return {};
  const placeholders = testIds.map(() => '?').join(',');
  const rows = await testsDb.prepare(`
    SELECT test_id, COUNT(*) AS c FROM (
      SELECT u.test_id, u.r_id FROM (
        SELECT test_id, round_id AS r_id, step_id FROM test_submissions WHERE user_id = ? AND test_id IN (${placeholders}) AND strftime('%Y-%m', executed_at) = strftime('%Y-%m', 'now')
        UNION
        SELECT test_id, round_id AS r_id, step_id FROM test_results WHERE user_id = ? AND test_id IN (${placeholders}) AND strftime('%Y-%m', executed_at) = strftime('%Y-%m', 'now')
      ) u
      JOIN (
        SELECT test_id, COUNT(*) AS total_steps FROM test_steps WHERE test_id IN (${placeholders}) AND COALESCE(points, value, 0) != -1 GROUP BY test_id
      ) s ON s.test_id = u.test_id
      GROUP BY u.test_id, u.r_id
      HAVING s.total_steps > 0 AND COUNT(DISTINCT u.step_id) * 2 >= s.total_steps
    ) GROUP BY test_id
  `).all(userId, ...testIds, userId, ...testIds, ...testIds);
  const map = {};
  for (const r of rows) map[r.test_id] = r.c || 0;
  return map;
}

// Helper to determine if the caller is authenticating via an API key (automated process)
function isApiKeyUser(req) {
  if (!req || !req.user) return false;
  return Boolean(
    req.user.isApiKey ||
    req.user.apiKeyId ||
    Boolean(req.headers && (req.headers['x-api-key'] || req.headers['api-key'] || req.headers['x-api-token']))
  );
}

// Returns the currently active (unlocked) test id for a user, skipping monthly-locked tests, 
// and automatically skipping tests that were already completed or hard-failed in the current round.
// Automated test processes using an API key are exempt from maximum monthly round limitations.
// `pre` lets a caller that already loaded these values for the same user/app pass
// them in, so each one is not fetched from the database a second time.
async function getActiveTestId(userId, appId = 1, isApiKey = false, pre = null) {
  const cleanAppId = parseInt(appId, 10) || 1;
  const assigned = pre ? pre.assigned : await getAssignedTestsOrdered(userId, cleanAppId);
  if (assigned.length === 0) return null;

  const testIds = assigned.map(t => t.id);
  const placeholders = testIds.map(() => '?').join(',');

  let maxRounds, monthlyRoundsMap, currentRound, stepCountsMap, completionMap;
  if (pre) {
    ({ maxRounds, monthlyRoundsMap, currentRound, stepCountsMap, completionMap } = pre);
  } else {
    [maxRounds, monthlyRoundsMap, currentRound, stepCountsMap] = await Promise.all([
      getMaxMonthlyTestRounds(),
      getBatchMonthlyRounds(userId, testIds),
      getRound(userId, cleanAppId),
      getBatchStepCounts(testIds)
    ]);
  }

  const [completionRows, failRows, currentVersionId, row] = await Promise.all([
    completionMap ? null : getBatchCompletionCounts(userId, testIds, currentRound),
    testsDb.prepare(`
      SELECT DISTINCT ts.test_id
      FROM test_results tr
      JOIN test_steps ts ON tr.step_id = ts.id
      WHERE tr.user_id = ? AND tr.round_id = ? AND tr.test_id IN (${placeholders})
        AND tr.result = 'fail' AND (ts.on_failure IS NULL OR ts.on_failure = 'stop')
    `).all(userId, currentRound, ...testIds),
    getCurrentVersionId(cleanAppId),
    testsDb.prepare('SELECT active_test_id, version_id FROM user_loop_state WHERE user_id = ? AND (app_id = ? OR app_id IS NULL)').get(userId, cleanAppId)
  ]);
  if (!completionMap) completionMap = completionRows;
  
  const hardStopMap = {};
  for (const r of failRows) hardStopMap[r.test_id] = true;
  
  const availableAssigned = assigned.filter(t => {
    // 1. Skip if they reached the monthly limit (only for regular users logged in with username/password, NOT API key users)
    if (!isApiKey && (monthlyRoundsMap[t.id] || 0) >= maxRounds) return false;
    // 2. Skip if they hard-failed this test in the current round
    if (hardStopMap[t.id]) return false;
    // 3. Skip if they fully completed this test in the current round
    const isCompleted = stepCountsMap[t.id] > 0 && (completionMap[t.id] || 0) >= stepCountsMap[t.id];
    if (isCompleted) return false;
    return true;
  });
  
  if (availableAssigned.length === 0) {
    // Check if they are completely locked out due to monthly limits
    if (!isApiKey) {
      const allTestsMonthlyLocked = assigned.every(t => (monthlyRoundsMap[t.id] || 0) >= maxRounds);
      if (allTestsMonthlyLocked) {
        return null; // Truly locked out for the month
      }
    }

    // Auto-bump round for this app and restart loop
    await bumpRound(userId, cleanAppId);

    const firstCandidate = assigned[0];
    await testsDb.prepare('INSERT OR REPLACE INTO user_loop_state (user_id, app_id, active_test_id, version_id) VALUES (?, ?, ?, ?)')
      .run(userId, cleanAppId, firstCandidate.id, currentVersionId);
    
    return firstCandidate.id;
  }

  if (row) {
    const isValidAndAvailable = availableAssigned.some(t => t.id === row.active_test_id);
    
    if (!isValidAndAvailable) {
      const oldIdx = assigned.findIndex(t => t.id === row.active_test_id);
      let candidate = availableAssigned[0];
      if (oldIdx !== -1) {
        const after = availableAssigned.find(t => t.id > row.active_test_id);
        if (after) candidate = after;
      }
      await testsDb.prepare('INSERT OR REPLACE INTO user_loop_state (user_id, app_id, active_test_id, version_id) VALUES (?, ?, ?, ?)')
        .run(userId, cleanAppId, candidate.id, currentVersionId);
      return candidate.id;
    }

    if (row.version_id && currentVersionId && row.version_id !== currentVersionId) {
      const idx = availableAssigned.findIndex(t => t.id === row.active_test_id);
      const nextTest = availableAssigned[(idx + 1) % availableAssigned.length];
      await testsDb.prepare('INSERT OR REPLACE INTO user_loop_state (user_id, app_id, active_test_id, version_id) VALUES (?, ?, ?, ?)')
        .run(userId, cleanAppId, nextTest.id, currentVersionId);
      return nextTest.id;
    }

    return row.active_test_id;
  }

  const firstCandidate = availableAssigned[0];
  await testsDb.prepare('INSERT OR REPLACE INTO user_loop_state (user_id, app_id, active_test_id, version_id) VALUES (?, ?, ?, ?)')
    .run(userId, cleanAppId, firstCandidate.id, currentVersionId);
  return firstCandidate.id;
}

// Whether every step of a test has a recorded result for the user in the given round
async function isTestCompleted(userId, testId, roundNo) {
  const stepCountRow = await testsDb.prepare('SELECT COUNT(*) AS c FROM test_steps WHERE test_id = ? AND COALESCE(points, value, 0) != -1').get(testId);
  const stepCount = stepCountRow ? stepCountRow.c : 0;
  if (stepCount === 0) return false;

  const doneCountRow = await testsDb.prepare(
    `SELECT COUNT(DISTINCT tr.step_id) AS c
     FROM test_results tr
     JOIN test_steps ts ON ts.id = tr.step_id
     WHERE tr.user_id = ? AND tr.test_id = ? AND tr.round_id = ? AND COALESCE(ts.points, ts.value, 0) != -1`
  ).get(userId, testId, roundNo);
  const doneCount = doneCountRow ? doneCountRow.c : 0;

  return doneCount >= stepCount;
}

// Batch: get completion counts for multiple tests at once (eliminates N+1)
async function getBatchCompletionCounts(userId, testIds, roundNo) {
  if (testIds.length === 0) return {};
  const placeholders = testIds.map(() => '?').join(',');
  const rows = await testsDb.prepare(`
    SELECT tr.test_id, COUNT(DISTINCT tr.step_id) AS c
    FROM test_results tr
    JOIN test_steps ts ON ts.id = tr.step_id
    WHERE tr.user_id = ? AND tr.test_id IN (${placeholders}) AND tr.round_id = ? AND COALESCE(ts.points, ts.value, 0) != -1
    GROUP BY tr.test_id
  `).all(userId, ...testIds, roundNo);
  const map = {};
  for (const r of rows) map[r.test_id] = r.c || 0;
  return map;
}

// Batch: get step counts per test (cached)
async function getBatchStepCounts(testIds) {
  const result = {};
  const uncached = [];
  for (const id of testIds) {
    const cached = cache.get(`stepCount:${id}`);
    if (cached !== undefined) {
      result[id] = cached;
    } else {
      uncached.push(id);
    }
  }
  if (uncached.length > 0) {
    const placeholders = uncached.map(() => '?').join(',');
    const rows = await testsDb.prepare(
      `SELECT test_id, COUNT(*) AS c FROM test_steps WHERE test_id IN (${placeholders}) AND COALESCE(points, value, 0) != -1 GROUP BY test_id`
    ).all(...uncached);
    for (const r of rows) {
      result[r.test_id] = r.c;
      cache.set(`stepCount:${r.test_id}`, r.c);
    }
    // Tests with no steps
    for (const id of uncached) {
      if (result[id] === undefined) {
        result[id] = 0;
        cache.set(`stepCount:${id}`, 0);
      }
    }
  }
  return result;
}

// Batch: get total points awarded for multiple tests at once (cached)
async function getBatchTotalPoints(testIds) {
  if (!testIds || testIds.length === 0) return {};
  const result = {};
  const uncached = [];
  for (const id of testIds) {
    const cached = cache.get(`totalPoints:${id}`);
    if (cached !== undefined) {
      result[id] = cached;
    } else {
      uncached.push(id);
    }
  }
  if (uncached.length > 0) {
    const placeholders = uncached.map(() => '?').join(',');
    const rows = await testsDb.prepare(
      `SELECT test_id, COALESCE(SUM(CASE WHEN COALESCE(points, value, 0) > 0 THEN COALESCE(points, value, 0) ELSE 0 END), 0) AS total
       FROM test_steps
       WHERE test_id IN (${placeholders})
       GROUP BY test_id`
    ).all(...uncached);
    for (const r of rows) {
      result[r.test_id] = r.total;
      cache.set(`totalPoints:${r.test_id}`, r.total);
    }
    for (const id of uncached) {
      if (result[id] === undefined) {
        result[id] = 0;
        cache.set(`totalPoints:${id}`, 0);
      }
    }
  }
  return result;
}

// Total points awarded for a test (sum of its steps' points, excluding section headers)
async function getTestTotalPoints(testId) {
  const cacheKey = `totalPoints:${testId}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;
  const row = await testsDb.prepare(
    'SELECT COALESCE(SUM(CASE WHEN COALESCE(points, value, 0) > 0 THEN COALESCE(points, value, 0) ELSE 0 END), 0) AS total FROM test_steps WHERE test_id = ?'
  ).get(testId);
  const val = row ? row.total : 0;
  cache.set(cacheKey, val);
  return val;
}

// Get all tests (filtered by assignment for non-admins without developer access, with loop lock status)
router.get('/', authenticateToken, async (req, res) => {
  try {
    const appId = getAppId(req);
    if (appId !== 'all' && !canUserAccessApp(req.user, appId)) {
      return res.status(403).json({ error: 'You do not have access to this application' });
    }
    const groups = req.user.userGroups || [];
    const isFullAccess = req.user.isAdmin || groups.includes('developers') || groups.includes('admins');
    const isMinimal = req.query.minimal === 'true';
    const selectCols = isMinimal ? 't.id, t.name, t.app_id, t.is_deleted' : 't.*';
    // Optional pagination (?page=1&limit=20). Without it the response stays a plain array (API compatibility).
    const wantsPaging = !isMinimal && (req.query.page !== undefined || req.query.limit !== undefined);
    const pageSize = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    let page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    let pagingMeta = null;
    let tests;

    // Admin/developer lists: page straight from SQL (LIMIT/OFFSET) with optional name search and disabled filter.
    if (isFullAccess && wantsPaging) {
      const deletedOnly = req.query.deleted === 'true';
      const q = String(req.query.q || '').trim().toLowerCase();
      const where = [`COALESCE(t.is_deleted, 0) = ${deletedOnly ? 1 : 0}`];
      const args = [];
      if (appId === 'all') {
        if (!isGlobalAdminUser(req.user)) {
          const userAssigned = getUserAssignedApps(req.user);
          if (userAssigned.length === 0) {
            return res.json({ items: [], total: 0, page: 1, pageSize, totalPages: 1, activeTest: null, allMonthlyLocked: false });
          }
          where.push(`t.app_id IN (${userAssigned.map(() => '?').join(',')})`);
          args.push(...userAssigned);
        }
        where.push('(a.is_deleted IS NULL OR a.is_deleted = 0)');
      } else {
        where.push('t.app_id = ?');
        args.push(appId);
      }
      if (q) {
        // '!' is the LIKE escape character so user input can never act as a wildcard
        where.push("LOWER(t.name) LIKE ? ESCAPE '!'");
        args.push(`%${q.replace(/[!%_]/g, m => '!' + m)}%`);
      }
      const whereSql = where.join(' AND ');
      const cnt = await testsDb.prepare(`SELECT COUNT(*) AS c FROM tests t LEFT JOIN apps a ON t.app_id = a.id WHERE ${whereSql}`).get(...args);
      const total = Number(cnt ? (cnt.c ?? cnt.COUNT) : 0) || 0;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      page = Math.min(page, totalPages);
      const rows = await testsDb.prepare(`
        SELECT t.*, COALESCE(a.name, 'TopStor') as app_name
        FROM tests t
        LEFT JOIN apps a ON t.app_id = a.id
        WHERE ${whereSql}
        ORDER BY COALESCE(t.app_id, 1), t.id
        LIMIT ? OFFSET ?
      `).all(...args, pageSize, (page - 1) * pageSize);
      const totalPointsMap = await getBatchTotalPoints(rows.map(t => t.id));
      return res.json({
        items: rows.map(t => ({
          ...t,
          is_deleted: t.is_deleted ? 1 : 0,
          locked: false,
          isActive: false,
          completed: false,
          totalPoints: totalPointsMap[t.id] || 0,
          monthlyRounds: 0,
          maxMonthlyRounds: 8,
          isMonthlyLocked: false
        })),
        total, page, pageSize, totalPages, activeTest: null, allMonthlyLocked: false
      });
    }

    if (isFullAccess) {
      let allTests;
      if (appId === 'all') {
        if (isGlobalAdminUser(req.user)) {
          const minCacheKey = isMinimal ? 'stepCount:tests_minimal_all' : null;
          const cachedMin = minCacheKey ? cache.get(minCacheKey) : null;
          if (cachedMin) return res.json(cachedMin);
          allTests = await testsDb.prepare(`
            SELECT ${selectCols}, COALESCE(a.name, 'TopStor') as app_name
            FROM tests t
            LEFT JOIN apps a ON t.app_id = a.id
            WHERE COALESCE(t.is_deleted, 0) = 0
              AND (a.is_deleted IS NULL OR a.is_deleted = 0)
            ORDER BY COALESCE(t.app_id, 1), t.id
          `).all();
          if (isMinimal) {
            const mapped = allTests.map(t => ({
              id: t.id,
              name: t.name,
              app_id: t.app_id,
              app_name: t.app_name,
              is_deleted: t.is_deleted ? 1 : 0
            }));
            cache.set(minCacheKey, mapped, 60000);
            return res.json(mapped);
          }
        } else {
          const userAssigned = getUserAssignedApps(req.user);
          if (userAssigned.length === 0) {
            allTests = [];
          } else {
            const placeholders = userAssigned.map(() => '?').join(',');
            allTests = await testsDb.prepare(`
              SELECT ${selectCols}, COALESCE(a.name, 'TopStor') as app_name
              FROM tests t
              LEFT JOIN apps a ON t.app_id = a.id
              WHERE COALESCE(t.is_deleted, 0) = 0
                AND t.app_id IN (${placeholders})
                AND (a.is_deleted IS NULL OR a.is_deleted = 0)
              ORDER BY COALESCE(t.app_id, 1), t.id
            `).all(...userAssigned);
          }
        }
      } else {
        allTests = await testsDb.prepare(`
          SELECT ${selectCols}, COALESCE(a.name, 'TopStor') as app_name
          FROM tests t
          LEFT JOIN apps a ON t.app_id = a.id
          WHERE t.app_id = ? AND COALESCE(t.is_deleted, 0) = 0
          ORDER BY t.id
        `).all(appId);
      }
      if (isMinimal) {
        return res.json(allTests.map(t => ({
          id: t.id,
          name: t.name,
          app_id: t.app_id,
          app_name: t.app_name,
          is_deleted: t.is_deleted ? 1 : 0
        })));
      }
      const isLite = req.query.lite === 'true';
      const allTestIds = allTests.map(t => t.id);
      const totalPointsMap = isLite ? {} : await getBatchTotalPoints(allTestIds);
      tests = allTests.map(t => ({
        ...t,
        is_deleted: t.is_deleted ? 1 : 0,
        locked: false,
        isActive: false,
        completed: false,
        totalPoints: totalPointsMap[t.id] || 0,
        monthlyRounds: 0,
        maxMonthlyRounds: 8,
        isMonthlyLocked: false
      }));
    } else if (isMinimal) {
      const assigned = await getAssignedTestsOrdered(req.user.userId, appId);
      return res.json(assigned.map(t => ({
        id: t.id,
        name: t.name,
        app_id: t.app_id,
        app_name: t.app_name,
        is_deleted: t.is_deleted ? 1 : 0
      })));
    } else {
      const isApiUser = isApiKeyUser(req);
      const roundAppId = appId === 'all' ? 1 : appId;
      const [maxRounds, assigned, currentRound] = await Promise.all([
        getMaxMonthlyTestRounds(),
        getAssignedTestsOrdered(req.user.userId, appId),
        getRound(req.user.userId, roundAppId)
      ]);
      const testIds = assigned.map(t => t.id);

      // Batch queries instead of N+1 loops, issued in parallel
      // Page of tests that will actually be returned (points are only summed for these)
      const pageTotal = assigned.length;
      const pageTotalPages = Math.max(1, Math.ceil(pageTotal / pageSize));
      if (wantsPaging) page = Math.min(page, pageTotalPages);
      const pageAssigned = wantsPaging ? assigned.slice((page - 1) * pageSize, page * pageSize) : assigned;

      const [monthlyRoundsMap, completionMap, stepCountsMap, totalPointsMap] = await Promise.all([
        getBatchMonthlyRounds(req.user.userId, testIds),
        getBatchCompletionCounts(req.user.userId, testIds, currentRound),
        getBatchStepCounts(testIds),
        getBatchTotalPoints(pageAssigned.map(t => t.id))
      ]);

      // Determine active test using pre-fetched monthly rounds (bypassed for API key users)
      const availableAssigned = isApiUser
        ? assigned
        : assigned.filter(t => (monthlyRoundsMap[t.id] || 0) < maxRounds);
      let activeTestId = null;
      if (availableAssigned.length > 0) {
        // For a single app the data above is exactly what getActiveTestId needs;
        // 'all' resolves to app 1 inside it, so it must load its own.
        const pre = appId === 'all' ? null : { assigned, maxRounds, monthlyRoundsMap, currentRound, completionMap, stepCountsMap };
        activeTestId = await getActiveTestId(req.user.userId, appId, isApiUser, pre);
      }
      if (wantsPaging) {
        const activeRow = activeTestId ? assigned.find(t => t.id === activeTestId) : null;
        pagingMeta = {
          total: pageTotal,
          page,
          pageSize,
          totalPages: pageTotalPages,
          activeTest: activeRow ? { id: activeRow.id, name: activeRow.name, app_name: activeRow.app_name } : null,
          allMonthlyLocked: !isApiUser && assigned.length > 0 && assigned.every(t => (monthlyRoundsMap[t.id] || 0) >= maxRounds)
        };
      }
      tests = pageAssigned.map(t => {
        const mRounds = monthlyRoundsMap[t.id] || 0;
        const isMonthlyLocked = isApiUser ? false : (mRounds >= maxRounds);
        const isLocked = isMonthlyLocked || (t.id !== activeTestId);
        const isActive = !isMonthlyLocked && (t.id === activeTestId);
        const stepCount = stepCountsMap[t.id] || 0;
        const doneCount = completionMap[t.id] || 0;
        return {
          ...t,
          is_deleted: t.is_deleted ? 1 : 0,
          locked: isLocked,
          isActive: isActive,
          completed: stepCount > 0 && doneCount >= stepCount,
          totalPoints: totalPointsMap[t.id] || 0,
          monthlyRounds: mRounds,
          maxMonthlyRounds: isApiUser ? null : maxRounds,
          isMonthlyLocked: isMonthlyLocked
        };
      });
    }
    if (wantsPaging && pagingMeta) {
      return res.json({ items: tests, ...pagingMeta });
    }
    if (wantsPaging) {
      return res.json({ items: tests, total: tests.length, page: 1, pageSize, totalPages: 1, activeTest: null, allMonthlyLocked: false });
    }
    res.json(tests);
  } catch (error) {
    console.error('Get tests error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get currently active test with steps for the logged-in user
router.get('/active', authenticateToken, async (req, res) => {
  try {
    const appId = getAppId(req);
    const userId = req.user.userId;
    const isApiUser = isApiKeyUser(req);
    const activeTestId = await getActiveTestId(userId, appId, isApiUser);
    if (!activeTestId) {
      return res.json({ activeTest: null, message: 'No active tests available for the current round or limit reached' });
    }
    const test = await testsDb.prepare('SELECT * FROM tests WHERE id = ?').get(activeTestId);
    if (!test) {
      return res.json({ activeTest: null, message: 'Active test not found' });
    }
    const steps = await testsDb.prepare(
      `SELECT id, test_id, step_number, description, success_symptom,
              COALESCE(points, value, 0) AS points,
              COALESCE(value, points, 0) AS value,
              COALESCE(on_failure, 'stop') AS on_failure,
              attachment_path, attachment_name
       FROM test_steps
       WHERE test_id = ?
       ORDER BY step_number`
    ).all(activeTestId);
    test.steps = steps.map(s => ({
      ...s,
      success_symptom: (s.success_symptom && s.success_symptom.trim()) ? s.success_symptom.trim() : 'N/A',
      points: isNaN(Number(s.points)) ? 0 : Number(s.points),
      value: isNaN(Number(s.value)) ? 0 : Number(s.value),
      on_failure: s.on_failure || 'stop',
      attachment_path: s.attachment_path || null,
      attachment_name: s.attachment_name || null
    }));
    res.json({ activeTest: test });
  } catch (error) {
    console.error('Get active test error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Mark the current active test as completed and advance the loop to the next
// assigned test (wrapping around to the first after the last). Per-user.
router.post('/:testId/complete', authenticateToken, async (req, res) => {
  try {
    if (req.user.isAdmin) {
      return res.status(403).json({ error: 'Admins do not use the test loop' });
    }
    const appId = getAppId(req);
    const userId = req.user.userId;
    const isApiUser = isApiKeyUser(req);
    const testId = parseInt(req.params.testId, 10);

    const assigned = await getAssignedTestsOrdered(userId, appId);
    if (assigned.length === 0) {
      return res.status(400).json({ error: 'No tests assigned' });
    }

    const activeTestId = await getActiveTestId(userId, appId, isApiUser);
    if (activeTestId !== testId) {
      return res.status(400).json({ error: 'This test is not the current active test' });
    }

    const currentRound = await getRound(userId, appId);
    if (!(await isTestCompleted(userId, testId, currentRound))) {
      return res.status(400).json({ error: 'Cannot complete an unfinished test' });
    }

    const currentVersionId = await getCurrentVersionId(appId);
    const idx = assigned.findIndex(t => t.id === testId);
    const candidateNext = assigned[(idx + 1) % assigned.length];
    
    // Tentatively update loop state to candidateNext
    await testsDb.prepare('INSERT OR REPLACE INTO user_loop_state (user_id, app_id, active_test_id, version_id) VALUES (?, ?, ?, ?)')
      .run(userId, appId, candidateNext.id, currentVersionId);
    if (candidateNext.id === assigned[0].id) {
      await bumpRound(userId, appId);
    }

    // Evaluate active test ID considering monthly round limits (bypassed for API key)
    const nextActiveId = await getActiveTestId(userId, appId, isApiUser);

    res.json({ message: 'Test completed', active_test_id: nextActiveId });
  } catch (error) {
    console.error('Complete test error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Re-open a test as the active one (used by "Restart"). Allowed only when the
// test is already the active test or has been completed, so the loop order
// cannot be skipped ahead.
router.post('/:testId/activate', authenticateToken, async (req, res) => {
  try {
    if (req.user.isAdmin) {
      return res.status(403).json({ error: 'Admins do not use the test loop' });
    }
    const appId = getAppId(req);
    const userId = req.user.userId;
    const isApiUser = isApiKeyUser(req);
    const testId = parseInt(req.params.testId, 10);

    const assigned = await getAssignedTestsOrdered(userId, appId);
    if (!assigned.some(t => t.id === testId)) {
      return res.status(400).json({ error: 'Test is not assigned to this user' });
    }

    if (!isApiUser) {
      const maxRounds = await getMaxMonthlyTestRounds();
      const mRounds = await getTestMonthlyRounds(userId, testId);
      if (mRounds >= maxRounds) {
        return res.status(400).json({ error: 'This test has reached its maximum monthly round limit.' });
      }
    }

    const activeTestId = await getActiveTestId(userId, appId, isApiUser);
    const currentRound = await getRound(userId, appId);
    if (activeTestId !== testId && !(await isTestCompleted(userId, testId, currentRound))) {
      return res.status(400).json({ error: 'Can only re-open the current or a completed test' });
    }

    const currentVersionId = await getCurrentVersionId(appId);
    await testsDb.prepare('INSERT OR REPLACE INTO user_loop_state (user_id, app_id, active_test_id, version_id) VALUES (?, ?, ?, ?)')
      .run(userId, appId, testId, currentVersionId);

    res.json({ message: 'Test re-opened', active_test_id: testId });
  } catch (error) {
    console.error('Activate test error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// End the current active test early (e.g. a hard-stop failure) and advance the
// loop to the next test. Unlike /complete, this does not require the test to be
// fully finished, but the test must be the user's currently active test.
router.post('/:testId/end', authenticateToken, async (req, res) => {
  try {
    if (req.user.isAdmin) {
      return res.status(403).json({ error: 'Admins do not use the test loop' });
    }
    const appId = getAppId(req);
    const userId = req.user.userId;
    const isApiUser = isApiKeyUser(req);
    const testId = parseInt(req.params.testId, 10);

    const assigned = await getAssignedTestsOrdered(userId, appId);
    if (assigned.length === 0) {
      return res.status(400).json({ error: 'No tests assigned' });
    }

    const activeTestId = await getActiveTestId(userId, appId, isApiUser);
    if (activeTestId !== testId) {
      return res.status(400).json({ error: 'This test is not the current active test' });
    }

    const currentVersionId = await getCurrentVersionId(appId);
    const idx = assigned.findIndex(t => t.id === testId);
    const candidateNext = assigned[(idx + 1) % assigned.length];
    await testsDb.prepare('INSERT OR REPLACE INTO user_loop_state (user_id, app_id, active_test_id, version_id) VALUES (?, ?, ?, ?)')
      .run(userId, appId, candidateNext.id, currentVersionId);
    if (candidateNext.id === assigned[0].id) {
      await bumpRound(userId, appId);
    }

    const nextActiveId = await getActiveTestId(userId, appId, isApiUser);

    res.json({ message: 'Test ended', active_test_id: nextActiveId });
  } catch (error) {
    console.error('End test error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

function isNumericValue(val) {
  if (val === null || val === undefined) return false;
  if (typeof val === 'number') return !isNaN(val);
  const str = String(val).trim();
  if (!str) return false;
  return /^-?\d+(\.\d+)?$/.test(str);
}

function parsePoints(val) {
  if (val === undefined || val === null || String(val).trim() === '') return 10;
  const parsed = parseInt(String(val).trim(), 10);
  return isNaN(parsed) ? 10 : parsed;
}

function isHeaderRow(row0, row1) {
  if (!Array.isArray(row0) || row0.length === 0) return false;
  // If row0 col 0 is a number, row0 cannot be a header
  if (isNumericValue(row0[0])) return false;

  // If row1 exists and row1 col 0 is a number, but row0 col 0 is not, row0 is definitely a header
  if (row1 && isNumericValue(row1[0])) return true;

  // If row0's points column (or last column) is already a number, row0 cannot be a header
  const row0LastIdx = row0.length - 1;
  if (isNumericValue(row0[row0LastIdx])) return false;

  // Otherwise, if row1 exists and row1's last column IS numeric, row0 has 'Points' label text -> row0 is header
  if (row1) {
    const row1LastIdx = row1.length - 1;
    if (isNumericValue(row1[row1LastIdx])) return true;
  }

  // Check common header keywords
  return row0.some(c => /^(step|desc|symptom|expect|point|score|value|case|result|test|#|no)/i.test(String(c).trim()));
}

// Import tests from Excel or CSV file (admin or developer)
router.post('/import', authenticateToken, requireDeveloper, upload.single('file'), async (req, res) => {
  try {
    const appId = getAppId(req);
    if (appId === 'all' || !canUserAccessApp(req.user, appId)) {
      return res.status(403).json({ error: 'You do not have permission to import tests into this application' });
    }

    let fileBuffer = req.file ? req.file.buffer : null;
    if (!fileBuffer && req.body && req.body.fileData) {
      try {
        fileBuffer = Buffer.from(req.body.fileData, 'base64');
      } catch (parseErr) {
        return res.status(400).json({ error: 'Invalid base64 fileData' });
      }
    }

    if (!fileBuffer) {
      return res.status(400).json({ error: 'No file uploaded or fileData provided' });
    }

    const workbook = XLSX.read(fileBuffer, { type: 'buffer' });
    const imported = [];

    const rawFileName = req.body.fileName || req.file.originalname || 'import';
    const baseName = rawFileName.replace(/\.[^/.]+$/, '');

    const tx = await testsDb.client.transaction('write');
    try {
      for (const sheetName of workbook.SheetNames) {
        const sheet = workbook.Sheets[sheetName];
        const rawRows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });

        const rows = rawRows.filter(r => Array.isArray(r) && r.some(c => String(c ?? '').trim() !== ''));
        if (rows.length === 0) continue;

        let dataRows = rows;
        if (rows.length > 0) {
          const row0 = rows[0];
          const row1 = rows.length > 1 ? rows[1] : null;
          if (isHeaderRow(row0, row1)) {
            dataRows = rows.slice(1);
          }
        }

        if (dataRows.length === 0) continue;

        // Determine whether column 0 in dataRows contains numbers or words
        const numericCol0Count = dataRows.filter(r => isNumericValue(r[0])).length;
        const col0IsNumbers = numericCol0Count > 0 && numericCol0Count >= dataRows.length * 0.5;

        const testName = workbook.SheetNames.length === 1 ? baseName : `${baseName} - ${sheetName}`;

        const appId = getAppId(req);
        const result = await tx.execute({
          sql: 'INSERT INTO tests (name, description, app_id) VALUES (?, ?, ?)',
          args: [testName, 'Imported from file', appId]
        });
        const testId = Number(result.lastInsertRowid);

        // Auto-assign new test to all users currently assigned to this app
        const appUsers = (await tx.execute({
          sql: 'SELECT user_id FROM user_apps WHERE app_id = ?',
          args: [appId]
        })).rows;
        for (const u of appUsers) {
          await tx.execute({
            sql: 'INSERT OR IGNORE INTO test_assignments (test_id, user_id) VALUES (?, ?)',
            args: [testId, u.user_id]
          });
        }

        let autoStepNumber = 1;
        for (const row of dataRows) {
          let stepNumber;
          let description;
          let successSymptom;
          let points;

          if (col0IsNumbers) {
            // 4 columns: [step_number, description, success_symptom, points]
            const rawNum = parseInt(String(row[0]).trim(), 10);
            stepNumber = !isNaN(rawNum) && rawNum > 0 ? rawNum : autoStepNumber;
            description = String(row[1] || '').trim();
            successSymptom = String(row[2] || '').trim() || 'N/A';
            points = parsePoints(row[3]);
          } else {
            // 3 columns: [description, success_symptom, points], auto-numbered
            stepNumber = autoStepNumber;
            description = String(row[0] || '').trim();
            successSymptom = String(row[1] || '').trim() || 'N/A';
            points = parsePoints(row[2]);
          }

          if (!description) continue;

          await tx.execute({
            sql: `INSERT INTO test_steps (test_id, step_number, description, success_symptom, on_failure, points, value)
                  VALUES (?, ?, ?, ?, 'stop', ?, ?)`,
            args: [testId, stepNumber, description, successSymptom, points, points]
          });
          autoStepNumber++;
        }

        imported.push({ id: testId, name: testName, stepsCount: autoStepNumber - 1 });
      }
      await tx.commit();
      cache.invalidatePrefix('stepCount:');
      cache.invalidatePrefix('totalPoints:');
    } catch (e) {
      await tx.rollback();
      throw e;
    }

    res.json({ imported });
  } catch (error) {
    console.error('Import error:', error);
    res.status(500).json({ error: 'Failed to import Excel or CSV file' });
  }
});

// True if another test (active or disabled) in the SAME application already uses this name.
// Comparison is case-insensitive and ignores surrounding whitespace. Scope is the app, not the platform.
async function isDuplicateTestName(appId, name, excludeTestId = null) {
  const row = await testsDb.prepare(`
    SELECT id FROM tests
    WHERE COALESCE(app_id, 1) = ?
      AND LOWER(TRIM(name)) = LOWER(TRIM(?))
      AND id != ?
    LIMIT 1
  `).get(appId, name, excludeTestId === null ? -1 : excludeTestId);
  return !!row;
}

// Rename / update test (admin or developer)
router.put('/:id', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    const test = await testsDb.prepare('SELECT id, app_id FROM tests WHERE id = ?').get(req.params.id);
    if (!test) {
      return res.status(404).json({ error: 'Test not found' });
    }
    if (!canUserAccessApp(req.user, test.app_id || 1)) {
      return res.status(403).json({ error: 'You do not have access to this test' });
    }

    const { name, description } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Test name is required' });
    }
    if (await isDuplicateTestName(test.app_id || 1, name, test.id)) {
      return res.status(409).json({ error: `A test named "${name.trim()}" already exists in this application` });
    }
    if (description !== undefined) {
      await testsDb.prepare('UPDATE tests SET name = ?, description = ? WHERE id = ?').run(name.trim(), description, req.params.id);
    } else {
      await testsDb.prepare('UPDATE tests SET name = ? WHERE id = ?').run(name.trim(), req.params.id);
    }
    try { cache.invalidatePrefix('stepCount:tests_minimal'); cache.invalidatePrefix('users_'); } catch {}
    res.json({ message: 'Test updated successfully' });
  } catch (error) {
    console.error('Update test error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Bulk: get all test assignments grouped by test (admin only) — replaces N+1 frontend loop
router.get('/assignments/bulk', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const appId = getAppId(req);
    // Optional ?testIds=1,2,3 limits the read to those tests (used when only one page is on screen)
    const onlyIds = String(req.query.testIds || '').split(',').map(x => parseInt(x, 10)).filter(n => !isNaN(n));
    const idClause = onlyIds.length ? ` AND ta.test_id IN (${onlyIds.map(() => '?').join(',')})` : '';
    let rows;
    if (appId === 'all') {
      if (isGlobalAdminUser(req.user)) {
        rows = await testsDb.prepare(`
          SELECT ta.test_id, ta.user_id
          FROM test_assignments ta
          JOIN tests t ON ta.test_id = t.id
          WHERE 1 = 1${idClause}
        `).all(...onlyIds);
      } else {
        const userAssigned = getUserAssignedApps(req.user);
        if (userAssigned.length === 0) {
          rows = [];
        } else {
          const placeholders = userAssigned.map(() => '?').join(',');
          rows = await testsDb.prepare(`
            SELECT ta.test_id, ta.user_id
            FROM test_assignments ta
            JOIN tests t ON ta.test_id = t.id
            WHERE t.app_id IN (${placeholders})${idClause}
          `).all(...userAssigned, ...onlyIds);
        }
      }
    } else {
      if (!canUserAccessApp(req.user, appId)) {
        return res.status(403).json({ error: 'You do not have access to this application' });
      }
      rows = await testsDb.prepare(`
        SELECT ta.test_id, ta.user_id
        FROM test_assignments ta
        JOIN tests t ON ta.test_id = t.id
        WHERE t.app_id = ?${idClause}
      `).all(appId, ...onlyIds);
    }
    const grouped = {};
    for (const r of rows) {
      if (!grouped[r.test_id]) grouped[r.test_id] = [];
      grouped[r.test_id].push(r.user_id);
    }
    res.json(grouped);
  } catch (error) {
    console.error('Bulk assignments error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get assignments for a test (admin only)
router.get('/:id/assignments', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const assignments = await testsDb.prepare(`
      SELECT user_id FROM test_assignments WHERE test_id = ?
    `).all(req.params.id);
    res.json(assignments.map(a => a.user_id));
  } catch (error) {
    console.error('Get assignments error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get all test IDs assigned to a user (admin only)
router.get('/user/:userId/assignments', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const assignments = await testsDb.prepare(`
      SELECT test_id FROM test_assignments WHERE user_id = ?
    `).all(req.params.userId);
    res.json(assignments.map(a => a.test_id));
  } catch (error) {
    console.error('Get user assignments error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Assign a user to a test (admin only)
router.post('/:id/assignments', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { userId } = req.body;
    if (!userId) return res.status(400).json({ error: 'userId required' });
    await testsDb.prepare(`
      INSERT OR IGNORE INTO test_assignments (test_id, user_id) VALUES (?, ?)
    `).run(req.params.id, userId);
    res.json({ message: 'Assigned' });
  } catch (error) {
    console.error('Add assignment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Remove a user assignment (admin only)
router.delete('/:id/assignments/:userId', authenticateToken, requireAdmin, async (req, res) => {
  try {
    await testsDb.prepare(
      'DELETE FROM test_assignments WHERE test_id = ? AND user_id = ?'
    ).run(req.params.id, req.params.userId);
    res.json({ message: 'Unassigned' });
  } catch (error) {
    console.error('Remove assignment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Update points for a step (admin or developer)
router.patch('/:testId/steps/:stepId/points', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    const points = parseInt(req.body.points, 10);
    if (isNaN(points) || points < -1) {
      return res.status(400).json({ error: 'Points must be at least -1 (-1 for section headers)' });
    }
    await testsDb.prepare('UPDATE test_steps SET points = ?, value = ? WHERE id = ? AND test_id = ?')
      .run(points, points, req.params.stepId, req.params.testId);
    cache.invalidate('totalPoints:' + req.params.testId);
    res.json({ message: 'Points updated' });
  } catch (error) {
    console.error('Update points error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Disable test (soft delete so points and history remain intact while hiding from active loops)
router.delete('/:id', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    const test = await testsDb.prepare('SELECT id, app_id FROM tests WHERE id = ?').get(req.params.id);
    if (!test) return res.status(404).json({ error: 'Test not found' });
    if (!canUserAccessApp(req.user, test.app_id || 1)) {
      return res.status(403).json({ error: 'You do not have access to this test' });
    }

    await testsDb.prepare('UPDATE tests SET is_deleted = 1 WHERE id = ?').run(req.params.id);
    cache.invalidatePrefix('stepCount:');
    cache.invalidatePrefix('totalPoints:');
    res.json({ message: 'Test disabled successfully' });
  } catch (error) {
    console.error('Disable test error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/:id/disable', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    const test = await testsDb.prepare('SELECT id, app_id FROM tests WHERE id = ?').get(req.params.id);
    if (!test) return res.status(404).json({ error: 'Test not found' });
    if (!canUserAccessApp(req.user, test.app_id || 1)) {
      return res.status(403).json({ error: 'You do not have access to this test' });
    }

    await testsDb.prepare('UPDATE tests SET is_deleted = 1 WHERE id = ?').run(req.params.id);
    cache.invalidatePrefix('stepCount:');
    cache.invalidatePrefix('totalPoints:');
    res.json({ message: 'Test disabled successfully' });
  } catch (error) {
    console.error('Disable test error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Re-enable test and assign users of this app to it by default
router.post('/:id/enable', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    const testId = req.params.id;
    const test = await testsDb.prepare('SELECT id, app_id FROM tests WHERE id = ?').get(testId);
    if (!test) return res.status(404).json({ error: 'Test not found' });
    if (!canUserAccessApp(req.user, test.app_id || 1)) {
      return res.status(403).json({ error: 'You do not have access to this test' });
    }

    await testsDb.prepare('UPDATE tests SET is_deleted = 0 WHERE id = ?').run(testId);

    // Assign users of this app (testers) to this test by default
    const appUsers = await testsDb.prepare(`
      SELECT ua.user_id
      FROM user_apps ua
      JOIN users u ON ua.user_id = u.id
      WHERE ua.app_id = ? AND u.is_admin = 0
    `).all(test.app_id || 1);

    for (const u of appUsers) {
      await testsDb.prepare('INSERT OR IGNORE INTO test_assignments (test_id, user_id) VALUES (?, ?)').run(testId, u.user_id);
    }

    cache.invalidatePrefix('stepCount:');
    cache.invalidatePrefix('totalPoints:');
    res.json({ message: 'Test enabled successfully and assigned to app users' });
  } catch (error) {
    console.error('Enable test error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Enable all disabled tests and assign app users to them by default
router.post('/enable-all', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    const appId = getAppId(req);
    if (appId === 'all' || !canUserAccessApp(req.user, appId)) {
      return res.status(403).json({ error: 'You do not have access to this application' });
    }

    const disabledTests = await testsDb.prepare('SELECT id FROM tests WHERE is_deleted = 1 AND app_id = ?').all(appId);
    const appUsers = await testsDb.prepare(`
      SELECT ua.user_id
      FROM user_apps ua
      JOIN users u ON ua.user_id = u.id
      WHERE ua.app_id = ? AND u.is_admin = 0
    `).all(appId);

    for (const t of disabledTests) {
      await testsDb.prepare('UPDATE tests SET is_deleted = 0 WHERE id = ?').run(t.id);
      for (const u of appUsers) {
        await testsDb.prepare('INSERT OR IGNORE INTO test_assignments (test_id, user_id) VALUES (?, ?)').run(t.id, u.user_id);
      }
    }
    cache.invalidatePrefix('stepCount:');
    cache.invalidatePrefix('totalPoints:');
    res.json({ message: 'All disabled tests for this application enabled successfully' });
  } catch (error) {
    console.error('Enable all tests error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/steps', authenticateToken, async (req, res) => {
  try {
    const testIdsRaw = req.query.testIds;
    const appId = getAppId(req);
    let tests;
    let steps;

    if (testIdsRaw === 'all' || !testIdsRaw) {
      if (appId !== 'all') {
        if (!canUserAccessApp(req.user, appId)) {
          return res.status(403).json({ error: 'You do not have access to this application' });
        }
        [tests, steps] = await testsDb.batchRead([
          {
            sql: 'SELECT id, name FROM tests WHERE app_id = ? ORDER BY id',
            args: [appId]
          },
          {
            sql: `SELECT ts.test_id, ts.id, ts.step_number, ts.description, ts.success_symptom,
                         COALESCE(ts.points, ts.value, 0) AS points,
                         COALESCE(ts.value, ts.points, 0) AS value,
                         COALESCE(ts.on_failure, 'stop') AS on_failure,
                         ts.attachment_path, ts.attachment_name
                  FROM test_steps ts
                  JOIN tests t ON t.id = ts.test_id
                  WHERE t.app_id = ?
                  ORDER BY ts.test_id, ts.step_number`,
            args: [appId]
          }
        ]);
      } else {
        [tests, steps] = await testsDb.batchRead([
          {
            sql: 'SELECT id, name FROM tests ORDER BY id',
            args: []
          },
          {
            sql: `SELECT test_id, id, step_number, description, success_symptom,
                         COALESCE(points, value, 0) AS points,
                         COALESCE(value, points, 0) AS value,
                         COALESCE(on_failure, 'stop') AS on_failure,
                         attachment_path, attachment_name
                  FROM test_steps
                  ORDER BY test_id, step_number`,
            args: []
          }
        ]);
      }
    } else {
      const testIds = String(testIdsRaw)
        .split(',')
        .map(id => parseInt(id, 10))
        .filter(id => !isNaN(id));

      if (testIds.length === 0) {
        return res.status(400).json({ error: 'At least one valid testId is required' });
      }

      const placeholders = testIds.map(() => '?').join(',');
      [tests, steps] = await testsDb.batchRead([
        {
          sql: `SELECT id, name FROM tests WHERE id IN (${placeholders})`,
          args: testIds
        },
        {
          sql: `SELECT test_id, id, step_number, description, success_symptom,
                       COALESCE(points, value, 0) AS points,
                       COALESCE(value, points, 0) AS value,
                       COALESCE(on_failure, 'stop') AS on_failure,
                       attachment_path, attachment_name
                FROM test_steps
                WHERE test_id IN (${placeholders})
                ORDER BY test_id, step_number`,
          args: testIds
        }
      ]);
    }

    if (tests.length === 0) {
      return res.status(404).json({ error: 'No valid tests found' });
    }

    const stepsByTest = {};
    for (const step of steps) {
      if (!stepsByTest[step.test_id]) stepsByTest[step.test_id] = [];
      stepsByTest[step.test_id].push({
        id: step.id,
        test_id: step.test_id,
        step_number: step.step_number,
        description: step.description,
        success_symptom: (step.success_symptom && step.success_symptom.trim()) ? step.success_symptom.trim() : 'N/A',
        points: isNaN(Number(step.points)) ? 0 : Number(step.points),
        value: isNaN(Number(step.value)) ? 0 : Number(step.value),
        on_failure: step.on_failure || 'stop',
        attachment_path: step.attachment_path || null,
        attachment_name: step.attachment_name || null
      });
    }

    const result = tests.map(t => ({
      testId: t.id,
      testName: t.name,
      steps: stepsByTest[t.id] || []
    }));

    res.json(result);
  } catch (error) {
    console.error('Get test steps error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get test with steps
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const test = await testsDb.prepare(
      `SELECT t.*, COALESCE(a.name, 'TopStor') as app_name
       FROM tests t
       LEFT JOIN apps a ON t.app_id = a.id
       WHERE t.id = ?`
    ).get(req.params.id);
    
    if (!test) {
      return res.status(404).json({ error: 'Test not found' });
    }
    if (!canUserAccessApp(req.user, test.app_id || 1)) {
      return res.status(403).json({ error: 'You do not have access to this test' });
    }
    
    // Optional step paging (?stepsPage=1&stepsLimit=20): only that slice is read from the DB.
    const stepsPaged = req.query.stepsPage !== undefined || req.query.stepsLimit !== undefined;
    const stepsLimit = Math.min(Math.max(parseInt(req.query.stepsLimit, 10) || 20, 1), 200);
    let stepsPage = Math.max(parseInt(req.query.stepsPage, 10) || 1, 1);
    let stepsTotal = null;
    let stepsSql = `SELECT id, test_id, step_number, description, success_symptom,
              COALESCE(points, value, 0) AS points,
              COALESCE(value, points, 0) AS value,
              COALESCE(on_failure, 'stop') AS on_failure,
              attachment_path, attachment_name
       FROM test_steps
       WHERE test_id = ?
       ORDER BY step_number`;
    const stepsArgs = [req.params.id];
    if (stepsPaged) {
      const cnt = await testsDb.prepare('SELECT COUNT(*) AS c FROM test_steps WHERE test_id = ?').get(req.params.id);
      stepsTotal = Number(cnt ? (cnt.c ?? cnt.COUNT) : 0) || 0;
      const stepsTotalPages = Math.max(1, Math.ceil(stepsTotal / stepsLimit));
      stepsPage = Math.min(stepsPage, stepsTotalPages);
      stepsSql += ' LIMIT ? OFFSET ?';
      stepsArgs.push(stepsLimit, (stepsPage - 1) * stepsLimit);
    }
    const steps = await testsDb.prepare(stepsSql).all(...stepsArgs);
    if (stepsPaged) {
      test.stepsTotal = stepsTotal;
      test.stepsPage = stepsPage;
      test.stepsPageSize = stepsLimit;
    }
    
    test.steps = steps.map(s => ({
      ...s,
      success_symptom: (s.success_symptom && s.success_symptom.trim()) ? s.success_symptom.trim() : 'N/A',
      points: isNaN(Number(s.points)) ? 0 : Number(s.points),
      value: isNaN(Number(s.value)) ? 0 : Number(s.value),
      on_failure: s.on_failure || 'stop',
      attachment_path: s.attachment_path || null,
      attachment_name: s.attachment_name || null
    }));
    res.json(test);
  } catch (error) {
    console.error('Get test error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/:testId/round', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const test = await testsDb.prepare('SELECT app_id FROM tests WHERE id = ?').get(req.params.testId);
    const appId = (test && test.app_id) || getAppId(req);
    const round = await getRound(userId, appId);
    res.json({ round });
  } catch (error) {
    console.error('Get round error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Create test (admin or developer)
router.post('/', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    const appId = getAppId(req);
    if (appId === 'all' || !canUserAccessApp(req.user, appId)) {
      return res.status(403).json({ error: 'You do not have permission to create tests in this application' });
    }
    const { name, description } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Test name is required' });
    }
    if (await isDuplicateTestName(appId, String(name))) {
      return res.status(409).json({ error: `A test named "${String(name).trim()}" already exists in this application` });
    }
    
    const result = await testsDb.prepare(`
      INSERT INTO tests (name, description, app_id)
      VALUES (?, ?, ?)
    `).run(String(name).trim(), description || null, appId);
    
    const testId = result.lastInsertRowid;
    // Auto-assign to app users
    const appUsers = await testsDb.prepare('SELECT user_id FROM user_apps WHERE app_id = ?').all(appId);
    for (const u of appUsers) {
      await testsDb.prepare('INSERT OR IGNORE INTO test_assignments (test_id, user_id) VALUES (?, ?)').run(testId, u.user_id);
    }

    res.status(201).json({ id: testId, name: String(name).trim(), description: description || null, app_id: appId });
  } catch (error) {
    console.error('Create test error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Add step to test (admin or developer)
router.post('/:id/steps', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    const { id } = req.params;
    const test = await testsDb.prepare('SELECT id, app_id FROM tests WHERE id = ?').get(id);
    if (!test) {
      return res.status(404).json({ error: 'Test not found' });
    }
    if (!canUserAccessApp(req.user, test.app_id || 1)) {
      return res.status(403).json({ error: 'You do not have access to this test' });
    }

    const { step_number, description, success_symptom, value, points, on_failure, attachment_path, attachment_name } = req.body;
    
    if (!description || !String(description).trim()) {
      return res.status(400).json({ error: 'Step description is required' });
    }

    let nextStepNum = step_number;
    if (!nextStepNum || isNaN(Number(nextStepNum))) {
      const maxRow = await testsDb.prepare('SELECT MAX(step_number) as m FROM test_steps WHERE test_id = ?').get(id);
      nextStepNum = (maxRow && maxRow.m ? maxRow.m : 0) + 1;
    }

    const pointsVal = points !== undefined ? Number(points) : (value !== undefined ? Number(value) : 0);
    const successVal = (success_symptom !== undefined && success_symptom !== null && String(success_symptom).trim()) ? String(success_symptom).trim() : 'N/A';
    const result = await testsDb.prepare(`
      INSERT INTO test_steps (test_id, step_number, description, success_symptom, value, points, on_failure, attachment_path, attachment_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, nextStepNum, String(description).trim(), successVal, pointsVal, pointsVal, on_failure || 'stop', attachment_path || null, attachment_name || null);
    
    cache.invalidate('stepCount:' + id);
    cache.invalidatePrefix('stepCount:all_');
    cache.invalidate('totalPoints:' + id);
    res.status(201).json({ id: result.lastInsertRowid, test_id: parseInt(id, 10), step_number: nextStepNum, description: String(description).trim(), success_symptom: successVal, value: pointsVal, points: pointsVal, on_failure: on_failure || 'stop', attachment_path: attachment_path || null, attachment_name: attachment_name || null });
  } catch (error) {
    console.error('Add step error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Helper for updating a test step (supports full and partial updates, PUT and PATCH)
async function updateStepHandler(req, res) {
  try {
    const rawStepId = req.params.stepId;
    const stepId = parseInt(rawStepId, 10);
    if (isNaN(stepId)) {
      return res.status(400).json({ error: 'Invalid step ID' });
    }

    let testId = req.params.testId ? parseInt(req.params.testId, 10) : null;
    let existingStep;

    if (testId && !isNaN(testId)) {
      const test = await testsDb.prepare('SELECT id, app_id FROM tests WHERE id = ?').get(testId);
      if (!test) {
        return res.status(404).json({ error: 'Test not found' });
      }
      if (!canUserAccessApp(req.user, test.app_id || 1)) {
        return res.status(403).json({ error: 'You do not have permission to modify steps for this application' });
      }
      existingStep = await testsDb.prepare('SELECT * FROM test_steps WHERE id = ? AND test_id = ?').get(stepId, testId);
    } else {
      existingStep = await testsDb.prepare(`
        SELECT ts.*, t.app_id
        FROM test_steps ts
        JOIN tests t ON ts.test_id = t.id
        WHERE ts.id = ?
      `).get(stepId);
      if (existingStep) {
        testId = existingStep.test_id;
        if (!canUserAccessApp(req.user, existingStep.app_id || 1)) {
          return res.status(403).json({ error: 'You do not have permission to modify steps for this application' });
        }
      }
    }

    if (!existingStep) {
      return res.status(404).json({ error: 'Step not found' });
    }

    const rawStepNum = req.body.step_number ?? req.body.stepNumber;
    const finalStepNumber = (rawStepNum !== undefined && rawStepNum !== null && !isNaN(Number(rawStepNum)))
      ? Number(rawStepNum)
      : existingStep.step_number;

    const rawDesc = req.body.description;
    const finalDescription = (rawDesc !== undefined && rawDesc !== null)
      ? String(rawDesc).trim()
      : existingStep.description;

    if (!finalDescription) {
      return res.status(400).json({ error: 'Step description cannot be empty' });
    }

    const rawSuccess = req.body.success_symptom ?? req.body.successSymptom;
    const finalSuccessSymptom = (rawSuccess !== undefined && rawSuccess !== null && String(rawSuccess).trim())
      ? String(rawSuccess).trim()
      : (existingStep.success_symptom || 'N/A');

    const rawPoints = req.body.points !== undefined ? req.body.points : (req.body.value !== undefined ? req.body.value : undefined);
    const finalPoints = (rawPoints !== undefined && rawPoints !== null && !isNaN(Number(rawPoints)))
      ? Number(rawPoints)
      : (existingStep.points ?? existingStep.value ?? 0);

    const rawOnFailure = req.body.on_failure ?? req.body.onFailure;
    const finalOnFailure = (rawOnFailure !== undefined && rawOnFailure !== null)
      ? String(rawOnFailure).trim()
      : (existingStep.on_failure || 'stop');

    const rawAttachPath = req.body.attachment_path ?? req.body.attachmentPath;
    const finalAttachmentPath = (rawAttachPath !== undefined)
      ? (rawAttachPath || null)
      : (existingStep.attachment_path || null);

    const rawAttachName = req.body.attachment_name ?? req.body.attachmentName;
    const finalAttachmentName = (rawAttachName !== undefined)
      ? (rawAttachName || null)
      : (existingStep.attachment_name || null);

    await testsDb.prepare(`
      UPDATE test_steps
      SET step_number = ?, description = ?, success_symptom = ?, value = ?, points = ?, on_failure = ?, attachment_path = ?, attachment_name = ?
      WHERE id = ? AND test_id = ?
    `).run(finalStepNumber, finalDescription, finalSuccessSymptom, finalPoints, finalPoints, finalOnFailure, finalAttachmentPath, finalAttachmentName, stepId, testId);

    cache.invalidate('stepCount:' + testId);
    cache.invalidatePrefix('stepCount:all_');
    cache.invalidate('totalPoints:' + testId);

    const updatedStep = {
      id: stepId,
      test_id: testId,
      step_number: finalStepNumber,
      description: finalDescription,
      success_symptom: finalSuccessSymptom,
      value: finalPoints,
      points: finalPoints,
      on_failure: finalOnFailure,
      attachment_path: finalAttachmentPath,
      attachment_name: finalAttachmentName
    };

    res.json({
      message: 'Step updated successfully',
      step: updatedStep
    });
  } catch (error) {
    console.error('Update step error:', error);
    res.status(500).json({ error: 'Server error' });
  }
}

// Update step (admin or developer) — supports PUT and PATCH, full and partial updates
router.put('/:testId/steps/:stepId', authenticateToken, requireDeveloper, updateStepHandler);
router.patch('/:testId/steps/:stepId', authenticateToken, requireDeveloper, updateStepHandler);
router.put('/:testId/steps/:stepId/description', authenticateToken, requireDeveloper, updateStepHandler);
router.patch('/:testId/steps/:stepId/description', authenticateToken, requireDeveloper, updateStepHandler);
router.put('/steps/:stepId', authenticateToken, requireDeveloper, updateStepHandler);
router.patch('/steps/:stepId', authenticateToken, requireDeveloper, updateStepHandler);
router.put('/steps/:stepId/description', authenticateToken, requireDeveloper, updateStepHandler);
router.patch('/steps/:stepId/description', authenticateToken, requireDeveloper, updateStepHandler);

// Delete step (admin or developer)
router.delete('/:testId/steps/:stepId', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    const { testId, stepId } = req.params;
    const test = await testsDb.prepare('SELECT id, app_id FROM tests WHERE id = ?').get(testId);
    if (!test) return res.status(404).json({ error: 'Test not found' });
    if (!canUserAccessApp(req.user, test.app_id || 1)) {
      return res.status(403).json({ error: 'You do not have permission to delete steps for this application' });
    }
    
    await testsDb.prepare('DELETE FROM test_steps WHERE id = ? AND test_id = ?').run(stepId, testId);
    cache.invalidate('stepCount:' + testId);
    cache.invalidatePrefix('stepCount:all_');
    cache.invalidate('totalPoints:' + testId);
    res.json({ message: 'Step deleted successfully' });
  } catch (error) {
    console.error('Delete step error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Upload reference attachment for a step (admin or developer)
router.post('/:testId/steps/:stepId/attachment', authenticateToken, requireDeveloper, uploadStepAttachment, async (req, res) => {
  try {
    const { testId, stepId } = req.params;
    let fileBuffer = req.file ? req.file.buffer : null;
    let originalName = req.file ? req.file.originalname : (req.body?.fileName || 'attachment.bin');
    let mimeType = req.file ? req.file.mimetype : (req.body?.mimeType || 'application/octet-stream');
    let size = req.file ? req.file.size : 0;

    if (!fileBuffer && req.body && req.body.fileData) {
      try {
        fileBuffer = Buffer.from(req.body.fileData, 'base64');
        size = fileBuffer.length;
      } catch (parseErr) {
        return res.status(400).json({ error: 'Invalid base64 fileData' });
      }
    }

    if (!fileBuffer) {
      return res.status(400).json({ error: 'No file uploaded or fileData provided' });
    }

    const step = await testsDb.prepare('SELECT id FROM test_steps WHERE id = ? AND test_id = ?').get(stepId, testId);
    if (!step) {
      return res.status(404).json({ error: 'Step not found' });
    }

    const ext = path.extname(originalName) || '';
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const filename = `stepRef-t${testId}-s${stepId}-${uniqueSuffix}${ext}`;

    const saved = await saveUploadedFile({
      fileBuffer,
      filename,
      originalName,
      mimeType,
      size
    });

    await testsDb.prepare(`
      UPDATE test_steps SET attachment_path = ?, attachment_name = ? WHERE id = ? AND test_id = ?
    `).run(saved.filePath, saved.originalName, stepId, testId);

    res.json({
      attachment_path: saved.filePath,
      attachment_name: saved.originalName
    });
  } catch (error) {
    console.error('Upload step attachment error:', error);
    res.status(500).json({ error: 'Failed to upload step attachment' });
  }
});

// Delete reference attachment from a step (admin or developer)
router.delete('/:testId/steps/:stepId/attachment', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    const { testId, stepId } = req.params;
    const step = await testsDb.prepare('SELECT id FROM test_steps WHERE id = ? AND test_id = ?').get(stepId, testId);
    if (!step) {
      return res.status(404).json({ error: 'Step not found' });
    }

    await testsDb.prepare(`
      UPDATE test_steps SET attachment_path = NULL, attachment_name = NULL WHERE id = ? AND test_id = ?
    `).run(stepId, testId);

    res.json({ message: 'Attachment removed successfully' });
  } catch (error) {
    console.error('Delete step attachment error:', error);
    res.status(500).json({ error: 'Failed to remove step attachment' });
  }
});

// Reorder steps (admin or developer)
router.put('/:testId/steps/reorder', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    const { testId } = req.params;
    const { stepOrder } = req.body;
    
    if (!Array.isArray(stepOrder)) {
      return res.status(400).json({ error: 'stepOrder must be an array of { id, step_number }' });
    }

    const batch = stepOrder.map(({ id, step_number }) => ({
      sql: 'UPDATE test_steps SET step_number = ? WHERE id = ? AND test_id = ?',
      args: [step_number, id, testId]
    }));
    await testsDb.client.batch(batch, 'write');
    
    res.json({ message: 'Steps reordered successfully' });
  } catch (error) {
    console.error('Reorder steps error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

router.getActiveTestId = getActiveTestId;
router.isTestCompleted = isTestCompleted;
router.getBatchTotalPoints = getBatchTotalPoints;

module.exports = router;