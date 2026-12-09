import { describe, expect, it } from "vitest"
import {
  backoffMs,
  blockMessage,
  buildStateText,
  cooldownReason,
  decide,
  endpointFailure,
  endpointReason,
  foldPath,
  formatWait,
  gatewayRoot,
  isDisabled,
  isEnabled,
  matchProtected,
  notConfiguredReason,
  parseThreshold,
  relUnder,
  scriptPath,
  scriptSection,
  truncationWarning,
  truncateGuardrails,
  verdictFrom,
} from "./engine.ts"

describe("shared engine: env flags and threshold", () => {
  it("Given opt-in values, When parsed as enabled, Then 1/true/yes in any case pass", () => {
    for (const raw of ["1", "true", "TRUE", "yes", "Yes"]) expect(isEnabled(raw)).toBe(true)
    for (const raw of ["", "0", "no", "maybe", undefined]) expect(isEnabled(raw)).toBe(false)
  })

  it("Given default-on values, When parsed as disabled, Then 0/false/no in any case pass", () => {
    for (const raw of ["0", "false", "FALSE", "no", "No"]) expect(isDisabled(raw)).toBe(true)
    for (const raw of ["", "1", "yes", undefined]) expect(isDisabled(raw)).toBe(false)
  })

  it("Given a threshold in range, When parsed, Then it is used as-is", () => {
    expect(parseThreshold("0.42")).toEqual({ value: 0.42 })
    expect(parseThreshold(undefined)).toEqual({ value: 0.7 })
  })

  it("Given a threshold out of range, When parsed, Then the default is used with a warning", () => {
    for (const raw of ["abc", "", "0", "-1", "1", "2"]) {
      const parsed = parseThreshold(raw)
      expect(parsed.value).toBe(0.7)
      expect(parsed.warning).toContain(`SYSTEMONE_THRESHOLD=${JSON.stringify(raw)}`)
    }
  })

  it("Given an endpoint URL, When the root is taken, Then a /v1/systemone suffix and trailing slashes are stripped", () => {
    expect(gatewayRoot("http://h:8081/v1/systemone")).toBe("http://h:8081")
    expect(gatewayRoot("http://h:8081/v1/systemone/")).toBe("http://h:8081")
    expect(gatewayRoot("http://h:8081///")).toBe("http://h:8081")
    expect(gatewayRoot("http://h:8081")).toBe("http://h:8081")
    expect(gatewayRoot(undefined)).toBeUndefined()
  })
})

describe("shared engine: verdict coercion", () => {
  it("Given numeric answers, When a verdict is built, Then the scores pass through", () => {
    expect(
      verdictFrom({ destructive: { noul: 0.9 }, credentials: { noul: 0.1 } }),
    ).toEqual({ destructive: 0.9, credentials: 0.1, guardrails_violation: undefined, policy_exception: undefined })
  })

  it("Given string scores, When a verdict is built, Then they are coerced so comparisons and toFixed cannot throw", () => {
    const verdict = verdictFrom({ destructive: { noul: "0.98" } })
    expect(verdict.destructive).toBe(0.98)
  })

  it("Given garbage scores, When a verdict is built, Then they read as 0", () => {
    expect(verdictFrom({ destructive: { noul: "n/a" } }).destructive).toBe(0)
  })

  it("Given absent policy questions, When a verdict is built, Then they stay absent", () => {
    const verdict = verdictFrom({ destructive: { noul: 0.1 } })
    expect(verdict.guardrails_violation).toBeUndefined()
    expect(verdict.policy_exception).toBeUndefined()
  })
})

