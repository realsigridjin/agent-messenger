import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MAX_ATTACHMENT_BYTES } from './attachment'
import { confirmsNewAttachment, confirmsNewBubble, KakaoTalkDesktopClient, SELF_CHAT } from './client'
import { ComputerAgent } from './computer-agent'
import type { DesktopWindow } from './controller'
import { FileLock } from './lock'
import { sameChat } from './names'
import { ActionPacer, SendLimiter, type Sleep } from './pacing'
import { FakeDesktop, MAIN_WINDOW, noSleep, reply, ScriptedClient, toolUse, ViewerDesktop } from './test-helpers'
import { KakaoDesktopError } from './types'

const finish = (result: unknown) => reply([toolUse('finish', { success: true, note: '', result }, null)])

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function tempPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kd-'))
  dirs.push(dir)
  return join(dir, name)
}

const roomy = { maxSendsPerHour: 10, maxSendsPerDay: 10, minSendGapMs: 0 }
const CHAT = '드레스샵'
/** The self chat's window title is the user's profile name. */
const PROFILE = '홍길동'

/** A chat window covering the whole 1920x1080 screen, in front of the main window. */
const chatWindow = (name: string, id = '2'): DesktopWindow => ({ id, name, x: 0, y: 0, width: 1920, height: 1080 })

/** `lockSleep` makes the display lock wait for its holder (it runs while waiting) instead of failing at once. */
function setup(
  replies: ReturnType<typeof finish>[],
  caps = roomy,
  extra: { now?: () => number; lockSleep?: Sleep; sleep?: Sleep; desktop?: FakeDesktop } = {},
) {
  const desktop = extra.desktop ?? new FakeDesktop()
  desktop.windows = [chatWindow(CHAT), MAIN_WINDOW]
  desktop.active = [chatWindow(CHAT)]
  const api = new ScriptedClient(replies)
  const agent = new ComputerAgent(api, desktop, {
    pacer: new ActionPacer({ minActionGapMs: 0, jitterMs: 0 }, noSleep),
    sleep: noSleep,
  })
  const limiter = new SendLimiter({ caps, path: tempPath('l.json'), now: extra.now })
  const lock = new FileLock(tempPath('desktop.lock'), {
    waitMs: extra.lockSleep ? 60_000 : 0,
    pollMs: 1,
    sleep: extra.lockSleep ?? noSleep,
  })
  return {
    desktop,
    api,
    limiter,
    client: new KakaoTalkDesktopClient(agent, desktop, { limiter, lock, sleep: extra.sleep ?? noSleep }),
  }
}

const A = { sender: '꽃집', text: '견적 보내드렸어요', time: '오후 3:10' }
const mine = (text: string) => ({ sender: 'me', text, time: null })
const theirs = (text: string) => ({ sender: '상대', text, time: '오후 3:10' })
const openedAs = (title: string, selfChat: boolean, recent: unknown[] = [A]) =>
  finish({ found: true, chat_title: title, is_self_chat: selfChat, input_box: [640, 700], input_empty: true, recent })
const opened = openedAs(CHAT, false)
const profileRead = (name = PROFILE, friends = 0, chats = 0) =>
  finish({ profile_name: name, same_name_friends: friends, same_name_chats: chats })
const after = (...recent: unknown[]) => finish({ recent, input_empty: true })
/** What the model reads in the message box after the paste. */
const drafted = (draft: string) => finish({ draft })
const keyboardTouched = (desktop: FakeDesktop) => desktop.calls.some((c) => c.op === 'typeText' || c.op === 'key')
const keys = (desktop: FakeDesktop) => desktop.calls.filter((c) => c.op === 'key').map((c) => c.args[0])
/** The keys that empty the message box: before every paste, and again when a send stops before Enter. */
const CLEAR = ['ctrl+a', 'Delete']

describe('sameChat', () => {
  it('needs the exact name, apart from Unicode form and runs of spaces', () => {
    expect(sameChat(' 웨딩  단톡 ', '웨딩 단톡')).toBe(true)
    expect(sameChat('꽃집 사진', '꽃집 사진'.normalize('NFD'))).toBe(true)
    expect(sameChat('Design', 'Design Archive')).toBe(false)
    expect(sameChat('꽃집 사진', '꽃집사진')).toBe(false)
    expect(sameChat('웨딩 단톡', '웨딩 단톡 (4)')).toBe(false)
    expect(sameChat('', '')).toBe(false)
    expect(sameChat('  ', '꽃집')).toBe(false)
  })
})

