const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

function loadPage(filename, api, wx) {
  let definition
  const source = fs.readFileSync(path.join(__dirname, '..', filename), 'utf8')
  vm.runInNewContext(source, { require: () => api, wx, Page: (value) => { definition = value }, Date, Math })
  const page = { ...definition, data: { ...definition.data }, setData(update) { Object.assign(this.data, update) } }
  return page
}

test('工作记录表单保留手填地点并提交照片编号', async () => {
  const requests = []
  let locationCallback
  let returned = false
  const api = {
    guard: () => true,
    time: () => '时间',
    error: (error) => { throw error },
    request: async (...args) => { requests.push(args); return { id: 1 } },
  }
  const wx = {
    getLocation: (options) => { locationCallback = options.success },
    showToast: () => {},
    navigateBack: () => { returned = true },
  }
  const page = loadPage('pages/work-record-form/work-record-form.js', api, wx)
  page.onLoad({ kind: 'room' })
  page.inputLocation({ detail: { value: '一号楼' } })
  locationCallback({ latitude: 36.6, longitude: 117 })
  assert.equal(page.data.location, '一号楼')
  page.inputDescription({ detail: { value: '检查记录' } })
  page.changeFiles({ detail: { files: [{ id: 'photo-id' }] } })
  await page.submit()
  assert.equal(requests[0][0], '/api/work-records')
  assert.equal(requests[0][2].kind, 'room')
  assert.equal(requests[0][2].locationSource, 'manual')
  assert.equal(requests[0][2].proofIds[0], 'photo-id')
  assert.equal(returned, true)
})

test('重新定位更新地点，过期定位结果不会覆盖新的选择', () => {
  const callbacks = []
  let mapCallback
  const api = { guard: () => true, time: () => '时间' }
  const wx = {
    getLocation: (options) => callbacks.push(options.success),
    chooseLocation: (options) => { mapCallback = options.success },
    showToast: () => {},
  }
  const page = loadPage('pages/work-record-form/work-record-form.js', api, wx)
  page.onLoad({ kind: 'room' })
  callbacks[0]({ latitude: 36, longitude: 117 })
  page.locate()
  callbacks[1]({ latitude: 36.1, longitude: 117.1 })
  assert.match(page.data.location, /36\.100000/)
  page.locate()
  page.chooseLocation()
  mapCallback({ name: '教学楼', address: '校园内' })
  callbacks[2]({ latitude: 37, longitude: 118 })
  assert.equal(page.data.location, '教学楼 校园内')
  assert.equal(page.data.locationSource, 'location')
  page.locate()
  page.onUnload()
  callbacks[3]({ latitude: 38, longitude: 119 })
  assert.equal(page.data.location, '教学楼 校园内')
})

test('提交失败后保留内容和请求编号，便于重试', async () => {
  const requests = []
  const api = {
    guard: () => true,
    time: () => '时间',
    error: () => {},
    request: async (url, method, body) => { requests.push(body); throw new Error('请求超时') },
  }
  const wx = { getLocation: () => {}, showToast: () => {} }
  const page = loadPage('pages/work-record-form/work-record-form.js', api, wx)
  page.onLoad({ kind: 'class' })
  page.inputLocation({ detail: { value: '教室' } })
  page.inputDescription({ detail: { value: '听课' } })
  await page.submit()
  await page.submit()
  assert.equal(requests[0].requestId, requests[1].requestId)
  assert.equal(page.data.description, '听课')
  assert.equal(page.data.saving, false)
})

test('照片批量上传失败后只重试未完成的文件', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../components/proof-files/proof-files.js'), 'utf8')
  let definition
  let secondAttempts = 0
  const calls = []
  const api = {
    error: () => {},
    async uploadProof(filePath, name, work) {
      calls.push(filePath)
      if (filePath === 'two' && secondAttempts++ === 0) throw new Error('网络失败')
      assert.equal(work, true)
      return { id: filePath, name }
    },
  }
  vm.runInNewContext(source, { require: () => api, Component: (value) => { definition = value } })
  const busy = []
  const component = {
    ...definition.methods,
    data: { ...definition.data, files: [], photosOnly: true },
    setData(update) { Object.assign(this.data, update) },
    triggerEvent(name, detail) {
      if (name === 'change') this.data.files = detail.files
      if (name === 'busy') busy.push(detail.busy)
    },
  }
  const files = [{ path: 'one', name: '1', size: 1 }, { path: 'two', name: '2', size: 1 }, { path: 'three', name: '3', size: 1 }]
  await component.uploadFiles(files)
  assert.equal(component.data.files.length, 1)
  assert.equal(component.data.pendingFiles.length, 2)
  assert.equal(busy.at(-1), true)
  await component.retry()
  assert.equal(component.data.files.length, 3)
  assert.equal(component.data.pendingFiles.length, 0)
  assert.deepEqual(calls, ['one', 'two', 'two', 'three'])
  assert.equal(busy.at(-1), false)
})

