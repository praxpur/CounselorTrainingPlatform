function ensureWorkAccessSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS work_admin_scopes (
    user_id TEXT PRIMARY KEY REFERENCES users(id),
    scope TEXT NOT NULL CHECK(scope='school')
  )`)
}

function isSchoolWorkAdmin(db, user) {
  return user.role === 'admin' && Boolean(
    db.prepare("SELECT 1 FROM work_admin_scopes WHERE user_id=? AND scope='school'").get(user.id),
  )
}

function setWorkAdminScope(db, id, scope) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(id) ||
      !['school', 'department'].includes(scope))
    throw new Error('须提供有效的管理员工号和 school 或 department 范围')
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!db.prepare("SELECT id FROM users WHERE id=? AND role='admin'").get(id))
      throw new Error('管理员账号不存在')
    if (scope === 'school')
      db.prepare("INSERT INTO work_admin_scopes(user_id,scope) VALUES(?,'school') ON CONFLICT(user_id) DO UPDATE SET scope='school'").run(id)
    else db.prepare('DELETE FROM work_admin_scopes WHERE user_id=?').run(id)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

module.exports = { ensureWorkAccessSchema, isSchoolWorkAdmin, setWorkAdminScope }
