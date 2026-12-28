import { describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'

import type Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'

import { ComputerAgent, type AgentTask } from './computer-agent'
import { ActionPacer } from './pacing'
import {
  FakeDesktop,
  MAIN_WINDOW,
  noSleep,
  reply,
  ScriptedClient,
  solidPng,
  toolUse,
  ViewerDesktop,
} from './test-helpers'
import { KakaoDesktopError } from './types'

const pacer = () => new ActionPacer({ minActionGapMs: 0, jitterMs: 0 }, noSleep)

const task = (readOnly = true): AgentTask<{ value: string }> => ({
  instruction: 'Read the value.',
  resultSchema: {
    type: 'object',
    properties: { value: { type: 'string' } },
    required: ['value'],
    additionalProperties: false,
  },
  resultParser: z.object({ value: z.string() }),
  readOnly,
})

function lastToolResults(req: Anthropic.MessageCreateParamsNonStreaming): Anthropic.ToolResultBlockParam[] {
  const last = req.messages[req.messages.length - 1]!
  return (last.content as Anthropic.ContentBlockParam[]).filter(
    (b): b is Anthropic.ToolResultBlockParam => b.type === 'tool_result',
  )
}

describe('ComputerAgent', () => {
  it('includes the selected model and effort in each computer-use turn', async () => {
    const client = new ScriptedClient([
      reply([toolUse('screenshot', {})]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    const agent = new ComputerAgent(client, new FakeDesktop(), {
      model: 'vision-model',
      effort: 'high',
      pacer: pacer(),
      sleep: noSleep,
    })
    await agent.run(task())
    expect(client.requests).toHaveLength(2)
    for (const req of client.requests) {
      expect(req.model).toBe('vision-model')
      expect(req.output_config).toEqual({ effort: 'high' })
    }
  })

  it('sends the toolset, a strict finish tool and the first screenshot', async () => {
    const client = new ScriptedClient([
      reply([toolUse('finish', { success: true, note: '', result: { value: 'x' } }, null)]),
    ])
    const agent = new ComputerAgent(client, new FakeDesktop(), { pacer: pacer(), sleep: noSleep })
    const out = await agent.run(task())
    expect(out.result).toEqual({ value: 'x' })
    const req = client.requests[0]!
    expect(req.model).toBe('claude-haiku-5-5')
    expect(req.tools![0]).toMatchObject({ type: 'computer_toolset_20260801' })
    expect(req.tools![1]).toMatchObject({ name: 'finish', strict: true })
    expect(req.tool_choice).toEqual({ type: 'auto' })
    const first = req.messages[0]!.content as Anthropic.ContentBlockParam[]
    expect(first.some((b) => b.type === 'image')).toBe(true)
    expect(out.frame).toEqual({ scale: 1280 / 1920, screenWidth: 1920, screenHeight: 1080 })
  })

  it('puts systemPrefix first as its own system block', async () => {
    const client = new ScriptedClient([
      reply([toolUse('finish', { success: true, note: '', result: { value: 'x' } }, null)]),
    ])
    const agent = new ComputerAgent(client, new FakeDesktop(), {
      pacer: pacer(),
      sleep: noSleep,
      systemPrefix: 'PREFIX',
    })
    await agent.run(task())
    const system = client.requests[0]!.system as Anthropic.TextBlockParam[]
    expect(system[0]).toEqual({ type: 'text', text: 'PREFIX' })
    expect(system).toHaveLength(2)
  })

  it('runs a batch in order, scales coordinates and echoes toolset_name on every result', async () => {
    const desktop = new FakeDesktop()
    const client = new ScriptedClient([
      reply([
        toolUse('left_click', { coordinate: [640, 60] }), // the search field
        toolUse('type', { text: '스냅' }),
        toolUse('screenshot', {}),
      ]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    const agent = new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep })
    await agent.run(task())
    const ops = desktop.calls.filter((c) => c.op !== 'screenshot')
    expect(ops[0]).toEqual({ op: 'click', args: [960, 90, 'left', 1, undefined] })
    expect(ops[1]).toEqual({ op: 'typeText', args: ['스냅'] })
    const results = lastToolResults(client.requests[1]!)
    expect(results).toHaveLength(3)
    expect(results.every((r) => r.toolset_name === 'computer')).toBe(true)
    expect((results[2]!.content as Anthropic.ContentBlockParam[])[0]!.type).toBe('image')
  })

  it('passes drag and scroll modifiers through to the desktop', async () => {
    const desktop = new FakeDesktop()
    const client = new ScriptedClient([
      reply([
        toolUse('left_click_drag', { start_coordinate: [0, 0], coordinate: [640, 360], text: 'shift' }),
        toolUse('scroll', { scroll_direction: 'down', scroll_amount: 2, coordinate: [640, 360], text: 'ctrl' }),
      ]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(false))
    const ops = desktop.calls.filter((c) => c.op !== 'screenshot')
    expect(ops).toEqual([
      { op: 'drag', args: [[0, 0], [960, 540], 'shift'] },
      { op: 'scroll', args: ['down', 2, [960, 540], 'ctrl'] },
    ])
  })

  it('refuses Enter in read-only tasks and skips the rest of the batch', async () => {
    const desktop = new FakeDesktop()
    const client = new ScriptedClient([
      reply([toolUse('key', { text: 'Return' }), toolUse('left_click', { coordinate: [1, 1] })]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(true))
    expect(desktop.calls.some((c) => c.op === 'key' || c.op === 'click')).toBe(false)
    const [enter, click] = lastToolResults(client.requests[1]!)
    expect(enter).toMatchObject({ is_error: true, toolset_name: 'computer' })
    expect(String(enter!.content)).toContain('Refused')
    expect(click).toMatchObject({
      is_error: true,
      content: 'Not executed: an earlier computer action in this turn failed.',
    })
  })

  it('keeps read-only tasks away from the message box, Send button and menus', async () => {
    const chat = { id: '2', name: '드레스샵', x: 960, y: 0, width: 960, height: 1080 }
    const desktop = new FakeDesktop()
    desktop.windows = [chat, MAIN_WINDOW]
    desktop.active = [chat]
    const finish = reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)])
    // Model coordinates are 2/3 of screen pixels (1280 / 1920).
    const steps = [
      toolUse('left_click', { coordinate: [1200, 700] }), // Send button, bottom of the chat window
      toolUse('left_click', { coordinate: [1200, 10] }), // chat window title bar
      toolUse('right_click', { coordinate: [100, 100] }), // context menu in the main window
      toolUse('left_click', { coordinate: [100, 100], text: 'shift' }),
      toolUse('type', { text: 'hello' }), // focus is in the chat window
      toolUse('key', { text: 'BackSpace' }),
      toolUse('key', { text: 'ctrl+v' }),
      toolUse('key', { text: 'Escape' }),
    ]
    const client = new ScriptedClient([...steps.map((s) => reply([s])), finish])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(true))

    const errors = client.requests.slice(1).map((r) => lastToolResults(r)[0]!.is_error === true)
    expect(errors).toEqual([true, false, true, true, true, true, true, false])
    const ops = desktop.calls.filter((c) => c.op !== 'screenshot')
    expect(ops).toEqual([
      { op: 'click', args: [1800, 15, 'left', 1, undefined] },
      { op: 'key', args: ['Escape', 1] },
    ])
  })

  it('keeps read-only clicks in the main window to the list and search, and typing to the search field', async () => {
    const desktop = new FakeDesktop()
    const finish = reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)])
    // Model coordinates are 2/3 of screen pixels (1280 / 1920).
    const steps = [
      toolUse('left_click', { coordinate: [640, 10] }), // title bar with the close button
      toolUse('left_click', { coordinate: [20, 680] }), // settings at the foot of the left rail
      toolUse('left_click', { coordinate: [1270, 40] }), // add-friend and new-chat buttons at the right end of the header
      toolUse('type', { text: 'abc' }), // nothing was clicked yet
      toolUse('left_click', { coordinate: [640, 400] }), // a chat row
      toolUse('type', { text: 'abc' }), // the last click was not on the search field
      toolUse('left_click', { coordinate: [640, 60] }), // the search field
      toolUse('type', { text: 'abc' }),
      toolUse('key', { text: 'BackSpace' }),
      toolUse('scroll', { scroll_direction: 'down', coordinate: [640, 400], text: 'ctrl' }),
    ]
    const client = new ScriptedClient([...steps.map((s) => reply([s])), finish])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(true))

    const errors = client.requests.slice(1).map((r) => lastToolResults(r)[0]!.is_error === true)
    expect(errors).toEqual([true, true, true, true, false, true, false, false, false, true])
    expect(desktop.calls.filter((c) => c.op !== 'screenshot')).toEqual([
      { op: 'click', args: [960, 600, 'left', 1, undefined] },
      { op: 'click', args: [960, 90, 'left', 1, undefined] },
      { op: 'typeText', args: ['abc'] },
      { op: 'key', args: ['BackSpace', 1] },
    ])
  })

  it("lets a read-only task click the search field's clear button and nothing else at the main window's right edge", async () => {
    const desktop = new FakeDesktop()
    const finish = reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)])
    // Model coordinates are 2/3 of screen pixels (1280 / 1920).
    const steps = [
      toolUse('left_click', { coordinate: [1270, 70] }), // the search field's clear button, under the header
      toolUse('left_click', { coordinate: [1270, 40] }), // the new-chat button in the header, same edge
      toolUse('left_click', { coordinate: [1270, 400] }), // the right end of a chat row, same edge
    ]
    const client = new ScriptedClient([...steps.map((s) => reply([s])), finish])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(true))

    const errors = client.requests.slice(1).map((r) => lastToolResults(r)[0]!.is_error === true)
    expect(errors).toEqual([false, true, true])
    expect(desktop.calls.filter((c) => c.op !== 'screenshot')).toEqual([
      { op: 'click', args: [1905, 105, 'left', 1, undefined] },
    ])
  })

  it('lets typing reach the search field only after a click in its row, until a key may move focus', async () => {
    const desktop = new FakeDesktop()
    const finish = reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)])
    // Model coordinates are 2/3 of screen pixels (1280 / 1920).
    const steps = [
      toolUse('left_click', { coordinate: [640, 40] }), // the list title and magnifier, above the search row
      toolUse('type', { text: 'abc' }),
      toolUse('left_click', { coordinate: [640, 70] }), // the search field
      toolUse('type', { text: 'abc' }),
      toolUse('key', { text: 'Left' }), // moves the caret, not focus
      toolUse('key', { text: 'BackSpace' }),
      toolUse('key', { text: 'Tab' }), // moves focus to another control
      toolUse('type', { text: 'abc' }),
      toolUse('key', { text: 'BackSpace' }),
    ]
    const client = new ScriptedClient([...steps.map((s) => reply([s])), finish])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(true))

    const errors = client.requests.slice(1).map((r) => lastToolResults(r)[0]!.is_error === true)
    expect(errors).toEqual([false, true, false, false, false, false, false, true, true])
    expect(desktop.calls.filter((c) => c.op === 'typeText')).toEqual([{ op: 'typeText', args: ['abc'] }])
  })

  it('refuses Escape while the main window is in front or focus is unknown', async () => {
    const chat = { id: '2', name: '드레스샵', x: 960, y: 0, width: 960, height: 1080 }
    const desktop = new FakeDesktop()
    desktop.windows = [chat, MAIN_WINDOW]
    const client = new ScriptedClient([
      reply([toolUse('key', { text: 'Escape' })]), // the main window is in front
      reply([toolUse('key', { text: 'Escape' })]), // a chat window is in front
      reply([toolUse('key', { text: 'Escape' })]), // no window reports focus
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    desktop.active = [MAIN_WINDOW, chat, null, null]
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(false))

    const results = client.requests.slice(1).map((r) => lastToolResults(r)[0]!)
    expect(results.map((r) => r.is_error === true)).toEqual([true, false, true])
    expect(String(results[0]!.content)).toContain('hides the window')
    expect(desktop.calls.filter((c) => c.op === 'key')).toEqual([{ op: 'key', args: ['Escape', 1] }])
  })

  it('lets a task click inside a window it opened, except where a chat window sends or calls', async () => {
    const card = { id: '5', name: '홍길동', x: 960, y: 0, width: 480, height: 1080 }
    const stale = { id: '2', name: '드레스샵', x: 1440, y: 0, width: 480, height: 1080 }
    const desktop = new FakeDesktop()
    desktop.windows = [card, stale, MAIN_WINDOW]
    desktop.visible = ['1', '2'] // the card opens during the task
    const steps = [
      toolUse('left_click', { coordinate: [800, 700] }), // a button low in the middle of the new card
      toolUse('left_click', { coordinate: [950, 710] }), // where a new chat window has Send
      toolUse('left_click', { coordinate: [660, 710] }), // where a new chat window has its toolbar
      toolUse('left_click', { coordinate: [940, 40] }), // where a new chat window has call and menu
      toolUse('left_click', { coordinate: [1100, 700] }), // Send in the chat that was already open
    ]
    const client = new ScriptedClient([
      ...steps.map((s) => reply([s])),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run({
      ...task(true),
      clickNewWindows: true,
    })
    expect(desktop.calls.filter((c) => c.op === 'click')).toEqual([
      { op: 'click', args: [1200, 1050, 'left', 1, undefined] },
    ])
    const errors = client.requests.slice(1).map((r) => lastToolResults(r)[0]!.is_error === true)
    expect(errors).toEqual([false, true, true, true, true])
  })

  it('lets a task use the one window it names, except its bottom row, and type only there', async () => {
    const picker = { id: '7', name: '대화상대 선택', x: 960, y: 0, width: 960, height: 1080 }
    const desktop = new FakeDesktop()
    desktop.windows = [picker, MAIN_WINDOW]
    // Focus stays in the picker until the last step, when another window takes it.
    desktop.active = [picker, picker, { ...MAIN_WINDOW, id: '9', name: '알림' }]
    // Model coordinates are 2/3 of screen pixels (1280 / 1920).
    const steps = [
      toolUse('left_click', { coordinate: [933, 60] }), // the picker's search field
      toolUse('type', { text: '길동' }),
      toolUse('key', { text: 'BackSpace' }),
      toolUse('key', { text: 'Return' }),
      toolUse('type', { text: '길동\n' }),
      toolUse('left_click', { coordinate: [933, 400] }), // a friend's checkbox
      toolUse('left_click', { coordinate: [1200, 710] }), // 확인 in the bottom row
      toolUse('left_click', { coordinate: [300, 400] }), // a chat row in the main window
      toolUse('type', { text: '길동' }), // the last click was not in the picker
      toolUse('left_click', { coordinate: [933, 60] }),
      toolUse('type', { text: '길동' }), // the picker lost focus
    ]
    const client = new ScriptedClient([
      ...steps.map((s) => reply([s])),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run({ ...task(true), editWindow: '7' })

    const errors = client.requests.slice(1).map((r) => lastToolResults(r)[0]!.is_error === true)
    expect(errors).toEqual([false, false, false, true, true, false, true, false, true, false, true])
    expect(desktop.calls.filter((c) => c.op !== 'screenshot')).toEqual([
      { op: 'click', args: [1400, 90, 'left', 1, undefined] },
      { op: 'typeText', args: ['길동'] },
      { op: 'key', args: ['BackSpace', 1] },
      { op: 'click', args: [1400, 600, 'left', 1, undefined] },
      { op: 'click', args: [450, 600, 'left', 1, undefined] },
      { op: 'click', args: [1400, 90, 'left', 1, undefined] },
    ])
  })

  it('scales its click regions with a KakaoTalk drawn at 150%', async () => {
    // The windows and points of the 1280x1024 container screen.
    const main = { ...MAIN_WINDOW, x: 70, y: 10, width: 1140, height: 1004, uiScale: 1.5 }
    const picker = { id: '7', name: '', x: 362, y: 62, width: 555, height: 900, uiScale: 1.5 }
    const attempt = async (windows: (typeof picker)[], coordinate: number[], editWindow?: string) => {
      const desktop = new FakeDesktop([solidPng(1280, 1024)])
      desktop.windows = windows
      desktop.active = [windows[0]!]
      const client = new ScriptedClient([
        reply([toolUse('left_click', { coordinate })]),
        reply([toolUse('type', { text: '길동' })]),
        reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
      ])
      await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run({ ...task(true), editWindow })
      return desktop.calls.filter((c) => c.op !== 'screenshot').map((c) => c.op)
    }
    expect(await attempt([main], [600, 165])).toEqual(['click', 'typeText']) // the search field
    expect(await attempt([main], [600, 110])).toEqual(['click']) // the header above it takes no typing
    expect(await attempt([main], [118, 809])).toEqual([]) // settings at the rail's foot
    expect(await attempt([main], [1160, 95])).toEqual([]) // the new chat button
    expect(await attempt([picker, main], [650, 222], '7')).toEqual(['click', 'typeText']) // its search field
    expect(await attempt([picker, main], [866, 824], '7')).toEqual(['click', 'typeText']) // the last checkbox
    for (const y of [880, 902, 928]) expect(await attempt([picker, main], [694, y], '7')).toEqual([]) // 확인
  })

  it('accepts finish only in a turn of its own, so a failed action cannot be overridden', async () => {
    const client = new ScriptedClient([
      reply([
        toolUse('key', { text: 'exec' }),
        toolUse('finish', { success: true, note: '', result: { value: 'stale' } }, null),
      ]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'fresh' } }, null)]),
    ])
    const out = await new ComputerAgent(client, new FakeDesktop(), { pacer: pacer(), sleep: noSleep }).run(task())
    expect(out.result).toEqual({ value: 'fresh' })
    const [failed, finish] = lastToolResults(client.requests[1]!)
    expect(failed).toMatchObject({ is_error: true })
    expect(finish).toMatchObject({ is_error: true })
  })

  it('refuses typed newlines in read-only tasks', async () => {
    const desktop = new FakeDesktop()
    const client = new ScriptedClient([
      reply([toolUse('type', { text: 'hi\n' })]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(true))
    expect(desktop.calls.some((c) => c.op === 'typeText')).toBe(false)
  })

  it('allows Enter when the task is not read-only', async () => {
    const desktop = new FakeDesktop()
    const client = new ScriptedClient([
      reply([toolUse('key', { text: 'Return' })]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(false))
    expect(desktop.calls.some((c) => c.op === 'key')).toBe(true)
  })

  it('surfaces finish(success=false) and refusals as errors', async () => {
    const fail = new ScriptedClient([
      reply([toolUse('finish', { success: false, note: 'not logged in', result: { value: '' } }, null)]),
    ])
    await expect(new ComputerAgent(fail, new FakeDesktop(), { pacer: pacer() }).run(task())).rejects.toMatchObject({
      code: 'task_failed',
    })
    const refused = new ScriptedClient([reply([], 'refusal')])
    await expect(new ComputerAgent(refused, new FakeDesktop(), { pacer: pacer() }).run(task())).rejects.toMatchObject({
      code: 'model_refused',
    })
  })

  it('rejects malformed results', async () => {
    const client = new ScriptedClient([
      reply([toolUse('finish', { success: true, note: '', result: { wrong: 1 } }, null)]),
    ])
    await expect(new ComputerAgent(client, new FakeDesktop(), { pacer: pacer() }).run(task())).rejects.toMatchObject({
      code: 'model_error',
    })
  })

  it('nudges once when the model stops without finish, then gives up at the step limit', async () => {
    const client = new ScriptedClient([
      reply([{ type: 'text', text: 'looking', citations: null } as Anthropic.TextBlock], 'end_turn'),
      reply([toolUse('screenshot', {})]),
      reply([toolUse('screenshot', {})]),
    ])
    await expect(
      new ComputerAgent(client, new FakeDesktop(), { pacer: pacer(), maxSteps: 3 }).run(task()),
    ).rejects.toMatchObject({ code: 'step_limit' })
    const nudge = client.requests[1]!.messages.at(-1)!.content as Anthropic.ContentBlockParam[]
    expect(nudge[0]).toMatchObject({ type: 'text' })
  })

  it('tells the caller the limit, the steps used, the last actions and the windows on screen at the step limit', async () => {
    const popup = { id: '7', name: 'popup-title', x: 1500, y: 900, width: 380, height: 150 }
    const desktop = new FakeDesktop()
    desktop.windows = [popup, MAIN_WINDOW]
    const client = new ScriptedClient([
      reply([toolUse('screenshot', {})]),
      reply([toolUse('scroll', { coordinate: [960, 540], scroll_direction: 'up', scroll_amount: 5 })]),
      reply([toolUse('screenshot', {})]),
    ])
    const error = await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep, maxSteps: 3 })
      .run(task())
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(KakaoDesktopError)
    const { code, message, details, suggestion } = error as KakaoDesktopError
    expect(code).toBe('step_limit')
    expect(message).toContain('3 model steps')
    expect(suggestion).toBeTruthy()
    expect(details).toEqual({
      max_steps: 3,
      steps: 3,
      actions: 3,
      recent_actions: ['screenshot', 'scroll', 'screenshot'],
      windows: [
        { title: 'popup-title', width: 380, height: 150 },
        { title: MAIN_WINDOW.name, width: MAIN_WINDOW.width, height: MAIN_WINDOW.height },
      ],
    })
    expect((error as KakaoDesktopError).toJSON().details).toEqual(details)
  })

  it('passes assistant content back unchanged and accumulates usage', async () => {
    const thinking = { type: 'thinking', thinking: '', signature: 'sig' } as Anthropic.ThinkingBlock
    const client = new ScriptedClient([
      reply([thinking, toolUse('screenshot', {})]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    const out = await new ComputerAgent(client, new FakeDesktop(), { pacer: pacer() }).run(task())
    expect((client.requests[1]!.messages[1]!.content as Anthropic.ContentBlockParam[])[0]).toEqual(thinking)
    expect(out.usage).toMatchObject({
      steps: 2,
      actions: 1,
      input_tokens: 200,
      output_tokens: 20,
      cache_read_input_tokens: 100,
    })
  })

  it('zooms into a region of the full-resolution screen', async () => {
    const client = new ScriptedClient([
      reply([toolUse('zoom', { region: [0, 0, 320, 180] })]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    await new ComputerAgent(client, new FakeDesktop(), { pacer: pacer() }).run(task())
    const [zoom] = lastToolResults(client.requests[1]!)
    expect((zoom!.content as Anthropic.ContentBlockParam[])[0]!.type).toBe('image')
  })

  describe('save_photo', () => {
    const ok = () => reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)])
    /** A chat window over the left part of the 1920x1080 screen (shown to the model at 1280x720), the main window behind. */
    const CHAT_WINDOW = { id: '2', name: '꽃집', x: 0, y: 0, width: 1200, height: 1080 }
    const viewerDesktop = (...files: Buffer[]) => {
      const desktop = new ViewerDesktop(files)
      desktop.windows = [CHAT_WINDOW, MAIN_WINDOW]
      desktop.active = [CHAT_WINDOW]
      return desktop
    }
    const save = (region: number[]) => toolUse('save_photo', { region }, null)
    const keys = (desktop: FakeDesktop) => desktop.calls.filter((c) => c.op === 'key').map((c) => c.args[0])

    it("is offered only to tasks that save photos, keeps the app's own file and refuses past the limit", async () => {
      const plain = new ScriptedClient([ok()])
      expect((await new ComputerAgent(plain, new FakeDesktop(), { pacer: pacer() }).run(task())).photos).toEqual([])
      expect(plain.requests[0]!.tools!.map((t) => ('name' in t ? t.name : t.type))).not.toContain('save_photo')

      const original = Buffer.from('the original bytes of a 1170x2532 screenshot')
      const desktop = viewerDesktop(original, Buffer.from('second'), Buffer.from('third'))
      const client = new ScriptedClient([
        reply([save([300, 200, 500, 400]), save([300, 420, 500, 600])]),
        reply([save([300, 200, 500, 400])]),
        ok(),
      ])
      const run = await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run({
        ...task(),
        savePhotos: 2,
      })
      expect(run.photos).toEqual([
        { data: original, ext: 'png' },
        { data: Buffer.from('second'), ext: 'png' },
      ])
      // The middle of the region, (400, 300) on the model's screenshot, on the real screen.
      expect(desktop.calls.find((c) => c.op === 'click')!.args).toEqual([600, 450, 'left', 2, undefined])
      expect(keys(desktop).slice(0, 4)).toEqual(['ctrl+s', 'ctrl+a', 'Return', 'Escape'])
      // Each file is deleted as soon as it is read, before the next photo is saved.
      expect(desktop.dirAtSave).toEqual([[], []])
      const typed = desktop.calls.find((c) => c.op === 'typeText')!.args[0] as string
      expect(typed).toMatch(/^Z:\\.*\\1$/)
      // The file and its directory are gone once the task ends; the viewer and dialog are closed.
      expect(existsSync(dirname(typed.slice(2).replaceAll('\\', '/')))).toBe(false)
      expect(desktop.windows).toEqual([CHAT_WINDOW, MAIN_WINDOW])
      const [saved, second] = lastToolResults(client.requests[1]!)
      expect((saved!.content as Anthropic.ContentBlockParam[]).map((b) => b.type)).toEqual(['text', 'image'])
      expect(second!.is_error).toBeUndefined()
      expect(lastToolResults(client.requests[2]!)[0]!.is_error).toBe(true)
    })

    it("refuses, without any input, a region whose middle is not in a chat window's message history", async () => {
      const desktop = viewerDesktop(Buffer.from('x'))
      const client = new ScriptedClient([
        // Header (screen y 45), message box (y 1035), and the main window beside the chat window (x 1500).
        reply([save([300, 0, 500, 60])]),
        reply([save([300, 680, 500, 700])]),
        reply([save([950, 200, 1050, 400])]),
        ok(),
      ])
      const run = await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run({
        ...task(),
        savePhotos: 5,
      })
      expect(run.photos).toEqual([])
      expect([1, 2, 3].map((i) => lastToolResults(client.requests[i]!)[0]!.is_error)).toEqual([true, true, true])
      expect(desktop.calls.filter((c) => ['click', 'key', 'typeText'].includes(c.op))).toEqual([])
    })

    it('types nothing unless Ctrl+S opened the Save As dialog itself, with focus', async () => {
      const run = async (desktop: ViewerDesktop) => {
        const client = new ScriptedClient([reply([save([300, 200, 500, 400])]), ok()])
        const out = await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run({
          ...task(),
          savePhotos: 1,
        })
        expect(out.photos).toEqual([])
        expect(lastToolResults(client.requests[1]!)[0]!.is_error).toBe(true)
        expect(desktop.calls.filter((c) => c.op === 'typeText')).toEqual([])
        expect(keys(desktop)).not.toContain('ctrl+a')
      }
      // A window with another title (a forward dialog) gets no keys and no path.
      const forward = viewerDesktop(Buffer.from('x'))
      forward.dialogTitle = '전달'
      await run(forward)
      // The dialog itself, without focus, gets none either: the keys would land in another window.
      const unfocused = viewerDesktop(Buffer.from('x'))
      unfocused.dialogTakesFocus = false
      await run(unfocused)
    })

    it('clicks and presses nothing more when the viewer is covered', async () => {
      const desktop = viewerDesktop(Buffer.from('x'))
      desktop.coveredBy = { id: '9', name: '알림', x: 0, y: 0, width: 1920, height: 1080 }
      const client = new ScriptedClient([reply([save([300, 200, 500, 400])]), ok()])
      await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run({ ...task(), savePhotos: 1 })
      expect(lastToolResults(client.requests[1]!)[0]!.is_error).toBe(true)
      expect(desktop.calls.filter((c) => c.op === 'click').map((c) => c.args[3])).toEqual([2])
      expect(keys(desktop)).toEqual([])
    })

    it('presses nothing unless the viewer opens, and not Return once the dialog has lost focus', async () => {
      for (const opens of ['nothing', 'profile'] as const) {
        const other = viewerDesktop(Buffer.from('x'))
        other.opens = opens
        const first = new ScriptedClient([reply([save([300, 200, 500, 400])]), ok()])
        await new ComputerAgent(first, other, { pacer: pacer(), sleep: noSleep }).run({ ...task(), savePhotos: 1 })
        expect(lastToolResults(first.requests[1]!)[0]!.is_error).toBe(true)
        expect(keys(other)).toEqual([])
      }

      const unfocused = viewerDesktop(Buffer.from('x'))
      unfocused.losesFocusAfterTyping = true
      const second = new ScriptedClient([reply([save([300, 200, 500, 400])]), ok()])
      const run = await new ComputerAgent(second, unfocused, { pacer: pacer(), sleep: noSleep }).run({
        ...task(),
        savePhotos: 1,
      })
      expect(run.photos).toEqual([])
      expect(lastToolResults(second.requests[1]!)[0]!.is_error).toBe(true)
      expect(keys(unfocused)).not.toContain('Return')
    })

    it('saves a group-chat photo whose viewer title names the sender, even when placed partly off-screen', async () => {
      const original = Buffer.from('original group photo bytes')
      const desktop = viewerDesktop(original)
      // Group chat titled '꽃집' while the photo was sent by '엄마', and Wine placed the viewer partly off-screen
      // so its raw midpoint (-67) is negative while its visible part [0, 215) is on-screen.
      desktop.viewerTitle = '엄마 2026-12-09'
      desktop.viewerX = -350
      const client = new ScriptedClient([reply([save([300, 200, 500, 400])]), ok()])
      const run = await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run({
        ...task(),
        savePhotos: 1,
      })
      expect(run.photos).toEqual([{ data: original, ext: 'png' }])
      const focusClick = desktop.calls.filter((c) => c.op === 'click')[1]!
      expect(focusClick.args[0] as number).toBeGreaterThanOrEqual(0)
      expect(focusClick.args[0] as number).toBeLessThan(215)
      expect(desktop.windows).toEqual([CHAT_WINDOW, MAIN_WINDOW])

      // 1 px visible at the right screen edge (x = 1919 on 1920x1080): focus click must land at 1919 (< 1920).
      const edge = viewerDesktop(original)
      edge.viewerTitle = '엄마 2026-12-09'
      edge.viewerX = 1919
      const edgeRun = await new ComputerAgent(new ScriptedClient([reply([save([300, 200, 500, 400])]), ok()]), edge, {
        pacer: pacer(),
        sleep: noSleep,
      }).run({ ...task(), savePhotos: 1 })
      expect(edgeRun.photos).toEqual([{ data: original, ext: 'png' }])
      expect(edge.calls.filter((c) => c.op === 'click')[1]!.args[0]).toBe(1919)

      // Same 1 px right-edge viewer covered by a screen-wide [0, 1920) window: must refuse with no focus click or keys.
      const coveredEdge = viewerDesktop(original)
      coveredEdge.viewerTitle = '엄마 2026-12-09'
      coveredEdge.viewerX = 1919
      coveredEdge.coveredBy = { id: '9', name: '알림', x: 0, y: 0, width: 1920, height: 1080 }
      const coveredClient = new ScriptedClient([reply([save([300, 200, 500, 400])]), ok()])
      const coveredRun = await new ComputerAgent(coveredClient, coveredEdge, { pacer: pacer(), sleep: noSleep }).run({
        ...task(),
        savePhotos: 1,
      })
      expect(coveredRun.photos).toEqual([])
      expect(lastToolResults(coveredClient.requests[1]!)[0]!.is_error).toBe(true)
      expect(coveredEdge.calls.filter((c) => c.op === 'click').map((c) => c.args[3])).toEqual([2])
      expect(keys(coveredEdge)).toEqual([])

      // Completely off-screen viewer (x1 <= x0): refuses with no focus click or keys.
      const offscreen = viewerDesktop(original)
      offscreen.viewerTitle = '엄마 2026-12-09'
      offscreen.viewerX = 1920
      const offClient = new ScriptedClient([reply([save([300, 200, 500, 400])]), ok()])
      const offRun = await new ComputerAgent(offClient, offscreen, { pacer: pacer(), sleep: noSleep }).run({
        ...task(),
        savePhotos: 1,
      })
      expect(offRun.photos).toEqual([])
      expect(lastToolResults(offClient.requests[1]!)[0]!.is_error).toBe(true)
      expect(offscreen.calls.filter((c) => c.op === 'click').map((c) => c.args[3])).toEqual([2])
      expect(keys(offscreen)).toEqual([])

      // Titles without "<sender> YYYY-MM-DD" are still rejected with no keys pressed.
      for (const badTitle of ['엄마', ' 2026-12-09', '2026-12-09', '엄마 2026-12-09 extra']) {
        const bad = viewerDesktop(Buffer.from('x'))
        bad.viewerTitle = badTitle
        const c = new ScriptedClient([reply([save([300, 200, 500, 400])]), ok()])
        const out = await new ComputerAgent(c, bad, { pacer: pacer(), sleep: noSleep }).run({
          ...task(),
          savePhotos: 1,
        })
        expect(out.photos).toEqual([])
        expect(lastToolResults(c.requests[1]!)[0]!.is_error).toBe(true)
        expect(keys(bad)).toEqual([])
      }
    })
  })
})

describe('ComputerAgent with a task that accepts a partial answer', () => {
  const partial = (): AgentTask<{ value: string }> => ({ ...task(), partial: (r) => r.value !== '' })
  const giveUp = (value: string) =>
    reply([toolUse('finish', { success: false, note: 'could not go on', result: { value } }, null)])

  it('returns the result of a failed finish that the task accepts, and says the task did not succeed', async () => {
    const agent = new ComputerAgent(new ScriptedClient([giveUp('half')]), new FakeDesktop(), {
      pacer: pacer(),
      sleep: noSleep,
    })
    expect(await agent.run(partial())).toMatchObject({ result: { value: 'half' }, succeeded: false })
  })

  it('reports a finish with success true as succeeded', async () => {
    const client = new ScriptedClient([
      reply([toolUse('finish', { success: true, note: '', result: { value: 'x' } }, null)]),
    ])
    const agent = new ComputerAgent(client, new FakeDesktop(), { pacer: pacer(), sleep: noSleep })
    expect(await agent.run(partial())).toMatchObject({ result: { value: 'x' }, succeeded: true })
  })

  it('still throws task_failed for a failed finish the task does not accept', async () => {
    const agent = new ComputerAgent(new ScriptedClient([giveUp('')]), new FakeDesktop(), {
      pacer: pacer(),
      sleep: noSleep,
    })
    await expect(agent.run(partial())).rejects.toMatchObject({ code: 'task_failed' })
  })

  it('throws task_failed for a failed finish when the task takes no partial answer', async () => {
    const agent = new ComputerAgent(new ScriptedClient([giveUp('half')]), new FakeDesktop(), {
      pacer: pacer(),
      sleep: noSleep,
    })
    await expect(agent.run(task())).rejects.toMatchObject({ code: 'task_failed' })
  })

  it('adds a note to the request of the last step, and only for a task that takes a partial answer', async () => {
    const lastStepBlocks = async (t: AgentTask<{ value: string }>) => {
      const client = new ScriptedClient([
        reply([toolUse('screenshot', {})]),
        reply([toolUse('finish', { success: true, note: '', result: { value: 'x' } }, null)]),
      ])
      await new ComputerAgent(client, new FakeDesktop(), { pacer: pacer(), sleep: noSleep, maxSteps: 2 }).run(t)
      const last = client.requests[1]!.messages.at(-1)!.content as Anthropic.ContentBlockParam[]
      return last.filter((b) => b.type === 'text')
    }
    expect(await lastStepBlocks(partial())).toHaveLength(1)
    expect(await lastStepBlocks(task())).toHaveLength(0)
  })
})
