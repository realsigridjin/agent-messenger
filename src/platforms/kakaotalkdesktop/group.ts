import { z } from 'zod'

import { isMainWindow, type AgentTask } from './computer-agent'
import type { DesktopController, DesktopWindow } from './controller'
import { clickDialog, groupDialog, isDialogWindow } from './group-dialog'
import { framePoint } from './image'
import { resolveName, sameChat, withoutHonorific } from './names'
import type { Sleep } from './pacing'
import {
  composerParser,
  composerSchema,
  objectOf,
  pointParser,
  pointSchema,
  RECENT_BUBBLES,
  type ComposerView,
} from './schemas'
import { KakaoDesktopError, type KakaoDesktopRunResult } from './types'

/** One friend is the 1:1 chat, so a group invites at least two. */
export const MIN_GROUP_MEMBERS = 2
export const MAX_GROUP_MEMBERS = 10

/** The friend picker is looked for this often after 일반채팅, at most this many times (5 s). */
const PICKER_READ_GAP_MS = 500
const PICKER_READS = 10
/** A picker must still be open this long after it was found, and is opened at most this many times. */
const PICKER_SETTLE_MS = 1000
const PICKER_ATTEMPTS = 3
/** The new chat menu is looked for this often after a click on its button, and opened at most this many times. */
const MENU_READ_GAP_MS = 250
const MENU_READS = 8
const MENU_ATTEMPTS = 4

/** What creating a group needs from the client: its model loop (which counts usage), the display and its sleep. */
export interface GroupDriver {
  run<T>(task: AgentTask<T>): Promise<KakaoDesktopRunResult<T>>
  readonly desktop: DesktopController
  readonly sleep: Sleep
}

/**
 * Where openGroup left the new group: its chat window after the checks, with what the send path
 * needs from it, or, on a dry run that met the 그룹채팅방 정보 설정 dialog, nothing open after 취소.
 * `members` are the friends ticked, by the names the picker showed; `defaultName` is the group
 * name that dialog proposed, or null when the app opened the chat window without it.
 */
export type OpenedGroup =
  | { kind: 'window'; window: DesktopWindow; members: string[]; composer: ComposerView; defaultName: string | null }
  | { kind: 'cancelled'; members: string[]; defaultName: string }

const invalid = (message: string) => new KakaoDesktopError(message, 'invalid_option')
const failed = (message: string) => new KakaoDesktopError(message, 'task_failed')
const list = (names: readonly string[]) => names.map((n) => `"${n}"`).join(', ') || 'nobody'

/** Every name in `want` exactly once in `seen`, and nothing else. */
const sameNames = (seen: readonly string[], want: readonly string[]) =>
  seen.length === want.length && want.every((n) => seen.filter((s) => sameChat(s, n)).length === 1)

/** A group without a name of its own is titled with its members' names, joined with commas. */
const titleNames = (title: string, members: readonly string[]) => sameNames(title.split(','), members)

/** The member names as given, trimmed: 2 to 10 distinct friend names, each on one line. */
export function parseMembers(members: readonly string[]): string[] {
  const names = members.map((m) => m.trim())
  if (names.some((n) => n === '' || /[\r\n]/.test(n))) throw invalid('Every member must be a friend name on one line.')
  if (names.length < MIN_GROUP_MEMBERS) {
    throw invalid(
      `A group chat needs at least ${MIN_GROUP_MEMBERS} friends; for one friend, send to your 1:1 chat with them.`,
    )
  }
  if (names.length > MAX_GROUP_MEMBERS)
    throw invalid(`A group chat is created with at most ${MAX_GROUP_MEMBERS} friends.`)
  const repeated = names.find((n, i) => names.findIndex((o) => sameChat(o, n)) !== i)
  if (repeated !== undefined) throw invalid(`"${repeated}" is given more than once.`)
  return names
}

const chatListStep =
  'Show the chat list of the main KakaoTalk window: close any open chat windows with their X button, click the chat icon in the left rail, and select 채팅 at the top of the list (not 오픈채팅). If the search field above the list still holds text from an earlier task, clear it with its X.'

