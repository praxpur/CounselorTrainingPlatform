const test = require('node:test')
const assert = require('node:assert/strict')
const { DatabaseSync } = require('node:sqlite')
const { createWorkRecords } = require('./work-records')
const { createEvidence } = require('./evidence')
const { cleanup, backupBundle, restoreBundle } = require('./maintenance')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')

test('旧培训材料和中间版本工作照片升级后保留归属', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,department TEXT);
      CREATE TABLE experiences(id INTEGER PRIMARY KEY);
      CREATE TABLE external_trainings(id INTEGER PRIMARY KEY,user_id TEXT,occurred_on TEXT,status TEXT,created_at INTEGER);
      CREATE TABLE work_records(id INTEGER PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),request_id TEXT NOT NULL,kind TEXT NOT NULL,occurred_at INTEGER NOT NULL,created_at INTEGER NOT NULL,location TEXT NOT NULL,location_source TEXT NOT NULL,description TEXT NOT NULL,UNIQUE(user_id,request_id));
      CREATE TABLE proof_files(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,mime_type TEXT NOT NULL,bytes INTEGER NOT NULL,created_at INTEGER NOT NULL,external_id INTEGER REFERENCES external_trainings(id),experience_id INTEGER REFERENCES experiences(id),ever_submitted INTEGER NOT NULL DEFAULT 0,work_record_id INTEGER REFERENCES work_records(id));
      INSERT INTO users VALUES('a','甲','一院');
      INSERT INTO external_trainings(id) VALUES(1);
      INSERT INTO work_records VALUES(1,'a','request-old-12345678','room',1,1,'地点','manual','内容');`)
    const insert = db.prepare('INSERT INTO proof_files(id,user_id,name,mime_type,bytes,created_at,external_id,work_record_id,ever_submitted) VALUES(?,?,?,?,?,?,?,?,?)')
    const training = 'd'.repeat(48), work = 'e'.repeat(48)
    insert.run(training, 'a', '培训.pdf', 'application/pdf', 10, 1, 1, null, 1)
    insert.run(work, 'a', '工作.jpg', 'image/jpeg', 10, 1, null, 1, 0)
    createEvidence(db)
    createWorkRecords(db)
    createWorkRecords(db)
    assert.equal(db.prepare('SELECT purpose FROM proof_files WHERE id=?').get(training).purpose, 'training')
    assert.equal(db.prepare('SELECT purpose FROM proof_files WHERE id=?').get(work).purpose, 'work')
    assert.equal(db.prepare('SELECT external_id FROM proof_files WHERE id=?').get(training).external_id, 1)
    assert.equal(db.prepare('SELECT work_record_id FROM proof_files WHERE id=?').get(work).work_record_id, 1)
    assert.equal(db.prepare('SELECT department FROM work_records WHERE id=1').get().department, '一院')
    assert.equal(db.prepare('SELECT ever_submitted FROM proof_files WHERE id=?').get(work).ever_submitted, 1)
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0)
  } finally { db.close() }
})

test('工作记录隔离、附件绑定和重复提交', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,department TEXT);
    CREATE TABLE proof_files(id TEXT PRIMARY KEY,user_id TEXT,external_id INTEGER,experience_id INTEGER,ever_submitted INTEGER DEFAULT 0,mime_type TEXT,name TEXT,bytes INTEGER,created_at INTEGER);
    INSERT INTO users VALUES('a','甲','一院'),('b','乙','二院');`)
  const records = createWorkRecords(db)
  const photo = 'a'.repeat(48)
  db.prepare('INSERT INTO proof_files(id,user_id,mime_type,name,bytes,created_at,purpose) VALUES(?,?,?,?,?,?,?)').run(photo, 'a', 'image/jpeg', '照片', 10, 1, 'work')
  const input = { requestId: 'request-123456789012', kind: 'room', occurredAt: Date.now(), location: '一号楼', locationSource: 'manual', description: '检查', proofIds: [photo] }
  const user = { id: 'a', role: 'counselor', department: '一院' }
  db.exec('BEGIN')
  const created = records.create(input, user)
  db.exec('COMMIT')
  assert.deepEqual(records.create(input, user), created)
  assert.throws(() => records.create({ ...input, description: '修改后的内容' }, user), { status: 409 })
  assert.equal(db.prepare('SELECT ever_submitted FROM proof_files WHERE id=?').get(photo).ever_submitted, 1)
  assert.equal(records.list(user, new URL('http://localhost/?limit=20')).rows[0].files[0].id, photo)
  assert.equal(records.list({ id: 'b', role: 'counselor' }, new URL('http://localhost/?limit=20')).total, 0)
  const admin = { id: 'admin', role: 'admin', department: '一院' }
  assert.equal(records.list(admin, new URL('http://localhost/?limit=20&department=一院')).total, 1)
  assert.equal(records.list({ ...admin, department: '二院' }, new URL('http://localhost/?limit=20')).total, 0)
  const date = new Date(input.occurredAt + 8 * 3600000).toISOString().slice(0, 10)
  const nextDate = new Date(input.occurredAt + 8 * 3600000 + 86400000).toISOString().slice(0, 10)
  assert.equal(records.list(admin, new URL(`http://localhost/?from=${date}&to=${date}`)).total, 1)
  assert.equal(records.list(admin, new URL(`http://localhost/?from=${nextDate}`)).total, 0)
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM work_records ORDER BY occurred_at DESC,id DESC LIMIT 20').all()
  assert.ok(plan.some((row) => row.detail.includes('work_records_time')))
  assert.throws(() => records.create({ ...input, requestId: 'another-123456789012' }, { id: 'b', role: 'counselor', department: '二院' }), { status: 403 })
  assert.throws(() => records.create({ ...input, requestId: 'another-123456789012' }, user), { status: 403 })
  assert.throws(() => records.create(null, user), { status: 400 })
  assert.throws(() => records.list(admin, new URL('http://localhost/?from=2026-02-30')), { status: 400 })
  assert.throws(() => records.list(admin, new URL('http://localhost/?from=2026-02-02&to=2026-02-01')), { status: 400 })
  db.close()
})

