------------------------- MODULE Replacement -------------------------
CONSTANTS BrokenPrepare, BrokenPause, BrokenRetire, BrokenWriter, BrokenRead
VARIABLES phase, memory, disk, paused, retired
vars == <<phase, memory, disk, paused, retired>>

\* One source. Disk is what a fresh scheduler can actually recover.
\* "none" includes a prepared row hidden by the durable transaction marker.
TypeOK ==
  /\ phase \in {"idle", "pending", "accepted", "rejected", "down"}
  /\ memory \in {"none", "armed", "paused"}
  /\ disk \in {"none", "armed", "paused"}
  /\ paused \in BOOLEAN
  /\ retired \in BOOLEAN

Init ==
  /\ phase = "idle"
  /\ memory = "armed"
  /\ disk = "armed"
  /\ paused = FALSE
  /\ retired = FALSE

Schedule ==
  /\ phase = "idle"
  /\ memory = "none"
  /\ memory' = "armed"
  /\ disk' = "armed"
  /\ paused' = FALSE
  /\ retired' = FALSE
  /\ UNCHANGED phase

Prepare ==
  /\ phase \in {"idle", "accepted"}
  /\ memory /= "none"
  /\ phase' = "pending"
  /\ memory' = "armed"
  /\ disk' = IF BrokenPrepare THEN "armed" ELSE "none"
  /\ paused' = FALSE
  /\ retired' = FALSE

Pause ==
  /\ phase = "pending"
  /\ ~paused /\ ~retired
  /\ paused' = TRUE
  /\ memory' = "paused"
  /\ UNCHANGED <<phase, disk, retired>>

Invalidate ==
  /\ phase = "pending"
  /\ ~retired
  /\ retired' = TRUE
  /\ memory' = "none"
  /\ UNCHANGED <<phase, disk, paused>>

\* A writer awaiting its own queued tick prevents either outcome.
Commit ==
  /\ ~BrokenWriter
  /\ phase = "pending"
  /\ ~retired
  /\ phase' = "accepted"
  /\ disk' = IF BrokenPause THEN "armed" ELSE memory
  /\ UNCHANGED <<memory, paused, retired>>

Reject ==
  /\ ~BrokenWriter
  /\ phase = "pending"
  /\ phase' = "rejected"
  /\ memory' = "none"
  /\ disk' = IF BrokenRetire /\ retired THEN "armed" ELSE "none"
  /\ UNCHANGED <<paused, retired>>

Crash ==
  /\ phase /= "down"
  /\ phase' = "down"
  /\ memory' = "none"
  /\ UNCHANGED <<disk, paused, retired>>

Recover ==
  /\ phase = "down"
  /\ phase' = "idle"
  /\ memory' = IF BrokenRead /\ ~retired /\ disk = "none" THEN "paused" ELSE disk
  /\ UNCHANGED <<disk, paused, retired>>

Next ==
  \/ Schedule
  \/ Prepare
  \/ Pause
  \/ Invalidate
  \/ Commit
  \/ Reject
  \/ Crash
  \/ Recover

PreparationInert == phase = "pending" => disk = "none"
RetiredNeverRestarts == retired => (disk = "none" /\ memory = "none")
PauseDurable == (paused /\ phase = "accepted") => (memory = "paused" /\ disk = "paused")
RejectionInert == phase = "rejected" => disk = "none"
RecoveryMatchesDisk == phase = "idle" => memory = disk

Finish == Commit \/ Reject
WriterCanFinish == phase = "pending" => ENABLED Finish
LiveSpec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(Finish)
  /\ WF_vars(Recover)

PreparationEnds == []((phase = "pending") => <>(phase /= "pending"))
RecoveryEnds == []((phase = "down") => <>(phase = "idle"))
====
