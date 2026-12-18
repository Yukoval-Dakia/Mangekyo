#!/bin/sh
exec vitest run scripts/eval packages/presentation-runtime/mkx \
  executors/llm-transport executors/agent-platform executors/teaching executors/memory-engine \
  modules/companion modules/learner runtime/host/companion/test runtime/host/research/test \
  half-step-chip.test.tsx man116-purpose-erasure.test.tsx "$@"
