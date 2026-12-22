---- MODULE DeferredGraduate ----
EXTENDS Naturals

CONSTANTS
  MaxActivity,
  AllowError,
  AllowCancel,
  AllowStall,
  AllowSymlinkFailure,
  BrokenIgnoreChild,
  BrokenGraduateOnError,
  BrokenSkipFence,
  BrokenDropHistorySymlink

VARIABLES
  parentState,
  childState,
  childDetached,
  childWorktreeOpen,
  pendingNotif,
  admSlot1,
  admSlot2,
  claimDirty,
  schedState,
  stowFenceHeld,
  fsMoveFenceHeld,
  symlinkFailed,
  symlinkPreserved,
  aliasPublished,
  committedWhileBusy,
  committedOnError,
  activityBudget

vars == <<
  parentState,
  childState,
  childDetached,
  childWorktreeOpen,
  pendingNotif,
  admSlot1,
  admSlot2,
  claimDirty,
  schedState,
  stowFenceHeld,
  fsMoveFenceHeld,
  symlinkFailed,
  symlinkPreserved,
  aliasPublished,
  committedWhileBusy,
  committedOnError,
  activityBudget
>>

TypeOK ==
  /\ parentState \in {"idle", "running", "finished_attention", "closed", "error"}
  /\ childState \in {"none", "running", "closed", "error"}
  /\ childDetached \in BOOLEAN
  /\ childWorktreeOpen \in BOOLEAN
  /\ pendingNotif \in BOOLEAN
  /\ admSlot1 \in BOOLEAN
  /\ admSlot2 \in BOOLEAN
  /\ claimDirty \in BOOLEAN
  /\ schedState \in {"none", "armed", "settling", "claiming", "archiving", "moving", "opening", "paused", "graduated", "canceled"}
  /\ stowFenceHeld \in {"none", "graduate", "external"}
  /\ fsMoveFenceHeld \in BOOLEAN
  /\ symlinkFailed \in BOOLEAN
  /\ symlinkPreserved \in BOOLEAN
  /\ aliasPublished \in BOOLEAN
  /\ committedWhileBusy \in BOOLEAN
  /\ committedOnError \in BOOLEAN
  /\ activityBudget \in 0..MaxActivity

RealTreeBusy ==
  \/ (parentState = "running")
  \/ (childState = "running")
  \/ childWorktreeOpen
  \/ pendingNotif
  \/ admSlot1
  \/ admSlot2

CheckedTreeBusy ==
  \/ (parentState = "running")
  \/ ((~BrokenIgnoreChild) /\ ((childState = "running") \/ childWorktreeOpen))
  \/ pendingNotif
  \/ admSlot1
  \/ admSlot2

TreeErrored == (parentState = "error") \/ (childState = "error")
CheckedTreeErrored == (~BrokenGraduateOnError) /\ TreeErrored

ActiveIntent == schedState \in {"armed", "settling", "claiming", "archiving"}

Init ==
  /\ parentState = "running"
  /\ childState = "none"
  /\ childDetached = FALSE
  /\ childWorktreeOpen = FALSE
  /\ pendingNotif = FALSE
  /\ admSlot1 = FALSE
  /\ admSlot2 = FALSE
  /\ claimDirty = FALSE
  /\ schedState = "none"
  /\ stowFenceHeld = "none"
  /\ fsMoveFenceHeld = FALSE
  /\ symlinkFailed = FALSE
  /\ symlinkPreserved = FALSE
  /\ aliasPublished = FALSE
  /\ committedWhileBusy = FALSE
  /\ committedOnError = FALSE
  /\ activityBudget = MaxActivity

ScheduleIntent ==
  /\ schedState = "none"
  /\ stowFenceHeld = "none"
  /\ schedState' = "armed"
  /\ claimDirty' = FALSE
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

SpawnChildSubagent ==
  /\ parentState = "running"
  /\ childState = "none"
  /\ activityBudget > 0
  /\ ~fsMoveFenceHeld
  /\ childState' = "running"
  /\ childDetached' = FALSE
  /\ childWorktreeOpen' = TRUE
  /\ activityBudget' = activityBudget - 1
  /\ claimDirty' = IF (~BrokenIgnoreChild) /\ (schedState \in {"claiming", "archiving"}) THEN TRUE ELSE claimDirty
  /\ schedState' = IF schedState = "settling" THEN "armed" ELSE schedState
  /\ UNCHANGED <<parentState, pendingNotif, admSlot1, admSlot2, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError>>

