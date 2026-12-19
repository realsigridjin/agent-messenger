import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { KakaoTalkDesktopClient, SELF_CHAT } from '../client'
import { messageCommand } from './message'

let exitSpy: ReturnType<typeof spyOn>
let sendSpy: ReturnType<typeof spyOn>
let readSpy: ReturnType<typeof spyOn>
let stdout: string[]
let stderr: string[]

beforeEach(() => {
  // Commander keeps option values between parses of the same command.
  for (const cmd of messageCommand.commands) {
    for (const o of cmd.options) cmd.setOptionValue(o.attributeName(), o.defaultValue)
  }
  stdout = []
  stderr = []
  exitSpy = spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  sendSpy = spyOn(KakaoTalkDesktopClient.prototype, 'sendMessage')
  readSpy = spyOn(KakaoTalkDesktopClient.prototype, 'readChat').mockResolvedValue({
    chat: '드레스샵',
    complete: true,
    messages: [],
  })
  spyOn(console, 'log').mockImplementation((line: string) => {
    stdout.push(line)
  })
  spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk))
    return true
  })
})

afterEach(() => {
  mock.restore()
})

const run = (...args: string[]) => messageCommand.parseAsync(['node', 'message', ...args])

it('send: refuses without --yes and never touches the client', async () => {
  await run('send', '나와의 채팅', '테스트')
  expect(sendSpy).not.toHaveBeenCalled()
  expect(exitSpy).toHaveBeenCalledWith(1)
  expect(JSON.parse(stderr.join(''))).toMatchObject({ code: 'confirmation_required' })
})

it('send: exits 0 when the bubble was confirmed', async () => {
  sendSpy.mockResolvedValue({ chat: '홍길동', text: '테스트', sent: true, observed: '테스트' })
  await run('send', '--self', '테스트', '--yes')
  expect(sendSpy).toHaveBeenCalledWith(SELF_CHAT, '테스트')
  expect(JSON.parse(stdout[0]!)).toMatchObject({ sent: true })
  expect(exitSpy).toHaveBeenCalledWith(0)
})

it('passes an explicit channel without falling back to a friend', async () => {
  sendSpy.mockResolvedValue({ chat: 'Studio', text: 'hello', sent: true, observed: 'hello' })
  await run('send', '--channel', 'Studio', 'hello', '--yes')
  expect(sendSpy).toHaveBeenCalledWith({ channel: 'Studio' }, 'hello')
})

it('refuses conflicting self and channel targets', async () => {
  await run('send', '--channel', '--self', 'hello', '--yes')
  expect(sendSpy).not.toHaveBeenCalled()
  expect(exitSpy).toHaveBeenCalledWith(1)
})

it('send: exits 2 and warns to check the chat when delivery is unconfirmed', async () => {
  sendSpy.mockResolvedValue({
    chat: '나와의 채팅',
    text: '테스트',
    sent: false,
    observed: null,
    unconfirmed: 'Enter was pressed; look at the chat before retrying.',
  })
  await run('send', '나와의 채팅', '테스트', '--yes')
  expect(exitSpy).toHaveBeenCalledWith(2)
  expect(stderr.join('')).toContain('look at the chat before retrying')
})

it('list: rejects a non-numeric --limit before reading anything', async () => {
  await run('list', '드레스샵', '--limit', 'ten')
  expect(readSpy).not.toHaveBeenCalled()
  expect(exitSpy).toHaveBeenCalledWith(1)
  expect(stderr.join('')).toContain('invalid_option')
})

it('list: reads the chat with the given limit', async () => {
  await run('list', '드레스샵', '--limit', '5')
  expect(readSpy).toHaveBeenCalledWith('드레스샵', { limit: 5 })
  expect(exitSpy).toHaveBeenCalledWith(0)
})

it('list: reads up to 200 bubbles with a goal unless --limit says less', async () => {
  await run('list', '드레스샵', '--goal', '견적 금액')
  expect(readSpy).toHaveBeenLastCalledWith('드레스샵', { limit: 200, goal: '견적 금액' })
  await run('list', '드레스샵', '--goal', '견적 금액', '--limit', '30')
  expect(readSpy).toHaveBeenLastCalledWith('드레스샵', { limit: 30, goal: '견적 금액' })
})

it('list: reads 20 bubbles without a goal', async () => {
  await run('list', '드레스샵')
  expect(readSpy).toHaveBeenCalledWith('드레스샵', { limit: 20 })
})

it('list: refuses a goal that is empty or on several lines before reading anything', async () => {
  for (const goal of ['  ', 'a\nb']) {
    await run('list', '드레스샵', '--goal', goal)
  }
  expect(readSpy).not.toHaveBeenCalled()
  expect(stderr.join('')).toContain('invalid_option')
})

it('send: a chat argument is a chat name, even one that reads like the self chat', async () => {
  sendSpy.mockResolvedValue({ chat: 'me', text: '테스트', sent: true, observed: '테스트' })
  await run('send', 'me', '테스트', '--yes')
  expect(sendSpy).toHaveBeenCalledWith('me', '테스트')
})

for (const args of [['--self', 'me', '테스트'], ['테스트']]) {
  it(`send: refuses ${args.join(' ')} (a chat name and --self, or neither)`, async () => {
    await run('send', ...args, '--yes')
    expect(sendSpy).not.toHaveBeenCalled()
    expect(stderr.join('')).toContain('invalid_option')
  })
}

it('send-file: refuses without --yes and never touches the client', async () => {
  const fileSpy = spyOn(KakaoTalkDesktopClient.prototype, 'sendFile')
  await run('send-file', '--self', 'beach.png')
  expect(fileSpy).not.toHaveBeenCalled()
  expect(JSON.parse(stderr.join(''))).toMatchObject({ code: 'confirmation_required' })
})

it('send-file: reads the file and passes its name, bytes and caption; exits 2 when the caption is not sent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kd-file-'))
  try {
    const path = join(dir, 'beach.png')
    writeFileSync(path, 'png')
    const fileSpy = spyOn(KakaoTalkDesktopClient.prototype, 'sendFile').mockResolvedValue({
      chat: '드레스샵',
      file: 'beach.png',
      kind: 'photo',
      sent: true,
      observed: '[photo]',
      caption: { chat: '드레스샵', text: '사진', sent: false, observed: null, error: 'Last send was too recent.' },
    })
    await run('send-file', '드레스샵', path, '--caption', '사진', '--yes')
    expect(fileSpy).toHaveBeenCalledWith(
      '드레스샵',
      { name: 'beach.png', data: Buffer.from('png') },
      { caption: '사진' },
    )
    expect(stderr.join('')).toContain('Last send was too recent.')
    expect(exitSpy).toHaveBeenCalledWith(2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('send-file: a missing file is an invalid option, before the client is used', async () => {
  const fileSpy = spyOn(KakaoTalkDesktopClient.prototype, 'sendFile')
  await run('send-file', '--self', '/nonexistent/beach.png', '--yes')
  expect(fileSpy).not.toHaveBeenCalled()
  expect(stderr.join('')).toContain('invalid_option')
})

it('list: --self reads your own chat', async () => {
  await run('list', '--self')
  expect(readSpy).toHaveBeenCalledWith(SELF_CHAT, { limit: 20 })
})
