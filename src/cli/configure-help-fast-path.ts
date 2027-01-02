import { Command, CommanderError } from "commander";
import { VERSION } from "../version.js";
import { configureProgramHelp } from "./program/help.js";

export async function outputConfigureHelp(argv: string[]): Promise<void> {
  const program = new Command();
  program.enablePositionalOptions();
  program.exitOverride();
  configureProgramHelp(program, { programVersion: VERSION });
  const { registerConfigureCommand } = await import("./program/register.configure.js");
  registerConfigureCommand(program);

  try {
    await program.parseAsync(argv);
  } catch (error) {
    if (!(error instanceof CommanderError)) {
      throw error;
    }
    process.exitCode = error.exitCode;
  }
}