test('照片绑定中途失败时记录和关联一起回滚，重试可成功', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,department TEXT);
      CREATE TABLE proof_files(id TEXT PRIMARY KEY,user_id TEXT,external_id INTEGER,experience_id INTEGER,ever_submitted INTEGER DEFAULT 0,mime_type TEXT,name TEXT,bytes INTEGER,created_at INTEGER);
      INSERT INTO users VALUES('a','甲','学院');`)
    const records = createWorkRecords(db)
    const first = '1'.repeat(48)
    const second = '2'.repeat(48)
    const insert = db.prepare('INSERT INTO proof_files(id,user_id,mime_type,name,bytes,created_at,purpose) VALUES(?,?,?,?,?,?,?)')
    insert.run(first, 'a', 'image/jpeg', '第一张', 10, 1, 'work')
    insert.run(second, 'a', 'image/jpeg', '第二张', 10, 1, 'work')
    db.exec(`CREATE TRIGGER fail_binding BEFORE UPDATE OF work_record_id ON proof_files
      WHEN OLD.id='${second}' BEGIN SELECT RAISE(ABORT,'测试绑定失败'); END`)
    const input = { requestId: 'rollback-test-12345678', kind: 'room', occurredAt: Date.now(), location: '地点', locationSource: 'manual', description: '记录', proofIds: [first, second] }
    const user = { id: 'a', role: 'counselor', department: '学院' }
    db.exec('BEGIN IMMEDIATE')
    assert.throws(() => records.create(input, user), /测试绑定失败/)
    db.exec('ROLLBACK')
    assert.equal(db.prepare('SELECT COUNT(*) count FROM work_records').get().count, 0)
    assert.equal(db.prepare('SELECT COUNT(*) count FROM proof_files WHERE work_record_id IS NOT NULL OR ever_submitted<>0').get().count, 0)
    db.exec('DROP TRIGGER fail_binding')
    db.exec('BEGIN IMMEDIATE')
    const created = records.create(input, user)
    db.exec('COMMIT')
    assert.equal(records.list(user, new URL('http://localhost/?limit=20')).rows[0].files.length, 2)
    assert.equal(records.create(input, user).id, created.id)
  } finally { db.close() }
})

test('学院权限下按姓名或工号搜索完整数据并正确分页', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,department TEXT);
      CREATE TABLE proof_files(id TEXT PRIMARY KEY,user_id TEXT,external_id INTEGER,experience_id INTEGER,ever_submitted INTEGER DEFAULT 0,mime_type TEXT,name TEXT,bytes INTEGER,created_at INTEGER);`)
    const records = createWorkRecords(db)
    const addUser = db.prepare('INSERT INTO users VALUES(?,?,?)')
    const addRecord = db.prepare(`INSERT INTO work_records
      (user_id,request_id,kind,occurred_at,created_at,location,location_source,description,department)
      VALUES(?,?,?,?,?,?,?,?,?)`)
    const now = Date.now()
    for (let index = 1; index <= 45; index++) {
      const suffix = String(index).padStart(3, '0')
      const id = 'u' + suffix
      addUser.run(id, '老师' + suffix, '一院')
      addRecord.run(id, 'request-' + suffix, 'room', now - index * 1000, now, '宿舍', 'manual', '检查', '一院')
    }
    addUser.run('outside', '老师045', '二院')
    addRecord.run('outside', 'outside-request', 'room', now, now, '宿舍', 'manual', '检查', '二院')
    const admin = { id: 'college', role: 'admin', department: '一院' }
    const pages = [0, 20, 40].map((offset) => records.list(admin, new URL(`http://localhost/?limit=20&offset=${offset}`)))
    assert.deepEqual(pages.map((page) => page.rows.length), [20, 20, 5])
    assert.equal(new Set(pages.flatMap((page) => page.rows.map((row) => row.id))).size, 45)
    const byName = records.list(admin, new URL('http://localhost/?limit=20&q=' + encodeURIComponent('老师045')))
    assert.equal(byName.total, 1)
    assert.equal(byName.rows[0].userId, 'u045')
    const byId = records.list(admin, new URL('http://localhost/?limit=20&q=U045'))
    assert.equal(byId.total, 1)
    assert.equal(byId.rows[0].userId, 'u045')
    assert.throws(() => records.list(admin, new URL('http://localhost/?q=' + 'a'.repeat(101))), { status: 400 })
  } finally { db.close() }
})

