import { describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { runInNewContext } from "node:vm"

function createHost() {
  let current: any = null
  const effects: any[] = []

  function createSignal(initial: any) {
    let value = initial
    const listeners = new Set<any>()
    return [
      () => {
        if (current) listeners.add(current)
        return value
      },
      (next: any) => {
        if (next === value) return
        value = next
        for (const effect of [...listeners]) effect.run()
      },
    ]
  }

  function createEffect(fn: () => void) {
    const effect = {
      cleanups: [] as (() => void)[],
      run() {
        for (const cleanup of effect.cleanups.splice(0)) cleanup()
        const prev = current
        current = effect
        try {
          fn()
        } finally {
          current = prev
        }
      },
    }
    effects.push(effect)
    effect.run()
  }

  const timers = new Set<() => any>()
  const statusCalls: Array<{ location: any; resolve: (v: any) => void; reject: (e: any) => void }> = []
  const checkCalls: Array<{ resolve: (v: any) => void; reject: (e: any) => void }> = []
  const setEnabledCalls: Array<{ input: any; location: any; resolve: (v: any) => void; reject: (e: any) => void }> = []
  const listeners = new Set<(event: any) => void>()

  const rpc = {
    status: (_: any, { location }: any) =>
      new Promise((resolve, reject) => statusCalls.push({ location, resolve, reject })),
    check: () => new Promise((resolve, reject) => checkCalls.push({ resolve, reject })),
    setEnabled: (input: any, { location }: any) =>
      new Promise((resolve, reject) => setEnabledCalls.push({ input, location, resolve, reject })),
    events: {
      on: (_: string, cb: any) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
    },
  }

  const server = { connected: true, client: { rpc: () => rpc } }
  const [session, setSession] = createSignal({
    id: "session-1",
    location: { directory: "/work/project" },
    server,
  })
  const [active, setActive] = createSignal(true)
  const props = {
    get session() {
      return session()
    },
    get active() {
      return active()
    },
  }

  let contribution: any = null
  const module = { exports: {} as any }
  const solid = {
    createEffect,
    createSignal,
    onCleanup: (fn: () => void) => current?.cleanups.push(fn),
  }

  const confirmMock = vi.fn(async () => true)
  const toastMock = vi.fn()

  const code = readFileSync(join(import.meta.dirname, "opencode-gui.cjs"), "utf8")
  runInNewContext(code, {
    module,
    document: {
      createElement: (tag: string) => ({ tagName: tag, style: {} }),
    },
    AbortSignal,
    setInterval: (fn: () => void) => {
      timers.add(fn)
      return fn
    },
    clearInterval: (fn: () => void) => timers.delete(fn),
    require: (name: string) => {
      if (name === "solid-js") return solid
      if (name === "@opencode/plugin/rpc") return { Rpc: { define: (v: any) => v } }
      if (name === "@opencode/plugin/gui") return { Plugin: { define: (v: any) => v }, Slot: "Slot" }
      throw new Error(`Unexpected require: ${name}`)
    },
  })

  module.exports.default.setup({
    add: (_: any, item: any) => {
      contribution = item
    },
    dialogs: { confirm: confirmMock },
    toast: { show: toastMock },
  })

  const button = contribution.render(props)
  const flush = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }

  return {
    button,
    contribution,
    statusCalls,
    checkCalls,
    setEnabledCalls,
    listeners,
    timers,
    setSession,
    setActive,
    confirmMock,
    toastMock,
    flush,
    runTimers: async () => {
      // Not awaited: the poll waits on a status promise only the test resolves.
      for (const timer of [...timers]) void timer()
      await flush()
    },
  }
}

