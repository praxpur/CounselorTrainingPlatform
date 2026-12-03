const api = require('../../utils/store')

Page({
  data: { user: null, activities: [], loading: true, pendingCount: 0, errorMessage: '' },
  onLoad() {
    // 首页兼作管理员工作台，身份确认前不能展示辅导员导航。
    wx.hideTabBar({ animation: false })
  },
  async onShow() {
    wx.hideTabBar({ animation: false })
    const requestId = (this.requestId || 0) + 1
    this.requestId = requestId
    this.pageVisible = true
    this.stopReviewTimer()
    if (!api.guard()) return
    this.setData({ loading: !this.data.user, errorMessage: '' })
    try {
      const user = await api.request('/api/me')
      if (!this.pageVisible || this.requestId !== requestId) return
      if (user.role === 'admin') {
        wx.hideTabBar({ animation: false })
        this.setData({ user, activities: [], loading: false })
        const refreshed = await this.refreshReviewCount(requestId)
        if (refreshed && this.pageVisible && this.requestId === requestId)
          this.reviewTimer = setInterval(() => this.refreshReviewCount(requestId), 30000)
      } else {
        wx.showTabBar({ animation: false })
        this.setData({ user })
        const result = await api.request('/api/activities?limit=5&offset=0')
        const activities = result.rows
        if (!this.pageVisible || this.requestId !== requestId) return
        this.setData({ activities: activities.slice(0, 5).map(api.format), loading: false })
      }
    } catch (e) {
      if (!this.pageVisible || this.requestId !== requestId) return
      this.setData({ loading: false, errorMessage: e.message })
      api.error(e)
    }
  },
  onHide() {
    this.pageVisible = false
    this.requestId = (this.requestId || 0) + 1
    this.stopReviewTimer()
  },
  onUnload() {
    this.pageVisible = false
    this.requestId = (this.requestId || 0) + 1
    this.stopReviewTimer()
  },
  stopReviewTimer() {
    if (this.reviewTimer) clearInterval(this.reviewTimer)
    this.reviewTimer = null
  },
  async refreshReviewCount(requestId = this.requestId) {
    if (!this.pageVisible || this.requestId !== requestId) return false
    try {
      const result = await api.request('/api/admin/review-count')
      if (!this.pageVisible || this.requestId !== requestId) return false
      this.setData({ pendingCount: result.pendingCount })
      return true
    } catch (error) {
      if (!this.pageVisible || this.requestId !== requestId) return false
      this.stopReviewTimer()
      return false
    }
  },
  open(e) {
    wx.navigateTo({ url: '/pages/course/detail?id=' + e.currentTarget.dataset.id })
  },
  more() {
    wx.navigateTo({ url: '/pages/course/list' })
  },
  logout() {
    wx.showModal({
      title: '退出登录',
      content: '确定退出当前账号吗？',
      success: async (result) => {
        if (!result.confirm) return
        try {
          await api.request('/api/logout', 'POST', {})
        } catch (e) {}
        api.clearToken()
        wx.reLaunch({ url: '/pages/login/login' })
      },
    })
  },
})
