// Decides whether the Agent gate applies to this Agent call: prints "pstack"
// when the call belongs to a pstack workflow in the current turn, and
// "native" when it does not. herdr-agent-gate.sh denies on any other output,
// so a crash keeps the gate closed.
//
// Reads the PreToolUse hook input on stdin. A call counts as pstack's when its
// subagent_type is a pstack agent, or when a pstack skill was loaded since the
// user's last prompt, either by the model (a Skill tool call naming
// `pstack:<skill>`) or by the user (a `/pstack:<skill>` command).
import { readFileSync } from "node:fs";

const PSTACK = "pstack:";

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function loadsPstackSkill(entry) {
  const content = entry.message?.content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) =>
      block?.type === "tool_use" &&
      block.name === "Skill" &&
      typeof block.input?.skill === "string" &&
      block.input.skill.startsWith(PSTACK),
  );
}

// A prompt the user typed starts a turn. Tool results, skill bodies and other
// meta entries, compaction summaries, and background task notifications that
// wake the session do not.
function userPrompt(entry) {
  if (entry.type !== "user" || entry.isMeta || entry.isCompactSummary || entry.toolUseResult) return null;
  const content = entry.message?.content;
  if (Array.isArray(content) && content.some((block) => block?.type === "tool_result")) return null;
  const text = textOf(content);
  if (text.trimStart().startsWith("<task-notification>")) return null;
  return text;
}

export function turnVerdict(input, readTranscript = (path) => readFileSync(path, "utf8")) {
  const subagentType = input?.tool_input?.subagent_type;
  if (typeof subagentType === "string" && subagentType.startsWith(PSTACK)) return "pstack";
  const path = input?.transcript_path;
  if (typeof path !== "string" || path === "") return "unknown";
  const lines = readTranscript(path).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!entry || entry.isSidechain) continue;
    if (entry.type === "assistant" && loadsPstackSkill(entry)) return "pstack";
    const prompt = userPrompt(entry);
    if (prompt === null) continue;
    return prompt.includes(`<command-name>/${PSTACK}`) ? "pstack" : "native";
  }
  return "native";
}

if (import.meta.main ?? process.argv[1] === new URL(import.meta.url).pathname) {
  let verdict;
  try {
    verdict = turnVerdict(JSON.parse(readFileSync(0, "utf8")));
  } catch {
    verdict = "unknown";
  }
  process.stdout.write(`${verdict}\n`);
}
