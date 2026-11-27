const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')

test('小程序页面逻辑与真实 HTTP 服务完成记录和权限流程', { timeout: 15000 }, async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'work-flow-test-'))
  process.env.NODE_ENV = 'production'
  process.env.DB_PATH = path.join(temp, 'source.db')
  process.env.UPLOAD_DIR = path.join(temp, 'uploads')
  let { server, db } = require('./server')
  let closed = false
  const { encodePassword } = require('./auth')
  const password = 'test-only-password'
  const encoded = await encodePassword(password)
  for (const [id, name, department, role] of [
    ['owner', '辅导员甲', '一院', 'counselor'],
    ['college', '学院管理员', '一院', 'admin'],
    ['other', '其他学院管理员', '二院', 'admin'],
    ['school', '校级管理员', '学工处', 'admin'],
  ]) {
    db.prepare('INSERT INTO users(id,name,department,role) VALUES(?,?,?,?)').run(id, name, department, role)
    db.prepare('INSERT INTO credentials(user_id,password_hash,must_change) VALUES(?,?,0)').run(id, encoded)
  }
  db.prepare("INSERT INTO work_admin_scopes(user_id,scope) VALUES('school','school')").run()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  let base = 'http://127.0.0.1:' + server.address().port
  const photoBytes = await fs.readFile(path.join(__dirname, '../assets/brand/shenghua-square.jpg'))
  let token = ''
  let selected
  let previewBytes
  let lastNavigation
  const wx = {
    getStorageSync: () => token,
    setStorageSync: (key, value) => { token = value },
    removeStorageSync: () => { token = '' },
    reLaunch: ({ url }) => { lastNavigation = url },
    navigateBack: () => { lastNavigation = 'back' },
    showToast: () => {},
    getLocation: ({ success }) => success({ latitude: 36.6, longitude: 117.0 }),
    chooseMedia: (options) => {
      assert.deepEqual([...options.sourceType], ['album', 'camera'])
      selected = options.success({ tempFiles: [{ tempFilePath: 'selected-image', size: photoBytes.length }] })
    },
    getFileSystemManager: () => ({
      readFile: ({ filePath, success }) => {
        assert.equal(filePath, 'selected-image')
        success({ data: photoBytes })
      },
    }),
    request: (options) => {
      const target = new URL(options.url)
      const headers = options.header || {}
      const binary = headers['Content-Type'] === 'application/octet-stream'
      const hasBody = options.method !== 'GET' && options.data !== undefined
      const body = hasBody ? (binary ? options.data : JSON.stringify(options.data)) : undefined
      if (hasBody && !binary) headers['Content-Type'] = 'application/json'
      fetch(base + target.pathname + target.search, { method: options.method, headers, body })
        .then(async (response) => options.success({ statusCode: response.status, data: await response.json() }))
        .catch((error) => options.fail({ errMsg: error.message }))
    },
    downloadFile: (options) => {
      const target = new URL(options.url)
      fetch(base + target.pathname + target.search, { headers: options.header })
        .then(async (response) => {
          previewBytes = Buffer.from(await response.arrayBuffer())
          options.success({ statusCode: response.status, tempFilePath: 'downloaded-image' })
        })
        .catch((error) => options.fail({ errMsg: error.message }))
    },
    previewImage: ({ urls, success }) => { assert.equal(urls[0], 'downloaded-image'); success() },
  }
  const storeModule = { exports: {} }
  const root = path.resolve(__dirname, '..')
  const source = async (filename) => fs.readFile(path.join(root, filename), 'utf8')
  vm.runInNewContext(await source('utils/store.js'), { wx, module: storeModule, encodeURIComponent, Date, Number, Error, Promise })
  const api = storeModule.exports
  const pagination = require('../utils/pagination')
  async function page(filename) {
    let definition
    vm.runInNewContext(await source(filename), {
      wx, Page: (value) => { definition = value },
      require: (name) => name.includes('pagination') ? pagination : api,
      Date, Math, encodeURIComponent,
    })
    return { ...definition, data: { ...definition.data }, setData(update) { Object.assign(this.data, update) } }
  }
  async function login(id) {
    const loginPage = await page('pages/login/login.js')
    loginPage.setData({ id, password })
    await loginPage.login()
    assert.equal(lastNavigation, '/pages/index/index')
    assert.ok(token)
  }
  try {
    await login('owner')
    const form = await page('pages/work-record-form/work-record-form.js')
    form.onLoad({ kind: 'room' })
    form.inputDescription({ detail: { value: '检查宿舍' } })
    let componentDefinition
    vm.runInNewContext(await source('components/proof-files/proof-files.js'), {
      wx, require: () => api, Component: (value) => { componentDefinition = value }, Date,
    })
    const component = {
      ...componentDefinition.methods,
      data: { ...componentDefinition.data, files: [], photosOnly: true },
      setData(update) { Object.assign(this.data, update) },
      triggerEvent(name, detail) {
        if (name === 'change') { this.data.files = detail.files; form.changeFiles({ detail }) }
        if (name === 'busy') form.busy({ detail })
      },
    }
    component.addPhotos()
    await selected
    assert.equal(form.data.files.length, 1)
    await form.submit()
    assert.equal(lastNavigation, 'back')
    const ownerList = await page('pages/work-records/work-records.js')
    await ownerList.onLoad({ kind: 'room' })
    assert.equal(ownerList.data.rows.length, 1)
    assert.equal(ownerList.data.rows[0].description, '检查宿舍')
    assert.equal(ownerList.data.rows[0].files.length, 1)
    const photo = ownerList.data.rows[0].files[0]
    await login('college')
    const collegeList = await page('pages/work-records/work-records.js')
    await collegeList.onLoad({})
    assert.equal(collegeList.data.workScope, 'department')
    assert.equal(collegeList.data.rows.length, 1)
    await api.openProof(photo, true)
    assert.deepEqual(previewBytes, photoBytes)
    await login('other')
    const otherList = await page('pages/work-records/work-records.js')
    await otherList.onLoad({})
    assert.equal(otherList.data.rows.length, 0)
    await assert.rejects(api.openProof(photo, true), /无访问权限/)
    await login('school')
    const schoolList = await page('pages/work-records/work-records.js')
    await schoolList.onLoad({})
    assert.equal(schoolList.data.workScope, 'school')
    assert.equal(schoolList.data.rows.length, 1)
    await api.openProof(photo, true)
    assert.deepEqual(previewBytes, photoBytes)
    db.prepare("UPDATE users SET department='二院' WHERE id='owner'").run()
    await login('owner')
    const transferredForm = await page('pages/work-record-form/work-record-form.js')
    transferredForm.onLoad({ kind: 'class' })
    transferredForm.inputDescription({ detail: { value: '调动后查课' } })
    await transferredForm.submit()
    assert.equal(lastNavigation, 'back')
    await login('school')
    const { backupBundle, restoreBundle } = require('./maintenance')
    const bundle = await backupBundle({
      dbPath: process.env.DB_PATH,
      uploadDir: process.env.UPLOAD_DIR,
      backupDir: path.join(temp, 'backups'),
    })
    await new Promise((resolve) => server.close(resolve))
    db.close()
    closed = true
    const restoredDb = path.join(temp, 'restored.db')
    const restoredUploads = path.join(temp, 'restored-uploads')
    await restoreBundle({ bundle: bundle.directory, dbPath: restoredDb, uploadDir: restoredUploads })
    process.env.DB_PATH = restoredDb
    process.env.UPLOAD_DIR = restoredUploads
    delete require.cache[require.resolve('./server')]
    const restoredService = require('./server')
    server = restoredService.server
    db = restoredService.db
    closed = false
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = 'http://127.0.0.1:' + server.address().port
    const restoredSchoolList = await page('pages/work-records/work-records.js')
    await restoredSchoolList.onLoad({})
    assert.equal(restoredSchoolList.data.workScope, 'school')
    assert.equal(restoredSchoolList.data.rows.length, 2)
    const restoredOldRecord = restoredSchoolList.data.rows.find((row) => row.description === '检查宿舍')
    assert.equal(restoredOldRecord.department, '一院')
    await api.openProof(restoredOldRecord.files[0], true)
    assert.deepEqual(previewBytes, photoBytes)
    await login('college')
    const restoredCollegeList = await page('pages/work-records/work-records.js')
    await restoredCollegeList.onLoad({})
    assert.equal(restoredCollegeList.data.workScope, 'department')
    assert.equal(restoredCollegeList.data.rows.length, 1)
    assert.equal(restoredCollegeList.data.rows[0].description, '检查宿舍')
    await api.openProof(photo, true)
    assert.deepEqual(previewBytes, photoBytes)
    await login('other')
    const restoredOtherList = await page('pages/work-records/work-records.js')
    await restoredOtherList.onLoad({})
    assert.equal(restoredOtherList.data.rows.length, 1)
    assert.equal(restoredOtherList.data.rows[0].description, '调动后查课')
    await assert.rejects(api.openProof(photo, true), /无访问权限/)
  } finally {
    if (!closed) {
      await new Promise((resolve) => server.close(resolve))
      db.close()
    }
    await fs.rm(temp, { recursive: true, force: true })
  }
})
