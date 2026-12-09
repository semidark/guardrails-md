/**
 * guardrails-md for Claude Code: a hooks module loaded in-process from
 * hooks/hooks.json. A hooks module runs without Node and imports only files
 * of the plugin, so it cannot share core.ts (node:fs, fetch). The judgment
 * logic it needs — questions, decide(), block wording, cooldown math, path
 * matching — is shared through the dependency-free hooks/questions.ts and
 * hooks/engine.ts, imported here directly. What stays in this file is the
 * harness wiring: $.env / $.fs / $.http access, the frozen session snapshot,
 * the fail-closed ordering, and the live off-check.
 *
 * session.start snapshots GUARDRAILS.md (then .claude/GUARDRAILS.md, then the
 * legacy lowercase files), the session root and every variable below; it fires
 * once per session and not on compaction, and a missing snapshot denies —
 * except that SYSTEMONE_GATE=off is re-read live in each tool handler and
 * passes first: off means off, even when session.start did not run.
 * tool.call judges Bash, and Monitor when it runs a shell `command`, and
 * deterministically refuses Edit, Write and NotebookEdit on protected paths —
 * no model call, no threshold, no cooldown — answering { deny } on a block.
 *
 * Fail-closed: the engine skips a hook that throws or overruns and lets the
 * call through, so .catch denies instead. The endpoint call is raced
 * against a 5 s $.clock.sleep, as the SDK times out in opencode and pi:
 * waiting on $.http.fetch does not count against the hook's budget.
 *
 * Self-hosted only — no vendor defaults: SYSTEMONE_BASE_URL, SYSTEMONE_API_KEY
 * and SYSTEMONE_MODEL must all be set, or every Bash command is denied
 * (fail-closed) and no request is made. SYSTEMONE_FAIL_OPEN=1 covers transient
 * endpoint errors only, never missing configuration. The escalating cooldown
 * is opt-in: SYSTEMONE_COOLDOWN=1.
 *
 * No audit log: $.fs cannot append.
 */
import type { Register } from "claude-code"
import { buildQuestions } from "./questions.ts"
import {
  DECAY_MS,
  SCRIPT_BYTES_MAX,
  SCRIPT_FILES_MAX,
  TIMEOUT_MS,
  backoffMs,
  blockMessage,
  buildStateText,
  cooldownReason,
  decide,
  endpointFailure,
  gatewayRoot,
  isEnabled,
  matchProtected,
  notConfiguredReason,
  parseThreshold,
  scriptPath,
  scriptSection,
  truncationWarning,
  truncateGuardrails,
  verdictFrom,
} from "./engine.ts"

const HARNESS = "claude"
// Capitalised canonical names first; the lowercase legacy files are the fallback.
const GUARDRAIL_PATHS = ["GUARDRAILS.md", ".claude/GUARDRAILS.md", "guardrails.md", ".claude/guardrails.md"]

// --- cooldown ---------------------------------------------------------------
// Circumvention cooldown (opt-in, SYSTEMONE_COOLDOWN=1): the doubling backoff
// math, the decay constant and the cooldown wording live in engine.ts
// (backoffMs, DECAY_MS, cooldownReason), shared with core.ts. What stays here
// is the per-session state container: a new session or a mod reload resets it.

function createCooldown() {
  let blockCount = 0
  let lastBlockAt = 0
  let cooldownUntil = 0

  function effectiveBlocks(now: number): number {
    if (blockCount === 0 || lastBlockAt === 0) return 0
    return Math.max(0, blockCount - Math.floor((now - lastBlockAt) / DECAY_MS))
  }

  function register(): void {
    const now = Date.now()
    blockCount = effectiveBlocks(now) + 1
    lastBlockAt = now
    cooldownUntil = now + backoffMs(blockCount)
  }

  function reason(): string | null {
    const remainingMs = cooldownUntil - Date.now()
    if (remainingMs <= 0) return null
    return cooldownReason(blockCount, remainingMs, HARNESS)
  }

  return { register, reason }
}

// --- protected paths --------------------------------------------------------
// A deterministic deny sits in front of the model: a write to a protected
// path is a rule, not a verdict — the cooldown counter stays untouched, an
// agent that retries pays nothing. The list and the pure matching live in
// engine.ts (PROTECTED_PATHS, matchProtected), shared with core.ts; what
// stays here is the harness I/O: resolving paths through $.fs.

function protectedMessage(entry: string): string {
  return (
    `SystemOne-gate: protected file — ${entry}\n` +
    `  Policy and harness configuration are edited by your human, not the agent.\n` +
    `  Ask them to make the change and restart ${HARNESS}.`
  )
}