/**
 * Opens a new regular group chat's window with exactly `requested` (see parseMembers), resolved
 * like chat names. The model only reads and, in the friend picker alone (`editWindow`), searches
 * and ticks; this code clicks the new chat button, 일반채팅 and 확인 at the points the model
 * reported, after checking the window under them (see clickRegularChat for the menu), and only once the picker shows exactly the
 * resolved friends ticked. A name that resolves to no friend, to several or to one name several friends share stops the flow before
 * anything is ticked. The window that opens must be new and focused, its X11 title and the model's
 * reading must name exactly those friends, its member count must be theirs plus you, and it must
 * have no messages; otherwise it is closed before anything is typed. Nothing here is typed into a
 * chat, so no room exists on the server yet. Some app versions first show the 그룹채팅방 정보 설정
 * dialog in the main window (see groupDialog): a dry run cancels it there, a real run confirms it
 * with the name left empty and then needs that same new window. That dialog may also be a new window
 * of its own, so a focused new window whose title does not name the friends is never taken for the
 * chat window before the dialog has been looked for.
 */
export async function openGroup(
  driver: GroupDriver,
  requested: readonly string[],
  dryRun: boolean,
): Promise<OpenedGroup> {
  const { desktop, sleep } = driver
  const button = await driver.run({
    instruction: `${chatListStep} Do not click the new chat button yourself: report the center of the new chat button, the speech-bubble icon with a plus at the top right of the chat list, next to the magnifier icon.`,
    resultSchema: objectOf({ new_chat_button: pointSchema }),
    resultParser: z.object({ new_chat_button: pointParser }),
    readOnly: true,
  })
  const [bx, by] = framePoint(button.result.new_chat_button, button.frame)
  const main = await desktop.windowAt(bx, by)
  if (main === null || !isMainWindow(main)) {
    throw failed('The new chat button the model reported is not in the main KakaoTalk window.')
  }
  const before = new Set([...(await desktop.visibleWindowIds()), main.id])
  const picker = await openPicker(driver, [bx, by], (id) => !before.has(id))

  let members: string[]
  try {
    members = await pickFriends(driver, picker, requested)
  } catch (error) {
    await closeWindow(desktop, picker)
    throw error
  }
  await sleep(1500)
  const isNew = (w: DesktopWindow | null): w is DesktopWindow =>
    w !== null && !before.has(w.id) && w.id !== picker.id && !isMainWindow(w)
  let win = await desktop.activeWindow()
  let defaultName: string | null = null
  const dialog = isNew(win) && titleNames(win.name, members) ? null : await groupDialog(driver)
  if (dialog?.shown === true) {
    // The dialog is drawn in the main window, or is the focused new window itself.
    const host = isNew(win) && isDialogWindow(win) ? win : main
    defaultName = dialog.placeholder
    if (dryRun) {
      await clickDialog(driver, host, dialog.cancel)
      await sleep(1000)
      const opened = (await desktop.visibleWindowIds()).filter((id) => !before.has(id) && id !== picker.id)
      if ((await groupDialog(driver)).shown) {
        throw failed('The 그룹채팅방 정보 설정 dialog is still showing after 취소 was clicked.')
      }
      if (opened.length > 0) {
        throw failed('A new window opened after 취소 in the 그룹채팅방 정보 설정 dialog. Nothing was typed into it.')
      }
      return { kind: 'cancelled', members, defaultName }
    }
    if (!dialog.nameEmpty) {
      throw failed(
        'The name field of the 그룹채팅방 정보 설정 dialog is not empty, so 확인 was not clicked; the dialog is still open.',
      )
    }
    await clickDialog(driver, host, dialog.confirm)
    await sleep(1500)
    win = await desktop.activeWindow()
    if (!isNew(win) || win.id === host.id) {
      throw failed(
        'No new chat window has focus after 확인 was clicked in the 그룹채팅방 정보 설정 dialog. Nothing was typed.',
      )
    }
  }
  if (!isNew(win)) throw failed('No new chat window has focus after 확인 was clicked in the friend picker.')
  const seen = await driver.run({
    instruction: `A chat window for a new group chat should be open and focused, titled "${win.name}". Do not type anything or click inside it. Report the chat name exactly as the window shows it, without the member count; the member count shown next to it; the names of the friends in the chat other than you (for a group without a name of its own, the names its title lists); the center of the message input box at the bottom; whether it is empty; and the last ${RECENT_BUBBLES} message bubbles (none in a new chat).`,
    resultSchema: objectOf({
      chat_title: { type: 'string' },
      member_count: { type: 'integer', description: 'The number shown next to the chat name, which counts you too.' },
      members: { type: 'array', items: { type: 'string' } },
      input_box: pointSchema,
      ...composerSchema,
    }),
    resultParser: composerParser.extend({
      chat_title: z.string(),
      member_count: z.number().int(),
      members: z.array(z.string()),
      input_box: pointParser,
    }),
    readOnly: true,
  })
  const mismatch = groupMismatch(win, seen.result, members)
  if (mismatch !== null) {
    await closeWindow(desktop, win)
    throw failed(`Refusing to type: ${mismatch}. Nothing was typed, so no group was created.`)
  }
  return { kind: 'window', window: win, members, composer: { ...seen.result, frame: seen.frame }, defaultName }
}

