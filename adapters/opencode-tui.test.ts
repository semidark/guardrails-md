import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import plugin, { indicatorFor, parseSwitchArgument, type GateView } from "./opencode-tui.ts"
import { GateRpc } from "./opencode-rpc.ts"

type Command = { id: string; title: string; palette: boolean; slash?: { name: string }; run: (input?: string) => Promise<void> }
type Layer = () => { commands: Command[] }

const LOCATION = { directory: "/work/project" }

function fakeContext(serverEnabled = true, serverHealth: Record<string, unknown> | null = { state: "ok", at: 0 }) {
  let server = serverEnabled
  let health = serverHealth
  let changed: ((event: unknown) => void) | undefined
  const store = { enabled: true, health: null, missed: 0 }
  const status = vi.fn(async () => ({ enabled: server, health }))
  const check = vi.fn(async () => ({ enabled: server, health }))
  const setEnabled = vi.fn(async (input: { enabled: boolean }) => {
    server = input.enabled
    return { enabled: server, health }
  })
  const rpc = vi.fn(() => ({
    status,
    check,
    setEnabled,
    events: {
      on: vi.fn((_name: string, handler: (event: unknown) => void) => {
        changed = handler
        return () => {}
      }),
    },
  }))
  const layers: Layer[] = []
  const slot = vi.fn(() => () => {})
  const context = {
    theme: {
      text: {
        muted: "gray",
        feedback: { success: { base: "green" }, warning: { base: "yellow" }, error: { base: "red" }, info: { base: "blue" } },
      },
    },
    location: LOCATION,
    data: { location: { default: () => LOCATION } },
    client: { rpc },
    storage: {
      memory: () => [store, (fn: (draft: typeof store) => void) => fn(store)],
    },
    keymap: { layer: (factory: Layer) => layers.push(factory) },
    ui: {
      dialog: { confirm: vi.fn(async () => true) },
      toast: { show: vi.fn() },
      slot,
    },
  }
  return {
    context,
    store,
    status,
    check,
    setEnabled,
    rpc,
    command: () => layers[0]().commands[0],
    footerIcon: () =>
      (
        slot.mock.calls[0][0] as {
          render: () => { type: string; props: { fg: string; children: string; onMouseUp: () => void } }
        }
      ).render(),
    emitChanged: (event: unknown) => changed?.(event),
  }
}

let cleanup: (() => void) | void

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup?.()
  cleanup = undefined
  vi.useRealTimers()
})

async function load(fake: ReturnType<typeof fakeContext>) {
  cleanup = (await plugin.setup(fake.context as never)) as () => void
  await vi.runOnlyPendingTimersAsync()
}

describe("parseSwitchArgument", () => {
  it.each([
    ["", "toggle"],
    [undefined, "toggle"],
    ["on", true],
    [" Enable ", true],
    ["off", false],
    ["disable", false],
    ["maybe", undefined],
  ])("Given %j, When parsed, Then it is %j", (input, expected) => {
    expect(parseSwitchArgument(input as string | undefined)).toBe(expected)
  })
})

