export const travelPluginId = "alcove-travel";
export const seatsAeroToolName = "travel_awards";

export const seatsAeroOperationNamePattern = "^[a-zA-Z0-9_.-]{1,128}$";
const operationName = new RegExp(seatsAeroOperationNamePattern, "u");

export function isSeatsAeroOperationName(value: unknown): value is string {
  return typeof value === "string" && operationName.test(value);
}

export const travelSkill = Object.freeze({
  id: "travel-dashboard",
  directory: new URL("./skills/travel-dashboard/", import.meta.url),
});
