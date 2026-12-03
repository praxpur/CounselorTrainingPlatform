const api = require('../../utils/store')
const { loadList, cancelList } = require('../../utils/pagination')
const kinds = { dormitory: '查宿', room: '查寝', class: '查课' }

Page({
  data: { rows: [], kind: '', kindOptions: ['全部类型', '查宿', '查寝', '查课'], title: '日常工作记录', ready: false, admin: false, workScope: '', ownDepartment: '', department: '', q: '', from: '', to: '', errorMessage: '', loading: false, exporting: false },
  async onLoad(options = {}) {
    if (!api.guard()) return
    this.visible = true
    const kind = kinds[options.kind] ? options.kind : ''
    this.setData({ kind, title: kinds[kind] || '日常工作记录' })
    this.appliedFilters = { kind }
    this.initialized = true
    await this.refreshIdentity()
  },
  async refreshIdentity() {
    if (!api.guard() || this.data.exporting) return
    this.needsRefresh = false
    const epoch = (this.identityEpoch || 0) + 1
    this.identityEpoch = epoch
    this.identityPending = true
    this.setData({ errorMessage: '', loading: !this.data.ready && !this.data.rows.length })
    try {
      const user = await api.request('/api/me')
      if (this.identityEpoch !== epoch) return
      const admin = user.role === 'admin'
      const schoolWide = admin && user.workScope === 'school'
      const workScope = schoolWide ? 'school' : 'department'
      const ownDepartment = user.department || ''
      const identityChanged =
        this.data.ready &&
        (this.data.admin !== admin ||
          this.data.workScope !== workScope ||
          this.data.ownDepartment !== ownDepartment)
      if (!schoolWide && this.appliedFilters) delete this.appliedFilters.department
      this.setData({
        ready: true,
        admin,
        workScope,
        ownDepartment,
        ...(!schoolWide ? { department: '' } : {}),
        ...(identityChanged ? { rows: [] } : {}),
      })
      this.ready = true
      await this.load()
    } catch (error) {
      if (this.identityEpoch !== epoch) return
      this.setData({ errorMessage: error.message, loading: false })
      api.error(error)
    } finally {
      if (this.identityEpoch === epoch) this.identityPending = false
    }
  },
  onShow() {
    this.visible = true
    if (this.initialized && !this.identityPending && !this.data.exporting) return this.refreshIdentity()
  },
  onHide() {
    this.visible = false
    this.needsRefresh = true
    this.identityEpoch = (this.identityEpoch || 0) + 1
    this.identityPending = false
    cancelList(this, 'rows')
    this.setData({
      loading: false,
      ...(!this.data.exporting
        ? { rows: [], ready: false, admin: false, workScope: '', ownDepartment: '' }
        : {}),
    })
  },
  onUnload() {
    this.visible = false
    this.needsRefresh = false
    this.identityEpoch = (this.identityEpoch || 0) + 1
    this.identityPending = false
    cancelList(this, 'rows')
  },
  input(event) {
    if (this.data.exporting) return
    this.setData({ [event.currentTarget.dataset.field]: event.detail.value })
  },
  chooseKind(event) {
    if (this.data.exporting) return
    const kind = ['', 'dormitory', 'room', 'class'][Number(event.detail.value)]
    this.setData({ kind })
  },
  load(append = false) {
    if (this.data.exporting) return
    const params = []
    for (const [field, value] of Object.entries(this.appliedFilters || {})) {
      if (value) params.push(encodeURIComponent(field) + '=' + encodeURIComponent(value))
    }
    const path = '/api/work-records' + (params.length ? '?' + params.join('&') : '')
    return loadList(this, api, { path, field: 'rows', append, map: (row) => ({ ...row, kindText: kinds[row.kind], timeText: api.time(row.occurredAt), submittedText: api.time(row.createdAt) }) })
  },
  search() {
    if (this.data.exporting) return
    const { kind, department, q, from, to } = this.data
    this.appliedFilters = { kind, department, q, from, to }
    return this.load()
  },
  reset() {
    if (this.data.exporting) return
    this.setData({ kind: '', department: '', q: '', from: '', to: '' })
    this.appliedFilters = {}
    return this.load()
  },
  retry() {
    if (this.data.exporting) return
    if (this.ready) this.load(); else this.refreshIdentity()
  },
  more() { return this.load(true) },
  previous() { return this.load({ pageOffset: this.data.previousOffset }) },
  create() {
    if (!this.data.kind) return
    wx.navigateTo({ url: '/pages/work-record-form/work-record-form?kind=' + this.data.kind })
  },
  createByKind(event) {
    const kind = event.currentTarget.dataset.kind
    if (!kinds[kind]) return
    wx.navigateTo({ url: '/pages/work-record-form/work-record-form?kind=' + kind })
  },
  async exportData() {
    if (!this.data.admin || this.data.exporting || this.data.loading) return
    this.setData({ exporting: true })
    try {
      await api.exportExcel('/api/admin/exports/work-records')
    } catch (error) {
      api.error(error)
    } finally {
      this.setData({ exporting: false })
      if (this.visible && this.needsRefresh) await this.refreshIdentity()
    }
  },
})
