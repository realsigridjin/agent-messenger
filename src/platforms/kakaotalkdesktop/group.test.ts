import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { KakaoTalkDesktopClient } from './client'
import { ComputerAgent } from './computer-agent'
import type { DesktopWindow } from './controller'
import { FileLock } from './lock'
import { ActionPacer, SendLimiter } from './pacing'
import { FakeDesktop, MAIN_WINDOW, noSleep, reply, ScriptedClient, toolUse } from './test-helpers'

const finish = (result: unknown) => reply([toolUse('finish', { success: true, note: '', result }, null)])

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function tempPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kd-group-'))
  dirs.push(dir)
  return join(dir, name)
}

const roomy = { maxSendsPerHour: 10, maxSendsPerDay: 10, minSendGapMs: 0 }
const TITLE = '홍길동, 김민지'
/** The picker on the left, the new group's window on the right, the main window between and behind. */
const PICKER: DesktopWindow = { id: '7', name: '대화상대 선택', x: 0, y: 0, width: 600, height: 1080 }
/** The new chat menu: unnamed, over the main window, under the new chat button. */
const MENU: DesktopWindow = { id: '5', name: '', x: 760, y: 120, width: 300, height: 200 }
const groupWindow = (name = TITLE): DesktopWindow => ({ id: '8', name, x: 1320, y: 0, width: 600, height: 1080 })
/** The 그룹채팅방 정보 설정 dialog as its own unnamed window, over the main window where its buttons are. */
const DIALOG_WINDOW: DesktopWindow = { id: '9', name: '', x: 660, y: 300, width: 600, height: 600 }

const clickedAt = (desktop: FakeDesktop, x: number, y: number) =>
  desktop.calls.some((c) => c.op === 'click' && c.args[0] === x && c.args[1] === y)
const menuOpen = (desktop: FakeDesktop) => clickedAt(desktop, 900, 101) && !clickedAt(desktop, 900, 180)
/** The main window, the menu until 일반채팅 is clicked, and the picker from then until the click on its 확인. */
const shown = (desktop: FakeDesktop, menu = true) => {
  if (menuOpen(desktop)) return menu ? [MAIN_WINDOW.id, MENU.id] : [MAIN_WINDOW.id]
  return clickedAt(desktop, 900, 180) && !clickedAt(desktop, 500, 1050) ? [MAIN_WINDOW.id, PICKER.id] : [MAIN_WINDOW.id]
}

function setup(replies: ReturnType<typeof finish>[], caps = roomy, lockPath = tempPath('desktop.lock')) {
  const desktop = new FakeDesktop()
  desktop.windows = [PICKER, MENU, groupWindow(), MAIN_WINDOW]
  desktop.visibleWindowIds = async () => shown(desktop)
  const activeWindow = desktop.activeWindow.bind(desktop)
  desktop.activeWindow = async () => (menuOpen(desktop) ? MENU : activeWindow())
  // The picker has focus once 일반채팅 is clicked, the group window once 확인 is.
  desktop.active = [PICKER, groupWindow()]
  const api = new ScriptedClient([...replies])
  const agent = new ComputerAgent(api, desktop, {
    pacer: new ActionPacer({ minActionGapMs: 0, jitterMs: 0 }, noSleep),
    sleep: noSleep,
  })
  const limiter = new SendLimiter({ caps, path: tempPath('l.json') })
  const lock = new FileLock(lockPath, { waitMs: 0, pollMs: 1, sleep: noSleep })
  return { desktop, api, client: new KakaoTalkDesktopClient(agent, desktop, { limiter, lock, sleep: noSleep }) }
}

// Model coordinates are 2/3 of screen pixels (1280 / 1920).
const button = finish({ new_chat_button: [600, 67] }) // (900, 101), in the main window
const menu = finish({ label: '일반채팅', item: [600, 120] })
const searched = (...friends: string[][]) =>
  finish({
    searches: [
      ['길동', friends[0]!],
      ['민지', friends[1]!],
    ].map(([term, f]) => ({ term, friends: f })),
  })
