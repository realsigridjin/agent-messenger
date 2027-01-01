import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

import { Command } from 'commander'

import { handleError } from '@/shared/utils/error-handler'
import { formatOutput } from '@/shared/utils/output'
import { warn } from '@/shared/utils/stderr'

import { GOAL_READ_CAP, SELF_CHAT, type ChatTarget } from '../client'
import { KakaoDesktopError } from '../types'
import { createClient, parseGoal, parsePositiveInt, withUsage, type CommonOptions } from './shared'

/** `--self` is your own chat (나와의 채팅); a chat argument is always a chat or friend name (see readChat). */
function targetOf(chat: string | undefined, { self, channel }: TargetOptions): ChatTarget {
  if (channel && self) throw new KakaoDesktopError('Choose --channel or --self.', 'invalid_option')
  if (channel && chat !== undefined) return { channel: chat }
  if (self === true && chat === undefined) return SELF_CHAT
  if (self !== true && chat !== undefined) return chat
  throw new KakaoDesktopError('Give either a chat name or --self.', 'invalid_option')
}

type TargetOptions = CommonOptions & { self?: boolean; channel?: boolean }

async function listAction(
  chat: string | undefined,
  options: TargetOptions & { limit?: string; goal?: string },
): Promise<void> {
  try {
    const target = targetOf(chat, options)
    const goal = parseGoal(options.goal)
    const limit = parsePositiveInt(options.limit, goal === undefined ? 20 : GOAL_READ_CAP, '--limit')
    const client = createClient(options)
    const read = await client.readChat(target, goal === undefined ? { limit } : { limit, goal })
    console.log(formatOutput(withUsage(client, read, options.verbose), options.pretty))
    process.exit(0)
  } catch (error) {
    handleError(error as Error)
  }
}

async function sendAction(
  first: string | undefined,
  second: string | undefined,
  options: TargetOptions & { yes?: boolean },
): Promise<void> {
  try {
    // With --self the only argument is the text.
    const [chat, text] = options.self === true && second === undefined ? [undefined, first] : [first, second]
    const target = targetOf(chat, options)
    if (text === undefined) throw new KakaoDesktopError('Message text is required.', 'invalid_option')
    if (!options.yes) {
      throw new KakaoDesktopError(
        'Sending posts from a real KakaoTalk account. Re-run with --yes after checking the chat name and text.',
        'confirmation_required',
      )
    }
    const client = createClient(options)
    const result = await client.sendMessage(target, text)
    console.log(formatOutput(withUsage(client, result, options.verbose), options.pretty))
    if (result.unconfirmed) warn(result.unconfirmed)
    process.exit(result.sent ? 0 : 2)
  } catch (error) {
    handleError(error as Error)
  }
}

async function editAction(
  chat: string | undefined,
  options: CommonOptions & { self?: boolean; find: string; replace: string; message?: string; yes?: boolean },
): Promise<void> {
  try {
    if ((chat === undefined) !== (options.self === true)) {
      throw new KakaoDesktopError('Give either a chat name or --self.', 'invalid_option')
    }
    if (!options.yes) {
      throw new KakaoDesktopError(
        'Editing changes a message for everyone in the chat. Re-run with --yes after checking the chat name and text.',
        'confirmation_required',
      )
    }
    const { find, replace, message } = options
    const client = createClient(options)
    const result = await client.editMessage(chat ?? SELF_CHAT, { find, replace, message })
    console.log(formatOutput(withUsage(client, result, options.verbose), options.pretty))
    if (result.unconfirmed) warn(result.unconfirmed)
    process.exit(result.edited ? 0 : 2)
  } catch (error) {
    handleError(error as Error)
  }
}

