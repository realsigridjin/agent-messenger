import { describe, expect, it } from 'bun:test'

import type { Exec } from './controller'
import { fullScreenWindowAboveOthers, lowerWineDesktopOnce, rootWindows } from './desktop-stacking'

const SCREEN = { width: 1280, height: 800 }

function tree(rootChildren: string[]): string {
  return [
    'xwininfo: Window id: 0x21f (the root window) (has no name)',
    '',
    '  Root window id: 0x21f (the root window) (has no name)',
    '  Parent window id: 0x0 (none)',
    `     ${rootChildren.length} children:`,
    ...rootChildren,
    '',
  ].join('\n')
}

const HELPER = '     0xc00005 (has no name): ("kakaotalk.exe" "kakaotalk.exe")  1x1+0+0  +0+0'
const WINE_DESKTOP = '     0x600001 (has no name): ()  1280x800+0+0  +0+0'
const OPENBOX = '     0x20011f "Openbox": ("" (none))  1x1+-100+-100  +-100+-100'
const FRAME = [
  '     0x2001c3 (has no name): ()  760x780+190+119  +190+119',
  '        1 child:',
  '        0xc00004 "카카오톡": ("kakaotalk.exe" "kakaotalk.exe")  760x780+0+0  +190+119',
]

const desktopOnTop = tree([WINE_DESKTOP, OPENBOX, ...FRAME, HELPER])
const desktopAtBottom = tree([OPENBOX, ...FRAME, HELPER, WINE_DESKTOP])

function fakeExec(treeOut: string, overrideRedirect: boolean) {
  const calls: string[][] = []
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    const stdout = args.includes('-tree')
      ? treeOut
      : `xwininfo: Window id: ${args[1]}\n  Override Redirect State: ${overrideRedirect ? 'yes' : 'no'}\n`
    return { code: 0, stdout: Buffer.from(stdout), stderr: '' }
  }
  return { calls, exec }
}

describe('rootWindows', () => {
  it('lists the root children top-most first, with their geometry, and not their children', () => {
    expect(rootWindows(desktopOnTop).map((w) => w.id)).toEqual(['0x600001', '0x20011f', '0x2001c3', '0xc00005'])
    expect(rootWindows(desktopOnTop)[2]).toEqual({ id: '0x2001c3', x: 190, y: 119, width: 760, height: 780 })
    expect(rootWindows(desktopOnTop)[1]).toMatchObject({ x: -100, y: -100 })
  })
})

describe('fullScreenWindowAboveOthers', () => {
  it('names the full-screen window that sits above KakaoTalk', () => {
    expect(fullScreenWindowAboveOthers(desktopOnTop, SCREEN)).toBe('0x600001')
  })

  it('names nothing once that window is at the bottom', () => {
    expect(fullScreenWindowAboveOthers(desktopAtBottom, SCREEN)).toBeNull()
  })

  it('names nothing when no window fills the screen', () => {
    expect(fullScreenWindowAboveOthers(tree([OPENBOX, ...FRAME, HELPER]), SCREEN)).toBeNull()
  })
})

describe('lowerWineDesktopOnce', () => {
  it('lowers an override-redirect full-screen window that sits above KakaoTalk', async () => {
    const { exec } = fakeExec(desktopOnTop, true)
    const lowered: [string, string][] = []
    const id = await lowerWineDesktopOnce(':99', SCREEN, exec, (display, windowId) => lowered.push([display, windowId]))
    expect(id).toBe('0x600001')
    expect(lowered).toEqual([[':99', '0x600001']])
  })

  it('leaves a full-screen window the window manager manages alone', async () => {
    const { exec } = fakeExec(desktopOnTop, false)
    const lowered: string[] = []
    const id = await lowerWineDesktopOnce(':99', SCREEN, exec, (_display, windowId) => lowered.push(windowId))
    expect(id).toBeNull()
    expect(lowered).toEqual([])
  })

  it('does nothing when the desktop window is already at the bottom', async () => {
    const { exec, calls } = fakeExec(desktopAtBottom, true)
    const lowered: string[] = []
    expect(await lowerWineDesktopOnce(':99', SCREEN, exec, (_display, windowId) => lowered.push(windowId))).toBeNull()
    expect(lowered).toEqual([])
    expect(calls).toHaveLength(1)
  })

  it('fails when xwininfo does, instead of reporting a window that was not lowered', async () => {
    const exec: Exec = async () => ({ code: 1, stdout: Buffer.from(''), stderr: 'cannot open display' })
    await expect(lowerWineDesktopOnce(':99', SCREEN, exec, () => {})).rejects.toThrow('cannot open display')
  })
})
