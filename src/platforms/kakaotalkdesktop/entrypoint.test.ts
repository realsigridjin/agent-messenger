import { afterEach, describe, expect, it } from 'bun:test'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ENTRYPOINT = join(import.meta.dir, '../../../docker/kakaotalk-desktop/entrypoint.sh')
const script = readFileSync(ENTRYPOINT, 'utf8')
const kakaoPid = /^kakao_pid\(\) \{.*\}$/m.exec(script)?.[0]

const children: ChildProcess[] = []

/** A process whose command line starts with `argv0` while its process name (comm) stays "sleep". */
async function runAs(argv0: string): Promise<number> {
  const child = spawn('sleep', ['30'], { argv0, stdio: 'ignore' })
  children.push(child)
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  return child.pid!
}

/** What the entrypoint's own kakao_pid prints, under the shell options the entrypoint sets. */
function findKakao(): string {
  const res = spawnSync('bash', ['-s'], { input: `set -euo pipefail\n${kakaoPid}\nkakao_pid\n`, encoding: 'utf8' })
  expect(res.status).toBe(0)
  return res.stdout.trim()
}

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
})

describe('kakaotalk-desktop entrypoint watchdog', () => {
  it('finds a running KakaoTalk whose process name is not KakaoTalk.exe', async () => {
    const pid = await runAs('/data/wine/drive_c/Program Files (x86)/Kakao/KakaoTalk/KakaoTalk.exe')
    expect(findKakao()).toBe(String(pid))
  })

  it('does not take the installer for KakaoTalk, and succeeds with no match', async () => {
    await runAs('/tmp/KakaoTalk_Setup.exe')
    expect(findKakao()).toBe('')
  })

  it('decides whether to start KakaoTalk from kakao_pid', () => {
    expect(script).toContain('pid="$(kakao_pid)"')
    expect(script).not.toMatch(/^[^#\n]*pgrep -x/m)
  })
})
