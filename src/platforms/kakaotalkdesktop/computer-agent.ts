import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type Anthropic from '@anthropic-ai/sdk'
import type { z } from 'zod'

import {
  parseKeyCombo,
  type DesktopController,
  type DesktopWindow,
  type MouseButton,
  type ScrollDirection,
} from './controller'
import {
  crop,
  decodePng,
  encodePng,
  resize,
  scaleScreenshot,
  computeScale,
  toScreen,
  type RgbaImage,
  type ScaledScreenshot,
} from './image'
import { ActionPacer, realSleep, type Sleep } from './pacing'
import { savePhotoFromViewer, type SavedPhoto } from './photo-save'
import { KakaoDesktopError, type KakaoDesktopRunResult, type KakaoDesktopUsage, type StepLimitDetails } from './types'

/**
 * A small computer-use loop on the Messages API with the
 * `computer_toolset_20260801` toolset (GA, no beta header).
 *
 * Each task is one short loop: the model sees the screen, acts through the
 * toolset members, and ends by calling a task-specific `finish` tool whose
 * input is the structured result. The default model is Claude Haiku 5.5: the
 * screens are simple and the loop is cheap enough to poll.
 */

export const DEFAULT_MODEL = 'claude-haiku-5-5'
export const DEFAULT_MAX_STEPS = 20
/** How many of the last actions a `step_limit` error names. */
const RECENT_ACTIONS = 8

/** The slice of the SDK client the loop uses, so tests can pass a fake. */
export interface MessagesClient {
  messages: {
    create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>
  }
}

export interface AgentTask<T> {
  /** What to do, in plain words. */
  instruction: string
  /** JSON Schema of `result` in the finish tool (strict-compatible). */
  resultSchema: Record<string, unknown>
  /** Validates and types the model's `result`. */
  resultParser: z.ZodType<T>
  /**
   * Read-only tasks cannot post or change anything, whatever the model does: clicks go
   * only to the regions of a window that a read needs (see `readOnlyClick`), typing and
   * editing keys reach only the main window's search field right after a click on it,
   * only navigation keys work, and right-click, drag and modifiers are refused.
   */
  readOnly: boolean
  observeOnly?: boolean
  /**
   * Read-only tasks only: also allow clicks below the title bar of windows that
   * opened during this task, such as the profile card the self-chat route opens,
   * except on the bottom-row toolbar and Send button and the header buttons a chat
   * window has there. Windows that were already open, like a chat window that may
   * hold a draft, stay refused.
   */
  clickNewWindows?: boolean
  /**
   * Read-only tasks only: the id of one window, such as the friend picker of a new group chat,
   * whose controls the task may use. Clicks below its title bar are allowed except on its bottom
   * row, where its confirm and cancel buttons are (the caller presses those itself, after checking
   * what the task reports), and typing and editing keys reach it right after a click in it while
   * it has focus. Enter stays refused.
   */
  editWindow?: string
  /**
   * Gives the task the save_photo tool, which keeps at most this many photos (`KakaoDesktopRunResult.photos`), each
   * the file KakaoTalk saves from its photo viewer (see `savePhotoFromViewer`). The model only names a region; the
   * code's own inputs never reach a message box, so read-only tasks may use it.
   */
  savePhotos?: number
  /**
   * Raises the step limit for this task when the agent's default is smaller (e.g. saving up to 20 photos one by one).
   */
  maxSteps?: number
  /**
   * For a task whose answer is still worth having when incomplete, such as a chat read that got only as far up as it could:
   * a finish with `success: false` whose result this accepts is returned (`KakaoDesktopRunResult.succeeded` false)
   * instead of thrown as `task_failed`, and the model is told on its last step to finish with what it has instead of
   * running out of steps with nothing to show. A result it rejects, such as an empty one, still fails the task.
   */
  partial?: (result: T) => boolean
}

/** A task's save_photo budget and the directory its files pass through. */
interface PhotoJob {
  max: number
  dir: string
}

interface InputPolicy {
  readOnly: boolean
  /** Windows visible when the task started; null when new windows get no exception. */
  openedBefore: ReadonlySet<string> | null
  /** The window `AgentTask.editWindow` names, or null. */
  editWindow: string | null
  /**
   * Where the last click of a read-only task let typing go: the main window's search field row or
   * the edit window. Cleared by a key that can move focus (Tab, Up, Down, paging, Escape).
   */
  typingIn: 'search' | 'edit' | null
}

