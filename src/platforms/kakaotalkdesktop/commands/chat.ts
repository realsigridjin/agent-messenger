import { Command } from 'commander'

import { handleError } from '@/shared/utils/error-handler'
import { formatOutput } from '@/shared/utils/output'
import { warn } from '@/shared/utils/stderr'

import { channelActions, type ChannelAction } from '../channel'
import { KakaoDesktopError } from '../types'
import { createClient, parsePositiveInt, withUsage, type CommonOptions } from './shared'

async function listAction(
  options: CommonOptions & { limit?: string; unread?: boolean; query?: string },
): Promise<void> {
  try {
    const limit = parsePositiveInt(options.limit, 20, '--limit')
    if (options.query !== undefined && options.unread) {
      throw new KakaoDesktopError('--query and --unread cannot be combined.', 'invalid_option')
    }
    const client = createClient(options)
    const chats =
      options.query !== undefined
        ? await client.listChats(limit, options.query)
        : options.unread
          ? await client.unreadChats(limit)
          : await client.listChats(limit)
    console.log(formatOutput(withUsage(client, chats, options.verbose), options.pretty))
    process.exit(0)
  } catch (error) {
    handleError(error as Error)
  }
}

async function channelAction(
  action: ChannelAction,
  name: string,
  options: CommonOptions & { identity?: string; searchId?: string; yes?: boolean },
) {
  try {
    if (!channelActions.includes(action)) throw new KakaoDesktopError('Choose inspect, add, or open.', 'invalid_option')
    if (action === 'add' && !options.yes) {
      throw new KakaoDesktopError(
        'Adding a Channel changes the account. Check its identity and pass --yes.',
        'confirmation_required',
      )
    }
    const client = createClient(options)
    const result = await client.channel(action, name, options.identity, options.searchId)
    console.log(formatOutput(withUsage(client, result, options.verbose), options.pretty))
    if (result.state === 'unconfirmed') process.exit(2)
  } catch (error) {
    handleError(error as Error)
  }
}

async function exploreAction(goal: string, options: CommonOptions & { menu?: boolean }): Promise<void> {
  try {
    const client = createClient(options)
    console.log(
      formatOutput(withUsage(client, await client.explore(goal, options.menu), options.verbose), options.pretty),
    )
  } catch (error) {
    handleError(error as Error)
  }
}

async function createAction(
  options: CommonOptions & { member: string[]; text?: string; dryRun?: boolean; yes?: boolean },
): Promise<void> {
  try {
    const dryRun = options.dryRun === true
    if (!dryRun && options.text === undefined) {
      throw new KakaoDesktopError(
        '--text is required: the group chat is created only when its first message is sent. Use --dry-run to check the members without creating anything.',
        'invalid_option',
      )
    }
    if (!dryRun && !options.yes) {
      throw new KakaoDesktopError(
        'Creating a group chat posts its first message from a real KakaoTalk account. Re-run with --yes after checking the members and text.',
        'confirmation_required',
      )
    }
    const client = createClient(options)
    const result = await client.createGroupChat(options.member, options.text ?? '', { dryRun })
    console.log(formatOutput(withUsage(client, result, options.verbose), options.pretty))
    if (result.unconfirmed) warn(result.unconfirmed)
    process.exit(result.sent || result.dry_run ? 0 : 2)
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

export const chatCommand = new Command('chat')
  .description('Chats on the KakaoTalk desktop app')
  .addCommand(
    common(
      new Command('channel')
        .description('Inspect a Channel, add a verified business, or open its chat without sending')
        .argument('<action>', 'inspect, add, or open')
        .argument('<name>', 'exact Channel name')
        .option('--search-id <id>', 'exact published Channel search ID, with --identity')
        .option('--identity <details>', 'public business details to verify on screen, required for add')
        .option('--yes', 'confirm the account owner requested this Channel addition'),
    ).action(channelAction),
  )
  .addCommand(
    common(
      new Command('explore')
        .description('Inspect the desktop UI without sending or changing account settings')
        .option('--menu', 'Open and inspect one verified navigation menu without choosing an item')
        .argument('<goal>'),
    ).action(exploreAction),
  )
  .addCommand(
    common(
      new Command('list')
        .description('List chats from the Chats tab (read-only; nothing is marked read)')
        .option('--limit <n>', 'max chats', '20')
        .option('--unread', 'only chats with an unread badge (not with --query)')
        .option('--query <text>', "rows the list's search shows for this text (finds chats far down the list)"),
    ).action(listAction),
  )
  .addCommand(
    common(
      new Command('create')
        .description(
          'Create a group chat with 2-10 friends and send its first message, which is what creates it (rate-limited; needs --yes)',
        )
        .option(
          '--member <name>',
          'friend to invite (repeat for each); a name with 님 or a given name works when it matches one friend',
          (name: string, all: string[]) => [...all, name],
          [] as string[],
        )
        .option('--text <text>', 'first message (required unless --dry-run)')
        .option('--dry-run', 'open the new chat window, check it and close it without typing: nothing is created')
        .option('--yes', 'confirm creating the chat and sending from the real account'),
    ).action(createAction),
  )
