import { basename, extname } from 'node:path'

import { KakaoDesktopError, type KakaoDesktopAttachmentKind } from './types'

/** A file to send: its name as KakaoTalk shows it and its bytes. */
export interface KakaoDesktopAttachment {
  name: string
  data: Uint8Array
}

/** Files that may be sent, by extension, and the bubble each makes: images a photo, documents a file. */
const KINDS: Record<string, KakaoDesktopAttachmentKind> = {
  '.png': 'photo',
  '.jpg': 'photo',
  '.jpeg': 'photo',
  '.gif': 'photo',
  '.webp': 'photo',
  '.pdf': 'file',
}

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const MAX_NAME_LENGTH = 120

/**
 * Checks a file before anything touches the screen and says which bubble it makes. The name must
 * be a plain file name (it becomes the name of the temporary file KakaoTalk reads and shows), with
 * one of the allowed extensions; the file must not be empty or larger than MAX_ATTACHMENT_BYTES.
 */
export function checkAttachment(file: KakaoDesktopAttachment): KakaoDesktopAttachmentKind {
  const { name } = file
  if (
    !name.trim() ||
    name.length > MAX_NAME_LENGTH ||
    name !== basename(name) ||
    name.includes('\\') ||
    name.startsWith('.') ||
    // oxlint-disable-next-line no-control-regex -- control characters are what this rejects
    /[\u0000-\u001f\u007f]/.test(name)
  ) {
    throw new KakaoDesktopError(
      `The file name must be a plain name without a folder, 1-${MAX_NAME_LENGTH} characters.`,
      'invalid_option',
    )
  }
  const kind = KINDS[extname(name).toLowerCase()]
  if (kind === undefined) {
    throw new KakaoDesktopError(
      `Only ${Object.keys(KINDS).join(', ')} files can be sent, not "${name}".`,
      'invalid_option',
    )
  }
  if (file.data.length === 0) throw new KakaoDesktopError(`The file "${name}" is empty.`, 'invalid_option')
  if (file.data.length > MAX_ATTACHMENT_BYTES) {
    throw new KakaoDesktopError(
      `The file "${name}" is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB.`,
      'invalid_option',
    )
  }
  return kind
}
