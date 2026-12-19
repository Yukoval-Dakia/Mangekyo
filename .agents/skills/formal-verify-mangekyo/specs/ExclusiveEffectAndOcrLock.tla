---- MODULE ExclusiveEffectAndOcrLock ----
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Workers, MaxGen, StrikeLimit
Outcomes == {"done", "unknown"}

VARIABLES effect, paidSends, generation, attemptGen, resultGen,
          leaseHolders, zeroOutputStreak, breakerOpen
Init ==
  /\ effect = "none" /\ paidSends = 0 /\ generation = 1
  /\ attemptGen = [w \in Workers |-> 0] /\ resultGen = 0
  /\ leaseHolders = {} /\ zeroOutputStreak = 0 /\ breakerOpen = FALSE

StartEffect(w) ==
  /\ w \in Workers /\ effect = "none" /\ paidSends < 1
  /\ effect' = "started" /\ paidSends' = paidSends + 1
  /\ UNCHANGED <<generation, attemptGen, resultGen, leaseHolders, zeroOutputStreak, breakerOpen>>

FinishEffect(o) ==
  /\ effect = "started" /\ o \in Outcomes /\ effect' = o
  /\ UNCHANGED <<paidSends, generation, attemptGen, resultGen, leaseHolders,
       zeroOutputStreak, breakerOpen>>

Dispatch(w) ==
  /\ attemptGen[w] = 0 /\ attemptGen' = [attemptGen EXCEPT ![w] = generation]
  /\ UNCHANGED <<effect, paidSends, generation, resultGen, leaseHolders,
       zeroOutputStreak, breakerOpen>>

CommitResult(w) ==
  /\ attemptGen[w] = generation /\ attemptGen[w] > 0 /\ effect = "done"
  /\ resultGen' = generation /\ attemptGen' = [attemptGen EXCEPT ![w] = 0]
  /\ UNCHANGED <<effect, paidSends, generation, leaseHolders, zeroOutputStreak, breakerOpen>>

Abandon(w) ==
  /\ attemptGen[w] > 0 /\ attemptGen' = [attemptGen EXCEPT ![w] = 0]
  /\ UNCHANGED <<effect, paidSends, generation, resultGen, leaseHolders,
       zeroOutputStreak, breakerOpen>>

AdvanceGeneration ==
  /\ generation < MaxGen /\ generation' = generation + 1 /\ resultGen' = 0
  /\ UNCHANGED <<effect, paidSends, attemptGen, leaseHolders, zeroOutputStreak, breakerOpen>>

AcquireLease(w) ==
  /\ leaseHolders = {} /\ leaseHolders' = leaseHolders \cup {w}
  /\ UNCHANGED <<effect, paidSends, generation, attemptGen, resultGen,
       zeroOutputStreak, breakerOpen>>

ReleaseLease(w) ==
  /\ w \in leaseHolders /\ leaseHolders' = leaseHolders \ {w}
  /\ UNCHANGED <<effect, paidSends, generation, attemptGen, resultGen,
       zeroOutputStreak, breakerOpen>>

MaintenanceZero(w) ==
  /\ leaseHolders = {w} /\ ~breakerOpen /\ zeroOutputStreak < StrikeLimit
  /\ zeroOutputStreak' = zeroOutputStreak + 1
  /\ breakerOpen' = (zeroOutputStreak + 1 = StrikeLimit)
  /\ UNCHANGED <<effect, paidSends, generation, attemptGen, resultGen, leaseHolders>>

Next ==
  \/ \E w \in Workers : StartEffect(w)
  \/ \E o \in Outcomes : FinishEffect(o)
  \/ \E w \in Workers : Dispatch(w)
  \/ \E w \in Workers : CommitResult(w)
  \/ \E w \in Workers : Abandon(w)
  \/ AdvanceGeneration
  \/ \E w \in Workers : AcquireLease(w)
  \/ \E w \in Workers : ReleaseLease(w)
  \/ \E w \in Workers : MaintenanceZero(w)

Inv_AtMostOncePaidSend ==
  /\ paidSends <= 1 /\ ((effect = "none") <=> (paidSends = 0))

Inv_NoStaleGenerationCommit ==
  /\ generation \in 1..MaxGen /\ resultGen \in {0, generation}
  /\ \A w \in Workers : attemptGen[w] \in 0..generation

Inv_ExclusiveMaintenanceLease ==
  /\ leaseHolders \subseteq Workers /\ Cardinality(leaseHolders) <= 1

Inv_CircuitBreakerMonotonic ==
  /\ zeroOutputStreak \in 0..StrikeLimit
  /\ breakerOpen <=> zeroOutputStreak = StrikeLimit

====
