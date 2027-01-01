import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

import type { LowerWindow } from './desktop-stacking'
import { realSleep } from './pacing'
import { KakaoDesktopError } from './types'

export type MouseButton = 'left' | 'right' | 'middle'
export type ScrollDirection = 'up' | 'down' | 'left' | 'right'
type TextCheck = 'match' | 'mismatch' | 'unavailable'

/** A top-level X window, in screen pixels. */
export interface DesktopWindow {
  id: string
  name: string
  x: number
  y: number
  width: number
  height: number
  /** How much larger than its 100% layout KakaoTalk draws the window (1.5 at 144 DPI); 1 when absent. */
  uiScale?: number
}

/**
 * KakaoTalk's drawing scale at the DPI the container's entrypoint set. It knows two steps: 150% from
 * 144 DPI up, and 100% below that (120 DPI is ignored).
 */
export function uiScale(env: NodeJS.ProcessEnv): number {
  return Number(env.KAKAOTALK_DESKTOP_DPI) >= 144 ? 1.5 : 1
}

export const sameWindow = (before: DesktopWindow, now: DesktopWindow | null) =>
  now !== null &&
  before.id === now.id &&
  before.name === now.name &&
  before.x === now.x &&
  before.y === now.y &&
  before.width === now.width &&
  before.height === now.height

/** The desktop the agent drives, in real screen pixels. */
export interface DesktopController {
  screenshot(): Promise<Buffer>
  click(
    x: number | undefined,
    y: number | undefined,
    button: MouseButton,
    count: number,
    modifiers?: string,
  ): Promise<void>
  move(x: number, y: number): Promise<void>
  mouseDown(): Promise<void>
  mouseUp(): Promise<void>
  drag(from: [number, number], to: [number, number], modifiers?: string): Promise<void>
  scroll(direction: ScrollDirection, amount: number, at?: [number, number], modifiers?: string): Promise<void>
  typeText(text: string): Promise<void>
  verifyFocusedText?(expected: string, anchored: () => Promise<boolean>): Promise<TextCheck>
  /**
   * Selects all text in the focused field and returns an exact copy of it, leaving it selected; null when
   * `anchored` stops holding or nothing was copied, as from an empty field.
   */
  copyFocusedText(anchored: () => Promise<boolean>): Promise<string | null>
  /** Pastes the file at `path` (Ctrl+V) where the keyboard focus is, as a file copied in a file manager. */
  pasteFile(path: string): Promise<void>
  key(combo: string, repeat?: number): Promise<void>
  holdKey(combo: string, seconds: number): Promise<void>
  cursorPosition(): Promise<[number, number]>
  /** The topmost app window at a screen point, or null when none can be identified or an unmanaged window covers it. */
  windowAt(x: number, y: number): Promise<DesktopWindow | null>
  /** The app window that has keyboard focus, as `windowAt` names it, or null when there is none or it cannot be identified. */
  activeWindow(): Promise<DesktopWindow | null>
  /** Ids of the app windows visible now, the same ids `windowAt` and `activeWindow` give. */
  visibleWindowIds(): Promise<string[]>
  /** The app window with an id `visibleWindowIds` gave, as `windowAt` names it, or null when it is gone. */
  window(id: string): Promise<DesktopWindow | null>
  /**
   * Puts every popup stacked above the app window `over` (a tooltip, balloon or promotion the app
   * drew on top) underneath the app's windows, without sending the app any input.
   */
  lowerPopupsAbove(over: DesktopWindow): Promise<void>
}

export interface ExecResult {
  code: number
  stdout: Buffer
  stderr: string
}

export interface ExecOptions {
  input?: string | Buffer
  env?: NodeJS.ProcessEnv
  /** The child is killed and the call rejects after this long (default `DEFAULT_EXEC_TIMEOUT_MS`). */
  timeoutMs?: number
  /**
   * The program forks a child that outlives it (xclip keeps serving the clipboard).
   * Its stdout is not read, and a successful call finishes when the program itself
   * exits: waiting for the pipes to close would hang, since the child holds them. A
   * failed call waits for stderr, which no child holds when the fork never happened.
   */
  forks?: boolean
}

export type Exec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>

export const DEFAULT_EXEC_TIMEOUT_MS = 15_000