describe("opencode TUI switch", () => {
  it("Given the TUI loads, When the command layer is read, Then the toggle is palette-only — the slash entry comes from the server command", async () => {
    const fake = fakeContext()
    await load(fake)
    const command = fake.command()
    expect(command.id).toBe("guardrails-md.toggle")
    expect(command.palette).toBe(true)
    expect(command.slash).toBeUndefined()
    expect(fake.rpc).toHaveBeenCalledWith(GateRpc)
    expect(fake.status).toHaveBeenCalledWith({}, { location: LOCATION })
    expect(fake.context.ui.slot).toHaveBeenCalledWith(expect.objectContaining({ append: "prompt.footer.status" }))
  })

  it("Given the gate is on, When the user toggles and confirms, Then it is turned off for the current location", async () => {
    const fake = fakeContext()
    await load(fake)
    await fake.command().run()
    expect(fake.context.ui.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(fake.setEnabled).toHaveBeenCalledWith({ enabled: false }, { location: LOCATION })
    expect(fake.store.enabled).toBe(false)
    expect(fake.command().title).toMatch(/currently OFF/)
  })

  it("Given the gate is on, When the user declines the confirmation, Then nothing changes", async () => {
    const fake = fakeContext()
    fake.context.ui.dialog.confirm.mockResolvedValueOnce(false)
    await load(fake)
    await fake.command().run("off")
    expect(fake.setEnabled).not.toHaveBeenCalled()
    expect(fake.store.enabled).toBe(true)
  })

  it("Given the gate is off on the server, When the user runs /guardrails on, Then it turns on without a confirmation", async () => {
    const fake = fakeContext(false)
    await load(fake)
    expect(fake.store.enabled).toBe(false)
    await fake.command().run("on")
    expect(fake.context.ui.dialog.confirm).not.toHaveBeenCalled()
    expect(fake.setEnabled).toHaveBeenCalledWith({ enabled: true }, { location: LOCATION })
    expect(fake.store.enabled).toBe(true)
  })

  it("Given an unknown argument, When the command runs, Then usage is shown and nothing changes", async () => {
    const fake = fakeContext()
    await load(fake)
    await fake.command().run("maybe")
    expect(fake.setEnabled).not.toHaveBeenCalled()
    expect(fake.context.ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/Usage/) }))
  })

  it("Given an unreachable server, When the user toggles, Then an error toast is shown", async () => {
    const fake = fakeContext()
    fake.setEnabled.mockRejectedValueOnce(new Error("connection refused"))
    await load(fake)
    await fake.command().run("off")
    expect(fake.context.ui.toast.show).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "error", message: expect.stringMatching(/connection refused/) }),
    )
    expect(fake.store.enabled).toBe(true)
  })

  it("Given changed events, When they arrive, Then only the current location's state is mirrored", async () => {
    const fake = fakeContext()
    await load(fake)
    fake.emitChanged({ location: { directory: "/other" }, data: { enabled: false } })
    expect(fake.store.enabled).toBe(true)
    fake.emitChanged({ location: LOCATION, data: { enabled: false } })
    expect(fake.store.enabled).toBe(false)
  })

  it("Given the gate is on, When the footer renders, Then a green shield icon shows it", async () => {
    const fake = fakeContext()
    await load(fake)
    expect(fake.footerIcon()).toMatchObject({ type: "text", props: { fg: "green", children: "⛨ gate on" } })
  })

  it("Given the gate is off, When the footer renders, Then a warning icon shows it", async () => {
    const fake = fakeContext(false)
    await load(fake)
    expect(fake.footerIcon()).toMatchObject({ type: "text", props: { fg: "yellow", children: "⚠ gate off" } })
  })

  it("Given the footer icon is clicked with the mouse, When confirmed, Then the gate toggles", async () => {
    const fake = fakeContext()
    await load(fake)
    fake.footerIcon().props.onMouseUp()
    await vi.runOnlyPendingTimersAsync()
    expect(fake.context.ui.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(fake.setEnabled).toHaveBeenCalledWith({ enabled: false }, { location: LOCATION })
    expect(fake.store.enabled).toBe(false)
  })

  it("Given a server restart reset the gate to on, When the refresh interval passes, Then the TUI shows it on", async () => {
    const fake = fakeContext(false)
    await load(fake)
    expect(fake.store.enabled).toBe(false)
    fake.status.mockResolvedValue({ enabled: true })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(fake.store.enabled).toBe(true)
  })
})

describe("indicatorFor", () => {
  const view = (over: Partial<GateView> = {}): GateView => ({ enabled: true, health: null, missed: 0, ...over })

  it.each([
    ["healthy", view(), "⛨ gate on", "ok"],
    ["paused by the user", view({ enabled: false }), "⚠ gate off", "warn"],
    ["endpoint down", view({ health: { state: "error", detail: "endpoint unreachable", at: 0 } }), "⊘ gate error", "error"],
    ["no config", view({ health: { state: "unconfigured", detail: "SYSTEMONE_MODEL missing", at: 0 } }), "⊘ gate: no config", "error"],
    ["SYSTEMONE_GATE=off", view({ health: { state: "disabled", at: 0 } }), "⚠ gate off", "warn"],
    ["no server", view({ missed: 3 }), "⊘ gate: no server", "muted"],
  ])("Given %s, When the indicator is computed, Then it reads %j", (_name, input, label, tone) => {
    const indicator = indicatorFor(input)
    expect(indicator.label).toBe(label)
    expect(indicator.tone).toBe(tone)
  })

  it("Given the endpoint is down while the switch is off, When the indicator is computed, Then the human's choice outranks the fault", () => {
    expect(indicatorFor(view({ enabled: false, health: { state: "error", at: 0 } })).label).toBe("⚠ gate off")
  })

  it("Given two lost polls, When the indicator is computed, Then the last known state is still shown", () => {
    expect(indicatorFor(view({ missed: 2 })).label).toBe("⛨ gate on")
  })

  it("Given an older server that reports no health, When the indicator is computed, Then it reads as healthy", () => {
    expect(indicatorFor(view({ health: null })).tone).toBe("ok")
  })
})

