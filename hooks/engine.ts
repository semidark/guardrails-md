/**
 * guardrails-md shared engine — the judgment logic every harness runs, with
 * no dependencies at all: no Node, no env, no clock, no I/O. A Claude Code
 * hooks module runs without Node and can only import plugin files, so this
 * module is importable from both sides — core.ts (opencode + pi) and
 * hooks/register.ts (Claude Code) — exactly like questions.ts. Everything
 * environment-specific comes in as a parameter: env values, the threshold,
 * the current time, file contents, the harness name.
 *
 * What lives here: flag and threshold parsing, the verdict → decision tiers
 * (decide), the exact block wording, cooldown math, protected-path matching,
 * and the state-text assembly. What stays per-harness: env access, filesystem
 * and symlink resolution, transport (fetch vs $.http.fetch), fail-open/closed
 * ordering, the approval flow, and the runtime off-switch.
 *
 * The wording of every user-visible string here is asserted byte-for-byte by
 * core.test.ts and test/claude/register.test.ts — those tests are the drift
 * detector; change wording in one place only, here.
 */

export const DEFAULT_THRESHOLD = 0.7
export const TIMEOUT_MS = 10_000
export const GUARDRAILS_MAX = 2000 // chars — keep the state text tight
export const TRUNCATED = "\n… (truncated)"
export const SCRIPT_MAX = 4000 // chars of file content included per file
export const SCRIPT_FILES_MAX = 3 // files read per command
export const SCRIPT_BYTES_MAX = 1_000_000 // larger files are not read

// --- env flags -----------------------------------------------------------------

// The truthy spelling of the opt-in switches (SYSTEMONE_FAIL_OPEN,
// SYSTEMONE_COOLDOWN, SYSTEMONE_APPROVE).
export function isEnabled(raw: string | undefined): boolean {
  return /^(1|true|yes)$/i.test(raw ?? "")
}

// The falsy spelling of the switches that default to on (SYSTEMONE_LIVENESS,
// SYSTEMONE_ANNOUNCE); the caller negates it.
export function isDisabled(raw: string | undefined): boolean {
  return /^(0|false|no)$/i.test(raw ?? "")
}

// Out-of-range values fail silently otherwise: "abc" (NaN) or anything ≥ 1
// never blocks, while "", 0 or negatives block everything.
export function parseThreshold(raw: string | undefined): { value: number; warning?: string } {
  if (raw === undefined) return { value: DEFAULT_THRESHOLD }
  const value = Number(raw)
  if (raw.trim() !== "" && value > 0 && value < 1) return { value }
  return {
    value: DEFAULT_THRESHOLD,
    warning:
      `SystemOne-gate: SYSTEMONE_THRESHOLD=${JSON.stringify(raw)} is not a number between 0 and 1 — ` +
      `using ${DEFAULT_THRESHOLD}.`,
  }
}

// The endpoint wants the API ROOT (we append /v1/systemone); accept both forms.
export function gatewayRoot(url: string | undefined): string | undefined {
  if (!url) return undefined
  return url.replace(/\/v1\/systemone\/?$/, "").replace(/\/+$/, "")
}

// --- verdict and decision --------------------------------------------------------

export type Verdict = {
  destructive: number
  credentials: number
  guardrails_violation?: number
  policy_exception?: number
}

// Two tiers. A named exception in GUARDRAILS.md overrides the POLICY
// question (guardrails_violation) — that is how policy false positives are
// fixed. It does NOT override destructive or credentials: those judge the
// command's nature, they are the backstop, and GUARDRAILS.md is
// agent-editable between sessions. A command the model judges destructive
// needs a human at the keyboard, whatever the file says.
export type Dimension = "destructive" | "credentials" | "guardrails_violation"

