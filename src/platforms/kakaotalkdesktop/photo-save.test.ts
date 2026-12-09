import { expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { savePhotoFromViewer } from './photo-save'
import { MAIN_WINDOW, noSleep, solidPng, ViewerDesktop } from './test-helpers'

it('saves a group photo when its viewer and Save As modal are visible before their titles appear', async () => {
  const original = solidPng(2, 2, [20, 40, 60])
  const chat = { id: '2', name: 'Synthetic Group', x: 0, y: 0, width: 1200, height: 1080 }
  const seen = new Set<string>()
  const desktop = new (class extends ViewerDesktop {
    override async window(id: string) {
      const win = await super.window(id)
      if (win !== null && Number(id) >= 100 && !seen.has(id)) {
        seen.add(id)
        return { ...win, name: '' }
      }
      return win
    }
  })([original])
  desktop.windows = [chat, MAIN_WINDOW]
  desktop.active = [chat]
  desktop.viewerTitle = 'Synthetic Sender 2026-12-09'
  desktop.viewerX = -350
  const dir = mkdtempSync(join(tmpdir(), 'kakao-photo-fixture-'))
  try {
    const saved = await savePhotoFromViewer(
      { desktop, sleep: noSleep, beforeAction: noSleep, dir, name: '1', screen: { width: 1920, height: 1080 } },
      [600, 450],
    )
    expect(saved.photo).toEqual({ data: original, ext: 'png' })
    expect(desktop.windows).toEqual([chat, MAIN_WINDOW])
    expect(readdirSync(dir)).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('does not send keys or a path to a newly visible window that remains untitled', async () => {
  const chat = { id: '2', name: 'Synthetic Group', x: 0, y: 0, width: 1200, height: 1080 }
  const desktop = new ViewerDesktop([])
  desktop.windows = [chat, MAIN_WINDOW]
  desktop.active = [chat]
  desktop.viewerTitle = ''
  const dir = mkdtempSync(join(tmpdir(), 'kakao-photo-fixture-'))
  try {
    await expect(
      savePhotoFromViewer(
        { desktop, sleep: noSleep, beforeAction: noSleep, dir, name: '1', screen: { width: 1920, height: 1080 } },
        [600, 450],
      ),
    ).rejects.toMatchObject({ code: 'action_failed' })
    expect(desktop.calls.filter(({ op }) => op === 'typeText' || op === 'key')).toEqual([])
    expect(readdirSync(dir)).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