const found = searched(['홍길동'], ['김민지'])
const ticked = (selected = ['홍길동', '김민지']) => finish({ selected, confirm_button: [333, 700] }) // (500, 1050)
const groupRead = (over: Record<string, unknown> = {}) =>
  finish({
    chat_title: TITLE,
    member_count: 3,
    members: ['김민지', '홍길동'],
    input_box: [1067, 700], // (1601, 1050), in the group window
    input_empty: true,
    recent: [],
    ...over,
  })
const opened = [button, menu, found, ticked(), groupRead()]
/** The 그룹채팅방 정보 설정 dialog, drawn inside the main window right of the picker. */
const dialog = (over: Record<string, unknown> = {}) =>
  finish({
    dialog_shown: true,
    name_placeholder: TITLE,
    name_empty: true,
    confirm_label: '확인',
    confirm_button: [640, 460], // (960, 690)
    cancel_label: '취소',
    cancel_button: [700, 460], // (1050, 690)
    ...over,
  })
const noDialog = dialog({
  dialog_shown: false,
  name_placeholder: '',
  confirm_label: '',
  confirm_button: [0, 0],
  cancel_label: '',
  cancel_button: [0, 0],
})
const clicks = (desktop: FakeDesktop) => desktop.calls.filter((c) => c.op === 'click').map((c) => c.args.slice(0, 2))
const drafted = (draft: string) => finish({ draft })
const posted = (text: string) => finish({ recent: [{ sender: 'me', text, time: null }], input_empty: true })

const ops = (desktop: FakeDesktop) => desktop.calls.filter((c) => c.op !== 'screenshot')
const typed = (desktop: FakeDesktop) => desktop.calls.some((c) => c.op === 'typeText' || c.op === 'key')
const escapeOnly = (desktop: FakeDesktop) =>
  desktop.calls.filter((c) => c.op === 'key' || c.op === 'typeText').map((c) => c.args[0])

