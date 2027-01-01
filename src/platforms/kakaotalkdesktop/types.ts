import type { SavedPhoto } from './photo-save'

export type KakaoDesktopErrorCode =
  | 'missing_binary'
  | 'display_unavailable'
  | 'screenshot_failed'
  | 'action_failed'
  | 'model_refused'
  | 'model_error'
  | 'step_limit'
  | 'task_failed'
  | 'not_found'
  | 'ambiguous'
  | 'rate_limited'
  | 'ledger_unreadable'
  | 'busy'
  | 'confirmation_required'
  | 'invalid_option'
  | 'kakao_desktop_error'

/**
 * What a task had done and what the screen held when it ran out of steps. Never chat content: action names,
 * counts and window titles only.
 */
export interface StepLimitDetails {
  max_steps: number
  steps: number
  actions: number
  /** Names of the last actions the model took, oldest first. */
  recent_actions: string[]
  /** Windows on the screen: a popup stuck over the chat shows up here. */
  windows: { title: string; width: number; height: number }[]
}

export class KakaoDesktopError extends Error {
  code: KakaoDesktopErrorCode
  suggestion?: string
  /** With `ambiguous`: every name the request could mean, exactly as KakaoTalk shows it. */
  candidates?: string[]
  /** With `rate_limited` from the model provider: when model calls are served again. */
  resetAt?: Date
  /** With `step_limit`: the budget, the steps used and the screen at the end. */
  details?: StepLimitDetails
  /** Set only by a stage which cannot have typed a draft or submitted anything. */
  beforeSubmission?: 'open_chat' | 'edit'

  constructor(
    message: string,
    code: KakaoDesktopErrorCode = 'kakao_desktop_error',
    extra?: { suggestion?: string; candidates?: string[]; resetAt?: Date; details?: StepLimitDetails },
  ) {
    super(message)
    this.name = 'KakaoDesktopError'
    this.code = code
    this.suggestion = extra?.suggestion
    this.candidates = extra?.candidates
    this.resetAt = extra?.resetAt
    this.details = extra?.details
  }

  toJSON(): {
    error: string
    code: KakaoDesktopErrorCode
    suggestion?: string
    candidates?: string[]
    resetAt?: string
    details?: StepLimitDetails
    delivery?: 'not_attempted'
    stage?: 'open_chat' | 'edit'
  } {
    return {
      error: this.message,
      code: this.code,
      ...(this.suggestion ? { suggestion: this.suggestion } : {}),
      ...(this.candidates ? { candidates: this.candidates } : {}),
      ...(this.resetAt ? { resetAt: this.resetAt.toISOString() } : {}),
      ...(this.details ? { details: this.details } : {}),
      ...(this.beforeSubmission ? { delivery: 'not_attempted' as const, stage: this.beforeSubmission } : {}),
    }
  }
}

/**
 * personal = 1:1, group = several people (member count shown), channel = KakaoTalk Channel (business),
 * self = 나와의 채팅. Open chats (오픈채팅) are not in the list: with 오픈채팅 목록 분리 on, the app keeps
 * them under their own 오픈채팅 tab, as the phone app does.
 */
export type KakaoDesktopChatKind = 'personal' | 'group' | 'channel' | 'self'

/** A chat row as read off the KakaoTalk chat list. */
export interface KakaoDesktopChat {
  name: string
  last_message: string | null
  time: string | null
  unread: number
  kind?: KakaoDesktopChatKind
}

/** A message bubble as read off an open chat window. */
export interface KakaoDesktopMessage {
  /** `me` for bubbles on the right (sent by this account), otherwise the sender name shown. */
  sender: string
  text: string
  time: string | null
  /** Only on a bubble taller than the chat window, which cannot be seen whole: `text` is the part that was visible. */
  truncated?: true
}

/** Why a read with a goal stopped, as the reading model reports it. */
export const READ_STOPS = ['goal_answered', 'start_of_chat', 'cap_reached', 'blocked'] as const
export type KakaoDesktopReadStop = (typeof READ_STOPS)[number]

/** The last messages of one chat, and the chat they came from. */
export interface KakaoDesktopChatRead {
  /** The chat that was read: the name it resolved to, or the profile name for your own chat. */
  chat: string
  /** The chat name as given; absent for your own chat. */
  requested?: string
  /**
   * False when the read could not get as far up as asked, such as a bubble taller than the chat window in the way
   * or too few steps: `messages` then holds the newest bubbles that were read, and older ones are missing.
   */
  complete: boolean
  /**
   * Only on a read with a goal: why the model stopped scrolling up. `complete` is true only for `goal_answered` and
   * `start_of_chat`; `cap_reached` and `blocked` leave older bubbles unread, so "not found" proves nothing.
   */
  stopped_because?: KakaoDesktopReadStop
  /** Only on a read with a goal: how many bubbles `messages` holds. */
  bubbles_read?: number
  messages: KakaoDesktopMessage[]
}

