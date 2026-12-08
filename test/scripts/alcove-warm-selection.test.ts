import { expect, it } from "vitest";
import { catalogSelection } from "../../scripts/lib/alcove-warm-selection.mjs";

const luna = {
  id: "gpt-6-luna",
  thinking: { default: "medium", levels: ["off", "low", "medium"] },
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