export const execFile: Exec = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const forks = opts.forks === true
    const child = spawn(cmd, args, {
      env: opts.env ?? process.env,
      stdio: forks ? ['pipe', 'ignore', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout?.on('data', (d: Buffer) => out.push(d))
    child.stderr?.on('data', (d: Buffer) => err.push(d))
    const timeoutMs = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new KakaoDesktopError(`${cmd} did not finish within ${timeoutMs} ms.`, 'action_failed'))
    }, timeoutMs)
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      if (e.code === 'ENOENT') {
        reject(
          new KakaoDesktopError(`${cmd} is not installed.`, 'missing_binary', {
            suggestion: 'Run agent-kakaotalk-desktop doctor.',
          }),
        )
      } else {
        reject(e)
      }
    })
    const finish = (code: number | null) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') })
    }
    child.on('close', finish)
    if (forks) {
      child.on('exit', (code) => {
        if (code !== 0) return
        child.stderr?.destroy()
        finish(code)
      })
    }
    if (opts.input !== undefined) child.stdin?.end(opts.input)
    else child.stdin?.end()
  })

const BUTTONS: Record<MouseButton, string> = { left: '1', middle: '2', right: '3' }
const WHEEL: Record<ScrollDirection, string> = { up: '4', down: '5', left: '6', right: '7' }

/**
 * Key names come from the model and end up as xdotool operands, where a word such as
 * `type` or `exec` would start another xdotool command. Only these names pass.
 */
const MODIFIERS: Record<string, string> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  shift: 'shift',
  alt: 'alt',
  option: 'alt',
  super: 'super',
  cmd: 'super',
  meta: 'super',
  win: 'super',
}

const NAMED_KEYS: Record<string, string> = {
  enter: 'Return',
  return: 'Return',
  kp_enter: 'KP_Enter',
  esc: 'Escape',
  escape: 'Escape',
  backspace: 'BackSpace',
  del: 'Delete',
  delete: 'Delete',
  insert: 'Insert',
  tab: 'Tab',
  space: 'space',
  pageup: 'Page_Up',
  page_up: 'Page_Up',
  pagedown: 'Page_Down',
  page_down: 'Page_Down',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  home: 'Home',
  end: 'End',
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, `F${i + 1}`])),
}

function parseModifier(raw: string): string {
  const modifier = MODIFIERS[raw.trim().toLowerCase()]
  if (modifier === undefined) throw new KakaoDesktopError(`Unsupported modifier "${raw}".`, 'action_failed')
  return modifier
}

/** `ctrl+shift` -> [`ctrl`, `shift`]; `cmd`/`meta`/`win` -> `super`, `control` -> `ctrl`. */
export function splitModifiers(modifiers?: string): string[] {
  if (!modifiers) return []
  return modifiers.split('+').map(parseModifier)
}

export interface KeyCombo {
  modifiers: string[]
  /** An X keysym. */
  key: string
}

/** `ctrl+a`, `Enter`, `cmd+Backspace`: allowed modifiers, then one allowed key. Anything else throws. */
export function parseKeyCombo(combo: string): KeyCombo {
  const parts = combo.split('+')
  const last = (parts.pop() ?? '').trim()
  const key = NAMED_KEYS[last.toLowerCase()] ?? (/^[A-Za-z0-9]$/.test(last) ? last : undefined)
  if (key === undefined) throw new KakaoDesktopError(`Unsupported key "${last}".`, 'action_failed')
  return { modifiers: parts.map(parseModifier), key }
}

/**
 * Drives an X11 display (Xvfb in the container) with xdotool. Pointer moves never use
 * `mousemove --sync`: xdotool 3.20160805 (Ubuntu) waits forever when the pointer is
 * already at the target, so clicking the same spot twice timed out. The X server runs
 * one client's requests in order, so a click still lands after its move. Text goes through
 * the clipboard and Ctrl+V: `xdotool type` cannot enter Hangul into Wine apps
 * reliably, and pasting is also how a person enters a prepared message.
 */
export class X11Controller implements DesktopController {
  private readonly env: NodeJS.ProcessEnv

  constructor(
    private readonly display: string = process.env.DISPLAY ?? ':99',
    private readonly exec: Exec = execFile,
    /** XLowerWindow; loaded from desktop-stacking (bun:ffi) on first use unless given. */
    private readonly lower?: LowerWindow,
  ) {
    this.env = { ...process.env, DISPLAY: display }
  }

  private async run(cmd: string, args: string[], opts: Omit<ExecOptions, 'env'> = {}): Promise<Buffer> {
    const res = await this.exec(cmd, args, { ...opts, env: this.env })
    if (res.code !== 0) {
      throw new KakaoDesktopError(
        `${cmd} ${args.join(' ')} failed: ${res.stderr.trim() || `exit ${res.code}`}`,
        'action_failed',
      )
    }
    return res.stdout
  }

