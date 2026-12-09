import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'

import type { DesktopController, DesktopWindow } from './controller'
import { crop, decodePng, type RgbaImage } from './image'
import type { Sleep } from './pacing'
import { KakaoDesktopError } from './types'

/** A photo as KakaoTalk itself saves it (the file the chat holds, not a screen capture). */
export interface SavedPhoto {
  data: Buffer
  /** Extension the save dialog gave the file for its type, such as `png` or `jpg`. */
  ext: string
}

export interface PhotoSaveContext {
  desktop: DesktopController
  sleep: Sleep
  beforeAction: () => Promise<void>
  /** A directory only this task writes to; the file is saved there, read back and deleted. */
  dir: string
  /** The file's name without extension; the save dialog adds the extension of the photo's type. */
  name: string
  /** Display dimensions in real pixels, used to keep the focus click inside the visible part of a window. */
  screen: { width: number; height: number }
}

/**
 * Title of KakaoTalk's photo viewer: `<sender name> YYYY-MM-DD`. In a group chat (or for a photo the account owner
 * sent in a 1:1 chat), the prefix is the sender's name, not the chat window's title.
 */
const VIEWER_TITLE = /\S\s+\d{4}-\d{2}-\d{2}$/
/** Title of the Save As dialog in Korean and English builds. */
const SAVE_DIALOG_TITLES = new Set(['다른 이름으로 저장', 'Save As'])
/** Each wait (viewer, dialog, focus, file, closing) looks this many times, this far apart: 15 s. */
const WAIT_TRIES = 75
const POLL_MS = 200

/**
 * Saves the photo at screen point `at` in a chat window with KakaoTalk's own viewer: a double-click opens the viewer
 * (without focus), a click in its visible middle (on the photo) focuses it, Ctrl+S opens its Save As dialog, and the
 * dialog gets a path in `ctx.dir`. Input goes only to windows this step saw open: the viewer is the one new window
 * titled `<sender> YYYY-MM-DD`, the dialog the one new window with the dialog's exact title, each must have focus for
 * its keys (checked again right before Return), and the typed path is ours, never the model's. The viewer, and a
 * dialog an error left open, are closed with Escape. Returns the file and the viewer as it showed the photo.
 */
export async function savePhotoFromViewer(
  ctx: PhotoSaveContext,
  at: [number, number],
): Promise<{ photo: SavedPhoto; shown: RgbaImage }> {
  const { desktop } = ctx
  const before = new Set(await desktop.visibleWindowIds())
  await ctx.beforeAction()
  await desktop.click(at[0], at[1], 'left', 2)
  const viewer = await newWindow(ctx, before, 'the photo viewer', (w) => VIEWER_TITLE.test(w.name))
  let dialog: DesktopWindow | null = null
  try {
    const now = await focus(ctx, viewer)
    if (now === null) throw lostFocus(viewer)
    const shown = crop(decodePng(await desktop.screenshot()), now.x, now.y, now.x + now.width, now.y + now.height)
    await assertFocused(desktop, viewer)
    await ctx.beforeAction()
    await desktop.key('ctrl+s')
    dialog = await newWindow(ctx, new Set([...before, viewer.id]), 'its Save As dialog', (w) =>
      SAVE_DIALOG_TITLES.has(w.name),
    )
    if (!(await focused(ctx, dialog))) throw lostFocus(dialog)
    await desktop.key('ctrl+a')
    await desktop.typeText(`Z:${join(ctx.dir, ctx.name).replaceAll('/', '\\')}`)
    await assertFocused(desktop, dialog)
    await desktop.key('Return')
    const file = await savedFile(ctx)
    const data = readFileSync(file)
    rmSync(file)
    return { photo: { data, ext: extname(file).slice(1).toLowerCase() }, shown }
  } finally {
    if (dialog !== null) await closeWindow(ctx, dialog)
    await closeWindow(ctx, viewer)
  }
}

