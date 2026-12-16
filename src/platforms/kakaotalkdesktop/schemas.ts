import { z } from 'zod'

import type { KakaoDesktopFrame } from './types'

/** Result schemas the chat tasks share: message bubbles, the message box, and screen points. */

export const messageSchema = {
  type: 'object',
  properties: {
    sender: {
      type: 'string',
      description:
        "\"me\" for every bubble on the right side of the chat window: those are the account's own messages, usually yellow, with no name or profile picture next to them. Never write the chat's or a friend's name for a right-side bubble. For a bubble on the left, the sender name shown above it.",
    },
    text: {
      type: 'string',
      description:
        'Bubble text exactly as shown. For photos, files or cards, a short [photo]/[file]/[card: title] description.',
    },
    time: { type: ['string', 'null'] },
  },
  required: ['sender', 'text', 'time'],
  additionalProperties: false,
}

export const messageParser = z.object({ sender: z.string(), text: z.string(), time: z.string().nullable() })

/** A bubble of a chat read: the one `messageSchema` describes, and whether it is taller than the chat window. */
export const readMessageSchema = {
  ...messageSchema,
  properties: {
    ...messageSchema.properties,
    truncated: {
      type: 'boolean',
      description:
        'true when the bubble is taller than the chat window, so it cannot be seen whole and `text` is only the part that fits; otherwise false.',
    },
  },
  required: [...messageSchema.required, 'truncated'],
}

export const readMessageParser = messageParser.extend({ truncated: z.boolean().optional() })

/** Bubbles read before and after a send, to tell a new bubble from an old identical one. */
export const RECENT_BUBBLES = 3

export const composerSchema = {
  recent: {
    type: 'array',
    items: messageSchema,
    description: `The last ${RECENT_BUBBLES} message bubbles in the chat, oldest first (fewer if the chat has fewer). Only bubbles: leave out centered notices such as a date line or an invitation notice.`,
  },
  input_empty: { type: 'boolean', description: 'Whether the message input box is empty.' },
}

export const composerParser = z.object({ recent: z.array(messageParser), input_empty: z.boolean() })

/** A strict JSON Schema object: every property required, nothing else allowed. */
export function objectOf(properties: Record<string, unknown>) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
}

export const pointSchema = { type: 'array', items: { type: 'integer' }, description: '[x, y] in screenshot pixels' }
export const pointParser = z.array(z.number()).length(2)

/** What the send path needs from a reading of a chat window, with the frame its point refers to. */
export type ComposerView = z.infer<typeof composerParser> & {
  input_box: readonly number[]
  frame: KakaoDesktopFrame
}
