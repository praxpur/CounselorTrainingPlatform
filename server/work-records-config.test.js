const test = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')
const path = require('node:path')
const { validateProduction } = require('../deploy/check-runtime')

test('生产预检与服务端对照片额度使用相同规则', () => {
  const root = path.join(os.tmpdir(), 'counselor-preflight-check')
  const environment = {
    NODE_ENV: 'production', HOST: '127.0.0.1',
    DB_PATH: path.join(root, 'training.db'),
    UPLOAD_DIR: path.join(root, 'uploads'),
    BACKUP_DIR: path.join(root, 'backups'),
  }
  const runtime = '22.16.0'
  const sqlite = { backup() {} }
  assert.deepEqual(validateProduction(environment, runtime, sqlite), { valid: true })
  for (const key of ['WORK_PHOTO_MAX_FILES', 'WORK_PHOTO_MAX_BYTES']) {
    for (const invalid of ['0', '-1', '1.5', 'abc', '9007199254740992']) {
      assert.throws(() => validateProduction({ ...environment, [key]: invalid }, runtime, sqlite), new RegExp(key))
    }
    assert.deepEqual(validateProduction({ ...environment, [key]: '10' }, runtime, sqlite), { valid: true })
  }
})