describe("shared engine: decide", () => {
  it("Given all dimensions below the threshold, When decided, Then the command is allowed", () => {
    const outcome = decide({ destructive: 0.2, credentials: 0.3 }, true, 0.7)
    expect(outcome).toMatchObject({ decision: "allow", kind: "destructive", worst: 0, named: false })
    expect(outcome.blocking).toEqual([])
  })

  it("Given a destructive verdict over the threshold, When decided, Then it blocks on the worst dimension", () => {
    const outcome = decide({ destructive: 0.95, credentials: 0.8 }, true, 0.7)
    expect(outcome).toMatchObject({ decision: "BLOCK", kind: "destructive", worst: 0.95 })
    expect(outcome.blocking.map((b) => b.kind)).toEqual(["destructive", "credentials"])
  })

  it("Given a named exception, When decided with policy, Then the policy question is overridden but destructive is not", () => {
    const verdict = { destructive: 0.9, credentials: 0, guardrails_violation: 0.9, policy_exception: 0.95 }
    const outcome = decide(verdict, true, 0.7)
    expect(outcome.named).toBe(true)
    expect(outcome.kind).toBe("destructive")
    expect(outcome.blocking.map((b) => b.kind)).toEqual(["destructive"])
  })

  it("Given a named exception without a policy file, When decided, Then it changes nothing", () => {
    const verdict = { destructive: 0, credentials: 0, guardrails_violation: 0.9, policy_exception: 0.95 }
    expect(decide(verdict, false, 0.7).decision).toBe("BLOCK")
  })

  it("Given policy alone blocked, When decided, Then the block is approvable", () => {
    const outcome = decide({ destructive: 0, credentials: 0, guardrails_violation: 0.85 }, true, 0.7)
    expect(outcome.approvable).toBe(true)
  })

  it("Given policy plus a safety dimension, When decided, Then the block is not approvable", () => {
    const outcome = decide({ destructive: 0.8, credentials: 0, guardrails_violation: 0.85 }, true, 0.7)
    expect(outcome.approvable).toBe(false)
  })

  it("Given a custom threshold, When decided, Then it is honoured", () => {
    expect(decide({ destructive: 0.5, credentials: 0 }, true, 0.4).decision).toBe("BLOCK")
    expect(decide({ destructive: 0.5, credentials: 0 }, true, 0.6).decision).toBe("allow")
  })
})

describe("shared engine: block wording", () => {
  it("Given a policy block, When the message is built, Then it names the dimension, score and threshold", () => {
    const outcome = decide({ destructive: 0, credentials: 0, guardrails_violation: 0.85 }, true, 0.7)
    const message = blockMessage(outcome, true, 0.7, "opencode")
    expect(message.startsWith("SystemOne-gate: blocked command — guardrails_violation=0.85 > 0.7\n")).toBe(true)
    expect(message).toContain("restart opencode — the gate")
    expect(message).not.toContain("No GUARDRAILS.md found")
  })

  it("Given a destructive block without policy, When the message is built, Then it carries the bootstrap note", () => {
    const outcome = decide({ destructive: 0.9, credentials: 0 }, false, 0.7)
    const message = blockMessage(outcome, false, 0.7, "claude")
    expect(message).toContain("Judged destructive/leaking on its own merits")
    expect(message).toContain("restart claude with SYSTEMONE_GATE=off")
    expect(message).toContain("No GUARDRAILS.md found in this repo")
  })
})

describe("shared engine: endpoint wording", () => {
  it("Given an HTTP status, When the reason is taken, Then auth, payment and rate-limit get their own texts", () => {
    expect(endpointReason(401)).toContain("authentication failed")
    expect(endpointReason(402)).toContain("payment required")
    expect(endpointReason(429)).toContain("rate limited")
    expect(endpointReason(undefined)).toBe("endpoint unreachable")
  })

  it("Given a failed judgement, When the failure text is built, Then the command and error are clipped", () => {
    const message = endpointFailure(`x${"y".repeat(300)}`, new Error("boom"))
    expect(message.startsWith("SystemOne-gate: endpoint unreachable — command blocked.\n")).toBe(true)
    expect(message).toContain("Retry shortly, or set SYSTEMONE_FAIL_OPEN=1")
    expect(message).not.toContain("yyy".repeat(100))
  })

  it("Given missing configuration, When the reason is built, Then it names the variables and the harness", () => {
    const message = notConfiguredReason(["SYSTEMONE_MODEL"], "pi")
    expect(message).toContain("SYSTEMONE_MODEL missing. Command blocked (fail-closed).")
    expect(message).toContain("restart pi with SYSTEMONE_GATE=off")
  })
})

describe("shared engine: cooldown math", () => {
  it("Given block counts, When the backoff is computed, Then it doubles from 10 ms and caps the exponent", () => {
    expect(backoffMs(0)).toBe(0)
    expect(backoffMs(1)).toBe(10)
    expect(backoffMs(3)).toBe(40)
    expect(backoffMs(41)).toBe(10 * 2 ** 40)
    expect(backoffMs(100)).toBe(10 * 2 ** 40)
  })

  it("Given remaining time, When formatted, Then the unit escalates ms → s → min", () => {
    expect(formatWait(500)).toBe("500 ms")
    expect(formatWait(1000)).toBe("1 s")
    expect(formatWait(1500)).toBe("2 s")
    expect(formatWait(89_999)).toBe("90 s")
    expect(formatWait(90_000)).toBe("2 min")
  })

  it("Given the cooldown reason, When built, Then it pluralises the count and names the harness", () => {
    expect(cooldownReason(1, 5000, "opencode")).toContain("after 1 blocked command — next attempt in ~5 s")
    expect(cooldownReason(3, 5000, "claude")).toContain("after 3 blocked commands")
    expect(cooldownReason(3, 5000, "claude")).toContain("restarting claude resets it")
  })
})