  private xdotool(args: string[], timeoutMs?: number): Promise<Buffer> {
    return this.run('xdotool', args, { timeoutMs })
  }

  private withModifiers(modifiers: string | undefined, args: string[]): string[] {
    const mods = splitModifiers(modifiers)
    if (mods.length === 0) return args
    return [...mods.flatMap((m) => ['keydown', m]), ...args, ...mods.flatMap((m) => ['keyup', m])]
  }

  async screenshot(): Promise<Buffer> {
    const res = await this.exec('import', ['-silent', '-window', 'root', 'png:-'], { env: this.env })
    if (res.code !== 0 || res.stdout.length === 0) {
      throw new KakaoDesktopError(
        `Could not capture display ${this.display}: ${res.stderr.trim()}`,
        'screenshot_failed',
        {
          suggestion: 'Is Xvfb running? Check DISPLAY and run agent-kakaotalk-desktop doctor.',
        },
      )
    }
    return res.stdout
  }

  async click(
    x: number | undefined,
    y: number | undefined,
    button: MouseButton,
    count: number,
    modifiers?: string,
  ): Promise<void> {
    const move = x !== undefined && y !== undefined ? ['mousemove', String(x), String(y)] : []
    const click = ['click', '--repeat', String(Math.max(1, count)), '--delay', '90', BUTTONS[button]]
    await this.xdotool([...move, ...this.withModifiers(modifiers, click)])
  }

  async move(x: number, y: number): Promise<void> {
    await this.xdotool(['mousemove', String(x), String(y)])
  }

  async mouseDown(): Promise<void> {
    await this.xdotool(['mousedown', '1'])
  }

  async mouseUp(): Promise<void> {
    await this.xdotool(['mouseup', '1'])
  }

  async drag(from: [number, number], to: [number, number], modifiers?: string): Promise<void> {
    const steps = [
      'mousemove',
      String(from[0]),
      String(from[1]),
      'mousedown',
      '1',
      'mousemove',
      String(to[0]),
      String(to[1]),
      'mouseup',
      '1',
    ]
    await this.xdotool(this.withModifiers(modifiers, steps))
  }

  async scroll(direction: ScrollDirection, amount: number, at?: [number, number], modifiers?: string): Promise<void> {
    const move = at ? ['mousemove', String(at[0]), String(at[1])] : []
    const wheel = ['click', '--repeat', String(Math.max(1, Math.min(50, amount))), '--delay', '60', WHEEL[direction]]
    await this.xdotool([...move, ...this.withModifiers(modifiers, wheel)])
  }

  async typeText(text: string): Promise<void> {
    await this.run('xclip', ['-selection', 'clipboard', '-in'], { input: text, forks: true })
    // Paste only once the clipboard owner serves exactly this text.
    const served = (await this.run('xclip', ['-selection', 'clipboard', '-out'])).toString('utf8')
    if (served !== text) {
      throw new KakaoDesktopError('The clipboard does not hold the message text; nothing was pasted.', 'action_failed')
    }
    await this.xdotool(['key', '--clearmodifiers', 'ctrl+v'])
  }

  async verifyFocusedText(expected: string, anchored: () => Promise<boolean>): Promise<TextCheck> {
    // The paste left the expected ID on CLIPBOARD. A fresh marker distinguishes a failed Copy.
    const selection = ['-selection', 'clipboard']
    const write = (input: string) => this.run('xclip', [...selection, '-in'], { input, forks: true })
    const read = () => this.run('xclip', [...selection, '-out'])
    const marker = randomUUID()
    try {
      await write(marker)
      if ((await read()).toString() !== marker || !(await anchored())) return 'unavailable'
      await this.key('ctrl+a')
      if ((await read()).toString() !== marker || !(await anchored())) return 'unavailable'
      await this.key('ctrl+c')
      const copied = await read()
      if (copied.equals(Buffer.from(marker)) || !copied.length) return 'unavailable'
      return copied.equals(Buffer.from(expected)) ? 'match' : 'mismatch'
    } finally {
      await write(expected)
    }
  }