describe('createGroupChat', () => {
  it('ticks the resolved friends, checks the new window and sends the first message through the send path', async () => {
    const { client, desktop } = setup([...opened, drafted('다들 안녕'), posted('다들 안녕')])
    expect(await client.createGroupChat(['길동님', '민지'], '다들 안녕')).toEqual({
      chat: TITLE,
      members: ['홍길동', '김민지'],
      requested: ['길동님', '민지'],
      dry_run: false,
      text: '다들 안녕',
      sent: true,
      observed: '다들 안녕',
    })
    expect(ops(desktop)).toEqual([
      { op: 'click', args: [900, 101, 'left', 1, undefined] }, // new chat button
      { op: 'move', args: [910, 315] }, // off the button, whose tooltip would cover the menu
      { op: 'click', args: [900, 180, 'left', 1, undefined] }, // 일반채팅
      { op: 'click', args: [500, 1050, 'left', 1, undefined] }, // 확인
      { op: 'click', args: [1601, 1050, 'left', 1, undefined] },
      { op: 'key', args: ['ctrl+a', undefined] }, // empties the message box before the paste
      { op: 'key', args: ['Delete', undefined] },
      { op: 'typeText', args: ['다들 안녕'] },
      { op: 'move', args: [1620, 10] }, // the pointer rests on the title bar while the model reads
      { op: 'lowerPopupsAbove', args: ['8'] }, // and popups above the chat go underneath it
      { op: 'click', args: [1601, 1050, 'left', 1, undefined] },
      { op: 'key', args: ['Return', undefined] },
      { op: 'move', args: [1620, 10] },
      { op: 'lowerPopupsAbove', args: ['8'] },
      { op: 'key', args: ['Escape', undefined] }, // closes the new chat after the check
    ])
  })

  it('closes the new window without typing on a dry run, even with the send caps used up', async () => {
    const { client, desktop, api } = setup(opened, { ...roomy, maxSendsPerHour: 0 })
    expect(await client.createGroupChat(['길동님', '민지'], '', { dryRun: true })).toMatchObject({
      chat: TITLE,
      members: ['홍길동', '김민지'],
      dry_run: true,
      sent: false,
    })
    expect(escapeOnly(desktop)).toEqual(['Escape'])
    expect(api.requests).toHaveLength(5)
  })

  it('stops before ticking anyone when a member is no friend or could be several', async () => {
    const cases = [
      [searched(['홍길동'], []), 'not_found'],
      [searched(['홍길동'], ['김민지', '이민지']), 'ambiguous'],
    ] as const
    for (const [search, code] of cases) {
      const { client, desktop, api } = setup([button, menu, search])
      desktop.active = [PICKER]
      await expect(client.createGroupChat(['길동님', '민지'], 'x')).rejects.toMatchObject({ code })
      // The picker was closed, nothing was ticked or confirmed, and no tick task ran.
      expect(escapeOnly(desktop)).toEqual(['Escape'])
      expect(desktop.calls.filter((c) => c.op === 'click')).toHaveLength(2)
      expect(api.requests).toHaveLength(3)
    }
  })

  it('refuses fewer than 2, more than 10 or repeated members before any model call', async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `친구${i}`)
    for (const members of [['홍길동'], [], eleven, ['홍길동', ' 홍길동 '], ['홍길동', '']]) {
      const { client, api } = setup([])
      await expect(client.createGroupChat(members, 'x')).rejects.toMatchObject({ code: 'invalid_option' })
      expect(api.requests).toHaveLength(0)
    }
    const empty = setup([])
    await expect(empty.client.createGroupChat(['홍길동', '김민지'], ' ')).rejects.toMatchObject({
      code: 'invalid_option',
    })
  })

  it('refuses two names that resolve to the same friend, before ticking', async () => {
    const { client, desktop, api } = setup([
      button,
      menu,
      finish({
        searches: [
          { term: '길동', friends: ['홍길동'] },
          { term: '홍길동', friends: ['홍길동'] },
        ],
      }),
    ])
    desktop.active = [PICKER]
    await expect(client.createGroupChat(['길동님', '홍길동'], 'x')).rejects.toMatchObject({ code: 'invalid_option' })
    expect(api.requests).toHaveLength(3)
  })

  it('does not click 확인 unless exactly the resolved friends are ticked', async () => {
    const { client, desktop } = setup([button, menu, found, ticked(['홍길동', '김민지', '고길동'])])
    desktop.active = [PICKER]
    await expect(client.createGroupChat(['길동님', '민지'], 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(desktop.calls.filter((c) => c.op === 'click')).toHaveLength(2)
    expect(escapeOnly(desktop)).toEqual(['Escape'])
  })

  it('refuses before typing when the new window is not a new group of exactly those friends', async () => {
    const readings = [
      groupRead({ chat_title: '홍길동' }), // the model read another title than X11 has
      groupRead({ members: ['홍길동'] }),
      groupRead({ member_count: 4 }),
      groupRead({ recent: [{ sender: '홍길동', text: '안녕', time: null }] }),
    ]
    for (const reading of readings) {
      const { client, desktop } = setup([button, menu, found, ticked(), reading])
      await expect(client.createGroupChat(['길동님', '민지'], 'x')).rejects.toMatchObject({ code: 'task_failed' })
      expect(escapeOnly(desktop)).toEqual(['Escape'])
    }
    // The X11 title names someone else, though the model read that same title.
    const other = setup([button, menu, found, ticked(), noDialog, groupRead({ chat_title: '홍길동, 고길동' })])
    other.desktop.windows = [PICKER, MENU, groupWindow('홍길동, 고길동'), MAIN_WINDOW]
    other.desktop.active = [PICKER, groupWindow('홍길동, 고길동')]
    await expect(other.client.createGroupChat(['길동님', '민지'], 'x')).rejects.toMatchObject({
      message: expect.stringContaining('Nothing was typed'),
    })
    expect(escapeOnly(other.desktop)).toEqual(['Escape'])
  })

  it('refuses when the window that has focus after 확인 is not a new one', async () => {
    const { client, desktop } = setup([button, menu, found, ticked(), noDialog])
    desktop.active = [PICKER, MAIN_WINDOW]
    // No new window and no 그룹채팅방 정보 설정 dialog either.
    await expect(client.createGroupChat(['길동님', '민지'], 'x')).rejects.toMatchObject({
      code: 'task_failed',
      message: expect.stringContaining('No new chat window has focus'),
    })
    expect(typed(desktop)).toBe(false)
  })

  it('cancels the 그룹채팅방 정보 설정 dialog on a dry run and reports its default name', async () => {
    const { client, desktop, api } = setup([button, menu, found, ticked(), dialog(), noDialog])
    desktop.active = [PICKER, MAIN_WINDOW]
    expect(await client.createGroupChat(['길동님', '민지'], '', { dryRun: true })).toEqual({
      chat: TITLE,
      default_name: TITLE,
      members: ['홍길동', '김민지'],
      requested: ['길동님', '민지'],
      dry_run: true,
      text: '',
      sent: false,
      observed: null,
    })
    // New chat button, 일반채팅, the picker's 확인, then the dialog's 취소; nothing typed.
    expect(clicks(desktop)).toEqual([
      [900, 101],
      [900, 180],
      [500, 1050],
      [1050, 690],
    ])
    expect(typed(desktop)).toBe(false)
    expect(api.requests).toHaveLength(6)
  })

  it('confirms the 그룹채팅방 정보 설정 dialog with the name left empty, then checks the new window and sends', async () => {
    const { client, desktop } = setup([
      button,
      menu,
      found,
      ticked(),
      dialog(),
      groupRead(),
      drafted('안녕'),
      posted('안녕'),
    ])
    desktop.active = [PICKER, MAIN_WINDOW, groupWindow()]
    expect(await client.createGroupChat(['길동님', '민지'], '안녕')).toMatchObject({
      chat: TITLE,
      default_name: TITLE,
      sent: true,
    })
    expect(ops(desktop).slice(3, 6)).toEqual([
      { op: 'click', args: [500, 1050, 'left', 1, undefined] }, // the picker's 확인
      { op: 'click', args: [960, 690, 'left', 1, undefined] }, // the dialog's 확인
      { op: 'click', args: [1601, 1050, 'left', 1, undefined] }, // the new window's input box
    ])
  })

  it('clicks nothing in the dialog when the reported button is mislabeled, outside the main window or the name is set', async () => {
    const cases = [
      [dialog({ cancel_label: '확인' }), true],
      [dialog({ confirm_label: '취소' }), false],
      [dialog({ confirm_button: [200, 460] }), false], // (300, 690) is in the picker
      [dialog({ name_empty: false }), false],
    ] as const
    for (const [reading, dryRun] of cases) {
      const { client, desktop } = setup([button, menu, found, ticked(), reading])
      desktop.active = [PICKER, MAIN_WINDOW]
      await expect(client.createGroupChat(['길동님', '민지'], 'x', { dryRun })).rejects.toMatchObject({
        code: 'task_failed',
      })
      expect(clicks(desktop)).toHaveLength(3)
      expect(typed(desktop)).toBe(false)
    }
  })

  it('fails closed when the dialog does not end as expected', async () => {
    // 확인 opened no new window: nothing is typed.
    const real = setup([button, menu, found, ticked(), dialog()])
    real.desktop.active = [PICKER, MAIN_WINDOW, MAIN_WINDOW]
    await expect(real.client.createGroupChat(['길동님', '민지'], 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(clicks(real.desktop)).toHaveLength(4)
    expect(typed(real.desktop)).toBe(false)
    // After 취소 the dialog is still showing, or a new window opened.
    const still = setup([button, menu, found, ticked(), dialog(), dialog()])
    const popped = setup([button, menu, found, ticked(), dialog(), noDialog])
    popped.desktop.visibleWindowIds = async () =>
      clickedAt(popped.desktop, 1050, 690) ? [MAIN_WINDOW.id, groupWindow().id] : shown(popped.desktop)
    for (const { client, desktop } of [still, popped]) {
      desktop.active = [PICKER, MAIN_WINDOW]
      await expect(client.createGroupChat(['길동님', '민지'], '', { dryRun: true })).rejects.toMatchObject({
        code: 'task_failed',
      })
      expect(typed(desktop)).toBe(false)
    }
  })

  it('takes the window that stays alone and focused after 일반채팅 for the picker, not one that shows first', async () => {
    const transient: DesktopWindow = { id: '6', name: '', x: 1300, y: 0, width: 300, height: 200 }
    const searchClick = reply([toolUse('left_click', { coordinate: [200, 60] })]) // (300, 90), the picker's search field
    const typing = reply([toolUse('type', { text: '길동' })])
    const { client, desktop } = setup([button, menu, searchClick, typing, found, ticked(), groupRead()])
    desktop.windows = [PICKER, MENU, transient, groupWindow(), MAIN_WINDOW]
    // After 일반채팅 another new window shows and has focus first, then the picker replaces it.
    const reads = [
      [MAIN_WINDOW.id, '6'],
      [MAIN_WINDOW.id, '6', PICKER.id],
      [MAIN_WINDOW.id, PICKER.id],
    ]
    desktop.visibleWindowIds = async () =>
      clickedAt(desktop, 900, 180) ? (reads.shift() ?? shown(desktop)) : shown(desktop)
    desktop.active = [transient, PICKER, PICKER, groupWindow()]
    expect(await client.createGroupChat(['길동님', '민지'], '', { dryRun: true })).toMatchObject({ dry_run: true })
    // The model's click and typing in the picker went through the read-only policy.
    expect(ops(desktop).slice(2, 5)).toEqual([
      { op: 'click', args: [900, 180, 'left', 1, undefined] },
      { op: 'click', args: [300, 90, 'left', 1, undefined] },
      { op: 'typeText', args: ['길동'] },
    ])
  })

  it('never takes the 일반채팅 menu for the picker while the menu stays open and focused after the click', async () => {
    const unnamed = { ...PICKER, name: '' }
    const searchClick = reply([toolUse('left_click', { coordinate: [200, 60] })])
    const typing = reply([toolUse('type', { text: '길동' })])
    const { client, desktop } = setup([button, menu, searchClick, typing, found, ticked(), groupRead()])
    desktop.windows = [unnamed, MENU, groupWindow(), MAIN_WINDOW]
    let reads = 0
    desktop.visibleWindowIds = async () =>
      clickedAt(desktop, 900, 180) && ++reads <= 4 ? [MAIN_WINDOW.id, MENU.id] : shown(desktop)
    desktop.activeWindow = async () => {
      if (clickedAt(desktop, 500, 1050)) return groupWindow()
      return reads <= 4 ? MENU : unnamed
    }
    expect(await client.createGroupChat(['길동님', '민지'], '', { dryRun: true })).toMatchObject({ dry_run: true })
    expect(ops(desktop).slice(3, 5)).toEqual([
      { op: 'click', args: [300, 90, 'left', 1, undefined] },
      { op: 'typeText', args: ['길동'] },
    ])
  })

  /** The menu closes by itself during the first `closing` model reads of it; each click on its button opens a new one. */
  function closingMenu(replies: ReturnType<typeof finish>[], closing: number, move = 0) {
    const { client, desktop, api } = setup(replies)
    const opens = () => clicks(desktop).filter(([x, y]) => x === 900 && y === 101).length
    const now = () => ({ ...MENU, id: `m${opens()}`, x: MENU.x + (opens() > 1 ? move : 0) })
    const open = () =>
      opens() > 0 && !clickedAt(desktop, 900, 180) && !(opens() <= closing && api.requests.length >= 1 + opens())
    const windowAt = desktop.windowAt.bind(desktop)
    desktop.windowAt = async (x, y) => {
      desktop.windows = [PICKER, ...(open() ? [now()] : []), groupWindow(), MAIN_WINDOW]
      return windowAt(x, y)
    }
    desktop.visibleWindowIds = async () => (open() ? [MAIN_WINDOW.id, now().id] : shown(desktop, false))
    const activeWindow = FakeDesktop.prototype.activeWindow.bind(desktop)
    desktop.activeWindow = async () => {
      if (open()) return now()
      return clickedAt(desktop, 900, 180) ? activeWindow() : MAIN_WINDOW
    }
    return { client, desktop, api }
  }
  const menuGone = reply([toolUse('finish', { success: false, note: 'no menu', result: null }, null)])

  it('opens the menu again when it closed while it was read, and never clicks where it was', async () => {
    // The model still saw the menu, or looked too late.
    for (const first of [menu, menuGone]) {
      const { client, desktop } = closingMenu([button, first, menu, found, ticked(), groupRead()], 1)
      expect(await client.createGroupChat(['길동님', '민지'], '', { dryRun: true })).toMatchObject({ dry_run: true })
      expect(clicks(desktop)).toEqual([
        [900, 101],
        [900, 101],
        [900, 180],
        [500, 1050],
      ])
    }
  })

  it('gives up without clicking 일반채팅 when the menu never stays open', async () => {
    const { client, desktop } = closingMenu([button, menuGone, menuGone, menuGone, menuGone], 9)
    await expect(client.createGroupChat(['길동님', '민지'], 'x')).rejects.toMatchObject({
      code: 'task_failed',
      message: expect.stringContaining('did not stay open'),
    })
    expect(clicks(desktop)).toEqual(Array.from({ length: 4 }, () => [900, 101]))
    expect(typed(desktop)).toBe(false)
  })

  it('opens the picker again when it closed by itself before anything was searched in it', async () => {
    const { client, desktop } = setup([button, menu, menu, found, ticked(), groupRead()])
    const count = (x: number, y: number) => clicks(desktop).filter((c) => c[0] === x && c[1] === y).length
    // The first picker is gone at the third look at the windows after its 일반채팅 click.
    let looks = 0
    const menuShown = () => count(900, 101) > count(900, 180)
    const base = desktop.windows
    const windowAt = desktop.windowAt.bind(desktop)
    const nowMenu = () => ({ ...MENU, id: `m${count(900, 101)}` })
    desktop.windowAt = async (x, y) => {
      desktop.windows = base.map((w) => (w.id === MENU.id ? nowMenu() : w))
      return windowAt(x, y)
    }
    desktop.visibleWindowIds = async () => {
      if (menuShown()) return [MAIN_WINDOW.id, nowMenu().id]
      if (count(900, 180) === 1 && ++looks > 2) return [MAIN_WINDOW.id]
      return shown(desktop)
    }
    desktop.activeWindow = async () => {
      if (menuShown()) return nowMenu()
      return clickedAt(desktop, 500, 1050) ? groupWindow() : PICKER
    }
    expect(await client.createGroupChat(['길동님', '민지'], '', { dryRun: true })).toMatchObject({ dry_run: true })
    expect(clicks(desktop)).toEqual([
      [900, 101],
      [900, 180],
      [900, 101],
      [900, 180],
      [500, 1050],
    ])
  })

  it('stops before ticking anyone when several friends have exactly the name', async () => {
    const { client, desktop, api } = setup([button, menu, searched(['홍길동', '홍길동'], ['김민지'])])
    desktop.active = [PICKER]
    await expect(client.createGroupChat(['길동님', '민지'], 'x')).rejects.toMatchObject({
      code: 'ambiguous',
      message: expect.stringContaining('2 different friends'),
    })
    expect(api.requests).toHaveLength(3)
    expect(clicks(desktop)).toHaveLength(2)
    expect(escapeOnly(desktop)).toEqual(['Escape'])
  })

  it('refuses to go on when the picker is no longer the window that opened', async () => {
    const { client, desktop, api } = setup([button, menu, found, ticked()])
    // The picker is replaced by a window with another id once the search task is done.
    desktop.visibleWindowIds = async () =>
      api.requests.length >= 3 && clickedAt(desktop, 900, 180) ? [MAIN_WINDOW.id, '17'] : shown(desktop)
    desktop.active = [PICKER, { ...PICKER, id: '17' }]
    await expect(client.createGroupChat(['길동님', '민지'], 'x')).rejects.toMatchObject({
      code: 'task_failed',
      message: expect.stringContaining('no longer the window'),
    })
    expect(api.requests).toHaveLength(3)
    expect(clicks(desktop)).toHaveLength(2)
    expect(typed(desktop)).toBe(false)
  })

  it('finds the 그룹채팅방 정보 설정 dialog in an unnamed window of its own and cancels it there on a dry run', async () => {
    const { client, desktop, api } = setup([button, menu, found, ticked(), dialog(), noDialog])
    desktop.windows = [PICKER, MENU, DIALOG_WINDOW, groupWindow(), MAIN_WINDOW]
    desktop.active = [PICKER, DIALOG_WINDOW, MAIN_WINDOW]
    expect(await client.createGroupChat(['길동님', '민지'], '', { dryRun: true })).toMatchObject({
      default_name: TITLE,
      dry_run: true,
      sent: false,
    })
    expect(clicks(desktop).at(-1)).toEqual([1050, 690])
    expect(typed(desktop)).toBe(false)
    expect(api.requests).toHaveLength(6)
  })

  it('confirms the dialog in its own window, then checks the chat window that opens and sends', async () => {
    const { client, desktop } = setup([
      button,
      menu,
      found,
      ticked(),
      dialog(),
      groupRead(),
      drafted('안녕'),
      posted('안녕'),
    ])
    desktop.windows = [PICKER, MENU, DIALOG_WINDOW, groupWindow(), MAIN_WINDOW]
    desktop.active = [PICKER, DIALOG_WINDOW, groupWindow()]
    expect(await client.createGroupChat(['길동님', '민지'], '안녕')).toMatchObject({ default_name: TITLE, sent: true })
    expect(clicks(desktop).slice(2, 5)).toEqual([
      [500, 1050], // the picker's 확인
      [960, 690], // the dialog's 확인, in its own window
      [1601, 1050], // the new chat window's input box
    ])
  })

  it('counts against the send caps: refused at a cap before any model call, and the send uses a slot', async () => {
    const capped = setup([], { ...roomy, maxSendsPerHour: 0 })
    await expect(capped.client.createGroupChat(['길동님', '민지'], 'x')).rejects.toMatchObject({
      code: 'rate_limited',
    })
    expect(capped.api.requests).toHaveLength(0)

    const { client } = setup([...opened, drafted('x'), posted('x')], { ...roomy, maxSendsPerHour: 1 })
    expect((await client.createGroupChat(['길동님', '민지'], 'x')).sent).toBe(true)
    await expect(client.sendMessage('홍길동', 'y')).rejects.toMatchObject({ code: 'rate_limited' })
  })

  it('waits for the desktop lock even on a dry run', async () => {
    const lockPath = tempPath('desktop.lock')
    const release = await new FileLock(lockPath, { waitMs: 0, pollMs: 1, sleep: noSleep }).acquire()
    const { client, api } = setup(opened, roomy, lockPath)
    await expect(client.createGroupChat(['길동님', '민지'], '', { dryRun: true })).rejects.toMatchObject({
      code: 'busy',
    })
    expect(api.requests).toHaveLength(0)
    release()
  })
})
