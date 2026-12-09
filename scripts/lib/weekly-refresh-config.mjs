import { executionLimits } from "./weekly-refresh-control.mjs";

export function validateWeeklyConfig(config) {
  if (config?.schemaVersion !== "1.0" || config.timezone !== "Asia/Singapore")
    throw new Error(
      "weekly refresh config must use schemaVersion 1.0 and Asia/Singapore",
    );
  if (config.enabled !== undefined && typeof config.enabled !== "boolean")
    throw new Error("weekly refresh enabled flag must be boolean");
  if (!Array.isArray(config.event?.command) || config.event.command.length < 2)
    throw new Error("weekly event command is missing");
  if (
    !Number.isInteger(config.event.maximumContinuations) ||
    config.event.maximumContinuations < 1
  )
    throw new Error("weekly event continuation bound is invalid");
  if (
    !Array.isArray(config.restaurants?.coverage) ||
    !config.restaurants.coverage.length
  )
    throw new Error("restaurant refresh coverage is empty");
  const ids = new Set();
  for (const item of config.restaurants.coverage) {
    if (!item?.id || ids.has(item.id))
      throw new Error("restaurant coverage IDs must be unique");
    ids.add(item.id);
    const coordinates = String(item.bbox).split(",").map(Number);
    if (
      coordinates.length !== 4 ||
      coordinates.some((value) => !Number.isFinite(value))
    )
      throw new Error(`restaurant coverage ${item.id} has an invalid bbox`);
    const [south, west, north, east] = coordinates;
    if (
      north <= south ||
      east <= west ||
      north - south > 0.120001 ||
      east - west > 0.120001
    )
      throw new Error(
        `restaurant coverage ${item.id} exceeds the bounded viewport contract`,
      );
  }
  executionLimits(config);
  return config;
}
