import { describe, expect, it } from 'bun:test'

import {
  execFile,
  normalizeKey,
  parseWindowIds,
  topLevelWindows,
  splitModifiers,
  uiScale,
  X11Controller,
  type Exec,
  type ExecOptions,
} from './controller'
import { KakaoDesktopError } from './types'

function recorder(code = 0, served?: string) {
  const calls: ({ cmd: string; args: string[]; display?: string } & Omit<ExecOptions, 'env'>)[] = []
  let clipboard = ''
  const exec: Exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, input: opts?.input, display: opts?.env?.DISPLAY, forks: opts?.forks })
    if (cmd === 'xclip' && args.includes('-in')) clipboard = String(opts?.input)
    const stdout =
      cmd === 'xdotool' && args[0] === 'getmouselocation'
        ? 'X=12\nY=34\n'
        : cmd === 'xclip' && args.includes('-out')
          ? (served ?? clipboard)
          : ''
    return { code, stdout: Buffer.from(stdout), stderr: code ? 'boom' : '' }
  }
  return { calls, exec }
}

// Root 0x1e3 has three top-level windows, topmost last: the window manager's frame 0x200021 around
// the main window 0xc00004 (which has a child 0xc00010), and an override-redirect popup 0xe00001.
const TREE = `xwininfo: Window id: 0x1e3 (the root window) (has no name)

  Root window id: 0x1e3 (the root window) (has no name)
  Parent window id: 0x0 (none)
     2 children:
     0xe00001 (has no name): ()  200x100+500+300  +500+300
     0x200021 (has no name): ()  394x664+443+58  +443+58
        1 child:
        0xc00004 "카카오톡": ("kakaotalk.exe" "kakaotalk.exe")  392x642+1+21  +444+79
           1 child:
           0xc00010 (has no name): ()  392x600+0+40  +444+119
`

/** The X tools on TREE; `focused` is what `xdotool getactivewindow` prints, and none when empty. */
function x11(
  pointerWindow: () => string,
  clientList = '_NET_CLIENT_LIST = window id # 0xc00004\n',
  focused = '',
): Exec {
  return async (cmd, args) => {
    const ok = (s: string) => ({ code: 0, stdout: Buffer.from(s), stderr: '' })
    if (cmd === 'xwininfo') return ok(TREE)
    if (cmd === 'xprop' && args[0] === '-root') return ok(clientList)
    if (cmd === 'xprop') return ok('_NET_FRAME_EXTENTS = 1, 1, 21, 1\n')
    if (args[0] === 'getactivewindow')
      return focused ? ok(`${focused}\n`) : { code: 1, stdout: Buffer.from(''), stderr: '' }
    if (args[0] === 'search') return ok('12582928\n2097185\n12582916\n14680065\n') // child, frame, client, popup
    if (args[0] === 'mousemove') return ok(`X=5\nY=6\nSCREEN=0\nWINDOW=${pointerWindow()}\n`)
    if (args[0] === 'getwindowname') return ok('카카오톡\n')
    if (args[0] === 'getwindowgeometry') return ok('WINDOW=12582916\nX=444\nY=79\nWIDTH=392\nHEIGHT=642\nSCREEN=0\n')
    return ok('')
  }
}

