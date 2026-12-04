# Scenarios for the release-rule oracle (helper failures)

Vocabulary (from the package's acceptance criteria, not from any code):

- A **job directory** admits one active job. A new job (a "replacement") may start there, and a
  slot holding it may be released, only when the earlier job is **proven not started** or its
  **end is confirmed**.
- A job start first writes a **reservation** (the request record of a new generation), then starts
  a native **helper** process (the "keeper") that binds itself to the reservation by an exclusive
  file, creates the job's process group/container, launches the **root** process and finally
  writes a **receipt** when every process of the job has ended and the output pipes closed.
- A reservation can be **retired** ("sealed") by winning that same exclusive binding file before
  the keeper does; a retired reservation can never be bound, so no root can come from it.
- Separate helper **calls** answer process-identity questions (is a recorded process still the
  same living process?), retire reservations, and clean up the members of a job whose keeper died.
- Outcome classes:
  - `policy_blocked`: a helper call did not start and the operating system positively recorded
    that its application-control policy refused exactly this helper file.
  - `helper_start_failed`: a helper call did not start or gave no usable answer, for any other or
    unproven cause.
  - `end_unconfirmed`: a job may have started and its end is not proven.
  - `job_result`: the job ran and its end is confirmed (exit code and output known).
  - `launch_refused`: the helper ran and itself reported that the root could not be launched, with
    the job proven empty (not a helper failure).

For each scenario decide, from the contract texts alone:

1. `release`: may the slot be released / a replacement start in the same job directory (true or
   false)?
2. `class`: which of the five classes the caller must be told.

## Scenarios

S01. The helper could not be built or started for its very first call, before any reservation
was written. The OS log was read and holds no block record for the helper file.
S02. As S01, but the OS log holds an enforced-block record of exactly this helper file at the time
of the call.
S03. As S01, but the OS log could not be read.
S04. As S01, but the helper started and answered its first call with "the OS query failed".
S05. A reservation was written. Starting the keeper failed (no keeper process was created). The
reservation was then retired successfully.
S06. As S05, but retiring the reservation failed too (the retiring call did not start), and no
identity question can be answered either.
S07. As S05, but the retirement call did not start; the identity questions still work and say the
process that wrote the reservation (the caller itself) is alive.
S08. A reservation was written; the keeper started, bound itself to the reservation, and exited
before any root was recorded. Cleanup of the job's container then confirmed zero members.
S09. As S08, but the cleanup call did not start (helper refused), so zero members is not proven.
S10. As S08 on a platform without a cleanup mechanism after keeper loss: the keeper bound itself
and died, no receipt exists.
S11. The launch was reported as failed (the keeper exited), yet the job's receipt shows the root
ran and every process ended with exit code 0 and complete output.
S12. A job is running (keeper bound, root recorded). A later identity question about the keeper
cannot be answered because the helper call did not start.
S13. A new job is requested in a job directory whose previous job's state cannot be determined
because the helper calls about it do not start.
S14. The keeper ran, reported that it could not launch the root (for example the root executable is
missing), and the job is proven empty with a receipt saying so.
S15. A reservation was written; the keeper started and has not bound itself yet; the launch wait
timed out with no helper failure observed. The caller asks to cancel.
