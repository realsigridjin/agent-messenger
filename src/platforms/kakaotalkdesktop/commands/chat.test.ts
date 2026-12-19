import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test'

import { KakaoTalkDesktopClient } from '../client'
import { chatCommand } from './chat'

let exitSpy: ReturnType<typeof spyOn>
let groupSpy: ReturnType<typeof spyOn>
let stdout: string[]
let stderr: string[]

beforeEach(() => {
  stdout = []
  stderr = []
  exitSpy = spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  groupSpy = spyOn(KakaoTalkDesktopClient.prototype, 'createGroupChat')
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

function run(...args: string[]) {
  // Commander keeps option values between parses of the same command, --member's list included.
  for (const cmd of chatCommand.commands) {
    for (const o of cmd.options) cmd.setOptionValue(o.attributeName(), o.defaultValue)
  }
  return chatCommand.parseAsync(['node', 'chat', 'create', ...args])
}
const members = ['--member', '길동님', '--member', '김민지']
it('channel add cannot run without an explicit confirmation', async () => {
  const op = spyOn(KakaoTalkDesktopClient.prototype, 'channel')
  await chatCommand.parseAsync(['node', 'chat', 'channel', 'add', 'shop', '--identity', 'designer'])
  expect(JSON.parse(stderr.join(''))).toMatchObject({ code: 'confirmation_required' })
  expect(op).not.toHaveBeenCalled()
})
const made = { chat: '홍길동, 김민지', members: ['홍길동', '김민지'], requested: ['길동님', '김민지'], observed: null }

it('create: needs --text and --yes unless it is a dry run, and never touches the client without them', async () => {
  await run(...members, '--yes')
  expect(JSON.parse(stderr.join(''))).toMatchObject({ code: 'invalid_option' })
  stderr = []
  await run(...members, '--text', '안녕')
  expect(JSON.parse(stderr.join(''))).toMatchObject({ code: 'confirmation_required' })
  expect(groupSpy).not.toHaveBeenCalled()
  expect(exitSpy).toHaveBeenCalledWith(1)
})

it('create: a dry run needs neither and exits 0', async () => {
  groupSpy.mockResolvedValue({ ...made, dry_run: true, text: '', sent: false })
  await run(...members, '--dry-run')
  expect(groupSpy).toHaveBeenCalledWith(['길동님', '김민지'], '', { dryRun: true })
  expect(JSON.parse(stdout[0]!)).toMatchObject({ dry_run: true })
  expect(exitSpy).toHaveBeenCalledWith(0)
})

it('create: exits 0 when the first message was seen and 2 when it was not', async () => {
  groupSpy.mockResolvedValue({ ...made, dry_run: false, text: '안녕', sent: true, observed: '안녕' })
  await run(...members, '--text', '안녕', '--yes')
  expect(groupSpy).toHaveBeenCalledWith(['길동님', '김민지'], '안녕', { dryRun: false })
  expect(exitSpy).toHaveBeenLastCalledWith(0)
  groupSpy.mockResolvedValue({ ...made, dry_run: false, text: '안녕', sent: false, unconfirmed: 'look at the chat' })
  await run(...members, '--text', '안녕', '--yes')
  expect(exitSpy).toHaveBeenLastCalledWith(2)
  expect(stderr.join('')).toContain('look at the chat')
})