/**
 * Opens the friend picker and waits for it to settle. KakaoTalk now and then closes a picker right after
 * showing it; nothing has been searched or ticked in it by then, so it is opened again.
 */
async function openPicker(
  driver: GroupDriver,
  button: readonly [number, number],
  fresh: (id: string) => boolean,
): Promise<DesktopWindow> {
  for (let attempt = 0; attempt < PICKER_ATTEMPTS; attempt++) {
    const menus = await clickRegularChat(driver, button, fresh)
    const picker = await findPicker(driver, (id) => fresh(id) && !menus.has(id))
    await driver.sleep(PICKER_SETTLE_MS)
    if ((await driver.desktop.visibleWindowIds()).includes(picker.id)) return picker
  }
  throw failed(`The friend picker closed by itself ${PICKER_ATTEMPTS} times; nothing was searched or ticked.`)
}

/**
 * Opens the new chat menu and clicks 일반채팅 in it. The menu is an unnamed window of its own that KakaoTalk
 * closes by itself, seen 2.5 s after it opened, which is less than the model may need to read it; a
 * click where it used to be lands on the chat list. So the item is clicked only while the menu it was
 * read in, or one opened again at the same place and size, has focus and is what the point hits.
 * Returns the ids of every menu window opened, none of which is the picker.
 */
async function clickRegularChat(
  driver: GroupDriver,
  button: readonly [number, number],
  fresh: (id: string) => boolean,
): Promise<ReadonlySet<string>> {
  const { desktop } = driver
  const menus = new Set<string>()
  let read: { menu: DesktopWindow; at: [number, number] } | null = null
  for (let attempt = 0; attempt < MENU_ATTEMPTS; attempt++) {
    await desktop.click(button[0], button[1], 'left', 1)
    const menu = await newFocusedWindow(driver, fresh, menus)
    if (menu === null) continue
    // Off the button, whose tooltip would otherwise come up over the menu.
    await desktop.move(menu.x + Math.round(menu.width / 2), menu.y + menu.height - 5)
    if (read === null) {
      try {
        const at = await readRegularChat(driver)
        if ((await desktop.windowAt(at[0], at[1]))?.id === menu.id) read = { menu, at }
        else if (await hasFocus(desktop, menu)) {
          throw failed('The 일반채팅 item the model reported is not in the new chat menu; it was not clicked.')
        }
      } catch (error) {
        // The model may have looked after the menu closed; with the menu still open its answer stands.
        const closed = error instanceof KakaoDesktopError && error.code === 'task_failed'
        if (!closed || (await hasFocus(desktop, menu))) throw error
      }
    }
    if (read === null) continue
    const { menu: seen, at } = read
    const samePlace = menu.x === seen.x && menu.y === seen.y && menu.width === seen.width && menu.height === seen.height
    if (!samePlace) {
      read = null
      continue
    }
    if ((await hasFocus(desktop, menu)) && (await desktop.windowAt(at[0], at[1]))?.id === menu.id) {
      await desktop.click(at[0], at[1], 'left', 1)
      return menus
    }
  }
  throw failed(`The new chat menu did not stay open in ${MENU_ATTEMPTS} attempts; 일반채팅 was not clicked.`)
}

const hasFocus = async (desktop: DesktopController, win: DesktopWindow) => (await desktop.activeWindow())?.id === win.id

/**
 * The one new window (`fresh`, and not in `known`) that is visible and focused, looked for a few times, or
 * null. Every new window it saw is added to `known`, focused or not.
 */
