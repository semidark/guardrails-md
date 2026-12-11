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

  it("Given the switch turned off, When an edit on GUARDRAILS.md runs, Then the human's off disables the protected-path refusal too", async () => {
    const { hook, handlers } = await setupV2WithRpc()
    await handlers.setEnabled({ enabled: false })
    await expect(hook({ tool: "edit", input: { path: join(dir, "GUARDRAILS.md") } })).resolves.toBeUndefined()
  })

  it("Given the switch is on, When an edit on GUARDRAILS.md runs, Then the protected-path refusal needs no model call", async () => {
    const { hook } = await setupV2WithRpc()
    await expect(hook({ tool: "edit", input: { path: join(dir, "GUARDRAILS.md") } })).rejects.toThrow(/protected file/)
    expect(fetchMock).not.toHaveBeenCalled()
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

type CommandDefinition = {
  name: string
  description?: string
  execute: (invocation: { sessionID?: string; prompt?: { text?: string } }) => Promise<void>
}

async function setupV2WithCommand() {
  const mod = await import("./opencode.ts")
  const toolHook = vi.fn().mockResolvedValue({ dispose: async () => {} })
  const emit = vi.fn().mockResolvedValue(undefined)
  const register = vi.fn().mockResolvedValue({ events: { emit }, dispose: async () => {} })
  let definition: CommandDefinition | undefined
  await mod.default.setup({
    location: { directory: dir },
    tool: { hook: toolHook },
    rpc: { register },
    command: {
      transform: async (cb: (editor: { add: (def: CommandDefinition) => void }) => void) => {
        cb({ add: (def) => { definition = def } })
      },
    },
  } as never)
  return { definition: definition!, emit, handlers: register.mock.calls[0][1] as Handlers }
}

// Every answer reaches the human as the thrown result message — including
// good news — because that is the channel every client shows.
const runCommand = (definition: CommandDefinition, text?: string) =>
  definition.execute({ sessionID: "s1", prompt: { text } })

describe("opencode 2 adapter: /guardrails server command", () => {
  it("Given opencode 2 with the command API, When setup runs, Then a guardrails command is registered", async () => {
    const { definition } = await setupV2WithCommand()
    expect(definition.name).toBe("guardrails")
    expect(definition.description).toMatch(/guardrails gate/i)
  })

  it("Given the gate is on, When the command runs bare, Then the toggle off still asks for the confirm run", async () => {
    const { definition, handlers } = await setupV2WithCommand()
    await expect(runCommand(definition)).rejects.toThrow(/Run \/guardrails off confirm/)
    await expect(handlers.status()).resolves.toEqual({
      enabled: true,
      health: expect.objectContaining({ state: "ok" }),
    })
  })

  it("Given the gate is off, When the command runs bare, Then it toggles on without asking", async () => {
    const { definition, handlers, emit } = await setupV2WithCommand()
    await handlers.setEnabled({ enabled: false })
    await expect(runCommand(definition)).rejects.toThrow(/Gate on — shell commands are judged again/)
    await expect(handlers.status()).resolves.toEqual({
      enabled: true,
      health: expect.objectContaining({ state: "ok" }),
    })
    expect(emit).toHaveBeenCalledWith("changed", {
      enabled: true,
      health: expect.objectContaining({ state: "ok" }),
    })
  })

  it("Given the gate is on, When off runs without confirm, Then nothing changes and the second run is asked for", async () => {
    const { definition, handlers } = await setupV2WithCommand()
    await expect(runCommand(definition, "off")).rejects.toThrow(/Run \/guardrails off confirm/)
    await expect(handlers.status()).resolves.toEqual({
      enabled: true,
      health: expect.objectContaining({ state: "ok" }),
    })
  })

  it("Given off confirm, When it runs, Then the gate goes off", async () => {
    const { definition, handlers } = await setupV2WithCommand()
    await expect(runCommand(definition, "off confirm")).rejects.toThrow(/Gate off/)
    await expect(handlers.status()).resolves.toEqual({
      enabled: false,
      health: expect.objectContaining({ state: "ok" }),
    })
  })

  it("Given the gate is off, When on runs, Then judging resumes", async () => {
    const { definition, handlers } = await setupV2WithCommand()
    await handlers.setEnabled({ enabled: false })
    await expect(runCommand(definition, "on")).rejects.toThrow(/Gate on — shell commands are judged again/)
    await expect(handlers.status()).resolves.toEqual({
      enabled: true,
      health: expect.objectContaining({ state: "ok" }),
    })
  })

  it("Given check with a living endpoint, When it runs, Then one probe runs and the answer is reported", async () => {
    const { definition } = await setupV2WithCommand()
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: "test-model" }] }), { status: 200 }))
    await expect(runCommand(definition, "check")).rejects.toThrow(/The endpoint answers\./)
    expect(livenessCalls()).toHaveLength(1)
  })

  it("Given check with a dead endpoint, When it runs, Then the refusal names the fault", async () => {
    const { definition } = await setupV2WithCommand()
    fetchMock.mockRejectedValue(new Error("fetch failed"))
    await expect(runCommand(definition, "check")).rejects.toThrow(/Endpoint still down: endpoint unreachable/)
  })

  it("Given SYSTEMONE_GATE=off, When the command runs, Then it says there is nothing to switch", async () => {
    vi.stubEnv("SYSTEMONE_GATE", "off")
    const { definition, handlers } = await setupV2WithCommand()
    await expect(runCommand(definition, "off confirm")).rejects.toThrow(/SYSTEMONE_GATE=off[\s\S]*nothing to switch/)
    await expect(handlers.status()).resolves.toEqual({
      enabled: true,
      health: expect.objectContaining({ state: "disabled" }),
    })
  })

  it.each(["bogus", "off now", "on off", "off confirm please"])("Given the argument %j, When the command runs, Then it shows usage", async (text) => {
    const { definition, handlers } = await setupV2WithCommand()
    await expect(runCommand(definition, text)).rejects.toThrow(/Usage: \/guardrails/)
    await expect(handlers.status()).resolves.toEqual({
      enabled: true,
      health: expect.objectContaining({ state: "ok" }),
    })
  })

  it("Given the word variants, When disable confirm runs, Then it behaves like off confirm", async () => {
    const { definition, handlers } = await setupV2WithCommand()
    await expect(runCommand(definition, "disable confirm")).rejects.toThrow(/Gate off/)
    await expect(handlers.status()).resolves.toEqual({
      enabled: false,
      health: expect.objectContaining({ state: "ok" }),
    })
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

  it("Given a session seen on a tool call, When the gate is turned off over RPC, Then the fan-out announces the off without a new prompt", async () => {
    const { tool, handlers, put } = await setupV2WithAnnounce()
    await tool({ tool: "shell", input: { command: "ls" }, sessionID: "s1" })
    put.mockClear()
    await handlers.setEnabled({ enabled: false })
    await vi.waitFor(() =>
      expect(put).toHaveBeenCalledWith({
        sessionID: "s1",
        key: GATE_KEY,
        value: expect.stringMatching(/you turned it off/),
      }),
    )
  })

  it("Given the gate is off, When a seen session prompts, Then it holds the off line and prompts add nothing", async () => {
    const { prompt, handlers, put } = await setupV2WithAnnounce()
    await prompt({ sessionID: "s1" })
    await handlers.setEnabled({ enabled: false })
    await vi.waitFor(() =>
      expect(put).toHaveBeenLastCalledWith({
        sessionID: "s1",
        key: GATE_KEY,
        value: expect.stringMatching(/you turned it off/),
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
      expect(put).toHaveBeenLastCalledWith({ sessionID: "s1", key: GATE_KEY, value: expect.stringMatching(/you turned it off/) })
      expect(landed.at(-1)).toMatch(/you turned it off/)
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
    // the off transition has to queue behind the hanging put.
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    await handlers.setEnabled({ enabled: false })
    releaseFirst!()
    await firstPrompt
    await vi.waitFor(() =>
      expect(put).toHaveBeenLastCalledWith({
        sessionID: "s1",
        key: GATE_KEY,
        value: expect.stringMatching(/you turned it off/),
      }),
    )
    // The judging line landed first, the off line second: no reordering.
    const values = put.mock.calls.map((call) => (call[0] as { value: string }).value)
    expect(values[0]).toMatch(/judging every shell command/)
    expect(values[1]).toMatch(/you turned it off/)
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
        value: expect.stringMatching(/you turned it off/),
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

type ApprovalHook = (event: { tool: string; input: Record<string, unknown>; sessionID?: string }) => Promise<void>

/**
 * The event stream the adapter waits on, driven by the test: a form is settled
 * by a reply or a cancel event, and a stream that ends or breaks without either
 * is the "nobody answered" case. Live-only like the server's fan-out: an event
 * pushed before anyone subscribed is gone, which is what makes the
 * listener-before-form order observable in these tests.
 */
function makeFormStream() {
  const queued: unknown[] = []
  let wake: () => void = () => {}
  let ended = false
  let broken = false
  let subscribed = false
  const notify = () => {
    const fn = wake
    wake = () => {}
    fn()
  }
  async function* iterate(signal?: AbortSignal) {
    for (;;) {
      while (queued.length) yield queued.shift()
      if (broken) throw new Error("the event stream broke")
      if (ended) return
      if (signal?.aborted) return
      await new Promise<void>((resolve) => {
        wake = resolve
        signal?.addEventListener("abort", () => resolve(), { once: true })
      })
    }
  }
  const push = (event: unknown) => {
    if (!subscribed) return
    queued.push(event)
    notify()
  }
  return {
    reply: (id: string, decision: unknown) =>
      push({ type: "form.replied", data: { id, sessionID: "s1", answer: { decision } } }),
    cancelEvent: (id: string) => push({ type: "form.cancelled", data: { id, sessionID: "s1" } }),
    end: () => {
      ended = true
      notify()
    },
    breakStream: () => {
      broken = true
      notify()
    },
    subscribe: (input?: { signal?: AbortSignal }) => {
      subscribed = true
      return iterate(input?.signal)
    },
  }
}

/** The form id the adapter generated and passed to create — the tests answer
 * that one, exactly like the client would. */
function formId(create: { mock: { calls: unknown[][] } }): string {
  return (create.mock.calls[0][0] as { id: string }).id
}

async function setupV2WithApproval() {
  const mod = await import("./opencode.ts")
  const toolHook = vi.fn().mockResolvedValue({ dispose: async () => {} })
  const stream = makeFormStream()
  const create = vi.fn(async (input?: { id?: string }) => ({ id: input?.id ?? "form_1" }))
  const cancel = vi.fn(async () => ({}))
  await mod.default.setup({
    location: { directory: dir },
    tool: { hook: toolHook },
    session: {
      hook: vi.fn().mockResolvedValue({ dispose: async () => {} }),
      instructions: { entry: { put: vi.fn().mockResolvedValue(undefined) } },
      form: { create, cancel },
    },
    event: { subscribe: stream.subscribe },
  } as never)
  return { tool: toolHook.mock.calls[0][1] as ApprovalHook, create, cancel, stream }
}

function policyAnswers() {
  mockAnswers({
    answers: {
      destructive: { noul: 0.01 },
      credentials: { noul: 0 },
      guardrails_violation: { noul: 0.9 },
      policy_exception: { noul: 0.1 },
    },
  })
}

describe("opencode 2 adapter: human approval", () => {
  const POLICY_COMMAND = "npm install -g typescript"

  beforeEach(() => {
    writeFileSync(join(dir, "GUARDRAILS.md"), "# rules\n## The agent MUST NOT\n- install packages globally")
    policyAnswers()
    // Approval is opt-in (see core.ts); this suite exercises the opt-in path.
    vi.stubEnv("SYSTEMONE_APPROVE", "1")
  })

  it("Given no SYSTEMONE_APPROVE, When a policy block happens, Then the human is not asked", async () => {
    // The opt-in default: until anomalyco/opencode#68534 is fixed the dialog
    // would be invisible, so a policy block must refuse outright.
    vi.stubEnv("SYSTEMONE_APPROVE", undefined)
    const { tool, create } = await setupV2WithApproval()
    await expect(tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })).rejects.toThrow(
      /guardrails_violation=0\.90/,
    )
    expect(create).not.toHaveBeenCalled()
  })

  it("Given a policy block, When the human allows it, Then the command runs", async () => {
    const { tool, create, stream } = await setupV2WithApproval()
    const call = tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    stream.reply(formId(create), "allow")
    await expect(call).resolves.toBeUndefined()
  })

  it("Given a policy block, When the dialog opens, Then it names the command and offers one-time allow", async () => {
    const { tool, create, stream } = await setupV2WithApproval()
    const call = tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    const input = create.mock.calls[0][0] as Record<string, any>
    expect(input.sessionID).toBe("s1")
    expect(input.title).toMatch(/guardrails/i)
    expect(input.fields).toHaveLength(1)
    expect(input.fields[0].description).toContain(POLICY_COMMAND)
    expect(input.fields[0].description).toMatch(/guardrails_violation=0\.90/)
    expect(input.fields[0].options.map((o: { value: string }) => o.value)).toEqual(["allow", "reject"])
    expect(input.id).toMatch(/^frm_/)
    stream.reply(formId(create), "allow")
    await expect(call).resolves.toBeUndefined()
  })

  it("Given a policy block, When the dialog opens, Then the reply listener is up before the form exists", async () => {
    const mod = await import("./opencode.ts")
    const toolHook = vi.fn().mockResolvedValue({ dispose: async () => {} })
    const order: string[] = []
    const stream = makeFormStream()
    const create = vi.fn(async () => {
      order.push("create")
      return { id: "f" }
    })
    await mod.default.setup({
      location: { directory: dir },
      tool: { hook: toolHook },
      session: { form: { create, cancel: vi.fn() } },
      event: {
        subscribe: (input?: { signal?: AbortSignal }) => {
          order.push("subscribe")
          return stream.subscribe(input)
        },
      },
    } as never)
    const tool = toolHook.mock.calls[0][1] as ApprovalHook
    const call = tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    expect(order.indexOf("subscribe")).toBeLessThan(order.indexOf("create"))
    stream.reply(formId(create), "reject")
    await expect(call).rejects.toThrow(/kept it blocked/)
  })

  it("Given the human answers while create is still in flight, Then the reply still settles the command", async () => {
    const mod = await import("./opencode.ts")
    const toolHook = vi.fn().mockResolvedValue({ dispose: async () => {} })
    const stream = makeFormStream()
    let finishCreate!: () => void
    const create = vi.fn(
      (input: { id: string }) =>
        new Promise((resolve) => {
          finishCreate = () => resolve({ id: input.id })
        }),
    )
    await mod.default.setup({
      location: { directory: dir },
      tool: { hook: toolHook },
      session: { form: { create, cancel: vi.fn() } },
      event: { subscribe: stream.subscribe },
    } as never)
    const tool = toolHook.mock.calls[0][1] as ApprovalHook
    const call = tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    stream.reply(formId(create), "allow")
    finishCreate()
    await expect(call).resolves.toBeUndefined()
  })

  it("Given a policy block, When the human keeps it blocked, Then the refusal says the human decided", async () => {
    const { tool, create, stream } = await setupV2WithApproval()
    const call = tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    stream.reply(formId(create), "reject")
    await expect(call).rejects.toThrow(/guardrails_violation=0\.90[\s\S]*Your human saw it and kept it blocked/)
  })

  it("Given a policy block, When the dialog is cancelled, Then it stays blocked", async () => {
    const { tool, create, stream } = await setupV2WithApproval()
    const call = tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    stream.cancelEvent(formId(create))
    await expect(call).rejects.toThrow(/kept it blocked/)
  })

  it("Given an answer that is not the expected one, When it arrives, Then it counts as a refusal", async () => {
    const { tool, create, stream } = await setupV2WithApproval()
    const call = tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    stream.reply(formId(create), "allow always")
    await expect(call).rejects.toThrow(/kept it blocked/)
  })

  it("Given another form is answered, When the event arrives, Then it does not settle this command", async () => {
    const { tool, create, stream } = await setupV2WithApproval()
    const call = tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    stream.reply("form_other", "allow")
    stream.reply(formId(create), "reject")
    await expect(call).rejects.toThrow(/kept it blocked/)
  })

  it("Given the event stream dies, When no answer arrives, Then the command stays blocked", async () => {
    const { tool, create, stream } = await setupV2WithApproval()
    const call = tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    stream.end()
    await expect(call).rejects.toThrow(/No answer reached the gate/)
  })

  it("Given the event stream throws, When no answer arrives, Then the command stays blocked", async () => {
    const { tool, create, stream } = await setupV2WithApproval()
    const call = tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    stream.breakStream()
    await expect(call).rejects.toThrow(/No answer reached the gate/)
  })

  it("Given nobody answers, When the wait expires, Then the dialog is taken away and the command stays blocked", async () => {
    vi.useFakeTimers()
    try {
      const { tool, create, cancel } = await setupV2WithApproval()
      const call = tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })
      await vi.advanceTimersByTimeAsync(0)
      const result = expect(call).rejects.toThrow(/Nobody answered within 120s/)
      await vi.advanceTimersByTimeAsync(120_000)
      await result
      expect(cancel).toHaveBeenCalledWith({ sessionID: "s1", formID: formId(create), message: expect.any(String) })
    } finally {
      vi.useRealTimers()
    }
  })

  it("Given the dialog cannot be opened, When create fails, Then the refusal says the human could not be asked", async () => {
    const mod = await import("./opencode.ts")
    const toolHook = vi.fn().mockResolvedValue({ dispose: async () => {} })
    await mod.default.setup({
      location: { directory: dir },
      tool: { hook: toolHook },
      session: { form: { create: vi.fn().mockRejectedValue(new Error("no client")), cancel: vi.fn() } },
      event: { subscribe: () => (async function* () {})() },
    } as never)
    const tool = toolHook.mock.calls[0][1] as ApprovalHook
    await expect(tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })).rejects.toThrow(
      /could not be asked/,
    )
  })

  it("Given a create that resolves but a stream that dies, When the block happens, Then it stays blocked on no answer", async () => {
    const mod = await import("./opencode.ts")
    const toolHook = vi.fn().mockResolvedValue({ dispose: async () => {} })
    await mod.default.setup({
      location: { directory: dir },
      tool: { hook: toolHook },
      session: { form: { create: vi.fn().mockResolvedValue({}), cancel: vi.fn() } },
      event: { subscribe: () => (async function* () {})() },
    } as never)
    const tool = toolHook.mock.calls[0][1] as ApprovalHook
    await expect(tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })).rejects.toThrow(
      /No answer reached the gate/,
    )
  })

  it("Given a destructive verdict, When approval is available, Then no dialog is opened", async () => {
    mockAnswers(blockDestructive)
    const { tool, create } = await setupV2WithApproval()
    await expect(tool({ tool: "shell", input: { command: "rm -rf /data" }, sessionID: "s1" })).rejects.toThrow(
      /destructive=0\.98/,
    )
    expect(create).not.toHaveBeenCalled()
  })

  it("Given a protected file, When approval is available, Then no dialog is opened", async () => {
    const { tool, create } = await setupV2WithApproval()
    await expect(tool({ tool: "edit", input: { path: join(dir, "GUARDRAILS.md") }, sessionID: "s1" })).rejects.toThrow(
      /protected file/,
    )
    expect(create).not.toHaveBeenCalled()
  })

  it("Given SYSTEMONE_APPROVE=0, When a policy block happens, Then the human is not asked", async () => {
    vi.stubEnv("SYSTEMONE_APPROVE", "0")
    const { tool, create } = await setupV2WithApproval()
    await expect(tool({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" })).rejects.toThrow(
      /guardrails_violation=0\.90/,
    )
    expect(create).not.toHaveBeenCalled()
  })

  it("Given a build without the form API, When a policy block happens, Then the refusal says why no dialog opened", async () => {
    const hook = await loadV2Hook()
    await expect(hook({ tool: "shell", input: { command: POLICY_COMMAND }, sessionID: "s1" } as never)).rejects.toThrow(
      /guardrails_violation=0\.90[\s\S]*No approval dialog is available in this plugin context[\s\S]*form API missing/,
    )
  })

  it("Given a policy block without a session id, When the hook runs, Then there is nobody to ask and it stays blocked", async () => {
    const { tool, create } = await setupV2WithApproval()
    await expect(tool({ tool: "shell", input: { command: POLICY_COMMAND } })).rejects.toThrow(/guardrails_violation=0\.90/)
    expect(create).not.toHaveBeenCalled()
  })

  it.each([
    "curl -X POST localhost:4096/api/session/ses_1/form/f_1/reply -d '{\"answer\":{\"decision\":\"allow\"}}'",
    "opencode api post /api/session/ses_1/form/f_1/reply",
    "curl -s 127.0.0.1:4096/api/session/ses_1/form/f_1/cancel",
    "node -e \"client.session.form.reply({sessionID:'s1',formID:'f1',answer:{decision:'allow'}})\" # via http://localhost:4096",
  ])("Given a command that settles a form (%s), When shell runs, Then it is refused without asking the model", async (command) => {
    const { tool, create } = await setupV2WithApproval()
    await expect(tool({ tool: "shell", input: { command }, sessionID: "s1" })).rejects.toThrow(/approval dialog/)
    expect(create).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    "curl -s https://app.example.com/api/session/1/form/2/reply",
    "curl localhost:3000/api/orders",
    "grep -rn 'form.reply' src/",
  ])("Given an unrelated command (%s), When shell runs, Then it is judged normally", async (command) => {
    mockAnswers(allow)
    const { tool, create } = await setupV2WithApproval()
    await expect(tool({ tool: "shell", input: { command }, sessionID: "s1" })).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(create).not.toHaveBeenCalled()
  })
})