describe('X11Controller', () => {
  it('clicks with modifiers on the configured display', async () => {
    const { calls, exec } = recorder()
    await new X11Controller(':42', exec).click(10, 20, 'left', 2, 'ctrl+shift')
    expect(calls[0]!.display).toBe(':42')
    expect(calls[0]!.args).toEqual([
      'mousemove',
      '10',
      '20',
      'keydown',
      'ctrl',
      'keydown',
      'shift',
      'click',
      '--repeat',
      '2',
      '--delay',
      '90',
      '1',
      'keyup',
      'ctrl',
      'keyup',
      'shift',
    ])
  })

  it('types through the clipboard so Hangul works under Wine', async () => {
    const { calls, exec } = recorder()
    await new X11Controller(':1', exec).typeText('안녕하세요')
    expect(calls[0]).toMatchObject({
      cmd: 'xclip',
      args: ['-selection', 'clipboard', '-in'],
      input: '안녕하세요',
      forks: true,
    })
    expect(calls[1]).toMatchObject({ cmd: 'xclip', args: ['-selection', 'clipboard', '-out'] })
    expect(calls[2]!.args).toEqual(['key', '--clearmodifiers', 'ctrl+v'])
  })

  it('pastes a file as a file URI list, which Wine offers to the app as a copied file', async () => {
    const { calls, exec } = recorder()
    await new X11Controller(':1', exec).pasteFile('/tmp/kakaotalk-desktop-x/웨딩 사진.png')
    const uri = 'file:///tmp/kakaotalk-desktop-x/%EC%9B%A8%EB%94%A9%20%EC%82%AC%EC%A7%84.png\r\n'
    expect(calls[0]).toMatchObject({
      cmd: 'xclip',
      args: ['-selection', 'clipboard', '-t', 'text/uri-list', '-in'],
      input: uri,
      forks: true,
    })
    expect(calls[1]).toMatchObject({ cmd: 'xclip', args: ['-selection', 'clipboard', '-t', 'text/uri-list', '-out'] })
    expect(calls[2]!.args).toEqual(['key', '--clearmodifiers', 'ctrl+v'])
  })

  it('compares only a fresh field copy, never the ID still on the clipboard after paste', async () => {
    const expected = '@바다'
    for (const [copied, result] of [
      [expected, 'match'],
      ['@바디', 'mismatch'],
      [expected + ' ', 'mismatch'],
      [null, 'unavailable'],
    ] as const) {
      let clipboard = expected
      const keys: string[] = []
      const exec: Exec = async (cmd, args, opts) => {
        if (cmd === 'xclip' && args.includes('-in')) clipboard = String(opts?.input)
        if (cmd === 'xdotool') {
          const key = args.at(-1)!
          keys.push(key)
          if (key === 'ctrl+c' && copied !== null) clipboard = copied
        }
        return { code: 0, stdout: Buffer.from(args.includes('-out') ? clipboard : ''), stderr: '' }
      }
      const desktop = new X11Controller(':42', exec)
      expect(await desktop.verifyFocusedText(expected, async () => true)).toBe(result)
      expect(keys).toEqual(['ctrl+a', 'ctrl+c'])
      expect(clipboard).toBe(expected)
    }
  })

  it('never trusts stale clipboard ownership or copies after a focus change', async () => {
    for (const loss of ['initial', 'selected', 'ownership']) {
      const { exec, calls } = recorder(0, loss === 'ownership' ? '@바다' : undefined)
      const desktop = new X11Controller(':42', exec)
      let checks = 0
      expect(
        await desktop.verifyFocusedText(
          '@바다',
          async () => loss === 'ownership' || (loss === 'selected' && ++checks === 1),
        ),
      ).toBe('unavailable')
      expect(calls.filter((c) => c.cmd === 'xdotool').map((c) => c.args.at(-1))).toEqual(
        loss === 'selected' ? ['ctrl+a'] : [],
      )
    }
  })

  it('does not paste a file the clipboard does not serve', async () => {
    const { calls, exec } = recorder(0, 'file:///tmp/other.png\r\n')
    await expect(new X11Controller(':1', exec).pasteFile('/tmp/beach.png')).rejects.toMatchObject({
      code: 'action_failed',
    })
    expect(calls.some((c) => c.args.includes('ctrl+v'))).toBe(false)
  })

  it('does not paste when the clipboard does not serve the text', async () => {
    const { calls, exec } = recorder(0, 'stale draft')
    await expect(new X11Controller(':1', exec).typeText('안녕하세요')).rejects.toMatchObject({
      code: 'action_failed',
    })
    expect(calls.some((c) => c.args.includes('ctrl+v'))).toBe(false)
  })

  // xdotool 3.20160805 never returns from `mousemove --sync` to where the pointer already is.
  it('never waits on mousemove --sync', async () => {
    const { calls, exec } = recorder()
    const desktop = new X11Controller(':1', exec)
    await desktop.click(10, 20, 'left', 1)
    await desktop.click(10, 20, 'left', 1)
    await desktop.move(10, 20)
    await desktop.drag([1, 2], [1, 2])
    await desktop.scroll('up', 1, [10, 20])
    expect(calls.some((c) => c.args.includes('--sync'))).toBe(false)
  })

  it('scrolls with wheel buttons', async () => {
    const { calls, exec } = recorder()
    await new X11Controller(':1', exec).scroll('down', 3, [5, 6])
    expect(calls[0]!.args).toEqual(['mousemove', '5', '6', 'click', '--repeat', '3', '--delay', '60', '5'])
  })

  it('reads the cursor position', async () => {
    const { exec } = recorder()
    expect(await new X11Controller(':1', exec).cursorPosition()).toEqual([12, 34])
  })

  it('names the client window under the pointer, from a child window or the frame, frame included', async () => {
    const pointer = ['12582928', '2097185', '12582916'] // child, frame, client
    const desktop = new X11Controller(
      ':1',
      x11(() => pointer.shift()!),
    )
    const main = { id: '12582916', name: '카카오톡', x: 443, y: 58, width: 394, height: 664, uiScale: 1 }
    expect(await desktop.windowAt(500, 400)).toEqual(main)
    expect(await desktop.windowAt(500, 70)).toEqual(main)
    expect(await desktop.windowAt(500, 400)).toEqual(main)
    expect(await desktop.activeWindow()).toBeNull()
  })

  it('names no window over an unmanaged popup, the bare root window, or without a window manager list', async () => {
    expect(
      await new X11Controller(
        ':1',
        x11(() => '14680065'),
      ).windowAt(550, 350),
    ).toBeNull()
    expect(
      await new X11Controller(
        ':1',
        x11(() => '483'),
      ).windowAt(5, 6),
    ).toBeNull()
    const unmanaged = x11(() => '12582916', '_NET_CLIENT_LIST:  not found.\n')
    expect(await new X11Controller(':1', unmanaged).windowAt(500, 400)).toBeNull()
  })

  it('names the focused window as windowAt does, when focus is on a child window, the frame or the client', async () => {
    const main = { id: '12582916', name: '카카오톡', x: 443, y: 58, width: 394, height: 664, uiScale: 1 }
    for (const focused of ['12582928', '2097185', '12582916']) {
      const desktop = new X11Controller(
        ':1',
        x11(() => focused, undefined, focused),
      )
      expect(await desktop.activeWindow()).toEqual(main)
      expect(await desktop.activeWindow()).toEqual(await desktop.windowAt(500, 400))
    }
    expect(
      await new X11Controller(
        ':1',
        x11(() => '', undefined, '14680065'),
      ).activeWindow(),
    ).toBeNull()
  })

  it('lists the visible windows the window manager lists, by the ids windowAt gives, and none when xdotool finds nothing', async () => {
    expect(
      await new X11Controller(
        ':1',
        x11(() => ''),
      ).visibleWindowIds(),
    ).toEqual(['12582916'])
    const base = x11(() => '')
    const none: Exec = async (cmd, args, opts) =>
      args[0] === 'search' ? { code: 1, stdout: Buffer.from(''), stderr: '' } : base(cmd, args, opts)
    expect(await new X11Controller(':1', none).visibleWindowIds()).toEqual([])
  })

  it('lowers only the viewable override-redirect windows stacked above the window it is given', async () => {
    const tree = `xwininfo: Window id: 0x1e3 (the root window) (has no name)

  Root window id: 0x1e3 (the root window) (has no name)
  Parent window id: 0x0 (none)
     6 children:
     0xe00001 (has no name): ()  200x100+500+300  +500+300
     0xe00002 (has no name): ()  1x1+0+0  +0+0
     0xe00003 (has no name): ()  120x40+600+600  +600+600
     0x200031 (has no name): ()  394x664+40+58  +40+58
     0x200021 (has no name): ()  394x664+443+58  +443+58
        1 child:
        0xc00004 "카카오톡": ("kakaotalk.exe" "kakaotalk.exe")  392x642+1+21  +444+79
     0xe00009 (has no name): ()  200x100+500+300  +500+300
`
    // A balloon, a hidden popup, a tooltip that closed after the tree was read, another chat's frame,
    // the target's frame, and a popup under it.
    const info: Record<string, string | null> = {
      '14680065': 'Map State: IsViewable\n  Override Redirect State: yes',
      '14680066': 'Map State: IsUnMapped\n  Override Redirect State: yes',
      '14680067': null,
      '2097201': 'Map State: IsViewable\n  Override Redirect State: no',
      '14680073': 'Map State: IsViewable\n  Override Redirect State: yes',
    }
    const exec: Exec = async (_cmd, args) => {
      const out = args[0] === '-root' ? tree : info[args[1]!]
      return out === null || out === undefined
        ? { code: 1, stdout: Buffer.from(''), stderr: 'BadWindow' }
        : { code: 0, stdout: Buffer.from(out), stderr: '' }
    }
    const lowered: [string, string][] = []
    const desktop = new X11Controller(':1', exec, (display, id) => lowered.push([display, id]))
    await desktop.lowerPopupsAbove({
      id: '12582916',
      name: '카카오톡',
      x: 443,
      y: 58,
      width: 394,
      height: 664,
      uiScale: 1,
    })
    expect(lowered).toEqual([[':1', '14680065']])
  })

  it('raises action_failed on a non-zero exit', async () => {
    const { exec } = recorder(1)
    await expect(new X11Controller(':1', exec).key('Return')).rejects.toBeInstanceOf(KakaoDesktopError)
  })

  it('raises screenshot_failed when capture fails', async () => {
    const { exec } = recorder(1)
    await expect(new X11Controller(':1', exec).screenshot()).rejects.toMatchObject({ code: 'screenshot_failed' })
  })
})

