------------------------- MODULE RemoteTryProtocol -------------------------
EXTENDS Naturals

CONSTANTS
  Hosts,
  Nonces,
  MaxGen,
  MaxConnEpoch,
  BrokenAllowConflictNonce,
  BrokenSkipAckVerify,
  BrokenSkipGenGuard,
  BrokenLaunchUnready

VARIABLES
  activeHost,
  targetReady,
  gen,
  connEpoch,
  nonceStatus,
  nonceContextHost,
  nonceHost,
  nonceGen,
  nonceExecConn,
  nonceAckValid,
  dirCount,
  clientSettled,
  navCount,
  agentCount,
  ackViolation,
  genViolation,
  readyViolation

vars == <<
  activeHost, targetReady, gen, connEpoch, nonceStatus, nonceContextHost,
  nonceHost, nonceGen, nonceExecConn, nonceAckValid, dirCount, clientSettled,
  navCount, agentCount, ackViolation, genViolation, readyViolation
>>

Statuses == {"unused", "in_flight", "prepared", "confirmed", "failed"}
ClientOutcomes == {"none", "ok", "rejected", "stale"}

TypeOK ==
  /\ activeHost \in Hosts \cup {"none"}
  /\ targetReady \in BOOLEAN
  /\ gen \in 1..MaxGen
  /\ connEpoch \in [Hosts -> 0..MaxConnEpoch]
  /\ nonceStatus \in [Nonces -> Statuses]
  /\ nonceContextHost \in [Nonces -> Hosts \cup {"none"}]
  /\ nonceHost \in [Nonces -> Hosts \cup {"none"}]
  /\ nonceGen \in [Nonces -> 0..MaxGen]
  /\ nonceExecConn \in [Nonces -> 0..MaxConnEpoch]
  /\ nonceAckValid \in [Nonces -> BOOLEAN]
  /\ dirCount \in [Nonces -> 0..2]
  /\ clientSettled \in [Nonces -> ClientOutcomes]
  /\ navCount \in [Nonces -> 0..1]
  /\ agentCount \in [Nonces -> 0..1]
  /\ ackViolation \in BOOLEAN
  /\ genViolation \in BOOLEAN
  /\ readyViolation \in BOOLEAN

Init ==
  /\ activeHost = "A"
  /\ targetReady = TRUE
  /\ gen = 1
  /\ connEpoch = [h \in Hosts |-> 0]
  /\ nonceStatus = [n \in Nonces |-> "unused"]
  /\ nonceContextHost = [n \in Nonces |-> "none"]
  /\ nonceHost = [n \in Nonces |-> "none"]
  /\ nonceGen = [n \in Nonces |-> 0]
  /\ nonceExecConn = [n \in Nonces |-> 0]
  /\ nonceAckValid = [n \in Nonces |-> FALSE]
  /\ dirCount = [n \in Nonces |-> 0]
  /\ clientSettled = [n \in Nonces |-> "none"]
  /\ navCount = [n \in Nonces |-> 0]
  /\ agentCount = [n \in Nonces |-> 0]
  /\ ackViolation = FALSE
  /\ genViolation = FALSE
  /\ readyViolation = FALSE

SwitchHost ==
  /\ gen < MaxGen
  /\ \E h \in Hosts :
      /\ (h /= activeHost \/ ~targetReady)
      /\ activeHost' = h
      /\ targetReady' = TRUE
      /\ gen' = gen + 1
  /\ UNCHANGED <<connEpoch, nonceStatus, nonceContextHost, nonceHost, nonceGen,
                 nonceExecConn, nonceAckValid, dirCount, clientSettled,
                 navCount, agentCount, ackViolation, genViolation, readyViolation>>

InvalidateContext ==
  /\ gen < MaxGen
  /\ targetReady = TRUE
  /\ targetReady' = FALSE
  /\ gen' = gen + 1
  /\ UNCHANGED <<activeHost, connEpoch, nonceStatus, nonceContextHost, nonceHost,
                 nonceGen, nonceExecConn, nonceAckValid, dirCount, clientSettled,
                 navCount, agentCount, ackViolation, genViolation, readyViolation>>

