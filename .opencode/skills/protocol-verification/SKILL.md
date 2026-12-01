---
name: protocol-verification
description: Use when designing or changing a network or concurrency protocol.
---

Write the state machine: states, messages, timeouts, and what happens to each message in each state.
List safety and liveness properties. Model-check with TLA+; use ProVerif for security properties.
Use standard cryptographic libraries and constructions; never invent primitives.
Differential-test implementations against the model or a reference.
