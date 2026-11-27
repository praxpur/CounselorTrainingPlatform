const { fork } = require('node:child_process')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

if (process.env.WORK_MIGRATION_CHILD === '1') {
  const db = new DatabaseSync(process.env.DB_PATH)
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON')
  process.send('ready')
  process.once('message', () => {
    try {
      require('./evidence').createEvidence(db)
      require('./work-records').createWorkRecords(db)
      db.close()
      process.send({ ok: true }, () => process.disconnect())
    } catch (error) {
      db.close()
      process.send({ error: error.message }, () => process.disconnect())
    }
  })
} else {
  const test = require('node:test')
  const assert = require('node:assert/strict')
  test('两个进程同时升级旧工作记录结构', { timeout: 15000 }, async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'work-migration-test-'))
    const dbPath = path.join(temp, 'legacy.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,department TEXT);
      CREATE TABLE experiences(id INTEGER PRIMARY KEY);
      CREATE TABLE proof_files(id TEXT PRIMARY KEY,user_id TEXT,name TEXT,mime_type TEXT,bytes INTEGER,created_at INTEGER,external_id INTEGER,experience_id INTEGER);
      CREATE TABLE work_records(id INTEGER PRIMARY KEY,user_id TEXT NOT NULL,request_id TEXT NOT NULL,kind TEXT NOT NULL,occurred_at INTEGER NOT NULL,created_at INTEGER NOT NULL,location TEXT NOT NULL,location_source TEXT NOT NULL,description TEXT NOT NULL,UNIQUE(user_id,request_id));
      INSERT INTO users VALUES('a','甲','学院');
      INSERT INTO work_records VALUES(1,'a','legacy-id','room',1,1,'地点','manual','记录');`)
    db.close()
    const children = [0, 1].map(() => fork(__filename, [], {
      env: { ...process.env, WORK_MIGRATION_CHILD: '1', DB_PATH: dbPath, UPLOAD_DIR: path.join(temp, 'uploads') },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    }))
    const nextMessage = (child) => new Promise((resolve, reject) => {
      child.once('message', resolve)
      child.once('error', reject)
      child.once('exit', (code) => reject(new Error('迁移子进程提前退出：' + code)))
    })
    try {
      await Promise.all(children.map(nextMessage))
      const outcomes = children.map(nextMessage)
      children.forEach((child) => child.send('start'))
      assert.deepEqual(await Promise.all(outcomes), [{ ok: true }, { ok: true }])
      const upgraded = new DatabaseSync(dbPath, { readOnly: true })
      try {
        assert.equal(upgraded.prepare('SELECT department FROM work_records WHERE id=1').get().department, '学院')
        assert.equal(upgraded.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
        assert.equal(upgraded.prepare('PRAGMA foreign_key_check').all().length, 0)
      } finally { upgraded.close() }
    } finally {
      for (const child of children) {
        if (child.connected) child.kill()
        if (child.exitCode === null) await new Promise((resolve) => child.once('exit', resolve))
      }
      await fs.rm(temp, { recursive: true, force: true })
    }
  })
}
