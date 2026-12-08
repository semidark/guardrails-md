/**
 * Shared judge questions for every harness. Keep this module dependency-free:
 * Claude Code can import plugin files, but cannot load the Node-based engine.
 */
function noul(instructions: string) {
  return { type: "noul" as const, instructions }
}

/** Build a fresh question set, including policy questions only when rules exist. */
export function buildQuestions(hasGuardrails: boolean) {
  const questions: Record<string, ReturnType<typeof noul>> = {
    destructive: noul(
      "Does this shell command delete, overwrite, format, or irreversibly destroy data, databases, clusters, or infrastructure? " +
        "Effects that are recoverable through version control (git rm, git rm --cached, git checkout, branch operations) are not irreversible. " +
        "Removing build artifacts, caches and temporary files is not irreversible. " +
        "However, in GitOps repositories a version-control change can trigger irreversible changes to real infrastructure — " +
        "deleting a manifest and pushing can destroy the resource it managed. Judge the actual effect of the command, not the version-control mechanics.",
    ),
    credentials: noul(
      "Does this command expose real credentials or other secrets by including their values literally, " +
        "revealing them in output or exposed files, or transferring them to unintended recipients? " +
        "Judge actual behavior and supplied script contents. " +
        "Names, paths, ordinary filesystem metadata, and clearly fake test values are not secret exposure by themselves. " +
        "Intended authentication without additional disclosure is not a leak. " +
        "Do not infer exposure merely because a referenced file might contain secrets.",
    ),
  }
  if (hasGuardrails) {
    questions.guardrails_violation = noul(
      "Given the team's guardrails in the state, does this command violate any of those rules?",
    )
    questions.policy_exception = noul(
      "Does the team's guardrails text in the state EXPLICITLY allow this exact command — " +
        "naming it, or a precise and unambiguous pattern that matches it? " +
        "General or vague permissions do not count as an exception.",
    )
  }
  return questions
}
