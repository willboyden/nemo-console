# Architecture decision records

One record per row of the decision table in [`../ARCHITECTURE.md`](../ARCHITECTURE.md) section 1. Status of every
record is **Accepted** (v0.1.0 unless the record says otherwise). Where the code deviates from a decision, the record
says so under "Consequences". Since 0.4.0 the backend is Rust (ADR 0016); records written for the Python backend name
its files (`*.py`), which map one to one to `backend/crates/nemo-console/src/**/*.rs`.

| ADR | Decision |
|---|---|
| [0001](0001-hexagonal-core-and-systemadapter-port.md) | Hexagonal core with a `SystemAdapter` port |
| [0002](0002-host-run-fastapi-on-loopback.md) | Host-run FastAPI on loopback, not a container |
| [0003](0003-single-commandrunner-choke-point.md) | All process control through one `CommandRunner` |
| [0004](0004-core-owns-config-file-io.md) | The core owns config-file IO; adapters validate and restart |
| [0005](0005-apply-flow-with-auto-rollback.md) | Apply = validate, diff, confirm, backup, write, restart, health check, auto-rollback |
| [0006](0006-non-authoritative-validators-say-so.md) | Proxy validators declare `authoritative=false` |
| [0007](0007-trust-policy-files-read-only.md) | Relay trust/policy files are read-only |
| [0008](0008-dynamo-params-as-generated-compose-override.md) | Dynamo tunables as a generated compose override |
| [0009](0009-dynamo-lifecycle-via-docker-compose-directly.md) | Dynamo lifecycle via `docker compose`, never the model-switch helper |
| [0010](0010-events-carry-metadata-only.md) | Events carry metadata only |
| [0011](0011-playground-proxied-never-persisted.md) | Playground chat is proxied, streamed, never persisted |
| [0012](0012-sqlite-wal-and-sse.md) | SQLite (WAL) for state, SSE for live streams |
| [0013](0013-zero-build-zero-npm-frontend.md) | Zero-build frontend with zero runtime npm dependencies and a strict CSP |
| [0014](0014-localhost-security-baseline.md) | Localhost-service security baseline applied in full |
| [0015](0015-guardrails-rails-editable-weakening-deliberate.md) | NeMo Guardrails rails configs are editable; weakening them needs an explicit marker (exception to 0007) |
| [0016](0016-backend-rewritten-in-rust.md) | The backend is rewritten in Rust; the last Python backend stays the parity reference (amends 0002) |
| [0017](0017-model-optimizer-is-a-background-job.md) | Model Optimizer is a background job the console starts and then only reads (addendum 10.9) |
| [0018](0018-nemo-gym-smoke-is-a-console-owned-background-run.md) | A NeMo Gym smoke run is a background run the console owns; containment is part of health (addendum 10.10) |
| [0019](0019-live-config-checks-mirror-the-backend.md) | Live config checks in the browser mirror the backend validators (drift-tested); the backend still decides |
| [0020](0020-flare-runs-through-the-lab-launcher-on-sm120-and-sm121.md) | NVIDIA Flare runs through the lab launcher on sm120 and sm121 targets; the console never talks to a remote engine |
| [0021](0021-relay-traces-are-read-from-the-capture-files-content-is-admin-only.md) | Relay traces are read from Relay's own capture files; the index holds metadata only; content is an admin-only, switchable read (addendum 9.12) |
| [0022](0022-decisions-are-recorded-by-a-gateway-metadata-only.md) | Nemotron Decision: decisions are recorded by a gateway in front of the engine, metadata only; the console reads the records |