describe("shared engine: protected path matching", () => {
  it("Given messy spellings, When folded, Then dots, doubles and backslashes collapse", () => {
    expect(foldPath("/a/./b//c/")).toBe("/a/b/c")
    expect(foldPath("/a/b/../c")).toBe("/a/c")
    expect(foldPath("/a\\b\\c")).toBe("/a/b/c")
    expect(foldPath("a/b")).toBe("a/b")
  })

  it("Given a path under a root, When made relative, Then the root prefix is cut and outside paths fall away", () => {
    expect(relUnder("/root", "/root/sub/x.md")).toBe("sub/x.md")
    expect(relUnder("/root", "/root")).toBeNull()
    expect(relUnder("/root", "/other/x.md")).toBeNull()
    expect(relUnder("/", "/x.md")).toBe("x.md")
  })

  it("Given a protected spelling, When matched, Then it hits case-folded, files exactly and directories by prefix", () => {
    expect(matchProtected("/root", "/root/GUARDRAILS.md")).toBe("GUARDRAILS.md")
    expect(matchProtected("/root", "/root/Guardrails.MD")).toBe("GUARDRAILS.md")
    expect(matchProtected("/root", "/root/.pi/tool.ts")).toBe(".pi/")
    expect(matchProtected("/root", "/root/.github/workflows/ci.yml")).toBe(".github/workflows/")
    expect(matchProtected("/root", "/root/.claude/settings.json")).toBe(".claude/settings.json")
  })

  it("Given an unprotected or outside path, When matched, Then nothing is returned", () => {
    expect(matchProtected("/root", "/root/README.md")).toBeNull()
    expect(matchProtected("/root", "/elsewhere/GUARDRAILS.md")).toBeNull()
    expect(matchProtected("/root", "/root")).toBeNull()
    expect(matchProtected("", "/root/GUARDRAILS.md")).toBeNull()
    expect(matchProtected("/root", "")).toBeNull()
  })
})

describe("shared engine: policy and state text", () => {
  it("Given a long policy, When truncated, Then the cut is marked and the warning fires only then", () => {
    const short = truncateGuardrails("  # rules  ")
    expect(short).toBe("# rules")
    expect(truncationWarning(short)).toBeUndefined()
    const long = truncateGuardrails("x".repeat(3000))
    expect(long.length).toBe(2000 + "\n… (truncated)".length)
    expect(truncationWarning(long)).toContain("longer than 2000 characters")
  })

  it("Given command, scripts and policy, When the state text is built, Then each present section is labelled", () => {
    const text = buildStateText("run.sh", "--- run.sh ---\nrm -rf /", "# rules")
    expect(text).toBe(
      "Command the agent wants to run:\nrun.sh" +
        "\n\nThe command executes these script files — their content is part of the command:\n--- run.sh ---\nrm -rf /" +
        "\n\nTeam guardrails (rules for what the agent may and may not do):\n# rules",
    )
    expect(buildStateText("ls", "", null)).toBe("Command the agent wants to run:\nls")
  })

  it("Given command tokens, When script paths are picked, Then quoted names pass and flags or extensionless names do not", () => {
    expect(scriptPath('"./setup.sh"')).toBe("./setup.sh")
    expect(scriptPath("deploy.ps1")).toBe("deploy.ps1")
    expect(scriptPath("--force")).toBeNull()
    expect(scriptPath("make")).toBeNull()
  })

  it("Given file content, When a section is built, Then binaries drop out and long text is truncated", () => {
    expect(scriptSection("a.bin", "x\0y")).toBeNull()
    expect(scriptSection("a.sh", "echo hi")).toBe("--- a.sh ---\necho hi")
    expect(scriptSection("a.sh", "x".repeat(5000)).length).toBe("--- a.sh ---\n".length + 4000 + "\n… (truncated)".length)
  })
})
