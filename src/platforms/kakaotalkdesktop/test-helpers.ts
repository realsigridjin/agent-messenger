import { readdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import type Anthropic from '@anthropic-ai/sdk'

import type { DesktopController, DesktopWindow, MouseButton, ScrollDirection } from './controller'
import { encodePng } from './image'

export function solidPng(width: number, height: number, rgb: [number, number, number] = [240, 240, 240]): Buffer {
  const data = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = rgb[0]
    data[i * 4 + 1] = rgb[1]
    data[i * 4 + 2] = rgb[2]
    data[i * 4 + 3] = 255
  }
  return encodePng({ width, height, data })
}

export const MAIN_WINDOW: DesktopWindow = { id: '1', name: '카카오톡', x: 0, y: 0, width: 1920, height: 1080 }

export class FakeDesktop implements DesktopController {
  verifyFocusedText?: DesktopController['verifyFocusedText']
  calls: { op: string; args: unknown[] }[] = []
  screens: Buffer[]
  /** Front to back: `windowAt` returns the first one that contains the point. */
  windows: DesktopWindow[] = [MAIN_WINDOW]
  /** The focused window; while more than one is queued, each call takes the next. */
  active: (DesktopWindow | null)[] = [MAIN_WINDOW]
  /** Where clicks and moves leave the pointer. */
  pointer: [number, number] = [960, 540]
  /** Ids `visibleWindowIds` reports; defaults to the ids of `windows`. */
  visible: string[] | undefined
  constructor(screens: Buffer[] = [solidPng(1920, 1080)]) {
    this.screens = screens
  }
  private log(op: string, ...args: unknown[]) {
    this.calls.push({ op, args })
  }
  async screenshot() {
    this.log('screenshot')
    return this.screens.length > 1 ? this.screens.shift()! : this.screens[0]!
  }
  async click(x: number | undefined, y: number | undefined, button: MouseButton, count: number, modifiers?: string) {
    this.log('click', x, y, button, count, modifiers)
    if (x !== undefined && y !== undefined) this.pointer = [x, y]
  }
  async move(x: number, y: number) {
    this.log('move', x, y)
    this.pointer = [x, y]
  }
  async mouseDown() {
    this.log('mouseDown')
  }
  async mouseUp() {
    this.log('mouseUp')
  }
  async drag(from: [number, number], to: [number, number], modifiers?: string) {
    this.log('drag', from, to, modifiers)
  }
  async scroll(direction: ScrollDirection, amount: number, at?: [number, number], modifiers?: string) {
    this.log('scroll', direction, amount, at, modifiers)
  }
  async typeText(text: string) {
    this.log('typeText', text)
    this.field = text
  }
  /** What `copyFocusedText` copies; `typeText` replaces it. */
  field: string | null = null
  async copyFocusedText(anchored: () => Promise<boolean>) {
    this.log('copyFocusedText')
    return (await anchored()) ? this.field : null
  }
  async pasteFile(path: string) {
    this.log('pasteFile', path)
  }
  async key(combo: string, repeat?: number) {
    this.log('key', combo, repeat)
  }
  async holdKey(combo: string, seconds: number) {
    this.log('holdKey', combo, seconds)
  }
  async cursorPosition(): Promise<[number, number]> {
    return this.pointer
  }
  async windowAt(x: number, y: number) {
    return this.windows.find((w) => x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height) ?? null
  }
  async visibleWindowIds() {
    return this.visible ?? this.windows.map((w) => w.id)
  }
  async window(id: string) {
    return this.windows.find((w) => w.id === id) ?? null
  }
  async activeWindow() {
    return (this.active.length > 1 ? this.active.shift() : this.active[0]) ?? null
  }
  async lowerPopupsAbove(over: DesktopWindow) {
    this.log('lowerPopupsAbove', over.id)
  }
}

export const VIEWER_DATE = '2026-12-09'
export const SAVE_DIALOG = '다른 이름으로 저장'

/**
 * A FakeDesktop with KakaoTalk's photo viewer: a double-click opens a viewer titled `<sender> <date>`,
 * without focus, as the app does; a click on a window this desktop opened focuses it. Ctrl+S in the viewer opens
 * the Save As dialog (focused), Return there writes the next of `files` to the typed `Z:` path with `.png` added,
 * and Escape closes the focused window.
 */
