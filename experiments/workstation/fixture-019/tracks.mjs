import { assertFixture019Record } from "./contract.mjs";
import { assertFixture019T01Record } from "./t01-contract.mjs";

export const FIXTURE_019_DISPATCH_CONTRACT_VERSION = "fixture-019.work-unit-dispatch.v1";

// assertFixture019AnyRecord routes a work-unit record to the validator of its protocol
// track and throws for a record whose protocol names no track.
export function assertFixture019AnyRecord(record, options) {
  if (record?.protocol === "FM-T02-forecast") return assertFixture019Record(record, options);
  if (record?.protocol === "FM-T01-tail") return assertFixture019T01Record(record, options);
  throw new Error(`Fixture 019 unknown protocol in record: ${String(record?.protocol)}`);
}
