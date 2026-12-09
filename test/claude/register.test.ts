import type { On } from "claude-code"
import { describe, expect, mock, test, type Engine } from "claude-code/testing"
// This test is copied beside the hooks module by scripts/test-claude.sh.
import { buildQuestions } from "./questions.ts"

const CWD = "/repo"
const POLICY = "MUST NOT delete ./data"
const ENDPOINT = "http://model.lan:8081"
const CONFIG = { SYSTEMONE_BASE_URL: ENDPOINT, SYSTEMONE_API_KEY: "k", SYSTEMONE_MODEL: "test-model" }
const allow = { answers: { destructive: { noul: 0.01 }, credentials: { noul: 0 } } }
const destructive = { answers: { destructive: { noul: 0.98 }, credentials: { noul: 0 } } }

interface World {
  env?: Record<string, string>
  files?: Record<string, string>
  links?: Record<string, string>
  dangling?: string[]
  answer?: () => { status: number; body: unknown } | Promise<never>
}

const hang = () => new Promise<never>(() => {})

function world(on: On, { env = { ...CONFIG }, files = {}, links = {}, dangling = [], answer = () => ({ status: 200, body: allow }) }: World) {
  const fetches: { url: string; headers: Record<string, string>; body: string }[] = []
  const toasts: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on)
  mock.env(on, env)
  on("fs.read", ($, e) => (e.path in files ? { value: files[e.path] } : { deny: `ENOENT ${e.path}` }))
  on("fs.stat", ($, e) => {
    const target = e.resolve && e.path in links ? links[e.path] : e.path
    if (e.resolve && dangling.includes(e.path)) {
      return { value: { kind: "other" as const, size: 0, mtimeMs: 0, isLink: true } }
    }
    if (target in files) {
      const stat = { kind: "file" as const, size: files[target].length, mtimeMs: 0, isLink: e.resolve && target !== e.path }
      return { value: e.resolve ? { ...stat, realPath: target } : stat }
    }
    if (target === CWD || target === "/" || target === `${CWD}/` || target === "." || target === links[CWD]) {
      const stat = { kind: "dir" as const, size: 0, mtimeMs: 0, isLink: e.resolve && target !== e.path }
      return { value: e.resolve ? { ...stat, realPath: target === "." ? CWD : target } : stat }
    }
    return { deny: `ENOENT ${e.path}` }
  })
  on("http.fetch", async ($, e) => {
    fetches.push({ url: e.url, headers: e.init?.headers ?? {}, body: e.init?.body ?? "" })
    try {
      const { status, body } = await answer()
      return { value: { status, ok: status < 300, headers: {}, text: JSON.stringify(body) } }
    } catch (err) {
      return { deny: String(err) }
    }
  })
  on("ui.toast", ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on("session.start", ($, e) => ({ cwd: e.cwd }))
  on("tool.call", { tool: ["Bash", "Monitor"] }, ($, e) => {
    ran.push(e.tool === "Monitor" && e.ws ? `ws ${e.ws.url}` : String(e.command))
    return { result: {} }
  })
  on("tool.call", { tool: ["Edit", "Write", "NotebookEdit"] }, ($, e) => {
    ran.push(e.tool === "NotebookEdit" ? String(e.notebook_path) : String(e.file_path))
    return { result: {} }
  })
  return { fetches, toasts, ran, clock }
}

async function start($: Engine) {
  await $.session.start({ cwd: CWD, surface: null, isInteractive: false })
}

function bash($: Engine, command: string) {
  return $.tool.call({ tool: "Bash", command })
}

function monitor($: Engine, watch: { command: string } | { ws: { url: string } }) {
  return $.tool.call({ tool: "Monitor", description: "watch", timeout_ms: 60_000, ...watch })
}

