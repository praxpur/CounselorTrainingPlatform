const api = require('../../utils/store')
const kinds = { dormitory: '查宿', room: '查寝', class: '查课' }

Page({
  data: { kind: '', title: '', occurredAt: 0, timeText: '', location: '', locationSource: 'manual', description: '', files: [], uploading: false, saving: false },
  onLoad(options) {
    if (!api.guard() || !kinds[options.kind]) return
    const occurredAt = Date.now()
    this.requestId = `${occurredAt}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
    this.setData({ kind: options.kind, title: '新建' + kinds[options.kind], occurredAt, timeText: api.time(occurredAt) })
    this.locate()
  },
  onUnload() {
    this.locationVersion = (this.locationVersion || 0) + 1
  },
  locate() {
    const version = (this.locationVersion || 0) + 1
    this.locationVersion = version
    wx.getLocation({
      type: 'gcj02',
      success: (result) => {
        if (this.locationVersion !== version) return
        this.setData({
          location: `纬度 ${result.latitude.toFixed(6)}，经度 ${result.longitude.toFixed(6)}`,
          locationSource: 'location',
        })
      },
      fail: () => {
        if (this.locationVersion === version)
          wx.showToast({ title: '定位失败，请手填地点或重试', icon: 'none' })
      },
    })
  },
  chooseLocation() {
    const version = (this.locationVersion || 0) + 1
    this.locationVersion = version
    wx.chooseLocation({
      success: (result) => {
        if (this.locationVersion !== version) return
        const text = [result.name, result.address].filter(Boolean).join(' ').trim()
        const location = (text || (Number.isFinite(result.latitude) && Number.isFinite(result.longitude)
          ? `纬度 ${result.latitude.toFixed(6)}，经度 ${result.longitude.toFixed(6)}`
          : '')).slice(0, 200)
        if (!location) return
        this.setData({ location, locationSource: 'location' })
      },
      fail: (error) => {
        if (this.locationVersion === version && !String(error?.errMsg || '').toLowerCase().includes('cancel'))
          wx.showToast({ title: '无法打开地图选点，请检查定位权限或手填地点', icon: 'none' })
      },
    })
  },
  inputLocation(event) {
    this.locationVersion = (this.locationVersion || 0) + 1
    this.setData({ location: event.detail.value, locationSource: 'manual' })
  },
  inputDescription(event) { this.setData({ description: event.detail.value }) },
  changeFiles(event) { this.setData({ files: event.detail.files }) },
  busy(event) { this.setData({ uploading: event.detail.busy }) },
  async submit() {
    if (this.data.saving || this.data.uploading || this.saved) return
    this.locationVersion = (this.locationVersion || 0) + 1
    this.setData({ saving: true })
    try {
      await api.request('/api/work-records', 'POST', { requestId: this.requestId, kind: this.data.kind, occurredAt: this.data.occurredAt, location: this.data.location, locationSource: this.data.locationSource, description: this.data.description, proofIds: this.data.files.map((file) => file.id) })
      this.saved = true
      wx.showToast({ title: '保存成功' })
      wx.navigateBack()
    } catch (error) { api.error(error) }
    finally { this.setData({ saving: false }) }
  },
})