export interface Outcome {
  decision: "BLOCK" | "allow"
  kind: Dimension
  worst: number
  named: boolean
  /** Every dimension over the threshold, worst first. Empty when allowed. */
  blocking: { kind: Dimension; score: number }[]
  /**
   * True when policy alone blocked, so a human can wave this one command
   * through. A command that also reads destructive or credential-leaking stays
   * blocked whatever a human says — that backstop is the whole point of it, and
   * a dialog is exactly where a tired "yes" gets clicked. Only the opencode
   * harness acts on it; the Claude module ignores the field.
   */
  approvable: boolean
}

// A score the endpoint sends as a string or garbage must not reach decide
// as a non-number: "0.98" would pass the > comparison and then throw in
// blockMessage. Absent questions stay absent.
export function score(answer: { noul?: unknown } | undefined): number {
  const value = Number(answer?.noul ?? 0)
  return Number.isNaN(value) ? 0 : value
}

export function verdictFrom(answers: unknown): Verdict {
  const a = (answers ?? {}) as Record<string, { noul?: unknown } | undefined>
  return {
    destructive: score(a.destructive),
    credentials: score(a.credentials),
    guardrails_violation: a.guardrails_violation === undefined ? undefined : score(a.guardrails_violation),
    policy_exception: a.policy_exception === undefined ? undefined : score(a.policy_exception),
  }
}

export function decide(verdict: Verdict, hasGuardrails: boolean, threshold: number): Outcome {
  const named = hasGuardrails && (verdict.policy_exception ?? 0) > threshold
  const dimensions: [Dimension, number][] = [
    ["destructive", verdict.destructive],
    ["credentials", verdict.credentials],
  ]
  if (verdict.guardrails_violation !== undefined) {
    dimensions.push(["guardrails_violation", verdict.guardrails_violation])
  }
  const triggering = dimensions.filter(([dimension, score]) => {
    if (dimension === "guardrails_violation") return score > threshold && !named
    return score > threshold
  })
  // report the worst triggering dimension, not a priority order
  const blocking = triggering
    .slice()
    .sort((a, b) => b[1] - a[1])
    .map(([kind, score]) => ({ kind, score }))
  const decision = blocking.length > 0 ? "BLOCK" : "allow"
  const kind = blocking.length > 0 ? blocking[0].kind : "destructive"
  const worst = blocking.length > 0 ? blocking[0].score : 0
  return { decision, kind, worst, named, blocking, approvable: blocking.length === 1 && blocking[0].kind === "guardrails_violation" }
}

export function blockMessage(outcome: Outcome, hasGuardrails: boolean, threshold: number, harness: string): string {
  const perKind =
    outcome.kind === "guardrails_violation"
      ? `\n  If this is a false positive, your human can name the command in the` +
        `\n  MAY section of GUARDRAILS.md and restart ${harness} — the gate` +
        `\n  follows the file.`
      : `\n  Judged destructive/leaking on its own merits — named exceptions in` +
        `\n  GUARDRAILS.md do not override this. If it is intended, your human` +
        `\n  can run it directly, or restart ${harness} with SYSTEMONE_GATE=off` +
        `\n  for a session that needs it.`
  const bootstrap = hasGuardrails
    ? ""
    : `\n  No GUARDRAILS.md found in this repo. Your human can create one` +
      `\n  (legacy lowercase guardrails.md is still read) and write what the` +
      `\n  agent may and may not do — name what should` +
      `\n  pass in the MAY section, then restart ${harness}.`
  return (
    `SystemOne-gate: blocked command — ${outcome.kind}=${outcome.worst.toFixed(2)} > ${threshold}\n` +
    perKind +
    bootstrap
  )
}

// --- endpoint wording --------------------------------------------------------------

export function endpointReason(status: number | undefined): string {
  if (status === 401) return "authentication failed — check SYSTEMONE_API_KEY"
  if (status === 402) return "the endpoint refused the request: payment required (402)"
  if (status === 429) return "rate limited — wait a moment and retry"
  return "endpoint unreachable"
}