  async copyFocusedText(anchored: () => Promise<boolean>): Promise<string | null> {
    const selection = ['-selection', 'clipboard']
    const read = async () => (await this.run('xclip', [...selection, '-out'])).toString('utf8')
    // A fresh marker tells a copy from whatever the clipboard held before.
    const marker = randomUUID()
    await this.run('xclip', [...selection, '-in'], { input: marker, forks: true })
    if ((await read()) !== marker || !(await anchored())) return null
    await this.key('ctrl+a')
    if (!(await anchored())) return null
    await this.key('ctrl+c')
    // The app takes the clipboard a moment after the key.
    for (let i = 0; i < 10; i++) {
      const copied = await read()
      if (copied !== marker) return copied === '' ? null : copied
      await realSleep(100)
    }
    return null
  }

  /**
   * The file goes on the clipboard as a `text/uri-list`, which Wine hands to Windows apps as CF_HDROP,
   * the format of a file copied in Explorer. KakaoTalk then opens its send dialog for that file, the
   * same for an image as for a document, and sends the file's own bytes and name. Wine's drive Z:
   * maps to `/`, so a file anywhere in the container can be pasted.
   */
  async pasteFile(path: string): Promise<void> {
    const uri = `${pathToFileURL(path).href}\r\n`
    const clipboard = ['-selection', 'clipboard', '-t', 'text/uri-list']
    await this.run('xclip', [...clipboard, '-in'], { input: uri, forks: true })
    const served = (await this.run('xclip', [...clipboard, '-out'])).toString('utf8')
    if (served !== uri) {
      throw new KakaoDesktopError('The clipboard does not hold the file; nothing was pasted.', 'action_failed')
    }
    await this.xdotool(['key', '--clearmodifiers', 'ctrl+v'])
  }

  async key(combo: string, repeat = 1): Promise<void> {
    await this.xdotool([
      'key',
      '--clearmodifiers',
      '--repeat',
      String(Math.max(1, Math.min(100, repeat))),
      '--delay',
      '80',
      normalizeKey(combo),
    ])
  }

  async holdKey(combo: string, seconds: number): Promise<void> {
    const key = normalizeKey(combo)
    const held = Math.max(0, Math.min(300, seconds))
    await this.xdotool(['keydown', key, 'sleep', String(held), 'keyup', key], DEFAULT_EXEC_TIMEOUT_MS + held * 1000)
  }

  async cursorPosition(): Promise<[number, number]> {
    const out = (await this.xdotool(['getmouselocation', '--shell'])).toString('utf8')
    const x = Number(/X=(\d+)/.exec(out)?.[1] ?? 0)
    const y = Number(/Y=(\d+)/.exec(out)?.[1] ?? 0)
    return [x, y]
  }

  /**
   * The app window at the point, by the X server's own hit test: the pointer moves there and
   * `getmouselocation` names the window under it, which can be a child of the app window or
   * the window manager's frame. That window is walked up to its top-level window, which must
   * be the frame (or the window itself) of a client the window manager lists. A top-level
   * window that is none, such as an override-redirect popup over the app, gives null, so
   * callers refuse instead of acting on the window beneath it.
   */
  async windowAt(x: number, y: number): Promise<DesktopWindow | null> {
    const pointer = await this.xdotool(['mousemove', String(x), String(y), 'getmouselocation', '--shell'])
    const under = /WINDOW=(\d+)/.exec(pointer.toString('utf8'))?.[1]
    return under === undefined ? null : this.clientWindow(under)
  }

  /**
   * The client the window manager lists whose top-level window holds `id` (a child of the client,
   * its frame or the client itself), with its frame, or null when no listed client does. Every
   * window this controller names goes through here, so ids from windowAt, activeWindow and
   * visibleWindowIds compare equal for one app window.
   */
  private async clientWindow(id: string): Promise<DesktopWindow | null> {
    const [tree, clients] = await Promise.all([this.run('xwininfo', ['-root', '-tree']), this.clientIds()])
    const topOf = topLevelWindows(tree.toString('utf8'))
    const top = topOf.get(id)
    const client = clients.find((c) => top !== undefined && topOf.get(c) === top)
    return client === undefined ? null : withFrame(await this.describeWindow(client), await this.frameExtents(client))
  }

  private async clientIds(): Promise<string[]> {
    return parseWindowIds((await this.run('xprop', ['-root', '-notype', '_NET_CLIENT_LIST'])).toString('utf8'))
  }

