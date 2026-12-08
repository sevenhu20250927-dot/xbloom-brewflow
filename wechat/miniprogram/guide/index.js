Page({
  zoom() {
    const file = wx.env.USER_DATA_PATH + '/skeletons-v197.png'
    const fail = () => wx.showToast({title:'大图打开失败，请重试',icon:'none'})
    const preview = () => wx.previewImage({urls:[file],current:file,fail})
    const fs = wx.getFileSystemManager()
    fs.access({path:file,success:preview,fail:() => {
      fs.copyFile({srcPath:'guide/skeletons-v197.png',destPath:file,success:preview,fail})
    }})
  },
})