describe("opencode TUI endpoint health", () => {
  const down = { state: "error", detail: "endpoint unreachable", at: Date.now() }

  it("Given the endpoint is down, When the footer renders, Then a red error icon shows it", async () => {
    const fake = fakeContext(true, down)
    await load(fake)
    expect(fake.footerIcon()).toMatchObject({ props: { children: "⊘ gate error", fg: "red" } })
  })

  it("Given the endpoint is not configured, When the footer renders, Then it says the config is missing", async () => {
    const fake = fakeContext(true, { state: "unconfigured", detail: "SYSTEMONE_MODEL missing", at: 0 })
    await load(fake)
    expect(fake.footerIcon()).toMatchObject({ props: { children: "⊘ gate: no config", fg: "red" } })
  })

  it("Given opencode stops answering, When three polls pass, Then the footer says there is no server", async () => {
    const fake = fakeContext()
    fake.status.mockRejectedValue(new Error("connection refused"))
    await load(fake)
    // Two misses so far: the last known state is still shown, because a single
    // lost poll is usually a restart, not an outage.
    expect(fake.footerIcon().props.children).toBe("⛨ gate on")
    await vi.advanceTimersByTimeAsync(15_000)
    expect(fake.footerIcon()).toMatchObject({ props: { children: "⊘ gate: no server", fg: "gray" } })
  })

  it("Given the endpoint is down, When the footer is clicked, Then the human can still turn the gate off", async () => {
    const fake = fakeContext(true, down)
    await load(fake)
    fake.footerIcon().props.onMouseUp()
    await vi.runOnlyPendingTimersAsync()
    expect(fake.setEnabled).toHaveBeenCalledWith({ enabled: false }, { location: LOCATION })
    expect(fake.check).not.toHaveBeenCalled()
  })

  it("Given the endpoint is down, When the user runs /guardrails check, Then the health is probed without toggling", async () => {
    const fake = fakeContext(true, down)
    await load(fake)
    await fake.command().run("check")
    expect(fake.check).toHaveBeenCalledWith({}, { location: LOCATION })
    expect(fake.setEnabled).not.toHaveBeenCalled()
    expect(fake.context.ui.dialog.confirm).not.toHaveBeenCalled()
  })

  it("Given there is no server, When the footer is clicked, Then it asks the server again", async () => {
    const fake = fakeContext()
    fake.status.mockRejectedValue(new Error("connection refused"))
    await load(fake)
    await vi.advanceTimersByTimeAsync(30_000)
    fake.status.mockResolvedValue({ enabled: true, health: { state: "ok", at: 0 } })
    fake.footerIcon().props.onMouseUp()
    await vi.runOnlyPendingTimersAsync()
    expect(fake.store.missed).toBe(0)
    expect(fake.setEnabled).not.toHaveBeenCalled()
  })

  it("Given SYSTEMONE_GATE=off, When the footer is clicked, Then it explains instead of toggling", async () => {
    const fake = fakeContext(true, { state: "disabled", detail: "SYSTEMONE_GATE=off", at: 0 })
    await load(fake)
    fake.footerIcon().props.onMouseUp()
    await vi.runOnlyPendingTimersAsync()
    expect(fake.setEnabled).not.toHaveBeenCalled()
    expect(fake.context.ui.toast.show).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/SYSTEMONE_GATE=off/) }),
    )
  })

  it("Given SYSTEMONE_GATE=off, When the palette is read, Then the command says the gate is inactive", async () => {
    const fake = fakeContext(true, { state: "disabled", detail: "SYSTEMONE_GATE=off", at: 0 })
    await load(fake)
    expect(fake.command().title).toMatch(/inactive/)
  })

  it("Given a changed event carrying health, When it arrives, Then the footer shows the endpoint as down", async () => {
    const fake = fakeContext()
    await load(fake)
    fake.emitChanged({ location: LOCATION, data: { enabled: true, health: down } })
    expect(fake.footerIcon().props.children).toBe("⊘ gate error")
  })
})