export interface ComputerAgentOptions {
  model?: string
  maxSteps?: number
  effort?: 'low' | 'medium' | 'high'
  maxLongEdge?: number
  pacer?: ActionPacer
  sleep?: Sleep
  /** Called for every executed action, for logs and audits. */
  onAction?: (name: string, input: unknown) => void
  /**
   * Sent as the first system block, before the agent's own prompt. Claude Code
   * subscription OAuth tokens are only served when the request identifies as
   * Claude Code (see `resolveAnthropicAuth`).
   */
  systemPrefix?: string
}

const SYSTEM_PROMPT = `You operate the official KakaoTalk desktop app (Windows build under Wine) on a Linux display, on behalf of the account owner.
- Work like a careful person: look, then act. Prefer a few deliberate actions per turn and end the turn with a screenshot when you need to see the result.
- Coordinates are pixels of the latest full screenshot.
- KakaoTalk layout: the left rail switches between Friends, Chats and More. The chat list shows chat name, last message, time and an unread badge. Double-click a chat row to open it in its own window. A chat window has the message history above and the message input box at the bottom.
- Use the search field (magnifier icon at the top of the list) to find a chat by name. Close any popups or ads with their X button, but never close or minimize the main KakaoTalk window itself.
- Never send, delete, block, report, add friends or change settings unless the task says so. Never type into the message input box unless the task says so.
- In read-only tasks, clicks inside a chat window are refused except on its title bar, and typing only works in the main window's search field right after you click inside the field itself (not the magnifier icon above it), or in the one window a task names right after you click in it, until a key such as Tab or Down moves focus. Clicks on the main window's title bar, its right edge (except the search field's clear button) and the bottom of its left rail are refused too. Scroll a chat with the mouse wheel and close it with Escape or its X button. Right-click, drag, held keys and modifier keys are refused.
- Escape is refused while the main window is in front: there it hides KakaoTalk. Close popups and clear the search field with their X buttons.
- When you have the answer, call the finish tool once. If the task cannot be done (not logged in, chat not found, a dialog you do not understand), call finish with success=false and say why in note.`

/** Added to the request of the last step of a task that accepts a partial answer. */
const LAST_STEP_NOTE =
  'This is your last step: call finish now with what you have so far, with success false if it is incomplete. Do not act again.'

const FINISH_TOOL_NAME = 'finish'
const PHOTO_TOOL_NAME = 'save_photo'

/** Title of the main KakaoTalk window (tabs, chat list, search) in Korean and English builds. */
const MAIN_WINDOW_TITLES = new Set(['카카오톡', 'KakaoTalk'])
/** Dialogs can carry the main window's title; the main window is at least this tall. */
const MAIN_WINDOW_MIN_HEIGHT_PX = 400

/*
 * Read-only click regions, in pixels from the edges of a window's frame. Under Wine the X
 * server sees KakaoTalk's windows but none of the controls it draws inside them, so a click
 * is placed by where it lands in its window, after KakaoTalk's layout. The sizes are KakaoTalk's
 * own at 100%; every use goes through `px`, because the app draws all of them larger at a higher DPI.
 */
const px = (win: DesktopWindow, size: number) => size * (win.uiScale ?? 1)
/** Height of a window's title bar, where its close button is. */
const TITLE_BAR_PX = 40
/** Main window: the left rail with the Friends and Chats tabs. */
const RAIL_PX = 72
/** Main window: the foot of the left rail, with the notification switch and settings. */
const RAIL_FOOT_PX = 180
/**
 * Main window: the search field row, below the header with the list title, the magnifier and the
 * add-friend and new-chat buttons (header y 45-70, search row y 86-121 from the frame's top). Only a
 * click in this row counts as focusing the search field.
 */
const SEARCH_ROW_TOP_PX = 85
const SEARCH_ROW_BOTTOM_PX = 125
/**
 * Main window: its right edge, with the header buttons above the search row and the chat rows'
 * buttons below it. Only the search field's clear button, in the search row, may be clicked there.
 */
const RIGHT_EDGE_PX = 44
/** Chat window: the bottom row, with the toolbar (emoticons, files) on the left and Send on the right. */
const BOTTOM_ROW_PX = 48
const TOOLBAR_PX = 220
const SEND_BUTTON_PX = 120
/** Edit window (the friend picker): the strip under its list, with the confirm and cancel buttons. */
const EDIT_WINDOW_FOOT_PX = 78
/** Chat window: the header under the title bar, with the call and menu buttons at its right end. */
const HEADER_PX = 110
const HEADER_BUTTONS_PX = 160
/** Chat window: the message box with its toolbar and Send button, above the bottom edge. */
const COMPOSER_PX = 125
/** Most bytes the photos of one task may hold, so the reply that carries them stays far below the pod's memory. */
export const MAX_PHOTO_BYTES = 100 * 1024 * 1024

