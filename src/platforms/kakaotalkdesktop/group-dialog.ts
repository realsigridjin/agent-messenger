import { z } from 'zod'

import type { DesktopWindow } from './controller'
import type { GroupDriver } from './group'
import { framePoint } from './image'
import { sameChat } from './names'
import { objectOf, pointParser, pointSchema } from './schemas'
import { KakaoDesktopError, type KakaoDesktopFrame } from './types'

/**
 * The 그룹채팅방 정보 설정 dialog some KakaoTalk versions show after the friend picker's 확인, before the
 * new group's chat window opens: drawn inside the main window, or as a new window of its own with an
 * empty X11 title. The model only reads it; openGroup decides
 * which button to press and clickDialog presses it after checking the label and the window under it.
 */

const failed = (message: string) => new KakaoDesktopError(message, 'task_failed')

const DIALOG_TITLE = '그룹채팅방 정보 설정'

/** A window that can be the dialog itself: unnamed, as under Wine, or titled like it; never a chat window. */
export const isDialogWindow = (win: DesktopWindow) => win.name.trim() === '' || sameChat(win.name, DIALOG_TITLE)

const dialogStep =
  'After 확인 was clicked in the friend picker of a new group chat, KakaoTalk may show a dialog titled 그룹채팅방 정보 설정, inside the main window or as a small window of its own, with a group photo, a group name field with a character counter such as 0/50, and 확인 and 취소 buttons at its bottom right. Do not click, type or close anything. Report whether that dialog is showing; the placeholder text of its name field exactly as shown (usually the member names joined with commas), without the counter; whether the name field is empty apart from that placeholder; and the text and center of its 확인 button and of its 취소 button (the buttons at the bottom, not the X at its top right). If no such dialog is showing, report dialog_shown false, empty texts and [0, 0] for both buttons.'

/** The model's reading of the 그룹채팅방 정보 설정 dialog; it never clicks in it. */
export async function groupDialog(driver: GroupDriver) {
  const label = { type: 'string' }
  const read = await driver.run({
    instruction: dialogStep,
    resultSchema: objectOf({
      dialog_shown: { type: 'boolean' },
      name_placeholder: label,
      name_empty: { type: 'boolean' },
      confirm_label: label,
      confirm_button: pointSchema,
      cancel_label: label,
      cancel_button: pointSchema,
    }),
    resultParser: z.object({
      dialog_shown: z.boolean(),
      name_placeholder: z.string(),
      name_empty: z.boolean(),
      confirm_label: z.string(),
      confirm_button: pointParser,
      cancel_label: z.string(),
      cancel_button: pointParser,
    }),
    readOnly: true,
  })
  const { result: r, frame } = read
  return {
    shown: r.dialog_shown,
    placeholder: r.name_placeholder,
    nameEmpty: r.name_empty,
    confirm: { want: '확인', label: r.confirm_label, point: r.confirm_button, frame } satisfies DialogButton,
    cancel: { want: '취소', label: r.cancel_label, point: r.cancel_button, frame } satisfies DialogButton,
  }
}

/** A dialog button as the model reported it, with the label it must have to be clicked. */
export interface DialogButton {
  want: '확인' | '취소'
  label: string
  point: readonly number[]
  frame: KakaoDesktopFrame
}

/**
 * Clicks a button of the dialog only when its label reads as wanted and the point is in `host`, the
 * window that shows the dialog: the main window, or the dialog's own window (see isDialogWindow).
 */
export async function clickDialog(
  driver: GroupDriver,
  host: DesktopWindow,
  { want, label, point, frame }: DialogButton,
) {
  if (!sameChat(label, want)) {
    throw failed(`The dialog button the model reported reads "${label}", not ${want}; it was not clicked.`)
  }
  const [x, y] = framePoint(point, frame)
  const under = await driver.desktop.windowAt(x, y)
  if (under === null || under.id !== host.id) {
    throw failed(`The ${want} button the model reported is not in the window of the dialog; it was not clicked.`)
  }
  await driver.desktop.click(x, y, 'left', 1)
}
