// The portal shows five readiness counts. They come from a small generated
// file so the portal entry does not bundle the full readiness summary.
export const readinessCountsSource = "experiments/test-readiness-summary.json";

export const readinessCountFields = Object.freeze([
  Object.freeze(["claims", "total"]),
  Object.freeze(["claims", "protocolCovered"]),
  Object.freeze(["artifacts", "protocolComplete"]),
  Object.freeze(["artifacts", "smokeReady"]),
  Object.freeze(["artifacts", "workstationReady"]),
]);

function fieldError(value, group, field) {
  const groupValue = value[group];
  if (typeof groupValue !== "object" || groupValue === null) return `${group} must be an object`;
  if (!(field in groupValue)) return `${group}.${field} is missing`;
  const count = groupValue[field];
  if (!Number.isSafeInteger(count) || count < 0) return `${group}.${field} must be a non-negative integer`;
  return null;
}

export function readinessCountErrors(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return ["root must be an object"];
  const errors = [];
  if (value.schema !== 1) errors.push("unsupported schema");
  if (value.generatedFrom !== readinessCountsSource) errors.push("unexpected source report");
  for (const [group, field] of readinessCountFields) {
    const error = fieldError(value, group, field);
    if (error !== null) errors.push(error);
  }
  return errors;
}
