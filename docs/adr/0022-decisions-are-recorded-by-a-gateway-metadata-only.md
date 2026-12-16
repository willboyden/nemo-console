# ADR-0022: Nemotron Decision is recorded by a gateway in front of the engine, metadata only

Status: Accepted (unreleased, 2026-12-15)

## Context

NVIDIA Nemotron 3.5 Decision is an 8B model that writes no text. A request (`POST /v1/systemone`) holds a `state` and
named `questions`; the answer is a probability per option. The operator wants to see it at work: what it is asked, how
sure it is, how long it takes, and where else it would help.

The usual recording points did not know this API when this was decided: the LiteLLM router has no such route, and
Switchyard gained a decision client only in 0.4.0, where the calls are made but not kept. The engine's own metrics count requests and tokens, not
decisions: which option won, and by how much, is only in the response body.

What is judged is often private (prompts, commands, documents, tool results).

## Decision

1. **A small recording gateway is the only way to the engine.** It forwards `/v1/systemone` and the read-only paths,
   writes one JSON line per decision, exports one OTLP trace, and keeps counters. It joins a caller's `traceparent`, so
   a decision shows up inside the agent step that asked for it.
2. **Metadata only.** Sizes, timings, question ids and types, option names with their probabilities, a caller label and
   a purpose label. Never the state, the instructions or the option descriptions. There is no switch to record them.
3. **The console reads the records, not the engine.** The reader trusts nothing in them (bounds, field checks, no
   links followed) and aggregates on request; nothing is copied into the console's database.
4. **Questions in one request share one engine call**, so a trace has one engine span with an event per question. No
   per-question duration is shown, because none exists.
5. **The Decide tab is admin-only and keeps nothing.** It goes through the same gateway, so it appears in the log like
   any other caller, labelled `nemo-console`. The audit log stores sizes, the layout and the purpose label; a field the route does not
   know is counted, not copied.
6. **Starting and stopping goes through the lab launcher** (`decision-local`), as for Flare (ADR-0020).
7. **Confidence is shown as what it is**: the model card says it is not a calibrated chance of being right. The page
   says so wherever it draws one.

## Consequences

- A caller that reaches the engine some other way would be invisible; the engine therefore sits on an internal network
  whose only other member is the gateway.
- Question ids and option names are visible to console viewers. Callers must treat them as identifiers.
- When the router and Switchyard learn this API, they can call the gateway and gain traces without a change here.

## Alternatives considered

- **Record in the console only.** Rejected: only the Decide tab's own calls would be seen.
- **Parse the engine's log.** Rejected: it has no answers, and its format is not an interface.
- **Record the text behind an admin switch**, as the Relay trace explorer does for captured content. Rejected for now:
  nothing on the page needs it, and the safest copy of private text is the one that is not made.