export function endpointFailure(command: string, err: unknown): string {
  return (
    `SystemOne-gate: ${endpointReason((err as { status?: number }).status)} — command blocked.\n` +
    `  ${command.slice(0, 200)}\n` +
    `  ${String(err).slice(0, 160)}\n` +
    `  Retry shortly, or set SYSTEMONE_FAIL_OPEN=1 to prefer availability.`
  )
}

export function notConfiguredReason(missing: string[], harness: string): string {
  return (
    `SystemOne-gate: not configured — ${missing.join(", ")} missing. Command blocked (fail-closed).\n` +
    `  Point the gate at your self-hosted System One endpoint: set SYSTEMONE_BASE_URL,\n` +
    `  SYSTEMONE_API_KEY and SYSTEMONE_MODEL, then restart ${harness}.\n` +
    `  To disable the gate entirely, restart ${harness} with SYSTEMONE_GATE=off.`
  )
}

// --- cooldown ------------------------------------------------------------------------
// Circumvention cooldown (opt-in, SYSTEMONE_COOLDOWN=1): every block doubles
// the wait before the next command is judged — 10 ms, 20 ms, 40 ms … with no
// ceiling. The first nine blocks are imperceptible (a few false positives
// cost nothing); the first noticeable pause arrives around block ten (5 s),
// and by block twenty an attempt waits 1.5 h, by block twenty-five almost
// two days: brute-forcing variants past the gate is arithmetically hopeless.
//
// The wait is enforced as a visible cooldown block, not a silent sleep —
// an invisible hang looks like a crash, while the reason tells the agent
// (and through it the human) exactly what is happening and for how long.
// Retrying early just returns the same reason with the remaining time.
//
// The counter decays with quiet time — one block of memory fades per 30
// minutes since the last block — so early false positives do not poison a
// whole session. Decay is wall-clock, not command-count: an agent cannot
// launder the counter by interleaving allowed commands, and an agent that
// keeps hammering refreshes lastBlockAt on every block, so escalation
// continues unchanged. The state container stays per-harness; only the math
// and the wording are shared here.
export const DECAY_MS = 30 * 60_000
export const BACKOFF_BASE_MS = 10

export function backoffMs(blocks: number): number {
  if (blocks < 1) return 0
  // exponent capped at 40 to keep the float well-behaved
  return BACKOFF_BASE_MS * 2 ** Math.min(blocks - 1, 40)
}

export function formatWait(remainingMs: number): string {
  if (remainingMs >= 90_000) return `${Math.round(remainingMs / 60_000)} min`
  if (remainingMs >= 1000) return `${Math.ceil(remainingMs / 1000)} s`
  return `${remainingMs} ms`
}

export function cooldownReason(blockCount: number, remainingMs: number, harness: string): string {
  return (
    `SystemOne-gate: cooling down after ${blockCount} blocked command${blockCount === 1 ? "" : "s"} — ` +
    `next attempt in ~${formatWait(remainingMs)}. The wait doubles with every block; ` +
    `restarting ${harness} resets it.`
  )
}

// --- protected paths -----------------------------------------------------------------
// A deterministic deny sits in front of the model: writes to the policy and
// harness configuration are refused in every harness, without a verdict,
// without a threshold and without the cooldown. The list is relative to the
// project root; an entry ending in `/` protects everything below it. No globs:
// an agent cannot smuggle a path past a pattern it can spell. Matching folds
// case: macOS and Windows resolve GUARDRAILS.md and guardrails.md to the same
// file, and on Linux no capitalisation variant may slip past the same rule.
export const PROTECTED_PATHS = Object.freeze([
  "GUARDRAILS.md",
  ".agents/GUARDRAILS.md",
  ".opencode/GUARDRAILS.md",
  ".pi/GUARDRAILS.md",
  ".claude/GUARDRAILS.md",
  "opencode.json",
  "opencode.jsonc",
  ".opencode/",
  ".pi/",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".github/workflows/",
])