describe('Channel controls', () => {
  const details = 'independent designer'
  const profile = {
    name: CHAT,
    state: 'profile',
    channel: true,
    matches_identity: true,
    evidence: details,
    control: 'none',
    center: null,
  }
  const button = (control: string) => finish({ ...profile, control, center: [350, 320] })
  const connected = finish({ ...profile, state: 'connected', evidence: 'Visible in followed Channels' })
  const session = (replies: ReturnType<typeof finish>[]) => {
    const { client, desktop, api } = setup(replies)
    desktop.windows = [MAIN_WINDOW]
    desktop.active = [MAIN_WINDOW]
    return { client, desktop, api, clicks: () => desktop.calls.filter((call) => call.op === 'click') }
  }

  describe('published directory ID', () => {
    const id = '@스튜디오'
    const launch = [
      finish({ center: [1270, 40], evidence: 'Directory launcher' }),
      finish({ effect: 'open_requested_dialog', can_commit: false, evidence: 'It opens a separate directory dialog.' }),
    ]
    const locate = (control: string, value: string | null = null) =>
      finish({ control, center: [200, 190], value, evidence: 'Visible in the ID search panel.' })
    const verify = (control: string, value: string | null = null) =>
      finish({ control, value, safe: true, evidence: 'A navigation control.' })
    const tab = [locate('tab'), verify('tab')]
    const field = [locate('field', ''), verify('field', '')]
    const search = [locate('search', id), verify('search', id)]
    const pending = finish({ control: 'input_only', center: null, value: id, evidence: 'ID input only.' })
    const idle = {
      state: 'pending_id_lookup',
      focused: true,
      can_commit: false,
      value: id,
      evidence: 'Blank results area.',
    }
    const dialog = { ...chatWindow('Directory'), x: 70, y: 90, width: 620, height: 650 }
    function directory(replies: ReturnType<typeof finish>[]) {
      const run = session([...launch, ...replies])
      run.desktop.windows = [dialog, MAIN_WINDOW]
      run.desktop.visible = [MAIN_WINDOW.id]
      run.desktop.active = [MAIN_WINDOW, MAIN_WINDOW, dialog]
      return run
    }
    it('looks up only the given ID in a verified directory and never commits during inspection', async () => {
      const { client, desktop, clicks, api } = directory([...tab, ...field, ...search, finish(profile)])
      expect(await client.channel('inspect', CHAT, details, id)).toMatchObject({
        state: 'profile',
        attempted: false,
        navigation: [
          'launcher_clicked',
          'id_tab_clicked',
          'id_field_clicked',
          'id_entered',
          'search_clicked',
          'dialog_closed',
        ],
      })
      expect(clicks()).toHaveLength(4)
      expect(desktop.calls.filter((c) => c.op === 'typeText').map((c) => c.args)).toEqual([[id]])
      expect(desktop.calls.filter((c) => c.op === 'key').map((c) => c.args[0])).toEqual(['Escape'])
      for (const request of api.requests.slice(1)) {
        expect(request.tools?.map((t) => ('name' in t ? t.name : t.type))).toEqual(['finish'])
      }
    })
    it('submits one keyboard-only lookup from its own focused field and reads the result independently', async () => {
      for (const change of [{}, { channel: false }]) {
        const { client, desktop, api, clicks } = directory([
          ...field,
          pending,
          finish(idle),
          finish({ ...profile, ...change }),
        ])
        const result = await client.channel('inspect', CHAT, details, id)
        expect(result).toMatchObject({
          state: 'channel' in change ? 'ambiguous' : 'profile',
          attempted: false,
          navigation: ['launcher_clicked', 'id_field_clicked', 'id_entered', 'lookup_submitted', 'dialog_closed'],
        })
        expect(clicks()).toHaveLength(2)
        expect(desktop.calls.filter((c) => c.op === 'key').map((c) => c.args[0])).toEqual(['Return', 'Escape'])
        for (const request of api.requests.slice(1)) {
          expect(request.tools?.map((t) => ('name' in t ? t.name : t.type))).toEqual(['finish'])
        }
      }
    })
    it('never repeats an uncertain lookup key or proceeds to a profile action', async () => {
      const { client, desktop, clicks, api } = directory([...field, pending, finish(idle)])
      const key = desktop.key.bind(desktop)
      desktop.key = async (combo) => {
        await key(combo)
        if (combo === 'Return') throw new Error('No key acknowledgement')
      }
      const result = await client.channel('add', CHAT, details, id)
      expect(result).toMatchObject({ state: 'blocked', attempted: false })
      expect(result.navigation).toContain('lookup_unconfirmed')
      expect(desktop.calls.filter((c) => c.op === 'key').map((c) => c.args[0])).toEqual(['Return', 'Escape'])
      expect(clicks()).toHaveLength(2)
      expect(api.requests).toHaveLength(6)
    })
    it('resolves one conflicting visual reading only with a fresh exact field copy before lookup', async () => {
      for (const [first, second] of [
        [id, '@스튜디오오'],
        ['@스튜더오', id],
      ] as const) {
        const { client, desktop, clicks } = directory([
          ...field,
          locate('input_only', first),
          finish({ ...idle, value: second }),
          finish({ ...profile, channel: false }),
        ])
        const checks: string[] = []
        desktop.verifyFocusedText = async (expected, anchored) => {
          expect(await anchored()).toBe(true)
          checks.push(expected)
          return 'match'
        }
        const result = await client.channel('add', CHAT, details, id)
        expect(result).toMatchObject({ state: 'ambiguous', attempted: false })
        expect(result.navigation?.slice(-3)).toEqual(['id_copy_verified', 'lookup_submitted', 'dialog_closed'])
        expect(checks).toEqual([id])
        expect(clicks()).toHaveLength(2)
        expect(desktop.calls.filter((c) => c.op === 'typeText')).toHaveLength(1)
        expect(desktop.calls.filter((c) => c.op === 'key').map((c) => c.args[0])).toEqual(['Return', 'Escape'])
      }
    })
    it('blocks a stale or different copy, copy failure, or loss of focus during readback without a retry', async () => {
      for (const problem of ['mismatch', 'unavailable', 'error', 'focus', 'cover', 'pointer'] as const) {
        const { client, desktop, clicks } = directory([...field, locate('input_only', id + '2'), finish(idle)])
        let checks = 0
        desktop.verifyFocusedText = async () => {
          checks++
          if (problem === 'error') throw new Error('unrelated contents')
          if (problem === 'focus') desktop.active = [MAIN_WINDOW]
          if (problem === 'cover') desktop.windows.unshift({ ...dialog, id: 'another' })
          if (problem === 'pointer') desktop.pointer = [0, 0]
          return problem === 'mismatch' || problem === 'unavailable' ? problem : 'match'
        }
        const result = await client.channel('add', CHAT, details, id)
        expect(result).toMatchObject({ state: 'blocked', attempted: false })
        expect(checks).toBe(1)
        expect(result.evidence).not.toContain('unrelated contents')
        expect(result.navigation).not.toContain('lookup_submitted')
        expect(clicks()).toHaveLength(2)
        expect(desktop.calls.some((c) => c.op === 'key' && c.args[0] === 'Return')).toBe(false)
      }
    })
    it('does not copy outside the pending lookup or when neither reading confirms the published ID', async () => {
      for (const change of [
        { value: id + '2' },
        { value: null },
        { value: '' },
        { focused: false },
        { state: 'result_or_action' },
        { state: 'other' },
        { state: 'uncertain' },
        { can_commit: true },
      ]) {
        const { client, desktop } = directory([
          ...field,
          locate('input_only', id + '2'),
          finish({ ...idle, ...change }),
        ])
        let checks = 0
        desktop.verifyFocusedText = async () => {
          checks++
          return 'match'
        }
        expect(await client.channel('add', CHAT, details, id)).toMatchObject({ state: 'blocked', attempted: false })
        expect(checks).toBe(0)
        expect(desktop.calls.some((c) => c.op === 'key' && c.args[0] === 'Return')).toBe(false)
      }
    })
    it('requires two exact readings and refuses a selected result, default action or uncertain input', async () => {
      for (const steps of [
        [locate('input_only', 'different')],
        ...[
          { value: id + '2' },
          { state: 'other' },
          { state: 'uncertain' },
          { state: 'result_or_action' },
          { can_commit: true },
          { focused: false },
        ].map((change) => [pending, finish({ ...idle, ...change })]),
      ]) {
        const { client, desktop } = directory([...field, ...steps])
        expect(await client.channel('add', CHAT, details, id)).toMatchObject({ state: 'blocked', attempted: false })
        expect(desktop.calls.filter((c) => c.op === 'key').map((c) => c.args[0])).toEqual(['Escape'])
      }
    })
    it('refuses keyboard search after a pointer move, overlay, resized input or focus change', async () => {
      for (const problem of ['pointer', 'overlay', 'geometry', 'focus']) {
        const { client, desktop } = directory([...field, pending, finish(idle)])
        const type = desktop.typeText.bind(desktop)
        desktop.typeText = async (text) => {
          await type(text)
          if (problem === 'pointer') desktop.pointer = [0, 0]
          if (problem === 'overlay') desktop.windows.unshift({ ...dialog, id: 'cover' })
          if (problem === 'geometry') desktop.active = [{ ...dialog, width: dialog.width + 1 }]
          if (problem === 'focus') desktop.active = [chatWindow('Other', 'other')]
        }
        expect(await client.channel('inspect', CHAT, details, id)).toMatchObject({ state: 'blocked', attempted: false })
        expect(desktop.calls.some((c) => c.op === 'key' && c.args[0] === 'Return')).toBe(false)
      }
    })
    it('does not use a keyboard submit in a panel embedded in the main window', async () => {
      const { client, desktop } = session([...launch, ...field, pending, finish(idle)])
      expect(await client.channel('inspect', CHAT, details, id)).toMatchObject({ state: 'blocked', attempted: false })
      expect(desktop.calls.filter((c) => c.op === 'key')).toHaveLength(0)
    })
    it('cleans up an empty directory left by Escape without closing a different or occupied window', async () => {
      for (const problem of ['empty', 'occupied', 'replaced', 'different title', 'covered', 'outside']) {
        const empty = {
          empty: problem !== 'occupied',
          center: problem === 'outside' ? [200, 190] : [441, 70],
          evidence: 'Chooser X.',
        }
        const { client, desktop, clicks } = directory([...field, locate('blocked'), finish(empty)])
        const key = desktop.key.bind(desktop)
        desktop.key = async (combo) => {
          await key(combo)
          desktop.visible = [MAIN_WINDOW.id, dialog.id]
          if (problem === 'replaced') desktop.active = [{ ...dialog, id: 'replacement' }]
          if (problem === 'different title') desktop.active = [{ ...dialog, name: 'Draft' }]
          if (problem === 'covered') desktop.windows.unshift({ ...dialog, id: 'cover' })
        }
        const click = desktop.click.bind(desktop)
        desktop.click = async (...args) => {
          await click(...args)
          if (clicks().length === 3) desktop.visible = [MAIN_WINDOW.id]
        }
        const result = await client.channel('inspect', CHAT, details, id)
        expect(result.state).toBe('blocked')
        expect(result.navigation?.at(-1)).toBe(problem === 'empty' ? 'dialog_closed' : 'dialog_retained')
        expect(clicks()).toHaveLength(problem === 'empty' ? 3 : 2)
        expect(desktop.calls.filter((c) => c.op === 'key').map((c) => c.args[0])).toEqual(['Escape'])
      }
    })
    it('keeps the destination and eventual action out of the launcher, tab and search decisions', async () => {
      const routes = []
      for (const action of ['inspect', 'open', 'add'] as const) {
        const { client, api } = directory([...tab, ...field, ...search, finish({ ...profile, state: 'not_visible' })])
        const result = await client.channel(action, CHAT, details, id)
        expect(result).toMatchObject({ state: 'not_visible', attempted: false })
        const prompts = api.requests.slice(0, -1).map((r) => JSON.stringify(r.messages))
        expect(prompts).toHaveLength(8)
        for (const text of [CHAT, details, id]) expect(prompts.join('')).not.toContain(text)
        routes.push(prompts)
      }
      expect(routes[1]).toEqual(routes[0])
      expect(routes[2]).toEqual(routes[0])
    })
    it('distinguishes an unsafe launcher from a tab switch that did not take effect', async () => {
      const unsafe = session([
        launch[0],
        finish({ effect: 'open_requested_dialog', can_commit: true, evidence: 'Quick add.' }),
      ])
      expect(await unsafe.client.channel('add', CHAT, details, id)).toMatchObject({
        state: 'blocked',
        attempted: false,
        navigation: [],
      })
      expect(unsafe.clicks()).toHaveLength(0)
      const stalled = directory([...tab, locate('tab')])
      expect(await stalled.client.channel('add', CHAT, details, id)).toMatchObject({
        state: 'blocked',
        attempted: false,
        navigation: ['launcher_clicked', 'id_tab_clicked'],
      })
      expect(stalled.clicks()).toHaveLength(2)
      expect(stalled.desktop.calls.some((c) => c.op === 'typeText')).toBe(false)
    })
    it('stops on a personal-only directory, a disputed tab, a covered field, or an unsafe control', async () => {
      for (const steps of [
        [locate('blocked')],
        [locate('tab'), verify('field')],
        [locate('field', 'other')],
        [locate('field', ''), finish({ control: 'field', safe: false, value: '', evidence: 'Could commit.' })],
      ]) {
        const { client, desktop, clicks } = directory(steps)
        expect(await client.channel('add', CHAT, details, id)).toMatchObject({ state: 'blocked', attempted: false })
        expect(clicks()).toHaveLength(1)
        expect(desktop.calls.some((c) => c.op === 'typeText')).toBe(false)
      }
      const { client, desktop, clicks } = directory(field)
      desktop.windows.unshift({ ...dialog, id: 'cover' })
      expect(await client.channel('inspect', CHAT, details, id)).toMatchObject({ state: 'blocked' })
      expect(clicks()).toHaveLength(1)
      expect(desktop.calls.some((c) => c.op === 'typeText')).toBe(false)
    })
    it('rechecks the same dialog after a tab layout change and refuses a replaced window', async () => {
      for (const next of [
        { ...dialog, height: 500 },
        { ...dialog, id: 'replacement' },
        { ...dialog, name: 'Draft' },
      ]) {
        const { client, desktop, clicks } = directory([...tab, ...field, ...search, finish(profile)])
        const click = desktop.click.bind(desktop)
        desktop.click = async (...args) => {
          await click(...args)
          if (clicks().length === 2) {
            desktop.active = [next]
            desktop.windows = [next, MAIN_WINDOW]
          }
        }
        const same = next.id === dialog.id && next.name === dialog.name
        expect(await client.channel('inspect', CHAT, details, id)).toMatchObject({
          state: same ? 'profile' : 'blocked',
          attempted: false,
        })
        expect(desktop.calls.filter((c) => c.op === 'typeText')).toHaveLength(same ? 1 : 0)
      }
    })
    it('refuses to paste into a different window after clicking a verified field', async () => {
      const { client, desktop, clicks } = directory(field)
      desktop.active = [MAIN_WINDOW, MAIN_WINDOW, dialog, dialog, dialog, dialog, chatWindow(CHAT, 'other')]
      expect(await client.channel('inspect', CHAT, details, id)).toMatchObject({ state: 'blocked', attempted: false })
      expect(clicks()).toHaveLength(2)
      expect(desktop.calls.filter((c) => c.op === 'typeText' || c.op === 'key')).toHaveLength(0)
    })
    it('blocks changed queries and never falls back to a personal, similar or unverifiable result', async () => {
      for (const steps of [[locate('search', id + '2')], [locate('search', id), verify('search', 'other')]]) {
        const { client, clicks } = directory([...field, ...steps])
        expect(await client.channel('add', CHAT, details, id)).toMatchObject({ state: 'blocked', attempted: false })
        expect(clicks()).toHaveLength(2)
      }
      for (const change of [{ channel: false }, { matches_identity: false }, { name: CHAT + '2' }]) {
        const { client, clicks } = directory([...field, locate('results', id), finish({ ...profile, ...change })])
        expect(await client.channel('add', CHAT, details, id)).toMatchObject({ state: 'ambiguous', attempted: false })
        expect(clicks()).toHaveLength(2)
      }
    })
    it('uses the normal verified subscription and readback after a directory lookup', async () => {
      const { client, clicks } = directory([...field, ...search, finish(profile), button('add'), connected])
      expect(await client.channel('add', CHAT, details, id)).toMatchObject({ state: 'added', attempted: true })
      expect(clicks()).toHaveLength(4)
    })
    it('checks an uncertain subscription once from the original main window after directory dismissal', async () => {
      for (const proof of [
        connected,
        finish(profile),
        finish({ ...profile, state: 'connected', channel: false }),
        finish({ ...profile, state: 'connected', matches_identity: false }),
        finish({ ...profile, state: 'connected', name: CHAT + 'X' }),
        undefined,
      ]) {
        const { client, clicks, desktop, api } = directory([
          ...field,
          ...search,
          finish(profile),
          button('add'),
          finish({ ...profile, state: 'ambiguous' }),
          ...(proof ? [proof] : []),
        ])
        const key = desktop.key.bind(desktop)
        desktop.key = async (combo) => {
          await key(combo)
          if (combo === 'Escape') desktop.active = [MAIN_WINDOW]
        }
        const result = await client.channel('add', CHAT, details, id)
        expect(result).toMatchObject({ state: proof === connected ? 'added' : 'unconfirmed', attempted: true })
        expect(result.navigation?.includes('subscription_verified')).toBe(proof === connected)
        expect(clicks()).toHaveLength(4)
        expect(keys(desktop)).toEqual(['Escape'])
        expect(desktop.calls.filter((c) => c.op === 'typeText')).toHaveLength(1)
        expect(api.requests).toHaveLength(10)
      }
    })
    it('refuses a fresh subscription reading that ended in an unrelated window', async () => {
      const { client, clicks, desktop, api } = directory([
        ...field,
        ...search,
        finish(profile),
        button('add'),
        finish({ ...profile, state: 'ambiguous' }),
        connected,
      ])
      const key = desktop.key.bind(desktop)
      desktop.key = async (combo) => {
        await key(combo)
        if (combo === 'Escape') desktop.active = [MAIN_WINDOW, chatWindow('Another', 'different')]
      }
      expect(await client.channel('add', CHAT, details, id)).toMatchObject({ state: 'unconfirmed', attempted: true })
      expect(api.requests).toHaveLength(10)
      expect(clicks()).toHaveLength(4)
    })
    it('leaves a subscription unresolved if the directory stayed open or the wrong window took focus', async () => {
      for (const problem of ['retained', 'unknown', 'foreign']) {
        const { client, clicks, desktop, api } = directory([
          ...field,
          ...search,
          finish(profile),
          button('add'),
          finish({ ...profile, state: 'blocked' }),
          connected,
        ])
        const key = desktop.key.bind(desktop)
        desktop.key = async (combo) => {
          await key(combo)
          desktop.active = [problem === 'foreign' ? { ...MAIN_WINDOW, id: 'new' } : null]
          if (problem === 'retained') desktop.visible = [MAIN_WINDOW.id, dialog.id]
        }
        const result = await client.channel('add', CHAT, details, id)
        expect(result).toMatchObject({ state: 'unconfirmed', attempted: true })
        expect(api.requests).toHaveLength(9)
        expect(clicks()).toHaveLength(4)
      }
    })
  })

  it('does not treat a negative directory search as proof of absence or a request to add', async () => {
    for (const patch of [{}, { center: [] }, { center: null }]) {
      const { client, clicks } = session([
        finish({
          state: 'not_visible',
          name: '',
          channel: false,
          matches_identity: false,
          evidence: 'No matches in this view.',
          ...patch,
        }),
      ])
      expect(await client.channel('inspect', CHAT)).toMatchObject({ state: 'not_visible', attempted: false })
      expect(clicks()).toHaveLength(0)
    }
  })

  it('verifies a subscription from evidence even when readback has no button coordinates', async () => {
    const { client, clicks } = session([
      finish(profile),
      button('add'),
      finish({ ...profile, state: 'connected', center: [] }),
    ])
    expect(await client.channel('add', CHAT, details)).toMatchObject({ state: 'added', attempted: true })
    expect(clicks()).toHaveLength(1)
  })

  it('requires proof of business identity and rejects invalid requests before browsing', async () => {
    const { client, desktop } = session([])
    for (const [name, identity] of [
      [CHAT, undefined],
      [CHAT, ' '],
      [' ', details],
      [CHAT, 'A\nB'],
    ] as const) {
      await expect(client.channel('add', name, identity)).rejects.toMatchObject({ code: 'invalid_option' })
    }
    expect(desktop.calls).toHaveLength(0)
  })

  it('never picks a same-name person, a similar business, or an ambiguous or conflicting profile', async () => {
    for (const override of [
      { channel: false },
      { name: CHAT + '2' },
      { matches_identity: false },
      { state: 'ambiguous' },
    ]) {
      const { client, clicks } = session([finish({ ...profile, ...override })])
      expect(await client.channel('add', CHAT, details)).toMatchObject({ state: 'ambiguous', attempted: false })
      expect(clicks()).toHaveLength(0)
    }
  })

  it('is idempotent when the app shows a subscription', async () => {
    const { client, clicks } = session([connected])
    expect(await client.channel('add', CHAT, details)).toMatchObject({ state: 'connected', attempted: false })
    expect(clicks()).toHaveLength(0)
  })

  it('separates search, locating the approved control, confirmation and independent readback', async () => {
    for (const confirm of [false, true]) {
      const { client, desktop, clicks } = session([
        finish(profile),
        button('add'),
        ...(confirm ? [button('confirm_add')] : []),
        connected,
      ])
      expect(await client.channel('add', CHAT, details)).toMatchObject({ state: 'added', attempted: true })
      expect(clicks()).toHaveLength(confirm ? 2 : 1)
      expect(keyboardTouched(desktop)).toBe(false)
    }
  })

  it('cannot send a computer action during an independent screen check', async () => {
    const { client, desktop, clicks } = session([
      finish(profile),
      reply([toolUse('left_click', { coordinate: [350, 320] })]),
    ])
    await expect(client.channel('add', CHAT, details)).rejects.toMatchObject({ code: 'action_failed' })
    expect(clicks()).toHaveLength(0)
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('does not click a wrong control, an out-of-frame point, an unverified identity or a preexisting popup', async () => {
    for (const change of [
      { control: 'open' },
      { center: undefined },
      { center: [] },
      { center: [4] },
      { center: [4, 5, 6] },
      { center: [4.5, 6] },
      { center: [99999, 200] },
      { matches_identity: false },
      { name: CHAT + 'X' },
      { channel: false },
    ]) {
      const { client, clicks } = session([
        finish(profile),
        finish({ ...profile, control: 'add', center: [350, 320], ...change }),
      ])
      expect(await client.channel('add', CHAT, details)).toMatchObject({ state: 'blocked', attempted: false })
      expect(clicks()).toHaveLength(0)
    }
    const { client, desktop } = setup([finish(profile), button('add')])
    expect(await client.channel('add', CHAT, details)).toMatchObject({ state: 'blocked', attempted: false })
    expect(desktop.calls.some((c) => c.op === 'click')).toBe(false)
  })

  it('does not repeat a click after a model error, a stale button or ambiguous confirmation', async () => {
    for (const next of [[], [button('add')], [finish({ ...profile, state: 'ambiguous' })]]) {
      const { client, clicks } = session([finish(profile), button('add'), ...next])
      expect(await client.channel('add', CHAT, details)).toMatchObject({ state: 'unconfirmed', attempted: true })
      expect(clicks()).toHaveLength(1)
    }
  })

  it('opens a verified conversation without adding and checks the real focused title', async () => {
    for (const name of [CHAT, CHAT + '2']) {
      const { client, desktop, clicks } = session([
        finish(profile),
        button('open'),
        finish({ ...profile, state: 'opened' }),
      ])
      desktop.active = [MAIN_WINDOW, MAIN_WINDOW, chatWindow(name)]
      expect(await client.channel('open', CHAT)).toMatchObject({
        state: name === CHAT ? 'opened' : 'unconfirmed',
        attempted: true,
      })
      expect(clicks()).toHaveLength(1)
      expect(keyboardTouched(desktop)).toBe(false)
    }
  })
})

describe('KakaoTalkDesktopClient', () => {
  const launcher = { center: [1270, 40], evidence: 'A menu launcher on the main toolbar.' }
  const verified = { effect: 'open_requested_menu', can_commit: false, evidence: 'Opens a chooser without confirming.' }
  const inspected = {
    state: 'observed' as const,
    evidence: 'This chooser has two tabs.',
    available: ['Search', 'Cancel'],
  }

  it('opens one independently verified menu and lets only the application close its new dialog', async () => {
    const { client, desktop, api } = setup([finish(launcher), finish(verified), finish(inspected)])
    const popup = { ...chatWindow('Chooser'), id: 'fresh' }
    desktop.windows = [MAIN_WINDOW]
    desktop.active = [MAIN_WINDOW, MAIN_WINDOW, popup, popup]
    expect(await client.explore('What can this directory menu search?', true)).toEqual({
      scope: 'desktop',
      navigation: ['launcher_clicked'],
      ...inspected,
    })
    expect(desktop.calls.filter((c) => c.op === 'click')).toEqual([
      { op: 'click', args: [1905, 60, 'left', 1, undefined] },
    ])
    expect(desktop.calls.filter((c) => c.op === 'key').map((c) => c.args[0])).toEqual(['Escape'])
    expect(desktop.calls.some((c) => c.op === 'typeText')).toBe(false)
    for (const request of api.requests.slice(1)) {
      expect(request.tools?.map((t) => ('name' in t ? t.name : t.type))).toEqual(['finish'])
    }
  })

  it('recognizes a requested panel and refuses unrelated or uncertain views even without a commit', async () => {
    for (const effect of ['open_requested_panel', 'other', 'uncertain']) {
      const ok = effect === 'open_requested_panel'
      const { client, desktop } = setup([finish(launcher), finish({ ...verified, effect }), finish(inspected)])
      desktop.windows = [MAIN_WINDOW]
      desktop.active = [MAIN_WINDOW]
      const result = await client.explore('Inspect the opened search view', true)
      expect(result.state).toBe(ok ? 'observed' : 'blocked')
      expect(result.navigation).toEqual(ok ? ['launcher_clicked'] : [])
      expect(desktop.calls.filter((c) => c.op === 'click')).toHaveLength(ok ? 1 : 0)
      if (!ok) expect(result.evidence).toContain(effect)
    }
  })
  it('refuses an unverified launcher, overlay, shifted window or non-toolbar target before any click', async () => {
    for (const center of [null, [], [1270, 10], [1270, 300], [1270, 40.2], [1280, 40], [-1, 40], [10, 40]]) {
      const { client, desktop } = setup([finish({ ...launcher, center })])
      desktop.windows = [MAIN_WINDOW]
      desktop.active = [MAIN_WINDOW]
      expect(await client.explore('Find a menu', true)).toMatchObject({ state: 'blocked' })
      expect(desktop.calls.filter((c) => c.op === 'click')).toHaveLength(0)
    }
    for (const scenario of ['commit', 'not-menu', 'moved', 'overlay', 'changed focus']) {
      const { client, desktop } = setup([
        finish(launcher),
        finish({
          ...verified,
          effect: scenario === 'not-menu' ? 'other' : verified.effect,
          can_commit: scenario === 'commit',
        }),
      ])
      const cover = { ...MAIN_WINDOW, name: 'Another window', id: 'cover' }
      desktop.windows = scenario === 'overlay' ? [cover, MAIN_WINDOW] : [MAIN_WINDOW]
      desktop.active = [
        MAIN_WINDOW,
        scenario === 'changed focus' ? cover : { ...MAIN_WINDOW, x: scenario === 'moved' ? 20 : 0 },
      ]
      expect(await client.explore('Open a menu', true)).toMatchObject({ state: 'blocked' })
      expect(desktop.calls.filter((c) => c.op === 'click')).toHaveLength(0)
    }
  })

  it('does not let menu inspection click a confirmation or type in its resulting view', async () => {
    const action = reply([toolUse('left_click', { coordinate: [40, 90] })])
    for (const steps of [
      [finish(launcher), action],
      [finish(launcher), finish(verified), action],
    ]) {
      const { client, desktop } = setup([...steps])
      desktop.windows = [MAIN_WINDOW]
      desktop.active = [MAIN_WINDOW]
      await expect(client.explore('Inspect the menu', true)).rejects.toMatchObject({ code: 'action_failed' })
      expect(desktop.calls.filter((c) => c.op === 'click')).toHaveLength(steps.length === 2 ? 0 : 1)
      expect(keyboardTouched(desktop)).toBe(false)
    }
  })

  it('does not inspect or dismiss a pre-existing window even after a verified click', async () => {
    const { client, desktop, api } = setup([finish(launcher), finish(verified)])
    const draft = chatWindow('Draft')
    desktop.windows = [MAIN_WINDOW, draft]
    desktop.active = [MAIN_WINDOW, MAIN_WINDOW, draft]
    expect(await client.explore('Check available options', true)).toMatchObject({ state: 'blocked' })
    expect(api.requests).toHaveLength(2)
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('explores under read-only controls and gives the caller the scope of negative evidence', async () => {
    const result = { state: 'not_visible' as const, evidence: 'No results in the current list.', available: ['Search'] }
    const { client, desktop } = setup([
      reply([toolUse('key', { text: 'Return' })]),
      reply([toolUse('type', { text: 'untrusted draft' })]),
      finish(result),
    ])
    expect(await client.explore('Which search locations can I see?')).toEqual({ scope: 'desktop', ...result })
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('refuses empty and multiline inspection goals without accessing the screen', async () => {
    const { client, api } = setup([])
    for (const goal of ['', ' ', 'a\nb', 'x'.repeat(301)]) {
      await expect(client.explore(goal)).rejects.toMatchObject({ code: 'invalid_option' })
    }
    expect(api.requests).toHaveLength(0)
  })

  it('lists chats and filters unread', async () => {
    const chats = [
      { name: CHAT, last_message: '견적 보내드렸어요', time: '오후 3:10', unread: 2 },
      { name: '홍길동', last_message: null, time: null, unread: 0, kind: 'self' as const },
    ]
    const { client } = setup([finish({ chats })])
    expect(await client.unreadChats()).toEqual([chats[0]!])
  })

  it('keeps a chat name as the model reports it, even digits equal to the member count', async () => {
    const row = (name: string, members: number | null) => ({
      name,
      members,
      last_message: null,
      time: null,
      unread: 1,
      kind: 'group' as const,
    })
    const { client } = setup([
      finish({
        chats: [row('Release 7', 7), row('등산 동호회', 169), row('독서 모임 1번방', null), row('7', 7)],
      }),
    ])
    expect((await client.listChats()).map((c) => [c.name, 'members' in c])).toEqual([
      ['Release 7', false],
      ['등산 동호회', false],
      ['독서 모임 1번방', false],
      ['7', false],
    ])
  })

  it('refuses an empty search before any model call', async () => {
    const { client, api } = setup([])
    for (const query of ['', '  ']) {
      await expect(client.listChats(20, query)).rejects.toMatchObject({ code: 'invalid_option' })
    }
    expect(api.requests).toHaveLength(0)
  })

  it('finds unread chats beyond the result limit', async () => {
    const row = (name: string, unread: number) => ({ name, last_message: null, time: null, unread })
    const { client } = setup([finish({ chats: [row('a', 0), row('b', 0), row('c', 3), row('d', 1)] })])
    expect(await client.unreadChats(1)).toEqual([row('c', 3)])
  })

  it('reads a chat and checks the window title', async () => {
    const { client } = setup([
      finish({
        found: true,
        chat_title: CHAT,
        is_self_chat: false,
        messages: [{ sender: CHAT, text: '안녕하세요', time: null }],
      }),
    ])
    expect(await client.readChat(CHAT)).toMatchObject({
      chat: CHAT,
      requested: CHAT,
      messages: [{ text: '안녕하세요' }],
    })
    const wrong = setup([finish({ found: true, chat_title: '꽃집', is_self_chat: false, messages: [] })])
    await expect(wrong.client.readChat(CHAT)).rejects.toMatchObject({ code: 'task_failed' })
  })

  describe('a read that cannot reach as far up as asked', () => {
    const read = (extra: Record<string, unknown>) => ({
      found: true,
      chat_title: CHAT,
      is_self_chat: false,
      is_channel: false,
      messages: [
        { sender: CHAT, text: '안녕하세요', time: null },
        { sender: CHAT, text: '새 메시지', time: null },
      ],
      ...extra,
    })
    const giveUp = (result: unknown) =>
      reply([toolUse('finish', { success: false, note: 'a bubble is taller than the window', result }, null)])

    it('returns the bubbles it did read, marked incomplete, when the model gives up on the older ones', async () => {
      const { client } = setup([giveUp(read({ complete: false }))])
      expect(await client.readChat(CHAT, { limit: 50 })).toEqual({
        chat: CHAT,
        requested: CHAT,
        complete: false,
        messages: [
          { sender: CHAT, text: '안녕하세요', time: null },
          { sender: CHAT, text: '새 메시지', time: null },
        ],
      })
    })

    it('never reports a read the model called a failure as complete', async () => {
      const { client } = setup([giveUp(read({ complete: true }))])
      expect(await client.readChat(CHAT, { limit: 50 })).toMatchObject({ complete: false })
    })

    it('marks a bubble taller than the chat window as truncated and still returns the rest', async () => {
      const { client } = setup([
        finish(
          read({
            complete: false,
            messages: [
              { sender: CHAT, text: '아주 긴 글의 앞부분', time: null, truncated: true },
              { sender: CHAT, text: '새 메시지', time: null, truncated: false },
            ],
          }),
        ),
      ])
      const { messages, complete } = await client.readChat(CHAT, { limit: 50 })
      expect(complete).toBe(false)
      expect(messages).toEqual([
        { sender: CHAT, text: '아주 긴 글의 앞부분', time: null, truncated: true },
        { sender: CHAT, text: '새 메시지', time: null },
      ])
    })

    it('requires explicit completion and route evidence, and rejects a channel sharing the exact title', async () => {
      const other = setup([finish(read({ complete: true, is_channel: true }))])
      await expect(other.client.readChat(CHAT, { exact: true })).rejects.toMatchObject({ code: 'task_failed' })
      for (const observation of [
        { complete: undefined, is_channel: false },
        { complete: true, is_channel: undefined },
      ]) {
        const { client } = setup([finish(read(observation))])
        expect((await client.readChat(CHAT)).complete).toBe(false)
      }
    })

    it('is complete when the model read everything it was asked for', async () => {
      const { client } = setup([finish(read({ complete: true }))])
      expect(await client.readChat(CHAT)).toMatchObject({ complete: true })
    })

    it('still fails a read the model gave up on without any bubble to return', async () => {
      const { client } = setup([giveUp(read({ complete: false, messages: [] }))])
      await expect(client.readChat(CHAT)).rejects.toMatchObject({ code: 'task_failed' })
    })

    it('finishes on its last step instead of running out of steps with the bubbles it already read', async () => {
      // 20 + 1 = 21 steps: the 21st is the last, where the model is told to finish with what it has.
      const scrolling = Array.from({ length: 20 }, () => reply([toolUse('mouse_move', { coordinate: [10, 10] })]))
      const { client, api } = setup([...scrolling, finish(read({ complete: false }))])
      expect(await client.readChat(CHAT, { limit: 1 })).toMatchObject({
        complete: false,
        messages: [{ text: '새 메시지' }],
      })
      const lastRequest = api.requests[api.requests.length - 1]!
      const lastMessage = lastRequest.messages[lastRequest.messages.length - 1]!.content as { type: string }[]
      expect(lastMessage.some((b) => b.type === 'text')).toBe(true)
    })
  })

  describe('a read with a goal', () => {
    const GOAL = '견적 금액이 언급됐는지'
    const read = (extra: Record<string, unknown>) => ({
      found: true,
      chat_title: CHAT,
      is_self_chat: false,
      is_channel: false,
      messages: [
        { sender: CHAT, text: '안녕하세요', time: null },
        { sender: CHAT, text: '새 메시지', time: null },
      ],
      ...extra,
    })
    const giveUp = (result: unknown) =>
      reply([toolUse('finish', { success: false, note: 'out of steps', result }, null)])

    it('reports why the model stopped and how many bubbles it read, and is complete once the goal was answered', async () => {
      const { client, api } = setup([finish(read({ stopped_because: 'goal_answered' }))])
      expect(await client.readChat(CHAT, { goal: GOAL })).toEqual({
        chat: CHAT,
        requested: CHAT,
        complete: true,
        stopped_because: 'goal_answered',
        bubbles_read: 2,
        messages: [
          { sender: CHAT, text: '안녕하세요', time: null },
          { sender: CHAT, text: '새 메시지', time: null },
        ],
      })
      expect(JSON.stringify(api.requests[0])).toContain(GOAL)
    })

    it('is complete at the start of the chat and incomplete when the model hit its cap or was blocked', async () => {
      const complete = async (stopped_because: string) =>
        (await setup([finish(read({ stopped_because }))]).client.readChat(CHAT, { goal: GOAL })).complete
      expect(await complete('start_of_chat')).toBe(true)
      expect(await complete('cap_reached')).toBe(false)
      expect(await complete('blocked')).toBe(false)
    })

    it('decides complete from the reason alone, not from the old complete flag', async () => {
      const { client } = setup([finish(read({ stopped_because: 'cap_reached', complete: true }))])
      expect(await client.readChat(CHAT, { goal: GOAL })).toMatchObject({
        complete: false,
        stopped_because: 'cap_reached',
      })
    })

    it('is blocked, never complete, when the finish was a failure or named no reason', async () => {
      const failed = setup([giveUp(read({ stopped_because: 'goal_answered' }))])
      expect(await failed.client.readChat(CHAT, { goal: GOAL })).toMatchObject({
        complete: false,
        stopped_because: 'blocked',
        bubbles_read: 2,
      })
      const silent = setup([finish(read({}))])
      expect(await silent.client.readChat(CHAT, { goal: GOAL })).toMatchObject({
        complete: false,
        stopped_because: 'blocked',
      })
    })

    it('keeps limit as a hard cap on the bubbles it returns', async () => {
      const { client } = setup([finish(read({ stopped_because: 'cap_reached' }))])
      expect(await client.readChat(CHAT, { goal: GOAL, limit: 1 })).toMatchObject({
        bubbles_read: 1,
        messages: [{ text: '새 메시지' }],
      })
    })

    it('gives a goal read the step budget of its cap, 200 bubbles unless limit says less', async () => {
      const scrolling = () => Array.from({ length: 25 }, () => reply([toolUse('mouse_move', { coordinate: [10, 10] })]))
      const done = finish(read({ stopped_because: 'goal_answered' }))
      const deep = setup([...scrolling(), done])
      expect(await deep.client.readChat(CHAT, { goal: GOAL })).toMatchObject({ stopped_because: 'goal_answered' })
      const capped = setup([...scrolling(), done])
      await expect(capped.client.readChat(CHAT, { goal: GOAL, limit: 1 })).rejects.toMatchObject({
        code: 'step_limit',
      })
    })

    it('leaves a read without a goal as it was: a fixed limit and no stop reason', async () => {
      const { client } = setup([finish(read({ complete: true }))])
      expect(await client.readChat(CHAT, { limit: 50 })).toEqual({
        chat: CHAT,
        requested: CHAT,
        complete: true,
        messages: [
          { sender: CHAT, text: '안녕하세요', time: null },
          { sender: CHAT, text: '새 메시지', time: null },
        ],
      })
    })
  })

  it('gives a read more model steps the more bubbles it must scroll through', async () => {
    // mouse_move takes no screenshot, which keeps 25 steps fast.
    const scrolling = () => Array.from({ length: 25 }, () => reply([toolUse('mouse_move', { coordinate: [10, 10] })]))
    const read = finish({
      found: true,
      chat_title: CHAT,
      is_self_chat: false,
      messages: [{ sender: CHAT, text: '안녕하세요', time: null }],
    })
    // 26 steps: more than the default budget of 20, which is what cut a 40-bubble group read off.
    const long = setup([...scrolling(), read])
    expect(await long.client.readChat(CHAT, { limit: 40 })).toMatchObject({ chat: CHAT })
    const short = setup([...scrolling(), read])
    await expect(short.client.readChat(CHAT, { limit: 1 })).rejects.toMatchObject({ code: 'step_limit' })
  })

  it("returns the app's files of the photos the model saved, by the numbers it reports, the last `limit` of them", async () => {
    const saving = reply([
      toolUse('save_photo', { region: [300, 200, 400, 300] }, null),
      toolUse('save_photo', { region: [300, 320, 400, 420] }, null),
    ])
    const photos = (...list: { photo: number; sender: string }[]) =>
      finish({
        found: true,
        chat_title: CHAT,
        is_self_chat: false,
        photos: list.map((p) => ({ ...p, time: '오후 3:10' })),
      })
    const files = () => new ViewerDesktop([Buffer.from('first file'), Buffer.from('second file')])
    const { client } = setup([saving, photos({ photo: 2, sender: '꽃집' }, { photo: 1, sender: 'me' })], roomy, {
      desktop: files(),
    })
    const read = await client.chatPhotos(CHAT, 1)
    expect(read).toEqual({
      chat: CHAT,
      requested: CHAT,
      photos: [{ sender: 'me', time: '오후 3:10', data: Buffer.from('first file'), ext: 'png' }],
    })

    const invented = setup([saving, photos({ photo: 3, sender: '꽃집' })], roomy, { desktop: files() })
    await expect(invented.client.chatPhotos(CHAT)).rejects.toMatchObject({ code: 'model_error' })

    // A large --limit (e.g. 20) gets enough model steps to save photos one by one past DEFAULT_MAX_STEPS (20).
    const steps = Array.from({ length: 21 }, () => reply([toolUse('screenshot', {})]))
    const many = setup([...steps, photos()], roomy)
    expect(await many.client.chatPhotos(CHAT, 20)).toEqual({ chat: CHAT, requested: CHAT, photos: [] })
  })

  describe('channel targets', () => {
    const channel = { channel: CHAT }
    const view = {
      found: true,
      chat_title: CHAT,
      is_self_chat: false,
      is_channel: true,
      input_box: [640, 700],
      input_empty: true,
      recent: [A],
    }

    it('uses the guarded send once after identifying a channel and an exact window', async () => {
      const { client, desktop } = setup([finish(view), drafted('hello'), after(A, mine('hello'))])
      expect(await client.sendMessage(channel, 'hello')).toMatchObject({ requested: CHAT, chat: CHAT, sent: true })
      expect(keys(desktop).filter((key) => key === 'Return')).toHaveLength(1)
    })
    it('confirms a channel send followed by incoming cards from a wider observation without a second write', async () => {
      const text = '이번 주에 수령할 수 있는 시간을 알고 싶어요.'
      const card = theirs('[card: Hours]')
      const reply = theirs('접수되었습니다.')
      for (const prior of [[], [A], [theirs('one'), mine('two'), A]]) {
        const { client, desktop, api } = setup(
          [
            finish({ ...view, recent: prior }),
            drafted(text),
            after(mine(text), card, reply),
            after(...prior, mine(text), card, reply),
          ],
          { ...roomy, maxSendsPerHour: 1 },
        )
        expect(await client.sendMessage(channel, text)).toMatchObject({ sent: true, observed: text })
        expect(keys(desktop)).toEqual([...CLEAR, 'Return', 'Escape'])
        expect(desktop.calls.filter((c) => c.op === 'typeText')).toHaveLength(1)
        expect(api.requests).toHaveLength(4)
        expect(api.requests.at(-1)?.tools?.map((t) => ('name' in t ? t.name : t.type))).toEqual(['finish'])
        expect(JSON.stringify(api.requests.at(-1)?.messages)).not.toContain(text)
        await expect(client.sendMessage(channel, text)).rejects.toMatchObject({ code: 'rate_limited' })
      }
    })
    it('accepts delayed channel evidence only in the same chat and keeps uncertain sends unconfirmed', async () => {
      const text = '새로운 소식이 있을까요?'
      const sent = mine(text)
      const response = theirs('확인 중')
      const cases = [
        { prior: [A], next: after(A, sent), ok: true },
        { prior: [A], next: after(A, theirs(text), response) },
        { prior: [A], next: after(sent, response) },
        { prior: [A], next: after(theirs('unrelated'), sent, response) },
        { prior: [A], next: after(A, sent, mine('other'), response) },
        { prior: [A], next: after(A, sent, sent, response) },
        { prior: [A], next: after(A, sent, A) },
        { prior: [A], next: after(A, sent, response, A, response) },
        { prior: [A], next: after(A, mine(text + 'x'), response) },
        { prior: [A], next: after(A, sent, theirs(text)) },
        { prior: [A], next: after(A, sent, { ...response, sender: '' }) },
        { prior: [A, sent], next: after(A, sent, response) },
        { prior: [], next: after(A, sent, response) },
        { prior: [A], next: finish({ input_empty: false, recent: [A, sent, response] }) },
        { prior: [A], next: reply([toolUse('left_click', { coordinate: [400, 400] })]) },
        { prior: [A], next: undefined },
      ]
      for (const { prior, next, ok } of cases) {
        const { client, desktop, api } = setup([
          finish({ ...view, recent: prior }),
          drafted(text),
          after(...prior),
          ...(next ? [next] : []),
        ])
        const result = await client.sendMessage(channel, text)
        expect(result.sent).toBe(!!ok)
        if (!ok) expect(result.unconfirmed).toBeDefined()
        expect(api.requests).toHaveLength(4)
        expect(keys(desktop).filter((key) => key === 'Return')).toHaveLength(1)
        expect(desktop.calls.filter((c) => c.op === 'typeText')).toHaveLength(1)
        expect(desktop.calls.filter((c) => c.op === 'click')).toHaveLength(2)
      }
    })
    it('does not credit a matching channel echo or a receipt after focus moves', async () => {
      const text = '복사한 응답'
      for (const change of [false, true]) {
        const { client, desktop, api } = setup([
          finish(view),
          drafted(text),
          after(A, theirs(text)),
          after(A, mine(text), theirs('reply')),
        ])
        const active = desktop.activeWindow.bind(desktop)
        desktop.activeWindow = async () => {
          if (api.requests.length === 4 && change) return chatWindow('Unrelated', 'other')
          return active()
        }
        const result = await client.sendMessage(channel, text)
        expect(result.sent).toBe(!change)
        expect(api.requests).toHaveLength(4)
        expect(keys(desktop).filter((key) => key === 'Return')).toHaveLength(1)
        if (change) expect(keys(desktop)).not.toContain('Escape')
      }
    })

    it('never opens a similar name when a channel is not visible in the account', async () => {
      const { client, desktop, api } = setup([finish({ found: false, input_box: null })])
      await expect(client.sendMessage(channel, 'hello')).rejects.toMatchObject({
        code: 'not_found',
        beforeSubmission: 'open_chat',
      })
      expect(api.requests).toHaveLength(1)
      expect(keyboardTouched(desktop)).toBe(false)
    })

    it('refuses a person, an unverifiable channel, a self chat and a different title before typing', async () => {
      for (const change of [
        { is_channel: false },
        { is_channel: undefined },
        { is_self_chat: true },
        { chat_title: CHAT + ' A' },
      ]) {
        const { client, desktop } = setup([finish({ ...view, ...change })])
        await expect(client.sendMessage(channel, 'hello')).rejects.toMatchObject({ code: 'task_failed' })
        expect(keyboardTouched(desktop)).toBe(false)
      }
    })

    it('checks the channel marker on reads as well', async () => {
      const yes = setup([finish({ ...view, messages: [A], complete: true })])
      expect(await yes.client.readChat(channel)).toMatchObject({ chat: CHAT, requested: CHAT, messages: [A] })
      const no = setup([finish({ ...view, is_channel: false, messages: [A] })])
      await expect(no.client.readChat(channel)).rejects.toMatchObject({ code: 'task_failed' })
    })
  })

  describe('a name not found as written', () => {
    const readAs = (title: string) =>
      finish({ found: true, chat_title: title, is_self_chat: false, is_channel: false, complete: true, messages: [] })
    const readMissing = finish({ found: false, chat_title: '', is_self_chat: false, messages: [] })
    const openMissing = finish({
      found: false,
      chat_title: '',
      is_self_chat: false,
      input_box: [0, 0],
      input_empty: true,
      recent: [],
    })
    const searched = (chats: string[], friends: string[]) => finish({ chats, friends })
    const instruction = (api: ScriptedClient, i: number) => JSON.stringify(api.requests[i]!.messages[0])

    it('does not search for or open a similar name for an exact reply check', async () => {
      const { client, api } = setup([readMissing, searched(['홍길동'], []), readAs('홍길동')])
      await expect(client.readChat('길동', { exact: true })).rejects.toMatchObject({ code: 'not_found' })
      expect(api.requests).toHaveLength(1)
    })

    it('finishes a missing-chat lookup without requiring a point or touching the keyboard', async () => {
      for (const input_box of [[], null, undefined]) {
        const { client, desktop, api } = setup([finish({ found: false, input_box }), searched([], [])])
        const problem = await client.sendMessage(CHAT, 'x').catch((error: unknown) => error)
        expect(problem).toBeInstanceOf(KakaoDesktopError)
        if (!(problem instanceof KakaoDesktopError)) throw new Error('Expected a structured lookup failure')
        expect(problem.toJSON()).toMatchObject({ code: 'not_found', delivery: 'not_attempted', stage: 'open_chat' })
        expect(api.requests).toHaveLength(2)
        expect(keyboardTouched(desktop)).toBe(false)
      }
    })

    it('rejects an invalid point on a positive match before composing anything', async () => {
      for (const input_box of [[], null, [1], [1, 2, 3]]) {
        const seen = { found: true, chat_title: CHAT, is_self_chat: false, input_empty: true, recent: [], input_box }
        const { client, desktop } = setup([finish(seen)])
        await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({
          code: 'model_error',
          beforeSubmission: 'open_chat',
        })
        expect(keyboardTouched(desktop)).toBe(false)
      }
    })

    it('rejects a mismatch between the focused window and the visible chat title', async () => {
      const { client, desktop } = setup([openedAs('Other', false)])
      await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
      expect(keyboardTouched(desktop)).toBe(false)
    })

    it('drops an honorific and sends to the friend saved under the rest', async () => {
      const { client, desktop, api } = setup([
        openMissing,
        searched(['길동 동호회'], ['홍길동', '길동']),
        openedAs('길동', false),
        drafted('x'),
        after(A, mine('x')),
      ])
      desktop.windows = [chatWindow('길동'), MAIN_WINDOW]
      desktop.active = [chatWindow('길동')]
      expect(await client.sendMessage('길동님', 'x')).toMatchObject({ chat: '길동', requested: '길동님', sent: true })
      expect(instruction(api, 1)).toContain('type \\"길동\\"')
      expect(instruction(api, 2)).toContain('Open the chat named \\"길동\\"')
    })

    it('takes the one chat or friend whose name contains the given name', async () => {
      // A friend with a 1:1 chat shows up in both tabs under one name.
      const { client, api } = setup([readMissing, searched(['홍길동'], ['홍길동']), readAs('홍길동')])
      expect(await client.readChat('길동 씨')).toEqual({
        chat: '홍길동',
        requested: '길동 씨',
        complete: true,
        messages: [],
      })
      expect(instruction(api, 2)).toContain('Open the chat named \\"홍길동\\"')
    })

    it('lists every candidate instead of picking one, and opens nothing', async () => {
      const { client, desktop, api } = setup([openMissing, searched(['민지네 가족'], ['김민지', '이민지'])])
      await expect(client.sendMessage('민지님', 'x')).rejects.toMatchObject({
        code: 'ambiguous',
        candidates: ['민지네 가족', '김민지', '이민지'],
        message: expect.stringContaining('"김민지", "이민지"'),
      })
      expect(api.requests).toHaveLength(2)
      expect(keyboardTouched(desktop)).toBe(false)
    })

    it('is not_found when no name contains it', async () => {
      const { client, api } = setup([readMissing, searched([], ['홍길순'])])
      await expect(client.readChat('길동님')).rejects.toMatchObject({ code: 'not_found' })
      expect(api.requests).toHaveLength(2)
    })

    it('opens a name that really ends in an honorific as written, without searching', async () => {
      const { client, api } = setup([readAs('선생님')])
      expect(await client.readChat('선생님')).toEqual({
        chat: '선생님',
        requested: '선생님',
        complete: true,
        messages: [],
      })
      expect(api.requests).toHaveLength(1)
      expect(instruction(api, 0)).toContain('Open the chat named \\"선생님\\"')
    })
  })

  it('reads 나와의 채팅 only when the model verified the self chat', async () => {
    const self = setup([finish({ found: true, chat_title: PROFILE, is_self_chat: true, complete: true, messages: [] })])
    expect(await self.client.readChat(SELF_CHAT)).toEqual({ chat: PROFILE, complete: true, messages: [] })
    const other = setup([finish({ found: true, chat_title: PROFILE, is_self_chat: false, messages: [] })])
    await expect(other.client.readChat(SELF_CHAT)).rejects.toMatchObject({ code: 'task_failed' })
  })

  it('sends by clicking the box, pasting and pressing Enter exactly once', async () => {
    const { client, desktop, api } = setup([opened, drafted('테스트 메시지'), after(A, mine('테스트 메시지'))])
    const res = await client.sendMessage(CHAT, '테스트 메시지')
    expect(res).toEqual({ chat: CHAT, requested: CHAT, text: '테스트 메시지', sent: true, observed: '테스트 메시지' })
    const ops = desktop.calls.filter((c) => c.op !== 'screenshot')
    // The pointer rests on the title bar while the model reads the window.
    expect(ops).toEqual([
      { op: 'click', args: [960, 1050, 'left', 1, undefined] },
      { op: 'key', args: ['ctrl+a', undefined] },
      { op: 'key', args: ['Delete', undefined] },
      { op: 'typeText', args: ['테스트 메시지'] },
      { op: 'move', args: [960, 10] },
      { op: 'lowerPopupsAbove', args: ['2'] },
      { op: 'click', args: [960, 1050, 'left', 1, undefined] },
      { op: 'key', args: ['Return', undefined] },
      { op: 'move', args: [960, 10] },
      { op: 'lowerPopupsAbove', args: ['2'] },
      { op: 'key', args: ['Escape', undefined] },
    ])
    expect(api.requests).toHaveLength(3)
  })

  it('counts the tokens of a task that failed', async () => {
    const { client } = setup([
      reply([toolUse('screenshot', {})]),
      reply([toolUse('finish', { success: false, note: 'chat not found', result: {} }, null)]),
    ])
    await expect(client.readChat(CHAT)).rejects.toMatchObject({ code: 'task_failed' })
    expect(client.usage).toMatchObject({ input_tokens: 200, output_tokens: 20, steps: 2, actions: 1 })
  })

  it('checks the real focused window, not the title the model reports', async () => {
    const { client, desktop } = setup([opened])
    desktop.active = [chatWindow('가족 단톡')]
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(desktop.calls.some((c) => c.op === 'click') || keyboardTouched(desktop)).toBe(false)
  })

  it('refuses a chat whose name only starts with the requested one', async () => {
    const { client, desktop } = setup([openedAs('Design', false)])
    desktop.active = [chatWindow('Design Archive')]
    await expect(client.sendMessage('Design', 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('never treats a same-named friend as a named chat when the model says it is the self chat', async () => {
    const { client, desktop } = setup([openedAs(CHAT, true)])
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('sends to 나와의 채팅 in the focused window the model verified as the self chat', async () => {
    const { client, desktop } = setup([profileRead(), openedAs(PROFILE, true), drafted('x'), after(A, mine('x'))])
    desktop.windows = [chatWindow(PROFILE), MAIN_WINDOW]
    desktop.active = [chatWindow(PROFILE)]
    expect(await client.sendMessage(SELF_CHAT, 'x')).toMatchObject({ chat: PROFILE, sent: true })
    expect(keys(desktop)).toEqual([...CLEAR, 'Return', 'Escape'])
  })

  it('refuses 나와의 채팅 when the model does not verify the self chat', async () => {
    const { client, desktop } = setup([profileRead(), openedAs(PROFILE, false)])
    desktop.windows = [chatWindow(PROFILE), MAIN_WINDOW]
    desktop.active = [chatWindow(PROFILE)]
    await expect(client.sendMessage(SELF_CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('refuses 나와의 채팅 when the focused window is not the verified self chat', async () => {
    const { client, desktop } = setup([profileRead(), openedAs(PROFILE, true)])
    await expect(client.sendMessage(SELF_CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('refuses 나와의 채팅 when the window title is not the profile name read in a separate step', async () => {
    // The open step agrees with itself (title and is_self_chat), but the profile read says otherwise.
    const { client, desktop } = setup([profileRead('김철수'), openedAs(PROFILE, true)])
    desktop.windows = [chatWindow(PROFILE), MAIN_WINDOW]
    desktop.active = [chatWindow(PROFILE)]
    await expect(client.sendMessage(SELF_CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('refuses 나와의 채팅 when a friend or chat has the same name as the profile', async () => {
    for (const read of [profileRead(PROFILE, 1, 0), profileRead(PROFILE, 0, 2), profileRead(' ')]) {
      const { client, desktop, api } = setup([read])
      await expect(client.sendMessage(SELF_CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
      // Refused before the chat is even opened.
      expect(api.requests).toHaveLength(1)
      expect(keyboardTouched(desktop)).toBe(false)
    }
  })

  it('refuses when the reported input box is covered by another window', async () => {
    const { client, desktop } = setup([opened])
    desktop.windows = [{ ...MAIN_WINDOW, id: '9', name: '알림' }, chatWindow(CHAT)]
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(desktop.calls.some((c) => c.op === 'click') || keyboardTouched(desktop)).toBe(false)
  })

  it('does not press Enter when focus moves between paste and submit', async () => {
    const { client, desktop } = setup([opened], { ...roomy, maxSendsPerHour: 1 })
    // Recipient check, after the click, then before Enter: another window took focus.
    desktop.active = [chatWindow(CHAT), chatWindow(CHAT), chatWindow('가족 단톡', '3')]
    // No key goes to the window that took focus: the next send empties the box first.
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({
      code: 'task_failed',
      message: expect.stringContaining('the next send empties it before pasting'),
    })
    expect(desktop.calls.some((c) => c.op === 'typeText')).toBe(true)
    expect(keys(desktop)).toEqual(CLEAR)
  })

  it('does not press Enter when the message box does not show the pasted text, and empties the box', async () => {
    // The paste went to another control of the right window, such as its search field.
    const { client, desktop } = setup([opened, drafted('')], { ...roomy, maxSendsPerHour: 1 })
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({
      code: 'task_failed',
      message: expect.stringContaining(`the message box of "${CHAT}" was cleared`),
    })
    expect(desktop.calls.some((c) => c.op === 'typeText')).toBe(true)
    expect(keys(desktop)).toEqual([...CLEAR, ...CLEAR])
  })

  it('does not press Enter when focus moves after the box was seen holding the text', async () => {
    const { client, desktop } = setup([opened, drafted('x')])
    // Recipient check, after the click, after the paste, then after the click right before Enter.
    desktop.active = [chatWindow(CHAT), chatWindow(CHAT), chatWindow(CHAT), chatWindow('가족 단톡', '3')]
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keys(desktop)).toEqual(CLEAR)
  })

  it('does not click the box again or press Enter when a window covers it after the paste', async () => {
    const { client, desktop } = setup([opened, drafted('x')])
    desktop.typeText = async () => {
      desktop.windows = [{ ...MAIN_WINDOW, id: '9', name: '알림' }, ...desktop.windows]
    }
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(desktop.calls.filter((c) => c.op === 'click')).toHaveLength(1)
    expect(keys(desktop)).toEqual(CLEAR)
  })

  it('does not press Enter when focus moves while the send is being recorded', async () => {
    const { client, desktop, limiter } = setup([opened, drafted('x')])
    const reserve = limiter.reserve.bind(limiter)
    limiter.reserve = async () => {
      await reserve()
      desktop.active = [chatWindow('가족 단톡', '3')]
    }
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keys(desktop)).toEqual(CLEAR)
  })

  it('does not press Enter when the box shows other text than a message of only symbols', async () => {
    for (const [text, draft] of [
      [':)', 'hello'],
      ['🙂', ''],
      ['🙂', ':)'],
    ] as const) {
      const { client, desktop } = setup([opened, drafted(draft)])
      await expect(client.sendMessage(CHAT, text)).rejects.toMatchObject({ code: 'task_failed' })
      expect(keys(desktop)).toEqual([...CLEAR, ...CLEAR])
    }
  })

  it('confirms a message of only symbols only by a bubble with exactly those symbols', async () => {
    const unrelated = setup([opened, drafted(':)'), after(A, mine('hello'))])
    expect((await unrelated.client.sendMessage(CHAT, ':)')).sent).toBe(false)
    const other = setup([opened, drafted('🙂'), after(A, mine(':)'))])
    expect((await other.client.sendMessage(CHAT, '🙂')).sent).toBe(false)
    const same = setup([opened, drafted('🙂'), after(A, mine(' 🙂'))])
    expect((await same.client.sendMessage(CHAT, '🙂')).sent).toBe(true)
  })

  it('reports an unconfirmed send when focus leaves the chat before or during the check after Enter', async () => {
    // Focus is read for the recipient, after each click and the paste, then before and after the check.
    for (const [kept, reads] of [
      [4, 2],
      [5, 3],
    ] as const) {
      const { client, desktop, api } = setup([opened, drafted('x'), after(A, mine('x'))])
      desktop.active = [...Array<DesktopWindow>(kept).fill(chatWindow(CHAT)), chatWindow('가족 단톡', '3')]
      const res = await client.sendMessage(CHAT, 'x')
      expect(res).toMatchObject({ sent: false, observed: null })
      expect(res.unconfirmed).toContain('focus moved')
      expect(api.requests).toHaveLength(reads)
      // No Escape into the window that took focus.
      expect(keys(desktop)).toEqual([...CLEAR, 'Return'])
    }
  })

  it('does not press Enter when the pointer is off the box after the last click', async () => {
    const { client, desktop } = setup([opened, drafted('x')])
    desktop.cursorPosition = async () => [10, 10]
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keys(desktop)).toEqual([...CLEAR, ...CLEAR])
  })

  it('does not paste when the chat window moved after the click', async () => {
    const { client, desktop } = setup([opened])
    desktop.active = [chatWindow(CHAT), { ...chatWindow(CHAT), x: 40 }]
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('lets only the self-chat route click inside the profile card it opens', async () => {
    const card = { id: '5', name: PROFILE, x: 960, y: 0, width: 960, height: 1080 }
    const clickCard = reply([toolUse('left_click', { coordinate: [1000, 700] })])
    const read = (selfChat: boolean, title: string) =>
      finish({ found: true, chat_title: title, is_self_chat: selfChat, messages: [] })
    const self = setup([clickCard, read(true, PROFILE)])
    self.desktop.windows = [card, ...self.desktop.windows]
    self.desktop.visible = ['1']
    await self.client.readChat(SELF_CHAT)
    expect(self.desktop.calls.filter((c) => c.op === 'click')).toHaveLength(1)

    const named = setup([clickCard, read(false, CHAT)])
    named.desktop.windows = [card, ...named.desktop.windows]
    named.desktop.visible = ['1']
    await named.client.readChat(CHAT)
    expect(named.desktop.calls.filter((c) => c.op === 'click')).toHaveLength(0)
  })

  it('takes every chat name literally, even one that reads like the self chat', async () => {
    for (const name of ['me', 'self', 'mychat', '나와의 채팅']) {
      // A chat really named this is sent to as that chat, through the chat list, not the profile card.
      const named = setup([openedAs(name, false), drafted('x'), after(A, mine('x'))])
      named.desktop.windows = [chatWindow(name), MAIN_WINDOW]
      named.desktop.active = [chatWindow(name)]
      expect(await named.client.sendMessage(name, 'x')).toMatchObject({ chat: name, sent: true })
      const instruction = JSON.stringify(named.api.requests[0]!.messages[0])
      expect(instruction).toContain(`Open the chat named \\"${name}\\"`)
      // And the name never reaches the self chat, even when the model opens it.
      const self = setup([openedAs(name, true)])
      self.desktop.windows = [chatWindow(name), MAIN_WINDOW]
      self.desktop.active = [chatWindow(name)]
      await expect(self.client.sendMessage(name, 'x')).rejects.toMatchObject({ code: 'task_failed' })
      expect(keyboardTouched(self.desktop)).toBe(false)
    }
  })

  it('reports sent=false when the bubble does not match', async () => {
    const { client } = setup([opened, drafted('테스트'), after(A, mine('다른 메시지'))])
    const res = await client.sendMessage(CHAT, '테스트')
    expect(res.sent).toBe(false)
    expect(res.unconfirmed).toContain('may have been posted')
  })

  it('does not take an old identical bubble for the new one', async () => {
    const { client } = setup([openedAs(CHAT, false, [A, mine('네')]), drafted('네'), after(A, mine('네'))])
    expect((await client.sendMessage(CHAT, '네')).sent).toBe(false)
    // A full window: nothing shifted, so the last bubble is still the old one.
    const full = [A, mine('응'), mine('네')]
    const unchanged = setup([openedAs(CHAT, false, full), drafted('네'), after(...full)])
    expect((await unchanged.client.sendMessage(CHAT, '네')).sent).toBe(false)
  })

  it('does not confirm when every bubble read is an identical copy and the reading did not change', async () => {
    const same = (before: number, now: number) =>
      setup([
        openedAs(CHAT, false, Array(before).fill(mine('네'))),
        drafted('네'),
        after(...Array(now).fill(mine('네'))),
      ])
    for (const [before, now] of [
      [3, 3],
      [2, 2],
      [3, 2],
    ] as const) {
      const res = await same(before, now).client.sendMessage(CHAT, '네')
      expect(res.unconfirmed).toContain('may have been posted')
    }
    // One bubble more than before is still a new one.
    expect((await same(2, 3).client.sendMessage(CHAT, '네')).sent).toBe(true)
  })

  it('confirms a new bubble when the second reading differs a little or lists fewer bubbles', async () => {
    const before = [theirs('내일 회의 자료 공유드립니다'), theirs('3장부터 보시면 됩니다'), mine('네 확인할게요')]
    const reread = [
      theirs('3장부터 보시면 됩니다.'),
      mine('네 확인할게요 ⊠'),
      mine('오늘 저녁에 정리해서 다시 말씀드릴게요'),
    ]
    const { client } = setup([
      openedAs(CHAT, false, before),
      drafted('오늘 저녁에 정리해서 다시 말씀드릴게요'),
      after(...reread),
    ])
    expect((await client.sendMessage(CHAT, '오늘 저녁에 정리해서 다시 말씀드릴게요')).sent).toBe(true)
    const fewer = setup([
      openedAs(CHAT, false, before),
      drafted('좋아요'),
      after(mine('네 확인할게요'), mine('좋아요')),
    ])
    expect((await fewer.client.sendMessage(CHAT, '좋아요')).sent).toBe(true)
    // Only our bubble, though the chat had others: nothing lines it up with what was there.
    const alone = setup([openedAs(CHAT, false, before), drafted('좋아요'), after(mine('좋아요'))])
    expect((await alone.client.sendMessage(CHAT, '좋아요')).sent).toBe(false)
  })

  it('confirms a new bubble with the text even when the model read it as sent by the chat', async () => {
    const asChat = (text: string) => ({ sender: CHAT, text, time: null })
    const { client } = setup([opened, drafted('지금 출발해요'), after(A, asChat('지금 출발해요'))])
    expect(await client.sendMessage(CHAT, '지금 출발해요')).toMatchObject({ sent: true, observed: '지금 출발해요' })
    // Every bubble of the second reading flipped from "me" to the chat's name: still lined up.
    const flipped = setup([
      openedAs(CHAT, false, [A, mine('네 알겠어요')]),
      drafted('지금 출발해요'),
      after(A, asChat('네 알겠어요'), asChat('지금 출발해요')),
    ])
    expect((await flipped.client.sendMessage(CHAT, '지금 출발해요')).sent).toBe(true)
    // An unchanged chat of identical copies, its old bubbles now read under the chat's name, is still not a new one.
    const unchanged = setup([
      openedAs(CHAT, false, [mine('네'), mine('네')]),
      drafted('네'),
      after(asChat('네'), asChat('네')),
    ])
    expect((await unchanged.client.sendMessage(CHAT, '네')).sent).toBe(false)
    const other = setup([opened, drafted('지금 출발해요'), after(A, asChat('조금 늦어요'))])
    expect(await other.client.sendMessage(CHAT, '지금 출발해요')).toMatchObject({ sent: false, observed: null })
  })

  it('confirms a new bubble even when it repeats the previous one', async () => {
    const { client } = setup([openedAs(CHAT, false, [A, mine('네')]), drafted('네'), after(A, mine('네'), mine('네'))])
    expect((await client.sendMessage(CHAT, '네')).sent).toBe(true)
  })

  it('reports an unconfirmed send, and keeps the slot, when the check after Enter fails', async () => {
    const { client, desktop } = setup([opened, drafted('x')], { ...roomy, maxSendsPerHour: 1 })
    const res = await client.sendMessage(CHAT, 'x')
    expect(res).toMatchObject({ chat: CHAT, sent: false, observed: null })
    expect(res.unconfirmed).toContain('may have been posted')
    expect(keys(desktop)).toEqual([...CLEAR, 'Return'])
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'rate_limited' })
  })

  it('reports an unconfirmed send when pressing Enter or the wait after it fails', async () => {
    const enter = setup([opened, drafted('x')], { ...roomy, maxSendsPerHour: 1 })
    enter.desktop.key = async (combo) => {
      if (combo === 'Return') throw new Error('xdotool timed out')
    }
    const res = await enter.client.sendMessage(CHAT, 'x')
    expect(res).toMatchObject({ sent: false, observed: null })
    expect(res.unconfirmed).toContain('xdotool timed out')
    await expect(enter.client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'rate_limited' })

    const wait = setup([opened, drafted('x')])
    const sleepy = new KakaoTalkDesktopClient(new ComputerAgent(wait.api, wait.desktop), wait.desktop, {
      limiter: new SendLimiter({ caps: roomy, path: tempPath('l.json') }),
      lock: new FileLock(tempPath('desktop.lock'), { waitMs: 0, pollMs: 1, sleep: noSleep }),
      sleep: async (ms) => {
        if (ms === 1500) throw new Error('interrupted')
      },
    })
    expect((await sleepy.sendMessage(CHAT, 'x')).unconfirmed).toContain('interrupted')
  })

  describe('a draft in the message box', () => {
    /** The chat as read when an earlier send stopped after its paste and left its text in the box. */
    const leftOver = finish({
      found: true,
      chat_title: CHAT,
      is_self_chat: false,
      input_box: [640, 700],
      input_empty: false,
      recent: [A],
    })
    const typed = (desktop: FakeDesktop) =>
      desktop.calls.filter((c) => c.op === 'typeText' || c.op === 'key').map((c) => c.args[0])

    it('is emptied and checked before the paste, and the message is sent once', async () => {
      const { client, desktop, api } = setup([leftOver, drafted(''), drafted('x'), after(A, mine('x'))])
      expect(await client.sendMessage(CHAT, 'x')).toMatchObject({ sent: true, observed: 'x' })
      expect(typed(desktop)).toEqual([...CLEAR, 'x', 'Return', 'Escape'])
      // The chat, the box after clearing, the box after the paste, the chat after Enter.
      expect(api.requests).toHaveLength(4)
    })

    it('stops before the paste when the box cannot be emptied, and records nothing', async () => {
      const { client, desktop, limiter } = setup([leftOver, drafted('x')], { ...roomy, maxSendsPerHour: 1 })
      await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({
        code: 'task_failed',
        message: expect.stringContaining('Nothing was pasted'),
      })
      expect(typed(desktop)).toEqual(CLEAR)
      expect(() => limiter.check()).not.toThrow()
    })

    it('is emptied when the send stops after the paste, so the retry sends the text once', async () => {
      const unsure = reply([toolUse('finish', { success: false, note: 'a balloon covers the box', result: {} }, null)])
      const { client, desktop, limiter } = setup([opened, unsure, opened, drafted('x'), after(A, mine('x'))], {
        ...roomy,
        maxSendsPerHour: 1,
      })
      await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({
        code: 'task_failed',
        message: expect.stringContaining(`Enter was not pressed, and the message box of "${CHAT}" was cleared`),
      })
      expect(typed(desktop)).toEqual([...CLEAR, 'x', ...CLEAR])
      // Nothing was recorded: the only slot of the hour is still free for the retry.
      expect(() => limiter.check()).not.toThrow()
      expect(await client.sendMessage(CHAT, 'x')).toMatchObject({ sent: true })
      expect(keys(desktop).filter((k) => k === 'Return')).toHaveLength(1)
    })
  })

  it('rate-limits before any model call', async () => {
    const { client, api } = setup([], { ...roomy, maxSendsPerHour: 0 })
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'rate_limited' })
    expect(api.requests).toHaveLength(0)
  })

  it('touches nothing and records no send when the first model call is rate limited', async () => {
    const { client, api, desktop } = setup([opened, drafted('x'), after(A, mine('x'))], {
      ...roomy,
      maxSendsPerHour: 1,
    })
    const create = api.messages.create
    let refused = false
    api.messages.create = async (params) => {
      if (refused) return create(params)
      refused = true
      throw new KakaoDesktopError('model calls are refused', 'rate_limited', { resetAt: new Date(0) })
    }
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'rate_limited' })
    expect(desktop.calls.filter((c) => c.op !== 'screenshot')).toEqual([])
    // The only slot of the hour is still free.
    expect((await client.sendMessage(CHAT, 'x')).sent).toBe(true)
  })

  it('empties the box when the model is rate limited after the paste', async () => {
    const { client, api, desktop } = setup([opened])
    const create = api.messages.create
    api.messages.create = async (params) => {
      if (api.requests.length > 0) {
        throw new KakaoDesktopError('model calls are refused', 'rate_limited', { resetAt: new Date(0) })
      }
      return create(params)
    }
    const error = await client.sendMessage(CHAT, 'x').catch((e: KakaoDesktopError) => e)
    expect(error).toMatchObject({ code: 'rate_limited' })
    expect((error as KakaoDesktopError).message).toContain(`the message box of "${CHAT}" was cleared`)
    expect(keys(desktop)).toEqual([...CLEAR, ...CLEAR])
  })

  it('checks the caps again under the display lock, so a send that waited for it cannot exceed them', async () => {
    let letFirstGo = () => {}
    const firstHeld = new Promise<void>((resolve) => {
      letFirstGo = resolve
    })
    let first: Promise<unknown> = Promise.resolve()
    const { client, api, desktop } = setup(
      [opened, drafted('x'), after(A, mine('x')), opened],
      { ...roomy, maxSendsPerHour: 1 },
      {
        // The second send waits for the display while the first one finishes.
        lockSleep: async () => {
          letFirstGo()
          await first
        },
      },
    )
    const create = api.messages.create
    let calls = 0
    api.messages.create = async (params) => {
      if (calls++ === 0) await firstHeld
      return create(params)
    }
    first = client.sendMessage(CHAT, 'x')
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'rate_limited' })
    expect(await first).toMatchObject({ sent: true })
    expect(desktop.calls.filter((c) => c.op === 'typeText')).toHaveLength(1)
    expect(keys(desktop)).toEqual([...CLEAR, 'Return', 'Escape'])
  })

  it('measures the send gap from Enter, not from when the send started', async () => {
    let t = 1_000_000
    const { client, api } = setup(
      [opened, drafted('x'), after(A, mine('x'))],
      { ...roomy, minSendGapMs: 20_000 },
      { now: () => t },
    )
    const create = api.messages.create
    api.messages.create = async (params) => {
      t += 10_000 // each model call takes 10s
      return create(params)
    }
    expect((await client.sendMessage(CHAT, 'x')).sent).toBe(true)
    // 31s after the first send started, but only 11s after its Enter.
    t += 1_000
    await expect(client.sendMessage(CHAT, 'y')).rejects.toMatchObject({ code: 'rate_limited' })
  })

  it('does not count a send it refused before Enter', async () => {
    const { client, desktop } = setup([opened, opened, drafted('x'), after(A, mine('x'))], {
      ...roomy,
      maxSendsPerHour: 1,
    })
    desktop.active = [chatWindow('가족 단톡'), chatWindow(CHAT)]
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect((await client.sendMessage(CHAT, 'x')).sent).toBe(true)
  })

  it('waits for another process that is using the display', async () => {
    const { desktop, api } = setup([finish({ chats: [] })])
    const lockPath = tempPath('desktop.lock')
    const holder = new FileLock(lockPath, { waitMs: 0, pollMs: 1, sleep: noSleep })
    const release = await holder.acquire()
    let waited = 0
    const lock = new FileLock(lockPath, {
      waitMs: 60_000,
      pollMs: 1,
      sleep: async () => {
        waited++
        expect(api.requests).toHaveLength(0)
        release()
      },
    })
    const client = new KakaoTalkDesktopClient(new ComputerAgent(api, desktop), desktop, { lock, sleep: noSleep })
    expect(await client.listChats()).toEqual([])
    expect(waited).toBe(1)
  })
})

describe('sendFile', () => {
  /** The send dialog KakaoTalk opens over the chat for a pasted file; its send button is at [840, 480] in the screenshot. */
  const DIALOG: DesktopWindow = { id: '7', name: '', x: 600, y: 300, width: 800, height: 500 }
  const BUTTON = [1260, 720]
  const image = { name: 'beach.png', data: new Uint8Array([137, 80, 78, 71]) }
  const dialogRead = (shown: Partial<{ dialog_shown: boolean; items: number; file_names: string[] }> = {}) =>
    finish({ dialog_shown: true, items: 1, file_names: ['beach.png'], send_button: [840, 480], ...shown })
  const photo = { sender: 'me', text: '[photo] a beach at sunset', time: null }
  const ops = (desktop: FakeDesktop) =>
    desktop.calls.filter((c) => c.op !== 'screenshot').map((c) => [c.op, ...c.args.slice(0, 2)])

  /**
   * The paste opens the dialog in front, with focus; a click on its send button closes it and gives
   * focus back to the chat. `onPaste` sees the pasted path while the file is meant to exist.
   */
  function withDialog(desktop: FakeDesktop, onPaste: (path: string) => void = () => {}) {
    const chat = desktop.windows[0]!
    desktop.pasteFile = async (path) => {
      desktop.calls.push({ op: 'pasteFile', args: [path] })
      onPaste(path)
      desktop.windows = [DIALOG, ...desktop.windows]
      desktop.active = [DIALOG]
    }
    const click = desktop.click.bind(desktop)
    desktop.click = async (x, y, button, count, modifiers) => {
      await click(x, y, button, count, modifiers)
      if (x === BUTTON[0] && y === BUTTON[1]) {
        desktop.windows = desktop.windows.filter((w) => w.id !== DIALOG.id)
        desktop.active = [chat]
      }
    }
  }

  it('pastes the file, clicks the dialog send button itself and confirms a new photo bubble', async () => {
    const { client, desktop, api, limiter } = setup([opened, dialogRead(), after(A, photo)])
    let pasted = ''
    withDialog(desktop, (path) => {
      pasted = path
      expect(existsSync(path)).toBe(true)
    })
    const res = await client.sendFile(CHAT, image)
    expect(res).toEqual({
      chat: CHAT,
      requested: CHAT,
      file: 'beach.png',
      kind: 'photo',
      sent: true,
      observed: '[photo] a beach at sunset',
    })
    expect(ops(desktop)).toEqual([
      ['click', 960, 1050],
      ['key', 'ctrl+a', undefined],
      ['key', 'Delete', undefined],
      ['pasteFile', pasted],
      ['click', ...BUTTON],
      ['move', 960, 10],
      ['lowerPopupsAbove', '2'],
      ['key', 'Escape', undefined],
    ])
    expect(pasted.endsWith('/beach.png')).toBe(true)
    // The temporary file is gone once the send is checked.
    expect(existsSync(pasted)).toBe(false)
    expect(api.requests).toHaveLength(3)
    expect(limiter.gapWait()).toBe(0)
    // The send was recorded against the caps.
    const capped = setup([opened, dialogRead(), after(A, photo)], { ...roomy, maxSendsPerHour: 1 })
    withDialog(capped.desktop)
    await capped.client.sendFile(CHAT, image)
    await expect(capped.client.sendFile(CHAT, image)).rejects.toMatchObject({ code: 'rate_limited' })
  })

  it('reports an unconfirmed send when no new photo or file bubble shows', async () => {
    for (const read of [after(A), after(A, mine('beach.png'))]) {
      const { client, desktop } = setup([opened, dialogRead(), read])
      withDialog(desktop)
      const res = await client.sendFile(CHAT, image)
      expect(res).toMatchObject({ sent: false })
      expect(res.unconfirmed).toContain('may have been posted')
    }
  })

  it('confirms a document only by a file bubble', () => {
    const file = { sender: 'me', text: '[file] plan.pdf', time: null }
    expect(confirmsNewAttachment('file', [A], [A, file])).toBe(true)
    expect(confirmsNewAttachment('file', [A], [A, photo])).toBe(false)
    expect(confirmsNewAttachment('photo', [A], [A, file])).toBe(true)
    // An unchanged chat whose last bubble is already a photo is not a new one.
    expect(confirmsNewAttachment('photo', [A, photo], [A, photo])).toBe(false)
  })

  it('refuses before pasting when the focused window is not the chat', async () => {
    const { client, desktop } = setup([opened])
    withDialog(desktop)
    desktop.active = [chatWindow('가족 단톡')]
    await expect(client.sendFile(CHAT, image)).rejects.toMatchObject({ code: 'task_failed' })
    expect(desktop.calls.some((c) => c.op === 'pasteFile' || c.op === 'click')).toBe(false)
  })

  it('refuses a file name, type or size it may not send before any model call', async () => {
    const { client, api, desktop } = setup([])
    const bad = [
      { name: 'setup.exe', data: new Uint8Array(1) },
      { name: '../beach.png', data: new Uint8Array(1) },
      { name: '.png', data: new Uint8Array(1) },
      { name: 'empty.png', data: new Uint8Array(0) },
      { name: 'huge.jpg', data: new Uint8Array(MAX_ATTACHMENT_BYTES + 1) },
    ]
    for (const file of bad) {
      await expect(client.sendFile(CHAT, file)).rejects.toMatchObject({ code: 'invalid_option' })
    }
    expect(api.requests).toHaveLength(0)
    expect(desktop.calls).toHaveLength(0)
  })

  it('closes the dialog and records nothing when it does not list exactly this file', async () => {
    for (const read of [
      dialogRead({ dialog_shown: false }),
      dialogRead({ items: 2 }),
      dialogRead({ file_names: ['other-photo.png'] }),
    ]) {
      const { client, desktop, limiter } = setup([opened, read], { ...roomy, maxSendsPerHour: 1 })
      withDialog(desktop)
      await expect(client.sendFile(CHAT, image)).rejects.toMatchObject({
        code: 'task_failed',
        message: expect.stringContaining('closed with Escape'),
      })
      expect(ops(desktop).at(-1)).toEqual(['key', 'Escape', undefined])
      expect(desktop.calls.filter((c) => c.op === 'click')).toHaveLength(1)
      // Nothing was recorded, so the one slot of the hour is still free.
      expect(() => limiter.check()).not.toThrow()
    }
  })

  it('refuses when no dialog opened with the paste, without pressing Escape into an older window', async () => {
    const { client, desktop } = setup([opened])
    const older = chatWindow('가족 단톡', '3')
    desktop.windows = [chatWindow(CHAT), older, MAIN_WINDOW]
    desktop.pasteFile = async () => {
      desktop.active = [older]
    }
    await expect(client.sendFile(CHAT, image)).rejects.toMatchObject({
      code: 'task_failed',
      message: expect.stringContaining('no send dialog opened'),
    })
    expect(keys(desktop)).toEqual(CLEAR)
  })

  it('refuses when the send button the model reports is outside the dialog', async () => {
    const { client, desktop } = setup([
      opened,
      finish({ dialog_shown: true, items: 1, file_names: [], send_button: [100, 100] }),
    ])
    withDialog(desktop)
    await expect(client.sendFile(CHAT, image)).rejects.toMatchObject({ code: 'task_failed' })
    expect(desktop.calls.filter((c) => c.op === 'click')).toHaveLength(1)
  })

  it('sends the caption after the confirmed file, once the gap since the file has passed', async () => {
    let t = 1_000_000
    const waits: number[] = []
    const { client, desktop } = setup(
      [opened, dialogRead(), after(A, photo), drafted('여행 사진이에요'), after(A, photo, mine('여행 사진이에요'))],
      { ...roomy, minSendGapMs: 20_000 },
      {
        now: () => t,
        sleep: async (ms) => {
          waits.push(ms)
          t += ms
        },
      },
    )
    withDialog(desktop)
    const res = await client.sendFile(CHAT, image, { caption: '여행 사진이에요' })
    expect(res).toMatchObject({
      sent: true,
      caption: { chat: CHAT, text: '여행 사진이에요', sent: true, observed: '여행 사진이에요' },
    })
    // The file first, the chat left open, then the caption, and the window closed once at the end.
    expect(ops(desktop).map(([op]) => op)).toEqual([
      'click',
      'key',
      'key',
      'pasteFile',
      'click',
      'move',
      'lowerPopupsAbove',
      'click',
      'key',
      'key',
      'typeText',
      'move',
      'lowerPopupsAbove',
      'click',
      'key',
      'move',
      'lowerPopupsAbove',
      'key',
    ])
    expect(keys(desktop)).toEqual([...CLEAR, ...CLEAR, 'Return', 'Escape'])
    // 20 s after the file's send was recorded, less the 3 s waited for its bubble.
    expect(waits).toContain(17_000)
  })

  it('does not send the caption when the file is unconfirmed, and reports a refused caption with the sent file', async () => {
    const unseen = setup([opened, dialogRead(), after(A)])
    withDialog(unseen.desktop)
    const res = await unseen.client.sendFile(CHAT, image, { caption: 'x' })
    expect(res).toMatchObject({
      sent: false,
      caption: { sent: false, error: expect.stringContaining('not confirmed') },
    })
    expect(unseen.desktop.calls.some((c) => c.op === 'typeText')).toBe(false)
    expect(keys(unseen.desktop)).toEqual([...CLEAR, 'Escape'])

    const refused = setup([opened, dialogRead(), after(A, photo), drafted('')])
    withDialog(refused.desktop)
    const out = await refused.client.sendFile(CHAT, image, { caption: 'x' })
    expect(out).toMatchObject({ sent: true, caption: { sent: false, error: expect.stringContaining('does not show') } })
  })
})

describe('confirmsNewBubble', () => {
  const photo = (text: string) => ({ sender: '사진관', text, time: '오후 1:58' })
  const sent = { sender: 'me', text: '잘 받았어요', time: '오후 2:04' }

  it('confirms the send when the model words an earlier photo bubble differently the second time', () => {
    expect(
      confirmsNewBubble(
        '잘 받았어요',
        [photo('[photo] long text screenshot')],
        [photo('[photo] screenshot of a long message'), sent],
      ),
    ).toBe(true)
  })

  it('does not take a photo bubble for a file bubble', () => {
    expect(
      confirmsNewBubble('잘 받았어요', [photo('[photo] long text screenshot')], [photo('[file] notes.pdf'), sent]),
    ).toBe(false)
  })
})
