import { closeSync, constants, openSync, writeSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { proveCopilotTurn } from "./copilot-turn-proof.mjs";

const scratch = await mkdtemp("/work/copilot-proof-");
try {
  const events = openSync("/run/copilot-events", constants.O_WRONLY);
  try {
    await proveCopilotTurn(scratch, (text) => {
      const record = Buffer.from(`${JSON.stringify({ text })}\n`);
      if (record.length > 4096 || writeSync(events, record) !== record.length) {
        throw new Error("Copilot proof event could not be transferred.");
      }
    });
  } finally {
    closeSync(events);
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
