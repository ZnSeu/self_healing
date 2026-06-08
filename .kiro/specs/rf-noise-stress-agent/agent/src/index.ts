// RF Noise Stress Agent - entry point.
// Implementation is built out across subsequent tasks (see tasks.md).
// This placeholder confirms the TypeScript toolchain is wired up.

export const AGENT_NAME = "rf-noise-stress-agent";

// The Agent orchestrator and its approval-gate error types (tasks 12.1-12.5).
export {
  Agent,
  createAgent,
  NotApprovedError,
  LibraryNotConfirmedError,
  RecordingReporter,
  APPLY_TIMEOUT_MS,
  BASELINE_STATE_LABEL,
} from "./agent.js";
export type {
  AgentDeps,
  AgentReporter,
  DocumentInterpreterFns,
  InvestigationProgress,
} from "./agent.js";
