const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')

test('学院隔离、PUT调动历史归属、图片权限及地图选点/防重提核查', { timeout: 15000 }, async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'work-audit-'))
  process.env.NODE_ENV = 'production'
  process.env.DB_PATH = path.join(temp, 'audit.db')
  process.env.UPLOAD_DIR = path.join(temp, 'uploads')

  delete require.cache[require.resolve('./server')]
  const { server, db } = require('./server')
  const { encodePassword } = require('./auth')
  const password = 'audit-password-123'
  const encoded = await encodePassword(password)
  for (const [id, name, department, role] of [
    ['c_move', '调动辅导员', '一院', 'counselor'],
    ['adm1', '一院管理员', '一院', 'admin'],
    ['adm2', '二院管理员', '二院', 'admin'],
    ['adm_school', '校级管理员', '学工处', 'admin'],
  ]) {
    db.prepare('INSERT INTO users(id,name,department,role) VALUES(?,?,?,?)').run(id, name, department, role)
    db.prepare('INSERT INTO credentials(user_id,password_hash,must_change) VALUES(?,?,0)').run(id, encoded)
  }
  db.prepare("INSERT INTO work_admin_scopes(user_id,scope) VALUES('adm_school','school')").run()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const jpeg = Buffer.from([255, 216, 255, 217])

  async function login(id) {
    const res = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, password }),
    })
    assert.equal(res.status, 200)
    return (await res.json()).token
  }

  const req = (url, token, options = {}) =>
    fetch(base + url, { ...options, headers: { Authorization: 'Bearer ' + token, ...options.headers } })

  try {
    const cToken = await login('c_move')
    const adm1Token = await login('adm1')
    const adm2Token = await login('adm2')
    const schoolToken = await login('adm_school')

    // 一院期间上传照片并提交记录
    const p1 = await (await req('/api/work-proofs', cToken, {
      method: 'POST', headers: { 'X-File-Name': 'p1.jpg' }, body: jpeg,
    })).json()
    // 未绑定照片，任何管理员都不可读取
    assert.equal((await req('/api/work-proofs/' + p1.id, adm1Token)).status, 404)
    assert.equal((await req('/api/work-proofs/' + p1.id, schoolToken)).status, 404)

    const r1Res = await req('/api/work-records', cToken, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: 'audit-req-before-transfer-1',
        kind: 'dormitory',
        occurredAt: Date.now(),
        location: '一院宿舍',
        locationSource: 'manual',
        description: '调动前记录',
        proofIds: [p1.id],
      }),
    })
    assert.equal(r1Res.status, 201)

    // 二院管理员即使强行传 department=一院 也查不到，且不能读 P1
    const adm2Spoof = await (await req('/api/work-records?department=' + encodeURIComponent('一院'), adm2Token)).json()
    assert.equal(adm2Spoof.total, 0)
    assert.equal((await req('/api/work-proofs/' + p1.id, adm2Token)).status, 404)

    // 通过管理接口 PUT /api/admin/users/:id 将辅导员调动到二院
    const transferRes = await req('/api/admin/users/c_move', schoolToken, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '调动辅导员', department: '二院' }),
    })
    assert.equal(transferRes.status, 200)

    // 调动后上传照片 P2 并提交记录 R2
    const p2 = await (await req('/api/work-proofs', cToken, {
      method: 'POST', headers: { 'X-File-Name': 'p2.jpg' }, body: jpeg,
    })).json()
    const r2Res = await req('/api/work-records', cToken, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: 'audit-req-after-transfer-2',
        kind: 'class',
        occurredAt: Date.now(),
        location: '二院教室',
        locationSource: 'manual',
        description: '调动后记录',
        proofIds: [p2.id],
      }),
    })
    assert.equal(r2Res.status, 201)

    // 核查三方可见范围与图片权限
    const adm1Rows = (await (await req('/api/work-records', adm1Token)).json()).rows
    assert.equal(adm1Rows.length, 1)
    assert.equal(adm1Rows[0].description, '调动前记录')
    assert.equal((await req('/api/work-proofs/' + p1.id, adm1Token)).status, 200)
    assert.equal((await req('/api/work-proofs/' + p2.id, adm1Token)).status, 404)

    const adm2Rows = (await (await req('/api/work-records', adm2Token)).json()).rows
    assert.equal(adm2Rows.length, 1)
    assert.equal(adm2Rows[0].description, '调动后记录')
    assert.equal((await req('/api/work-proofs/' + p2.id, adm2Token)).status, 200)
    assert.equal((await req('/api/work-proofs/' + p1.id, adm2Token)).status, 404)

    const schoolRows = (await (await req('/api/work-records', schoolToken)).json()).rows
    assert.equal(schoolRows.length, 2)
    assert.equal((await req('/api/work-proofs/' + p1.id, schoolToken)).status, 200)
    assert.equal((await req('/api/work-proofs/' + p2.id, schoolToken)).status, 200)

    // 核查前端 work-record-form 地图选点超长截断、空名称回退坐标、及提交成功后防重提
    const formSrc = await fs.readFile(path.join(__dirname, '../pages/work-record-form/work-record-form.js'), 'utf8')
    let def
    let postCount = 0
    let lastToast = ''
    const wxMock = {
      getLocation: () => {},
      chooseLocation: ({ success, fail }) => {
        if (wxMock._fail) return fail({ errMsg: 'chooseLocation:fail auth deny' })
        success(wxMock._loc)
      },
      showToast: ({ title }) => { lastToast = title },
      navigateBack: () => {},
    }
    const apiMock = {
      guard: () => true,
      time: () => '2026-11-27 13:20',
      error: () => {},
      request: async () => { postCount++; return { id: 99 } },
    }
    vm.runInNewContext(formSrc, {
      wx: wxMock, Page: (v) => { def = v }, require: () => apiMock, Date, Math, Number,
    })
    const form = { ...def, data: { ...def.data }, setData(u) { Object.assign(this.data, u) } }
    form.onLoad({ kind: 'room' })

    // 空 name/address 时回退到经纬度
    wxMock._loc = { latitude: 36.612345, longitude: 117.012345, name: '', address: '' }
    form.chooseLocation()
    assert.equal(form.data.location, '纬度 36.612345，经度 117.012345')
    assert.equal(form.data.locationSource, 'location')

    // 超长地点自动截断至 200 字
    wxMock._loc = { name: '地'.repeat(120), address: '址'.repeat(120) }
    form.chooseLocation()
    assert.equal(form.data.location.length, 200)

    // 地图选点非取消失败给出提示
    wxMock._fail = true
    form.chooseLocation()
    assert.match(lastToast, /无法打开地图选点/)

    // 提交成功后再次点击 submit 不会重复发请求
    form.inputDescription({ detail: { value: '查寝正常' } })
    await form.submit()
    await form.submit()
    assert.equal(postCount, 1)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    db.close()
    await fs.rm(temp, { recursive: true, force: true })
  }
})
