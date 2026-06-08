# RF Noise Stress Agent (self_healing)

A Kiro-native hybrid agent that helps an RF engineer debug RF noise (desense) on an
Android device under test (DUT) over ADB. Developed on macOS; **tested on Windows**
against the real DUT.

## Repository layout

- `.kiro/specs/rf-noise-stress-agent/` — the Kiro spec (requirements, design, tasks) plus
  the implementation in `agent/`. Open the repo root as a Kiro workspace so Kiro picks up
  the spec context.
  - `requirements.md`, `design.md`, `tasks.md`, `.config.kiro` — the spec.
  - `agent/` — the TypeScript implementation (Vitest + fast-check).

`node_modules/` and `dist/` are intentionally **not** committed (platform-specific).

## Pick up on the Windows test host

1. Clone the repo and open the root folder in Kiro.
2. Install prerequisites: Node.js v18+ and npm on PATH; Android platform-tools (`adb`) on PATH.
3. In `.kiro/specs/rf-noise-stress-agent/agent/`:
   - `npm install`
   - `npm run typecheck`
   - `npm test`
4. Connect the Android DUT over USB with USB debugging authorized; confirm with `adb devices`.
5. Continue the remaining tasks in `tasks.md` (optional property/integration tests, then the
   Windows on-hardware group: task 15) from inside Kiro.

See `.kiro/specs/rf-noise-stress-agent/design.md` → "Deployment and Test Host Setup" for the
full Windows setup and the host-shell quoting validation that must run on real hardware.
