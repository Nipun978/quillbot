const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('quillbotDesktop', {
  isDesktop: true,
  pickFolder: (options = {}) => ipcRenderer.invoke('desktop:pickFolder', options),
  revealInExplorer: (targetPath) => ipcRenderer.invoke('desktop:revealInExplorer', targetPath),
  openExternal: (url) => ipcRenderer.invoke('desktop:openExternal', url),
  getAppInfo: () => ipcRenderer.invoke('desktop:getAppInfo')
});
