import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { createMiaBridge } from './bridge'

const bridge = createMiaBridge({
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  on: (channel, listener) => {
    const wrapped = (_event: unknown, payload: unknown): void => listener(payload)
    ipcRenderer.on(channel, wrapped)
    return () => {
      ipcRenderer.removeListener(channel, wrapped)
    }
  },
  getPathForFile: (file) => webUtils.getPathForFile(file)
})

contextBridge.exposeInMainWorld('mia', bridge)
