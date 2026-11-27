const http = require('node:http')
const { clientIp } = require('./client-ip')
const { sendWorkbook, assertExportAvailable } = require('./exports')
const { personalRecords, personalAnnual } = require('./personal')
const { createAuthentication } = require('./auth')
const { migrateCreditUnits } = require('./credit-unit')
const { ensureRegistrationSchema, createRegistration } = require('./registration')
const { importRoster, resetPassword } = require('./roster')
const { createAttendance } = require('./attendance')
const { createEvidence, proofList } = require('./evidence')
const { createWorkRecords } = require('./work-records')
const { isSchoolWorkAdmin } = require('./work-access')
const { removeAuditSchema } = require('./schema')
const { createNotifications } = require('./notifications')
const { createStatistics } = require('./statistics')
const { pageQuery, mapPage, boundedRows } = require('./pagination')
const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const { DatabaseSync } = require('node:sqlite')
// 数据库路径由启动环境指定；未指定时使用 server 目录下的 training.db。
const db = new DatabaseSync(
  process.env.DB_PATH || require('node:path').join(__dirname, 'training.db'),
)
db.exec('PRAGMA busy_timeout=5000')
removeAuditSchema(db)
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, name TEXT NOT NULL, department TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','counselor')), enabled INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS activities(id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, location TEXT NOT NULL, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, capacity INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'published', created_at INTEGER NOT NULL, credit_hours REAL NOT NULL);
CREATE TABLE IF NOT EXISTS registrations(activity_id INTEGER NOT NULL REFERENCES activities(id), user_id TEXT NOT NULL REFERENCES users(id), registered_at INTEGER NOT NULL, confirmed_at INTEGER, confirmed_by TEXT REFERENCES users(id), credited_hours REAL NOT NULL DEFAULT 0, PRIMARY KEY(activity_id,user_id));
CREATE TABLE IF NOT EXISTS experiences(id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), activity_id INTEGER NOT NULL REFERENCES activities(id), title TEXT NOT NULL, organizer TEXT NOT NULL, occurred_on TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', credit_hours REAL NOT NULL DEFAULT 0, reviewed_by TEXT REFERENCES users(id), reviewed_at INTEGER, review_note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS registration_user ON registrations(user_id);`)
migrateCreditUnits(db)
ensureRegistrationSchema(db)
// SQL 文本固定；缓存编译结果，避免每个请求重复 prepare。
const statements = new Map()
function statement(sql) {
  if (!statements.has(sql)) {
    if (statements.size >= 128) statements.delete(statements.keys().next().value)
    statements.set(sql, db.prepare(sql))
  }
  return statements.get(sql)
}
const get = (sql, ...args) => statement(sql).get(...args)
db.exec(`CREATE INDEX IF NOT EXISTS experience_user_activity ON experiences(user_id,activity_id,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS experience_status ON experiences(status,created_at);
CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires);
CREATE INDEX IF NOT EXISTS activity_start ON activities(starts_at);`)
const all = (sql, ...args) => statement(sql).all(...args)
const run = (sql, ...args) => statement(sql).run(...args)
const fail = (status, message) => {
  const error = new Error(message)
  error.status = status
  throw error
}
const send = (res, status, value) => {
  const json = JSON.stringify(value)
  if (Buffer.byteLength(json, 'utf8') > 1024 * 1024)
    fail(413, '响应数据较大，请使用分页或缩小查询范围')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(json)
}
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex')
const authentication = createAuthentication(db)
const attendance = createAttendance(db)
// 旧活动已有签到设置时保留原行为，其余旧活动默认不需要签到。
if (!db.prepare('PRAGMA table_info(activities)').all().some((column) => column.name === 'attendance_enabled')) {
  db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE activities ADD COLUMN attendance_enabled INTEGER NOT NULL DEFAULT 0;
    UPDATE activities SET attendance_enabled=1 WHERE EXISTS
      (SELECT 1 FROM attendance_sessions s WHERE s.activity_id=activities.id);
    COMMIT;`)
}
const evidence = createEvidence(db)
const workRecords = createWorkRecords(db)
const notifications = createNotifications(db)
evidence.preserveExistingProofs()
const statistics = createStatistics(db)
const registration = createRegistration(db)
// 限制 JSON 请求体大小，并在异步接收结束后重新检查登录状态。
function body(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    const tooLarge = () => {
      chunks.length = 0
      req.pause()
      reject(Object.assign(new Error('请求过大'), { status: 413 }))
    }
    const length = req.headers['content-length']
    if (length !== undefined && Number(length) > 16384) {
      tooLarge()
      return
    }
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > 16384) {
        tooLarge()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        const value = text ? JSON.parse(text) : {}
        if (!value || typeof value !== 'object' || Array.isArray(value))
          throw new Error('invalid object')
        if (req.authenticatedUser) requireUser(req)
        resolve(value)
      } catch (error) {
        reject(error.status ? error : Object.assign(new Error('请求格式错误'), { status: 400 }))
      }
    })
    req.on('error', reject)
    req.on('aborted', () => reject(Object.assign(new Error('请求已中断'), { status: 400 })))
  })
}
function requireUser(req) {
  const token = (req.headers.authorization || '').match(/^Bearer ([a-f0-9]{64})$/)
  const user =
    token &&
    get(
      `SELECT u.id,u.name,u.department,u.role,u.enabled FROM sessions s JOIN users u ON u.id=s.user_id
       WHERE s.token_hash=? AND s.expires>? AND u.enabled=1 AND (?=0 OR EXISTS(
         SELECT 1 FROM verified_sessions v JOIN credentials c ON c.user_id=u.id WHERE v.token_hash=s.token_hash))`,
      hash(token[1]),
      Date.now(),
      process.env.NODE_ENV === 'production' ? 1 : 0,
    )
  if (!user) fail(401, '请登录')
  req.authenticatedUser = user.id
  return user
}
function admin(user) {
  if (user.role !== 'admin') fail(403, '无管理员权限')
}
// 必须取得写锁后再检查权限：等待数据库锁期间，会话或管理员权限可能被撤销。
function authorizeMutation(req, administrator = false) {
  const user = requireUser(req)
  if (administrator) admin(user)
  if (
    !['/api/me', '/api/logout'].includes(new URL(req.url, 'http://localhost').pathname) &&
    authentication.mustChange(user.id)
  )
    fail(403, '请先修改初始密码')
  return user
}
function write(req, administrator, action) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action(authorizeMutation(req, administrator))
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
function activityTime(value) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  )
    return NaN
  const year = Number(value.slice(0, 4)),
    month = Number(value.slice(5, 7)),
    day = Number(value.slice(8, 10))
  const calendar = new Date(Date.UTC(year, month - 1, day))
  if (
    year < 2000 ||
    year > 2100 ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day ||
    Number(value.slice(11, 13)) > 23 ||
    Number(value.slice(14, 16)) > 59
  )
    return NaN
  return Date.parse(value)
}
function activityInput(input) {
  if (input.attendanceEnabled !== undefined && typeof input.attendanceEnabled !== 'boolean')
    fail(400, '签到选项无效')
  if (
    typeof input.title !== 'string' ||
    (input.description != null && typeof input.description !== 'string') ||
    (input.location != null && typeof input.location !== 'string')
  )
    fail(400, '活动名称、介绍和地点须为文字')
  const capacityValue = typeof input.capacity === 'string' ? input.capacity.trim() : input.capacity
  const numeric = (value) =>
    typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value.trim()))
  const title = String(input.title || '').trim(),
    description = String(input.description || '').trim(),
    location = String(input.location || '').trim()
  const starts = activityTime(input.startsAt),
    ends = activityTime(input.endsAt),
    capacity =
      capacityValue === undefined || capacityValue === null || capacityValue === ''
        ? 0
        : Number(capacityValue),
    hours = Number(input.creditHours)
  if (
    !title ||
    title.length > 100 ||
    description.length > 2000 ||
    location.length > 200 ||
    !Number.isFinite(starts) ||
    !Number.isFinite(ends) ||
    ends <= starts ||
    !Number.isInteger(capacity) ||
    (capacity !== 0 && !numeric(capacityValue)) ||
    capacity < 0 ||
    (capacity === 0 &&
      capacityValue !== undefined &&
      capacityValue !== null &&
      capacityValue !== '') ||
    capacity > 100000 ||
    !Number.isFinite(hours) ||
    Math.abs(hours * 100 - Math.round(hours * 100)) > 1e-7 ||
    !numeric(input.creditHours) ||
    input.creditHours === undefined ||
    input.creditHours === null ||
    input.creditHours === '' ||
    hours < 0 ||
    hours > 60000
  )
    fail(400, '请填写活动名称、有效起止时间和学时；人数上限如填写须为正整数')
  return [title, description, location, starts, ends, capacity, hours]
}
// 将数据库字段转换为小程序接口字段。
function dto(a) {
  return {
    id: a.id,
    title: a.title,
    description: a.description,
    location: a.location,
    startsAt: a.starts_at,
    endsAt: a.ends_at,
    capacity: a.capacity === 0 ? null : a.capacity,
    creditHours: a.credit_hours,
    attendanceEnabled: Boolean(a.attendance_enabled),
    status: a.status,
    registeredCount: a.registered_count,
    registered: !!a.registered,
    confirmedAt: a.confirmed_at || null,
    withdrawnAt: a.withdrawn_at || null,
  }
}
function activity(id, user) {
  const a = get(
    `SELECT a.*, (SELECT COUNT(*) FROM registrations r WHERE r.activity_id=a.id AND r.cancelled_at IS NULL) registered_count,
      (SELECT 1 FROM registrations r WHERE r.activity_id=a.id AND r.user_id=? AND r.cancelled_at IS NULL) registered,
      (SELECT confirmed_at FROM registrations r WHERE r.activity_id=a.id AND r.user_id=? AND r.cancelled_at IS NULL) confirmed_at,
      (SELECT cancelled_at FROM registrations r WHERE r.activity_id=a.id AND r.user_id=?) withdrawn_at FROM activities a WHERE a.id=?`,
    user.id,
    user.id,
    user.id,
    id,
  )
  if (!a) fail(404, '活动不存在')
  return a
}
function readYear(url) {
  const value = url.searchParams.get('year')
  const year = value === null ? new Date(Date.now() + 8 * 3600000).getUTCFullYear() : Number(value)
  if (!Number.isInteger(year) || year < 2000 || year > 2100) fail(400, '年份不正确')
  return year
}
function activityList(user, where, args, order, url) {
  const sql = `SELECT a.*,COALESCE(counts.registered_count,0) registered_count,
    CASE WHEN own.cancelled_at IS NULL THEN own.user_id END registered,
    CASE WHEN own.cancelled_at IS NULL THEN own.confirmed_at END confirmed_at,own.cancelled_at withdrawn_at FROM activities a
    LEFT JOIN (SELECT activity_id,COUNT(*) registered_count FROM registrations WHERE cancelled_at IS NULL GROUP BY activity_id) counts ON counts.activity_id=a.id
    LEFT JOIN registrations own ON own.activity_id=a.id AND own.user_id=?
    WHERE ${where} ORDER BY ${order}`
  return mapPage(pageQuery(db, sql, [user.id, ...args], url), dto)
}
function ranking(url, exporting = false) {
  const year = readYear(url)
  const start = Date.parse(year + '-01-01T00:00:00+08:00'),
    end = Date.parse(year + 1 + '-01-01T00:00:00+08:00')
  const sql = `WITH p AS (
    SELECT r.user_id,COUNT(*) events,SUM(r.credited_hours) hours FROM registrations r JOIN activities a ON a.id=r.activity_id
    WHERE r.confirmed_at IS NOT NULL AND r.cancelled_at IS NULL AND a.status='published' AND a.starts_at>=? AND a.starts_at<? GROUP BY r.user_id
  ), e AS (
    SELECT user_id,COUNT(*) events,SUM(credited_hours) hours FROM external_trainings
    WHERE status='approved' AND occurred_on>=? AND occurred_on<? GROUP BY user_id
  ), totals AS (
    SELECT u.id,u.name,u.department,COALESCE(p.events,0)+COALESCE(e.events,0) eventCount,
      ROUND(COALESCE(p.hours,0)+COALESCE(e.hours,0),2) totalHours
    FROM users u LEFT JOIN p ON p.user_id=u.id LEFT JOIN e ON e.user_id=u.id WHERE u.role='counselor'
  ), ranked AS (SELECT *,RANK() OVER(ORDER BY totalHours DESC) rank FROM totals)
  SELECT * FROM ranked ORDER BY totalHours DESC,id`
  const result = pageQuery(db, sql, [start, end, year + '-01-01', year + 1 + '-01-01'], url, {
    exporting,
  })
  return { year, ...(Array.isArray(result) ? { rows: result } : result) }
}
function withExternalCounts(rows) {
  if (!rows.length) return rows
  const ids = rows.map((row) => row.id)
  const counts = new Map(
    all(
      "SELECT user_id,COUNT(*) submitted,SUM(CASE WHEN status='approved' THEN 1 ELSE 0 END) approved FROM external_trainings WHERE user_id IN (" +
        ids.map(() => '?').join(',') +
        ') GROUP BY user_id',
      ...ids,
    ).map((row) => [row.user_id, row]),
  )
  return rows.map((row) => ({
    ...row,
    externalSubmittedCount: counts.get(row.id)?.submitted || 0,
    externalApprovedCount: counts.get(row.id)?.approved || 0,
  }))
}

// HTTP 入口：解析请求，再按路径和方法交给对应业务模块处理。
const server = http.createServer(async (req, res) => {
  try {
    let url
    try {
      url = new URL(req.url, 'http://localhost')
      decodeURI(url.pathname)
    } catch {
      fail(400, '请求地址格式错误')
    }
    const path = url.pathname,
      method = req.method
    if (path === '/health' && method === 'GET') return send(res, 200, { ok: true })
    if (path === '/api/auth/login' && method === 'POST') {
      const input = await body(req)
      return send(res, 200, await authentication.login(input, clientIp(req)))
    }
    if (path === '/api/auth/password' && method === 'POST') {
      const user = requireUser(req)
      const input = await body(req)
      const result = await authentication.changePassword(user, input, clientIp(req), () =>
        requireUser(req),
      )
      return send(res, 200, result)
    }
    if (path.startsWith('/api/auth/')) fail(404, '接口不存在')
    const u = requireUser(req)
    if (!['/api/me', '/api/logout'].includes(path) && authentication.mustChange(u.id))
      return send(res, 403, { error: '请先修改初始密码', code: 'PASSWORD_CHANGE_REQUIRED' })
    if (
      method === 'GET' &&
      [
        '/api/my/exports/annual',
        '/api/admin/exports/people',
        '/api/admin/exports/ranking',
        '/api/admin/exports/statistics',
        '/api/admin/exports/work-records',
      ].includes(path)
    ) {
      if (path.startsWith('/api/admin/')) admin(u)
      assertExportAvailable()
    }
    if (path === '/api/admin/statistics' && method === 'GET') {
      admin(u)
      return send(res, 200, statistics.summary(url))
    }
    if (path === '/api/admin/statistics/records' && method === 'GET') {
      admin(u)
      return send(res, 200, statistics.records(url))
    }
    if (path === '/api/admin/exports/statistics' && method === 'GET') {
      admin(u)
      const report = statistics.exportSheets(url)
      return await sendWorkbook(res, report.filename, report.sheets)
    }
    if (path === '/api/admin/exports/work-records' && method === 'GET') {
      admin(u)
      return await sendWorkbook(res, '日常工作记录.xlsx', [workRecords.exportSheet(u)])
    }
    if (path === '/api/notifications' && method === 'GET')
      return send(res, 200, notifications.list(u, url))
    if (path === '/api/work-records' && method === 'GET')
      return send(res, 200, workRecords.list(u, url))
    if (path === '/api/work-records' && method === 'POST') {
      const input = await body(req)
      return send(res, 201, write(req, false, (user) => workRecords.create(input, user)))
    }
    if (path === '/api/notifications/unread-count' && method === 'GET')
      return send(res, 200, { unreadCount: notifications.unreadCount(u) })
    if (path === '/api/notifications/read-all' && method === 'POST') {
      await body(req)
      return send(
        res,
        200,
        write(req, false, (user) => notifications.readAll(user)),
      )
    }
    const notificationMatch = path.match(/^\/api\/notifications\/([1-9]\d*)\/read$/)
    if (notificationMatch && method === 'POST') {
      await body(req)
      return send(
        res,
        200,
        write(req, false, (user) => notifications.read(user, notificationMatch[1])),
      )
    }
    if (path === '/api/proofs' && method === 'POST')
      return send(res, 201, await evidence.upload(req, u, () => authorizeMutation(req)))
    if (path === '/api/work-proofs' && method === 'POST')
      return send(res, 201, await evidence.upload(req, u, () => authorizeMutation(req), 'work'))
    const proofMatch = path.match(/^\/api\/(proofs|work-proofs)\/([a-f0-9]{48})$/)
    if (proofMatch && method === 'GET') {
      const file = await evidence.download(proofMatch[2], u, () => authorizeMutation(req), proofMatch[1] === 'work-proofs' ? 'work' : 'training')
      res.once('finish', file.release)
      res.once('close', file.release)
      if (res.destroyed) {
        file.release()
        return
      }
      res.writeHead(200, {
        'Content-Type': file.mimeType,
        'Content-Length': file.buffer.length,
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.name),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      return res.end(file.buffer)
    }
    const externalMatch = path.match(/^\/api\/my\/external-trainings(?:\/(\d+))?$/)
    if (externalMatch) {
      const id = externalMatch[1] ? Number(externalMatch[1]) : null
      if (id !== null && (!Number.isSafeInteger(id) || id <= 0)) fail(400, '记录编号无效')
      if (method === 'GET' && id) return send(res, 200, evidence.getExternal(id, u))
      if ((method === 'POST' && !id) || (method === 'PUT' && id))
        return send(
          res,
          method === 'POST' ? 201 : 200,
          evidence.submitExternal(id, await body(req), u, () => authorizeMutation(req)),
        )
      fail(404, '接口不存在')
    }
    if (path === '/api/admin/external-trainings' && method === 'GET') {
      admin(u)
      return send(res, 200, evidence.adminList(url))
    }
    if (path === '/api/admin/reviews' && method === 'GET') {
      admin(u)
      return send(res, 200, evidence.combinedReviews(url))
    }
    const externalReviewMatch = path.match(/^\/api\/admin\/external-trainings\/(\d+)\/review$/)
    if (externalReviewMatch && method === 'POST') {
      admin(u)
      return send(
        res,
        200,
        evidence.review(Number(externalReviewMatch[1]), await body(req), u, () =>
          authorizeMutation(req, true),
        ),
      )
    }
    const attendanceMatch = path.match(
      /^\/api\/(admin\/)?activities\/(\d+)\/attendance(?:\/(in|out))?$/,
    )
    if (attendanceMatch) {
      const [, management, activityId, phase] = attendanceMatch,
        id = Number(activityId)
      if (!Number.isSafeInteger(id) || id <= 0) fail(400, '活动编号无效')
      if (management) {
        admin(u)
        if (method === 'GET' && !phase) return send(res, 200, attendance.report(id, url))
        if (method === 'POST' && phase) {
          const input = await body(req)
          return send(
            res,
            200,
            await attendance.open(id, phase, input, u, () => authorizeMutation(req, true)),
          )
        }
        if (method === 'DELETE' && phase)
          return send(
            res,
            200,
            attendance.close(id, phase, () => authorizeMutation(req, true)),
          )
      } else {
        if (method === 'GET' && !phase) return send(res, 200, attendance.state(id, u))
        if (method === 'POST' && phase)
          return send(
            res,
            200,
            attendance.record(id, phase, await body(req), u, () => authorizeMutation(req)),
          )
      }
      fail(404, '接口不存在')
    }
    if (path === '/api/my/records' && method === 'GET') {
      return send(res, 200, personalRecords(db, u.id, { url }))
    }
    if (['/api/my/annual', '/api/my/exports/annual'].includes(path) && method === 'GET') {
      const year = readYear(url)
      const report = personalAnnual(db, u.id, year, {
        url,
        exporting: path === '/api/my/exports/annual',
      })
      if (path === '/api/my/annual') return send(res, 200, report)
      return await sendWorkbook(res, year + '-我的年度学时.xlsx', [
        {
          name: '年度汇总',
          columns: [
            { header: '年份', key: 'year', width: 12 },
            { header: '工号', key: 'id', width: 20 },
            { header: '姓名', key: 'name', width: 18 },
            { header: '学院 / 部门', key: 'department', width: 28 },
            { header: '活动数（含自行提交和取消）', key: 'activityCount', width: 26 },
            { header: '审核通过数', key: 'approvedCount', width: 18 },
            { header: '待确认 / 待审核数', key: 'pendingCount', width: 26 },
            { header: '驳回数', key: 'rejectedCount', width: 12 },
            { header: '取消数', key: 'cancelledCount', width: 12 },
            { header: '认定学时', key: 'totalHours', width: 24 },
          ],
          rows: [{ ...report, id: u.id, name: u.name, department: u.department }],
        },
        {
          name: '我的活动记录',
          columns: [
            { header: '活动名称', key: 'title', width: 36 },
            {
              header: '活动时间（北京时间）',
              key: 'activityDate',
              width: 28,
              style: { numFmt: 'yyyy-mm-dd hh:mm' },
            },
            { header: '地点', key: 'location', width: 28 },
            { header: '活动学时', key: 'creditHours', width: 24 },
            { header: '认定学时', key: 'recognizedHours', width: 24 },
            { header: '审核情况', key: 'reviewLabel', width: 20 },
            { header: '培训经历', key: 'experience', width: 50 },
            { header: '审核意见', key: 'reviewNote', width: 40 },
            {
              header: '确认参加时间（北京时间）',
              key: 'confirmationDate',
              width: 30,
              style: { numFmt: 'yyyy-mm-dd hh:mm' },
            },
          ],
          rows: report.records.map((r) => ({
            ...r,
            location: r.location || '地点待定',
            activityDate: new Date(r.startsAt + 8 * 3600000),
            confirmationDate: r.confirmedAt ? new Date(r.confirmedAt + 8 * 3600000) : null,
          })),
        },
      ])
    }
    if (path === '/api/me' && method === 'GET')
      return send(res, 200, u.role === 'admin'
        ? { ...u, workScope: isSchoolWorkAdmin(db, u) ? 'school' : 'department' }
        : u)
    if (path === '/api/logout' && method === 'POST') {
      write(req, false, () =>
        run('DELETE FROM sessions WHERE token_hash=?', hash(req.headers.authorization.slice(7))),
      )
      return send(res, 200, { ok: true })
    }
    if (path === '/api/admin/users' && method === 'GET') {
      admin(u)
      const q = String(url.searchParams.get('q') || '')
        .trim()
        .slice(0, 100)
      return send(
        res,
        200,
        pageQuery(
          db,
          "SELECT id,name,department,enabled FROM users WHERE role='counselor' AND (instr(id,?)>0 OR instr(name,?)>0 OR instr(department,?)>0) ORDER BY enabled DESC,department,name,id",
          [q, q, q],
          url,
        ),
      )
    }
    if (path === '/api/admin/users' && method === 'POST') {
      admin(u)
      const b = await body(req)
      if (b.initialPassword !== undefined || process.env.NODE_ENV === 'production') {
        await importRoster(db, [{ ...b, role: 'counselor' }], {
          authorize: () => authorizeMutation(req, true),
        })
        return send(res, 201, {
          id: b.id,
          name: b.name,
          department: b.department,
          enabled: 1,
        })
      }
      const id = String(b.id || '').trim(),
        name = String(b.name || '').trim(),
        department = String(b.department || '').trim()
      if (
        !/^[a-zA-Z0-9_-]{1,40}$/.test(id) ||
        !name ||
        name.length > 50 ||
        !department ||
        department.length > 100
      )
        fail(400, '请填写有效工号、姓名和部门')
      write(req, true, () => {
        if (get('SELECT id FROM users WHERE id=?', id))
          fail(409, '该工号已存在或已保留')
        run(
          "INSERT INTO users(id,name,department,role) VALUES(?,?,?,'counselor')",
          id,
          name,
          department,
        )
      })
      return send(res, 201, { id, name, department, enabled: 1 })
    }
    if (path === '/api/admin/users/import' && method === 'POST') {
      admin(u)
      const b = await body(req)
      if (!Array.isArray(b.rows) || b.rows.length > 50) fail(400, '每批最多导入 50 人')
      return send(
        res,
        201,
        await importRoster(db, b.rows, { authorize: () => authorizeMutation(req, true) }),
      )
    }
    const resetMatch = path.match(/^\/api\/admin\/users\/([a-zA-Z0-9_-]{1,40})\/password$/)
    if (resetMatch && method === 'POST') {
      const authorize = () => {
        authorizeMutation(req, true)
        if (!get("SELECT id FROM users WHERE id=? AND role='counselor'", resetMatch[1]))
          fail(404, '辅导员不存在')
      }
      authorize()
      const b = await body(req)
      return send(res, 200, await resetPassword(db, resetMatch[1], b.initialPassword, authorize))
    }
    const userMatch = path.match(/^\/api\/admin\/users\/([a-zA-Z0-9_-]{1,40})$/)
    if (userMatch && method === 'PUT') {
      admin(u)
      const b = await body(req),
        id = userMatch[1],
        name = String(b.name || '').trim(),
        department = String(b.department || '').trim()
      if (
        !name ||
        name.length > 50 ||
        !department ||
        department.length > 100 ||
        (b.enabled !== undefined && ![0, 1].includes(b.enabled))
      )
        fail(400, '请填写有效姓名、部门和状态')
      const result = write(req, true, () => {
        const existing = get("SELECT id,enabled FROM users WHERE id=? AND role='counselor'", id)
        if (!existing) fail(404, '辅导员不存在')
        const enabled = b.enabled === undefined ? existing.enabled : b.enabled
        run(
          'UPDATE users SET name=?,department=?,enabled=? WHERE id=?',
          name,
          department,
          enabled,
          id,
        )
        if (!enabled) run('DELETE FROM sessions WHERE user_id=?', id)
        return { id, name, department, enabled }
      })
      return send(res, 200, result)
    }
    if (path === '/api/experiences' && method === 'GET')
      return send(
        res,
        200,
        pageQuery(
          db,
          'SELECT id,activity_id activityId,title,description,status,credit_hours creditHours,review_note reviewNote FROM experiences WHERE user_id=? AND activity_id IS NOT NULL ORDER BY created_at DESC,id DESC',
          [u.id],
          url,
        ),
      )
    if (path === '/api/admin/experiences' && method === 'GET') {
      admin(u)
      const status = url.searchParams.get('status')
      if (status && !['pending', 'approved', 'rejected'].includes(status)) fail(400, '审核状态无效')
      const result = pageQuery(
        db,
        'SELECT e.id,e.activity_id activityId,e.title,e.description,e.status,e.credit_hours creditHours,e.review_note reviewNote,u.name,u.department,u.id userId FROM experiences e JOIN users u ON e.user_id=u.id WHERE e.activity_id IS NOT NULL' +
          (status ? ' AND e.status=?' : '') +
          " ORDER BY CASE WHEN e.status='pending' THEN 0 ELSE 1 END,e.created_at DESC,e.id DESC",
        status ? [status] : [],
        url,
      )
      return send(
        res,
        200,
        mapPage(result, (record) => ({
          ...record,
          proofs: proofList(db, 'experience_id', record.id),
        })),
      )
    }
    const reviewMatch = path.match(/^\/api\/admin\/experiences\/(\d+)\/review$/)
    if (reviewMatch && method === 'POST') {
      admin(u)
      const b = await body(req),
        status = String(b.status || ''),
        note = String(b.note || '').trim()
      if (
        !['approved', 'rejected'].includes(status) ||
        note.length > 500 ||
        (status === 'rejected' && !note)
      )
        fail(400, '请填写有效的审核结果或驳回原因')
      db.exec('BEGIN IMMEDIATE')
      try {
        authorizeMutation(req, true)
        const exp = get(
          'SELECT * FROM experiences WHERE id=? AND activity_id IS NOT NULL',
          Number(reviewMatch[1]),
        )
        if (!exp || exp.status !== 'pending') fail(409, '记录不存在或已审核')
        const a = activity(exp.activity_id, { id: exp.user_id })
        if (status === 'approved') {
          if (a.status !== 'published' || !a.registered) fail(409, '活动已取消或报名不存在')
          if (a.starts_at > Date.now()) fail(409, '活动尚未开始，不能确认参加')
          evidence.preventDuplicateCredit(a, exp.user_id)
          run(
            'UPDATE registrations SET confirmed_at=COALESCE(confirmed_at,?),confirmed_by=COALESCE(confirmed_by,?),credited_hours=CASE WHEN confirmed_at IS NULL THEN ? ELSE credited_hours END WHERE activity_id=? AND user_id=? AND cancelled_at IS NULL',
            Date.now(),
            u.id,
            a.credit_hours,
            a.id,
            exp.user_id,
          )
        }
        run(
          'UPDATE experiences SET status=?,credit_hours=?,review_note=?,reviewed_by=?,reviewed_at=? WHERE id=?',
          status,
          status === 'approved' ? a.credit_hours : 0,
          note,
          u.id,
          Date.now(),
          exp.id,
        )
        db.exec('COMMIT')
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
      return send(res, 200, { ok: true })
    }
    if (path === '/api/activities' && method === 'GET') {
      const yearText = url.searchParams.get('year')
      let yearFilter = ''
      const args = []
      if (yearText !== null) {
        const year = Number(yearText)
        if (!Number.isInteger(year) || year < 2000 || year > 2100) fail(400, '年份不正确')
        yearFilter = ' AND a.starts_at>=? AND a.starts_at<?'
        args.push(
          Date.parse(year + '-01-01T00:00:00+08:00'),
          Date.parse(year + 1 + '-01-01T00:00:00+08:00'),
        )
      }
      return send(
        res,
        200,
        activityList(
          u,
          "a.status='published'" + yearFilter,
          [...args, Date.now()],
          'CASE WHEN a.ends_at>? THEN 0 ELSE 1 END,a.starts_at DESC,a.id DESC',
          url,
        ),
      )
    }
    if (path === '/api/records' && method === 'GET') {
      const rows = pageQuery(
        db,
        'SELECT activity_id FROM registrations WHERE user_id=? ORDER BY registered_at DESC,activity_id DESC',
        [u.id],
        url,
      )
      return send(
        res,
        200,
        mapPage(rows, (row) => dto(activity(row.activity_id, u))),
      )
    }
    if (path === '/api/admin/ranking' && method === 'GET') {
      admin(u)
      return send(res, 200, ranking(url))
    }
    if (path === '/api/admin/review-count' && method === 'GET') {
      admin(u)
      return send(
        res,
        200,
        get(
          "SELECT (SELECT COUNT(*) FROM experiences WHERE activity_id IS NOT NULL AND status='pending') + (SELECT COUNT(*) FROM external_trainings WHERE status='pending') pendingCount",
        ),
      )
    }
    if (path === '/api/admin/exports/ranking' && method === 'GET') {
      admin(u)
      const report = ranking(url, true)
      return await sendWorkbook(res, report.year + '-年度学时排名.xlsx', [
        {
          name: report.year + '年度学时排名',
          columns: [
            { header: '排名', key: 'rank', width: 10 },
            { header: '工号', key: 'id', width: 20 },
            { header: '姓名', key: 'name', width: 18 },
            { header: '学院 / 部门', key: 'department', width: 28 },
            { header: '认定活动次数', key: 'eventCount', width: 20 },
            { header: '累计学时', key: 'totalHours', width: 24 },
          ],
          rows: report.rows,
        },
      ])
    }
    if (path === '/api/admin/exports/people' && method === 'GET') {
      admin(u)
      const userId = url.searchParams.get('id')
      if (
        userId &&
        (!/^[a-zA-Z0-9_-]{1,40}$/.test(userId) ||
          !get("SELECT id FROM users WHERE id=? AND role='counselor'", userId))
      )
        fail(404, '辅导员不存在')
      const year = url.searchParams.has('year') ? readYear(url) : null
      const q = String(url.searchParams.get('q') || '')
        .trim()
        .slice(0, 100)
      const detailFilters = [],
        detailArgs = [],
        externalFilters = [],
        externalArgs = []
      if (userId) {
        detailFilters.push('u.id=?')
        detailArgs.push(userId)
        externalFilters.push('u.id=?')
        externalArgs.push(userId)
      }
      if (q) {
        const search =
          '(instr(lower(u.id),lower(?))>0 OR instr(lower(u.name),lower(?))>0 OR instr(lower(u.department),lower(?))>0)'
        detailFilters.push(search)
        detailArgs.push(q, q, q)
        externalFilters.push(search)
        externalArgs.push(q, q, q)
      }
      if (year) {
        detailFilters.push('a.starts_at>=? AND a.starts_at<?')
        detailArgs.push(
          Date.parse(year + '-01-01T00:00:00+08:00'),
          Date.parse(year + 1 + '-01-01T00:00:00+08:00'),
        )
        externalFilters.push('e.occurred_on>=? AND e.occurred_on<?')
        externalArgs.push(year + '-01-01', year + 1 + '-01-01')
      }
      const details = boundedRows(
        db,
        "SELECT u.id,u.name,u.department,a.title,a.starts_at startsAt,a.location,a.status,r.registered_at registeredAt,r.confirmed_at confirmedAt,r.cancelled_at withdrawnAt,r.credited_hours creditedHours FROM registrations r JOIN users u ON u.id=r.user_id JOIN activities a ON a.id=r.activity_id WHERE u.role='counselor'" +
          (detailFilters.length ? ' AND ' + detailFilters.join(' AND ') : '') +
          ' ORDER BY u.department,u.id,a.starts_at,a.id',
        detailArgs,
        10000,
        true,
      )
      const externalRows = boundedRows(
        db,
        "SELECT u.id,u.name,u.department,e.title,e.organizer,e.occurred_on occurredOn,e.requested_hours requestedHours,e.credited_hours creditHours,e.status,e.review_note reviewNote FROM external_trainings e JOIN users u ON u.id=e.user_id WHERE u.role='counselor'" +
          (externalFilters.length ? ' AND ' + externalFilters.join(' AND ') : '') +
          ' ORDER BY e.occurred_on DESC,e.id DESC',
        externalArgs,
        10000,
        true,
      )
      const userFilters = [],
        userArgs = []
      if (userId) {
        userFilters.push('id=?')
        userArgs.push(userId)
      }
      if (q) {
        userFilters.push(
          '(instr(lower(id),lower(?))>0 OR instr(lower(name),lower(?))>0 OR instr(lower(department),lower(?))>0)',
        )
        userArgs.push(q, q, q)
      }
      const users = boundedRows(
        db,
        "SELECT id,name,department FROM users WHERE role='counselor'" +
          (userFilters.length ? ' AND ' + userFilters.join(' AND ') : '') +
          ' ORDER BY department,name,id',
        userArgs,
        10000,
        true,
      )
      const byUser = new Map(
        users.map((row) => [
          row.id,
          {
            ...row,
            registeredCount: 0,
            confirmedCount: 0,
            historicalRegisteredCount: 0,
            withdrawnCount: 0,
            externalSubmittedCount: 0,
            externalApprovedCount: 0,
          },
        ]),
      )
      for (const row of details) {
        const target = byUser.get(row.id)
        target.historicalRegisteredCount++
        if (row.withdrawnAt) target.withdrawnCount++
        else {
          target.registeredCount++
          if (row.confirmedAt) target.confirmedCount++
        }
      }
      for (const row of externalRows) {
        const target = byUser.get(row.id)
        target.externalSubmittedCount++
        if (row.status === 'approved') target.externalApprovedCount++
      }
      const summary = [...byUser.values()]
      const formatTime = (value) => (value ? new Date(value + 8 * 3600000) : null)
      return await sendWorkbook(res, '人员报名情况.xlsx', [
        {
          name: '人员汇总',
          columns: [
            { header: '工号', key: 'id', width: 20 },
            { header: '姓名', key: 'name', width: 18 },
            { header: '学院 / 部门', key: 'department', width: 28 },
            {
              header: '未取消报名活动数（含取消活动）',
              key: 'registeredCount',
              width: 28,
            },
            { header: '已确认次数（含取消活动）', key: 'confirmedCount', width: 30 },
            { header: '历史报名活动数', key: 'historicalRegisteredCount', width: 22 },
            { header: '取消报名活动数', key: 'withdrawnCount', width: 22 },
            { header: '自行提交次数', key: 'externalSubmittedCount', width: 20 },
            { header: '自行提交通过次数', key: 'externalApprovedCount', width: 22 },
          ],
          rows: summary,
        },
        {
          name: '报名明细',
          columns: [
            { header: '工号', key: 'id', width: 20 },
            { header: '姓名', key: 'name', width: 18 },
            { header: '学院 / 部门', key: 'department', width: 28 },
            { header: '活动名称', key: 'title', width: 36 },
            {
              header: '活动时间（北京时间）',
              key: 'startsText',
              width: 28,
              style: { numFmt: 'yyyy-mm-dd hh:mm' },
            },
            { header: '地点', key: 'location', width: 28 },
            {
              header: '报名时间（北京时间）',
              key: 'registeredText',
              width: 28,
              style: { numFmt: 'yyyy-mm-dd hh:mm' },
            },
            { header: '参加状态', key: 'state', width: 20 },
            { header: '计入学时', key: 'hours', width: 24 },
          ],
          rows: details.map((r) => ({
            ...r,
            startsText: formatTime(r.startsAt),
            registeredText: formatTime(r.registeredAt),
            state:
              r.status === 'cancelled'
                ? '活动已取消'
                : r.withdrawnAt
                  ? '已取消报名'
                  : r.confirmedAt
                    ? '已确认参加'
                    : '待确认参加',
            hours:
              r.status === 'published' && r.confirmedAt && !r.withdrawnAt ? r.creditedHours : 0,
          })),
        },
        ...(externalRows.length
          ? [
              {
                name: '自行提交活动',
                columns: [
                  { header: '工号', key: 'id', width: 20 },
                  { header: '姓名', key: 'name', width: 18 },
                  { header: '学院 / 部门', key: 'department', width: 28 },
                  { header: '活动名称', key: 'title', width: 36 },
                  { header: '主办方', key: 'organizer', width: 28 },
                  { header: '参加日期', key: 'occurredOn', width: 18 },
                  { header: '申请学时', key: 'requestedHours', width: 16 },
                  { header: '认定学时', key: 'creditHours', width: 16 },
                  { header: '审核状态', key: 'status', width: 18 },
                  { header: '审核意见', key: 'reviewNote', width: 40 },
                ],
                rows: externalRows.map((row) => ({
                  ...row,
                  status: {
                    pending: '待审核',
                    approved: '已通过',
                    rejected: '已驳回',
                  }[row.status],
                })),
              },
            ]
          : []),
      ])
    }
    if (path === '/api/admin/people' && method === 'GET') {
      admin(u)
      const q = String(url.searchParams.get('q') || '')
        .trim()
        .slice(0, 100)
      const result = pageQuery(
        db,
        "SELECT u.id,u.name,u.department,SUM(CASE WHEN r.activity_id IS NOT NULL AND r.cancelled_at IS NULL THEN 1 ELSE 0 END) registeredCount,SUM(CASE WHEN r.confirmed_at IS NOT NULL AND r.cancelled_at IS NULL THEN 1 ELSE 0 END) confirmedCount,COUNT(r.activity_id) historicalRegisteredCount,SUM(CASE WHEN r.cancelled_at IS NOT NULL THEN 1 ELSE 0 END) withdrawnCount FROM users u LEFT JOIN registrations r ON r.user_id=u.id WHERE u.role='counselor' AND (instr(lower(u.id),lower(?))>0 OR instr(lower(u.name),lower(?))>0 OR instr(lower(u.department),lower(?))>0) GROUP BY u.id ORDER BY u.department,u.name,u.id",
        [q, q, q],
        url,
      )
      const rows = withExternalCounts(Array.isArray(result) ? result : result.rows)
      return send(res, 200, Array.isArray(result) ? rows : { ...result, rows })
    }
    if (path === '/api/admin/person-records' && method === 'GET') {
      admin(u)
      const userId = url.searchParams.get('id')
      if (!userId || !get('SELECT id FROM users WHERE id=?', userId)) fail(404, '人员不存在')
      return send(res, 200, personalRecords(db, userId, { url }))
    }
    if (path === '/api/admin/activities' && method === 'GET') {
      admin(u)
      return send(res, 200, activityList(u, '1=1', [], 'a.created_at DESC,a.id DESC', url))
    }
    if (path === '/api/admin/activities' && method === 'POST') {
      admin(u)
      const input = await body(req)
      const v = activityInput(input)
      const result = write(req, true, (actor) => {
        const r = run(
          'INSERT INTO activities(title,description,location,starts_at,ends_at,capacity,credit_hours,created_at,attendance_enabled) VALUES(?,?,?,?,?,?,?,?,?)',
          ...v,
          Date.now(),
          input.attendanceEnabled ? 1 : 0,
        )
        return dto(activity(Number(r.lastInsertRowid), actor))
      })
      return send(res, 201, result)
    }
    const deleteActivityMatch = path.match(/^\/api\/admin\/activities\/(\d+)\/delete$/)
    if (deleteActivityMatch && method === 'POST') {
      const id = Number(deleteActivityMatch[1])
      write(req, true, (actor) => {
        activity(id, actor)
        if (get('SELECT 1 FROM registrations WHERE activity_id=? LIMIT 1', id) ||
            get('SELECT 1 FROM attendance_records WHERE activity_id=? LIMIT 1', id) ||
            get('SELECT 1 FROM experiences WHERE activity_id=? LIMIT 1', id))
          fail(409, '活动已有报名或参加记录，不能删除；可以取消活动以保留记录')
        run('DELETE FROM attendance_sessions WHERE activity_id=?', id)
        run("DELETE FROM notifications WHERE target_type='activity' AND target_id=?", String(id))
        run('DELETE FROM activities WHERE id=?', id)
      })
      return send(res, 200, { ok: true })
    }
    let m = path.match(/^\/api\/activities\/(\d+)$/)
    if (m && method === 'GET') {
      const a = activity(Number(m[1]), u)
      if (a.status !== 'published' && !a.registered && !a.withdrawn_at && u.role !== 'admin')
        fail(404, '活动不存在')
      return send(res, 200, dto(a))
    }
    m = path.match(/^\/api\/activities\/(\d+)\/register$/)
    if (m && method === 'POST') {
      const id = Number(m[1])
      registration.register(id, u.id, () => authorizeMutation(req))
      return send(res, 200, dto(activity(id, u)))
    }
    if (m && method === 'DELETE') {
      const id = Number(m[1])
      registration.cancel(id, u.id, () => authorizeMutation(req))
      return send(res, 200, dto(activity(id, u)))
    }
    m = path.match(/^\/api\/admin\/activities\/(\d+)$/)
    if (m && method === 'PUT') {
      admin(u)
      const input = await body(req)
      const id = Number(m[1]),
        v = activityInput(input)
      const result = write(req, true, (actor) => {
        const a = activity(id, actor)
        if (a.status !== 'published') fail(409, '已取消的活动不能修改')
        if (v[5] > 0 && v[5] < a.registered_count) fail(409, '人数上限不能少于已报名人数')
        if (
          get(
            'SELECT 1 AS found FROM registrations WHERE activity_id=? AND confirmed_at IS NOT NULL LIMIT 1',
            id,
          ) &&
          (v[6] !== a.credit_hours || v[3] !== a.starts_at)
        )
          fail(409, '已有参加确认，不能更改开始时间或学时')
        if (
          v[3] !== a.starts_at &&
          get('SELECT 1 FROM attendance_records WHERE activity_id=? LIMIT 1', id)
        )
          fail(409, '已有签到记录，不能更改开始时间')
        if (v[0] !== a.title || v[3] !== a.starts_at) {
          const date = new Date(v[3] + 8 * 3600000).toISOString().slice(0, 10)
          if (
            get(
              `SELECT 1 FROM registrations r JOIN external_trainings e ON e.user_id=r.user_id
            WHERE r.activity_id=? AND r.confirmed_at IS NOT NULL AND r.cancelled_at IS NULL
              AND e.title=? AND e.occurred_on=? AND e.status='approved' LIMIT 1`,
              id,
              v[0],
              date,
            )
          )
            fail(409, '修改后与已通过的自行提交活动重复，不能重复认定学时')
        }
        if (v[3] !== a.starts_at || v[4] !== a.ends_at || v[2] !== a.location || input.attendanceEnabled === false)
          run(
            'UPDATE attendance_sessions SET closes_at=MIN(closes_at,?) WHERE activity_id=?',
            Date.now(),
            id,
          )
        run(
          'UPDATE activities SET title=?,description=?,location=?,starts_at=?,ends_at=?,capacity=?,credit_hours=?,attendance_enabled=? WHERE id=?',
          ...v,
          input.attendanceEnabled === undefined ? a.attendance_enabled : Number(input.attendanceEnabled),
          id,
        )
        return dto(activity(id, actor))
      })
      return send(res, 200, result)
    }
    if (m && method === 'DELETE') {
      admin(u)
      const id = Number(m[1])
      activity(id, u)
      db.exec('BEGIN IMMEDIATE')
      try {
        authorizeMutation(req, true)
        activity(id, u)
        run("UPDATE activities SET status='cancelled' WHERE id=?", id)
        run(
          "UPDATE experiences SET status='rejected',credit_hours=0,review_note='活动已取消',reviewed_by=?,reviewed_at=? WHERE activity_id=? AND status='pending'",
          u.id,
          Date.now(),
          id,
        )
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      return send(res, 200, { ok: true })
    }
    m = path.match(/^\/api\/admin\/activities\/(\d+)\/attendees$/)
    if (m && method === 'GET') {
      admin(u)
      activity(Number(m[1]), u)
      return send(
        res,
        200,
        pageQuery(
          db,
          'SELECT u.id,u.name,u.department,r.registered_at registeredAt,r.confirmed_at confirmedAt FROM registrations r JOIN users u ON r.user_id=u.id WHERE r.activity_id=? AND r.cancelled_at IS NULL ORDER BY r.registered_at,u.id',
          [Number(m[1])],
          url,
        ),
      )
    }
    m = path.match(/^\/api\/admin\/activities\/(\d+)\/confirm$/)
    if (m && method === 'POST') {
      admin(u)
      const id = Number(m[1]),
        b = await body(req)
      db.exec('BEGIN IMMEDIATE')
      try {
        authorizeMutation(req, true)
        const a = activity(id, u)
        if (a.status !== 'published' || a.starts_at > Date.now()) fail(409, '活动已取消或尚未开始')
        evidence.preventDuplicateCredit(a, String(b.userId || ''))
        const result = run(
          'UPDATE registrations SET confirmed_at=?,confirmed_by=?,credited_hours=? WHERE activity_id=? AND user_id=? AND confirmed_at IS NULL AND cancelled_at IS NULL',
          Date.now(),
          u.id,
          a.credit_hours,
          id,
          String(b.userId || ''),
        )
        if (!result.changes) fail(409, '未报名或已确认参加')
        run(
          "UPDATE experiences SET status='approved',credit_hours=?,reviewed_by=?,reviewed_at=?,review_note=CASE WHEN review_note='' THEN '管理员已确认参加' ELSE review_note END WHERE activity_id=? AND user_id=? AND status='pending'",
          a.credit_hours,
          u.id,
          Date.now(),
          id,
          String(b.userId || ''),
        )
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      return send(res, 200, { ok: true })
    }
    fail(404, '接口不存在')
  } catch (e) {
    if (!e.status) console.error(e)
    if (e.status === 413) {
      // 无需等待客户端发送完请求体；响应发出后由 HTTP 层关闭连接。
      res.shouldKeepAlive = false
      res.setHeader('Connection', 'close')
    }
    if (!res.headersSent && !res.destroyed)
      send(res, e.status || 500, { error: e.status ? e.message : '服务器内部错误' })
  }
})
if (require.main === module) {
  const host = process.env.HOST || '127.0.0.1'
  server.listen(
    {
      port: Number(process.env.PORT || 3000),
      host,
      backlog: Number(process.env.LISTEN_BACKLOG || 2048),
    },
    () => console.log(`Listening on ${host}:${server.address().port}`),
  )
}
server.requestTimeout = 15000
server.headersTimeout = 10000
module.exports = { server, db }