ParentFinishTurn ==
  /\ parentState = "running"
  /\ parentState' = "finished_attention"
  /\ UNCHANGED <<childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, claimDirty, schedState, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

DetachChildOnParentArchive ==
  /\ parentState \in {"idle", "finished_attention"}
  /\ childState = "running"
  /\ ~childDetached
  /\ parentState' = "closed"
  /\ childDetached' = TRUE
  /\ UNCHANGED <<childState, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, claimDirty, schedState, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

ChildFinishQueueNotif ==
  /\ childState = "running"
  /\ ~fsMoveFenceHeld
  /\ childState' = "closed"
  /\ pendingNotif' = (~(parentState = "closed"))
  /\ UNCHANGED <<parentState, childDetached, childWorktreeOpen, admSlot1, admSlot2, claimDirty, schedState, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

WakeParentResetSettle ==
  /\ pendingNotif
  /\ ~fsMoveFenceHeld
  /\ pendingNotif' = FALSE
  /\ parentState' = IF parentState \in {"idle", "finished_attention"} THEN "running" ELSE parentState
  /\ claimDirty' = IF schedState \in {"claiming", "archiving"} THEN TRUE ELSE claimDirty
  /\ schedState' = IF schedState = "settling" THEN "armed" ELSE schedState
  /\ UNCHANGED <<childState, childDetached, childWorktreeOpen, admSlot1, admSlot2, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

ArchiveChildWorktree ==
  /\ childWorktreeOpen
  /\ childState \in {"closed", "error"}
  /\ childWorktreeOpen' = FALSE
  /\ UNCHANGED <<parentState, childState, childDetached, pendingNotif, admSlot1, admSlot2, claimDirty, schedState, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

BeginAdmission1 ==
  /\ ~admSlot1
  /\ activityBudget > 0
  /\ stowFenceHeld /= "graduate"
  /\ ~fsMoveFenceHeld
  /\ ActiveIntent
  /\ admSlot1' = TRUE
  /\ activityBudget' = activityBudget - 1
  /\ claimDirty' = IF schedState \in {"claiming", "archiving"} THEN TRUE ELSE claimDirty
  /\ schedState' = IF schedState = "settling" THEN "armed" ELSE schedState
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot2, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError>>

BeginAdmission2 ==
  /\ admSlot1
  /\ ~admSlot2
  /\ activityBudget > 0
  /\ stowFenceHeld /= "graduate"
  /\ ~fsMoveFenceHeld
  /\ ActiveIntent
  /\ admSlot2' = TRUE
  /\ activityBudget' = activityBudget - 1
  /\ claimDirty' = IF schedState \in {"claiming", "archiving"} THEN TRUE ELSE claimDirty
  /\ schedState' = IF schedState = "settling" THEN "armed" ELSE schedState
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError>>

FinishAdmission2 ==
  /\ admSlot2
  /\ admSlot2' = FALSE
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, claimDirty, schedState, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

FinishAdmission1 ==
  /\ admSlot1
  /\ admSlot1' = FALSE
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot2, claimDirty, schedState, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

StallAdmissionPause ==
  /\ AllowStall
  /\ (admSlot1 \/ admSlot2)
  /\ schedState \in {"armed", "settling", "claiming"}
  /\ admSlot1' = FALSE
  /\ admSlot2' = FALSE
  /\ claimDirty' = FALSE
  /\ schedState' = "paused"
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

ExternalAcquireStowFence ==
  /\ stowFenceHeld = "none"
  /\ activityBudget > 0
  /\ schedState \in {"armed", "settling", "claiming"}
  /\ stowFenceHeld' = "external"
  /\ activityBudget' = activityBudget - 1
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, claimDirty, schedState, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError>>

ExternalReleaseStowFence ==
  /\ stowFenceHeld = "external"
  /\ stowFenceHeld' = "none"
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, claimDirty, schedState, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

FaultToError ==
  /\ AllowError
  /\ schedState \in {"armed", "settling"}
  /\ (parentState = "running" \/ childState = "running")
  /\ parentState' = IF parentState = "running" THEN "error" ELSE parentState
  /\ childState' = IF (parentState /= "running") /\ (childState = "running") THEN "error" ELSE childState
  /\ UNCHANGED <<childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, claimDirty, schedState, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

