import { dlopen, FFIType } from 'bun:ffi'

import { execFile, type Exec } from './controller'

/**
 * Wine's desktop window (`explorer /desktop`) is a full-screen, override-redirect child of the X root.
 * Wine raises it now and then, and from then on it sits above KakaoTalk's frame: the X server's hit test
 * names it for every point, no client the window manager lists owns it, and `windowAt` refuses every click
 * as "the window under the pointer cannot be identified". Openbox cannot repair that, because it never
 * lists an override-redirect window in its own stacking order and so thinks KakaoTalk is already on top,
 * and the agent cannot click the frame to raise it. Keeping the desktop window at the bottom fixes it.
 */

export interface RootWindow {
  id: string
  x: number
  y: number
  width: number
  height: number
}

const WINDOW_LINE = /^( *)(0x[0-9a-fA-F]+)\b.*\s(\d+)x(\d+)\+(-?\d+)\+(-?\d+)\s+\+-?\d+\+-?\d+\s*$/

/** The root window's children in `xwininfo -root -tree` output, top-most first (the order xwininfo prints them). */
export function rootWindows(tree: string): RootWindow[] {
  const windows: RootWindow[] = []
  let rootIndent: number | undefined
  for (const line of tree.split('\n')) {
    const m = WINDOW_LINE.exec(line)
    if (m === null) continue
    const indent = m[1]!.length
    rootIndent ??= indent
    if (indent !== rootIndent) continue
    windows.push({ id: m[2]!, x: Number(m[5]), y: Number(m[6]), width: Number(m[3]), height: Number(m[4]) })
  }
  return windows
}

/** The full-screen root child that sits above another root window, or null when none does. */
export function fullScreenWindowAboveOthers(tree: string, screen: { width: number; height: number }): string | null {
  const windows = rootWindows(tree)
  const index = windows.findIndex(
    (w) => w.x === 0 && w.y === 0 && w.width === screen.width && w.height === screen.height,
  )
  return index >= 0 && index < windows.length - 1 ? windows[index]!.id : null
}

export type LowerWindow = (display: string, id: string) => void

/**
 * Lowers Wine's desktop window to the bottom when it sits above another window. Returns its id when it
 * lowered it. A managed window that fills the screen has the same size, so the candidate must also be
 * override-redirect, which a frame the window manager draws never is.
 */
export async function lowerWineDesktopOnce(
  display: string,
  screen: { width: number; height: number },
  exec: Exec = execFile,
  lower: LowerWindow = lowerWindow,
): Promise<string | null> {
  const env = { ...process.env, DISPLAY: display }
  const tree = await exec('xwininfo', ['-root', '-tree'], { env })
  if (tree.code !== 0) throw new Error(`xwininfo -root -tree failed: ${tree.stderr.trim() || `exit ${tree.code}`}`)
  const id = fullScreenWindowAboveOthers(tree.stdout.toString('utf8'), screen)
  if (id === null) return null
  const info = await exec('xwininfo', ['-id', id], { env })
  if (info.code !== 0 || !/Override Redirect State: yes/.test(info.stdout.toString('utf8'))) return null
  lower(display, id)
  return id
}

/** XLowerWindow through libX11. A window manager cannot intercept it for an override-redirect window. */
export function lowerWindow(display: string, id: string): void {
  const { symbols, close } = dlopen('libX11.so.6', {
    XOpenDisplay: { args: [FFIType.ptr], returns: FFIType.ptr },
    XLowerWindow: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    XFlush: { args: [FFIType.ptr], returns: FFIType.i32 },
    XCloseDisplay: { args: [FFIType.ptr], returns: FFIType.i32 },
  })
  try {
    const dpy = symbols.XOpenDisplay(Buffer.from(`${display}\0`))
    if (dpy === null) throw new Error(`cannot open X display ${display}`)
    symbols.XLowerWindow(dpy, BigInt(id))
    symbols.XFlush(dpy)
    symbols.XCloseDisplay(dpy)
  } finally {
    close()
  }
}

async function main(): Promise<void> {
  const display = process.env.DISPLAY ?? ':99'
  const geometry = /^(\d+)x(\d+)/.exec(process.env.SCREEN_GEOMETRY ?? '')
  if (geometry === null) throw new Error('SCREEN_GEOMETRY must look like 1280x800x24')
  const screen = { width: Number(geometry[1]), height: Number(geometry[2]) }
  let lastError = ''
  for (;;) {
    try {
      const id = await lowerWineDesktopOnce(display, screen)
      if (id !== null) console.log(`kakaotalk-desktop: lowered the Wine desktop window ${id} below KakaoTalk`)
      lastError = ''
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message !== lastError)
        console.error(`kakaotalk-desktop: keeping the Wine desktop window down failed: ${message}`)
      lastError = message
    }
    await Bun.sleep(1000)
  }
}

if (import.meta.main) await main()
