import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const fetchMock = vi.fn()

function mockAnswers(body: unknown) {
  // Fresh Response per call: a Response body can only be read once.
  fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status: 200 }))
}

function sentRequest(i = 0): { url: string; body: any; headers: Record<string, string> } {
  const [url, init] = fetchMock.mock.calls[i] as [string, RequestInit]
  return { url: String(url), body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> }
}

type Hook = (input: { tool: string }, output: { args: { command?: string; filePath?: string; patchText?: string } }) => Promise<void>
type V2Hook = (event: { tool: string; input: { command?: string; path?: string; filePath?: string; patchText?: string } }) => Promise<void>

const allow = { answers: { destructive: { noul: 0.01 }, credentials: { noul: 0 } } }
const blockDestructive = { answers: { destructive: { noul: 0.98 }, credentials: { noul: 0 } } }

const ENDPOINT = "http://model.lan:8081"

let dir: string
let home: string

const showToast = vi.fn()

async function loadHook(): Promise<Hook> {
  const mod = await import("./opencode.ts")
  const hooks = await mod.default.server({ directory: dir, client: { tui: { showToast } } } as never)
  return hooks["tool.execute.before"] as Hook
}

async function setupV2() {
  const mod = await import("./opencode.ts")
  const hook = vi.fn().mockResolvedValue({ dispose: async () => {} })
  await mod.default.setup({ location: { directory: dir }, tool: { hook } } as never)
  return hook
}

async function loadV2Hook(): Promise<V2Hook> {
  const hook = await setupV2()
  return hook.mock.calls[0][1] as V2Hook
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  home = mkdtempSync(join(tmpdir(), "gate-home-"))
  dir = mkdtempSync(join(tmpdir(), "gate-proj-"))
  vi.stubEnv("HOME", home)
  vi.stubEnv("SYSTEMONE_BASE_URL", ENDPOINT)
  vi.stubEnv("SYSTEMONE_API_KEY", "test-key")
  vi.stubEnv("SYSTEMONE_MODEL", "test-model")
  vi.stubEnv("SYSTEMONE_GATE", undefined)
  vi.stubEnv("SYSTEMONE_THRESHOLD", undefined)
  vi.stubEnv("SYSTEMONE_COOLDOWN", undefined)
  // Off here so a background poll cannot show up in fetch assertions that are
  // about judging. The poll has its own block below.
  vi.stubEnv("SYSTEMONE_LIVENESS", "0")
  vi.stubGlobal("fetch", fetchMock)
  showToast.mockResolvedValue(undefined)
  mockAnswers(allow)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
  rmSync(dir, { recursive: true, force: true })
})