PauseOnErrorOrConflict ==
  /\ schedState \in {"armed", "settling", "claiming"}
  /\ (TreeErrored \/ AllowError)
  /\ (~BrokenGraduateOnError \/ ~TreeErrored)
  /\ claimDirty' = FALSE
  /\ schedState' = "paused"
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

CancelIntent ==
  /\ AllowCancel
  /\ schedState \in {"armed", "settling", "paused"}
  /\ claimDirty' = FALSE
  /\ schedState' = "canceled"
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

EnterQuietSettle ==
  /\ schedState = "armed"
  /\ ~CheckedTreeBusy
  /\ ~CheckedTreeErrored
  /\ schedState' = "settling"
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, claimDirty, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

ExpireSettleClaim ==
  /\ schedState = "settling"
  /\ ~CheckedTreeBusy
  /\ ~CheckedTreeErrored
  /\ claimDirty' = FALSE
  /\ schedState' = "claiming"
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

AcquireStowFencePrecheck ==
  /\ schedState = "claiming"
  /\ stowFenceHeld = "none"
  /\ ~CheckedTreeBusy
  /\ ~claimDirty
  /\ ~CheckedTreeErrored
  /\ stowFenceHeld' = IF BrokenSkipFence THEN "none" ELSE "graduate"
  /\ parentState' = IF parentState \in {"idle", "finished_attention"} THEN "closed" ELSE parentState
  /\ schedState' = "archiving"
  /\ UNCHANGED <<childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, claimDirty, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