  /** Left, right, top and bottom decoration sizes the window manager drew around a window. */
  private async frameExtents(id: string): Promise<[number, number, number, number]> {
    const res = await this.exec('xprop', ['-id', id, '-notype', '_NET_FRAME_EXTENTS'], { env: this.env })
    const n = (/=\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+)/.exec(res.stdout.toString('utf8')) ?? []).slice(1).map(Number)
    return res.code === 0 && n.length === 4 ? (n as [number, number, number, number]) : [0, 0, 0, 0]
  }

  async activeWindow(): Promise<DesktopWindow | null> {
    const res = await this.exec('xdotool', ['getactivewindow'], { env: this.env })
    const id = res.stdout.toString('utf8').trim()
    return res.code === 0 && /^\d+$/.test(id) ? this.clientWindow(id) : null
  }

  async window(id: string): Promise<DesktopWindow | null> {
    return this.clientWindow(id)
  }

  /** The listed clients that are visible: xdotool's search also finds frames and the app's child windows. */
  async visibleWindowIds(): Promise<string[]> {
    const res = await this.exec('xdotool', ['search', '--onlyvisible', '--name', ''], { env: this.env })
    // xdotool exits 1 when no window matches.
    if (res.code !== 0 && res.code !== 1) {
      throw new KakaoDesktopError(`xdotool search failed: ${res.stderr.trim() || `exit ${res.code}`}`, 'action_failed')
    }
    const visible = new Set(res.stdout.toString('utf8').split('\n').filter(Boolean))
    return (await this.clientIds()).filter((id) => visible.has(id))
  }

  /**
   * Lowers each viewable override-redirect window stacked above the top-level window of `over`. Wine
   * maps the app's captionless popups (tooltips, balloons, promotions) as override-redirect windows,
   * which no window manager can close or restack and which cover what the model reads; the app's
   * managed windows, other chats included, are left alone. A popup that closed in the meantime is
   * skipped.
   */
  async lowerPopupsAbove(over: DesktopWindow): Promise<void> {
    const topOf = topLevelWindows((await this.run('xwininfo', ['-root', '-tree'])).toString('utf8'))
    const frame = topOf.get(over.id)
    if (frame === undefined) return
    // xwininfo prints the root's children top-most first.
    const tops = [...new Set(topOf.values())]
    for (const id of tops.slice(0, tops.indexOf(frame))) {
      const info = await this.exec('xwininfo', ['-id', id], { env: this.env })
      const out = info.stdout.toString('utf8')
      if (info.code !== 0 || !/Override Redirect State: yes/.test(out) || !/Map State: IsViewable/.test(out)) continue
      const lower = this.lower ?? (await import('./desktop-stacking')).lowerWindow
      lower(this.display, id)
    }
  }

  private async describeWindow(id: string): Promise<DesktopWindow> {
    const name = (await this.xdotool(['getwindowname', id])).toString('utf8').replace(/\n$/, '')
    const geometry = (await this.xdotool(['getwindowgeometry', '--shell', id])).toString('utf8')
    const field = (key: string) => Number(new RegExp(`^${key}=(-?\\d+)$`, 'm').exec(geometry)?.[1] ?? Number.NaN)
    return {
      id,
      name,
      x: field('X'),
      y: field('Y'),
      width: field('WIDTH'),
      height: field('HEIGHT'),
      uiScale: uiScale(this.env),
    }
  }
}

/** Window ids from `xprop` (`window id # 0x1, 0x2`), as the decimal strings xdotool prints. */
export function parseWindowIds(out: string): string[] {
  return [...out.matchAll(/0x[0-9a-fA-F]+/g)].map((m) => String(Number.parseInt(m[0], 16)))
}

/**
 * Every window in `xwininfo -root -tree` output, mapped to its top-level ancestor (a child of
 * the root window, itself included), as decimal ids. Nesting shows only as indentation.
 */
export function topLevelWindows(tree: string): Map<string, string> {
  const topOf = new Map<string, string>()
  let rootIndent: number | undefined
  let top = ''
  for (const m of tree.matchAll(/^( *)(0x[0-9a-fA-F]+)\b/gm)) {
    const indent = m[1]!.length
    const id = String(Number.parseInt(m[2]!, 16))
    rootIndent ??= indent
    if (indent <= rootIndent) top = id
    topOf.set(id, top)
  }
  return topOf
}

/** The window's rectangle grown by its decorations, so a click on a drawn title bar counts as that window's title bar. */
function withFrame(win: DesktopWindow, [left, right, top, bottom]: [number, number, number, number]): DesktopWindow {
  return { ...win, x: win.x - left, y: win.y - top, width: win.width + left + right, height: win.height + top + bottom }
}

/** The model writes `Return`, `ctrl+s`, `cmd+a`, `Enter`; xdotool wants X keysyms. */
export function normalizeKey(combo: string): string {
  const { modifiers, key } = parseKeyCombo(combo)
  return [...modifiers, key].join('+')
}
