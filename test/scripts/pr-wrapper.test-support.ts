export function createIndependentPrFixtureEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = { ...parentEnv };
  // Independent fixtures own wrapper routing, Git selection, and supervisor bindings.
  for (const key of Object.keys(env)) {
    if (key === "GIT_EXEC" || key.startsWith("OPENCLAW_PR_")) {
      delete env[key];
    }
  }
  return env;
}
