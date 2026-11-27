const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const http = require('node:http')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const ExcelJS = require('exceljs')

test('HTTP 工作记录及照片权限', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'work-record-test-'))
  process.env.DB_PATH = ':memory:'
  process.env.UPLOAD_DIR = temp
  process.env.WORK_PHOTO_MAX_FILES = '2'
  const { server, db } = require('./server')
  const token = (id) => {
    const value = crypto.createHash('sha256').update('test-token-' + id).digest('hex')
    const hash = crypto.createHash('sha256').update(value).digest('hex')
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(hash, id, Date.now() + 60000)
    return value
  }
  db.exec("INSERT INTO users(id,name,department,role) VALUES('a','甲','一院','counselor'),('b','乙','二院','counselor'),('admin','管理员','学工处','admin')")
  db.prepare("INSERT INTO work_admin_scopes(user_id,scope) VALUES('admin','school')").run()
  const { encodePassword } = require('./auth')
  db.prepare('INSERT INTO credentials(user_id,password_hash,must_change) VALUES(?,?,0)').run('b', await encodePassword('testing-12345'))
  const a = token('a'), b = token('b'), admin = token('admin')
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const request = (url, who, options = {}) => fetch(base + url, { ...options, headers: { Authorization: 'Bearer ' + who, ...options.headers } })
  try {
    const login = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'b', password: 'testing-12345' }),
    })
    assert.equal(login.status, 200)
    assert.equal((await (await request('/api/me', (await login.json()).token)).json()).id, 'b')
    const oversizedStatus = await new Promise((resolve, reject) => {
      const pending = http.request(base + '/api/work-proofs', {
        method: 'POST', headers: { Authorization: 'Bearer ' + b, 'X-File-Name': 'large.jpg', 'Content-Length': 5 * 1024 * 1024 + 1 },
      }, (response) => { response.resume(); response.on('end', () => resolve(response.statusCode)) })
      pending.on('error', reject)
      pending.end()
    })
    assert.equal(oversizedStatus, 413)
    assert.equal(db.prepare("SELECT COUNT(*) count FROM proof_files WHERE user_id='b'").get().count, 0)
    const upload = await request('/api/work-proofs', a, { method: 'POST', headers: { 'X-File-Name': 'photo.jpg', 'Content-Type': 'application/octet-stream' }, body: Buffer.from([255, 216, 255, 217]) })
    assert.equal(upload.status, 201)
    const photo = await upload.json()
    assert.equal((await request('/api/work-proofs/' + photo.id, admin)).status, 404)
    assert.equal((await request('/api/work-proofs/' + photo.id, a)).status, 200)
    const pdfBytes = Buffer.from('%PDF-test')
    const pdfUpload = await request('/api/proofs', a, { method: 'POST', headers: { 'X-File-Name': 'proof.pdf', 'Content-Type': 'application/octet-stream' }, body: pdfBytes })
    assert.equal(pdfUpload.status, 201)
    const pdf = await pdfUpload.json()
    assert.equal((await request('/api/proofs/' + pdf.id, a)).status, 200)
    assert.equal((await request('/api/work-proofs/' + pdf.id, a)).status, 404)
    assert.equal((await request('/api/work-proofs', a, { method: 'POST', headers: { 'X-File-Name': 'proof.pdf' }, body: pdfBytes })).status, 400)
    const payload = { requestId: 'request-http-123456789', kind: 'class', occurredAt: Date.now(), location: '教室', locationSource: 'manual', description: '听课', proofIds: [photo.id] }
    const post = () => request('/api/work-records', a, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
    const first = await post()
    assert.equal(first.status, 201)
    const record = await first.json()
    assert.deepEqual(await (await post()).json(), record)
    assert.equal((await (await request('/api/work-records?limit=20', b)).json()).total, 0)
    assert.equal((await (await request('/api/work-records?limit=20', admin)).json()).total, 1)
    assert.equal((await request('/api/work-proofs/' + photo.id, b)).status, 404)
    assert.equal((await request('/api/work-proofs/' + photo.id, admin)).status, 200)
    assert.equal((await request('/api/proofs/' + photo.id, a)).status, 404)
    for (const kind of ['dormitory', 'room']) {
      const other = { ...payload, requestId: 'request-other-' + kind, kind, proofIds: [] }
      const result = await request('/api/work-records', b, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(other) })
      assert.equal(result.status, 201)
    }
    const ownRooms = await (await request('/api/work-records?limit=20&kind=room', b)).json()
    assert.equal(ownRooms.total, 1)
    const adminClasses = await (await request('/api/work-records?limit=20&kind=class&userId=a', admin)).json()
    assert.equal(adminClasses.total, 1)
    const activityInput = {
      title: '培训回归', description: '隔离测试', location: '会议室',
      startsAt: new Date(Date.now() + 3600000).toISOString(),
      endsAt: new Date(Date.now() + 7200000).toISOString(),
      capacity: 5, creditHours: 1.5, attendanceEnabled: true,
    }
    const published = await request('/api/admin/activities', admin, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(activityInput),
    })
    assert.equal(published.status, 201)
    const activity = await published.json()
    assert.equal((await request('/api/activities/' + activity.id + '/register', a, { method: 'POST' })).status, 200)
    assert.equal((await request('/api/activities/' + activity.id + '/register', a, { method: 'DELETE' })).status, 200)
    assert.equal((await request('/api/activities/' + activity.id + '/register', a, { method: 'POST' })).status, 200)
    const jsonPost = (url, who, input) => request(url, who, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
    const inWindow = await jsonPost('/api/admin/activities/' + activity.id + '/attendance/in', admin, { method: 'qr', durationMinutes: 15 })
    assert.equal(inWindow.status, 200)
    assert.equal((await jsonPost('/api/activities/' + activity.id + '/attendance/in', a, { qrText: (await inWindow.json()).qrText })).status, 200)
    assert.equal((await (await request('/api/my/annual?year=' + new Date(Date.now() + 8 * 3600000).getUTCFullYear(), a)).json()).totalHours, 0)
    db.prepare('UPDATE activities SET starts_at=? WHERE id=?').run(Date.now() - 1000, activity.id)
    assert.equal((await jsonPost('/api/admin/activities/' + activity.id + '/attendance/out', admin, { method: 'location', latitude: 36.6, longitude: 117, radius: 100, durationMinutes: 15 })).status, 200)
    assert.equal((await jsonPost('/api/activities/' + activity.id + '/attendance/out', a, { latitude: 36.6, longitude: 117, accuracy: 10 })).status, 200)
    const confirmed = await request('/api/admin/activities/' + activity.id + '/confirm', admin, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: 'a' }),
    })
    assert.equal(confirmed.status, 200)
    const year = new Date(Date.now() + 8 * 3600000).getUTCFullYear()
    const annual = await (await request('/api/my/annual?limit=20&year=' + year, a)).json()
    assert.equal(annual.totalHours, 1.5)
    assert.equal(annual.records.length, 1)
    assert.equal((await request('/api/my/exports/annual?year=' + year, a)).status, 200)
    assert.equal((await request('/api/admin/statistics?year=' + year + '&limit=20', admin)).status, 200)
    assert.ok((await (await request('/api/notifications?limit=20', a)).json()).rows.length > 0)
    const trainingInput = {
      title: '校外培训回归', organizer: '测试组织', occurredOn: new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10),
      requestedHours: 2, description: '学习记录', proofIds: [pdf.id],
    }
    const submitTraining = (body) => request('/api/my/external-trainings', a, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.equal((await submitTraining({ ...trainingInput, proofIds: [photo.id] })).status, 403)
    const training = await submitTraining(trainingInput)
    assert.equal(training.status, 201)
    const trainingId = (await training.json()).id
    const review = await request('/api/admin/external-trainings/' + trainingId + '/review', admin, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'approved', creditHours: 2 }),
    })
    assert.equal(review.status, 200)
    assert.equal((await (await request('/api/my/annual?limit=20&year=' + year, a)).json()).totalHours, 3.5)
    const exportResponse = await request('/api/my/exports/annual?year=' + year, a)
    assert.equal(exportResponse.status, 200)
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(Buffer.from(await exportResponse.arrayBuffer()))
    assert.equal(workbook.getWorksheet('年度汇总').getCell('J2').value, 3.5)
    const details = workbook.getWorksheet('我的活动记录')
    assert.equal(details.rowCount, 3)
    assert.deepEqual([details.getCell('E2').value, details.getCell('E3').value].sort(), [1.5, 2])
    const statistics = await (await request('/api/admin/statistics?dimension=counselor&year=' + year + '&limit=20', admin)).json()
    assert.equal(statistics.rows.find((row) => row.key === 'a').totalHours, 3.5)
    assert.equal((await request('/api/admin/statistics?dimension=counselor&year=' + year, a)).status, 403)
    const uploadWork = () => request('/api/work-proofs', a, { method: 'POST', headers: { 'X-File-Name': 'photo.jpg' }, body: Buffer.from([255, 216, 255, 217]) })
    assert.equal((await uploadWork()).status, 201)
    assert.equal((await uploadWork()).status, 409)
    assert.equal((await request('/api/proofs', a, { method: 'POST', headers: { 'X-File-Name': 'another.pdf' }, body: pdfBytes })).status, 201)
    db.prepare("UPDATE users SET enabled=0 WHERE id='a'").run()
    assert.equal((await post()).status, 401)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    db.close()
    await fs.rm(temp, { recursive: true, force: true })
  }
})

