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
}

/** Title of the Save As dialog in Korean and English builds. */
const SAVE_DIALOG_TITLES = new Set(['다른 이름으로 저장', 'Save As'])
/** Each wait (viewer, dialog, file, closing) looks this many times, this far apart: 15 s. */
const WAIT_TRIES = 75
const POLL_MS = 200

/**
 * Saves the photo at screen point `at` in the chat window `chat` with KakaoTalk's own viewer: a double-click
 * opens the viewer, Ctrl+S its Save As dialog, and the dialog gets a path in `ctx.dir`. Keys go only to windows
 * this step saw open and checked right before each key: the viewer is the new focused window titled
 * `<chat title> <date>`, the dialog the new focused window with the dialog's exact title, and the typed path is
 * ours, never the model's. The viewer, and a dialog an error left open, are closed with Escape while they have
 * focus. Returns the file and the viewer as it showed the photo.
 */
export async function savePhotoFromViewer(
  ctx: PhotoSaveContext,
  chat: DesktopWindow,
  at: [number, number],
): Promise<{ photo: SavedPhoto; shown: RgbaImage }> {
  const { desktop } = ctx
  const before = new Set(await desktop.visibleWindowIds())
  await ctx.beforeAction()
  await desktop.click(at[0], at[1], 'left', 2)
  const viewer = await newFocusedWindow(ctx, before, 'the photo viewer', (w) => w.name.startsWith(`${chat.name} `))
  let dialog: DesktopWindow | null = null
  try {
    const shown = crop(
      decodePng(await desktop.screenshot()),
      viewer.x,
      viewer.y,
      viewer.x + viewer.width,
      viewer.y + viewer.height,
    )
    await assertFocused(desktop, viewer)
    await ctx.beforeAction()
    await desktop.key('ctrl+s')
    dialog = await newFocusedWindow(ctx, new Set([...before, viewer.id]), 'its Save As dialog', (w) =>
      SAVE_DIALOG_TITLES.has(w.name),
    )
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

/** The window that takes focus after a step, which must be new and pass `is`. */
async function newFocusedWindow(
  ctx: PhotoSaveContext,
  before: ReadonlySet<string>,
  what: string,
  is: (w: DesktopWindow) => boolean,
): Promise<DesktopWindow> {
  for (let i = 0; i < WAIT_TRIES; i++) {
    const win = await ctx.desktop.activeWindow()
    if (win !== null && !before.has(win.id)) {
      if (is(win)) return win
      throw new KakaoDesktopError(`"${win.name}" opened instead of ${what}; it is not a photo.`, 'action_failed')
    }
    await ctx.sleep(POLL_MS)
  }
  throw new KakaoDesktopError(`${what} did not open; the region is not a photo.`, 'action_failed')
}

async function assertFocused(desktop: DesktopController, win: DesktopWindow): Promise<void> {
  const active = await desktop.activeWindow()
  if (active?.id === win.id) return
  throw new KakaoDesktopError(`"${win.name}" lost focus; nothing more was pressed.`, 'action_failed')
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

/** Escape to `win` while it has focus, until it is gone; a window that stays open is left to the task. */
async function closeWindow(ctx: PhotoSaveContext, win: DesktopWindow): Promise<void> {
  let pressed = false
  for (let i = 0; i < WAIT_TRIES; i++) {
    if (!(await ctx.desktop.visibleWindowIds()).includes(win.id)) return
    if (!pressed && (await ctx.desktop.activeWindow())?.id === win.id) {
      await ctx.desktop.key('Escape')
      pressed = true
    }
    await ctx.sleep(POLL_MS)
  }
}
