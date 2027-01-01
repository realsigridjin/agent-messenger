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
const CHAT = '꽃집'
const chat: DesktopWindow = { id: '2', name: CHAT, x: 0, y: 0, width: 1920, height: 1500 }
const OLD = '(1/2) 튤립으로 할게요.\n튤립 열 송이요.'
const NEW = OLD.replaceAll('튤립', '장미')

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const located = (over = {}) =>
  finish({
    found: true,
    chat_title: CHAT,
    is_self_chat: false,
    is_channel: false,
    input_empty: true,
    matches: 1,
    bubble: [900, 400],
    marked: false,
    ...over,
  })
const view = (name: string, label = '', control: number[] | null = null, field: number[] | null = null) =>
  finish({ view: name, label, control, field })
const menu = view('menu', '수정', [950, 450])
const editing = view('editing', '수정', [1100, 600], [600, 600])
const seen = (text: string, edited: boolean, pending = false) => finish({ pending, bubbles: [{ text, edited }] })

/** Escape closes the chat window, as the app does. */
class EditDesktop extends FakeDesktop {
  override async key(combo: string, repeat?: number) {
    await super.key(combo, repeat)
    if (combo === 'Escape') this.active = [MAIN_WINDOW]
  }
}

function setup(replies: ReturnType<typeof finish>[], field: string | null = OLD) {
  const dir = mkdtempSync(join(tmpdir(), 'kd-edit-'))
  dirs.push(dir)
  const desktop = new EditDesktop()
  desktop.windows = [chat, MAIN_WINDOW]
  desktop.active = [chat]
  desktop.field = field
  const api = new ScriptedClient(replies)
  const agent = new ComputerAgent(api, desktop, {
    pacer: new ActionPacer({ minActionGapMs: 0, jitterMs: 0 }, noSleep),
    sleep: noSleep,
  })
  const limiter = new SendLimiter({
    caps: { maxSendsPerHour: 1, maxSendsPerDay: 9, minSendGapMs: 0 },
    path: join(dir, 'l.json'),
  })
  const lock = new FileLock(join(dir, 'lock'), { waitMs: 0, pollMs: 1, sleep: noSleep })
  const client = new KakaoTalkDesktopClient(agent, desktop, { limiter, lock, sleep: noSleep })
  const ops = (op: string) => desktop.calls.filter((c) => c.op === op)
  return { client, desktop, limiter, ops, api }
}
const change = { find: '튤립', replace: '장미' }

// The default screen is 1920 wide and shown to the model at 1280, so model points are scaled by 1.5.
const at = (x: number, y: number) => [x * 1.5, y * 1.5]

describe('editMessage', () => {
  it('replaces every occurrence in the exact text of the message and presses only the apply button', async () => {
    const { client, ops, api } = setup([
      located(),
      menu,
      view('notice', '확인', [640, 500]),
      editing,
      editing,
      seen(NEW, true),
    ])
    expect(await client.editMessage(CHAT, { ...change, message: '(1/2)' })).toEqual({
      chat: CHAT,
      requested: CHAT,
      before: OLD,
      text: NEW,
      replaced: 2,
      edited: true,
      observed: NEW,
    })
    expect(ops('click').map((c) => [c.args[0], c.args[1], c.args[2]])).toEqual([
      [...at(900, 400), 'right'],
      [...at(950, 450), 'left'],
      [...at(640, 500), 'left'],
      [...at(600, 600), 'left'],
      [...at(1100, 600), 'left'],
    ])
    expect(ops('typeText').map((c) => c.args[0])).toEqual([NEW])
    expect(ops('key').map((c) => c.args[0])).toEqual(['Escape'])
    for (const request of api.requests.slice(1)) {
      expect(request.tools?.map((t) => ('name' in t ? t.name : t.type))).toEqual(['finish'])
    }
  })

  it('counts an edit against the send caps', async () => {
    const { client, limiter } = setup([located(), menu, editing, editing, seen(NEW, true)])
    await client.editMessage(CHAT, change)
    expect(() => limiter.check()).toThrow('Hourly send cap')
  })

  it('refuses no match, several matches and a draft before touching the message', async () => {
    for (const [over, code] of [
      [{ matches: 0, bubble: null }, 'not_found'],
      [{ matches: 2, bubble: null }, 'ambiguous'],
      [{ input_empty: false }, 'task_failed'],
    ] as const) {
      const { client, ops } = setup([located(over)])
      await expect(client.editMessage(CHAT, change)).rejects.toMatchObject({ code, beforeSubmission: 'edit' })
      expect(ops('click')).toHaveLength(0)
    }
  })

  it('never clicks another menu item when 수정 is not offered', async () => {
    for (const shown of [view('menu'), view('menu', '삭제', [950, 480]), view('other')]) {
      const { client, ops } = setup([located(), shown])
      await expect(client.editMessage(CHAT, change)).rejects.toMatchObject({ beforeSubmission: 'edit' })
      expect(ops('click').map((c) => c.args[2])).toEqual(['right'])
    }
  })

  it('types nothing into a field that does not hold the message, such as an ordinary message box', async () => {
    for (const field of [null, '다른 글', '튤립만 있는 글']) {
      const { client, ops, limiter } = setup([located(), menu, editing], field)
      await expect(client.editMessage(CHAT, { ...change, message: '(1/2)' })).rejects.toMatchObject({
        code: 'task_failed',
        beforeSubmission: 'edit',
      })
      expect(ops('typeText')).toHaveLength(0)
      expect(() => limiter.check()).not.toThrow()
    }
  })

  it('discards the edit when the field changed the text, focus moved or the button is a cancel button', async () => {
    for (const problem of ['cut', 'focus', 'cancel']) {
      const last = problem === 'cancel' ? view('editing', '취소', [1100, 600], [600, 600]) : editing
      const { client, desktop, ops } = setup([located(), menu, editing, last])
      const type = desktop.typeText.bind(desktop)
      desktop.typeText = async (text) => {
        await type(text)
        if (problem === 'cut') desktop.field = text.slice(0, 5)
        if (problem === 'focus') desktop.active = [{ ...chat, id: '9', name: '다른 방' }]
      }
      desktop.visible = ['1', '2', '9']
      await expect(client.editMessage(CHAT, change)).rejects.toMatchObject({ beforeSubmission: 'edit' })
      expect(ops('click')).toHaveLength(3)
      expect(ops('key').map((c) => c.args[0])).toEqual(problem === 'focus' ? [] : ['ctrl+a', 'Delete', 'Escape'])
    }
  })

  it('reports an edit it cannot see as unconfirmed', async () => {
    for (const [shown, marked] of [
      [seen(OLD, false), false],
      [seen(NEW, true, true), false],
      [seen(NEW.slice(0, 14), true), true],
    ] as const) {
      const { client } = setup([located({ marked }), menu, editing, editing, shown])
      const result = await client.editMessage(CHAT, change)
      expect(result.edited).toBe(false)
      expect(result.unconfirmed).toContain('before retrying')
    }
  })
})
