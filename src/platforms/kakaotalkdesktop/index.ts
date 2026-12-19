export { KakaoTalkDesktopClient, type ChannelTarget, type ChatTarget } from './client'
export type { ChannelAction, ChannelResult } from './channel'
export { sameChat } from './names'
export {
  ComputerAgent,
  DEFAULT_MODEL,
  type AgentTask,
  type ComputerAgentOptions,
  type MessagesClient,
} from './computer-agent'
export { X11Controller, type DesktopController } from './controller'
export { ActionPacer, SendLimiter, DEFAULT_PACING, type PacingOptions } from './pacing'
export { KakaoDesktopWatcher, DEFAULT_WATCH, type WatchEvent, type WatchOptions } from './watcher'
export * from './types'
