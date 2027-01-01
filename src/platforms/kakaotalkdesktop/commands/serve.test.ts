import { afterAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChatTarget } from '../client'
import { InboxStore } from '../inbox'
import { KakaoDesktopError } from '../types'
import { createReadApi as createApi, sendEnabled, serveCommand, type ReadApiOptions } from './serve'

// Every API in these tests gets its own ledger file under one temp root, never the real config dir.
const root = mkdtempSync(join(tmpdir(), 'kk-serve-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let inboxes = 0
const tempInbox = () => new InboxStore(join(root, `inbox-${inboxes++}.json`))
const createReadApi = (opts: ReadApiOptions) => createApi({ inbox: tempInbox(), ...opts })

const TOKEN = 'x'.repeat(40)
const usage = { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, steps: 1, actions: 1 }

/** How the client resolves names: "길동님" is the friend "홍길동"; "지수" and "nobody" do not resolve. */
function resolve(chat: string): string {
  if (chat === '지수') {
    throw new KakaoDesktopError('could be several', 'ambiguous', { candidates: ['김지수', '이지수'] })
  }
  if (chat === 'nobody') throw new KakaoDesktopError('no such chat', 'not_found')
  return chat === '길동님' ? '홍길동' : chat
}
const requested = (target: ChatTarget) => (typeof target === 'string' ? { requested: target } : {})

function fakeClient(log: string[], delay = 0) {
  return () => ({
    usage,
    async channel(action: string, name: string, identity?: string, searchId?: string) {
      log.push(JSON.stringify({ action, name, identity, searchId }))
      return { name, state: 'profile' as const, attempted: false, evidence: 'Business profile' }
    },
    async explore(goal: string, menu = false) {
      log.push(`${menu ? 'menu' : 'explore'}:${goal}`)
      return {
        scope: 'desktop' as const,
        state: 'not_visible' as const,
        evidence: 'No match on this tab',
        available: [],
      }
    },
    async listChats(limit: number, query?: string) {
      log.push(query === undefined ? `list:${limit}:start` : `search:${query}:${limit}`)
      await Bun.sleep(delay)
      if (query === undefined) log.push(`list:${limit}:end`)
      return [{ name: 'a', last_message: null, time: null, unread: 1, kind: 'personal' as const }]
    },
    async unreadChats(limit: number) {
      log.push(`unread:${limit}`)
      return []
    },
    async sendMessage(target: ChatTarget, text: string) {
      const chat = typeof target === 'string' ? target : '(self)'
      log.push(`send:${chat}:${text}`)
      if (chat === 'busy') throw new KakaoDesktopError('wait 20s', 'rate_limited')
      if (chat === 'unseen') return { chat, text, sent: false, observed: null, unconfirmed: 'look at the chat' }
      return { chat: resolve(chat), ...requested(target), text, sent: true, observed: text }
    },
    async sendFile(target: ChatTarget, file: { name: string; data: Uint8Array }, opts: { caption?: string } = {}) {
      const chat = typeof target === 'string' ? target : '(self)'
      log.push(`file:${chat}:${file.name}:${Buffer.from(file.data).toString('utf8')}:${opts.caption ?? ''}`)
      const sent = chat !== 'unseen'
      const base = {
        chat: resolve(chat),
        ...requested(target),
        file: file.name,
        kind: 'photo' as const,
        observed: null,
      }
      if (!sent) return { ...base, sent, unconfirmed: 'look at the chat' }
      if (opts.caption === undefined) return { ...base, sent }
      const captionSent = opts.caption !== 'refused'
      return {
        ...base,
        sent,
        caption: captionSent
          ? { chat, text: opts.caption, sent: true, observed: opts.caption }
          : { chat, text: opts.caption, sent: false, observed: null, error: 'refused' },
      }
    },
    async editMessage(target: ChatTarget, edit: { find: string; replace: string; message?: string }) {
      const chat = typeof target === 'string' ? target : '(self)'
      log.push(`edit:${chat}:${edit.find}:${edit.replace}:${edit.message ?? ''}`)
      const base = { chat: resolve(chat), ...requested(target), replaced: 1, before: 'hi', text: 'hello' }
      if (chat === 'unseen') return { ...base, edited: false, observed: null, unconfirmed: 'look at the chat' }
      return { ...base, edited: true, observed: 'hello' }
    },
    async createGroupChat(members: readonly string[], text: string, opts: { dryRun?: boolean } = {}) {
      log.push(`group:${members.join('+')}:${text}:${opts.dryRun === true ? 'dry' : 'real'}`)
      const resolved = members.map(resolve)
      const made = {
        chat: resolved.join(', '),
        members: resolved,
        requested: [...members],
        dry_run: opts.dryRun === true,
      }
      if (opts.dryRun) return { ...made, text, sent: false, observed: null }
      if (text === 'unseen') return { ...made, text, sent: false, observed: null, unconfirmed: 'look at the chat' }
      return { ...made, text, sent: true, observed: text }
    },
    async chatPhotos(target: ChatTarget, limit: number) {
      const chat = typeof target === 'string' ? target : '(self)'
      log.push(`photos:${chat}:${limit}`)
      return {
        chat: resolve(chat),
        ...requested(target),
        photos: [{ sender: 'me', time: 'PM 3:50', data: Buffer.from('jpg'), ext: 'jpg' }],
      }
    },
    async readChat(target: ChatTarget, { limit, goal }: { limit?: number; goal?: string }) {
      const chat = typeof target === 'string' ? target : '(self)'
      log.push(goal === undefined ? `read:${chat}:${limit}` : `read:${chat}:${limit}:${goal}`)
      if (chat === 'boom') throw new KakaoDesktopError('could not open', 'task_failed')
      const resolved = resolve(chat)
      return {
        chat: resolved,
        ...requested(target),
        complete: true,
        ...(goal === undefined ? {} : { stopped_because: 'goal_answered' as const, bubbles_read: 2 }),
        messages: [
          { sender: 'me', text: 'hi', time: null },
          { sender: resolved, text: 'reply', time: 'PM 3:50' },
        ],
      }
    },
  })
}

const post = (path: string, body: unknown, token = TOKEN) =>
  new Request(`http://x${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

describe('createReadApi', () => {
  it('serves health without auth and rejects a wrong token', async () => {
    const api = createReadApi({ token: TOKEN, createClient: fakeClient([]) })
    expect((await api(new Request('http://x/health'))).status).toBe(200)
    expect((await api(post('/chats', {}, 'y'.repeat(40)))).status).toBe(401)
    expect((await api(post('/chats', {}, ''))).status).toBe(401)
  })

  it('maps a model rate limit to 429 with its reset time, and shows the limit in health', async () => {
    const resetAt = new Date('2026-12-07T09:00:00.000Z')
    const limited = new KakaoDesktopError('model calls are refused', 'rate_limited', { resetAt })
    const log: string[] = []
    const api = createReadApi({
      token: TOKEN,
      allowSend: true,
      now: () => resetAt.getTime() - 3_600_000,
      modelStatus: () => ({
        model: 'desktop-model',
        effort: 'high',
        fallbackEffort: null,
        watchEffort: 'low',
        rateLimitedUntil: resetAt.toISOString(),
        fallback: null,
        watchModel: 'openrouter:openai/gpt-6.1-terra',
      }),
      createClient: () => ({
        ...fakeClient(log)(),
        async sendMessage() {
          throw limited
        },
      }),
    })
    const res = await api(post('/send', { chat: '꽃집', text: '안녕하세요' }))
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('3600')
    expect(await res.json()).toEqual({
      error: 'model calls are refused',
      code: 'rate_limited',
      resetAt: '2026-12-07T09:00:00.000Z',
      retryAfterSeconds: 3600,
    })
    expect(await (await api(new Request('http://x/health'))).json()).toEqual({
      ok: true,
      busy: false,
      pending: 0,
      send: true,
      model: 'desktop-model',
      effort: 'high',
      fallbackEffort: null,
      watchEffort: 'low',
      rateLimitedUntil: '2026-12-07T09:00:00.000Z',
      fallback: null,
      watchModel: 'openrouter:openai/gpt-6.1-terra',
    })
    const plain = createReadApi({ token: TOKEN, createClient: fakeClient([]) })
    expect((await (await plain(new Request('http://x/health'))).json()).watchModel).toBeNull()
  })

  it('serves a bounded navigation goal without granting write tools', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    for (const body of [{}, { goal: ' ' }, { goal: 'a\nb' }, { goal: 'read', text: 'submit' }]) {
      expect((await api(post('/explore', body))).status).toBe(400)
    }
    const response = await api(post('/explore', { goal: 'What does the current search cover?' }))
    expect(response.status).toBe(200)
    expect((await response.json()).data).toMatchObject({ scope: 'desktop', state: 'not_visible' })
    expect(log).toEqual(['explore:What does the current search cover?'])
  })

  it('gates menu inspection separately from plain exploration and rejects mixed capabilities', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    const enabled = createReadApi({ token: TOKEN, createClient: fakeClient(log), allowSend: true })
    const body = { goal: 'Inspect a directory menu', menu: true }
    expect((await api(post('/explore', body))).status).toBe(403)
    for (const bad of [
      { ...body, menu: 'false' },
      { ...body, text: 'submit' },
      { ...body, center: [1, 2] },
    ]) {
      expect((await enabled(post('/explore', bad))).status).toBe(400)
    }
    expect(log).toHaveLength(0)
    expect((await enabled(post('/explore', body))).status).toBe(200)
    expect(log).toEqual(['menu:Inspect a directory menu'])
  })

  it('accepts a published directory ID only with an identity and an enabled operator', async () => {
    const log: string[] = []
    const read = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    const enabled = createReadApi({ token: TOKEN, createClient: fakeClient(log), allowSend: true })
    const body = { action: 'inspect', name: 'Store', identity: 'Independent studio', searchId: 'studio' }
    expect((await read(post('/channel', body))).status).toBe(403)
    for (const bad of [
      { ...body, identity: undefined },
      ...['', 'two\nlines', 'a\tb', 'a\u0000b', false].map((searchId) => ({ ...body, searchId })),
    ]) {
      expect((await enabled(post('/channel', bad))).status).toBe(400)
    }
    expect(log).toHaveLength(0)
    expect((await enabled(post('/channel', body))).status).toBe(200)
    expect(log.map((row) => JSON.parse(row))).toEqual([body])
  })

  it('accepts only scoped Channel actions and requires a write-enabled server for additions', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    const add = { action: 'add', name: 'Stationery', identity: 'Independent publisher' }
    for (const body of [
      {},
      { action: 'add', name: add.name },
      { ...add, name: '' },
      { ...add, identity: ' ' },
      { ...add, action: 'send' },
      { ...add, text: 'wrong' },
    ]) {
      expect((await api(post('/channel', body))).status).toBe(400)
    }
    expect((await api(post('/channel', add))).status).toBe(403)
    expect(log).toEqual([])
    for (const action of ['inspect', 'open']) {
      expect((await api(post('/channel', { action, name: add.name }))).status).toBe(200)
    }
    const write = createReadApi({ token: TOKEN, createClient: fakeClient(log), allowSend: true })
    expect((await write(post('/channel', add))).status).toBe(200)
    expect(log.map((row) => JSON.parse(row))).toEqual([
      { action: 'inspect', name: add.name },
      { action: 'open', name: add.name },
      add,
    ])
    const pending = createReadApi({
      token: TOKEN,
      createClient: () => ({
        ...fakeClient(log)(),
        async channel() {
          return { name: add.name, state: 'unconfirmed' as const, evidence: 'lost view', attempted: true }
        },
      }),
      allowSend: true,
    })
    expect((await pending(post('/channel', add))).status).toBe(409)
  })

  it('creates a watch client only for /chats with purpose watch, and rejects any other purpose', async () => {
    const log: string[] = []
    const purposes: unknown[] = []
    const api = createReadApi({
      token: TOKEN,
      createClient: (purpose) => {
        purposes.push(purpose)
        return fakeClient(log)()
      },
    })
    expect((await api(post('/chats', { purpose: 'watch', limit: 5 }))).status).toBe(200)
    expect((await api(post('/chats', { purpose: 'watch', unread: true }))).status).toBe(200)
    expect((await api(post('/chats', { limit: 5 }))).status).toBe(200)
    expect((await api(post('/messages', { chat: '꽃집' }))).status).toBe(200)
    for (const purpose of ['fast', 'WATCH', '', null, 1, true]) {
      const res = await api(post('/chats', { purpose }))
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe('invalid_option')
    }
    expect(purposes).toEqual(['watch', 'watch', undefined, undefined])
    expect(log).toEqual(['list:5:start', 'list:5:end', 'unread:20', 'list:5:start', 'list:5:end', 'read:꽃집:20'])
  })

  it('keeps an explicit channel separate from a friend and self, and rejects mixed targets', async () => {
    const targets: ChatTarget[] = []
    const api = createReadApi({
      token: TOKEN,
      allowSend: true,
      createClient: () => ({
        ...fakeClient([])(),
        async sendMessage(target, text) {
          targets.push(target)
          return { chat: '벚꽃', text, sent: true, observed: text }
        },
      }),
    })
    for (const bad of [
      { channel: ' ' },
      { channel: '책\n방' },
      { channel: 7 },
      { channel: '벚꽃', chat: '벚꽃' },
      { channel: '벚꽃', self: true },
    ]) {
      expect((await api(post('/send', { ...bad, text: 'q' }))).status).toBe(400)
    }
    expect((await api(post('/send', { channel: '벚꽃', text: 'q' }))).status).toBe(200)
    expect(targets).toEqual([{ channel: '벚꽃' }])
  })

  it('refuses to send unless sending is enabled', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    const res = await api(post('/send', { chat: 'a', text: 'b' }))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('send_disabled')
    expect((await api(post('/messages/send', { chat: 'a', text: 'b' }))).status).toBe(404)
    expect(log).toEqual([])
  })

  it('keeps the pre-submission stage on typed failures, never inferring it from prose', async () => {
    for (const beforeSubmission of ['open_chat', undefined] as const) {
      const api = createReadApi({
        token: TOKEN,
        allowSend: true,
        createClient: () => ({
          ...fakeClient([])(),
          async sendMessage() {
            const error = new KakaoDesktopError('No chat was opened.', 'task_failed')
            error.beforeSubmission = beforeSubmission
            throw error
          },
        }),
      })
      const response = await api(post('/send', { chat: 'Studio', text: 'hello' }))
      expect(response.status).toBe(502)
      const body = await response.json()
      expect(body.stage).toBe(beforeSubmission)
      expect(body.delivery).toBe(beforeSubmission ? 'not_attempted' : undefined)
    }
  })

  it('sends one message when enabled, validates text, maps rate limits to 429', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log), allowSend: true, maxTextLength: 10 })
    expect((await api(post('/send', { chat: 'a', text: 'b' }, 'y'.repeat(40)))).status).toBe(401)
    const ok = await (await api(post('/send', { chat: ' 꽃집 ', text: '안녕하세요' }))).json()
    expect(ok.data).toEqual({ chat: '꽃집', requested: '꽃집', text: '안녕하세요', sent: true, observed: '안녕하세요' })
    expect((await api(post('/send', { chat: 'a', text: '  ' }))).status).toBe(400)
    expect((await api(post('/send', { chat: 'a', text: 'x'.repeat(11) }))).status).toBe(400)
    expect((await api(post('/send', { text: 'hi' }))).status).toBe(400)
    expect((await api(post('/send', { chat: 'busy', text: 'hi' }))).status).toBe(429)
    const unseen = await api(post('/send', { chat: 'unseen', text: 'hi' }))
    expect(unseen.status).toBe(409)
    expect((await unseen.json()).data).toMatchObject({ sent: false, unconfirmed: 'look at the chat' })
    expect(log).toEqual(['send:꽃집:안녕하세요', 'send:busy:hi', 'send:unseen:hi'])
  })

  it('sends a file when enabled: 200 when it and its caption are confirmed, 409 otherwise, 400 for a bad body', async () => {
    const log: string[] = []
    const inbox = tempInbox()
    const disabled = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    const body = { chat: '꽃집', filename: 'menu.png', data_base64: Buffer.from('png').toString('base64') }
    expect((await disabled(post('/send-file', body))).status).toBe(403)

    const api = createReadApi({
      token: TOKEN,
      createClient: fakeClient(log),
      allowSend: true,
      inbox,
      maxTextLength: 10,
    })
    const ok = await api(post('/send-file', { ...body, caption: '메뉴판이에요' }))
    expect(ok.status).toBe(200)
    expect((await ok.json()).data).toMatchObject({
      chat: '꽃집',
      file: 'menu.png',
      sent: true,
      caption: { sent: true },
    })
    expect(
      (await api(post('/send-file', { self: true, filename: 'menu.png', data_base64: body.data_base64 }))).status,
    ).toBe(200)
    expect((await api(post('/send-file', { ...body, chat: 'unseen' }))).status).toBe(409)
    expect((await api(post('/send-file', { ...body, caption: 'refused' }))).status).toBe(409)

    for (const bad of [
      { ...body, filename: 'tool.exe' },
      { ...body, filename: '../menu.png' },
      { ...body, data_base64: 'not base64!' },
      { ...body, data_base64: '' },
      { ...body, data_base64: 'A'.repeat(28 * 1024 * 1024) },
      { ...body, caption: '  ' },
      { ...body, caption: 'x'.repeat(11) },
      { filename: 'menu.png', data_base64: body.data_base64 },
    ]) {
      expect((await api(post('/send-file', bad))).status).toBe(400)
    }
    expect(log).toEqual([
      'file:꽃집:menu.png:png:메뉴판이에요',
      'file:(self):menu.png:png:',
      'file:unseen:menu.png:png:',
      'file:꽃집:menu.png:png:refused',
    ])
    // Only the caption that went out is in the ledger; the file bubble is stored when the chat is next read.
    expect(inbox.ledger('꽃집').messages.map((m) => m.text)).toEqual(['메뉴판이에요'])
  })

  it('keeps a sent message a success when the ledger cannot record it', async () => {
    const inbox = tempInbox()
    spyOn(inbox, 'recordSent').mockImplementation(() => {
      throw new Error('disk full')
    })
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const api = createReadApi({ token: TOKEN, createClient: fakeClient([]), allowSend: true, inbox })
      const res = await api(post('/send', { chat: 'a', text: 'b' }))
      expect(res.status).toBe(200)
      expect((await res.json()).data.sent).toBe(true)
      expect(String(stderr.mock.calls[0]?.[0])).toContain('disk full')
    } finally {
      mock.restore()
    }
  })

  it('reads the allow-send switch from the flag or the environment', () => {
    expect(sendEnabled(undefined, {})).toBe(false)
    expect(sendEnabled(true, {})).toBe(true)
    expect(sendEnabled(undefined, { KAKAOTALK_DESKTOP_SERVE_ALLOW_SEND: 'true' })).toBe(true)
    expect(sendEnabled(undefined, { KAKAOTALK_DESKTOP_SERVE_ALLOW_SEND: '0' })).toBe(false)
  })

  it('lists chats, unread chats, and reads a chat with usage', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log), maxLimit: 30 })
    const chats = await (await api(post('/chats', { limit: 99 }))).json()
    expect(chats.data[0].name).toBe('a')
    expect(chats.usage.steps).toBe(1)
    await api(post('/chats', { unread: true }))
    const msgs = await (await api(post('/messages', { chat: ' 꽃집 ', limit: 5 }))).json()
    expect(msgs.data[0].text).toBe('hi')
    expect(log).toEqual(['list:30:start', 'list:30:end', 'unread:20', 'read:꽃집:5'])
  })

  it('passes a goal to the read, which may go deeper than maxLimit up to 200 bubbles, and shows why it stopped', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    const read = await (await api(post('/messages', { chat: '꽃집', goal: ' 견적 금액이 언급됐는지 ' }))).json()
    expect(read).toMatchObject({ complete: true, stopped_because: 'goal_answered', bubbles_read: 2 })
    await api(post('/messages', { chat: '꽃집', goal: 'g', limit: 60 }))
    await api(post('/messages', { chat: '꽃집', goal: 'g', limit: 999 }))
    // Without a goal the read keeps its fixed default and maxLimit, and says nothing about a stop reason.
    const plain = await (await api(post('/messages', { chat: '꽃집', limit: 60 }))).json()
    expect(plain.stopped_because).toBeUndefined()
    expect(log).toEqual(['read:꽃집:200:견적 금액이 언급됐는지', 'read:꽃집:60:g', 'read:꽃집:200:g', 'read:꽃집:50'])
  })

  it('refuses a goal that is not one line of 1-300 characters before opening any chat', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    for (const goal of ['', '  ', 'a\nb', 'x'.repeat(301), 7, null]) {
      const res = await api(post('/messages', { chat: '꽃집', goal }))
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ code: 'invalid_option' })
    }
    expect(log).toEqual([])
  })

  it('finds dated chat keys across restarts without opening the screen or consuming the report cursor', async () => {
    const path = join(root, 'lookup.json')
    const now = '2026-12-20T01:02:03.000Z'
    const store = new InboxStore(path, () => new Date(now))
    store.updateRows([
      { name: '홍길동님 모임', last_message: 'private preview', time: '어제', unread: 2, kind: 'group' },
    ])
    store.mergeMessages('홍길동님 모임', [{ sender: 'person', text: 'private body', time: null }])
    const before = readFileSync(path)
    const createClient = mock(() => {
      throw new Error('screen was used')
    })
    const api = createReadApi({ token: TOKEN, createClient, inbox: new InboxStore(path) })
    const res = await api(post('/ledger', { query: '길동님'.normalize('NFD') }))
    expect(res.status).toBe(200)
    const result = await res.json()
    expect(result).toEqual({
      data: {
        live: false,
        source: 'observed_chat_keys',
        total: 1,
        truncated: false,
        matches: [{ key: '홍길동님 모임', kind: 'group', row_checked_at: now, last_message_seen_at: now }],
      },
    })
    expect(await (await api(post('/ledger', { query: '없는이름' }))).json()).toMatchObject({
      data: { live: false, total: 0, matches: [] },
    })
    expect(readFileSync(path)).toEqual(before)
    expect(createClient).not.toHaveBeenCalled()
  })

  it('reports every matching key even with an exact hit and never chooses a target or exposes a body', async () => {
    const inbox = tempInbox()
    inbox.recordSent('홍길동 연구회', 'not a row')
    inbox.recordSent('길동', 'sensitive')
    inbox.ack('길동 빈 기록')
    const api = createReadApi({ token: TOKEN, inbox, createClient: fakeClient([]) })
    const res = await api(post('/ledger', { query: '길동', limit: 1 }))
    const body = await res.json()
    expect(body).toMatchObject({
      data: { total: 2, truncated: true, matches: [{ key: '길동', row_checked_at: null }] },
    })
    expect(body.data.matches).toHaveLength(1)
    expect(JSON.stringify(body)).not.toContain('sensitive')
    expect((await api(post('/ledger', { query: '길동' }, 'bad'))).status).toBe(401)
    for (const bad of [
      { query: '' },
      { query: '  ' },
      { query: 'a\nb' },
      { query: 7 },
      { query: 'x'.repeat(51) },
      { query: '길동', chat: '길동' },
      { query: '길동', self: true },
      { query: '길동', limit: 0 },
      { query: '길동', channel: '길동' },
      { query: '길동', extra: true },
    ]) {
      expect((await api(post('/ledger', bad))).status).toBe(400)
    }
  })

  it('does not queue a local lookup behind a running desktop task', async () => {
    const inbox = tempInbox()
    inbox.recordSent('회의', 'private')
    let release!: () => void
    const stop = new Promise<void>((resolve) => {
      release = resolve
    })
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    const api = createReadApi({
      token: TOKEN,
      inbox,
      createClient: () => ({
        ...fakeClient([])(),
        async listChats() {
          started()
          await stop
          return []
        },
      }),
    })
    const desktop = api(post('/chats', {}))
    await ready
    try {
      const res = await api(post('/ledger', { query: '회의' }))
      expect((await res.json()).data.total).toBe(1)
    } finally {
      release()
      await desktop
    }
  })

  it('keeps a ledger: changed rows, new and unreported messages, sends, ack', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log), allowSend: true })
    const first = await (await api(post('/chats', { query: '민지' }))).json()
    expect(first.data[0]).toMatchObject({ name: 'a', kind: 'personal', changed: true })
    expect((await (await api(post('/chats', { query: '민지' }))).json()).data[0].changed).toBe(false)
    expect((await api(post('/chats', { query: 'x\ny' }))).status).toBe(400)

    await api(post('/send', { chat: '민지', text: 'hi' }))
    const read = await (await api(post('/messages', { chat: '민지' }))).json()
    expect(read.data).toHaveLength(2)
    expect(read.new.map((m: { text: string }) => m.text)).toEqual(['reply'])
    expect(read.unreported.map((m: { text: string }) => m.text)).toEqual(['reply'])
    expect(read.gap).toBe(false)

    const ledger = await (await api(post('/ledger', { chat: '민지' }))).json()
    expect(ledger.data.messages.map((m: { text: string }) => m.text)).toEqual(['hi', 'reply'])
    expect(ledger.data.reported).toBe(1)
    expect((await (await api(post('/ack', { chat: '민지' }))).json()).data.reported).toBe(2)
    // The ledger and ack never touch the display.
    expect(log).toEqual(['search:민지:20', 'search:민지:20', 'send:민지:hi', 'read:민지:20'])
  })

  it('keeps the ledger under the name a chat resolved to, and maps unresolved names to 404 and 422', async () => {
    const api = createReadApi({ token: TOKEN, createClient: fakeClient([]), allowSend: true })
    const sent = await (await api(post('/send', { chat: '길동님', text: 'hi' }))).json()
    expect(sent.data).toMatchObject({ chat: '홍길동', requested: '길동님', sent: true })
    const read = await (await api(post('/messages', { chat: '길동님' }))).json()
    expect(read).toMatchObject({ chat: '홍길동', requested: '길동님', gap: false })
    expect(read.new.map((m: { text: string }) => m.text)).toEqual(['reply'])
    const ledger = await (await api(post('/ledger', { chat: '홍길동' }))).json()
    expect(ledger.data.messages.map((m: { text: string }) => m.text)).toEqual(['hi', 'reply'])

    const ambiguous = await api(post('/messages', { chat: '지수' }))
    expect(ambiguous.status).toBe(422)
    expect(await ambiguous.json()).toMatchObject({ code: 'ambiguous', candidates: ['김지수', '이지수'] })
    const missing = await api(post('/send', { chat: 'nobody', text: 'hi' }))
    expect(missing.status).toBe(404)
    expect((await missing.json()).code).toBe('not_found')
  })

  it('creates a group only when sending is enabled, but allows a dry run without it', async () => {
    const log: string[] = []
    const off = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    const refused = await off(post('/group', { members: ['길동님', '김민지'], text: 'hi' }))
    expect(refused.status).toBe(403)
    const dry = await off(post('/group', { members: ['길동님', '김민지'], dryRun: true }))
    expect(dry.status).toBe(200)
    expect((await dry.json()).data).toMatchObject({ chat: '홍길동, 김민지', dry_run: true, sent: false })
    expect(log).toEqual(['group:길동님+김민지::dry'])
  })

  it('answers a group like a send and stores its first message under the new chat', async () => {
    const log: string[] = []
    const inbox = tempInbox()
    const api = createReadApi({
      token: TOKEN,
      createClient: fakeClient(log),
      allowSend: true,
      maxTextLength: 10,
      inbox,
    })
    const ok = await api(post('/group', { members: ['길동님', '김민지'], text: 'hi' }))
    expect(ok.status).toBe(200)
    expect((await ok.json()).data).toMatchObject({ chat: '홍길동, 김민지', members: ['홍길동', '김민지'], sent: true })
    expect(inbox.ledger('홍길동, 김민지').messages).toMatchObject([{ sender: 'me', text: 'hi' }])
    expect((await api(post('/group', { members: ['길동님', '김민지'], text: 'unseen' }))).status).toBe(409)
    expect((await api(post('/group', { members: ['nobody', '김민지'], text: 'hi' }))).status).toBe(404)
    for (const body of [
      { members: '홍길동', text: 'hi' },
      { members: ['홍길동', 3], text: 'hi' },
      { members: ['홍길동', '김민지'] },
      { members: ['홍길동', '김민지'], text: 'x'.repeat(11) },
    ]) {
      expect((await api(post('/group', body))).status).toBe(400)
    }
    expect(log).toEqual([
      'group:길동님+김민지:hi:real',
      'group:길동님+김민지:unseen:real',
      'group:nobody+김민지:hi:real',
    ])
  })

  it('caps the default ledger limit at maxLimit', async () => {
    const api = createReadApi({ token: TOKEN, createClient: fakeClient([]), maxLimit: 1 })
    await api(post('/messages', { chat: 'a' }))
    const ledger = await (await api(post('/ledger', { chat: 'a' }))).json()
    expect(ledger.data.messages.map((m: { text: string }) => m.text)).toEqual(['reply'])
  })

  it('validates input and maps task failures to 502', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    expect((await api(post('/messages', {}))).status).toBe(400)
    expect((await api(post('/chats', { limit: -1 }))).status).toBe(400)
    expect((await api(post('/chats', { query: 'a', unread: true }))).status).toBe(400)
    for (const body of ['{"unread": tru', '[1]', '"x"']) {
      const res = await api(
        new Request('http://x/chats', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body }),
      )
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe('invalid_option')
    }
    expect(log).toEqual([])
    const res = await api(post('/messages', { chat: 'boom' }))
    expect(res.status).toBe(502)
    expect((await res.json()).code).toBe('task_failed')
  })

  it('selects the self chat only with self: true, and takes chat literally', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log), allowSend: true })
    const read = await (await api(post('/messages', { self: true }))).json()
    expect(read.data).toHaveLength(2)
    expect(read.new).toBeUndefined()
    await api(post('/send', { self: true, text: 'hi' }))
    await api(post('/messages', { chat: 'me' }))
    expect((await api(post('/send', { chat: 'me', self: true, text: 'hi' }))).status).toBe(400)
    expect((await api(post('/ack', { self: true }))).status).toBe(400)
    expect(log).toEqual(['read:(self):20', 'send:(self):hi', 'read:me:20'])
  })

  it("returns photos as the app's files (base64 and extension) with sender and time, at most 20, for a chat or the self chat", async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    const res = await (await api(post('/photos', { chat: '길동님', limit: 50 }))).json()
    expect(res).toMatchObject({ chat: '홍길동', requested: '길동님', usage: { steps: 1 } })
    expect(res.data).toEqual([{ sender: 'me', time: 'PM 3:50', ext: 'jpg', data_base64: 'anBn' }])
    await api(post('/photos', { self: true }))
    expect((await api(post('/photos', { chat: 'a', self: true }))).status).toBe(400)
    expect(log).toEqual(['photos:길동님:20', 'photos:(self):10'])
  })

  it('runs requests one at a time', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log, 30) })
    await Promise.all([api(post('/chats', { limit: 1 })), api(post('/chats', { limit: 2 }))])
    expect(log).toEqual(['list:1:start', 'list:1:end', 'list:2:start', 'list:2:end'])
  })
})

describe('serve', () => {
  it('rejects an invalid --max-steps before serving', async () => {
    const saved = process.env.KAKAOTALK_DESKTOP_SERVE_TOKEN
    process.env.KAKAOTALK_DESKTOP_SERVE_TOKEN = TOKEN
    const serve = spyOn(Bun, 'serve').mockImplementation((() => undefined) as never)
    const exit = spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      await serveCommand.parseAsync(['node', 'serve', '--max-steps', '0'])
      expect(serve).not.toHaveBeenCalled()
      expect(exit).toHaveBeenCalledWith(1)
    } finally {
      mock.restore()
      if (saved === undefined) delete process.env.KAKAOTALK_DESKTOP_SERVE_TOKEN
      else process.env.KAKAOTALK_DESKTOP_SERVE_TOKEN = saved
    }
  })
})

describe('reply observations', () => {
  it('requires a confirmed exact receipt before screen work, and replays an observation without another read', async () => {
    const calls: string[] = []
    const api = createReadApi({ token: TOKEN, allowSend: true, createClient: fakeClient(calls) })
    const send = await (await api(post('/send', { chat: '길동님', text: 'hi' }))).json()
    const query = { chat: '홍길동', receipt: send.receipt }
    expect((await api(post('/reply', query, 'wrong'))).status).toBe(401)
    expect((await api(post('/reply', { chat: '길동님', receipt: query.receipt, refresh: true }))).status).toBe(404)
    expect((await api(post('/reply', { chat: query.chat, refresh: true }))).status).toBe(400)
    expect((await api(post('/reply', { ...query, send: true }))).status).toBe(400)
    const before = await (await api(post('/reply', { chat: query.chat }))).json()
    expect(before.data).toMatchObject({ id: query.receipt, checkedAt: null, repliedAt: null })
    expect(calls).toEqual(['send:길동님:hi'])
    const found = await (await api(post('/reply', { ...query, refresh: true }))).json()
    expect(found.data.repliedAt).toMatch(/^\d{4}-/)
    expect(found.data.repliedAt).toEqual(found.data.checkedAt)
    expect(JSON.stringify(found)).not.toContain('"reply"')
    expect(await (await api(post('/reply', { ...query, refresh: true }))).json()).toEqual(found)
    expect(calls).toEqual(['send:길동님:hi', 'read:홍길동:12'])
  })

  it('does not queue an inspection while the display is busy or mint receipts for uncertain deliveries', async () => {
    const busy = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const api = createReadApi({
      token: TOKEN,
      allowSend: true,
      createClient: () => ({
        ...fakeClient([])(),
        async listChats() {
          busy.resolve()
          await release.promise
          return []
        },
      }),
    })
    expect((await api(post('/send', { chat: 'unseen', text: 'hi' }))).status).toBe(409)
    expect((await api(post('/reply', { chat: 'unseen' }))).status).toBe(404)
    const { receipt } = await (await api(post('/send', { chat: '룸', text: 'hi' }))).json()
    const scan = api(post('/chats', {}))
    await busy.promise
    expect((await api(post('/reply', { chat: '룸', receipt, refresh: true }))).status).toBe(409)
    expect((await api(post('/reply', { chat: '룸', receipt }))).status).toBe(200)
    release.resolve()
    await scan
  })
})

describe('POST /edit', () => {
  it('needs sending enabled, one chat and a text to find', async () => {
    const log: string[] = []
    const off = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    expect((await off(post('/edit', { chat: 'a', find: 'x', replace: 'y' }))).status).toBe(403)
    const api = createReadApi({ token: TOKEN, allowSend: true, createClient: fakeClient(log) })
    for (const body of [
      { chat: 'a', replace: 'y' },
      { chat: 'a', find: 'x' },
      { find: 'x', replace: 'y' },
      { channel: 'a', find: 'x', replace: 'y' },
      { chat: 'a', find: 'x', replace: 'y', message: '' },
    ]) {
      expect((await api(post('/edit', body))).status).toBe(400)
    }
    expect(log).toEqual([])
  })

  it('answers 200 for a confirmed edit, 409 otherwise, and keeps the ledger in step', async () => {
    const log: string[] = []
    const inbox = tempInbox()
    inbox.recordSent('a', 'hi')
    const api = createReadApi({ token: TOKEN, allowSend: true, inbox, createClient: fakeClient(log) })
    expect((await api(post('/edit', { chat: 'a', find: 'hi', replace: 'hello', message: 'hi' }))).status).toBe(200)
    expect(inbox.ledger('a').messages.map((m) => m.text)).toEqual(['hello'])
    expect((await api(post('/edit', { self: true, find: 'x', replace: '' }))).status).toBe(200)
    expect((await api(post('/edit', { chat: 'unseen', find: 'x', replace: 'y' }))).status).toBe(409)
    expect(log).toEqual(['edit:a:hi:hello:hi', 'edit:(self):x::', 'edit:unseen:x:y:'])
  })
})
