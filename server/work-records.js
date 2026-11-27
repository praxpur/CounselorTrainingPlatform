const { pageQuery, boundedRows, EXPORT_LIMIT } = require('./pagination')
const { ensureWorkAccessSchema, isSchoolWorkAdmin } = require('./work-access')

const kindLabels = { dormitory: '查宿', room: '查寝', class: '查课' }
const locationSourceLabels = { location: '定位', manual: '手填' }

function fail(status, message) {
  throw Object.assign(new Error(message), { status })
}

function createWorkRecords(db) {
  ensureWorkAccessSchema(db)
  db.exec(`CREATE TABLE IF NOT EXISTS work_records (
    id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
    request_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('dormitory','room','class')),
    occurred_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
    location TEXT NOT NULL, location_source TEXT NOT NULL, description TEXT NOT NULL,
    department TEXT NOT NULL,
    UNIQUE(user_id, request_id)
  );
  CREATE INDEX IF NOT EXISTS work_records_user ON work_records(user_id, occurred_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS work_records_kind ON work_records(kind, occurred_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS work_records_time ON work_records(occurred_at DESC, id DESC);`)
  if (!db.prepare('PRAGMA table_info(work_records)').all().some((column) => column.name === 'department')) {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (!db.prepare('PRAGMA table_info(work_records)').all().some((column) => column.name === 'department')) {
        db.exec(`ALTER TABLE work_records ADD COLUMN department TEXT;
          UPDATE work_records SET department=(SELECT department FROM users WHERE id=work_records.user_id);`)
        if (db.prepare('SELECT 1 FROM work_records WHERE department IS NULL LIMIT 1').get())
          throw new Error('存在找不到提交人的工作记录，无法补齐学院')
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS work_records_department ON work_records(department,occurred_at DESC,id DESC)')
  db.exec('BEGIN IMMEDIATE')
  try {
    const columns = db.prepare('PRAGMA table_info(proof_files)').all()
    if (!columns.some((column) => column.name === 'work_record_id'))
      db.exec('ALTER TABLE proof_files ADD COLUMN work_record_id INTEGER REFERENCES work_records(id)')
    if (!columns.some((column) => column.name === 'purpose'))
      db.exec("ALTER TABLE proof_files ADD COLUMN purpose TEXT NOT NULL DEFAULT 'training'")
    db.exec(`UPDATE proof_files SET purpose='work',ever_submitted=1
      WHERE work_record_id IS NOT NULL AND (purpose<>'work' OR ever_submitted=0)`)
    db.exec('CREATE INDEX IF NOT EXISTS proof_work_record ON proof_files(work_record_id)')
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  function files(id) {
    return db.prepare(`SELECT id,name,mime_type mimeType,bytes size FROM proof_files
      WHERE work_record_id=? ORDER BY created_at,id`).all(id)
  }
  return {
    create(input, user) {
      if (user.role !== 'counselor') fail(403, '仅辅导员可提交工作记录')
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '记录格式无效')
      const { requestId, kind, occurredAt, locationSource, proofIds } = input
      const location = typeof input.location === 'string' ? input.location.trim() : ''
      const description = typeof input.description === 'string' ? input.description.trim() : ''
      if (
        typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(requestId) ||
        !['dormitory', 'room', 'class'].includes(kind) || !Number.isSafeInteger(occurredAt) ||
        occurredAt < 946684800000 || occurredAt > Date.now() + 300000 ||
        !['location', 'manual'].includes(locationSource) || !location || location.length > 200 ||
        !description || description.length > 2000 || !Array.isArray(proofIds) ||
        proofIds.length > 5 || new Set(proofIds).size !== proofIds.length
      )
        fail(400, '请填写有效的时间、地点和工作内容')
      const existing = db.prepare('SELECT * FROM work_records WHERE user_id=? AND request_id=?')
        .get(user.id, requestId)
      if (existing) {
        const attached = files(existing.id).map((file) => file.id).sort()
        const supplied = [...proofIds].sort()
        if (
          existing.kind !== kind || existing.occurred_at !== occurredAt ||
          existing.location !== location || existing.location_source !== locationSource ||
          existing.description !== description || JSON.stringify(attached) !== JSON.stringify(supplied)
        )
          fail(409, '该记录已经提交，请返回列表查看；新的修改需要新建记录')
        return { id: existing.id }
      }
      for (const id of proofIds) {
        if (typeof id !== 'string' || !/^[a-f0-9]{48}$/.test(id)) fail(400, '照片编号无效')
        const file = db.prepare('SELECT * FROM proof_files WHERE id=?').get(id)
        if (
          !file || file.user_id !== user.id || file.purpose !== 'work' || file.external_id ||
          file.experience_id || file.work_record_id || file.ever_submitted ||
          !file.mime_type.startsWith('image/')
        )
          fail(403, '照片不可用于此记录')
      }
      const result = db.prepare(`INSERT INTO work_records
        (user_id,request_id,kind,occurred_at,created_at,location,location_source,description,department)
        VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(user.id, requestId, kind, occurredAt, Date.now(), location, locationSource, description, user.department)
      for (const id of proofIds)
        db.prepare('UPDATE proof_files SET work_record_id=?,ever_submitted=1 WHERE id=?').run(result.lastInsertRowid, id)
      return { id: Number(result.lastInsertRowid) }
    },
    list(user, url) {
      const conditions = []
      const args = []
      if (user.role !== 'admin') {
        conditions.push('r.user_id=?')
        args.push(user.id)
      } else if (!isSchoolWorkAdmin(db, user)) {
        conditions.push('r.department=?')
        args.push(user.department)
      }
      const kind = url.searchParams.get('kind')
      if (kind) {
        if (!['dormitory', 'room', 'class'].includes(kind)) fail(400, '记录类型无效')
        conditions.push('r.kind=?'); args.push(kind)
      }
      if (user.role === 'admin') {
        const q = (url.searchParams.get('q') || '').trim()
        if (q.length > 100) fail(400, '辅导员搜索内容不能超过 100 字')
        if (q) {
          conditions.push('(instr(lower(u.name),lower(?))>0 OR instr(lower(u.id),lower(?))>0)')
          args.push(q, q)
        }
        for (const [parameter, column] of [['department', 'r.department'], ['userId', 'r.user_id']]) {
          const value = url.searchParams.get(parameter)
          if (value) {
            conditions.push(column + '=?')
            args.push(value)
          }
        }
        for (const [parameter, operator] of [['from', '>='], ['to', '<']]) {
          const value = url.searchParams.get(parameter)
          if (value) {
            const timestamp = Date.parse(value + 'T00:00:00+08:00')
            if (
              !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(timestamp) ||
              new Date(timestamp + 8 * 3600000).toISOString().slice(0, 10) !== value
            ) fail(400, '日期无效')
            conditions.push('r.occurred_at' + operator + '?')
            args.push(timestamp + (parameter === 'to' ? 86400000 : 0))
          }
        }
        const from = url.searchParams.get('from')
        const to = url.searchParams.get('to')
        if (from && to && from > to) fail(400, '结束日期不能早于开始日期')
      }
      const query = new URL(url)
      if (!query.searchParams.has('limit')) query.searchParams.set('limit', '20')
      const sql = `SELECT r.id,r.kind,r.occurred_at occurredAt,r.created_at createdAt,
        r.location,r.location_source locationSource,r.description,u.id userId,u.name,r.department
        FROM work_records r JOIN users u ON u.id=r.user_id
        ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''}
        ORDER BY r.occurred_at DESC,r.id DESC`
      const page = pageQuery(db, sql, args, query)
      return { ...page, rows: page.rows.map((row) => ({ ...row, files: files(row.id) })) }
    },
    exportSheet(user) {
      if (!user || user.role !== 'admin') fail(403, '无管理员权限')
      const schoolWide = isSchoolWorkAdmin(db, user)
      const where = schoolWide ? '' : 'WHERE r.department=?'
      const args = schoolWide ? [] : [user.department]
      const sql = `SELECT r.kind,r.occurred_at occurredAt,r.created_at createdAt,
        r.location,r.location_source locationSource,r.description,
        u.id userId,u.name,r.department,
        (SELECT COUNT(*) FROM proof_files pf WHERE pf.work_record_id=r.id) photoCount
        FROM work_records r JOIN users u ON u.id=r.user_id
        ${where}
        ORDER BY r.occurred_at DESC,r.id DESC`
      const rows = boundedRows(db, sql, args, EXPORT_LIMIT, true)
      return {
        name: '日常工作记录',
        columns: [
          { header: '记录类型', key: 'kindLabel', width: 14 },
          {
            header: '记录时间（北京时间）',
            key: 'occurredDate',
            width: 26,
            style: { numFmt: 'yyyy-mm-dd hh:mm' },
          },
          { header: '工号', key: 'userId', width: 20 },
          { header: '姓名', key: 'name', width: 18 },
          { header: '学院 / 部门', key: 'department', width: 28 },
          { header: '地点', key: 'location', width: 28 },
          { header: '定位方式', key: 'locationSourceLabel', width: 14 },
          { header: '工作内容', key: 'description', width: 50 },
          { header: '现场照片数', key: 'photoCount', width: 14 },
          {
            header: '提交时间（北京时间）',
            key: 'submittedDate',
            width: 26,
            style: { numFmt: 'yyyy-mm-dd hh:mm' },
          },
        ],
        rows: rows.map((row) => ({
          ...row,
          kindLabel: kindLabels[row.kind] || row.kind,
          occurredDate: row.occurredAt ? new Date(row.occurredAt + 28800000) : null,
          locationSourceLabel: locationSourceLabels[row.locationSource] || row.locationSource,
          submittedDate: row.createdAt ? new Date(row.createdAt + 28800000) : null,
        })),
      }
    },
  }
}
module.exports = { createWorkRecords }
