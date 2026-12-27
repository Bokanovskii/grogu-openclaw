import { expect, it } from "vitest";
import {
  catalogSelection,
  warmReplyMatchesModel,
} from "../../scripts/lib/alcove-warm-selection.mjs";

const luna = {
  id: "gpt-6-luna",
  thinking: {
    default: "medium",
    levels: ["off", "low", "medium"],
    nativeChoices: [{ level: "low" }, { level: "medium" }],
  },
  contextSizes: { default: 272_000, options: [272_000, 872_000] },
};
const haiku = {
  id: "claude-haiku-4.5",
  thinking: { default: "off", levels: ["off", "ultra"] },
};

it("the warm gate selects valid switches in both directions with a no-reasoning model", () => {
  const fromLuna = catalogSelection(luna);
  const fromHaiku = catalogSelection(haiku);
  expect(fromLuna).toEqual({ model: luna.id, thinking: "medium", contextSize: 272_000 });
  expect(fromHaiku).toEqual({ model: haiku.id, thinking: "off", contextSize: undefined });
  expect(catalogSelection(haiku, fromLuna)).toEqual(fromHaiku);
  expect(catalogSelection(luna, fromHaiku)).toEqual(fromLuna);
});

it("the warm gate does not claim a settings switch when an advertised control cannot change", () => {
  const previous = catalogSelection(luna);
  const unsupported = {
    ...luna,
    id: "other",
    contextSizes: { default: 272_000, options: [272_000] },
  };
  expect(catalogSelection(unsupported, previous)).toBeUndefined();
});

it("the warm gate uses Haiku 5.5's default and prefers a native reasoning change on switch", () => {
  const haiku55 = {
    id: "claude-haiku-5.5",
    thinking: {
      default: "medium",
      levels: ["off", "low", "medium", "high"],
      nativeChoices: [{ level: "low" }, { level: "medium" }, { level: "high" }],
    },
    contextSizes: { default: 100_000, options: [100_000, 936_000] },
  };
  expect(catalogSelection(haiku55)).toEqual({
    model: haiku55.id,
    thinking: "medium",
    contextSize: 100_000,
  });

  expect(catalogSelection(haiku55, catalogSelection(luna))).toEqual({
    model: haiku55.id,
    thinking: "low",
    contextSize: 100_000,
  });
  expect(catalogSelection(luna, catalogSelection(haiku55))).toEqual({
    model: luna.id,
    thinking: "low",
    contextSize: 272_000,
  });
});

it("the warm gate proves answering model from done when chat GET omits it", () => {
  const done = { type: "done", answeringModel: { provider: "github-copilot", id: luna.id } };
  const saved = { role: "assistant", status: "complete" };
  expect(warmReplyMatchesModel(luna.id, done, saved)).toBe(true);
  expect(warmReplyMatchesModel(haiku.id, done, saved)).toBe(false);
  expect(warmReplyMatchesModel(luna.id, done, undefined)).toBe(false);
  expect(
    warmReplyMatchesModel(luna.id, { ...done, fallbackReason: "provider_unavailable" }, saved),
  ).toBe(false);
});
