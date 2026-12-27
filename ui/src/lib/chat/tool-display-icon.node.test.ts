// @vitest-environment node

import { expect, it } from "vitest";
import { icons } from "../../components/icons.ts";
import SHARED_TOOL_DISPLAY_JSON from "./tool-display.json" with { type: "json" };

it("can render every shared tool icon, including the fallback", () => {
  for (const [name, spec] of Object.entries({
    fallback: SHARED_TOOL_DISPLAY_JSON.fallback,
    ...SHARED_TOOL_DISPLAY_JSON.tools,
  })) {
    expect(Object.hasOwn(icons, spec.icon), `${name}: ${spec.icon}`).toBe(true);
  }
});