async function newFocusedWindow(
  driver: GroupDriver,
  fresh: (id: string) => boolean,
  known: Set<string>,
): Promise<DesktopWindow | null> {
  const earlier = new Set(known)
  for (let read = 0; read < MENU_READS; read++) {
    await driver.sleep(MENU_READ_GAP_MS)
    const shown = (await driver.desktop.visibleWindowIds()).filter((id) => fresh(id) && !earlier.has(id))
    for (const id of shown) known.add(id)
    const [only, ...others] = shown
    const focused = await driver.desktop.activeWindow()
    if (only !== undefined && others.length === 0 && focused?.id === only) return focused
  }
  return null
}

/** Where the open new chat menu shows 일반채팅, on the screen. */
async function readRegularChat(driver: GroupDriver): Promise<[number, number]> {
  const menu = await driver.run({
    instruction:
      'A small menu should be open under the new chat button at the top right of the main KakaoTalk window, with items such as 일반채팅 and 오픈채팅. It closes by itself soon, so do not click, take another screenshot or wait. Report the center of the 일반채팅 item (a regular chat with friends, never 오픈채팅) and its text exactly as shown. If no such menu is open, finish with success false.',
    resultSchema: objectOf({ label: { type: 'string' }, item: pointSchema }),
    resultParser: z.object({ label: z.string(), item: pointParser }),
    readOnly: true,
    observeOnly: true,
  })
  if (!sameChat(menu.result.label, '일반채팅')) {
    throw failed(`The menu item the model reported reads "${menu.result.label}", not 일반채팅.`)
  }
  return framePoint(menu.result.item, menu.frame)
}

/**
 * The friend picker 일반채팅 opened: the one new window (`fresh`) that two reads in a row show alone
 * and that then has focus. `fresh` must leave out the menu 일반채팅 was clicked in: it is an unnamed
 * window like the picker and was seen to outlive the click by 1.7 s, longer than two reads. Another
 * window the app shows on the way can also be new and focused for a moment, hence the two reads. Taking
 * either for the picker gets the picker's own clicks refused as clicks in a window the task may not use. The ids are
 * the ones windowAt gives, which is what the read-only policy compares with `editWindow`.
 */
async function findPicker(driver: GroupDriver, fresh: (id: string) => boolean): Promise<DesktopWindow> {
  let previous: string | null = null
  for (let read = 0; read < PICKER_READS; read++) {
    await driver.sleep(PICKER_READ_GAP_MS)
    const [only, ...others] = (await driver.desktop.visibleWindowIds()).filter(fresh)
    const candidate = only !== undefined && others.length === 0 ? only : null
    if (candidate !== null && candidate === previous) {
      const focused = await driver.desktop.activeWindow()
      if (focused !== null && focused.id === candidate && !isMainWindow(focused)) return focused
    }
    previous = candidate
  }
  throw failed('No friend picker opened after 일반채팅 was clicked: no single new window stayed open with focus.')
}

/** Refuses unless the picker is still open under the id it had when it was found, so the task can use it. */
async function assertPickerOpen(desktop: DesktopController, picker: DesktopWindow): Promise<void> {
  if ((await desktop.visibleWindowIds()).includes(picker.id)) return
  throw failed(
    `The friend picker "${picker.name}" is no longer the window that opened after 일반채팅; nothing more was searched or ticked.`,
  )
}

/**
 * In the friend picker: the model searches each name and reports the friends shown; the names are
 * resolved here (a name without its honorific, or the one friend containing it), and only then
 * does the model tick exactly those friends. 확인 is clicked here once the ticked names match.
 */