test('取消选择材料不报错，系统无法打开选择器时提示重试，媒体与文件选择器参数符合预期', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../components/proof-files/proof-files.js'), 'utf8')
  let definition
  let callback
  const mediaCalls = []
  const fileCalls = []
  const errors = []
  const api = { error: (error) => errors.push(error.message) }
  const wx = {
    chooseMedia: (options) => { mediaCalls.push(options); callback = options.fail },
    chooseMessageFile: (options) => { fileCalls.push(options); callback = options.fail },
  }
  vm.runInNewContext(source, { wx, require: () => api, Component: (value) => { definition = value } })
  const component = { ...definition.methods, data: { uploading: false, pendingFiles: [], files: [] } }
  component.addPhotos()
  assert.deepEqual([...mediaCalls[0].sourceType], ['album', 'camera'])
  callback({ errMsg: 'chooseMedia:fail cancel' })
  assert.equal(errors.length, 0)
  component.addPhotos()
  callback({ errMsg: 'chooseMedia:fail permission denied' })
  assert.match(errors[0], /相机或相册/)
  component.addFile()
  assert.equal(fileCalls[0].type, 'all')
  assert.equal(fileCalls[0].extension, undefined)
  callback({ errMsg: 'chooseMessageFile:fail unavailable' })
  assert.match(errors[1], /文件选择/)
  assert.equal(component.addPdf, undefined)
})

