import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import { Type } from "typebox";
import { GatewayClientRequestError } from "../../gateway/client.js";
import { parseConfigPathArrayIndex } from "../../shared/path-array-index.js";
import { stringEnum } from "../schema/typebox.js";
import {
  type AnyAgentTool,
  jsonResult,
  readToolStringParam,
  textResult,
  ToolInputError,
} from "./common.js";
import { gatewayCallOptionSchemaProperties } from "./gateway-schema.js";
import { callGatewayTool, readGatewayCallOptions } from "./gateway.js";

// Keep complete JSON below the smallest default tool-result presentation budget.
const MAX_GATEWAY_CONFIG_GET_TEXT_CHARS = 12_000;
const CONFIG_SCHEMA_PATH_NOT_FOUND_MESSAGE = "config schema path not found";

function resolveGatewayConfigGetPath(config: Record<string, unknown>, path: string): unknown {
  const parts = path
    .trim()
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean);
  if (parts.length === 0) {
    return undefined;
  }
  let current: unknown = config;
  for (const part of parts) {
    if (!current || typeof current !== "object") {
      return undefined;
    }
    if (Array.isArray(current)) {
      const index = parseConfigPathArrayIndex(part);
      if (index === undefined || index >= current.length) {
        return undefined;
      }
      current = current[index];
      continue;
    }
    if (!Object.hasOwn(current, part)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function isConfigSchemaPathNotFoundError(error: unknown): boolean {
  return (
    error instanceof GatewayClientRequestError &&
    error.gatewayCode === "INVALID_REQUEST" &&
    error.message.includes(CONFIG_SCHEMA_PATH_NOT_FOUND_MESSAGE)
  );
}

const GATEWAY_ACTIONS = ["config.get", "config.schema.lookup"] as const;

const GatewayToolSchema = Type.Object({
  action: stringEnum(GATEWAY_ACTIONS),
  ...gatewayCallOptionSchemaProperties(),
  path: Type.Optional(
    Type.String({
      description: "Required for config.schema.lookup; optional for config.get.",
    }),
  ),
});

export function createGatewayTool(): AnyAgentTool {
  return {
    label: "Gateway",
    name: "gateway",
    description: "Read the Gateway configuration or look up a configuration field.",
    parameters: GatewayToolSchema,
    execute: async (_toolCallId, args, signal) => {
      const params = args as Record<string, unknown>;
      const action = readToolStringParam(params, "action", { required: true });
      const gatewayOpts = readGatewayCallOptions(params);
      const callConfigGateway = (method: string, requestParams: Record<string, unknown>) =>
        callGatewayTool(method, gatewayOpts, requestParams, { signal });

      if (action === "config.get") {
        const path = readToolStringParam(params, "path");
        const snapshot = await callConfigGateway("config.get", {});
        let result = snapshot;
        if (path) {
          const record = asOptionalObjectRecord(snapshot);
          if (!record) {
            throw new Error("config.get response is not an object.");
          }
          const config = asOptionalRecord(record.config);
          if (!config) {
            throw new Error("config.get response is missing a config object.");
          }
          const value = resolveGatewayConfigGetPath(config, path);
          if (value === undefined) {
            throw new ToolInputError(`config path not found: ${path}`);
          }
          const hash = readStringValue(record.hash);
          result = { ...(hash ? { hash } : {}), path, config: value };
        }
        const payload = { ok: true, result };
        const text = JSON.stringify(payload, null, 2);
        if (text.length > MAX_GATEWAY_CONFIG_GET_TEXT_CHARS) {
          throw new ToolInputError(
            "config.get response is too large; use path to request a narrower config subtree",
          );
        }
        return textResult(text, payload);
      }
      if (action === "config.schema.lookup") {
        const path = readToolStringParam(params, "path", {
          required: true,
        });
        try {
          const result = await callConfigGateway("config.schema.lookup", { path });
          return jsonResult({ ok: true, result });
        } catch (error) {
          if (isConfigSchemaPathNotFoundError(error)) {
            return jsonResult({
              ok: false,
              code: "schema_path_not_found",
              path,
              message: CONFIG_SCHEMA_PATH_NOT_FOUND_MESSAGE,
            });
          }
          throw error;
        }
      }
      throw new Error(`Unknown action: ${action}`);
    },
  };
}