HostReconnect ==
  /\ \E h \in Hosts :
      /\ connEpoch[h] < MaxConnEpoch
      /\ connEpoch' = [connEpoch EXCEPT ![h] = @ + 1]
  /\ UNCHANGED <<activeHost, targetReady, gen, nonceStatus, nonceContextHost,
                 nonceHost, nonceGen, nonceExecConn, nonceAckValid, dirCount,
                 clientSettled, navCount, agentCount, ackViolation, genViolation,
                 readyViolation>>

BeginRemoteCreate(n) ==
  /\ nonceStatus[n] = "unused"
  /\ IF BrokenLaunchUnready THEN TRUE ELSE (targetReady = TRUE /\ activeHost \in Hosts)
  /\ \E execHost \in Hosts :
      /\ nonceStatus' = [nonceStatus EXCEPT ![n] = "in_flight"]
      /\ nonceContextHost' = [nonceContextHost EXCEPT ![n] = activeHost]
      /\ nonceHost' = [nonceHost EXCEPT ![n] = execHost]
      /\ nonceGen' = [nonceGen EXCEPT ![n] = gen]
      /\ nonceExecConn' = [nonceExecConn EXCEPT ![n] = connEpoch[execHost]]
      /\ nonceAckValid' = [nonceAckValid EXCEPT ![n] = FALSE]
      /\ readyViolation' = (readyViolation \/ ~targetReady)
  /\ UNCHANGED <<activeHost, targetReady, gen, connEpoch, dirCount, clientSettled,
                 navCount, agentCount, ackViolation, genViolation>>

TargetPrepareDir(n) ==
  /\ \/ nonceStatus[n] = "in_flight"
     \/ (BrokenAllowConflictNonce /\ nonceStatus[n] = "prepared" /\ dirCount[n] < 2)
  /\ dirCount[n] < 2
  /\ nonceStatus' = [nonceStatus EXCEPT ![n] = "prepared"]
  /\ dirCount' = [dirCount EXCEPT ![n] = @ + 1]
  /\ UNCHANGED <<activeHost, targetReady, gen, connEpoch, nonceContextHost,
                 nonceHost, nonceGen, nonceExecConn, nonceAckValid, clientSettled,
                 navCount, agentCount, ackViolation, genViolation, readyViolation>>

TargetConfirmWorkspace(n) ==
  /\ nonceStatus[n] = "prepared"
  /\ nonceStatus' = [nonceStatus EXCEPT ![n] = "confirmed"]
  /\ nonceAckValid' = [nonceAckValid EXCEPT ![n] = TRUE]
  /\ UNCHANGED <<activeHost, targetReady, gen, connEpoch, nonceContextHost,
                 nonceHost, nonceGen, nonceExecConn, dirCount, clientSettled,
                 navCount, agentCount, ackViolation, genViolation, readyViolation>>

TamperOrTimeout(n) ==
  /\ nonceStatus[n] \in {"in_flight", "prepared"}
  /\ nonceStatus' = [nonceStatus EXCEPT ![n] = "failed"]
  /\ nonceAckValid' = [nonceAckValid EXCEPT ![n] = FALSE]
  /\ UNCHANGED <<activeHost, targetReady, gen, connEpoch, nonceContextHost,
                 nonceHost, nonceGen, nonceExecConn, dirCount, clientSettled,
                 navCount, agentCount, ackViolation, genViolation, readyViolation>>

SlotIsCurrent(n) ==
  /\ targetReady = TRUE
  /\ nonceGen[n] = gen
  /\ nonceContextHost[n] = activeHost
  /\ nonceHost[n] \in Hosts
  /\ nonceExecConn[n] = connEpoch[nonceHost[n]]

ClientSettleVerified(n) ==
  /\ nonceStatus[n] = "confirmed"
  /\ nonceAckValid[n] = TRUE
  /\ clientSettled[n] = "none"
  /\ SlotIsCurrent(n)
  /\ clientSettled' = [clientSettled EXCEPT ![n] = "ok"]
  /\ navCount' = [navCount EXCEPT ![n] = 1]
  /\ agentCount' = [agentCount EXCEPT ![n] = 1]
  /\ UNCHANGED <<activeHost, targetReady, gen, connEpoch, nonceStatus,
                 nonceContextHost, nonceHost, nonceGen, nonceExecConn,
                 nonceAckValid, dirCount, ackViolation, genViolation, readyViolation>>