AbortClaimOnActivity ==
  /\ schedState = "claiming"
  /\ \/ ((CheckedTreeBusy \/ claimDirty) /\ UNCHANGED activityBudget)
     \/ ((~CheckedTreeBusy) /\ (~claimDirty) /\ (activityBudget > 0) /\ (activityBudget' = activityBudget - 1))
  /\ claimDirty' = FALSE
  /\ schedState' = "armed"
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError>>

BeginPhaseBLateTurn ==
  /\ schedState = "archiving"
  /\ ~fsMoveFenceHeld
  /\ childState = "closed"
  /\ ~childWorktreeOpen
  /\ activityBudget > 0
  /\ childState' = "running"
  /\ fsMoveFenceHeld' = IF BrokenSkipFence THEN FALSE ELSE TRUE
  /\ claimDirty' = IF ~BrokenIgnoreChild THEN TRUE ELSE claimDirty
  /\ activityBudget' = activityBudget - 1
  /\ UNCHANGED <<parentState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, schedState, stowFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError>>

BeginMovingPersistLateTurn ==
  /\ schedState = "moving"
  /\ (BrokenSkipFence \/ fsMoveFenceHeld)
  /\ childState = "closed"
  /\ ~childWorktreeOpen
  /\ activityBudget > 0
  /\ childState' = "running"
  /\ claimDirty' = IF ~BrokenIgnoreChild THEN TRUE ELSE claimDirty
  /\ activityBudget' = activityBudget - 1
  /\ UNCHANGED <<parentState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, schedState, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError>>

AbortPhaseBReleaseStowFence ==
  /\ schedState \in {"archiving", "moving"}
  /\ \/ ((CheckedTreeBusy \/ claimDirty) /\ UNCHANGED activityBudget)
     \/ ((~CheckedTreeBusy) /\ (~claimDirty) /\ (activityBudget > 0) /\ (activityBudget' = activityBudget - 1))
  /\ stowFenceHeld' = "none"
  /\ fsMoveFenceHeld' = FALSE
  /\ claimDirty' = FALSE
  /\ schedState' = "armed"
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError>>

AcquireFsMoveFence ==
  /\ schedState = "archiving"
  /\ ~CheckedTreeBusy
  /\ ~claimDirty
  /\ ~CheckedTreeErrored
  /\ fsMoveFenceHeld' = IF BrokenSkipFence THEN FALSE ELSE TRUE
  /\ schedState' = "moving"
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, claimDirty, stowFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

CommitMoveReleaseFences ==
  /\ schedState = "moving"
  /\ ~CheckedTreeBusy
  /\ ~claimDirty
  /\ ~CheckedTreeErrored
  /\ \E failLink \in (IF AllowSymlinkFailure THEN {FALSE, TRUE} ELSE {FALSE}) :
       /\ symlinkFailed' = failLink
       /\ symlinkPreserved' = ((~failLink) /\ (~BrokenDropHistorySymlink))
       /\ aliasPublished' = ((~failLink) /\ (~BrokenDropHistorySymlink))
  /\ committedWhileBusy' = (committedWhileBusy \/ RealTreeBusy)
  /\ committedOnError' = (committedOnError \/ TreeErrored)
  /\ fsMoveFenceHeld' = FALSE
  /\ stowFenceHeld' = "none"
  /\ schedState' = "opening"
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, claimDirty, activityBudget>>

FailMoveReleaseFences ==
  /\ AllowError
  /\ schedState = "moving"
  /\ (BrokenSkipFence \/ (stowFenceHeld = "graduate" /\ fsMoveFenceHeld))
  /\ fsMoveFenceHeld' = FALSE
  /\ stowFenceHeld' = "none"
  /\ claimDirty' = FALSE
  /\ schedState' = "paused"
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

PostFenceActivityDuringOpening ==
  /\ schedState = "opening"
  /\ parentState = "closed"
  /\ activityBudget > 0
  /\ parentState' = "running"
  /\ activityBudget' = activityBudget - 1
  /\ UNCHANGED <<childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, claimDirty, schedState, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError>>

CompleteOpenRetire ==
  /\ schedState = "opening"
  /\ claimDirty' = FALSE
  /\ schedState' = "graduated"
  /\ UNCHANGED <<parentState, childState, childDetached, childWorktreeOpen, pendingNotif, admSlot1, admSlot2, stowFenceHeld, fsMoveFenceHeld, symlinkFailed, symlinkPreserved, aliasPublished, committedWhileBusy, committedOnError, activityBudget>>

Terminated ==
  /\ schedState \in {"graduated", "paused", "canceled"}
  /\ UNCHANGED vars

Next ==
  \/ ScheduleIntent
  \/ SpawnChildSubagent
  \/ ParentFinishTurn
  \/ DetachChildOnParentArchive
  \/ ChildFinishQueueNotif
  \/ WakeParentResetSettle
  \/ ArchiveChildWorktree
  \/ BeginAdmission1
  \/ BeginAdmission2
  \/ FinishAdmission2
  \/ FinishAdmission1
  \/ StallAdmissionPause
  \/ ExternalAcquireStowFence
  \/ ExternalReleaseStowFence
  \/ FaultToError
  \/ PauseOnErrorOrConflict
  \/ CancelIntent
  \/ EnterQuietSettle
  \/ ExpireSettleClaim
  \/ AcquireStowFencePrecheck
  \/ AbortClaimOnActivity
  \/ BeginPhaseBLateTurn
  \/ BeginMovingPersistLateTurn
  \/ AbortPhaseBReleaseStowFence
  \/ AcquireFsMoveFence
  \/ CommitMoveReleaseFences
  \/ FailMoveReleaseFences
  \/ PostFenceActivityDuringOpening
  \/ CompleteOpenRetire
  \/ Terminated

NeverCommitWhileTreeBusy == ~committedWhileBusy
NeverCommitOnError == ~committedOnError
MovingHoldsBothFences ==
  /\ ((schedState = "moving") => ((stowFenceHeld = "graduate") /\ fsMoveFenceHeld))
  /\ (fsMoveFenceHeld => (stowFenceHeld = "graduate"))
HistorySymlinkAndAliasConsistent ==
  /\ (aliasPublished => symlinkPreserved)
  /\ (((schedState \in {"opening", "graduated"}) /\ (~symlinkFailed)) => (symlinkPreserved /\ aliasPublished))

LiveSpec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ScheduleIntent)
  /\ WF_vars(ParentFinishTurn)
  /\ WF_vars(ChildFinishQueueNotif)
  /\ WF_vars(WakeParentResetSettle)
  /\ WF_vars(ArchiveChildWorktree)
  /\ WF_vars(FinishAdmission2)
  /\ WF_vars(FinishAdmission1)
  /\ WF_vars(ExternalReleaseStowFence)
  /\ WF_vars(EnterQuietSettle)
  /\ WF_vars(ExpireSettleClaim)
  /\ WF_vars(AbortClaimOnActivity)
  /\ WF_vars(AcquireStowFencePrecheck)
  /\ WF_vars(AbortPhaseBReleaseStowFence)
  /\ WF_vars(AcquireFsMoveFence)
  /\ WF_vars(CommitMoveReleaseFences)
  /\ WF_vars(CompleteOpenRetire)

ArmedEventuallyGraduates == []((schedState = "armed") => <>(schedState = "graduated"))
====