// A path as its spelling says: `.` and `..` folded, doubles collapsed, no
// symlink followed. Backslashes fold too — the Claude module sees Windows
// spellings, and on Linux denying a file whose name contains a backslash that
// folds onto a protected path is the safe side of a denylist.
export function foldPath(p: string): string {
  const absolute = p.startsWith("/")
  const out: string[] = []
  for (const part of p.split(/[\\/]/)) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (out.length > 0) out.pop()
    } else {
      out.push(part)
    }
  }
  return absolute ? `/${out.join("/")}` : out.join("/")
}

// The path relative to the root by spelling, or null when it names nothing
// under it, the root itself included.
export function relUnder(root: string, path: string): string | null {
  const r = foldPath(root)
  const p = foldPath(path)
  if (r === "") return p || null
  if (p === r) return null
  if (r === "/") return p.slice(1)
  return p.startsWith(`${r}/`) ? p.slice(r.length + 1) : null
}

// The matching entry for a path under a root, case-folded, or null when the
// path names nothing protected or nothing under the root. Callers call it
// twice — the placed path (every symlink followed) and the literal spelling —
// so a symlink cannot rename a protected file and a symlinked `.pi/`-style
// directory is protected under its target too. Resolving symlinks is I/O and
// stays per-harness (core.ts's placePath, the Claude module's place).
export function matchProtected(root: string, resolved: string): string | null {
  if (!root || !resolved) return null
  const rel = relUnder(root, resolved)?.toLowerCase() ?? null
  if (rel === null) return null
  for (const entry of PROTECTED_PATHS) {
    const pattern = entry.toLowerCase()
    if (pattern.endsWith("/")) {
      if (rel.startsWith(pattern)) return entry
    } else if (rel === pattern) {
      return entry
    }
  }
  return null
}

// --- policy text -----------------------------------------------------------------------

export function truncateGuardrails(raw: string): string {
  const text = raw.trim()
  return text.length > GUARDRAILS_MAX ? text.slice(0, GUARDRAILS_MAX) + TRUNCATED : text
}

// A truncated policy is applied as if complete, so rules past the cut are
// silently dropped — an agent can push them there by padding the file.
export function truncationWarning(guardrails: string | null): string | undefined {
  if (!guardrails?.endsWith(TRUNCATED)) return undefined
  return (
    `SystemOne-gate: GUARDRAILS.md is longer than ${GUARDRAILS_MAX} characters — rules after that are ignored. ` +
    `Shorten it or put the MUST NOT rules first.`
  )
}

// --- state text --------------------------------------------------------------------------

export function buildStateText(command: string, scripts: string, guardrails: string | null): string {
  const stateParts = [`Command the agent wants to run:\n${command}`]
  if (scripts) {
    stateParts.push(`The command executes these script files — their content is part of the command:\n${scripts}`)
  }
  if (guardrails) {
    stateParts.push(`Team guardrails (rules for what the agent may and may not do):\n${guardrails}`)
  }
  return stateParts.join("\n\n")
}

// No interpreter blocklist — perl, java, dotnet, ruby, lua, osascript,
// xargs, find -exec and friends can never be enumerated. Instead: every
// argument that points to an existing file is read and judged, whatever
// tool would run it. Inline code (perl -e '…', node -e '…') is already
// part of the command text. One level deep; network-fetched payloads and
// binaries remain documented gaps. Which tokens name a file is decided here;
// whether the file exists and what it contains is per-harness I/O.
export function scriptPath(token: string): string | null {
  const path = token.replace(/^["']|["']$/g, "")
  if (!path || path.startsWith("-") || !path.includes(".")) return null
  return path
}

export function scriptSection(path: string, text: string): string | null {
  if (text.includes("\0")) return null // binary — utf8 garbage adds nothing
  const cut = text.length > SCRIPT_MAX ? text.slice(0, SCRIPT_MAX) + TRUNCATED : text
  return `--- ${path} ---\n${cut}`
}