async function sendFileAction(
  first: string | undefined,
  second: string | undefined,
  options: TargetOptions & { yes?: boolean; caption?: string },
): Promise<void> {
  try {
    // With --self the only argument is the file.
    const [chat, path] = options.self === true && second === undefined ? [undefined, first] : [first, second]
    const target = targetOf(chat, options)
    if (path === undefined) throw new KakaoDesktopError('A file path is required.', 'invalid_option')
    if (!options.yes) {
      throw new KakaoDesktopError(
        'Sending posts from a real KakaoTalk account. Re-run with --yes after checking the chat name and file.',
        'confirmation_required',
      )
    }
    let data: Buffer
    try {
      data = readFileSync(path)
    } catch (error) {
      throw new KakaoDesktopError(`Cannot read ${path}: ${(error as Error).message}`, 'invalid_option')
    }
    const client = createClient(options)
    const result = await client.sendFile(target, { name: basename(path), data }, { caption: options.caption })
    console.log(formatOutput(withUsage(client, result, options.verbose), options.pretty))
    if (result.unconfirmed) warn(result.unconfirmed)
    const caption = result.caption
    if (caption && !caption.sent) warn(caption.unconfirmed ?? caption.error ?? 'The caption was not sent.')
    process.exit(result.sent && (caption?.sent ?? true) ? 0 : 2)
  } catch (error) {
    handleError(error as Error)
  }
}

const common = (cmd: Command) =>
  cmd
    .option('--display <display>', 'X display (default $KAKAOTALK_DESKTOP_DISPLAY or :99, never $DISPLAY)')
    .option('--model <model>', 'Claude model (default claude-haiku-5-5)')
    .option('--max-steps <n>', 'max model steps per task', '20')
    .option('--verbose', 'log actions and token usage to stderr')
    .option('--pretty', 'pretty-print JSON')

export const messageCommand = new Command('message')
  .description('Read and send messages through the KakaoTalk desktop app')
  .addCommand(
    common(
      new Command('list')
        .description('Read the last messages of a chat (opens it, so it is marked read): list <chat> or list --self')
        .argument('[chat]', 'chat name as shown in KakaoTalk, taken literally')
        .option('--self', 'your own chat (나와의 채팅) instead of a named chat')
        .option('--channel', 'require an exact KakaoTalk Channel with visible channel identity')
        .option('--limit <n>', 'max messages (default 20, or 200 with --goal)')
        .option(
          '--goal <text>',
          'what you need to know, on one line: the model reads up as far as that takes, up to --limit',
        ),
    ).action(listAction),
  )
  .addCommand(
    common(
      new Command('send')
        .description('Send one message (rate-limited; needs --yes): send <chat> <text> or send --self <text>')
        .argument('[chat]', 'chat name as shown in KakaoTalk, taken literally')
        .argument('[text]', 'message text')
        .option('--self', 'your own chat (나와의 채팅) instead of a named chat')
        .option('--channel', 'require an exact KakaoTalk Channel with visible channel identity')
        .option('--yes', 'confirm sending from the real account'),
    ).action(sendAction),
  )
  .addCommand(
    common(
      new Command('send-file')
        .description(
          'Send one image (png, jpg, gif, webp) or PDF, then an optional caption (rate-limited; needs --yes): send-file <chat> <path> or send-file --self <path>',
        )
        .argument('[chat]', 'chat name as shown in KakaoTalk, taken literally')
        .argument('[path]', 'file to send, at most 20 MiB')
        .option('--self', 'your own chat (나와의 채팅) instead of a named chat')
        .option('--channel', 'require an exact KakaoTalk Channel with visible channel identity')
        .option('--caption <text>', 'text sent as its own message after the file is confirmed')
        .option('--yes', 'confirm sending from the real account'),
    ).action(sendFileAction),
  )
  .addCommand(
    common(
      new Command('edit')
        .description('Replace text in one message you sent in the last 24 hours (rate-limited; needs --yes)')
        .argument('[chat]', 'chat name as shown in KakaoTalk')
        .option('--self', 'your own chat (나와의 채팅) instead of a named chat')
        .requiredOption('--find <text>', 'text to replace, exactly as in the message (every occurrence in it)')
        .requiredOption('--replace <text>', 'new text')
        .option('--message <text>', 'other text of the message, when --find alone is in several')
        .option('--yes', 'confirm editing from the real account'),
    ).action(editAction),
  )
