---- MODULE CommandIdempotencyAndRev ----
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Writers, Eraser, Cmds, MaxRev
Kinds == {"write", "purpose", "grant"}
NoReceipt == [state |-> "none", rev |-> 0, hash |-> 0, epoch |-> 0, wm |-> 0, kind |-> "none"]

VARIABLES lockHolder, rev, accessEpoch, deletionWatermark, burned, cmdLog, contentHash
Init ==
  /\ lockHolder = 0 /\ rev = 0 /\ accessEpoch = 0 /\ deletionWatermark = 0 /\ burned = FALSE
  /\ cmdLog = [c \in Cmds |-> NoReceipt] /\ contentHash = 0

Acquire(w) ==
  /\ lockHolder = 0 /\ lockHolder' = w
  /\ UNCHANGED <<rev, accessEpoch, deletionWatermark, burned, cmdLog, contentHash>>

Release(w) ==
  /\ lockHolder = w /\ lockHolder' = 0
  /\ UNCHANGED <<rev, accessEpoch, deletionWatermark, burned, cmdLog, contentHash>>

Replay(w, c) ==
  /\ lockHolder = w /\ cmdLog[c].state = "done"
  /\ UNCHANGED <<lockHolder, rev, accessEpoch, deletionWatermark, burned, cmdLog, contentHash>>

Commit(w, c, k, expectedRev, witnessEpoch) ==
  /\ lockHolder = w /\ cmdLog[c].state = "none" /\ ~burned
  /\ expectedRev = rev /\ rev < MaxRev
  /\ (k = "grant" => witnessEpoch = accessEpoch /\ witnessEpoch >= 1)
  /\ cmdLog' = [cmdLog EXCEPT ![c] = [state |-> "done", rev |-> rev + 1, hash |-> c,
       epoch |-> IF k = "grant" THEN witnessEpoch ELSE accessEpoch,
       wm |-> deletionWatermark, kind |-> k]]
  /\ rev' = rev + 1 /\ contentHash' = c
  /\ accessEpoch' = IF k = "purpose" THEN accessEpoch + 1 ELSE accessEpoch
  /\ UNCHANGED <<lockHolder, deletionWatermark, burned>>

Erase ==
  /\ lockHolder = Eraser /\ ~burned /\ accessEpoch < MaxRev + 1
  /\ deletionWatermark' = 1 /\ burned' = TRUE /\ contentHash' = 3
  /\ accessEpoch' = accessEpoch + 1 /\ UNCHANGED <<lockHolder, rev, cmdLog>>

Next ==
  \/ \E w \in Writers \cup {Eraser} : Acquire(w)
  \/ \E w \in Writers \cup {Eraser} : Release(w)
  \/ \E w \in Writers, c \in Cmds : Replay(w, c)
  \/ \E w \in Writers, c \in Cmds, k \in Kinds,
       er \in 0..MaxRev, ee \in 0..(MaxRev + 1) : Commit(w, c, k, er, ee)
  \/ Erase

Inv_NoBurnedResurrection ==
  /\ burned <=> deletionWatermark = 1
  /\ burned => contentHash = 3 /\ accessEpoch >= deletionWatermark
  /\ contentHash = 3 => burned

Inv_IdempotentReceiptStable ==
  /\ \A c \in Cmds : cmdLog[c].state = "done" =>
       /\ cmdLog[c].hash = c /\ cmdLog[c].rev \in 1..rev
       /\ cmdLog[c].epoch <= accessEpoch /\ cmdLog[c].wm <= deletionWatermark
  /\ \A c \in Cmds : cmdLog[c].state = "none" => cmdLog[c] = NoReceipt
  /\ \A c1, c2 \in Cmds :
       c1 /= c2 /\ cmdLog[c1].state = "done" /\ cmdLog[c2].state = "done"
       => cmdLog[c1].rev /= cmdLog[c2].rev

Inv_NoLostUpdate ==
  /\ rev \in 0..MaxRev
  /\ rev = Cardinality({cmdLog[c].rev : c \in {d \in Cmds : cmdLog[d].state = "done"}})
  /\ rev = 0 => contentHash \in {0, 3}
  /\ rev > 0 => burned \/ \E c \in Cmds :
       /\ cmdLog[c].state = "done" /\ cmdLog[c].rev = rev /\ cmdLog[c].hash = contentHash

Inv_GrantContinuationSound ==
  \A c \in Cmds :
    cmdLog[c].state = "done" /\ cmdLog[c].kind = "grant" =>
      /\ cmdLog[c].wm = 0 /\ cmdLog[c].epoch >= 1 /\ cmdLog[c].epoch <= accessEpoch
      /\ cmdLog[c].hash = c

====