/** A photo of a chat, as KakaoTalk itself saves it from its photo viewer, and who sent it when. */
export interface KakaoDesktopPhoto {
  /** `me` for this account's photos, otherwise the sender name shown. */
  sender: string
  time: string | null
  /** The file's bytes, in the photo's own format. */
  data: Buffer
  /** Extension of that format, such as `png` or `jpg`. */
  ext: string
}

/** The last photos of one chat, oldest first, and the chat they came from. */
export interface KakaoDesktopChatPhotos {
  chat: string
  /** The chat name as given; absent for your own chat. */
  requested?: string
  photos: KakaoDesktopPhoto[]
}

export interface KakaoDesktopSendResult {
  /** The title of the chat window that got the message: the chat the name resolved to. */
  chat: string
  /** The chat name as given; absent for your own chat. */
  requested?: string
  text: string
  /** True only when a new bubble with the text was seen after Enter. */
  sent: boolean
  /**
   * The bubble confirming this send, even if the Channel already replied. Without confirmation,
   * this can be the account's previous bubble if it was last, or null.
   */
  observed: string | null
  /**
   * Set when `sent` is false. Enter was pressed, so the message may have been posted:
   * check the chat before retrying.
   */
  unconfirmed?: string
}

/** What editing a sent message did (see KakaoTalkDesktopClient.editMessage). */
export interface KakaoDesktopEditResult {
  /** The title of the chat window that holds the message. */
  chat: string
  /** The chat name as given; absent for your own chat. */
  requested?: string
  /** The whole message before and after, as read from KakaoTalk's edit field. */
  before: string
  text: string
  /** How many occurrences were replaced. */
  replaced: number
  /** True only when the changed bubble was seen afterwards. */
  edited: boolean
  observed: string | null
  /** Set when `edited` is false: the edit was submitted, so the message may be changed; look before retrying. */
  unconfirmed?: string
}

/** The bubble a sent file makes: `[photo]` for an image, `[file]` for a document (see schemas.ts). */
export type KakaoDesktopAttachmentKind = 'photo' | 'file'

/** The text sent after a file (see KakaoTalkDesktopClient.sendFile). */
export interface KakaoDesktopCaptionResult {
  chat: string
  text: string
  sent: boolean
  observed: string | null
  /** Enter was pressed but the bubble was not seen: the caption may be posted. */
  unconfirmed?: string
  /** The caption was not sent: why (a refused check, a send cap, or the file itself was not confirmed). */
  error?: string
}

export interface KakaoDesktopFileSendResult {
  /** The title of the chat window that got the file. */
  chat: string
  /** The chat name as given; absent for your own chat. */
  requested?: string
  /** The file name as sent. */
  file: string
  /** The bubble the file makes; an image may also show as a file bubble, which confirms it too. */
  kind: KakaoDesktopAttachmentKind
  /** True only when a new photo or file bubble was seen after the send button was clicked. */
  sent: boolean
  observed: string | null
  /** Set when `sent` is false: the send button was clicked, so the file may be posted; look before retrying. */
  unconfirmed?: string
  /** Present when a caption was asked for; it is sent only after the file is confirmed. */
  caption?: KakaoDesktopCaptionResult
}

/** What creating a group chat did (see KakaoTalkDesktopClient.createGroupChat). */
export interface KakaoDesktopGroupResult {
  /**
   * The new group's chat window title, which names its members until someone renames it; on a dry
   * run that cancelled the 그룹채팅방 정보 설정 dialog, the default name that dialog proposed.
   */
  chat: string
  /** The default group name the 그룹채팅방 정보 설정 dialog proposed, when the app showed that dialog. */
  default_name?: string
  /** The friends invited, by the names the picker showed. */
  members: string[]
  /** The member names as given. */
  requested: string[]
  /** True when the window was closed (or the dialog cancelled) before anything was typed, so no room was created. */
  dry_run: boolean
  text: string
  /** True only when the first message's bubble was seen after Enter; never on a dry run. */
  sent: boolean
  observed: string | null
  /** Set when Enter was pressed but the bubble was not seen: the group may exist; look before retrying. */
  unconfirmed?: string
}

export interface KakaoDesktopUsage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  steps: number
  actions: number
}

/** The screenshot frame the result's coordinates refer to. */
export interface KakaoDesktopFrame {
  scale: number
  screenWidth: number
  screenHeight: number
}

export interface KakaoDesktopRunResult<T> {
  result: T
  /** False when the model finished with `success: false` and the task accepted its result as partial (`AgentTask.partial`). */
  succeeded: boolean
  usage: KakaoDesktopUsage
  frame: KakaoDesktopFrame
  /** Photos the task saved with save_photo, in order: photo n is `photos[n - 1]`. Empty unless the task saves photos. */
  photos: SavedPhoto[]
}