describe("Desktop GUI adapter (opencode-gui.cjs)", () => {
  it("renders in session.header slot with order 10", () => {
    const h = createHost()
    expect(h.contribution.at).toBe("session.header")
    expect(h.contribution.order).toBe(10)
  })

  it("initializes with connecting state, then displays gate on after status resolve", async () => {
    const h = createHost()
    expect(h.button.textContent).toBe("⛨ gate: ...")
    expect(h.button.disabled).toBe(true)
    expect(h.statusCalls).toHaveLength(1)
    expect(h.statusCalls[0].location).toEqual({ directory: "/work/project" })

    h.statusCalls[0].resolve({ enabled: true })
    await h.flush()

    expect(h.button.textContent).toBe("⛨ gate on")
    expect(h.button.disabled).toBe(false)
    expect(h.button.title).toContain("judged")
  })

  it("handles toggling off with confirmation and updates button state", async () => {
    const h = createHost()
    h.statusCalls[0].resolve({ enabled: true })
    await h.flush()

    expect(h.button.textContent).toBe("⛨ gate on")

    // Click to toggle off
    h.button.onclick()
    await h.flush()

    expect(h.confirmMock).toHaveBeenCalledTimes(1)
    expect(h.confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Disable the guardrails gate?",
        danger: true,
      })
    )

    expect(h.setEnabledCalls).toHaveLength(1)
    expect(h.setEnabledCalls[0].input).toEqual({ enabled: false })

    h.setEnabledCalls[0].resolve({ enabled: false })
    await h.flush()

    expect(h.button.textContent).toBe("⚠ gate off")
    expect(h.button.title).toContain("Nothing is judged")
    expect(h.toastMock).toHaveBeenCalledWith(
      expect.objectContaining({
        // ToastOptions has no warning tone: default, success, error, loading.
        variant: "default",
        description: expect.stringContaining("Off"),
      })
    )
  })

  it("toggling on does not require confirmation", async () => {
    const h = createHost()
    h.statusCalls[0].resolve({ enabled: false })
    await h.flush()

    expect(h.button.textContent).toBe("⚠ gate off")

    // Click to toggle on
    h.button.onclick()
    await h.flush()

    expect(h.confirmMock).not.toHaveBeenCalled()
    expect(h.setEnabledCalls).toHaveLength(1)
    expect(h.setEnabledCalls[0].input).toEqual({ enabled: true })

    h.setEnabledCalls[0].resolve({ enabled: true })
    await h.flush()

    expect(h.button.textContent).toBe("⛨ gate on")
    expect(h.toastMock).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "success",
        description: expect.stringContaining("On"),
      })
    )
  })

  it("cancelling confirmation leaves the gate on and does not call setEnabled", async () => {
    const h = createHost()
    h.confirmMock.mockResolvedValueOnce(false)
    h.statusCalls[0].resolve({ enabled: true })
    await h.flush()

    h.button.onclick()
    await h.flush()

    expect(h.confirmMock).toHaveBeenCalledTimes(1)
    expect(h.setEnabledCalls).toHaveLength(0)
    expect(h.button.textContent).toBe("⛨ gate on")
  })

  it("mirrors changed events for the current directory", async () => {
    const h = createHost()
    h.statusCalls[0].resolve({ enabled: true })
    await h.flush()

    // Event for another directory ignored
    for (const l of h.listeners) {
      l({ data: { enabled: false }, location: { directory: "/other" } })
    }
    await h.flush()
    expect(h.button.textContent).toBe("⛨ gate on")

    // Event for current directory applied
    for (const l of h.listeners) {
      l({ data: { enabled: false }, location: { directory: "/work/project" } })
    }
    await h.flush()
    expect(h.button.textContent).toBe("⚠ gate off")
  })
})

describe("Desktop GUI endpoint health", () => {
  const down = { state: "error", detail: "endpoint unreachable", at: Date.now() }

  it("shows the endpoint as down", async () => {
    const h = createHost()
    h.statusCalls[0].resolve({ enabled: true, health: down })
    await h.flush()
    expect(h.button.textContent).toBe("⊘ gate error")
    expect(h.button.style.color).toContain("error")
    expect(h.button.title).toContain("endpoint unreachable")
  })

  it("shows a missing configuration as its own fault", async () => {
    const h = createHost()
    h.statusCalls[0].resolve({ enabled: true, health: { state: "unconfigured", detail: "SYSTEMONE_MODEL missing", at: 0 } })
    await h.flush()
    expect(h.button.textContent).toBe("⊘ gate: no config")
    expect(h.button.style.color).toContain("error")
  })

  it("shows SYSTEMONE_GATE=off as off, not as an error", async () => {
    const h = createHost()
    h.statusCalls[0].resolve({ enabled: true, health: { state: "disabled", at: 0 } })
    await h.flush()
    expect(h.button.textContent).toBe("⚠ gate off")
    expect(h.button.style.color).toContain("warning")
  })

  it("gives up on the server after three lost polls", async () => {
    const h = createHost()
    h.statusCalls[0].reject(new Error("connection refused"))
    await h.flush()
    expect(h.button.textContent).toBe("⛨ gate: ...")
    await h.runTimers()
    h.statusCalls[1].reject(new Error("connection refused"))
    await h.flush()
    await h.runTimers()
    h.statusCalls[2].reject(new Error("connection refused"))
    await h.flush()
    expect(h.button.textContent).toBe("⊘ gate: no server")
  })

  it("turns the gate off when the endpoint is down — the human always has a way out", async () => {
    const h = createHost()
    h.statusCalls[0].resolve({ enabled: true, health: down })
    await h.flush()

    h.button.onclick()
    await h.flush()

    expect(h.checkCalls).toHaveLength(0)
    expect(h.confirmMock).toHaveBeenCalledTimes(1)
    expect(h.setEnabledCalls).toHaveLength(1)
    expect(h.setEnabledCalls[0].input).toEqual({ enabled: false })

    h.setEnabledCalls[0].resolve({ enabled: false, health: down })
    await h.flush()
    expect(h.button.textContent).toBe("⚠ gate off")
  })

  it("shows the human's choice over the endpoint's fault", async () => {
    const h = createHost()
    h.statusCalls[0].resolve({ enabled: false, health: down })
    await h.flush()
    expect(h.button.textContent).toBe("⚠ gate off")
    expect(h.button.style.color).toContain("warning")
    expect(h.button.title).toContain("endpoint unreachable")
  })

  it("mirrors health that arrives on a changed event", async () => {
    const h = createHost()
    h.statusCalls[0].resolve({ enabled: true })
    await h.flush()
    expect(h.button.textContent).toBe("⛨ gate on")

    for (const l of h.listeners) {
      l({ data: { enabled: true, health: down }, location: { directory: "/work/project" } })
    }
    await h.flush()
    expect(h.button.textContent).toBe("⊘ gate error")
  })
})
