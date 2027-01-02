import { createClackPrompter } from "./clack-prompter.js";
import { WizardCancelledError } from "./prompts.js";

const prompter = createClackPrompter();
try {
  await prompter.confirm({ message: "Continue?", initialValue: false });
} catch (error) {
  if (!(error instanceof WizardCancelledError)) {
    throw error;
  }
  process.exitCode = 1;
}
