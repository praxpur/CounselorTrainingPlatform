const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const execFileAsync = promisify(execFile)

test('生产认证限制同时适用于工作记录和照片', { timeout: 15000 }, async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'work-production-test-'))
  process.env.NODE_ENV = 'production'
  process.env.DB_PATH = path.join(temp, 'test.db')
  process.env.UPLOAD_DIR = path.join(temp, 'uploads')
  const { server, db } = require('./server')
  const { encodePassword } = require('./auth')
  const password = 'test-only-password'
  const encoded = await encodePassword(password)
  const users = [
    ['owner', '辅导员', '学院', 'counselor', 0],
    ['other', '其他辅导员', '学院', 'counselor', 0],
    ['admin', '管理员', '学工处', 'admin', 0],
    ['college', '学院管理员', '学院', 'admin', 0],
    ['othercollege', '其他学院管理员', '其他学院', 'admin', 0],
    ['first', '首次登录', '学院', 'counselor', 1],
  ]
  for (const [id, name, department, role, mustChange] of users) {
    db.prepare('INSERT INTO users(id,name,department,role) VALUES(?,?,?,?)').run(id, name, department, role)
    db.prepare('INSERT INTO credentials(user_id,password_hash,must_change) VALUES(?,?,?)').run(id, encoded, mustChange)
  }
  db.prepare("INSERT INTO work_admin_scopes(user_id,scope) VALUES('admin','school')").run()
  const legacyToken = crypto.randomBytes(32).toString('hex')
  const legacyHash = crypto.createHash('sha256').update(legacyToken).digest('hex')
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(legacyHash, 'owner', Date.now() + 60000)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const request = (url, token, options = {}) => fetch(base + url, {
    ...options, headers: { Authorization: 'Bearer ' + token, ...options.headers },
  })
  const login = async (id) => {
    const response = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, password }),
    })
    assert.equal(response.status, 200)
    return (await response.json()).token
  }
  try {
    assert.equal((await request('/api/work-records', legacyToken)).status, 401)
    const owner = await login('owner')
    const other = await login('other')
    const admin = await login('admin')
    const college = await login('college')
    const othercollege = await login('othercollege')
    assert.equal((await (await request('/api/me', admin)).json()).workScope, 'school')
    assert.equal((await (await request('/api/me', college)).json()).workScope, 'department')
    const first = await login('first')
    const mustChange = await request('/api/work-records', first)
    assert.equal(mustChange.status, 403)
    assert.equal((await mustChange.json()).code, 'PASSWORD_CHANGE_REQUIRED')
    const changePassword = await request('/api/auth/password', first, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldPassword: password, newPassword: 'new-test-password-123' }),
    })
    assert.equal(changePassword.status, 200)
    const refreshed = (await changePassword.json()).token
    assert.notEqual(refreshed, first)
    assert.equal((await request('/api/work-records', first)).status, 401)
    assert.equal((await request('/api/work-records', refreshed)).status, 200)
    const photoResponse = await request('/api/work-proofs', owner, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'test.jpg' },
      body: Buffer.from([255, 216, 255, 217]),
    })
    assert.equal(photoResponse.status, 201)
    const photo = await photoResponse.json()
    const input = { requestId: 'production-test-12345678', kind: 'room', occurredAt: Date.now(), location: '测试地点', locationSource: 'manual', description: '测试记录', proofIds: [photo.id] }
    const create = (token) => request('/api/work-records', token, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    })
    assert.equal((await create(other)).status, 403)
    assert.equal((await create(admin)).status, 403)
    assert.equal((await create(owner)).status, 201)
    assert.equal((await request('/api/work-proofs/' + photo.id, other)).status, 404)
    assert.equal((await request('/api/work-proofs/' + photo.id, admin)).status, 200)
    assert.equal((await request('/api/work-proofs/' + photo.id, college)).status, 200)
    assert.equal((await request('/api/work-proofs/' + photo.id, othercollege)).status, 404)
    assert.equal((await (await request('/api/work-records?limit=20', admin)).json()).total, 1)
    assert.equal((await (await request('/api/work-records?limit=20', college)).json()).total, 1)
    assert.equal((await (await request('/api/work-records?limit=20', othercollege)).json()).total, 0)
    assert.equal((await (await request('/api/work-records?limit=20&department=学院', othercollege)).json()).total, 0)
    const scopeFile = path.join(temp, 'scope.json')
    const updateScope = async (id, scope) => {
      await fs.writeFile(scopeFile, JSON.stringify({ id, scope }))
      return execFileAsync(process.execPath, [path.join(__dirname, 'manage-users.js'), 'work-scope', scopeFile], {
        env: { ...process.env, DB_PATH: process.env.DB_PATH, UPLOAD_DIR: process.env.UPLOAD_DIR },
      })
    }
    await assert.rejects(updateScope('owner', 'school'))
    await updateScope('othercollege', 'school')
    assert.equal((await (await request('/api/me', othercollege)).json()).workScope, 'school')
    assert.equal((await (await request('/api/work-records?limit=20', othercollege)).json()).total, 1)
    assert.equal((await request('/api/work-proofs/' + photo.id, othercollege)).status, 200)
    const originalReadFile = fs.readFile
    let continueRead
    let startedRead
    const reading = new Promise((resolve) => { startedRead = resolve })
    const gate = new Promise((resolve) => { continueRead = resolve })
    fs.readFile = async (filename, ...args) => {
      if (filename === path.join(process.env.UPLOAD_DIR, photo.id)) {
        startedRead()
        await gate
      }
      return originalReadFile(filename, ...args)
    }
    try {
      const inFlight = request('/api/work-proofs/' + photo.id, othercollege)
      assert.equal(await Promise.race([reading.then(() => true), inFlight.then(() => false)]), true)
      await updateScope('othercollege', 'department')
      continueRead()
      assert.equal((await inFlight).status, 404)
    } finally {
      continueRead()
      fs.readFile = originalReadFile
    }
    assert.equal((await (await request('/api/me', othercollege)).json()).workScope, 'department')
    assert.equal((await (await request('/api/work-records?limit=20', othercollege)).json()).total, 0)
    assert.equal((await request('/api/work-proofs/' + photo.id, othercollege)).status, 404)
    db.prepare("UPDATE users SET department='其他学院' WHERE id='owner'").run()
    const newRecord = { ...input, requestId: 'after-transfer-12345678', proofIds: [], description: '调动后记录' }
    const transferred = await request('/api/work-records', owner, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(newRecord),
    })
    assert.equal(transferred.status, 201)
    const oldCollegeRows = (await (await request('/api/work-records?limit=20', college)).json()).rows
    const newCollegeRows = (await (await request('/api/work-records?limit=20', othercollege)).json()).rows
    assert.equal(oldCollegeRows.length, 1)
    assert.equal(oldCollegeRows[0].description, '测试记录')
    assert.equal(oldCollegeRows[0].department, '学院')
    assert.equal(newCollegeRows.length, 1)
    assert.equal(newCollegeRows[0].description, '调动后记录')
    assert.equal((await (await request('/api/work-records?limit=20&q=' + encodeURIComponent('辅导员'), college)).json()).total, 1)
    assert.equal((await (await request('/api/work-records?limit=20&q=own', othercollege)).json()).total, 1)
    assert.equal((await (await request('/api/work-records?limit=20&q=own', college)).json()).total, 1)
    assert.equal((await (await request('/api/work-records?limit=20&q=first', college)).json()).total, 0)
    assert.equal((await request('/api/work-proofs/' + photo.id, college)).status, 200)
    assert.equal((await request('/api/work-proofs/' + photo.id, othercollege)).status, 404)
    assert.equal((await (await request('/api/work-records?limit=20', admin)).json()).total, 2)
    db.prepare("UPDATE users SET enabled=0 WHERE id='owner'").run()
    assert.equal((await request('/api/work-proofs/' + photo.id, owner)).status, 401)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    db.close()
    await fs.rm(temp, { recursive: true, force: true })
  }
})