test('管理员单表导出（日常工作记录与活动统计）与证明材料格式校验', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'work-export-proof-test-'))
  process.env.DB_PATH = ':memory:'
  process.env.UPLOAD_DIR = temp
  delete process.env.WORK_PHOTO_MAX_FILES
  delete require.cache[require.resolve('./server')]
  const { server, db } = require('./server')
  const token = (id) => {
    const value = crypto.createHash('sha256').update('export-token-' + id).digest('hex')
    const hash = crypto.createHash('sha256').update(value).digest('hex')
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(hash, id, Date.now() + 60000)
    return value
  }
  db.exec(`INSERT INTO users(id,name,department,role) VALUES
    ('c1','辅导员甲','一院','counselor'),
    ('c2','辅导员乙','二院','counselor'),
    ('dept1','一院管理员','一院','admin'),
    ('schoolAdmin','校级管理员','学工处','admin')`)
  db.prepare("INSERT INTO work_admin_scopes(user_id,scope) VALUES('schoolAdmin','school')").run()
  const c1 = token('c1')
  const c2 = token('c2')
  const dept1 = token('dept1')
  const schoolAdmin = token('schoolAdmin')
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const request = (url, who, options = {}) =>
    fetch(base + url, { ...options, headers: { Authorization: 'Bearer ' + who, ...options.headers } })

  try {
    // 1. 证明材料格式校验：.docx / .xlsx / .doc 在 /api/proofs 成功，在 /api/work-proofs 拒绝，非法二进制均拒绝
    const ooxmlBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])
    const cfbfBytes = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00])
    const docxUpload = await request('/api/proofs', c1, {
      method: 'POST',
      headers: { 'X-File-Name': 'report.docx', 'Content-Type': 'application/octet-stream' },
      body: ooxmlBytes,
    })
    assert.equal(docxUpload.status, 201)
    const docx = await docxUpload.json()
    assert.equal(docx.mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    const docxDownload = await request('/api/proofs/' + docx.id, c1)
    assert.equal(docxDownload.status, 200)
    assert.equal(docxDownload.headers.get('content-type'), docx.mimeType)

    const xlsxUpload = await request('/api/proofs', c1, {
      method: 'POST',
      headers: { 'X-File-Name': 'table.xlsx', 'Content-Type': 'application/octet-stream' },
      body: ooxmlBytes,
    })
    assert.equal(xlsxUpload.status, 201)
    assert.equal((await xlsxUpload.json()).mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')

    const docUpload = await request('/api/proofs', c1, {
      method: 'POST',
      headers: { 'X-File-Name': 'old.doc', 'Content-Type': 'application/octet-stream' },
      body: cfbfBytes,
    })
    assert.equal(docUpload.status, 201)
    assert.equal((await docUpload.json()).mimeType, 'application/msword')

    // /api/work-proofs 拒绝 Word/Excel
    assert.equal((await request('/api/work-proofs', c1, {
      method: 'POST',
      headers: { 'X-File-Name': 'report.docx' },
      body: ooxmlBytes,
    })).status, 400)
    assert.equal((await request('/api/work-proofs', c1, {
      method: 'POST',
      headers: { 'X-File-Name': 'table.xlsx' },
      body: ooxmlBytes,
    })).status, 400)

    // 任意非法二进制或未授权扩展名被拒绝
    const invalidBytes = Buffer.from('<script>alert(1)</script>')
    assert.equal((await request('/api/proofs', c1, {
      method: 'POST',
      headers: { 'X-File-Name': 'fake.docx' },
      body: invalidBytes,
    })).status, 400)
    assert.equal((await request('/api/proofs', c1, {
      method: 'POST',
      headers: { 'X-File-Name': 'page.html' },
      body: invalidBytes,
    })).status, 400)
    assert.equal((await request('/api/proofs', c1, {
      method: 'POST',
      headers: { 'X-File-Name': 'archive.zip' },
      body: ooxmlBytes,
    })).status, 400)
    assert.equal((await request('/api/work-proofs', c1, {
      method: 'POST',
      headers: { 'X-File-Name': 'bad.bin' },
      body: invalidBytes,
    })).status, 400)

    // 2. 日常工作记录导出：权限隔离（辅导员 403 / 学院管理员仅本院 / 校级管理员全校）、统一单表列与照片数
    const workPhotoRes = await request('/api/work-proofs', c1, {
      method: 'POST',
      headers: { 'X-File-Name': 'work.jpg', 'Content-Type': 'application/octet-stream' },
      body: Buffer.from([255, 216, 255, 217]),
    })
    assert.equal(workPhotoRes.status, 201)
    const workPhoto = await workPhotoRes.json()

    const now = Date.now()
    const createWork = (who, body) => request('/api/work-records', who, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal((await createWork(c1, {
      requestId: 'export-work-req-0001',
      kind: 'dormitory',
      occurredAt: now - 2000,
      location: '1号楼',
      locationSource: 'location',
      description: '一院查宿带照片',
      proofIds: [workPhoto.id],
    })).status, 201)
    assert.equal((await createWork(c1, {
      requestId: 'export-work-req-0002',
      kind: 'room',
      occurredAt: now - 1000,
      location: '2号楼',
      locationSource: 'manual',
      description: '一院查寝无照片',
      proofIds: [],
    })).status, 201)
    assert.equal((await createWork(c2, {
      requestId: 'export-work-req-0003',
      kind: 'class',
      occurredAt: now,
      location: '教学楼A101',
      locationSource: 'manual',
      description: '二院查课记录',
      proofIds: [],
    })).status, 201)

    // 辅导员无权限
    assert.equal((await request('/api/admin/exports/work-records', c1)).status, 403)

    // 学院管理员即使传过滤参数也按权限统一导出本院全部记录
    const deptExportRes = await request('/api/admin/exports/work-records?kind=class&q=不存在', dept1)
    assert.equal(deptExportRes.status, 200)
    const deptBook = new ExcelJS.Workbook()
    await deptBook.xlsx.load(Buffer.from(await deptExportRes.arrayBuffer()))
    assert.equal(deptBook.worksheets.length, 1)
    const deptSheet = deptBook.worksheets[0]
    assert.equal(deptSheet.name, '日常工作记录')
    assert.deepEqual(
      deptSheet.getRow(1).values.slice(1),
      ['记录类型', '记录时间（北京时间）', '工号', '姓名', '学院 / 部门', '地点', '定位方式', '工作内容', '现场照片数', '提交时间（北京时间）'],
    )
    assert.equal(deptSheet.rowCount, 3)
    assert.equal(deptSheet.getRow(2).getCell(1).value, '查寝')
    assert.equal(deptSheet.getRow(2).getCell(3).value, 'c1')
    assert.equal(deptSheet.getRow(2).getCell(5).value, '一院')
    assert.equal(deptSheet.getRow(2).getCell(7).value, '手填')
    assert.equal(deptSheet.getRow(2).getCell(9).value, 0)
    assert.equal(deptSheet.getRow(3).getCell(1).value, '查宿')
    assert.equal(deptSheet.getRow(3).getCell(7).value, '定位')
    assert.equal(deptSheet.getRow(3).getCell(9).value, 1)
    assert.ok(deptSheet.getRow(3).getCell(2).value instanceof Date)
    assert.ok(deptSheet.getRow(3).getCell(10).value instanceof Date)

    // 校级管理员导出全校记录
    const schoolExportRes = await request('/api/admin/exports/work-records', schoolAdmin)
    assert.equal(schoolExportRes.status, 200)
    const schoolBook = new ExcelJS.Workbook()
    await schoolBook.xlsx.load(Buffer.from(await schoolExportRes.arrayBuffer()))
    assert.equal(schoolBook.worksheets.length, 1)
    assert.equal(schoolBook.worksheets[0].name, '日常工作记录')
    assert.equal(schoolBook.worksheets[0].rowCount, 4)
    assert.equal(schoolBook.worksheets[0].getRow(2).getCell(5).value, '二院')

    // 3. 活动统计统一单表导出：跨维度与筛选条件输出一致的 `活动参加明细`
    const actRes = await request('/api/admin/activities', schoolAdmin, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '全校专题培训',
        description: '统一导出测试',
        location: '大礼堂',
        startsAt: new Date(now + 3600000).toISOString(),
        endsAt: new Date(now + 7200000).toISOString(),
        capacity: 50,
        creditHours: 2,
        attendanceEnabled: false,
      }),
    })
    assert.equal(actRes.status, 201)
    const act = await actRes.json()
    assert.equal((await request('/api/activities/' + act.id + '/register', c1, { method: 'POST' })).status, 200)
    db.prepare('UPDATE activities SET starts_at=? WHERE id=?').run(now - 5000, act.id)
    assert.equal((await request('/api/admin/activities/' + act.id + '/confirm', schoolAdmin, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'c1' }),
    })).status, 200)

    const todayStr = new Date(now + 8 * 3600000).toISOString().slice(0, 10)
    const extRes = await request('/api/my/external-trainings', c2, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '二院外派培训',
        organizer: '外单位',
        occurredOn: todayStr,
        requestedHours: 1,
        description: '外派证明',
        proofIds: [(await (await request('/api/proofs', c2, {
          method: 'POST',
          headers: { 'X-File-Name': 'c2.docx', 'Content-Type': 'application/octet-stream' },
          body: ooxmlBytes,
        })).json()).id],
      }),
    })
    assert.equal(extRes.status, 201)
    const extId = (await extRes.json()).id
    assert.equal((await request('/api/admin/external-trainings/' + extId + '/review', schoolAdmin, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved', creditHours: 1 }),
    })).status, 200)

    const year = new Date(now + 8 * 3600000).getUTCFullYear()
    assert.equal((await request('/api/admin/exports/statistics?year=' + year, c1)).status, 403)
    assert.equal((await request('/api/admin/exports/statistics?year=1999', schoolAdmin)).status, 400)

    const statsResA = await request('/api/admin/exports/statistics?year=' + year + '&dimension=activity', schoolAdmin)
    const statsResB = await request('/api/admin/exports/statistics?year=' + year + '&dimension=department&q=不存在&key=二院', schoolAdmin)
    assert.equal(statsResA.status, 200)
    assert.equal(statsResB.status, 200)
    const statsBookA = new ExcelJS.Workbook()
    const statsBookB = new ExcelJS.Workbook()
    await statsBookA.xlsx.load(Buffer.from(await statsResA.arrayBuffer()))
    await statsBookB.xlsx.load(Buffer.from(await statsResB.arrayBuffer()))
    assert.equal(statsBookA.worksheets.length, 1)
    assert.equal(statsBookB.worksheets.length, 1)
    assert.equal(statsBookA.worksheets[0].name, '活动参加明细')
    assert.equal(statsBookB.worksheets[0].name, '活动参加明细')
    assert.equal(statsBookA.worksheets[0].rowCount, 3)
    assert.equal(statsBookB.worksheets[0].rowCount, 3)
    assert.deepEqual(
      statsBookA.worksheets[0].getRow(1).values.slice(1),
      ['工号', '姓名', '学院 / 部门', '活动名称', '活动来源', '活动时间（北京时间）', '地点 / 主办方', '参加状态', '认定学时', '签到时间（北京时间）', '签退时间（北京时间）', '培训经历', '审核意见'],
    )
    const exportedUserIds = [statsBookA.worksheets[0].getRow(2).getCell(1).value, statsBookA.worksheets[0].getRow(3).getCell(1).value].sort()
    assert.deepEqual(exportedUserIds, ['c1', 'c2'])
  } finally {
    await new Promise((resolve) => server.close(resolve))
    db.close()
    await fs.rm(temp, { recursive: true, force: true })
  }
})
