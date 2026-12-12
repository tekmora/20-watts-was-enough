# Fixture 009 workstation harness

This is the first executable track of
[Fixture F-009](../../fixtures/009-operator-qualified-active-acoustic-inference.md):
track T4 (audit experiment E-ACOUSTIC-04), localization under an observation-
operator shift. It is **smoke-ready**, not a workstation result.

The generator renders a free-field, far-field scene for a two-microphone pair.
A white Gaussian source reaches the two microphones a signed whole number of
samples apart (the true lag): positive when it reaches the left microphone
first, negative when it reaches the right one first, and zero when it reaches
both at once. Each channel adds independent sensor noise. Each episode belongs to one of three operator families:

| Family | True operator | Calibration record |
| --- | --- | --- |
| `nominal` | the development pair: 0.200 m spacing, 20 °C air | received before the decision |
| `shifted-recorded` | one of three registered shifted pairs (0.150 m at 35 °C, 0.250 m at 0 °C, 0.120 m at 10 °C) | received before the decision |
| `shifted-late-record` | one of the same shifted pairs | received after the decision |

Every arm receives the same delay estimate: the lag in samples that maximizes
the unweighted cross-correlation of the two channels over ±`max_lag_samples`,
the identity-weighted case of generalized cross-correlation
([C-1086](../../../research/claims.md#c-1086)). The arms differ only in which
operator converts that lag to an azimuth,
$\theta = \arcsin\!\bigl(\ell\,c(T)/(d\,f_s)\bigr)$, with lag $\ell$ in
samples, spacing $d$ in metres, sample rate $f_s$ in hertz and the dry-air
speed of sound $c(T) = 331.3\sqrt{1 + T/273.15}$ m/s at air temperature $T$ in
°C. The generator and every arm use this one law, so the diagnostic does not
depend on its accuracy for real air.

1. `stale-operator-point` converts with the nominal operator and never reads
   the calibration record. It is the required negative control: its azimuth
   error must appear on shifted episodes and vanish on nominal ones.
2. `calibrated-cross-correlation` is the mature null for this track. It
   converts with the episode's calibration record when that record was
   received before the decision, and abstains otherwise.
3. `operator-qualified` stands where the proposed composition would sit, but
   it is a smoke control, not that composition: it applies the calibrated
   null's decision rule to the same lag estimate, so it must match the mature
   null exactly. That equality checks the harness for leakage and accounting
   errors; it says nothing about an independent proposed composition, which
   this track does not implement.

The event contract (`contract.mjs`) refuses a decision that used a calibration
record received after the decision, a calibrated decision that assumes any
operator other than the recorded one, an azimuth that does not follow exactly
from the stated lag and operator, an assumed operator that disagrees with the
registry, and a decision time other than the capture length
(`samples_per_channel / sample_rate_hz`). Raw events form an exact SHA-256
chain; analysis is rebuilt from that ledger and refuses altered records, a run
record that disagrees with the ledger or claims result authority, a ledger
that misses or reorders any episode of the frozen seeds, configuration and
arms, an event whose sample rate, sample count or lag evaluations differ from
the frozen configuration, an event whose calibration receipt time is not the
one the configuration gives its operator family, and an edited summary.

The runner bounds its inputs and outputs. A profile above 65,536 events is
refused before any file is written. So is a configuration whose seed would
keep more than 64 MiB of channel samples alive, half the smoke memory budget
in `../manifests/fixture-009.json`, or sum more than 134,217,728 correlation
products, and a run above 1,073,741,824 products. So is a configuration whose
correlation search reaches beyond the aperture of any registered operator, so
every arm can turn every estimate into an azimuth. Analysis reads the run
record first and keeps at most the events its seeds and configuration
produce: it refuses a ledger larger than that many lines of 2,048 bytes with
their line breaks, then streams the ledger in 64 KiB chunks, hashing and
checking each line as it arrives, so blank lines cost no memory and a longer
line or an event beyond that count is refused before it is kept. JSON inputs
are limited to 1 MiB. Each input is opened without following a symbolic
link, then checked through the open descriptor: it must be a regular file,
still named by its path, and unchanged in size, inode and times while it is
read. An output path that passes through a symbolic link or resolves outside
the repository is refused.

Node has no call that creates or opens a file relative to an open directory,
so the runner binds every file to a directory descriptor instead. It opens the
repository root, then each directory below it through its parent's
descriptor, one component at a time, refusing a link or non-directory at each.
Every later read, create, link and removal names its file through
`/proc/self/fd/<descriptor>/<name>`, which Linux resolves inside the directory
that descriptor holds, so a parent replaced by a link or another directory
during the run cannot redirect a file. Every command, `prepare` included,
needs Linux procfs: where `/proc/self/fd` is absent, the runner refuses by name
and never falls back to path operations. After writing, the runner walks the
path again and requires the same directory and every written file to be the
inode it wrote, so a directory renamed away during the run fails the run.

Only the runner's own user can move the run directory or its `analysis`
directory. Renaming an entry needs write permission on the directory that
holds it, so every command refuses, before it writes, a path where any
directory from the file-system root down to the run directory's parent is
writable by a user other than the runner's user and root. Analysis and
validation refuse the same way a run directory that holds `analysis`, before
they create or open it. A sticky directory such as `/tmp` passes when the
entry in it belongs to one of them, because other users cannot rename an entry
they do not own there. POSIX ACLs are not read.

Two limits remain, because no system call can close them. A descriptor follows
its directory, and no call stops a process of the runner's own user from
renaming it: if the run directory or one of its ancestors is renamed out of
the repository during the run, the bytes written meanwhile land there. If it
is still there at the final walk, the run fails and tries to remove the ledger
and run record through the directory's descriptor; when every removal
succeeds, what was moved keeps no file the runner wrote, and a removal that
fails is reported with the refusal and leaves that file there. Analysis treats
its `summary.json` the same way. A file is removed only while its name still
holds the inode the runner wrote, so a file put in its place is kept. If it is
moved back first, no check sees the move, and every file ends inside the
repository. And no call creates a directory and returns its descriptor, so
another directory can take a new run directory's place between its creation
and its opening. The runner creates the run directory with mode `0o700` and
requires the directory it opens to be empty, owned by its own user and closed
to group and others, which refuses a directory planted by any other user. A
process of the same user can plant a matching one; such a process can also
edit the runner itself.

Analysis creates its `analysis` directory through the run directory's
descriptor and checks the run directory again before and after publishing the
summary, so a replaced run directory receives nothing. `smoke` passes the run
record it published to its analysis and validation, which refuse any other
record before writing. Files are created exclusively, so an existing file is
never replaced. The run record and the summary are written under a private
name, synced and then linked into place, so an interrupted step never leaves a
partial `run.json` or `summary.json`: each is either absent or complete. A
refused step tries to remove every file it published, reporting every removal
failure together with the refusal. The runner tries to remove the private name
on every path the process survives, failure included. If that removal fails,
the step fails and the private file stays. A run also removes the run record
it linked, because its ledger goes with the refused run; analysis keeps the
complete summary, which another analysis of the same run may already have
accepted. A refused analysis keeps the summary for the same reason while a
fresh walk finds the run and analysis directories still at their paths, and
removes it when that walk shows a move or fails. A location the runner cannot
verify is not kept: when the fresh walk fails too, for example because the
process has run out of file descriptors, a summary this analysis linked goes
even if another analysis of the same run has accepted it, and running
`analyze` again publishes it again. Only a summary whose private name was
removed is recorded for that removal: when removing the private name fails
after the link, the summary stays whatever the walk shows. A summary that
already stood in place, which this analysis found identical and did not link,
is never removed. A process killed between creating and removing a private
name leaves the private file too. A failed `run` or `smoke` leaves its run
directory, so a retry needs a fresh output path; `analyze` can be retried on
the same run and writes under a new private name. The command prints the
refusal and every removal failure on stderr, with one limit: when removing a
private name fails, that failure replaces the error of the write it ends, so a
refusal to replace a different `run.json` or `summary.json` then reaches
stderr only as the removal failure.

The diagnostic passes only when all six checks in `runner.mjs` hold:

| Check | Condition |
| --- | --- |
| `delay_estimator_recovers_true_lag` | at least 99 % of episodes in every arm have estimated lag equal to true lag |
| `negative_control_exposes_operator_shift` | stale arm: mean absolute azimuth error on `shifted-recorded` at least 2°, maximum on `nominal` at most 0.5° |
| `calibrated_null_localizes_receipted_operators` | calibrated arm: no abstention and maximum error at most 0.5° on `nominal` and `shifted-recorded` |
| `late_calibration_forces_abstention` | both calibrated arms abstain on every `shifted-late-record` episode |
| `complete_mature_null_matches_proposed_composition` | operator-qualified metrics equal the calibrated null's exactly: **zero artificial advantage**; a smoke control for leakage and accounting, since both arms share one decision rule |
| `equal_evidence_accounting` | equal sample and correlation counts in all three arms, equal calibration-record use in the two calibrated arms |

The `smoke` profile runs the first two development seeds with 48 episodes
each (288 events); the `development` profile runs all four seeds with 192
episodes each (2,304 events). Both render 1,024 samples per channel at
48 kHz, true lags within ±12 samples, a correlation search over ±17 samples
(the widest lag every registered operator's aperture admits: 0.12 m at 10 °C
spans 17.08 samples at 48 kHz), sensor noise of standard deviation 0.1
against a unit-variance source, and a late calibration record 1 s after the
decision.

## Run from source

Run from the repository root:

```bash
npm run workstation:fixture-009 -- prepare --profile smoke
npm run workstation:fixture-009 -- smoke --profile smoke --output experiments/workstation/runs/fixture-009-smoke
npm run workstation:fixture-009 -- run --profile development --output experiments/workstation/runs/fixture-009-development
npm run workstation:fixture-009 -- analyze --output experiments/workstation/runs/fixture-009-development
npm run workstation:fixture-009 -- validate --output experiments/workstation/runs/fixture-009-development
```

Every run is `NO_RESULT`. `run.json` and `analysis/summary.json` record
`claim_eligible: false` and `scientific_result: false`, and `prepare`, `run`
and `analyze` print records that carry `claim_eligible: false`. `smoke` and
`validate` print only `valid`, `run_id` and `decision`. `validate` checks that
the stored summary is reproduced from the raw events, so `valid: true` does
not mean `decision: "diagnostic-pass"`; `analyze` and `smoke` fail on
`diagnostic-fail`. `validate` walks the run and analysis paths again after its
last file check, so a run directory moved during validation is refused; its
checks are separate observations, not one atomic snapshot. The fixture is
distributed as source only: the runner refuses to start inside an experiment
container image.

## Limits

The renderer is deliberately minimal: integer-sample delays only, one source,
no reverberation, room, HRTF, head motion, front/back ambiguity, clock drift or
microphone fault, and Gaussian noise at one level. Only the unweighted
cross-correlation estimator is implemented; PHAT weighting, SRP,
delay-and-sum, MVDR, MUSIC/ESPRIT and tracking (the rest of null stack B2) are
absent. The development seeds and the three shifted operators are visible, no
confirmation or held-out pack is sealed, and there is no physical capture or
calibration chain. No energy is measured or modeled. No output can promote
C-1086 or C-1098.

Tracks T1–T3 and T5–T9 have no harness yet. T1, T2, T5, T6 and T7 need a
calibrated front end, rendered rooms or masker corpora beyond this renderer;
T3 and T8 need an emission and receiver-action simulator with exposure
accounting; T9 depends on the other eight tracks.
