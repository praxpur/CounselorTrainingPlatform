const api = require('../../utils/store')
Component({
  options: { styleIsolation: 'apply-shared' },
  properties: { files: { type: Array, value: [] }, editable: { type: Boolean, value: false }, photosOnly: { type: Boolean, value: false } },
  data: { uploading: false, pendingFiles: [] },
  methods: {
    addPhotos() {
      if (this.data.uploading || this.data.pendingFiles.length || this.data.files.length >= 5) return
      wx.chooseMedia({
        count: 5 - this.data.files.length,
        mediaType: ['image'],
        sourceType: ['album', 'camera'],
        success: (result) => this.uploadFiles(result.tempFiles.map((file, index) => ({
          path: file.tempFilePath,
          size: file.size,
          name: `照片-${Date.now()}-${index + 1}`,
        }))),
        fail: (error) => {
          if (!String(error.errMsg || '').toLowerCase().includes('cancel'))
            api.error(new Error('无法打开相机或相册，请检查权限或稍后重试'))
        },
      })
    },
    addFile() {
      if (this.data.uploading || this.data.pendingFiles.length || this.data.files.length >= 5) return
      wx.chooseMessageFile({
        count: 5 - this.data.files.length,
        type: 'all',
        success: (result) => this.uploadFiles(result.tempFiles),
        fail: (error) => {
          if (!String(error.errMsg || '').toLowerCase().includes('cancel'))
            api.error(new Error('无法打开文件选择，请稍后重试'))
        },
      })
    },
    addPdf() {
      return this.addFile()
    },
    async uploadFiles(selectedFiles) {
      this.setData({ uploading: true })
      this.triggerEvent('busy', { busy: true })
      const files = [...this.data.files]
      let index = 0
      try {
        for (; index < selectedFiles.length; index++) {
          const file = selectedFiles[index]
          if (file.size > 5 * 1024 * 1024) throw new Error('单份材料不能超过 5 MB')
          files.push(await api.uploadProof(file.path, file.name, this.data.photosOnly))
          this.triggerEvent('change', { files: [...files] })
        }
        this.setData({ pendingFiles: [] })
      } catch (error) {
        this.setData({ pendingFiles: selectedFiles.slice(index) })
        api.error(error)
      } finally {
        this.setData({ uploading: false })
        this.triggerEvent('busy', { busy: this.data.pendingFiles.length > 0 })
      }
    },
    retry() {
      if (!this.data.uploading && this.data.pendingFiles.length) return this.uploadFiles(this.data.pendingFiles)
    },
    clearPending() {
      if (!this.data.uploading) {
        this.setData({ pendingFiles: [] })
        this.triggerEvent('busy', { busy: false })
      }
    },
    remove(event) {
      if (this.data.uploading) return
      this.triggerEvent('change', {
        files: this.data.files.filter((file) => file.id !== event.currentTarget.dataset.id),
      })
    },
    async open(event) {
      const file = this.data.files.find((value) => value.id === event.currentTarget.dataset.id)
      if (!file) return
      try {
        await api.openProof(file, this.data.photosOnly)
      } catch (error) {
        api.error(error)
      }
    },
  },
})