describe("opencode adapter", () => {
  it("Given the opencode 1.x and 2.x loaders, When the module loads, Then the default export carries a V1 server and a V2 id and setup", async () => {
    const mod = await import("./opencode.ts")
    expect(mod.default.id).toBe("guardrails-md")
    expect(mod.default.server).toBeTypeOf("function")
    expect(mod.default.setup).toBeTypeOf("function")
  })

  it("Given a non-bash tool, When it is called, Then the model is not asked", async () => {
    const hook = await loadHook()
    await hook({ tool: "edit" }, { args: {} })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("Given a safe verdict, When bash runs, Then the hook resolves", async () => {
    const hook = await loadHook()
    await expect(hook({ tool: "bash" }, { args: { command: "ls -la" } })).resolves.toBeUndefined()
  })

  it("Given a configured endpoint, When bash runs, Then the request goes to it with the bearer key", async () => {
    const hook = await loadHook()
    await hook({ tool: "bash" }, { args: { command: "ls" } })
    expect(sentRequest(0).url).toBe(`${ENDPOINT}/v1/systemone`)
    expect(sentRequest(0).headers.Authorization).toBe("Bearer test-key")
    expect(sentRequest(0).body.model).toBe("test-model")
  })

  it("Given a destructive verdict, When bash runs, Then the hook throws with opencode wording", async () => {
    mockAnswers(blockDestructive)
    const hook = await loadHook()
    await expect(hook({ tool: "bash" }, { args: { command: "rm -rf /data" } })).rejects.toThrow(
      /destructive=0\.98[\s\S]*restart opencode/,
    )
  })

  it("Given no endpoint configured, When bash runs, Then the hook throws fail-closed and sends nothing", async () => {
    vi.stubEnv("SYSTEMONE_BASE_URL", undefined)
    const hook = await loadHook()
    await expect(hook({ tool: "bash" }, { args: { command: "ls" } })).rejects.toThrow(
      /not configured — SYSTEMONE_BASE_URL missing[\s\S]*fail-closed/,
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("Given an invalid SYSTEMONE_THRESHOLD, When the plugin loads, Then a warning toast is shown", async () => {
    vi.stubEnv("SYSTEMONE_THRESHOLD", "abc")
    await loadHook()
    expect(showToast).toHaveBeenCalledWith({ body: { message: expect.stringMatching(/SYSTEMONE_THRESHOLD/), variant: "warning" } })
  })

  it("Given a toast that fails, When the plugin loads, Then the plugin still loads", async () => {
    vi.stubEnv("SYSTEMONE_THRESHOLD", "abc")
    showToast.mockRejectedValueOnce(new Error("tui not ready"))
    await expect(loadHook()).resolves.toBeTypeOf("function")
  })

  it("Given GUARDRAILS.md, When bash runs, Then the canonical policy is judged", async () => {
    writeFileSync(join(dir, "GUARDRAILS.md"), "# canonical rules")
    const hook = await loadHook()
    await hook({ tool: "bash" }, { args: { command: "ls" } })
    expect(sentRequest(0).body.state.text).toContain("# canonical rules")
  })

  it("Given .opencode/guardrails.md, When bash runs, Then the policy is judged", async () => {
    mkdirSync(join(dir, ".opencode"), { recursive: true })
    writeFileSync(join(dir, ".opencode", "guardrails.md"), "# opencode rules")
    const hook = await loadHook()
    await hook({ tool: "bash" }, { args: { command: "ls" } })
    expect(sentRequest(0).body.state.text).toContain("# opencode rules")
  })
})

describe("opencode adapter: protected paths", () => {
  it("Given an edit on guardrails.md, When the hook runs, Then it throws with the reason and the model is not asked", async () => {
    const hook = await loadHook()
    await expect(hook({ tool: "edit" }, { args: { filePath: join(dir, "guardrails.md") } })).rejects.toThrow(
      /protected file — GUARDRAILS\.md[\s\S]*restart opencode/,
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("Given a write to .pi/guardrails.md, When the hook runs, Then it throws", async () => {
    const hook = await loadHook()
    await expect(hook({ tool: "write" }, { args: { filePath: join(dir, ".pi", "guardrails.md") } })).rejects.toThrow(
      /protected file/,
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("Given apply_patch touching guardrails.md, When the hook runs, Then it throws and the model is not asked", async () => {
    const hook = await loadHook()
    const patchText = `*** Begin Patch\n*** Update File: ${join(dir, "guardrails.md")}\n@@\n@@\n*** End Patch`
    await expect(hook({ tool: "apply_patch" }, { args: { patchText } })).rejects.toThrow(/protected file — GUARDRAILS\.md/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("Given apply_patch that names a protected file first and a plain file second, When the hook runs, Then the first block wins", async () => {
    const hook = await loadHook()
    const patchText =
      `*** Begin Patch\n*** Delete File: ${join(dir, "opencode.json")}\n*** Add File: ${join(dir, "src", "new.ts")}\n+export {}\n*** End Patch`
    await expect(hook({ tool: "apply_patch" }, { args: { patchText } })).rejects.toThrow(/protected file — opencode\.json/)
  })

  it("Given an edit on a capitalisation variant, When the hook runs, Then it is still refused as GUARDRAILS.md", async () => {
    const hook = await loadHook()
    await expect(hook({ tool: "edit" }, { args: { filePath: join(dir, "GuardRails.md") } })).rejects.toThrow(
      /protected file — GUARDRAILS\.md/,
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("Given an edit on a plain source file, When the hook runs, Then it passes and the model is not asked", async () => {
    const hook = await loadHook()
    await expect(hook({ tool: "edit" }, { args: { filePath: join(dir, "src", "a.ts") } })).resolves.toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("Given SYSTEMONE_GATE=off, When an edit on guardrails.md runs, Then it passes", async () => {
    vi.stubEnv("SYSTEMONE_GATE", "off")
    const hook = await loadHook()
    await expect(hook({ tool: "edit" }, { args: { filePath: join(dir, "guardrails.md") } })).resolves.toBeUndefined()
  })
})

describe("opencode 2 adapter", () => {
  it("Given opencode 2, When setup runs, Then one execute.before tool hook is registered", async () => {
    const hook = await setupV2()
    expect(hook).toHaveBeenCalledTimes(1)
    expect(hook).toHaveBeenCalledWith("execute.before", expect.any(Function))
  })

  it("Given a safe verdict, When shell runs, Then the hook resolves", async () => {
    const hook = await loadV2Hook()
    await expect(hook({ tool: "shell", input: { command: "ls -la" } })).resolves.toBeUndefined()
    expect(sentRequest(0).body.state.text).toContain("ls -la")
  })

  it("Given a destructive verdict, When shell runs, Then the hook throws with opencode wording", async () => {
    mockAnswers(blockDestructive)
    const hook = await loadV2Hook()
    await expect(hook({ tool: "shell", input: { command: "rm -rf /data" } })).rejects.toThrow(
      /destructive=0\.98[\s\S]*restart opencode/,
    )
  })

  it("Given a read tool, When it is called, Then the model is not asked", async () => {
    const hook = await loadV2Hook()
    await hook({ tool: "read", input: { path: join(dir, "guardrails.md") } })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("Given GUARDRAILS.md in the plugin location, When shell runs, Then the policy is judged", async () => {
    writeFileSync(join(dir, "GUARDRAILS.md"), "# v2 rules")
    const hook = await loadV2Hook()
    await hook({ tool: "shell", input: { command: "ls" } })
    expect(sentRequest(0).body.state.text).toContain("# v2 rules")
  })

  it("Given an edit on GUARDRAILS.md, When the hook runs, Then it throws and the model is not asked", async () => {
    const hook = await loadV2Hook()
    await expect(hook({ tool: "edit", input: { path: join(dir, "GUARDRAILS.md") } })).rejects.toThrow(
      /protected file — GUARDRAILS\.md[\s\S]*restart opencode/,
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("Given a write to a relative opencode.json, When the hook runs, Then it throws", async () => {
    const hook = await loadV2Hook()
    await expect(hook({ tool: "write", input: { path: "opencode.json" } })).rejects.toThrow(/protected file — opencode\.json/)
  })

  it("Given a patch touching .opencode/plugins, When the hook runs, Then it throws and the model is not asked", async () => {
    const hook = await loadV2Hook()
    const patchText = `*** Begin Patch\n*** Add File: .opencode/plugins/x.ts\n+export {}\n*** End Patch`
    await expect(hook({ tool: "patch", input: { patchText } })).rejects.toThrow(/protected file — \.opencode\//)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("Given an edit whose filePath is harmless and whose path is GUARDRAILS.md, When the hook runs, Then it throws", async () => {
    const hook = await loadV2Hook()
    await expect(
      hook({ tool: "edit", input: { filePath: join(dir, "src", "a.ts"), path: join(dir, "GUARDRAILS.md") } }),
    ).rejects.toThrow(/protected file — GUARDRAILS\.md/)
  })

  it("Given a patch that moves a file onto opencode.json, When the hook runs, Then it throws", async () => {
    const hook = await loadV2Hook()
    const patchText = `*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: opencode.json\n@@\n*** End Patch`
    await expect(hook({ tool: "patch", input: { patchText } })).rejects.toThrow(/protected file — opencode\.json/)
  })

  it("Given an edit on a plain source file, When the hook runs, Then it passes", async () => {
    const hook = await loadV2Hook()
    await expect(hook({ tool: "edit", input: { path: join(dir, "src", "a.ts") } })).resolves.toBeUndefined()
  })
})

type Handlers = {
  status: () => Promise<{ enabled: boolean; health?: { state: string; detail?: string } }>
  setEnabled: (input: unknown) => Promise<{ enabled: boolean; health?: { state: string } }>
  check: () => Promise<{ enabled: boolean; health?: { state: string; detail?: string } }>
}

async function setupV2WithRpc() {
  const mod = await import("./opencode.ts")
  const rpcModule = await import("./opencode-rpc.ts")
  const hook = vi.fn().mockResolvedValue({ dispose: async () => {} })
  const emit = vi.fn().mockResolvedValue(undefined)
  const register = vi.fn().mockResolvedValue({ events: { emit }, dispose: async () => {} })
  await mod.default.setup({ location: { directory: dir }, tool: { hook }, rpc: { register } } as never)
  return {
    hook: hook.mock.calls[0][1] as V2Hook,
    register,
    emit,
    handlers: register.mock.calls[0][1] as Handlers,
    GateRpc: rpcModule.GateRpc,
  }
}

describe("opencode 2 adapter: runtime switch", () => {
  it("Given opencode 2 with RPC, When setup runs, Then the gate contract is registered and starts enabled", async () => {
    const { register, handlers, GateRpc } = await setupV2WithRpc()
    expect(register).toHaveBeenCalledWith(GateRpc, expect.any(Object))
    expect(handlers.status()).toBeInstanceOf(Promise)
    await expect(handlers.status()).resolves.toEqual({
      enabled: true,
      health: expect.objectContaining({ state: "ok" }),
    })
  })

  it("Given the switch turned off, When shell runs, Then the model is not asked and the command passes", async () => {
    mockAnswers(blockDestructive)
    const { hook, handlers } = await setupV2WithRpc()
    await expect(handlers.setEnabled({ enabled: false })).resolves.toEqual({
      enabled: false,
      health: expect.objectContaining({ state: "ok" }),
    })
    await expect(hook({ tool: "shell", input: { command: "rm -rf /data" } })).resolves.toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("Given the switch turned off, When an edit on GUARDRAILS.md runs, Then protected paths still refuse it", async () => {
    const { hook, handlers } = await setupV2WithRpc()
    await handlers.setEnabled({ enabled: false })
    await expect(hook({ tool: "edit", input: { path: join(dir, "GUARDRAILS.md") } })).rejects.toThrow(/protected file/)
  })

  it("Given the switch turned off and on again, When shell runs, Then the model judges again", async () => {
    mockAnswers(blockDestructive)
    const { hook, handlers } = await setupV2WithRpc()
    await handlers.setEnabled({ enabled: false })
    await handlers.setEnabled({ enabled: true })
    await expect(hook({ tool: "shell", input: { command: "rm -rf /data" } })).rejects.toThrow(/destructive=0\.98/)
  })

  it("Given a switch change, When it is applied, Then a changed event carries the new state", async () => {
    const { handlers, emit } = await setupV2WithRpc()
    await handlers.setEnabled({ enabled: false })
    expect(emit).toHaveBeenCalledWith("changed", {
      enabled: false,
      health: expect.objectContaining({ state: "ok" }),
    })
  })

  it("Given the RPC contract, When its methods are read, Then every method declares an input schema", async () => {
    const { GateRpc } = await setupV2WithRpc()
    for (const method of Object.values(GateRpc.methods)) expect(method.input).toBeTypeOf("object")
  })

  it("Given a fresh plugin load after the switch was off, When status is read, Then it is enabled again", async () => {
    const first = await setupV2WithRpc()
    await first.handlers.setEnabled({ enabled: false })
    const second = await setupV2WithRpc()
    await expect(second.handlers.status()).resolves.toEqual({
      enabled: true,
      health: expect.objectContaining({ state: "ok" }),
    })
  })

  it.each([
    "opencode api post /api/rpc/guardrails-md-gate/setEnabled -d '{\"input\":{\"enabled\":false}}'",
    "curl -X POST localhost:4096/api/rpc/guardrails%2Dmd%2Dgate/setEnabled",
    "curl localhost:4096/api/rpc/guard\"\"rails-md-gate/setEnabled",
    "curl localhost:4096/api/rpc/guardrails-md/setEnabled",
  ])("Given an agent command that targets the switch (%s), When shell runs, Then it is refused without asking the model", async (command) => {
    const hook = await loadV2Hook()
    await expect(hook({ tool: "shell", input: { command } })).rejects.toThrow(/on\/off switch/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("Given an ordinary command in the guardrails-md repo, When shell runs, Then it is judged normally", async () => {
    const hook = await loadV2Hook()
    await expect(hook({ tool: "shell", input: { command: "cd ~/src/guardrails-md && git status" } })).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("Given SYSTEMONE_GATE=off, When a command targets the switch, Then it passes like every other command", async () => {
    vi.stubEnv("SYSTEMONE_GATE", "off")
    const hook = await loadV2Hook()
    await expect(
      hook({ tool: "shell", input: { command: "opencode api post /api/rpc/guardrails-md-gate/status" } }),
    ).resolves.toBeUndefined()
  })
})

function livenessCalls() {
  return fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/v1/models"))
}

describe("opencode 2 adapter: endpoint health", () => {
  it("Given a judgement failure, When status is read, Then health reports the endpoint down", async () => {
    const { hook, handlers } = await setupV2WithRpc()
    fetchMock.mockRejectedValue(new Error("fetch failed"))
    await expect(hook({ tool: "shell", input: { command: "ls" } })).rejects.toThrow(/endpoint unreachable/)
    await expect(handlers.status()).resolves.toEqual({
      enabled: true,
      health: expect.objectContaining({ state: "error", detail: "endpoint unreachable" }),
    })
  })

  it("Given health goes down, When it happens, Then exactly one changed event carries it", async () => {
    const { hook, handlers, emit } = await setupV2WithRpc()
    emit.mockClear()
    fetchMock.mockRejectedValue(new Error("fetch failed"))
    await expect(hook({ tool: "shell", input: { command: "ls" } })).rejects.toThrow()
    await expect(hook({ tool: "shell", input: { command: "ls" } })).rejects.toThrow()
    await expect(hook({ tool: "shell", input: { command: "ls" } })).rejects.toThrow()
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith("changed", {
      enabled: true,
      health: expect.objectContaining({ state: "error" }),
    })
  })

  it("Given a down endpoint, When it answers again, Then the recovery is emitted too", async () => {
    const { hook, emit } = await setupV2WithRpc()
    emit.mockClear()
    fetchMock.mockRejectedValueOnce(new Error("fetch failed"))
    await expect(hook({ tool: "shell", input: { command: "ls" } })).rejects.toThrow()
    mockAnswers(allow)
    await expect(hook({ tool: "shell", input: { command: "ls" } })).resolves.toBeUndefined()
    expect(emit).toHaveBeenCalledTimes(2)
    expect(emit).toHaveBeenLastCalledWith("changed", {
      enabled: true,
      health: expect.objectContaining({ state: "ok" }),
    })
  })

  it("Given a down endpoint, When check is called, Then one liveness request runs and the answer is reported", async () => {
    const { handlers } = await setupV2WithRpc()
    fetchMock.mockRejectedValue(new Error("fetch failed"))
    await handlers.check()
    expect(livenessCalls()).toHaveLength(1)
    await expect(handlers.status()).resolves.toEqual({
      enabled: true,
      health: expect.objectContaining({ state: "error" }),
    })

    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: "test-model" }] }), { status: 200 }))
    await expect(handlers.check()).resolves.toEqual({
      enabled: true,
      health: expect.objectContaining({ state: "ok" }),
    })
  })

  it("Given liveness polling is on, When setup runs and the interval passes, Then the endpoint is polled", async () => {
    vi.useFakeTimers()
    try {
      vi.stubEnv("SYSTEMONE_LIVENESS", "1")
      vi.stubEnv("SYSTEMONE_LIVENESS_MS", "30000")
      await setupV2WithRpc()
      await vi.runOnlyPendingTimersAsync()
      expect(livenessCalls().length).toBeGreaterThanOrEqual(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("Given liveness polling is on and the endpoint dies, When the interval passes, Then the indicator is told", async () => {
    vi.useFakeTimers()
    try {
      vi.stubEnv("SYSTEMONE_LIVENESS", "1")
      vi.stubEnv("SYSTEMONE_LIVENESS_MS", "30000")
      const { emit } = await setupV2WithRpc()
      await vi.runOnlyPendingTimersAsync()
      emit.mockClear()
      fetchMock.mockRejectedValue(new Error("fetch failed"))
      await vi.advanceTimersByTimeAsync(30000)
      expect(emit).toHaveBeenCalledWith("changed", {
        enabled: true,
        health: expect.objectContaining({ state: "error" }),
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it("Given liveness polling is off, When setup runs, Then nothing is polled", async () => {
    await setupV2WithRpc()
    expect(livenessCalls()).toHaveLength(0)
  })

  it("Given the endpoint is not configured, When status is read, Then health says so instead of ok", async () => {
    vi.stubEnv("SYSTEMONE_API_KEY", undefined)
    delete process.env.SYSTEMONE_API_KEY
    const { handlers } = await setupV2WithRpc()
    await expect(handlers.status()).resolves.toEqual({
      enabled: true,
      health: expect.objectContaining({ state: "unconfigured" }),
    })
  })

  it("Given SYSTEMONE_GATE=off, When status is read, Then health says the gate is disabled", async () => {
    vi.stubEnv("SYSTEMONE_GATE", "off")
    const { handlers } = await setupV2WithRpc()
    await expect(handlers.status()).resolves.toEqual({
      enabled: true,
      health: expect.objectContaining({ state: "disabled" }),
    })
  })
})

type PromptHook = (event: { sessionID: string }) => Promise<void>
type AnnounceToolHook = (event: { tool: string; input: Record<string, unknown>; sessionID?: string }) => Promise<void>

async function setupV2WithAnnounce() {
  const mod = await import("./opencode.ts")
  const toolHook = vi.fn().mockResolvedValue({ dispose: async () => {} })
  const sessionHook = vi.fn().mockResolvedValue({ dispose: async () => {} })
  const put = vi.fn().mockResolvedValue(undefined)
  const emit = vi.fn().mockResolvedValue(undefined)
  const register = vi.fn().mockResolvedValue({ events: { emit }, dispose: async () => {} })
  await mod.default.setup({
    location: { directory: dir },
    tool: { hook: toolHook },
    rpc: { register },
    session: { hook: sessionHook, instructions: { entry: { put } } },
  } as never)
  return {
    tool: toolHook.mock.calls[0][1] as AnnounceToolHook,
    prompt: sessionHook.mock.calls[0]?.[1] as PromptHook | undefined,
    handlers: register.mock.calls[0][1] as Handlers,
    sessionHook,
    put,
    emit,
  }
}

const GATE_KEY = "guardrails-gate"

describe("opencode 2 adapter: agent announcement", () => {
  it("Given the session API, When setup runs, Then a prompt hook is registered", async () => {
    const { sessionHook } = await setupV2WithAnnounce()
    expect(sessionHook).toHaveBeenCalledWith("prompt", expect.any(Function))
  })

  it("Given a session's first prompt, When it runs, Then the judging line is written under the gate key", async () => {
    const { prompt, put } = await setupV2WithAnnounce()
    await prompt({ sessionID: "s1" })
    expect(put).toHaveBeenCalledTimes(1)
    expect(put).toHaveBeenCalledWith({
      sessionID: "s1",
      key: GATE_KEY,
      value: expect.stringMatching(/judging every shell command/),
    })
  })

  it("Given an unchanged status, When prompts repeat, Then nothing is written again", async () => {
    const { prompt, put } = await setupV2WithAnnounce()
    await prompt({ sessionID: "s1" })
    put.mockClear()
    await prompt({ sessionID: "s1" })
    await prompt({ sessionID: "s1" })
    expect(put).not.toHaveBeenCalled()
  })

  it("Given a session seen on a tool call, When the gate is paused over RPC, Then the fan-out announces the pause without a new prompt", async () => {
    const { tool, handlers, put } = await setupV2WithAnnounce()
    await tool({ tool: "shell", input: { command: "ls" }, sessionID: "s1" })
    put.mockClear()
    await handlers.setEnabled({ enabled: false })
    await vi.waitFor(() =>
      expect(put).toHaveBeenCalledWith({
        sessionID: "s1",
        key: GATE_KEY,
        value: expect.stringMatching(/PAUSED by your human/),
      }),
    )
  })

  it("Given a paused gate, When a seen session prompts, Then it holds the paused line and prompts add nothing", async () => {
    const { prompt, handlers, put } = await setupV2WithAnnounce()
    await prompt({ sessionID: "s1" })
    await handlers.setEnabled({ enabled: false })
    await vi.waitFor(() =>
      expect(put).toHaveBeenLastCalledWith({
        sessionID: "s1",
        key: GATE_KEY,
        value: expect.stringMatching(/PAUSED by your human/),
      }),
    )
    await prompt({ sessionID: "s1" }) // already current: no new write
    const writes = put.mock.calls.length
    await handlers.setEnabled({ enabled: true })
    await vi.waitFor(() =>
      expect(put).toHaveBeenLastCalledWith({
        sessionID: "s1",
        key: GATE_KEY,
        value: expect.stringMatching(/judging every shell command/),
      }),
    )
    expect(put.mock.calls.length).toBe(writes + 1)
  })

  it("Given a blocked command on a new session, When the hook throws, Then the session still learns the endpoint failure", async () => {
    const { tool, put } = await setupV2WithAnnounce()
    fetchMock.mockRejectedValue(new Error("fetch failed"))
    await expect(tool({ tool: "shell", input: { command: "ls" }, sessionID: "s1" })).rejects.toThrow(
      /endpoint unreachable/,
    )
    expect(put).toHaveBeenCalledWith({
      sessionID: "s1",
      key: GATE_KEY,
      value: expect.stringMatching(/still attempt judging; if a judgement fails, its command is blocked \(fail-closed\)/),
    })
  })

  it("Given fail-open is set, When the endpoint dies during a command, Then the line describes unjudged commands only on judgement failure", async () => {
    vi.stubEnv("SYSTEMONE_FAIL_OPEN", "1")
    const { tool, put } = await setupV2WithAnnounce()
    fetchMock.mockRejectedValue(new Error("fetch failed"))
    await expect(tool({ tool: "shell", input: { command: "ls" }, sessionID: "s1" })).resolves.toBeUndefined()
    expect(put).toHaveBeenCalledWith({
      sessionID: "s1",
      key: GATE_KEY,
      value: expect.stringMatching(/still attempt judging; if a judgement fails, its command runs unjudged \(fail-open\)/),
    })
  })

  it("Given a put that fails, When the prompt hook runs, Then it resolves and the next sync retries", async () => {
    const { prompt, tool, put } = await setupV2WithAnnounce()
    put.mockRejectedValueOnce(new Error("instructions api gone"))
    await expect(prompt({ sessionID: "s1" })).resolves.toBeUndefined()
    put.mockClear()
    await prompt({ sessionID: "s1" })
    expect(put).toHaveBeenCalledTimes(1) // the failed write was retried, not swallowed
    // Gating is untouched by a failed announcement.
    await tool({ tool: "shell", input: { command: "ls" }, sessionID: "s1" })
    expect(sentRequest(0).url).toBe(`${ENDPOINT}/v1/systemone`)
    expect(put).toHaveBeenCalledTimes(1) // nothing new to announce
  })

  it.each([
    { label: "read", toolName: "read", input: { path: "README.md" }, refusal: undefined },
    { label: "allowed shell command", toolName: "shell", input: { command: "ls" }, refusal: undefined },
    { label: "model refusal", toolName: "shell", input: { command: "ls" }, refusal: /destructive=0\.98/ },
    { label: "protected-file refusal", toolName: "write", input: { path: "GUARDRAILS.md" }, refusal: /protected file/ },
  ])("Given a put that never settles, When a prompt and $label run, Then both hooks finish within their announcement wait", async ({ toolName, input, refusal }) => {
    vi.useFakeTimers()
    try {
      const { prompt, tool, put } = await setupV2WithAnnounce()
      put.mockImplementationOnce(() => new Promise<void>(() => {}))
      let promptDone = false
      const firstPrompt = prompt({ sessionID: "s1" }).then(() => { promptDone = true })
      await vi.advanceTimersByTimeAsync(249)
      expect(put).toHaveBeenCalledTimes(1)
      expect(promptDone).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await firstPrompt
      expect(promptDone).toBe(true)

      if (toolName === "shell" && refusal) mockAnswers(blockDestructive)
      const call = tool({ tool: toolName, input, sessionID: "s1" })
      const result = refusal
        ? expect(call).rejects.toThrow(refusal)
        : expect(call).resolves.toBeUndefined()
      await vi.advanceTimersByTimeAsync(250)
      await result
      expect(put).toHaveBeenCalledTimes(1) // no overlapping write or growing chain
      expect(fetchMock).toHaveBeenCalledTimes(toolName === "shell" ? 1 : 0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("Given a hung first announcement on a blocked command, When the wait expires, Then the original refusal propagates", async () => {
    vi.useFakeTimers()
    try {
      const { tool, put } = await setupV2WithAnnounce()
      put.mockImplementationOnce(() => new Promise<void>(() => {}))
      fetchMock.mockRejectedValue(new Error("fetch failed"))
      const result = expect(tool({ tool: "shell", input: { command: "ls" }, sessionID: "s1" })).rejects.toThrow(/endpoint unreachable/)
      await vi.advanceTimersByTimeAsync(250)
      await result
      expect(put).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(["resolve", "reject"])("Given a timed-out put that later %ss, When status changes repeatedly, Then writes stay serialized and coalesce to the latest line", async (settlement) => {
    vi.useFakeTimers()
    try {
      const { prompt, handlers, put } = await setupV2WithAnnounce()
      let releaseFirst: () => void
      const landed: string[] = []
      put.mockImplementation(async ({ value }: { value: string }) => { landed.push(value) })
      put.mockImplementationOnce(({ value }: { value: string }) => new Promise<void>((resolve, reject) => {
        releaseFirst = () => {
          if (settlement === "reject") reject(new Error("late failure"))
          else {
            landed.push(value)
            resolve()
          }
        }
      }))
      const firstPrompt = prompt({ sessionID: "s1" })
      await vi.advanceTimersByTimeAsync(250)
      await firstPrompt
      await handlers.setEnabled({ enabled: false })
      await handlers.setEnabled({ enabled: true })
      await handlers.setEnabled({ enabled: false })
      const repeatedPrompts = Promise.all(Array.from({ length: 20 }, () => prompt({ sessionID: "s1" })))
      await vi.advanceTimersByTimeAsync(250)
      await repeatedPrompts
      expect(put).toHaveBeenCalledTimes(1)
      expect(landed).toEqual([])

      releaseFirst!()
      await prompt({ sessionID: "s1" })
      expect(put).toHaveBeenCalledTimes(2)
      expect(put).toHaveBeenLastCalledWith({ sessionID: "s1", key: GATE_KEY, value: expect.stringMatching(/PAUSED/) })
      expect(landed.at(-1)).toMatch(/PAUSED/)
      if (settlement === "resolve") expect(landed[0]).toMatch(/judging every shell command/)
      expect(landed).toHaveLength(settlement === "resolve" ? 2 : 1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("Given a slow put, When the status changes before it lands, Then the newer line is written after it, never before", async () => {
    const { prompt, handlers, put } = await setupV2WithAnnounce()
    let releaseFirst: () => void
    put.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve
        }),
    )
    const firstPrompt = prompt({ sessionID: "s1" })
    // Let the first write actually start before the transition lands, so the
    // paused transition has to queue behind the hanging put.
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    await handlers.setEnabled({ enabled: false })
    releaseFirst!()
    await firstPrompt
    await vi.waitFor(() =>
      expect(put).toHaveBeenLastCalledWith({
        sessionID: "s1",
        key: GATE_KEY,
        value: expect.stringMatching(/PAUSED by your human/),
      }),
    )
    // The judging line landed first, the paused line second: no reordering.
    const values = put.mock.calls.map((call) => (call[0] as { value: string }).value)
    expect(values[0]).toMatch(/judging every shell command/)
    expect(values[1]).toMatch(/PAUSED/)
  })

  it("Given the seen map is full, When a session is used again, Then it survives eviction and keeps its fan-out", async () => {
    const { prompt, handlers, put } = await setupV2WithAnnounce()
    for (let i = 1; i <= 32; i++) await prompt({ sessionID: `s${i}` })
    await prompt({ sessionID: "s1" }) // refresh: s2 becomes the oldest
    await prompt({ sessionID: "s33" }) // over the cap: evicts s2, keeps s1
    put.mockClear()
    await handlers.setEnabled({ enabled: false })
    await vi.waitFor(() =>
      expect(put).toHaveBeenCalledWith({
        sessionID: "s1",
        key: GATE_KEY,
        value: expect.stringMatching(/PAUSED/),
      }),
    )
    expect(put.mock.calls.some((call) => (call[0] as { sessionID: string }).sessionID === "s2")).toBe(false)
  })

  it("Given SYSTEMONE_ANNOUNCE=0, When setup and a tool call run, Then nothing is announced", async () => {
    vi.stubEnv("SYSTEMONE_ANNOUNCE", "0")
    const { tool, sessionHook, put } = await setupV2WithAnnounce()
    expect(sessionHook).not.toHaveBeenCalled()
    await tool({ tool: "shell", input: { command: "ls" }, sessionID: "s1" })
    expect(put).not.toHaveBeenCalled()
  })

  it("Given a build without the instructions API, When setup runs, Then gating is unaffected", async () => {
    const mod = await import("./opencode.ts")
    const toolHook = vi.fn().mockResolvedValue({ dispose: async () => {} })
    await mod.default.setup({
      location: { directory: dir },
      tool: { hook: toolHook },
      session: { hook: vi.fn(), instructions: {} },
    } as never)
    const tool = toolHook.mock.calls[0][1] as AnnounceToolHook
    await expect(tool({ tool: "shell", input: { command: "ls" }, sessionID: "s1" })).resolves.toBeUndefined()
    expect(sentRequest(0).url).toBe(`${ENDPOINT}/v1/systemone`)
  })
})