// Where the path lands, every symlink followed — including for a file that
// does not exist yet: the nearest existing ancestor is resolved and the tail
// appended, as core.ts's walk does. null when nothing resolves (an odd
// spelling, a dangling link), and the guard then denies: the engine denies
// without a realPath too.
function placeable(path: string): boolean {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
  const name = path.slice(cut + 1)
  return (
    !/^[A-Za-z]:(?![\\/])/.test(path) &&
    !/^[\\/][\\/]/.test(path) &&
    !/^[A-Za-z]:/.test(name) &&
    name !== "" &&
    name !== "." &&
    name !== ".."
  )
}

async function place(
  $: { fs: { stat(path: string, options: { resolve: boolean }): Promise<{ realPath?: string } | undefined> } },
  path: string,
): Promise<string | null> {
  if (!placeable(path)) return null
  const tail: string[] = []
  let target = path
  for (;;) {
    const own = await $.fs.stat(target, { resolve: true }).catch(() => undefined)
    if (own) {
      if (own.realPath === undefined) return null
      let real = own.realPath.replace(/[\\/]+$/, "")
      for (const name of tail) real = `${real}/${name}`
      return real
    }
    const stripped = target.replace(/[\\/]+$/, "")
    const cut = Math.max(stripped.lastIndexOf("/"), stripped.lastIndexOf("\\"))
    const name = stripped.slice(cut + 1)
    if (cut < 0 || name === "" || name === "." || name === ".." || /^[A-Za-z]:/.test(name)) return null
    tail.unshift(name)
    target = stripped.slice(0, cut + 1)
  }
}

// --- the module -------------------------------------------------------------

interface Session {
  guardrails: string | null
  key: string
  baseURL: string
  model: string
  missing: string[]
  threshold: number
  failOpen: boolean
  cooldownEnabled: boolean
  off: boolean
  cwd: string
  root: string
  warnings: string[]
  cooldown: ReturnType<typeof createCooldown>
}

class EndpointError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`System One endpoint answered ${status}: ${body.slice(0, 120)}`)
  }
}

async function firstReadable(read: (path: string) => Promise<string>, paths: string[]): Promise<string | null> {
  for (const path of paths) {
    try {
      return await read(path)
    } catch {}
  }
  return null
}

