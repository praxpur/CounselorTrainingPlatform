Component({
  properties: {
    windowed: { type: Boolean, value: false },
    displayFrom: { type: Number, value: 0 },
    displayTo: { type: Number, value: 0 },
    total: { type: Number, value: -1 },
    showTotal: { type: Boolean, value: false },
    hasPrevious: { type: Boolean, value: false },
    hasMore: { type: Boolean, value: false },
    loading: { type: Boolean, value: false },
    disabled: { type: Boolean, value: false },
  },
  methods: {
    previous() {
      this.triggerEvent('previous')
    },
    more() {
      this.triggerEvent('more')
    },
  },
})