export class ViewerDesktop extends FakeDesktop {
  /** What a double-click opens: the viewer, nothing (a text bubble), or another window (a profile picture). */
  opens: 'viewer' | 'nothing' | 'profile' = 'viewer'
  /** Exact title of the window a double-click opens, overriding `opens` when set (e.g. a group sender or bad title). */
  viewerTitle: string | undefined
  /** Left edge of the opened viewer window (negative when KakaoTalk places it partly off-screen). */
  viewerX = 100
  /** What the save directory held each time the dialog was about to write a file. */
  dirAtSave: string[][] = []
  /** True: the focus goes back to the window behind right after the path is typed. */
  losesFocusAfterTyping = false
  /** A window drawn over every window this desktop opens, as a popup over the viewer would be. */
  coveredBy: DesktopWindow | null = null
  /** The title and focus of the window Ctrl+S opens in the viewer. */
  dialogTitle = SAVE_DIALOG
  dialogTakesFocus = true
  private typed = ''
  private nextId = 100
  constructor(readonly files: Buffer[]) {
    super()
  }
  private open(name: string, focus: boolean, x = 100) {
    const win = { id: String(this.nextId++), name, x, y: 100, width: 565, height: 510 }
    this.windows = [win, ...this.windows]
    if (focus) this.active = [win]
  }
  private closeFocused() {
    const win = this.active[0]
    if (!win) return
    this.windows = this.windows.filter((w) => w.id !== win.id)
    this.active = [this.windows[0] ?? null]
  }
  override async windowAt(x: number, y: number) {
    const under = await super.windowAt(x, y)
    const c = this.coveredBy
    if (
      c !== null &&
      under !== null &&
      Number(under.id) >= 100 &&
      x >= c.x &&
      x < c.x + c.width &&
      y >= c.y &&
      y < c.y + c.height
    ) {
      return c
    }
    return under
  }
  override async click(
    x: number | undefined,
    y: number | undefined,
    button: MouseButton,
    count: number,
    modifiers?: string,
  ) {
    const under = x === undefined || y === undefined ? null : await this.windowAt(x, y)
    await super.click(x, y, button, count, modifiers)
    if (under === null) return
    if (count === 1 && Number(under.id) >= 100) this.active = [under]
    if (count !== 2 || this.opens === 'nothing') return
    const title = this.viewerTitle ?? (this.opens === 'viewer' ? `${under.name} ${VIEWER_DATE}` : '프로필')
    this.open(title, false, this.viewerX)
  }
  override async typeText(text: string) {
    await super.typeText(text)
    this.typed = text
    if (this.losesFocusAfterTyping) this.active = [this.windows[1] ?? null]
  }
  override async key(combo: string, repeat?: number) {
    await super.key(combo, repeat)
    const win = this.active[0]
    if (combo === 'ctrl+s' && win?.name.endsWith(` ${VIEWER_DATE}`)) this.open(this.dialogTitle, this.dialogTakesFocus)
    else if (combo === 'Return' && win?.name === SAVE_DIALOG) {
      const path = this.typed.slice('Z:'.length).replaceAll('\\', '/')
      this.dirAtSave.push(readdirSync(dirname(path)))
      writeFileSync(`${path}.png`, this.files.shift()!)
      this.closeFocused()
    } else if (combo === 'Escape') this.closeFocused()
  }
}

let n = 0
export function toolUse(name: string, input: unknown, toolset: string | null = 'computer'): Anthropic.ToolUseBlock {
  return {
    type: 'tool_use',
    id: `toolu_${++n}`,
    name,
    input,
    caller: { type: 'direct' },
    ...(toolset ? { toolset_name: toolset } : {}),
  } as Anthropic.ToolUseBlock
}

export function reply(content: Anthropic.ContentBlock[], stop: Anthropic.StopReason = 'tool_use'): Anthropic.Message {
  return {
    id: `msg_${++n}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-5-5',
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 50 },
  } as unknown as Anthropic.Message
}

/** A scripted Messages client: returns the queued replies in order and records requests. */
export class ScriptedClient {
  requests: Anthropic.MessageCreateParamsNonStreaming[] = []
  constructor(private readonly replies: Anthropic.Message[]) {}
  messages = {
    create: async (params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> => {
      this.requests.push(structuredClone(params))
      const next = this.replies.shift()
      if (!next) throw new Error('ScriptedClient: no more replies')
      return next
    },
  }
}

export const noSleep = async () => {}