/** The one window that appeared since `before`, which must pass `is`. */
async function newWindow(
  ctx: PhotoSaveContext,
  before: ReadonlySet<string>,
  what: string,
  is: (w: DesktopWindow) => boolean,
): Promise<DesktopWindow> {
  for (let i = 0; i < WAIT_TRIES; i++) {
    const fresh = (await ctx.desktop.visibleWindowIds()).filter((id) => !before.has(id))
    const wins = (await Promise.all(fresh.map((id) => ctx.desktop.window(id)))).filter((w) => w !== null)
    if (wins.length === 1 && is(wins[0]!)) return wins[0]!
    // A newly visible window can still be untitled. Wait for its identity without sending it any input.
    if (fresh.length === 1 && wins.length === 1 && wins[0]?.name.trim() === '') {
      await ctx.sleep(POLL_MS)
      continue
    }
    if (wins.length > 0) {
      const names = wins.map((w) => `"${w.name}"`).join(', ')
      throw new KakaoDesktopError(`${names} opened instead of ${what}; that is not a photo.`, 'action_failed')
    }
    await ctx.sleep(POLL_MS)
  }
  throw new KakaoDesktopError(`${what} did not open; the region is not a photo.`, 'action_failed')
}

/**
 * Gives `win` the keyboard with a click in its middle, where it is now (a window can move), once that point is on
 * `win`: the app takes keys only after a click inside it, not on its title bar. The viewer's middle is its photo, and
 * the Save As dialog's its file list, where a click selects at most. Returns where `win` is, or null when the point
 * is not on it or it never gets focus.
 */
async function focus(ctx: PhotoSaveContext, win: DesktopWindow): Promise<DesktopWindow | null> {
  const now = await ctx.desktop.window(win.id)
  if (now === null) return null
  // KakaoTalk can place the photo viewer partly off-screen (e.g. negative X); click the middle of its visible part.
  const x0 = Math.max(0, now.x)
  const y0 = Math.max(0, now.y)
  const x1 = Math.min(ctx.screen.width, now.x + now.width)
  const y1 = Math.min(ctx.screen.height, now.y + now.height)
  if (x1 <= x0 || y1 <= y0) return null
  const x = Math.floor((x0 + x1) / 2)
  const y = Math.floor((y0 + y1) / 2)
  if ((await ctx.desktop.windowAt(x, y))?.id !== win.id) return null
  await ctx.beforeAction()
  await ctx.desktop.click(x, y, 'left', 1)
  return (await focused(ctx, win)) ? now : null
}

/** Whether `win` has focus within the wait. */
async function focused(ctx: PhotoSaveContext, win: DesktopWindow): Promise<boolean> {
  for (let i = 0; i < WAIT_TRIES; i++) {
    if ((await ctx.desktop.activeWindow())?.id === win.id) return true
    await ctx.sleep(POLL_MS)
  }
  return false
}

function lostFocus(win: DesktopWindow): KakaoDesktopError {
  return new KakaoDesktopError(`"${win.name}" does not have focus; nothing more was pressed.`, 'action_failed')
}

async function assertFocused(desktop: DesktopController, win: DesktopWindow): Promise<void> {
  if ((await desktop.activeWindow())?.id !== win.id) throw lostFocus(win)
}

/** The one file the dialog wrote to `ctx.dir`, once its size holds still between two looks. */
async function savedFile(ctx: PhotoSaveContext): Promise<string> {
  let last = -1
  for (let i = 0; i < WAIT_TRIES; i++) {
    const name = readdirSync(ctx.dir).find((f) => f === ctx.name || f.startsWith(`${ctx.name}.`))
    if (name !== undefined) {
      const path = join(ctx.dir, name)
      const size = statSync(path).size
      if (size > 0 && size === last) return path
      last = size
    }
    await ctx.sleep(POLL_MS)
  }
  throw new KakaoDesktopError('The Save As dialog wrote no file.', 'action_failed')
}

/**
 * Escape to `win` once it has focus (from a click in its middle when it lacks it), until it is gone. A window
 * that cannot get focus or does not close is left open for the task, which sees it on its next screenshot.
 */
async function closeWindow(ctx: PhotoSaveContext, win: DesktopWindow): Promise<void> {
  let pressed = false
  for (let i = 0; i < WAIT_TRIES; i++) {
    if (!(await ctx.desktop.visibleWindowIds()).includes(win.id)) return
    if (!pressed) {
      const ready = (await ctx.desktop.activeWindow())?.id === win.id || (await focus(ctx, win)) !== null
      if (!ready) return
      await ctx.desktop.key('Escape')
      pressed = true
    }
    await ctx.sleep(POLL_MS)
  }
}
