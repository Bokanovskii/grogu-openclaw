import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function writeSyntheticSeaglassReader(
  dir: string,
  reply: Record<string, unknown>,
  finish = "",
) {
  const command = join(dir, "synthetic-seaglass.cjs");
  await writeFile(
    command,
    `#!${process.execPath}
const fs = require("node:fs");
const dir = ${JSON.stringify(dir)};
fs.appendFileSync(dir + "/provider-starts", "start\\n");
if (process.argv.length !== 2) process.exit(2);
// Node's macOS bootstrap adds this key even when exec receives no environment.
if (Object.keys(process.env).some((key) => key !== "__CF_USER_TEXT_ENCODING")) process.exit(1);
let input = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  fs.writeFileSync(dir + "/calendar-calls", input);
  fs.writeFileSync(dir + "/provider-stopped", String(process.pid));
  const reply = ${JSON.stringify(JSON.stringify(reply) + "\n")};
  ${finish || "process.stdout.write(reply);"}
});
`,
    { mode: 0o700 },
  );
  return command;
}
