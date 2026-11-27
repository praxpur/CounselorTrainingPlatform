const { fork } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

function token(id) {
  return crypto.createHash('sha256').update('load-token-' + id).digest('hex')
}

if (process.env.WORK_LOAD_CHILD === '1') {
  const { server, db } = require('./server')
  const insertUser = db.prepare('INSERT INTO users(id,name,department,role) VALUES(?,?,?,?)')
  const insertSession = db.prepare('INSERT INTO sessions VALUES(?,?,?)')
  db.exec('BEGIN')
  for (let index = 0; index < 500; index++) {
    const id = 'load' + index
    insertUser.run(id, id, '测试学院', 'counselor')
    const hash = crypto.createHash('sha256').update(token(id)).digest('hex')
    insertSession.run(hash, id, Date.now() + 600000)
  }
  db.exec('COMMIT')
  server.listen({ port: 0, host: '127.0.0.1', backlog: 2048 }, () => process.send({ port: server.address().port }))
  process.on('message', () => {
    const count = db.prepare('SELECT COUNT(*) count FROM work_records').get().count
    const attached = db.prepare('SELECT COUNT(*) count FROM proof_files WHERE work_record_id IS NOT NULL AND ever_submitted=1').get().count
    const mismatchedOwners = db.prepare(`SELECT COUNT(*) count FROM proof_files p
      JOIN work_records r ON r.id=p.work_record_id WHERE p.user_id<>r.user_id`).get().count
    const foreignKeyErrors = db.prepare('PRAGMA foreign_key_check').all().length
    const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check
    server.close(() => {
      db.close()
      process.send({ count, attached, mismatchedOwners, foreignKeyErrors, integrity })
      process.disconnect()
    })
  })
} else {
  const test = require('node:test')
  const assert = require('node:assert/strict')
  test('独立进程 500 人并发提交工作记录', { timeout: 30000 }, async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'work-load-test-'))
    const child = fork(__filename, [], {
      env: { ...process.env, NODE_ENV: 'development', WORK_LOAD_CHILD: '1', DB_PATH: path.join(temp, 'test.db'), UPLOAD_DIR: path.join(temp, 'uploads') },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    const message = () => new Promise((resolve, reject) => {
      child.once('message', resolve)
      child.once('error', reject)
      child.once('exit', (code) => reject(new Error('测试服务提前退出：' + code)))
    })
    try {
      const { port } = await message()
      const now = Date.now()
      const photo = await fs.readFile(path.join(__dirname, '../assets/brand/shenghua-square.jpg'))
      const upload = async (index) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/work-proofs`, {
          method: 'POST', signal: AbortSignal.timeout(15000),
          headers: { Authorization: 'Bearer ' + token('load' + index), 'X-File-Name': 'photo.jpg', 'Content-Type': 'application/octet-stream' },
          body: photo,
        })
        const body = await response.json()
        return { status: response.status, id: body.id }
      }
      const prepared = await Promise.all(Array.from({ length: 4 }, (_, index) => upload(index)))
      assert.deepEqual(prepared.map((item) => item.status), [201, 201, 201, 201])
      const writes = Array.from({ length: 500 }, async (_, index) => {
        const id = 'load' + index
        const item = { requestId: 'load-request-' + String(index).padStart(8, '0'), kind: 'dormitory', occurredAt: now, location: '测试楼', locationSource: 'manual', description: '并发验证', proofIds: index < prepared.length ? [prepared[index].id] : [] }
        const started = Date.now()
        const response = await fetch(`http://127.0.0.1:${port}/api/work-records`, {
          method: 'POST', signal: AbortSignal.timeout(15000),
          headers: { Authorization: 'Bearer ' + token(id), 'Content-Type': 'application/json' },
          body: JSON.stringify(item),
        })
        await response.arrayBuffer()
        return { status: response.status, elapsed: Date.now() - started }
      })
      const uploads = Array.from({ length: 4 }, (_, index) => upload(index + 4))
      const [responses, uploadStatuses] = await Promise.all([Promise.all(writes), Promise.all(uploads)])
      assert.equal(responses.filter((response) => response.status === 201).length, 500)
      assert.deepEqual(uploadStatuses.map((item) => item.status), [201, 201, 201, 201])
      const durations = responses.map((response) => response.elapsed).sort((a, b) => a - b)
      console.log(`工作记录写入延迟 P50/P95/P99：${durations[249]}/${durations[474]}/${durations[494]} ms`)
      const done = message()
      child.send('finish')
      assert.deepEqual(await done, {
        count: 500, attached: 4, mismatchedOwners: 0, foreignKeyErrors: 0, integrity: 'ok',
      })
    } finally {
      if (child.connected) child.kill()
      if (child.exitCode === null) await new Promise((resolve) => child.once('exit', resolve))
      await fs.rm(temp, { recursive: true, force: true })
    }
  })
}