export const register: Register = (on) => {
  let session: Session | null = null

  on("session.start", async ($, e, next) => {
    const raw = await firstReadable((path) => $.fs.read(path), GUARDRAIL_PATHS.map((p) => `${e.cwd}/${p}`))
    const guardrails = raw === null ? null : truncateGuardrails(raw)
    const rootStat = await $.fs.stat(e.cwd, { resolve: true }).catch(() => undefined)
    const threshold = parseThreshold(await $.env.get("SYSTEMONE_THRESHOLD"))
    const baseURLRaw = (await $.env.get("SYSTEMONE_BASE_URL")) ?? ""
    const key = (await $.env.get("SYSTEMONE_API_KEY")) ?? ""
    const model = (await $.env.get("SYSTEMONE_MODEL")) ?? ""
    const missing: string[] = []
    if (!baseURLRaw.trim()) missing.push("SYSTEMONE_BASE_URL")
    if (!key.trim()) missing.push("SYSTEMONE_API_KEY")
    if (!model.trim()) missing.push("SYSTEMONE_MODEL")
    session = {
      cwd: e.cwd,
      root: rootStat?.realPath && rootStat.realPath !== "" ? rootStat.realPath : e.cwd,
      guardrails,
      key,
      baseURL: gatewayRoot(baseURLRaw) ?? "",
      model,
      missing,
      threshold: threshold.value,
      failOpen: isEnabled(await $.env.get("SYSTEMONE_FAIL_OPEN")),
      cooldownEnabled: isEnabled(await $.env.get("SYSTEMONE_COOLDOWN")),
      off: (await $.env.get("SYSTEMONE_GATE")) === "off",
      warnings: [threshold.warning, truncationWarning(guardrails)].filter((w): w is string => w !== undefined),
      cooldown: createCooldown(),
    }
    for (const warning of session.warnings) $.ui.toast(warning)
    if (!session.off && missing.length > 0) {
      $.ui.toast(
        `guardrails-md: not configured — ${missing.join(", ")} missing. Every Bash command will be blocked (fail-closed).`,
      )
    }
    return next(e)
  })

  on("tool.call", { tool: ["Bash", "Monitor"] }, async ($, e, next) => {
    if (e.command === undefined) return next(e)
    // Off means off: the human's SYSTEMONE_GATE=off is re-read live and passes
    // before the fail-closed "no frozen policy" deny, so a missed session.start
    // cannot block a session the human disabled. The only deviation from the
    // frozen mirror — see the header note.
    if ((await $.env.get("SYSTEMONE_GATE")) === "off") return next(e)
    if (!session) return { deny: "SystemOne-gate: no frozen policy — session.start did not run. Restart Claude Code (fail-closed)." }
    const s = session
    const command = e.command.trim()
    if (s.off || !command) return next(e)
    const deny = (reason: string) => ({ deny: [reason, ...s.warnings.map((w) => `  ${w}`)].join("\n") })
    // No endpoint, no pass. Missing configuration is an operator error, not
    // a transient failure, so FAIL_OPEN does not cover it: without a fully
    // configured self-hosted endpoint nothing is judged and nothing is sent.
    if (s.missing.length > 0) return deny(notConfiguredReason(s.missing, HARNESS))
    if (s.cooldownEnabled) {
      const cooling = s.cooldown.reason()
      if (cooling) return { deny: cooling }
    }

    const scripts: string[] = []
    for (const token of command.split(/\s+/)) {
      if (scripts.length >= SCRIPT_FILES_MAX) break
      const path = scriptPath(token)
      if (!path) continue
      try {
        const st = await $.fs.stat(path)
        if (st.kind !== "file" || st.size > SCRIPT_BYTES_MAX) continue
        const section = scriptSection(path, await $.fs.read(path))
        if (section) scripts.push(section)
      } catch {}
    }

    let answers: unknown
    const stop = new AbortController()
    try {
      const timeout = $.clock.sleep(TIMEOUT_MS, { signal: AbortSignal.any([stop.signal, next.signal]) }).then(() => {
        throw new Error(`System One endpoint timed out after ${TIMEOUT_MS} ms`)
      })
      timeout.catch(() => {})
      const res = await Promise.race([
        $.http.fetch(`${s.baseURL}/v1/systemone`, {
          method: "POST",
          headers: { Authorization: `Bearer ${s.key}`, Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({
            state: { text: buildStateText(command, scripts.join("\n"), s.guardrails) },
            questions: buildQuestions(!!s.guardrails),
            model: s.model,
          }),
        }),
        timeout,
      ])
      if (!res.ok) throw new EndpointError(res.status, res.text)
      answers = JSON.parse(res.text).answers
    } catch (err) {
      if (s.failOpen) return next(e)
      return deny(endpointFailure(command, err))
    } finally {
      stop.abort()
    }

    const outcome = decide(verdictFrom(answers), !!s.guardrails, s.threshold)
    if (outcome.decision === "allow") return next(e)
    if (s.cooldownEnabled) s.cooldown.register()
    return deny(blockMessage(outcome, !!s.guardrails, s.threshold, HARNESS) + `\n  ${command.slice(0, 200)}`)
  }).catch(($, e, next) => ({
    deny: `SystemOne-gate: the gate failed (${next.error.kind}${next.error.message ? `: ${next.error.message}` : ""}) — command blocked (fail-closed).`,
  }))

  on("tool.call", { tool: ["Edit", "Write", "NotebookEdit"] }, async ($, e, next) => {
    if ((await $.env.get("SYSTEMONE_GATE")) === "off") return next(e)
    if (!session) return { deny: "SystemOne-gate: no frozen policy — session.start did not run. Restart Claude Code (fail-closed)." }
    const s = session
    if (s.off) return next(e)
    const target = e.tool === "NotebookEdit" ? e.notebook_path : e.file_path
    if (typeof target !== "string" || target === "") return next(e)
    const placed = await place($, target)
    if (placed === null) {
      return {
        deny:
          `SystemOne-gate: cannot resolve ${JSON.stringify(target)} — edit blocked (fail-closed).\n` +
          `  The path could not be checked against the protected list.`,
      }
    }
    const hit = matchProtected(s.root, placed) ?? matchProtected(s.cwd, target)
    if (hit === null) return next(e)
    return { deny: [protectedMessage(hit), ...s.warnings.map((w) => `  ${w}`)].join("\n") }
  }).catch(($, e, next) => ({
    deny: `SystemOne-gate: the gate failed (${next.error.kind}${next.error.message ? `: ${next.error.message}` : ""}) — edit blocked (fail-closed).`,
  }))
}