test('store.openProof 按材料类型打开对应文档类型，工作记录页 exportData 控制导出并发与状态', async () => {
  const storeSource = fs.readFileSync(path.join(__dirname, '../utils/store.js'), 'utf8')
  const openedDocs = []
  const wxStore = {
    getStorageSync: () => 'token',
    downloadFile: (options) => options.success({ statusCode: 200, tempFilePath: 'tmp-doc' }),
    openDocument: (options) => { openedDocs.push(options.fileType); options.success() },
  }
  const storeModule = { exports: {} }
  vm.runInNewContext(storeSource, { wx: wxStore, module: storeModule, Date, Number, Error, Promise, encodeURIComponent })
  const storeApi = storeModule.exports
  await storeApi.openProof({ id: '1', name: 'a.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
  await storeApi.openProof({ id: '2', name: 'b.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  await storeApi.openProof({ id: '3', name: 'c.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' })
  await storeApi.openProof({ id: '4', name: 'd.doc', mimeType: 'application/octet-stream' })
  await storeApi.openProof({ id: '5', name: 'e.pdf', mimeType: 'application/pdf' })
  assert.deepEqual(openedDocs, ['docx', 'xlsx', 'pptx', 'doc', 'pdf'])

  let resolveExport
  let exportCalls = 0
  let identityRefreshes = 0
  const exportErrors = []
  let definition
  const api = {
    guard: () => true,
    request: async () => {
      identityRefreshes++
      return { role: 'admin', workScope: 'school' }
    },
    error: (error) => exportErrors.push(error.message),
    time: () => '',
    exportExcel: (url) => {
      exportCalls++
      assert.equal(url, '/api/admin/exports/work-records')
      return new Promise((resolve) => { resolveExport = resolve })
    },
  }
  const pagination = {
    loadList: async (target) => { target.setData({ loading: false }) },
    cancelList: () => {},
  }
  const workSource = fs.readFileSync(path.join(__dirname, '../pages/work-records/work-records.js'), 'utf8')
  vm.runInNewContext(workSource, { require: (m) => m.includes('pagination') ? pagination : api, wx: {}, Page: (v) => { definition = v } })
  const page = { ...definition, data: { ...definition.data }, setData(update) { Object.assign(this.data, update) } }

  // 非管理员或加载中不触发导出
  await page.exportData()
  assert.equal(exportCalls, 0)

  await page.onLoad({})
  assert.equal(identityRefreshes, 1)
  page.setData({ loading: true })
  await page.exportData()
  assert.equal(exportCalls, 0)
  page.setData({ loading: false })
  const pending = page.exportData()
  assert.equal(page.data.exporting, true)
  // 导出期间防重复触发并阻止筛选操作
  await page.exportData()
  assert.equal(exportCalls, 1)
  page.input({ currentTarget: { dataset: { field: 'q' } }, detail: { value: '干扰' } })
  assert.equal(page.data.q, '')
  page.onHide()
  page.visible = true
  resolveExport()
  await pending
  assert.equal(page.data.exporting, false)
  assert.equal(identityRefreshes, 2)

  // 导出失败时复位 exporting 并提示错误
  api.exportExcel = async () => { throw new Error('导出失败') }
  await page.exportData()
  assert.equal(page.data.exporting, false)
  assert.deepEqual(exportErrors, ['导出失败'])
})

test('原活动记录通知在双底栏下打开普通页面', async () => {
  let destination
  const api = {
    request: async () => ({ unreadCount: 0, readAt: 1, target: { tab: true, url: '/pages/record/record' } }),
    error: (error) => { throw error },
  }
  const wx = { navigateTo: ({ url }) => { destination = url } }
  let definition
  const source = fs.readFileSync(path.join(__dirname, '../pages/notifications/notifications.js'), 'utf8')
  vm.runInNewContext(source, {
    require: (module) => module.includes('pagination') ? {} : api,
    wx,
    Page: (value) => { definition = value },
  })
  const page = {
    ...definition,
    data: { ...definition.data, rows: [{ id: 7 }], loading: false, busy: false },
    setData(update) { Object.assign(this.data, update) },
  }
  await page.open({ currentTarget: { dataset: { id: 7 } } })
  assert.equal(destination, '/pages/record/record')
  assert.equal(page.data.rows[0].readAt, 1)
})

test('管理筛选未提交时翻页沿用已查询条件，重置后清空条件', async () => {
  const paths = []
  let definition
  const api = { guard: () => true, request: async () => ({ role: 'admin', workScope: 'school' }), time: () => '' }
  const pagination = { loadList: async (page, client, options) => { paths.push(options.path) } }
  const source = fs.readFileSync(path.join(__dirname, '../pages/work-records/work-records.js'), 'utf8')
  vm.runInNewContext(source, {
    require: (module) => module.includes('pagination') ? pagination : api,
    wx: {}, Page: (value) => { definition = value },
  })
  const page = { ...definition, data: { ...definition.data }, setData(update) { Object.assign(this.data, update) } }
  await page.onLoad({})
  page.input({ currentTarget: { dataset: { field: 'department' } }, detail: { value: '一院' } })
  page.input({ currentTarget: { dataset: { field: 'q' } }, detail: { value: '张老师' } })
  await page.search()
  page.input({ currentTarget: { dataset: { field: 'department' } }, detail: { value: '二院' } })
  await page.more()
  assert.equal(paths[1], paths[2])
  assert.match(decodeURIComponent(paths[2]), /department=一院/)
  assert.match(decodeURIComponent(paths[2]), /q=张老师/)
  await page.search()
  assert.match(decodeURIComponent(paths[3]), /department=二院/)
  await page.reset()
  assert.equal(paths[4], '/api/work-records')
  assert.equal(page.data.from, '')
  assert.equal(page.data.to, '')
  assert.equal(page.data.q, '')
})

test('管理员权限变更后返回记录页刷新范围并清除失效筛选', async () => {
  const paths = []
  let scope = 'school'
  let definition
  const api = { guard: () => true, request: async () => ({ role: 'admin', workScope: scope, department: '一院' }), time: () => '' }
  const pagination = {
    loadList: async (page, client, options) => { paths.push(options.path) },
    cancelList: () => {},
  }
  const source = fs.readFileSync(path.join(__dirname, '../pages/work-records/work-records.js'), 'utf8')
  vm.runInNewContext(source, { require: (module) => module.includes('pagination') ? pagination : api, wx: {}, Page: (value) => { definition = value } })
  const page = { ...definition, data: { ...definition.data }, setData(update) { Object.assign(this.data, update) } }
  await page.onLoad({})
  page.input({ currentTarget: { dataset: { field: 'department' } }, detail: { value: '二院' } })
  await page.search()
  page.setData({ rows: [{ description: '上一授权范围的记录' }] })
  page.onHide()
  scope = 'department'
  const refresh = page.onShow()
  assert.equal(page.data.rows.length, 0)
  assert.equal(page.data.admin, false)
  await refresh
  assert.equal(page.data.workScope, 'department')
  assert.equal(page.data.ownDepartment, '一院')
  assert.equal(page.data.department, '')
  assert.equal(paths.at(-1), '/api/work-records')
})

test('记录页身份请求期间离开再返回时重新加载，忽略旧响应', async () => {
  const pending = []
  let loads = 0
  let definition
  const api = {
    guard: () => true,
    request: () => new Promise((resolve) => pending.push(resolve)),
    error: (error) => { throw error },
    time: () => '',
  }
  const pagination = { loadList: async () => { loads++ }, cancelList: () => {} }
  const source = fs.readFileSync(path.join(__dirname, '../pages/work-records/work-records.js'), 'utf8')
  vm.runInNewContext(source, { require: (module) => module.includes('pagination') ? pagination : api, wx: {}, Page: (value) => { definition = value } })
  const page = { ...definition, data: { ...definition.data }, setData(update) { Object.assign(this.data, update) } }
  const firstLoad = page.onLoad({})
  page.onShow()
  assert.equal(pending.length, 1)
  page.onHide()
  const secondLoad = page.onShow()
  assert.equal(pending.length, 2)
  pending[1]({ role: 'admin', workScope: 'department', department: '新学院' })
  await secondLoad
  pending[0]({ role: 'admin', workScope: 'school', department: '旧部门' })
  await firstLoad
  assert.equal(page.data.workScope, 'department')
  assert.equal(page.data.ownDepartment, '新学院')
  assert.equal(loads, 1)
})

test('旧会话的失败响应不会清除新登录会话', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../utils/store.js'), 'utf8')
  const callbacks = []
  let token = 'old-token'
  let redirects = 0
  const wx = {
    getStorageSync: () => token,
    setStorageSync: (key, value) => { token = value },
    removeStorageSync: () => { token = '' },
    request: (options) => callbacks.push(options.success),
    downloadFile: (options) => callbacks.push(options.success),
    showToast: () => {},
    reLaunch: () => { redirects++ },
  }
  const module = { exports: {} }
  vm.runInNewContext(source, { wx, module, Date, Number, Error, Promise, encodeURIComponent })
  const api = module.exports
  const pendingRequest = api.request('/api/work-records').catch(() => {})
  const pendingPhoto = api.openProof({ id: 'one', mimeType: 'image/jpeg' }, true).catch(() => {})
  const pendingExport = api.exportExcel('/api/my/exports/annual').catch(() => {})
  api.setToken('new-token')
  for (const callback of callbacks) callback({ statusCode: 401, data: {} })
  await Promise.all([pendingRequest, pendingPhoto, pendingExport])
  assert.equal(token, 'new-token')
  callbacks.length = 0
  api.setToken('old-token')
  const oldPasswordCheck = api.request('/api/work-records').catch((error) => api.error(error))
  api.setToken('new-token')
  callbacks[0]({ statusCode: 403, data: { code: 'PASSWORD_CHANGE_REQUIRED' } })
  await oldPasswordCheck
  assert.equal(redirects, 0)
  callbacks.length = 0
  const currentPasswordCheck = api.request('/api/work-records').catch((error) => api.error(error))
  callbacks[0]({ statusCode: 403, data: { code: 'PASSWORD_CHANGE_REQUIRED' } })
  await currentPasswordCheck
  assert.equal(redirects, 1)
  callbacks.length = 0
  const currentRequest = api.request('/api/work-records').catch(() => {})
  callbacks[0]({ statusCode: 401, data: {} })
  await currentRequest
  assert.equal(token, '')
})

test('密码长度 8—128 前后端校验及提示文案一致', async () => {
  const { encodePassword } = require('./auth')
  const { validateRows } = require('./roster')
  await assert.rejects(() => encodePassword('1234567'), /8—128/)
  assert.throws(
    () => validateRows([{ id: 'u1', name: '甲', department: '一院', initialPassword: '1234567' }]),
    /8—128/,
  )
  assert.equal(
    validateRows([{ id: 'u1', name: '甲', department: '一院', initialPassword: '12345678' }]).length,
    1,
  )

  for (const [file, pattern] of [
    ['../pages/password/password.wxml', /8—128 位/],
    ['../pages/users/users.wxml', /8—128 位/],
    ['../pages/user-import/user-import.wxml', /至少 8 位/],
  ]) {
    const wxml = fs.readFileSync(path.join(__dirname, file), 'utf8')
    assert.match(wxml, pattern)
    assert.doesNotMatch(wxml, /12—128|至少 12 位/)
  }

  const loginWxml = fs.readFileSync(path.join(__dirname, '../pages/login/login.wxml'), 'utf8')
  assert.match(loginWxml, /value="\{\{id\}\}"/)
})

test('reviews.js 审核认定学时校验与 work-record-form / self-training 表单校验拦截', async () => {
  // 1. reviews.js 认定学时校验
  const reviewErrors = []
  let modalCount = 0
  let postedBody = null
  const reviewApi = {
    error: (err) => reviewErrors.push(err.message),
    request: async (_url, _method, body) => { postedBody = body; return {} },
  }
  const reviewWx = {
    showToast: () => {},
    showModal: (opts) => {
      modalCount++
      opts.success && opts.success({ confirm: true })
    },
  }
  let reviewDef
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../pages/reviews/reviews.js'), 'utf8'), {
    require: (m) => m.includes('pagination') ? { loadList: async () => {} } : reviewApi,
    wx: reviewWx,
    Page: (v) => { reviewDef = v },
    Number, String, Math, JSON,
  })
  const reviewPage = { ...reviewDef, data: { ...reviewDef.data }, setData(u) { Object.assign(this.data, u) } }
  reviewPage.setData({
    records: [{ id: 'external:1', reviewId: 1, external: true, requestedHours: 2 }],
  })
  for (const bad of ['', '   ', 'abc', '0', '-1', '60001', '1.234']) {
    reviewPage.inputHours({ currentTarget: { dataset: { id: 'external:1' } }, detail: { value: bad } })
    reviewPage.review({ currentTarget: { dataset: { id: 'external:1', status: 'approved' } } })
  }
  assert.equal(modalCount, 0)
  assert.equal(reviewErrors.length, 7)

  reviewPage.inputHours({ currentTarget: { dataset: { id: 'external:1' } }, detail: { value: '2.5' } })
  reviewPage.review({ currentTarget: { dataset: { id: 'external:1', status: 'approved' } } })
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(modalCount, 1)
  assert.equal(postedBody.creditHours, 2.5)

  // 2. work-record-form 无效类型与空白字段校验
  const formToasts = []
  let backCount = 0
  let formRequests = 0
  const formApi = {
    guard: () => true,
    time: () => '2026-11-27 10:00',
    error: (err) => { throw err },
    request: async () => { formRequests++; return { id: 1 } },
  }
  const formWx = {
    getLocation: () => {},
    showToast: ({ title }) => formToasts.push(title),
    navigateBack: () => { backCount++ },
    reLaunch: () => {},
  }
  const badKindPage = loadPage('pages/work-record-form/work-record-form.js', formApi, formWx)
  badKindPage.onLoad({ kind: 'unknown' })
  assert.equal(backCount, 1)
  assert.match(formToasts[0], /无效/)
  await badKindPage.submit()
  assert.equal(formRequests, 0)

  const validForm = loadPage('pages/work-record-form/work-record-form.js', formApi, formWx)
  validForm.onLoad({ kind: 'room' })
  validForm.inputLocation({ detail: { value: '   ' } })
  validForm.inputDescription({ detail: { value: '内容' } })
  await validForm.submit()
  assert.equal(formRequests, 0)
  assert.match(formToasts.at(-1), /地点/)

  validForm.inputLocation({ detail: { value: '1号楼' } })
  validForm.inputDescription({ detail: { value: '   ' } })
  await validForm.submit()
  assert.equal(formRequests, 0)
  assert.match(formToasts.at(-1), /工作内容/)

  // 3. self-training 字段校验与 pagination-bar 组件事件触发
  const selfErrors = []
  let selfRequests = 0
  const selfApi = {
    guard: () => true,
    error: (err) => selfErrors.push(err.message),
    request: async () => { selfRequests++; return { id: 1 } },
  }
  let selfDef
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../pages/self-training/self-training.js'), 'utf8'), {
    require: () => selfApi,
    wx: { showToast: () => {} },
    Page: (v) => { selfDef = v },
    Date, Number, String, Math,
  })
  const selfPage = {
    ...selfDef,
    data: JSON.parse(JSON.stringify(selfDef.data)),
    setData(u) {
      for (const [k, v] of Object.entries(u)) {
        if (k.startsWith('form.')) this.data.form[k.slice(5)] = v
        else this.data[k] = v
      }
    },
  }
  await selfPage.submit()
  assert.equal(selfRequests, 0)
  assert.match(selfErrors[0], /活动名称/)

  let barDef
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/pagination-bar/pagination-bar.js'), 'utf8'), {
    Component: (v) => { barDef = v },
  })
  const triggered = []
  const bar = { ...barDef.methods, triggerEvent: (name) => triggered.push(name) }
  bar.previous()
  bar.more()
  assert.deepEqual(triggered, ['previous', 'more'])
  assert.equal(barDef.properties.showTotal.value, false)
  assert.equal(barDef.properties.hasPrevious.value, false)
})