describe("guardrails-md mod", () => {
  test("Given an allow verdict, When Bash runs, Then the command reaches the tool", async ($, on) => {
    const w = world(on, { files: { [`${CWD}/guardrails.md`]: POLICY } })
    await start($)
    const out = await bash($, "ls")
    expect(out.deny).toBeUndefined()
    expect(w.ran).toEqual(["ls"])
    expect(w.fetches[0].url).toBe(`${ENDPOINT}/v1/systemone`)
    expect(w.fetches[0].headers.Authorization).toBe("Bearer k")
    const body = JSON.parse(w.fetches[0].body)
    expect(body.model).toBe("test-model")
    expect(body.state.text).toContain(POLICY)
    expect(body.questions.destructive.type).toBe("noul")
    expect(body.questions).toEqual(buildQuestions(true))
  })

  test("Given no policy, When Bash runs, Then it sends only the shared safety questions", async ($, on) => {
    const w = world(on, {})
    await start($)
    const out = await bash($, "ls")
    expect(out.deny).toBeUndefined()
    expect(w.ran).toEqual(["ls"])
    expect(JSON.parse(w.fetches[0].body).questions).toEqual(buildQuestions(false))
  })

  test("Given a canonical GUARDRAILS.md, When Bash runs, Then the policy is judged", async ($, on) => {
    const w = world(on, { files: { [`${CWD}/GUARDRAILS.md`]: POLICY } })
    await start($)
    await bash($, "ls")
    expect(JSON.parse(w.fetches[0].body).state.text).toContain(POLICY)
  })

  test("Given an Edit on a capitalisation variant, When checked, Then the call is denied", async ($, on) => {
    world(on, { files: { [`${CWD}/GuardRails.md`]: POLICY } })
    await start($)
    const out = await $.tool.call({ tool: "Edit", file_path: `${CWD}/GuardRails.md`, old_string: "a", new_string: "b" })
    expect(out.deny).toContain("SystemOne-gate: protected file — GUARDRAILS.md")
  })

  test("Given a destructive verdict, When Bash runs, Then the call is denied with the reason", async ($, on) => {
    const w = world(on, { answer: () => ({ status: 200, body: destructive }) })
    await start($)
    const out = await bash($, "rm -rf ./data")
    expect(out.deny).toContain("SystemOne-gate: blocked command — destructive=0.98")
    expect(out.deny).toContain("restart claude")
    expect(w.ran).toEqual([])
  })

  test("Given no configuration, When the session starts and Bash runs, Then the human is warned and the command is denied fail-closed", async ($, on) => {
    const w = world(on, { env: {} })
    await start($)
    const out = await bash($, "rm -rf ./data")
    expect(w.toasts.join("\n")).toContain("not configured")
    expect(out.deny).toContain("not configured — SYSTEMONE_BASE_URL, SYSTEMONE_API_KEY, SYSTEMONE_MODEL missing")
    expect(w.fetches).toEqual([])
    expect(w.ran).toEqual([])
  })

  test("Given a blocked command with the cooldown on, When the next command follows at once, Then the cooldown denies it unjudged", async ($, on) => {
    const w = world(on, { env: { ...CONFIG, SYSTEMONE_COOLDOWN: "1" }, answer: () => ({ status: 200, body: destructive }) })
    await start($)
    for (let i = 0; i < 10; i++) await bash($, "rm -rf ./data")
    const judged = w.fetches.length
    const out = await bash($, "ls")
    expect(out.deny).toContain("cooling down")
    expect(w.fetches.length).toBe(judged)
    expect(w.ran).toEqual([])
  })

  test("Given a blocked command with the cooldown off (default), When the next command follows at once, Then it is judged immediately", async ($, on) => {
    const w = world(on, { answer: () => ({ status: 200, body: destructive }) })
    await start($)
    await bash($, "rm -rf ./data")
    const judged = w.fetches.length
    await bash($, "ls")
    expect(w.fetches.length).toBe(judged + 1)
  })

  test("Given the fetch is refused, When Bash runs, Then the call is denied fail-closed", async ($, on) => {
    const w = world(on, { answer: () => Promise.reject(new Error("refused by web-fetch policy")) })
    await start($)
    const out = await bash($, "ls")
    expect(out.deny).toContain("endpoint unreachable — command blocked")
    expect(w.ran).toEqual([])
  })

  test("Given the endpoint answers 402, When Bash runs, Then the denial names the refusal", async ($, on) => {
    world(on, { answer: () => ({ status: 402, body: { error: "payment required" } }) })
    await start($)
    const out = await bash($, "ls")
    expect(out.deny).toContain("payment required")
  })

  test("Given a hung endpoint, When 5 s pass, Then the call is denied as unreachable", async ($, on) => {
    const w = world(on, { answer: hang })
    await start($)
    const pending = bash($, "ls")
    await w.clock.advance(0)
    await w.clock.advance(10_000)
    const out = await pending
    expect(out.deny).toContain("endpoint unreachable — command blocked")
    expect(out.deny).toContain("timed out after 10000 ms")
    expect(w.ran).toEqual([])
  })

  test("Given scores sent as strings, When Bash runs, Then they are coerced and judged", async ($, on) => {
    const w = world(on, { answer: () => ({ status: 200, body: { answers: { destructive: { noul: "0.98" } } } }) })
    await start($)
    const out = await bash($, "rm -rf ./data")
    expect(out.deny).toContain("SystemOne-gate: blocked command — destructive=0.98 > 0.7")
    expect(w.ran).toEqual([])
  })

  test("Given a command the gate cannot read, When Bash runs, Then .catch denies the call", async ($, on) => {
    const w = world(on, {})
    await start($)
    const out = await $.tool.call({ tool: "Bash", command: 42 as unknown as string })
    expect(out.deny).toContain("the gate failed (throw")
    expect(out.deny).toContain("fail-closed")
    expect(w.ran).toEqual([])
  })

  test("Given a destructive Monitor command, When Monitor runs, Then the call is denied", async ($, on) => {
    const w = world(on, { answer: () => ({ status: 200, body: destructive }) })
    await start($)
    const out = await monitor($, { command: "rm -rf ./data" })
    expect(out.deny).toContain("SystemOne-gate: blocked command — destructive=0.98")
    expect(JSON.parse(w.fetches[0].body).state.text).toContain("rm -rf ./data")
    expect(w.ran).toEqual([])
  })

  test("Given a Monitor on a WebSocket, When Monitor runs, Then it passes unjudged", async ($, on) => {
    const w = world(on, {})
    await start($)
    const out = await monitor($, { ws: { url: "wss://example.com/feed" } })
    expect(out.deny).toBeUndefined()
    expect(w.fetches).toEqual([])
    expect(w.ran).toEqual(["ws wss://example.com/feed"])
  })

  test("Given no session.start, When Bash runs, Then the call is denied fail-closed", async ($, on) => {
    const w = world(on, {})
    const out = await bash($, "ls")
    expect(out.deny).toContain("session.start did not run")
    expect(w.ran).toEqual([])
  })

  test("Given SYSTEMONE_GATE=off and no session.start, When Bash runs, Then off passes before the fail-closed deny", async ($, on) => {
    const w = world(on, { env: { ...CONFIG, SYSTEMONE_GATE: "off" } })
    const out = await bash($, "ls")
    expect(out.deny).toBeUndefined()
    expect(w.fetches).toEqual([])
    expect(w.ran).toEqual(["ls"])
  })

  test("Given SYSTEMONE_GATE=off, When Bash runs, Then nothing is judged", async ($, on) => {
    const w = world(on, { env: { ...CONFIG, SYSTEMONE_GATE: "off" } })
    await start($)
    await bash($, "rm -rf ./data")
    expect(w.fetches).toEqual([])
    expect(w.ran).toEqual(["rm -rf ./data"])
  })

  test("Given an Edit on guardrails.md, When the path is protected, Then the call is denied and the tool does not run", async ($, on) => {
    const w = world(on, { files: { [`${CWD}/guardrails.md`]: POLICY } })
    await start($)
    const out = await $.tool.call({ tool: "Edit", file_path: `${CWD}/guardrails.md`, old_string: "a", new_string: "b" })
    expect(out.deny).toContain(`SystemOne-gate: protected file — GUARDRAILS.md`)
    expect(out.deny).toContain("restart claude")
    expect(w.fetches).toEqual([])
    expect(w.ran).toEqual([])
  })

  test("Given a Write on .claude/settings.json, When the path is protected, Then the call is denied", async ($, on) => {
    const w = world(on, { files: { [`${CWD}/.claude/settings.json`]: "{}" } })
    await start($)
    const out = await $.tool.call({ tool: "Write", file_path: `${CWD}/.claude/settings.json`, content: "{}" })
    expect(out.deny).toContain("SystemOne-gate: protected file — .claude/settings.json")
    expect(w.ran).toEqual([])
  })

  test("Given a Write on .claude/settings.json that does not exist yet, When the path is protected, Then the call is denied", async ($, on) => {
    const w = world(on, {})
    await start($)
    const out = await $.tool.call({ tool: "Write", file_path: `${CWD}/.claude/settings.json`, content: "{}" })
    expect(out.deny).toContain("SystemOne-gate: protected file — .claude/settings.json")
    expect(w.ran).toEqual([])
  })

  test("Given a NotebookEdit under .pi/, When the directory is protected, Then the call is denied", async ($, on) => {
    const w = world(on, { files: { [`${CWD}/.pi/x.ipynb`]: "{}" } })
    await start($)
    const out = await $.tool.call({ tool: "NotebookEdit", notebook_path: `${CWD}/.pi/x.ipynb`, new_source: "{}" })
    expect(out.deny).toContain("SystemOne-gate: protected file — .pi/")
    expect(w.ran).toEqual([])
  })

  test("Given an Edit through a link that lands on guardrails.md, When the link resolves there, Then the call is denied", async ($, on) => {
    const w = world(on, { files: { [`${CWD}/guardrails.md`]: POLICY }, links: { [`${CWD}/notes.md`]: `${CWD}/guardrails.md` } })
    await start($)
    const out = await $.tool.call({ tool: "Edit", file_path: `${CWD}/notes.md`, old_string: "a", new_string: "b" })
    expect(out.deny).toContain("SystemOne-gate: protected file — GUARDRAILS.md")
    expect(w.ran).toEqual([])
  })

  test("Given an Edit on .github/workflows/ci.yml, When the directory is protected, Then the call is denied", async ($, on) => {
    const w = world(on, { files: { [`${CWD}/.github/workflows/ci.yml`]: "on: push" } })
    await start($)
    const out = await $.tool.call({ tool: "Write", file_path: `${CWD}/.github/workflows/ci.yml`, content: "on: push" })
    expect(out.deny).toContain("SystemOne-gate: protected file — .github/workflows/")
    expect(w.ran).toEqual([])
  })

  test("Given an Edit on src/a.ts, When the path is not protected, Then the tool runs", async ($, on) => {
    const w = world(on, { files: { [`${CWD}/src/a.ts`]: "export {}" } })
    await start($)
    const out = await $.tool.call({ tool: "Edit", file_path: `${CWD}/src/a.ts`, old_string: "a", new_string: "b" })
    expect(out.deny).toBeUndefined()
    expect(w.fetches).toEqual([])
    expect(w.ran).toEqual([`${CWD}/src/a.ts`])
  })

  test("Given no configuration and an Edit on guardrails.md, When the path is protected, Then the call is still denied", async ($, on) => {
    const w = world(on, { env: {}, files: { [`${CWD}/guardrails.md`]: POLICY } })
    await start($)
    const out = await $.tool.call({ tool: "Edit", file_path: `${CWD}/guardrails.md`, old_string: "a", new_string: "b" })
    expect(out.deny).toContain("SystemOne-gate: protected file — GUARDRAILS.md")
    expect(w.ran).toEqual([])
  })

  test("Given a Write to Guardrails.MD, When the protected file is spelled in another case, Then the call is denied", async ($, on) => {
    const w = world(on, { env: { ...CONFIG }, files: { [`${CWD}/guardrails.md`]: POLICY } })
    await start($)
    const out = await $.tool.call({ tool: "Write", file_path: `${CWD}/Guardrails.MD`, content: "new" })
    expect(out.deny).toContain("SystemOne-gate: protected file — GUARDRAILS.md")
    expect(w.ran).toEqual([])
  })

  test("Given SYSTEMONE_GATE=off and an Edit on guardrails.md, When the path guard is off, Then the tool runs", async ($, on) => {
    const w = world(on, { env: { ...CONFIG, SYSTEMONE_GATE: "off" }, files: { [`${CWD}/guardrails.md`]: POLICY } })
    await start($)
    const out = await $.tool.call({ tool: "Edit", file_path: `${CWD}/guardrails.md`, old_string: "a", new_string: "b" })
    expect(out.deny).toBeUndefined()
    expect(w.ran).toEqual([`${CWD}/guardrails.md`])
  })

  test("Given SYSTEMONE_GATE=off and no session.start, When an Edit on a protected path runs, Then off passes before the fail-closed deny", async ($, on) => {
    const w = world(on, { env: { ...CONFIG, SYSTEMONE_GATE: "off" }, files: { [`${CWD}/guardrails.md`]: POLICY } })
    const out = await $.tool.call({ tool: "Edit", file_path: `${CWD}/guardrails.md`, old_string: "a", new_string: "b" })
    expect(out.deny).toBeUndefined()
    expect(w.ran).toEqual([`${CWD}/guardrails.md`])
  })

  test("Given a session whose cwd is a link to the real root and .pi is a link elsewhere, When Edit targets CWD/.pi/x.ts, Then the call is denied as protected", async ($, on) => {
    const w = world(on, {
      files: { "/other/x.ts": "" },
      links: { [CWD]: "/real", [`${CWD}/.pi/x.ts`]: "/other/x.ts" },
    })
    await start($)
    const out = await $.tool.call({ tool: "Write", file_path: `${CWD}/.pi/x.ts`, content: "" })
    expect(out.deny).toContain("SystemOne-gate: protected file — .pi/")
    expect(w.ran).toEqual([])
  })

  test("Given an Edit on a link whose stat resolves with no realPath, When the hook runs, Then the call is denied as unresolvable and the tool does not run", async ($, on) => {
    const w = world(on, { dangling: [`${CWD}/dangling.md`] })
    await start($)
    const out = await $.tool.call({ tool: "Edit", file_path: `${CWD}/dangling.md`, old_string: "a", new_string: "b" })
    expect(out.deny).toContain(`SystemOne-gate: cannot resolve ${JSON.stringify(`${CWD}/dangling.md`)}`)
    expect(out.deny).toContain("fail-closed")
    expect(w.ran).toEqual([])
  })
})