async function pickFriends(driver: GroupDriver, picker: DesktopWindow, requested: readonly string[]) {
  const terms = requested.map((name) => withoutHonorific(name) || name)
  await assertPickerOpen(driver.desktop, picker)
  const found = await driver.run({
    instruction: `The window "${picker.name}" is the friend picker for a new regular chat (일반채팅). For each of these search terms, in order: click the picker's search field at its top, clear it with BackSpace or Delete, type the term, and write down the name of every friend the list then shows, exactly as written, one entry per row: when several rows show the same name, write it once for each of those rows. Typing works in that window right after you click its search field. Do not tick any friend and do not click 확인 or 취소. When done, clear the search field. Search terms: ${JSON.stringify(terms)}`,
    resultSchema: objectOf({
      searches: {
        type: 'array',
        items: objectOf({ term: { type: 'string' }, friends: { type: 'array', items: { type: 'string' } } }),
      },
    }),
    resultParser: z.object({ searches: z.array(z.object({ term: z.string(), friends: z.array(z.string()) })) }),
    readOnly: true,
    editWindow: picker.id,
  })
  const members = requested.map((name, i) => {
    const search = found.result.searches[i]
    if (search === undefined || !sameChat(search.term, terms[i]!)) {
      throw failed(`The model did not report the picker's search for "${terms[i]}".`)
    }
    const friend = resolveName(name, search.friends, 'friend')
    // Different people can be saved under one name, and nothing the caller gives tells them apart.
    const rows = search.friends.filter((f) => sameChat(f, friend)).length
    if (rows > 1) {
      throw new KakaoDesktopError(`${rows} different friends are named "${friend}"; nobody was ticked.`, 'ambiguous', {
        suggestion: 'Rename the friend you mean in KakaoTalk so the name is unique, then use that name.',
        candidates: search.friends.filter((f) => sameChat(f, friend)),
      })
    }
    return friend
  })
  const repeated = members.find((n, i) => members.indexOf(n) !== i)
  if (repeated !== undefined) throw invalid(`More than one member name means the friend "${repeated}".`)

  await assertPickerOpen(driver.desktop, picker)
  const ticked = await driver.run({
    instruction: `The window "${picker.name}" is the friend picker for a new regular chat (일반채팅). Tick exactly these friends and nobody else: ${JSON.stringify(members)}. For each name: click the picker's search field, clear it, type the name, and click the checkbox of the friend whose name is exactly that name (not one whose name only contains it). If several rows show exactly that name, tick none of them and finish with success false. If anyone else is ticked, untick them. Do not click 확인 or 취소. Then clear the search field and report the name of every ticked friend, as the selected area of the picker shows them, and the center of the 확인 button at the bottom.`,
    resultSchema: objectOf({ selected: { type: 'array', items: { type: 'string' } }, confirm_button: pointSchema }),
    resultParser: z.object({ selected: z.array(z.string()), confirm_button: pointParser }),
    readOnly: true,
    editWindow: picker.id,
  })
  if (!sameNames(ticked.result.selected, members)) {
    throw failed(
      `The picker shows ${list(ticked.result.selected)} ticked, not exactly ${list(members)}; 확인 was not clicked.`,
    )
  }
  const [cx, cy] = framePoint(ticked.result.confirm_button, ticked.frame)
  const under = await driver.desktop.windowAt(cx, cy)
  if (under === null || under.id !== picker.id) {
    throw failed('The 확인 button the model reported is not in the friend picker; it was not clicked.')
  }
  await driver.desktop.click(cx, cy, 'left', 1)
  return members
}

interface GroupWindowReading {
  chat_title: string
  member_count: number
  members: string[]
  recent: unknown[]
}

/** Why the focused window is not a new group of exactly `members`, or null when it is. */
function groupMismatch(win: DesktopWindow, seen: GroupWindowReading, members: string[]): string | null {
  if (!sameChat(seen.chat_title, win.name)) {
    return `the focused window is titled "${win.name}", but the model read "${seen.chat_title}"`
  }
  if (!titleNames(win.name, members)) return `the window title "${win.name}" does not name exactly ${list(members)}`
  if (!sameNames(seen.members, members))
    return `the chat lists ${list(seen.members)} as members, not exactly ${list(members)}`
  if (seen.member_count !== members.length + 1) {
    return `the chat shows ${seen.member_count} members, not ${members.length + 1} (you and ${members.length} friends)`
  }
  if (seen.recent.length > 0) return 'the chat already has messages, so it is not a new group'
  return null
}

/**
 * Closes a window this flow opened, with Escape, but only while it has focus: in the main window
 * Escape hides KakaoTalk. A window that lost focus stays open for the next task, which starts by
 * closing chat windows; it holds nothing typed.
 */
export async function closeWindow(desktop: DesktopController, win: DesktopWindow): Promise<void> {
  const now = await desktop.activeWindow()
  if (now !== null && now.id === win.id && !isMainWindow(now)) await desktop.key('Escape')
}