test('维护清理保留已提交的工作照片', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'work-cleanup-test-'))
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,department TEXT);
      CREATE TABLE sessions(expires INTEGER);
      CREATE TABLE proof_files(id TEXT PRIMARY KEY,user_id TEXT,external_id INTEGER,experience_id INTEGER,ever_submitted INTEGER DEFAULT 0,mime_type TEXT,name TEXT,bytes INTEGER,created_at INTEGER);
      INSERT INTO users VALUES('a','甲','一院');`)
    const records = createWorkRecords(db)
    const photo = 'b'.repeat(48)
    db.prepare('INSERT INTO proof_files(id,user_id,mime_type,name,bytes,created_at,purpose) VALUES(?,?,?,?,?,?,?)').run(photo, 'a', 'image/jpeg', '照片', 4, 1, 'work')
    await fs.writeFile(path.join(temp, photo), Buffer.from([255, 216, 255, 217]))
    records.create({ requestId: 'request-cleanup-123456', kind: 'room', occurredAt: Date.now(), location: '一号楼', locationSource: 'manual', description: '检查', proofIds: [photo] }, { id: 'a', role: 'counselor', department: '一院' })
    db.prepare('UPDATE proof_files SET ever_submitted=0 WHERE id=?').run(photo)
    await cleanup({ db, uploadDir: temp })
    assert.equal((await fs.stat(path.join(temp, photo))).size, 4)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM proof_files').get().n, 1)
  } finally {
    db.close()
    await fs.rm(temp, { recursive: true, force: true })
  }
})

test('维护清理继续支持没有工作记录字段的旧库', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-cleanup-test-'))
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE sessions(expires INTEGER);
      CREATE TABLE proof_files(id TEXT PRIMARY KEY,external_id INTEGER,experience_id INTEGER,ever_submitted INTEGER,created_at INTEGER);`)
    const photo = 'f'.repeat(48)
    db.prepare('INSERT INTO proof_files VALUES(?,NULL,NULL,0,1)').run(photo)
    await fs.writeFile(path.join(temp, photo), '未使用')
    const result = await cleanup({ db, uploadDir: temp })
    assert.equal(result.orphanRowsDeleted, 1)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM proof_files').get().n, 0)
  } finally {
    db.close()
    await fs.rm(temp, { recursive: true, force: true })
  }
})