/** Keys a read-only task may press in any window. */
const NAVIGATION_KEYS = new Set(['Escape', 'Tab', 'Up', 'Down', 'Left', 'Right', 'Page_Up', 'Page_Down', 'Home', 'End'])
/** Keys a read-only task may press only in the main window, to edit its search field. */
const SEARCH_EDIT_KEYS = new Set(['BackSpace', 'Delete'])
/** Navigation keys that move the caret inside a text field, not focus out of it. */
const CARET_KEYS = new Set(['Left', 'Right', 'Home', 'End'])
/** Actions a read-only task never needs; they open menus, drop files or hold modifiers. */
const READ_ONLY_REFUSED = new Set([
  'right_click',
  'middle_click',
  'left_click_drag',
  'left_mouse_down',
  'left_mouse_up',
  'hold_key',
])

export function isMainWindow(win: DesktopWindow): boolean {
  return MAIN_WINDOW_TITLES.has(win.name.trim()) && win.height >= px(win, MAIN_WINDOW_MIN_HEIGHT_PX)
}

export function onTitleBar(win: DesktopWindow, x: number, y: number): boolean {
  return x >= win.x && x < win.x + win.width && y >= win.y && y < win.y + px(win, TITLE_BAR_PX)
}

export function onMainToolbar(win: DesktopWindow, x: number, y: number): boolean {
  return (
    isMainWindow(win) &&
    x >= win.x + px(win, RAIL_PX) &&
    x < win.x + win.width &&
    y >= win.y + px(win, TITLE_BAR_PX) &&
    y < win.y + px(win, SEARCH_ROW_TOP_PX)
  )
}

function refused(reason: string): KakaoDesktopError {
  return new KakaoDesktopError(`Refused in a read-only task: ${reason}.`, 'action_failed')
}