ClientDropStale(n) ==
  /\ nonceStatus[n] = "confirmed"
  /\ nonceAckValid[n] = TRUE
  /\ clientSettled[n] = "none"
  /\ ~SlotIsCurrent(n)
  /\ IF BrokenSkipGenGuard
       THEN /\ clientSettled' = [clientSettled EXCEPT ![n] = "ok"]
            /\ navCount' = [navCount EXCEPT ![n] = 1]
            /\ agentCount' = [agentCount EXCEPT ![n] = 1]
            /\ genViolation' = TRUE
       ELSE /\ clientSettled' = [clientSettled EXCEPT ![n] = "stale"]
            /\ UNCHANGED <<navCount, agentCount, genViolation>>
  /\ UNCHANGED <<activeHost, targetReady, gen, connEpoch, nonceStatus,
                 nonceContextHost, nonceHost, nonceGen, nonceExecConn,
                 nonceAckValid, dirCount, ackViolation, readyViolation>>

ClientRejectUnverified(n) ==
  /\ nonceStatus[n] = "failed"
  /\ clientSettled[n] = "none"
  /\ IF BrokenSkipAckVerify
       THEN /\ clientSettled' = [clientSettled EXCEPT ![n] = "ok"]
            /\ navCount' = [navCount EXCEPT ![n] = 1]
            /\ agentCount' = [agentCount EXCEPT ![n] = 1]
            /\ ackViolation' = TRUE
       ELSE /\ clientSettled' = [clientSettled EXCEPT ![n] = "rejected"]
            /\ UNCHANGED <<navCount, agentCount, ackViolation>>
  /\ UNCHANGED <<activeHost, targetReady, gen, connEpoch, nonceStatus,
                 nonceContextHost, nonceHost, nonceGen, nonceExecConn,
                 nonceAckValid, dirCount, genViolation, readyViolation>>

TerminalIdle ==
  /\ gen = MaxGen
  /\ \A h \in Hosts : connEpoch[h] = MaxConnEpoch
  /\ \A n \in Nonces : clientSettled[n] /= "none" \/ (~targetReady /\ nonceStatus[n] = "unused")
  /\ UNCHANGED vars

Next ==
  \/ SwitchHost
  \/ InvalidateContext
  \/ HostReconnect
  \/ TerminalIdle
  \/ \E n \in Nonces :
      \/ BeginRemoteCreate(n)
      \/ TargetPrepareDir(n)
      \/ TargetConfirmWorkspace(n)
      \/ TamperOrTimeout(n)
      \/ ClientSettleVerified(n)
      \/ ClientDropStale(n)
      \/ ClientRejectUnverified(n)

Spec == Init /\ [][Next]_vars

LiveSpec ==
  /\ Init
  /\ [][Next]_vars
  /\ \A n \in Nonces :
      /\ WF_vars(TargetPrepareDir(n))
      /\ WF_vars(TargetConfirmWorkspace(n))
      /\ WF_vars(ClientSettleVerified(n))
      /\ WF_vars(ClientDropStale(n))
      /\ WF_vars(ClientRejectUnverified(n))

\* ---- Safety Invariants ----

SingleDirPerNonce ==
  \A n \in Nonces : dirCount[n] <= 1

VerifiedAckBeforeNavAndAgent ==
  /\ ~ackViolation
  /\ \A n \in Nonces :
      (navCount[n] > 0 \/ agentCount[n] > 0) => (nonceAckValid[n] = TRUE /\ nonceStatus[n] = "confirmed")

CurrentGenBeforeNavAndAgent ==
  ~genViolation

ReadyBeforeLaunch ==
  ~readyViolation

FilesPreservedOnFailure ==
  \A n \in Nonces : (nonceStatus[n] = "prepared" \/ nonceStatus[n] = "confirmed") => dirCount[n] = 1

StaleConfirmedIsPendingOnly ==
  \A n \in Nonces : (clientSettled[n] = "stale" /\ nonceStatus[n] = "confirmed") =>
    (dirCount[n] = 1 /\ navCount[n] = 0 /\ agentCount[n] = 0)

\* ---- Temporal Liveness Properties ----

InFlightAlwaysTerminates ==
  \A n \in Nonces : (nonceStatus[n] = "in_flight") ~> (nonceStatus[n] \in {"confirmed", "failed"})

TerminalCreateAlwaysSettles ==
  \A n \in Nonces : (nonceStatus[n] \in {"confirmed", "failed"}) ~> (clientSettled[n] /= "none")

=============================================================================
