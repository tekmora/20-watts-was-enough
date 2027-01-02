# 0143 — Default the local workstation aggregate to eight commands

- **Status:** accepted
- **Date:** 2027-01-02
- **Partly supersedes:** [0070](0070-default-the-local-workstation-aggregate-to-four-commands.md), clause 1's default of four commands only

## Context

[Decision 0070](0070-default-the-local-workstation-aggregate-to-four-commands.md) lowered the default from eight to four after an aggregate with eight commands failed two Fixture 026 shards at policy boundaries. It asks for a new record when measured local runs justify another default. The push gate stops its test stage after 30 minutes, and on 2027-01-02 it cut two pushes in which no test had failed. Two measured rounds ran the whole 24-job catalogue on one host with 32 threads while other builds were running. Four commands took 1070 and 901 seconds, six took 816 and 868, and eight took 768 and 724. Every job passed in all six runs.

## Decision

Run `20w ci run-workstation` with eight active commands by default. Eight also stays the hard ceiling, and the command still exposes no override. Keep clauses 2 to 4 of decision 0070: the GitHub matrix, every test, every frozen VM deadline and the `NO_RESULT` boundary do not change.

## Consequences

All running commands together used 2.5 GiB of memory at the highest sample; the eight largest peaks of single jobs add up to 4.5 GiB. Two runs with eight commands do not show that the contention described in decision 0070 is gone. If a Fixture 026 shard fails at a policy boundary under load, lower the default; do not extend the deadline.

## Supersession

Supersede this record if an aggregate with eight commands fails at a policy boundary that passes alone, or if measured local runs justify another default.
