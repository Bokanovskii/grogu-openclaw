import { accessSync } from "node:fs";
import { runtimeProcessEntrypoints } from "../src/infra/runtime-process-entrypoints.ts";
import { registerSealedRuntimeProcessEntrypoint } from "../src/infra/runtime-process-url.ts";

// The Linux process owner cannot run with a source loader.
const name = "serviceChildGroupAnchor";
const owner = new URL(`../dist/${runtimeProcessEntrypoints[name].distWorkerPath}`, import.meta.url);
accessSync(owner);
registerSealedRuntimeProcessEntrypoint(name, owner);
