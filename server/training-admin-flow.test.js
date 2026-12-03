const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const ExcelJS = require('exceljs')

test('相册多图、管理员页面与辅导员培训业务前端联动回归', { timeout: 20000 }, async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'training-admin-flow-'))
  process.env.NODE_ENV = 'production'
  process.env.DB_PATH = path.join(temp, 'test.db')
  process.env.UPLOAD_DIR = path.join(temp, 'uploads')

  delete require.cache[require.resolve('./server')]
  const { server, db } = require('./server')
  const { encodePassword } = require('./auth')
  const password = 'test-only-password-123'
  const encoded = await encodePassword(password)
  for (const [id, name, department, role] of [
    ['admin1', '测试管理员', '学工处', 'admin'],
    ['c1', '测试辅导员', '信息学院', 'counselor'],
  ]) {
    db.prepare('INSERT INTO users(id,name,department,role) VALUES(?,?,?,?)').run(id, name, department, role)
    db.prepare('INSERT INTO credentials(user_id,password_hash,must_change) VALUES(?,?,0)').run(id, encoded)
  }
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port

  const photoBytes = await fs.readFile(path.join(__dirname, '../assets/brand/shenghua-square.jpg'))
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF')
  const docxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])
  const csvText = '工号,姓名,学院/部门,初始密码\nc2,导入辅导员,文学院,InitPass123\n'

  let token = ''
  let tabBarVisible = true
  let lastNavigation = ''
  let lastToast = ''
  let modalConfirm = true
  let lastPreviewUrl = ''
  let lastOpenedDoc = null
  let downloadedBuffer = null
  let qrToScan = ''
  let mediaFilesToReturn = []
  let messageFilesToReturn = []
  let lastChooseMessageFileOptions = null
  let pendingAsync = null

  const wx = {
    getStorageSync: () => token,
    setStorageSync: (key, value) => { token = value },
    removeStorageSync: () => { token = '' },
    hideTabBar: () => { tabBarVisible = false },
    showTabBar: () => { tabBarVisible = true },
    reLaunch: ({ url }) => { lastNavigation = url },
    navigateTo: ({ url }) => { lastNavigation = url },
    navigateBack: (options) => { lastNavigation = 'back'; options?.success?.() },
    switchTab: ({ url }) => { lastNavigation = 'tab:' + url },
    showToast: ({ title }) => { lastToast = title },
    showModal: (options) => {
      pendingAsync = Promise.resolve(options.success && options.success({ confirm: modalConfirm }))
    },
    getLocation: ({ success }) => success({ latitude: 36.6, longitude: 117.0, accuracy: 10 }),
    scanCode: ({ success }) => success({ result: qrToScan }),
    chooseMedia: (options) => {
      assert.deepEqual([...options.sourceType], ['album', 'camera'])
      pendingAsync = Promise.resolve(options.success({ tempFiles: mediaFilesToReturn }))
    },
    chooseMessageFile: (options) => {
      lastChooseMessageFileOptions = options
      pendingAsync = Promise.resolve(options.success({ tempFiles: messageFilesToReturn }))
    },
    env: { USER_DATA_PATH: '/tmp' },
    getFileSystemManager: () => ({
      readFile: ({ filePath, encoding, success }) => {
        if (filePath === 'roster.csv') {
          success({ data: encoding === 'utf8' ? csvText : Buffer.from(csvText) })
        } else if (filePath === 'proof.pdf') {
          success({ data: pdfBytes })
        } else if (filePath === 'proof.docx') {
          success({ data: docxBytes })
        } else {
          success({ data: photoBytes })
        }
      },
      writeFile: ({ success }) => success && success(),
      unlink: ({ success }) => success && success(),
    }),
    request: (options) => {
      const target = new URL(options.url)
      const headers = { ...(options.header || {}) }
      const binary = headers['Content-Type'] === 'application/octet-stream'
      const hasBody = options.method !== 'GET' && options.data !== undefined
      const body = hasBody ? (binary ? options.data : JSON.stringify(options.data)) : undefined
      if (hasBody && !binary) headers['Content-Type'] = 'application/json'
      fetch(base + target.pathname + target.search, { method: options.method, headers, body })
        .then(async (response) => {
          const text = await response.text()
          let data = {}
          try { data = text ? JSON.parse(text) : {} } catch {}
          if (data && data.qrText) qrToScan = data.qrText
          options.success({ statusCode: response.status, data })
        })
        .catch((error) => options.fail({ errMsg: error.message }))
    },
    downloadFile: (options) => {
      const target = new URL(options.url)
      fetch(base + target.pathname + target.search, { headers: options.header })
        .then(async (response) => {
          downloadedBuffer = Buffer.from(await response.arrayBuffer())
          options.success({ statusCode: response.status, tempFilePath: 'downloaded-file' })
        })
        .catch((error) => options.fail({ errMsg: error.message }))
    },
    previewImage: ({ urls, success }) => { lastPreviewUrl = urls[0]; success() },
    openDocument: ({ filePath, fileType, success }) => { lastOpenedDoc = { filePath, fileType }; success() },
  }

  const root = path.resolve(__dirname, '..')
  const source = async (filename) => fs.readFile(path.join(root, filename), 'utf8')
  const storeModule = { exports: {} }
  vm.runInNewContext(await source('utils/store.js'), {
    wx, module: storeModule, encodeURIComponent, Date, Number, Error, Promise,
  })
  const api = storeModule.exports
  const pagination = require('../utils/pagination')
  const roster = require('../utils/roster')

  async function loadPage(filename) {
    let definition
    vm.runInNewContext(await source(filename), {
      wx,
      Page: (value) => { definition = value },
      require: (name) => {
        if (name.includes('pagination')) return pagination
        if (name.includes('roster')) return roster
        return api
      },
      Date, Math, Number, String, Array, JSON, encodeURIComponent,
      setInterval: () => 1, clearInterval: () => {}, console,
    })
    return {
      ...definition,
      data: JSON.parse(JSON.stringify(definition.data)),
      setData(update, callback) {
        for (const [key, value] of Object.entries(update)) {
          if (key.includes('.')) {
            const [head, tail] = key.split('.')
            this.data[head] = { ...(this.data[head] || {}), [tail]: value }
          } else {
            this.data[key] = value
          }
        }
        if (callback) callback()
      },
    }
  }

  async function loadProofComponent(photosOnly, onFilesChange) {
    let definition
    vm.runInNewContext(await source('components/proof-files/proof-files.js'), {
      wx, require: () => api, Component: (value) => { definition = value }, Date, Error,
    })
    return {
      ...definition.methods,
      data: { ...definition.data, files: [], photosOnly },
      setData(update) { Object.assign(this.data, update) },
      triggerEvent(name, detail) {
        if (name === 'change') {
          this.data.files = detail.files
          onFilesChange(detail.files)
        }
      },
    }
  }

  async function loginAs(id) {
    const loginPage = await loadPage('pages/login/login.js')
    loginPage.setData({ id, password })
    await loginPage.login()
    assert.equal(lastNavigation, '/pages/index/index')
  }

  try {
    // 1. 辅导员登录 & 多图相册上传、移除、预览与工作记录提交
    await loginAs('c1')
    const counselorHome = await loadPage('pages/index/index.js')
    counselorHome.onLoad()
    await counselorHome.onShow()
    assert.equal(tabBarVisible, true)
    assert.equal(counselorHome.data.user.role, 'counselor')

    const form = await loadPage('pages/work-record-form/work-record-form.js')
    form.onLoad({ kind: 'dormitory' })
    form.inputDescription({ detail: { value: '相册多图查宿测试' } })
    const workFiles = await loadProofComponent(true, (files) => form.changeFiles({ detail: { files } }))
    mediaFilesToReturn = [
      { tempFilePath: 'album-1.jpg', size: photoBytes.length },
      { tempFilePath: 'album-2.jpg', size: photoBytes.length },
    ]
    workFiles.addPhotos()
    await pendingAsync
    assert.equal(form.data.files.length, 2)
    workFiles.remove({ currentTarget: { dataset: { id: form.data.files[0].id } } })
    assert.equal(form.data.files.length, 1)
    await workFiles.open({ currentTarget: { dataset: { id: form.data.files[0].id } } })
    assert.equal(lastPreviewUrl, 'downloaded-file')
    await form.submit()
    assert.equal(lastNavigation, 'back')

    // 2. 管理员登录 & 管理员页面全流程（工作台、人员管理、名单导入、活动发布、管理、考勤设置）
    await loginAs('admin1')
    const adminHome = await loadPage('pages/index/index.js')
    adminHome.onLoad()
    await adminHome.onShow()
    assert.equal(tabBarVisible, false)
    assert.equal(adminHome.data.user.role, 'admin')

    const usersPage = await loadPage('pages/users/users.js')
    await usersPage.load()
    assert.ok(usersPage.data.users.some((u) => u.id === 'c1'))
    usersPage.searchInput({ detail: { value: 'c1' } })
    await usersPage.search()
    assert.equal(usersPage.data.users.length, 1)

    const importPage = await loadPage('pages/user-import/user-import.js')
    importPage.onShow()
    messageFilesToReturn = [{ path: 'roster.csv', name: 'roster.csv', size: Buffer.byteLength(csvText) }]
    importPage.chooseFile()
    await pendingAsync
    assert.equal(importPage.data.rows.length, 1)
    await importPage.importRows()
    assert.equal(importPage.data.imported, 1)

    const publishPage = await loadPage('pages/activity-publish/activity-publish.js')
    publishPage.onLoad({})
    await publishPage.load()
    const beijingNow = new Date(Date.now() + 8 * 3600000)
    const todayStr = beijingNow.toISOString().slice(0, 10)
    const futureStart = new Date(Date.now() + 8 * 3600000 + 3600000)
    const futureEnd = new Date(Date.now() + 8 * 3600000 + 7200000)
    const hm = (d) => String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0')
    publishPage.setData({
      form: {
        title: '辅导员业务能力培训',
        description: '培训回归测试',
        location: '行政楼报告厅',
        startDate: futureStart.toISOString().slice(0, 10),
        startTime: hm(futureStart),
        endDate: futureEnd.toISOString().slice(0, 10),
        endTime: hm(futureEnd),
        capacity: '20',
        creditHours: '2',
        attendanceEnabled: true,
      },
    })
    await publishPage.save()
    assert.equal(lastNavigation, 'back')

    const managePage = await loadPage('pages/activity-manage/activity-manage.js')
    await managePage.load()
    const createdActivity = managePage.data.activities.find((a) => a.title === '辅导员业务能力培训')
    assert.ok(createdActivity)

    // 3. 辅导员报名、取消报名、重新报名 & 签到签退
    await loginAs('c1')
    const courseList = await loadPage('pages/course/list.js')
    await courseList.load()
    assert.ok(courseList.data.activities.some((a) => a.id === createdActivity.id))

    const detailPage = await loadPage('pages/course/detail.js')
    detailPage.onLoad({ id: createdActivity.id })
    await detailPage.load()
    await detailPage.register()
    assert.equal(detailPage.data.activity.registered, true)
    detailPage.withdraw()
    await pendingAsync
    assert.equal(Boolean(detailPage.data.activity.withdrawnAt), true)
    await detailPage.register()
    assert.equal(detailPage.data.activity.registered, true)

    // 管理员开启扫码签到
    await loginAs('admin1')
    const attManage = await loadPage('pages/attendance-manage/attendance-manage.js')
    attManage.onLoad({ id: createdActivity.id })
    await attManage.load()
    await attManage.open()
    assert.ok(attManage.data.qrPhase === 'in')
    assert.ok(qrToScan)

    // 辅导员扫码签到
    await loginAs('c1')
    const attPage = await loadPage('pages/attendance/attendance.js')
    attPage.onLoad({ id: createdActivity.id })
    await attPage.load()
    await attPage.attend({ currentTarget: { dataset: { phase: 'in' } } })
    assert.equal(attPage.data.records.length, 1)

    // 管理员确认参加
    await loginAs('admin1')
    db.prepare('UPDATE activities SET starts_at=? WHERE id=?').run(Date.now() - 1000, createdActivity.id)
    const attendeesPage = await loadPage('pages/attendees/attendees.js')
    attendeesPage.onLoad({ id: createdActivity.id })
    await attendeesPage.load()
    attendeesPage.confirm({ currentTarget: { dataset: { id: 'c1' } } })
    await pendingAsync
    assert.ok(attendeesPage.data.attendees[0].confirmedAt)

    // 4. 辅导员自行培训（拍照/相册照片 + PDF/Word 文件材料上传）-> 驳回 -> 修改重提 -> 审核通过
    await loginAs('c1')
    const selfTrain = await loadPage('pages/self-training/self-training.js')
    selfTrain.onLoad({})
    selfTrain.onShow()
    const trainFiles = await loadProofComponent(false, (files) => selfTrain.proofsChanged({ detail: { files } }))
    mediaFilesToReturn = [{ tempFilePath: 'album-train.jpg', size: photoBytes.length }]
    trainFiles.addPhotos()
    await pendingAsync
    messageFilesToReturn = [{ path: 'proof.pdf', name: 'proof.pdf', size: pdfBytes.length }]
    trainFiles.addFile()
    assert.equal(lastChooseMessageFileOptions.type, 'all')
    assert.equal(lastChooseMessageFileOptions.extension, undefined)
    await pendingAsync
    messageFilesToReturn = [{ path: 'proof.docx', name: 'proof.docx', size: docxBytes.length }]
    trainFiles.addFile()
    assert.equal(lastChooseMessageFileOptions.type, 'all')
    assert.equal(lastChooseMessageFileOptions.extension, undefined)
    await pendingAsync
    assert.equal(selfTrain.data.proofs.length, 3)
    await trainFiles.open({ currentTarget: { dataset: { id: selfTrain.data.proofs[1].id } } })
    assert.equal(lastOpenedDoc.fileType, 'pdf')
    await trainFiles.open({ currentTarget: { dataset: { id: selfTrain.data.proofs[2].id } } })
    assert.equal(lastOpenedDoc.fileType, 'docx')

    selfTrain.setData({
      form: {
        title: '校外专题研修',
        organizer: '省教育厅',
        occurredOn: todayStr,
        requestedHours: '1.5',
        description: '完成专题研修',
      },
    })
    await selfTrain.submit()
    assert.equal(selfTrain.data.readOnly, true)
    const externalId = selfTrain.id

    // 管理员驳回（空意见拦截 + 填写意见驳回）
    await loginAs('admin1')
    const reviewsPage = await loadPage('pages/reviews/reviews.js')
    await reviewsPage.load()
    assert.equal(reviewsPage.data.pendingCount, 1)
    const reviewItem = reviewsPage.data.records[0]
    reviewsPage.review({ currentTarget: { dataset: { id: reviewItem.id, status: 'rejected' } } })
    assert.equal(lastToast, '请填写驳回原因')
    reviewsPage.input({ currentTarget: { dataset: { id: reviewItem.id } }, detail: { value: '请补充证明' } })
    reviewsPage.review({ currentTarget: { dataset: { id: reviewItem.id, status: 'rejected' } } })
    await pendingAsync
    assert.equal(reviewsPage.data.pendingCount, 0)

    // 辅导员查看活动记录并重提
    await loginAs('c1')
    const recordPage = await loadPage('pages/record/record.js')
    await recordPage.load()
    const extRecord = recordPage.data.records.find((r) => r.externalId === externalId)
    assert.equal(extRecord.experienceStatus, 'rejected')
    recordPage.editExperience({ currentTarget: { dataset: { id: extRecord.id } } })
    assert.equal(lastNavigation, '/pages/self-training/self-training?id=' + externalId)

    const selfTrainEdit = await loadPage('pages/self-training/self-training.js')
    selfTrainEdit.onLoad({ id: String(externalId) })
    await selfTrainEdit.load()
    assert.equal(selfTrainEdit.data.readOnly, false)
    selfTrainEdit.input({ currentTarget: { dataset: { field: 'description' } }, detail: { value: '已补充完整研修说明' } })
    await selfTrainEdit.submit()
    assert.equal(selfTrainEdit.data.readOnly, true)

    // 管理员审核通过
    await loginAs('admin1')
    await reviewsPage.load()
    assert.equal(reviewsPage.data.pendingCount, 1)
    reviewsPage.review({ currentTarget: { dataset: { id: reviewsPage.data.records[0].id, status: 'approved' } } })
    await pendingAsync
    assert.equal(reviewsPage.data.pendingCount, 0)

    // 5. 管理员数据统计与排名（4个维度 + 统一单表 Excel 导出）
    const statsPage = await loadPage('pages/stastic/static.js')
    statsPage.onLoad({})
    await statsPage.onShow()
    assert.equal(statsPage.data.totals.totalHours, 3.5)
    await statsPage.exportData()
    assert.equal(lastOpenedDoc.fileType, 'xlsx')
    const activityBook = new ExcelJS.Workbook()
    await activityBook.xlsx.load(downloadedBuffer)
    assert.equal(activityBook.worksheets.length, 1)
    const detailSheet = activityBook.worksheets[0]
    assert.equal(detailSheet.name, '活动参加明细')
    assert.deepEqual(
      detailSheet.getRow(1).values.slice(1),
      ['工号', '姓名', '学院 / 部门', '活动名称', '活动来源', '活动时间（北京时间）', '地点 / 主办方', '参加状态', '认定学时', '签到时间（北京时间）', '签退时间（北京时间）', '培训经历', '审核意见'],
    )
    assert.equal(detailSheet.rowCount, 3)

    for (const dimension of ['counselor', 'department', 'ranking']) {
      await statsPage.changeDimension({ currentTarget: { dataset: { dimension } } })
      assert.equal(statsPage.data.dimension, dimension)
      assert.ok(statsPage.data.rows.length > 0)
    }
    statsPage.inputQuery({ detail: { value: '未点击查询的关键词' } })
    assert.equal(statsPage.data.dirty, true)
    await statsPage.exportData()
    assert.equal(lastOpenedDoc.fileType, 'xlsx')
    const adminBook = new ExcelJS.Workbook()
    await adminBook.xlsx.load(downloadedBuffer)
    assert.equal(adminBook.worksheets.length, 1)
    assert.equal(adminBook.worksheets[0].name, '活动参加明细')
    assert.equal(adminBook.worksheets[0].rowCount, 3)

    // 6. 辅导员年度学时、Excel 导出、站内通知与我的页面
    await loginAs('c1')
    const hoursPage = await loadPage('pages/my-hours/my-hours.js')
    await hoursPage.load()
    assert.equal(hoursPage.data.report.totalHours, 3.5)
    await hoursPage.exportData()
    assert.equal(lastOpenedDoc.fileType, 'xlsx')
    const myBook = new ExcelJS.Workbook()
    await myBook.xlsx.load(downloadedBuffer)
    assert.equal(myBook.getWorksheet('年度汇总').getCell('J2').value, 3.5)

    const notifPage = await loadPage('pages/notifications/notifications.js')
    await notifPage.load()
    assert.ok(notifPage.data.rows.length > 0)
    await notifPage.open({ currentTarget: { dataset: { id: notifPage.data.rows[0].id } } })
    assert.ok(lastNavigation.startsWith('/pages/'))
    await notifPage.readAll()

    const profilePage = await loadPage('pages/profile/profile.js')
    await profilePage.onShow()
    assert.equal(profilePage.data.user.id, 'c1')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    db.close()
    await fs.rm(temp, { recursive: true, force: true })
  }
})