export class ComputerAgent {
  /** Tokens and steps of every task this agent ran, failed ones included; added to as tasks end. */
  readonly usage: KakaoDesktopUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    steps: 0,
    actions: 0,
  }
  private readonly model: string
  private readonly maxSteps: number
  private readonly effort: 'low' | 'medium' | 'high'
  private readonly maxLongEdge: number | undefined
  private readonly pacer: ActionPacer
  private readonly sleep: Sleep

  constructor(
    private readonly client: MessagesClient,
    private readonly desktop: DesktopController,
    private readonly opts: ComputerAgentOptions = {},
  ) {
    this.model = opts.model ?? DEFAULT_MODEL
    this.maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS
    this.effort = opts.effort ?? 'low'
    this.maxLongEdge = opts.maxLongEdge
    this.pacer = opts.pacer ?? new ActionPacer()
    this.sleep = opts.sleep ?? realSleep
  }

  private async capture(): Promise<ScaledScreenshot> {
    return scaleScreenshot(await this.desktop.screenshot(), this.maxLongEdge)
  }

  /** `region` [x0, y0, x1, y1] in pixels of the model's screenshot, cut from a fresh full-resolution capture. */
  private async cropRegion(action: string, region: unknown, scale: number): Promise<RgbaImage> {
    const [x0, y0, x1, y1] = regionOf(action, region)
    const full = decodePng(await this.desktop.screenshot())
    return crop(full, x0 / scale, y0 / scale, x1 / scale, y1 / scale)
  }

  /** A PNG of `part` small enough to show the model. */
  private forModel(part: RgbaImage): Buffer {
    const zs = computeScale(part.width, part.height, this.maxLongEdge)
    return encodePng(
      zs === 1
        ? part
        : resize(part, Math.max(1, Math.round(part.width * zs)), Math.max(1, Math.round(part.height * zs))),
    )
  }

  /**
   * save_photo: the middle of the region must lie in the message history of a chat window (below its header,
   * above its message box); the photo there is saved through the app's viewer, and the model sees the viewer.
   */
  private async savePhoto(
    call: Anthropic.ToolUseBlock,
    shot: ScaledScreenshot,
    saved: SavedPhoto[],
    { max, dir }: PhotoJob,
  ): Promise<{ kind: 'photo'; text: string; png: Buffer }> {
    const input = (call.input ?? {}) as Record<string, unknown>
    this.opts.onAction?.(call.name, input)
    if (saved.length >= max) {
      throw new KakaoDesktopError(`save_photo keeps at most ${max} photos in this task.`, 'action_failed')
    }
    if (saved.reduce((n, p) => n + p.data.length, 0) >= MAX_PHOTO_BYTES) {
      throw new KakaoDesktopError(
        `save_photo keeps at most ${MAX_PHOTO_BYTES / 2 ** 20} MiB of photos in this task; report the ones saved.`,
        'action_failed',
      )
    }
    const [x0, y0, x1, y1] = regionOf(call.name, input.region)
    const at = toScreen([(x0 + x1) / 2, (y0 + y1) / 2], shot.scale, {
      width: shot.screenWidth,
      height: shot.screenHeight,
    })
    const chat = await this.desktop.windowAt(at[0], at[1])
    if (
      chat === null ||
      isMainWindow(chat) ||
      at[1] - chat.y < px(chat, HEADER_PX) ||
      chat.y + chat.height - at[1] < px(chat, COMPOSER_PX)
    ) {
      throw new KakaoDesktopError(
        'save_photo: the middle of that region is not in the message history of a chat window.',
        'action_failed',
      )
    }
    const { photo, shown } = await savePhotoFromViewer(
      {
        desktop: this.desktop,
        sleep: this.sleep,
        beforeAction: () => this.pacer.beforeAction(),
        dir,
        name: `${saved.length + 1}`,
        screen: { width: shot.screenWidth, height: shot.screenHeight },
      },
      at,
    )
    saved.push(photo)
    return {
      kind: 'photo',
      text: `Saved as photo ${saved.length}: the app's own ${photo.ext} file (${Math.ceil(photo.data.length / 1024)} KB). The viewer showed it as:`,
      png: this.forModel(shown),
    }
  }

  async run<T>(task: AgentTask<T>): Promise<KakaoDesktopRunResult<T>> {
    const usage: KakaoDesktopUsage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      steps: 0,
      actions: 0,
    }
    // Saved photos pass through this directory in the container's own /tmp and are deleted as they are read.
    const photoJob =
      task.savePhotos === undefined ? null : { max: task.savePhotos, dir: mkdtempSync(join(tmpdir(), 'kakao-photos-')) }
    try {
      return await this.runTask(task, usage, photoJob)
    } finally {
      if (photoJob !== null) rmSync(photoJob.dir, { recursive: true, force: true })
      // A task that failed still used these tokens.
      for (const k of Object.keys(usage) as (keyof KakaoDesktopUsage)[]) this.usage[k] += usage[k]
    }
  }

  private async runTask<T>(
    task: AgentTask<T>,
    usage: KakaoDesktopUsage,
    photoJob: PhotoJob | null,
  ): Promise<KakaoDesktopRunResult<T>> {
    const policy: InputPolicy = {
      readOnly: task.readOnly,
      openedBefore: task.readOnly && task.clickNewWindows ? new Set(await this.desktop.visibleWindowIds()) : null,
      editWindow: task.readOnly ? (task.editWindow ?? null) : null,
      typingIn: null,
    }
    let shot = await this.capture()

    const finishTool: Anthropic.Tool = {
      name: FINISH_TOOL_NAME,
      description: 'Call once when the task is done or cannot be done. `result` carries the answer.',
      strict: true,
      input_schema: {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          note: { type: 'string', description: 'Short reason, especially when success is false.' },
          result: task.resultSchema,
        },
        required: ['success', 'note', 'result'],
        additionalProperties: false,
      },
    }

    const photoTool: Anthropic.Tool = {
      name: PHOTO_TOOL_NAME,
      description:
        "Saves the one picture inside region [x0, y0, x1, y1] (pixels of the latest full screenshot) of a chat window: it opens the picture in KakaoTalk's photo viewer, saves the app's own file of it, closes the viewer and shows you the picture as the viewer showed it. Returns the photo number to give in finish. It types nothing into the chat and sends nothing.",
      strict: true,
      input_schema: {
        type: 'object',
        properties: { region: { type: 'array', items: { type: 'integer' } } },
        required: ['region'],
        additionalProperties: false,
      },
    }
    const photos: SavedPhoto[] = []

    const tools: Anthropic.ToolUnion[] = task.observeOnly
      ? [finishTool]
      : [
          { type: 'computer_toolset_20260801', cache_control: { type: 'ephemeral' } },
          finishTool,
          ...(photoJob === null ? [] : [photoTool]),
        ]

    const messages: Anthropic.MessageParam[] = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Task: ${task.instruction}\n\nThe current screen is attached (${shot.width}x${shot.height}).`,
          },
          imageBlock(shot.png),
        ],
      },
    ]

    const maxSteps = Math.max(this.maxSteps, task.maxSteps ?? 0)
    let nudges = 0
    const recent: string[] = []
    while (usage.steps < maxSteps) {
      usage.steps++
      if (task.partial && usage.steps === maxSteps) {
        const last = messages[messages.length - 1]!
        ;(last.content as Anthropic.ContentBlockParam[]).push({ type: 'text', text: LAST_STEP_NOTE })
      }
      const response = await this.client.messages.create({
        model: this.model,
        max_tokens: 8000,
        system: this.opts.systemPrefix
          ? [
              { type: 'text', text: this.opts.systemPrefix },
              { type: 'text', text: SYSTEM_PROMPT },
            ]
          : SYSTEM_PROMPT,
        tools,
        tool_choice: { type: 'auto' },
        output_config: { effort: this.effort },
        cache_control: { type: 'ephemeral' },
        messages,
      })
      usage.input_tokens += response.usage.input_tokens
      usage.output_tokens += response.usage.output_tokens
      usage.cache_read_input_tokens += response.usage.cache_read_input_tokens ?? 0

      if (response.stop_reason === 'refusal') {
        throw new KakaoDesktopError('The model declined this task.', 'model_refused')
      }
      // Pass every block back unchanged (thinking blocks included).
      messages.push({ role: 'assistant', content: response.content as Anthropic.ContentBlockParam[] })

      if (response.stop_reason === 'pause_turn') continue
      if (response.stop_reason === 'max_tokens') {
        throw new KakaoDesktopError('The model ran out of output tokens mid-turn.', 'model_error')
      }

      const calls = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')
      if (calls.length === 0) {
        if (++nudges > 2) throw new KakaoDesktopError('The model stopped without calling finish.', 'task_failed')
        messages.push({ role: 'user', content: [{ type: 'text', text: 'Continue the task, then call finish.' }] })
        continue
      }

      const results: Anthropic.ToolResultBlockParam[] = []
      let failed = false
      for (const call of calls) {
        if (call.name === FINISH_TOOL_NAME && !call.toolset_name) {
          // A finish next to actions would answer before the model saw their results.
          if (calls.length > 1) {
            results.push(
              errorResult(call, 'Not accepted: call finish alone, after you have seen the results of your actions.'),
            )
            continue
          }
          return {
            ...parseFinish(call.input, task),
            usage,
            frame: { scale: shot.scale, screenWidth: shot.screenWidth, screenHeight: shot.screenHeight },
            photos,
          }
        }
        if (task.observeOnly) {
          throw new KakaoDesktopError('A screen-only check cannot perform an action.', 'action_failed')
        }
        if (failed) {
          results.push(errorResult(call, 'Not executed: an earlier computer action in this turn failed.'))
          continue
        }
        recent.push(call.name)
        if (recent.length > RECENT_ACTIONS) recent.shift()
        try {
          const out =
            call.name === PHOTO_TOOL_NAME && !call.toolset_name && photoJob !== null
              ? await this.savePhoto(call, shot, photos, photoJob)
              : await this.execute(call, shot, policy)
          usage.actions++
          if (out.kind === 'photo') {
            results.push({
              type: 'tool_result',
              tool_use_id: call.id,
              content: [{ type: 'text', text: out.text }, imageBlock(out.png)],
            })
          } else if (out.kind === 'screenshot') {
            shot = out.shot
            results.push({
              type: 'tool_result',
              tool_use_id: call.id,
              toolset_name: 'computer',
              content: [imageBlock(shot.png)],
            })
          } else if (out.kind === 'image') {
            results.push({
              type: 'tool_result',
              tool_use_id: call.id,
              toolset_name: 'computer',
              content: [imageBlock(out.png)],
            })
          } else {
            results.push({
              type: 'tool_result',
              tool_use_id: call.id,
              toolset_name: call.toolset_name ?? undefined,
              content: [{ type: 'text', text: out.text }],
            })
          }
        } catch (err) {
          failed = true
          results.push(errorResult(call, (err as Error).message))
        }
      }
      messages.push({ role: 'user', content: results })
    }
    throw await this.stepLimitError(maxSteps, usage, recent)
  }

  /**
   * The error for a task that used its whole step budget: the budget, the steps and actions used, the last
   * actions and the windows on screen (a popup stuck over the chat would be listed), so the caller can tell a
   * budget that is too small from a loop or a covered screen. Window titles and action names only, no chat content.
   */
  private async stepLimitError(
    maxSteps: number,
    usage: KakaoDesktopUsage,
    recent: string[],
  ): Promise<KakaoDesktopError> {
    const windows: StepLimitDetails['windows'] = []
    try {
      for (const id of await this.desktop.visibleWindowIds()) {
        const win = await this.desktop.window(id)
        if (win) windows.push({ title: win.name, width: win.width, height: win.height })
      }
    } catch {
      // Diagnostics only: the step limit is the error to report, not a failure to list windows.
    }
    return new KakaoDesktopError(
      `No result after ${maxSteps} model steps (${usage.actions} actions, last: ${recent.join(', ') || 'none'}).`,
      'step_limit',
      {
        suggestion:
          'The task needed more steps than its budget: ask for fewer messages, or start the daemon with a higher --max-steps. A popup or dialog over the chat would be listed in details.windows.',
        details: {
          max_steps: maxSteps,
          steps: usage.steps,
          actions: usage.actions,
          recent_actions: [...recent],
          windows,
        },
      },
    )
  }

  private async execute(
    call: Anthropic.ToolUseBlock,
    shot: ScaledScreenshot,
    policy: InputPolicy,
  ): Promise<
    { kind: 'text'; text: string } | { kind: 'screenshot'; shot: ScaledScreenshot } | { kind: 'image'; png: Buffer }
  > {
    const { readOnly } = policy
    if (call.toolset_name !== 'computer') {
      throw new KakaoDesktopError(`Unknown tool ${call.name}.`, 'action_failed')
    }
    const input = (call.input ?? {}) as Record<string, unknown>
    const screen = { width: shot.screenWidth, height: shot.screenHeight }
    const pt = (v: unknown): [number, number] | undefined => {
      if (!Array.isArray(v) || v.length !== 2) return undefined
      return toScreen([Number(v[0]), Number(v[1])], shot.scale, screen)
    }
    const text = typeof input.text === 'string' ? input.text : undefined
    this.opts.onAction?.(call.name, input)
    if (readOnly && READ_ONLY_REFUSED.has(call.name)) throw refused(`${call.name} is not available`)

    switch (call.name) {
      case 'screenshot':
        return { kind: 'screenshot', shot: await this.capture() }
      case 'zoom':
        return { kind: 'image', png: this.forModel(await this.cropRegion('zoom', input.region, shot.scale)) }
      case 'left_click':
      case 'right_click':
      case 'middle_click':
      case 'double_click':
      case 'triple_click': {
        const button: MouseButton =
          call.name === 'right_click' ? 'right' : call.name === 'middle_click' ? 'middle' : 'left'
        const count = call.name === 'double_click' ? 2 : call.name === 'triple_click' ? 3 : 1
        const p = pt(input.coordinate)
        if (readOnly && text) throw refused('clicks with modifier keys are not available')
        const typingIn = readOnly ? await this.readOnlyClick(p ?? (await this.desktop.cursorPosition()), policy) : null
        await this.pacer.beforeAction()
        await this.desktop.click(p?.[0], p?.[1], button, count, text)
        policy.typingIn = typingIn
        return { kind: 'text', text: 'OK' }
      }
      case 'left_click_drag': {
        const from = pt(input.start_coordinate)
        const to = pt(input.coordinate)
        if (!from || !to)
          throw new KakaoDesktopError('left_click_drag needs start_coordinate and coordinate.', 'action_failed')
        await this.pacer.beforeAction()
        await this.desktop.drag(from, to, text)
        return { kind: 'text', text: 'OK' }
      }
      case 'mouse_move': {
        const p = pt(input.coordinate)
        if (!p) throw new KakaoDesktopError('mouse_move needs coordinate.', 'action_failed')
        await this.desktop.move(p[0], p[1])
        return { kind: 'text', text: 'OK' }
      }
      case 'left_mouse_down':
        await this.pacer.beforeAction()
        await this.desktop.mouseDown()
        return { kind: 'text', text: 'OK' }
      case 'left_mouse_up':
        await this.desktop.mouseUp()
        return { kind: 'text', text: 'OK' }
      case 'cursor_position': {
        const [x, y] = await this.desktop.cursorPosition()
        return { kind: 'text', text: `X=${Math.round(x * shot.scale)},Y=${Math.round(y * shot.scale)}` }
      }
      case 'scroll': {
        const dir = input.scroll_direction as ScrollDirection
        if (!['up', 'down', 'left', 'right'].includes(dir))
          throw new KakaoDesktopError('scroll needs scroll_direction.', 'action_failed')
        if (readOnly && text) throw refused('scrolling with modifier keys is not available')
        await this.pacer.beforeAction()
        await this.desktop.scroll(dir, Number(input.scroll_amount ?? 3), pt(input.coordinate), text)
        return { kind: 'text', text: 'OK' }
      }
      case 'type': {
        if (text === undefined) throw new KakaoDesktopError('type needs text.', 'action_failed')
        if (readOnly) {
          if (/[\r\n]/.test(text)) throw refused('newlines are not allowed')
          await this.assertTypingTarget(policy, 'typing')
        }
        await this.pacer.beforeAction()
        await this.desktop.typeText(text)
        return { kind: 'text', text: 'OK' }
      }
      case 'key':
      case 'hold_key': {
        if (text === undefined) throw new KakaoDesktopError(`${call.name} needs text.`, 'action_failed')
        const combo = parseKeyCombo(text)
        if (combo.key === 'Escape') await this.assertMainWindowNotFocused()
        if (readOnly) {
          const navigation = combo.modifiers.length === 0 && NAVIGATION_KEYS.has(combo.key)
          const searchEdit = combo.modifiers.length === 0 && SEARCH_EDIT_KEYS.has(combo.key)
          if (!navigation && !searchEdit) {
            throw refused(
              `${text} is not a navigation key (Return/Enter can send a message; double-click a search result or chat row instead)`,
            )
          }
          if (searchEdit) await this.assertTypingTarget(policy, text)
        }
        const keepsFocus =
          combo.modifiers.length === 0 && (SEARCH_EDIT_KEYS.has(combo.key) || CARET_KEYS.has(combo.key))
        if (!keepsFocus) policy.typingIn = null
        await this.pacer.beforeAction()
        if (call.name === 'key') await this.desktop.key(text, Number(input.repeat ?? 1))
        else await this.desktop.holdKey(text, Math.min(10, Number(input.duration ?? 1)))
        return { kind: 'text', text: 'OK' }
      }
      case 'wait':
        await this.sleep(Math.min(30, Math.max(0, Number(input.duration ?? 1))) * 1000)
        return { kind: 'text', text: 'OK' }
      default:
        throw new KakaoDesktopError(`Unsupported computer action ${call.name}.`, 'action_failed')
    }
  }

  /**
   * Where a read-only click may land, by the regions of its window (the *_PX constants):
   * the main window except its title bar, rail foot and right edge (the search row's clear
   * button aside); any window's title bar; and, in windows this task opened, everything but a
   * chat window's bottom-row toolbar and Send button and its header buttons. In the task's edit
   * window, everything below its title bar but its bottom row. A window it cannot identify or
   * measure is refused. Returns where typing may go after the click: the main window's search
   * field row, the edit window, or nowhere.
   */
  private async readOnlyClick(
    at: [number, number],
    { openedBefore, editWindow }: InputPolicy,
  ): Promise<InputPolicy['typingIn']> {
    const win = await this.desktop.windowAt(at[0], at[1])
    if (win === null) throw refused('the window under the pointer cannot be identified')
    if (![win.x, win.y, win.width, win.height].every(Number.isFinite) || win.width <= 0 || win.height <= 0) {
      throw refused(`the size of "${win.name}" is unknown`)
    }
    const fromLeft = at[0] - win.x
    const fromTop = at[1] - win.y
    const fromRight = win.x + win.width - at[0]
    const fromBottom = win.y + win.height - at[1]
    if (editWindow !== null && win.id === editWindow && !isMainWindow(win)) {
      if (fromTop < px(win, TITLE_BAR_PX)) return null
      if (fromBottom < px(win, EDIT_WINDOW_FOOT_PX)) {
        throw refused(
          `the bottom row of "${win.name}" holds its confirm and cancel buttons, which are not for this task`,
        )
      }
      return 'edit'
    }
    if (isMainWindow(win)) {
      if (fromTop < px(win, TITLE_BAR_PX))
        throw refused("the main window's title bar holds its close button, which hides KakaoTalk")
      if (fromLeft < px(win, RAIL_PX)) {
        if (fromBottom < px(win, RAIL_FOOT_PX))
          throw refused('the foot of the left rail holds the notification switch and settings')
        return null
      }
      const inSearchRow = fromTop >= px(win, SEARCH_ROW_TOP_PX) && fromTop < px(win, SEARCH_ROW_BOTTOM_PX)
      if (fromRight < px(win, RIGHT_EDGE_PX) && !inSearchRow) {
        throw refused(
          "the main window's right edge holds the add-friend and new-chat buttons and the chat rows' buttons",
        )
      }
      return inSearchRow ? 'search' : null
    }
    if (fromTop < px(win, TITLE_BAR_PX)) return null
    if (openedBefore === null || openedBefore.has(win.id)) {
      throw refused(
        `the click lands inside "${win.name}" below its title bar, where its message box and Send button are`,
      )
    }
    if (
      fromBottom < px(win, BOTTOM_ROW_PX) &&
      (fromLeft < px(win, TOOLBAR_PX) || fromRight < px(win, SEND_BUTTON_PX))
    ) {
      throw refused(
        `the click lands on the bottom row of "${win.name}", where a chat window's toolbar and Send button are`,
      )
    }
    if (fromTop < px(win, HEADER_PX) && fromRight < px(win, HEADER_BUTTONS_PX)) {
      throw refused(`the click lands on the header buttons of "${win.name}", where a chat window's call and menu are`)
    }
    return null
  }

  /**
   * Escape in the main window hides it: KakaoTalk keeps running in the tray, which this display
   * does not have, and every later task would see an empty screen. Escape therefore needs
   * another window to have focus, and is refused when the focused window is unknown.
   */
  private async assertMainWindowNotFocused(): Promise<void> {
    const win = await this.desktop.activeWindow()
    if (win !== null && !isMainWindow(win)) return
    throw new KakaoDesktopError(
      `Escape is refused while ${win ? 'the main KakaoTalk window' : 'an unknown window'} has focus: in the main window it hides the window. Use the X button of the popup or field instead.`,
      'action_failed',
    )
  }

  /**
   * Typing and editing keys go only to the main window's search field, or to the task's edit
   * window, right after a click there and while that window has focus.
   */
  private async assertTypingTarget(policy: InputPolicy, what: string): Promise<void> {
    const field = policy.editWindow === null ? "the main window's search field" : 'the field this task names'
    if (policy.typingIn === null) throw refused(`${what} only goes to ${field}: click it first`)
    const win = await this.desktop.activeWindow()
    if (win !== null && (policy.typingIn === 'search' ? isMainWindow(win) : win.id === policy.editWindow)) return
    throw refused(`${what} only goes to ${field}, but the focused window is ${win ? `"${win.name}"` : 'unknown'}`)
  }
}