describe('parseWindowIds', () => {
  it('turns xprop hex ids into xdotool decimal ids', () => {
    expect(parseWindowIds('_NET_CLIENT_LIST_STACKING = window id # 0xc00004, 0x600002\n')).toEqual([
      '12582916',
      '6291458',
    ])
    expect(parseWindowIds('_NET_CLIENT_LIST_STACKING:  not found.\n')).toEqual([])
  })
})

describe('topLevelWindows', () => {
  it('maps every window in xwininfo -root -tree to its top-level window', () => {
    expect(Object.fromEntries(topLevelWindows(TREE))).toEqual({
      '14680065': '14680065',
      '2097185': '2097185',
      '12582916': '2097185',
      '12582928': '2097185',
    })
  })
})

describe('key helpers', () => {
  it('maps model key names to X keysyms', () => {
    expect(normalizeKey('Enter')).toBe('Return')
    expect(normalizeKey('ctrl+a')).toBe('ctrl+a')
    expect(normalizeKey('cmd+Backspace')).toBe('super+BackSpace')
    expect(normalizeKey('esc')).toBe('Escape')
  })

  it('splits modifiers with the same aliases as keys', () => {
    expect(splitModifiers('ctrl+cmd')).toEqual(['ctrl', 'super'])
    expect(splitModifiers('Control+shift')).toEqual(['ctrl', 'shift'])
    expect(splitModifiers(undefined)).toEqual([])
  })

  it('rejects keys and modifiers outside the allowlist', () => {
    for (const combo of ['type', 'ctrl+exec', '--window', 'a b', 'ctrl+', 'shift']) {
      expect(() => normalizeKey(combo)).toThrow(KakaoDesktopError)
    }
    expect(() => splitModifiers('ctrl+search')).toThrow(KakaoDesktopError)
  })

  it('never runs xdotool with a rejected key or modifier', async () => {
    const { calls, exec } = recorder()
    const desktop = new X11Controller(':1', exec)
    await expect(desktop.key('Return exec sh')).rejects.toBeInstanceOf(KakaoDesktopError)
    await expect(desktop.click(1, 1, 'left', 1, 'ctrl+exec')).rejects.toBeInstanceOf(KakaoDesktopError)
    expect(calls).toEqual([])
  })
})

