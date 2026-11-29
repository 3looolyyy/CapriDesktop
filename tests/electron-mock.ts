import { EventEmitter } from 'events'
export const app = { whenReady: () => Promise.resolve(), getPath: () => process.env.CAPRI_TEST_DATA!, getAppPath: () => process.cwd(), isPackaged: false, getVersion:()=> '1.0.4-mac.13' }
export const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(`test-only:${s}`),
  decryptString: (b: Buffer) => b.toString().replace(/^test-only:/, ''),
}
export const opened: string[] = []
export const shell = {
  openPath: async (file:string)=>{opened.push(file);return ''},
  openExternal: async (url: string) => {
    opened.push(url)
  },
}
export const powerMonitor=new EventEmitter()
let mediaStatus='denied'
export function setTestMediaStatus(status:string){mediaStatus=status}
export const systemPreferences = { isTrustedAccessibilityClient: () => false, getMediaAccessStatus: () => mediaStatus, askForMediaAccess: async () => false }
export class BrowserWindow extends EventEmitter {
  static getAllWindows() {
    return []
  }
}

// Synthetic images keep their original bytes; real resizing is checked in Electron.
export const nativeImage = {
  createFromBuffer: () => ({ getSize: () => ({ width: 0, height: 0 }) }),
}

// The Fortnite bot reads the primary display when it loads (agent-manager imports it)
const testDisplay = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }
export const screen = { getPrimaryDisplay: () => testDisplay, getAllDisplays: () => [testDisplay], getDisplayNearestPoint: () => testDisplay, getCursorScreenPoint: () => ({ x: 0, y: 0 }) }