/** `region` [x0, y0, x1, y1] as four finite numbers. */
function regionOf(action: string, region: unknown): [number, number, number, number] {
  const r = Array.isArray(region) ? region.map(Number) : []
  if (r.length !== 4 || !r.every(Number.isFinite)) {
    throw new KakaoDesktopError(`${action} needs region [x0, y0, x1, y1].`, 'action_failed')
  }
  return [r[0]!, r[1]!, r[2]!, r[3]!]
}

function imageBlock(png: Buffer): Anthropic.ImageBlockParam {
  return { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } }
}

function errorResult(call: Anthropic.ToolUseBlock, message: string): Anthropic.ToolResultBlockParam {
  return {
    type: 'tool_result',
    tool_use_id: call.id,
    toolset_name: call.toolset_name ?? undefined,
    is_error: true,
    content: message,
  }
}

function parseFinish<T>(input: unknown, task: AgentTask<T>): { result: T; succeeded: boolean } {
  const raw = (input ?? {}) as { success?: unknown; note?: unknown; result?: unknown }
  const succeeded = raw.success === true
  const parsed = task.resultParser.safeParse(raw.result)
  if (!succeeded && !(parsed.success && task.partial?.(parsed.data))) {
    throw new KakaoDesktopError(
      `Task not completed: ${typeof raw.note === 'string' && raw.note ? raw.note : 'no reason given'}`,
      'task_failed',
    )
  }
  if (!parsed.success) {
    throw new KakaoDesktopError(`The model returned a malformed result: ${parsed.error.message}`, 'model_error')
  }
  return { result: parsed.data, succeeded }
}