test('日常工作记录和照片可成套备份恢复', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'work-backup-test-'))
  const sourcePath = path.join(temp, 'source.db')
  const uploads = path.join(temp, 'uploads')
  const db = new DatabaseSync(sourcePath)
  try {
    await fs.mkdir(uploads)
    db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
      CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,department TEXT);
      CREATE TABLE proof_files(id TEXT PRIMARY KEY,user_id TEXT REFERENCES users(id),external_id INTEGER,experience_id INTEGER,ever_submitted INTEGER DEFAULT 0,mime_type TEXT,name TEXT,bytes INTEGER,created_at INTEGER);
      INSERT INTO users VALUES('a','甲','一院'),('school','校级管理员','学工处');`)
    const records = createWorkRecords(db)
    db.prepare("INSERT INTO work_admin_scopes(user_id,scope) VALUES('school','school')").run()
    const photo = 'c'.repeat(48)
    const contents = Buffer.from([255, 216, 255, 217])
    await fs.writeFile(path.join(uploads, photo), contents)
    db.prepare('INSERT INTO proof_files(id,user_id,mime_type,name,bytes,created_at,purpose) VALUES(?,?,?,?,?,?,?)').run(photo, 'a', 'image/jpeg', '照片', contents.length, 1, 'work')
    db.exec('BEGIN')
    records.create({ requestId: 'request-backup-123456', kind: 'class', occurredAt: Date.now(), location: '教室', locationSource: 'manual', description: '查课', proofIds: [photo] }, { id: 'a', role: 'counselor', department: '一院' })
    db.exec('COMMIT')
    const bundle = await backupBundle({ dbPath: sourcePath, uploadDir: uploads, backupDir: path.join(temp, 'backups') })
    const restoredPath = path.join(temp, 'restored.db')
    const restoredUploads = path.join(temp, 'restored-uploads')
    await restoreBundle({ bundle: bundle.directory, dbPath: restoredPath, uploadDir: restoredUploads })
    const restored = new DatabaseSync(restoredPath, { readOnly: true })
    try {
      assert.equal(restored.prepare('SELECT description FROM work_records').get().description, '查课')
      assert.equal(restored.prepare('SELECT department FROM work_records').get().department, '一院')
      assert.equal(restored.prepare('SELECT work_record_id FROM proof_files WHERE id=?').get(photo).work_record_id, 1)
      assert.equal(restored.prepare("SELECT scope FROM work_admin_scopes WHERE user_id='school'").get().scope, 'school')
      assert.deepEqual(await fs.readFile(path.join(restoredUploads, photo)), contents)
    } finally { restored.close() }
  } finally {
    db.close()
    await fs.rm(temp, { recursive: true, force: true })
  }
})
