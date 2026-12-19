import rawCounts from "../../experiments/test-readiness-counts.json";
import { readinessCountErrors } from "./readiness-counts-shape.mjs";

export type ReadinessCounts = {
  schema: 1;
  generatedFrom: "experiments/test-readiness-summary.json";
  claims: {
    total: number;
    protocolCovered: number;
  };
  artifacts: {
    protocolComplete: number;
    smokeReady: number;
    workstationReady: number;
  };
};

function validateCounts(value: unknown): ReadinessCounts {
  const errors = readinessCountErrors(value);
  if (errors.length > 0) throw new Error(`Invalid readiness counts: ${errors.join("; ")}`);
  return value as ReadinessCounts;
}

// Same export name as ./readiness, so the portal reads only these counts.
export const readinessSummary = validateCounts(rawCounts);
