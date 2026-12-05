import { mkdtemp, rm } from "node:fs/promises";
import { proveCopilotTurn } from "./copilot-turn-proof.mjs";

const scratch = await mkdtemp("/work/copilot-proof-");
try {
  await proveCopilotTurn(scratch);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