describe('execFile', () => {
  it('returns when a forking program exits, even though its child keeps the pipes open', async () => {
    const started = Date.now()
    // The shell exits at once; its background child holds stdout/stderr for 5 s.
    const res = await execFile('sh', ['-c', 'sleep 5 & exit 0'], { forks: true })
    expect(res.code).toBe(0)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('keeps the reason a forking program gives when it fails', async () => {
    const res = await execFile('sh', ['-c', 'echo cannot open display >&2; exit 3'], { forks: true })
    expect(res).toMatchObject({ code: 3, stderr: 'cannot open display\n' })
  })

  it('kills a hung command and rejects at the timeout', async () => {
    await expect(execFile('sleep', ['30'], { timeoutMs: 100 })).rejects.toMatchObject({ code: 'action_failed' })
  })
})

describe('uiScale', () => {
  it('follows the two sizes KakaoTalk draws', () => {
    const at = (KAKAOTALK_DESKTOP_DPI?: string) => uiScale({ KAKAOTALK_DESKTOP_DPI })
    expect([at(), at('96'), at('120'), at('144'), at('192')]).toEqual([1, 1, 1, 1.5, 1.5])
  })
})

describe('copyFocusedText', () => {
  const clipboard = (copies: string | null) => {
    let held = ''
    const keys: string[] = []
    const exec: Exec = async (cmd, args, opts) => {
      if (cmd === 'xclip' && args.includes('-in')) held = String(opts?.input)
      if (cmd === 'xdotool') keys.push(args.at(-1)!)
      if (cmd === 'xdotool' && args.at(-1) === 'ctrl+c' && copies !== null) held = copies
      return { code: 0, stdout: Buffer.from(cmd === 'xclip' ? held : ''), stderr: '' }
    }
    return { keys, desktop: new X11Controller(':1', exec) }
  }

  it('returns exactly what the field holds, and null when nothing was copied', async () => {
    expect(await clipboard('첫 줄\n둘째 줄').desktop.copyFocusedText(async () => true)).toBe('첫 줄\n둘째 줄')
    expect(await clipboard(null).desktop.copyFocusedText(async () => true)).toBeNull()
  })

  it('presses nothing when the field is not focused', async () => {
    const { desktop, keys } = clipboard('x')
    expect(await desktop.copyFocusedText(async () => false)).toBeNull()
    expect(keys).toEqual([])
  })
})
