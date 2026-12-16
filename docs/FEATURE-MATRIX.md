# Feature matrix

Two columns are kept apart on purpose.

**Status:** *Implemented* (code exists and was read), *Partial* (exists with a stated gap), *Not planned*.

**Verification:**

- **verified live**: exercised through the console against a real Switchyard 0.3.0, Relay 0.9.2 and Dynamo 1.5.0
  on one workstation. These checks were performed by the project maintainer on 2026-09-24, after the build;
  the documentation author was told the list and did **not** repeat them. Items the documentation author did run
  are marked **(re-run)** with what was run.
- **fakes only**: covered by offline tests with fake runners/HTTP and captured fixtures; never seen working on the
  real system.
- **unverified**: not exercised by tests or by a live run in a way that proves the claim.

> **0.4.0 (Rust backend).** Every "verified live" below was observed with the PYTHON backend (0.1-0.3). The Rust
> backend of 0.4.0 matches that backend on the parity harness (`make parity`: 1,393 cases, 1,392 equal, the one
> difference documented as PORTING D-6, every system, against fakes) and passes the same ported tests, but
> it has **not** been run against the real systems yet: for 0.4.0 read
> "verified live" as "verified live in 0.3.x; implemented and parity-checked in 0.4.0". Gates for 0.4.0: `cargo test
> --locked` 842 passed / 0 failed (the live smoke tests return early without `NEMO_LIVE` / `NEMO_CONSOLE_LIVE`),
> rustfmt and clippy `-D warnings` clean, cargo-deny and cargo-audit clean, crate-age 265 locked crates with 0 too new
> and 2 security exceptions, frontend `node --test` 122 passed, browser suite (headless Chrome 151) 13 routes and 46
> pages and tabs with no error state, parity against the last Python backend 1,393 cases with 1,392 equal and the one
> difference documented (PORTING D-6), all 936 pytest ids mapped to Rust tests, and the cross-implementation checks
> (state directory, launcher, startup errors) passing; the clean-clone runs are in `backend/PORTING.md` A-8 and A-9.
>
> **0.5.0** adds the Model Optimizer and NeMo Gym (sections below). Their status read paths are the first rows
> verified live with the Rust backend (2026-11-03, against the installed lab wrappers); their actions are fakes only.
> Gates for 0.5.0 are in the README.

Gates re-run for the 0.3 line on 2026-10-17 in the deployment checkout: backend `pytest -q` 470 passed /
2 skipped (the skip count depends on the environment: live smoke tests run only where the stack is up), `ruff check`
clean, `mypy --strict` clean (42 files), frontend `node --test` 96 passed. Earlier, on 2026-09-28:
backend 384 passed / 3 skipped in the author's deployment checkout, frontend 94 passed. From a clean copy of the
release tree outside that checkout (`make setup && make all`): 382 passed / 5 skipped, frontend 94 passed. Passing tests
prove behaviour against fakes, not against production. Fixtures under `backend/crates/nemo-console/tests/fixtures/*` are captured output
from the real systems, which anchors the parsers but not the write paths.

**Live-run list (maintainer-reported, not repeated by me):** Switchyard config validate, stale-sha 409, and apply with
container recreate and health check; Dynamo preflight, `down` (and the confirm gate: 400 without confirm), `up`, then
serving again; playground chat returning 200 (Switchyard route); Relay `doctor_offline`, `gateway_status`,
`agents_list`, `plugins_validate` actions; auth behaviour (public 401, wrong key 401, bootstrap key -> admin); the
capable-tier-dark problem shown live; unauthenticated `POST /v1/stats/reset` -> 200 on Switchyard; status/metrics/events
read paths for all three; security headers/Host/Origin/CSRF/X-Forwarded-For; frontend rendered against the real
backend. **Also verified live (2026-09-24, later pass):** Relay `gateway_restart` (PID changed, three consecutive healthy checks, 400 without `confirm`),
the viewer role (reads 200; audit, validate, playground and every action 403; nothing executed), and a playground chat routed
through Switchyard `auto-local`. **Still not live:** config auto-rollback, Dynamo parameter apply, `stop_sharing_engine`,
Dynamo `restart`, assistive technology, browsers other than headless Firefox and headless Chrome.

## Observe

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Per-system status (health, components, endpoints, problems with a fix) | Implemented | Switchyard, Relay, Dynamo: verified live (read path) | Failure is data: a down system is HTTP 200 with `health=down`. Dynamo "loading" is `degraded` with a summary starting "loading". An opt-in system stopped on purpose is `health=off` (Dynamo with `dynamo_opt_in`, the default, and no container running or restarting: one info problem `dynamo.off`, fix `dynamo_start`); the overall `/health` ignores `off` (fakes only). |
| Metrics snapshot with canonical keys (`sy.*`, `relay.*`, `dyn.*`) | Implemented | verified live (read path, all three) | Keys absent when unreadable; nothing fabricated. `sy.route.calls` counts the newest 2000 routing records (labelled with the window), not a lifetime counter. |
| Metric history 15m / 1h / 24h | Implemented | fakes only for rollup logic; live polling ran with the server | 15 min ring in memory; 1 h and 24 h from 1 minute rollups (SQLite). Same-key series with different labels are **summed**. |
| Events list and SSE stream | Implemented | verified live (read path, all three); SSE caps fakes only; Relay `.gz` rotation read live read-only (2026-10-17: the real `relay-events.jsonl.2.gz`, 4 MiB tail, 417 events parsed) | Switchyard/Relay: metadata allowlists. Relay reads gzipped rotations with size caps; follow tails plain files only. **Dynamo: redacted log lines, not an allowlist (ADR-0010 deviation)**; a variant's real frontend (`dynamo-sv-frontend`) is a log source. The SSE slot is taken inside the generator. |
| Routing summary (by route, model, tier, tokens, errors) | Implemented | event read path verified live; aggregation fakes only | Derived from the last 5000 routing events; windows 15m/1h/24h/7d. |
| Topology | Partial | rendered against the real backend (verified live, before 2026-10-17); edge semantics unverified; the engine probes behind the new defaults were read live (2026-10-17, read-only: lightning running, Bolt / GLM / flashnext / 27B absent) | Edges are approximations, not observed traffic. The edge label "agent gateway" is partly clipped behind a node. Engine nodes come from the setting `topology_engines` (default: lightning, Bolt, GLM, flashnext, the 27B). Opt-in engines and a Dynamo that is `off` are drawn `off` (neutral), not red; an engine whose container does not exist is `off` and labelled "(not deployed)" (fakes only for the rendering); the clients -> Switchyard edge is labelled `default` (fakes only). |
| Switchyard capable-tier-dark detection | Partial | problem shown live (maintainer); logic also fakes (`core_capable_tier.rs`); the not-deployed case read live 2026-10-17 (read-only probe against the real `routes.toml`: flashnext absent -> one info problem) | `switchyard.tier.capable_dark`: alias from `engine_probes` is the `capable_target` model of a `stage_router` route in the parsed `routes.toml` and its container exists but is not running per a shared, cached `docker inspect` (fix: the container's `engine_start` command, which says what it stops, else a compose-dir guess); Switchyard becomes `degraded` with summary prefix "capable tier dark". A container that does not exist is `switchyard.tier.capable_not_deployed` (info, health unchanged). Also the older `/v1/stats` error-count heuristic (`switchyard.capable_tier.upstream_errors`), which reads `calls` as SUCCESSES (the sum of calls and errors equalled `total_requests` on the running 0.3.0, read live 2026-10-06): it fires when errors >= successes (errors > 0) or errors rose since the last poll with no new success, so a target that never succeeded is flagged (fakes). Without the opt-in active probe (next row) a running-but-broken engine is not detected; the default `engine_probes` and `engine_start` entries are deployment-specific. |
| Active capable-tier probe (opt-in, `capable_probe`) | Implemented | verified live 2026-10-26 against the real LiteLLM router through a second console on a scratch port and state dir: a running GLM capable tier answered (verdict ok, 0.2 s, no problem), a wrong key gave the info problem `switchyard.tier.probe_denied` (401; the key value absent from the log), an unset key env gave `switchyard.tier.probe_unconfigured` with nothing sent. The `capable_broken` path: fakes only (`core_capable_probe.rs`); the first live run, before the cache bypass and the retry, reported a 20 s timeout while that engine was busy, which is why both exist | One 1-token completion per running capable-tier alias through the router, background, sequential, >= 300 s apart, one retry; `switchyard.tier.capable_broken` degrades Switchyard. Off by default; each probe is billed to the named key. |
| Relay gateway health | Implemented | verified live (read path) | Any HTTP answer < 500 from the gateway's own `/health` = up (404 expected); upstream from LiteLLM's `/health/liveliness`; unit state from `systemctl --user show`. Never polls `/v1/models` (forwarded to LiteLLM, logged to Langfuse). |
| Relay policy findings (attestation, exporters, PII redaction) | Implemented | part of the Relay status read path (verified live) | Read-only analysis of `plugins.toml`. |
| Relay runtime (addendum 9.17): gateway resources and plugin routing rates as metric keys, runtime diagnostics (admin) | Implemented | fakes and fixtures (sanitized real Relay 0.11.1 diagnostics output); the Prometheus series names were read from the live Prometheus 2026-11-15 | Keys come from Prometheus with fixed expressions and are absent when it is down. Diagnostics need the gateway started with diagnostics on (the lab sets both `NEMO_RELAY_DIAGNOSTICS=1` and `NEMO_RELAY_DIAGNOSTICS_HTTP=1`) and the console running as the gateway's account (else `reason: disabled`); counts and codes only, never event detail. Read live against a 0.11.1 gateway 2026-11-15 (two continuation pages, 256 events). |
| Console self metrics (`/metrics`) and JSON logs | Implemented | fakes only (`test_console_metrics_endpoint`); JSON log lines seen in a local run | Viewer role. |
| OTLP export of console traces | Partial | unverified | Off by default; needs optional `opentelemetry` packages not in the lock file. |

## Configure

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Deployment identities and repo layout as settings (`switchyard_*`, `relay_unit`, `dynamo_compose_project`, `dynamo_services`, `dynamo_containers`, `guardrails_compose_project`, `dcgm_compose_project`, `layout`) | Implemented | fakes only (`core_deployment_settings.rs`: defaults equal the old constants, env overrides, validation, hand-off to the real adapters); the defaults were exercised live 2026-10-26 by the second console's status reads | Read at start only; validated identifiers; Dynamo's stoppable container and OpenShell's network stay constants. |
| Switchyard `routes.toml`: validate (TOML + semantic + real `--dry-run` in a throwaway container) | Implemented | verified live | Authoritative. Requires the image locally. |
| Switchyard apply: CAS, backup, atomic write, recreate, health check | Implemented | verified live (apply with container recreate and health check) | `--no-build` recreate. Resets Switchyard's in-memory stats. |
| Stale `base_sha256` -> 409 | Implemented | verified live | |
| Auto-rollback when post-apply check fails | Implemented | **fakes only** (`test_auto_rollback_when_unhealthy`, `..._when_post_apply_raises`) | Not live. |
| Manual rollback to a stored revision, history, pruning | Implemented | fakes only (`test_manual_rollback_to_a_revision`, `test_rollback_validates_and_scans_the_target_revision`) | Rollback re-runs the validator and secret scan on the target revision; 422 before any write if it fails. |
| Relay `routes.toml` edit (validate + apply + gateway restart) | Implemented | fakes only | Validator is non-authoritative (mirror of another schema); the gateway restart is the real check. Knows `llm_classifier` routes and decision judges (plugin 0.4, Relay 1.0); it does not know which plugin version is installed, and plugin 0.3 refuses a file with decision judges. |
| Relay `plugins.toml` / `config.toml` | Implemented as **read-only by design** | fakes only (`test_post_apply_readonly_file_refused`, `test_read_only_file_is_403`) | Apply refused with 403 `read_only`. Not planned to become writable in v1. |
| Dynamo parameter catalog (14 params), preview of the rendered override | Implemented | preview rendering checked against the real compose (live smoke) | The preview response includes the adapter's `warnings` (the router calls `param_warnings`). |
| Dynamo parameter apply (write override, recreate worker, rollback on unhealthy) | Implemented | **unverified live** (fakes only); the refusal while a variant runs verified live read-only (2026-10-17: Super VL stack, `apply_params` refused, no override written) | Refused, with the files named, while the live stack runs from a repo override file (it would rewrite the base worker command over the variant's). |
| Dynamo compose files in use (from the containers' compose labels) | Implemented | read path verified live read-only (2026-10-17: the Super VL stack resolved to `docker-compose.yml` + `docker-compose.super-vl.yml`, both GPUs from the merged config, version `1.6.0-nemotron-3.5-super-vl-dev.1` instead of the nginx digest, the sv-frontend listed); up/down/restart with those files: fakes only | Label trust rules in ARCHITECTURE 9.6 and THREAT-MODEL T-9; an untrusted label refuses every lifecycle action. |
| Dynamo override / compose through the config API | Partial | fakes only | Backend exposes `compose` (read-only) and `override` (editable). The hand-edited override is a **closed allowlist**: no single-dash or unknown flags; `$` only in tokens byte-identical to the base compose; `--model`/`--served-model-name` equal the base; env keys must exist in the base and carry no `$` or secret-looking value; fail-closed if the base is unreadable. Also rejected: duplicate flags (normalised across `--x=v`, `_`/`-`, `--no-x`), `--speculative-config` other than exactly `{"method":"mtp","num_speculative_tokens":1..8}`, and path/JSON-looking values that differ from the base. **Gap:** enum-valued flags are not checked against catalog choices and numbers are not type-checked (admin-only, argv list). An absent override reads as empty and the first apply creates it (0600). The UI has **no config tab for Dynamo**. |
| Secret-shape refusal in config content | Implemented | fakes only | Applied on apply and on rollback targets. Pattern-based (R-8). Routes validators also error on non-loopback, non-single-label `base_url` hosts and on userinfo (`test_base_url_rejected`, `test_offbox_base_url_is_an_error_diagnostic`). |
| Settings (URLs, poll interval, credential env-var names) | Implemented | (re-run earlier: GET showed `[set, N chars]`; a non-loopback URL was rejected with 422) | URL changes need a restart. `state_dir` is shown `~`-relative to non-admins. |

## Act

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Danger levels; `confirm:true` for disruptive/destructive; per-system busy lock | Implemented | confirm gate live for Dynamo `down` (400 without confirm); rest fakes only | Default action timeout 900 s, per-action overrides via `action_timeouts` (e.g. `dynamo.up`). Validate calls are capped by a semaphore of 2. |
| Switchyard `restart` (recreate), `dry_run_config` | Implemented | recreate verified live via config apply; `dry_run_config` fakes only | |
| Switchyard `reset_stats` | Implemented | unauthenticated `POST /v1/stats/reset` -> 200 live (maintainer); console action itself fakes only | Needs no credential; the former `switchyard.auth` problem code no longer exists. |
| Relay `gateway_status`, `doctor_offline`, `agents_list`, `plugins_validate` | Implemented | verified live (maintainer) | Output carries caveats: passing `plugins validate`/`doctor` does not prove the gateway starts. |
| Relay `gateway_restart` | Implemented | verified live (maintainer, 2026-09-24: PID 2024310 -> 2358531, 3 consecutive healthy checks, ~3 s) | Waits for several consecutive healthy checks and a stable PID. |
| Dynamo `preflight`, `down`, `up` | Implemented | verified live (through the console, then serving again; 2026-09-24, base stack); preflight against the Super VL stack verified live read-only (2026-10-17) | Compose-only, with the compose files in use. Preflight output includes machine-readable `shares_card:` and `router_aliases_dark:` lines, and (2026-10-06) `stoppable:`. Sharers are classified by the `dynamo_*` settings (exclusive / coexisting / ignored / unknown); `up` is refused while an exclusive or unknown container runs on the card, with `dynamo_start` as the fix for the default model (the classification is fakes only; device-request shapes were read live). |
| Dynamo `restart`, `up_mock` | Implemented | fakes only | Not live. |
| Dynamo `up` with `stop_sharing_engine=true` | Implemented | **unverified** (fakes only) | Stops only the opt-in 27B (`STOPPABLE_ENGINE`, name- and label-verified), never the default model: with that on the card `up` stays refused. |
| Dynamo card settings (`dynamo_opt_in`, `dynamo_start`, `default_model_start`, `dynamo_exclusive_engines`, `dynamo_coexisting_engines`, `dynamo_ignored_containers`, `dynamo_dark_while_held`) | Implemented | fakes only (`core_dynamo_policy.rs`, `dynamo_adapter.rs`) | Environment only (`NEMO_CONSOLE_*`), not editable through `PUT /settings`. The commands are display only. Defaults name the author's containers. |

## Interact

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Playground chat (streamed proxy, `max_tokens` clamp, server-side credential, not persisted) | Implemented | verified live: 200 through a Switchyard route (maintainer) | Admin only. Sends `Accept-Encoding: identity`. Other systems' playgrounds not live. Switchyard's default route is `super-lightning` when it exists, else the first route (fakes only). |
| "Served by" route/tier badges | Partial | unverified | Header names are guessed; **absent from real Switchyard responses**, so badges are normally empty. |
| Relay playground | Partial | unverified live; fakes (`test_relay_playground_sends_the_key_named_for_relay`) | `playground_key_env` maps `relay` to `LITELLM_API_KEY` by default (the gateway's `/v1/*` answers 401 without a bearer); default route `super-lightning` when present. |
| Dynamo playground | Implemented | unverified | Direct to the Dynamo frontend, bypassing the router and any output filtering. |

## Security and access

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Security headers on all responses (CSP, nosniff, referrer, frame, COOP/CORP, no-store on `/api`) | Implemented | verified live; (re-run: headers present on `/api/v1/health`) | |
| `Host` allowlist (421) | Implemented | verified live; (re-run: forged Host -> 421) | |
| Origin check and `X-Console: 1` (403) | Implemented | verified live; (re-run: POST without header -> 403) | |
| `X-Forwarded-For` / `Forwarded` disables loopback trust; loopback trust off by default and forced off for non-loopback host or `allowed_hosts` | Implemented | header behaviour verified live; forced-off rule fakes only | `trust_loopback` defaults to false. |
| Bearer keys (hashed), first-start key file 0600, `mint-key` | Implemented | bootstrap key -> admin, wrong key 401, public 401 verified live (maintainer); (re-run earlier: 0600 files, path-only output) | Default: no key -> role `public`, 401 everywhere except `/health`. |
| Roles: admin | Implemented | verified live via the bootstrap key (maintainer) | |
| Roles: viewer | Implemented | verified live (maintainer, 2026-09-24: viewer key reads 200, audit/validate/playground/actions 403, nothing executed); tests: `test_bearer_keys_roles_and_wrong_key`, `test_viewer_may_only_run_viewer_role_actions` | |
| Every route has exactly one role dependency (enumerated test) | Implemented | fakes-only test of the real app | `test_every_route_carries_exactly_one_role_dependency` |
| Redaction of secrets in all outputs | Implemented | fakes only | |
| Append-only audit | Implemented | fakes only | Records authenticated, authorised mutating calls only. Denials are counted (`nemo_console_denied_requests_total{status}`), kept in a 100-entry ring and logged at most once a minute; never table rows. |
| Audit params blob is valid JSON by construction | Implemented | fakes only (`test_token_key_in_body_does_not_poison_audit`, `test_poisoned_row_does_not_break_list`, `test_audit_write_of_pathological_body_is_fast`) | Oversize becomes `{"_truncated":true,"bytes":n,"keys":[...]}`; unparseable legacy rows are tolerated on read; URL userinfo is redacted (`test_url_userinfo_redacted_in_audit`). |
| Redaction / secret scan bounds | Implemented | fakes only (`test_redact_and_find_secret_are_not_quadratic`) | Prefix `{0,40}`, 4000-character chunks, linear time. **A secret straddling a chunk boundary could slip through.** |
| Static file serving hardening | Implemented | fakes only (`test_static_rejects_dotdot_before_resolving`, `test_nul_in_static_path_is_404_not_500`, `test_static_allowlist_and_traversal`); verified live with `curl --path-as-is` (maintainer) | Rejects `..`, `//`, backslash, NUL, `.` segments, once/twice-decoded forms, before `resolve()`; the file must stay inside its own allowlisted directory. |
| Viewer sees config with literal secrets redacted | Implemented | fakes only (`test_viewer_gets_redacted_config_admin_gets_raw`) | Env-var names are kept; admins get raw content; `sha256` is always of the raw file. |
| Playground credential env-name allowlist | Implemented | fakes only (`test_playground_key_env_must_be_allowlisted`, `test_env_supplied_disallowed_key_name_is_ignored`) | Names set through the Settings API must be `LITELLM_*`, `NEMO_CONSOLE_PLAYGROUND_*` or `*_API_KEY`; a stored disallowed name is ignored. Names supplied by the operator's config file or environment (`NEMO_CONSOLE_PLAYGROUND_KEY_ENV`) are unrestricted. |
| Concurrency cap on validation | Implemented | fakes only (`test_parallel_validations_are_bounded`, `test_rollback_validation_takes_the_semaphore`) | One semaphore(2) covers validate, apply and rollback. |
| Switchyard routing events: identifier-shaped fields only | Implemented | fakes only (`test_routing_line_redacts_non_identifier_strings`, `test_routing_line_keeps_identifiers_and_empty_tier`) | `route`, `algorithm`, `model`, `tier`, `session_id` that are not identifier-shaped become `<redacted>`. |
| `/api/v1/health` `role` and `trust_notice` fields | Implemented | auth behaviour live (maintainer) | `role` is `admin`, `viewer` or `public`; `trust_notice` explains why loopback trust was forced off. |

## Frontend

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Views: Overview, Switchyard, Relay, Dynamo, Audit (admin), Settings | Implemented | frontend rendered against the real backend: verified live (headless Firefox) | Dynamo tabs: Status, Params, Lifecycle, Playground. Switchyard: Routing, Config, Playground, Actions. Relay: Status, Traces, Sessions, Analytics, Trajectories, Capture, Config, Diagnostics, Playground (if offered). |
| Getting started and FAQ tabs on every system page, Overview, Audit and Settings | Implemented | 2026-11-04: `tests/help.test.mjs` (content complete, tab and page links valid), browser suite 86 pages and tabs (77 with the system pages only) with no error state, and in headless Chrome against the dev mock: tab links switch tab and hash, the filter narrows and opens matches, Expand all, no exceptions | Content in `frontend/i18n/help.en.json` (plain text, `code` spans, rendered as text nodes), loaded once on first open. Written from the docs, not checked against every live system: where a system's behaviour changes, update the file with it. |
| Config editor: Form view (a typed control per value, edits written in place), line-numbered Text view, live edit checks (syntax, the AIPerf / Model Optimizer / Evaluator / Switchyard rules, secrets the backend refuses), unsaved drafts kept for the session | Implemented | 2026-11-04: `tests/cfg-parse.test.mjs`, `cfg-checks.test.mjs` (schema constants read from the Rust adapters), `cfg-edit.test.mjs`; `e2e/config-editor.mjs` in `make e2e` and CI: the browser checks agree with the real backend validators on 600 seeded mutations per file (also run at 600 x 3 seeds by hand), and in headless Chrome the Form view flags an out-of-range value, refuses a wrong type, the Text view marks the line, the server check runs and a draft survives leaving the page. Driven by hand against the dev mock in both themes, as a viewer and at phone width | ADR 0019. Advisory only: the server's validator still decides every apply. YAML anchors, aliases, tags, several documents and multi-line flow or quoted values are not modeled: such files open in the Text view. Not yet used against the live lab's files through the deployed console. |
| Config editor field help: an info pop-up on every Form setting (what it is, what a change does, accepted values, when it takes effect; Dynamo flags from the Params catalog) | Implemented | 2026-11-05: `tests/cfg-help.test.mjs` (every field of every mock file and every schema key has a description); `e2e/config-editor.mjs` opens a pop-up against the real backend and closes it with Esc; all 661 fields of the author's real lab configs covered (checked with a throwaway backend, read only); driven in headless Chrome at desktop and phone width | Descriptions are the console's own wording from the systems' docs and config comments; where upstream does not document a behaviour the text says less rather than guess. |
| NVIDIA Flare page: every sm120 and sm121 target's state, preflight / start (background) / stop / probe / log / stage through `flare-local`, Flare's own counters, read-only lane files with field help, a loopback playground | Implemented | 2026-11-05: `tests/flare_adapter.rs` (13 tests: status shapes, refusals before any run, background start, exact names, read-only files); `flare-local status-json` run read-only against the author's real hosts, sm120 and sm121 (every GPU correctly reported busy); the serving-key path checked (header sent, key never in process arguments) | ADR-0020. **Unverified:** no package has been prepared or served on any target yet (the GPUs were held by production engines); the arm64 image is not built. |
| Pure-logic unit tests | Implemented | 96 passed (re-run 2026-10-06) | Router, SSE parser, API client, formatting, diff, metrics, share, topology, param form, static guards. |
| Browser end-to-end suite (`make e2e`, CI job `e2e`, pre-push hook) | Implemented | run locally 2026-10-24 (headless Chrome 151), in the deployment checkout and in a fresh clone: 13 routes, 46 pages and tabs, 58 frontend files | Real backend with an empty repo root (no system deployed), signed in with the bootstrap key. Fails on an error or not-found state, an uncaught exception, a console error, an API 5xx, or a frontend file that does not load or lacks `Cache-Control: no-cache`. It checks that pages render, not what they say about a live system. |
| Frontend files revalidated on every load (`Cache-Control: no-cache`, ETag 304) | Implemented | backend test + the browser suite; the stale-module failure it fixes reproduced in headless Chrome (0.3.1) | A browser holding files from before 0.3.1 needs one Ctrl+Shift+R. |
| Browsers other than headless Firefox and headless Chrome | Implemented (untested) | **unverified** | |
| Assistive technology (screen readers, keyboard-only walk-through) | Partial | **unverified** | ARIA tabs, live regions, skip link, focus styles, reduced-motion CSS exist; none was tested with real AT. |
| Dark/light theme, English only | Implemented | unverified beyond the frontend render | Other locales: Not planned. |
| Mock server for UI development | Implemented | frontend test exists | Canned data only; default port 18796 (the real backend is 8793; 8796 until 0.3.1). |

## Desktop launcher (Linux)

| Feature | Status | Verification | Notes |
|---|---|---|---|
| `nemo-console open`: start in the background if needed, wait for health, open the UI | Implemented | verified live (maintainer, 2026-09-28, GNOME: a cold start answered healthy in under 1 s, a second launch reused the running console, the server ran with `-I` and a 0600 pid file); tests in `core_desktop.rs` | Loopback only; a non-loopback host is refused. |
| Refuses a port it cannot trust | Implemented | verified live for a same-user non-console HTTP server on the port (refused, no browser); the other-user case is fakes only (`/proc/net/tcp` parsing verified live: `{uid}` for the running console) | THREAT-MODEL S-6. A same-user impersonator that copies the `/health` shape is not detected. |
| `nemo-console stop` and the menu's **Stop Nemo Console** action | Implemented | verified live (stopped the launcher's console, pid file removed; a second `stop` reports nothing recorded); with SSE streams open: verified live 2026-10-24 (server exit in 0.27 s, clients got `event: shutdown`, no error logged); the recycled-pid and other-user refusals are fakes only | Signals only the recorded pid, and only if its owner and command line match. On SIGTERM the server ends every SSE stream first; `shutdown_grace_s` (default 5 s, below `stop`'s 10 s) bounds the rest. |
| `make install-desktop` | Implemented | verified live (entry passes `desktop-file-validate`); unsafe checkout paths refused in a scratch test | Paths limited to `[A-Za-z0-9._/+-]`. |

## SkillEvaluator

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Status: launcher, version, router liveness, skill count, last run | Implemented | verified live (maintainer, 2026-10-06: `skillevaluator-local` 0.5.0 found, router 200, 55 skills); fakes in `tests/skillevaluator/` | `--version` is cached 300 s so status polls do not spawn a process each time. |
| Evaluate one skill (`static`, `tier1`, `tier1+2`) and keep the report | Implemented | verified live (maintainer, 2026-10-06: `tier1+2` on one skill through the API, LLM judge and embeddings through LiteLLM, 10 s, report stored); fakes for argv, verdict-from-JSON, tier2 downgrade, no-report errors | The verdict is the report's `overall_status`; the CLI exits 1 for failed AND incomplete. |
| Static check of every skill | Implemented | fakes only | About 2 s per skill. |
| Stored runs as events, metrics, retention (200) | Implemented | events and metrics verified live (one run, then the page); retention fakes only | `run.json` holds metadata and redacted error text only. |
| SkillEvaluator page (status + Evaluate tabs) | Implemented | headless Firefox screenshots at 1440 and 600 px against the live backend (maintainer, 2026-10-06) | Reports open through the `report` action (Markdown as text). |
| Tier 3 (live agent evaluation, Skill Lift) | Implemented | fakes only (`tests/skillevaluator_skilleval_live.rs`, result parsing against a captured result.json of 2026-10-17); the console's argv was accepted by the lab launcher's own parser (parse-only, its preflight stubbed, nothing started); status with the wrapper read live (55 skills, router up). Live run verified 2026-10-17 by calling the adapter in-process (`robust-scripts`, opencode on `nemotron-lightning`: succeeded, 2/2 attempts scored, Skill Lift +0.240 in `run.json`, a second request refused as busy). **Through the HTTP API and the UI: unverified** | Action `evaluate_live` (`disruptive`, admin, confirm): runs `skillevaluator-local tier3 ... --quiet` in the background, one at a time, `run.json` from `running` to the verdict with the lift per agent, attempts and feedback; `interrupted` after a console stop or restart. Plain `skillevaluator` is refused (its stock sandboxes run with `network_mode = "public"`). Runner cap 4800 s for this call only. |
| Tier 2 without embeddings | Implemented | fakes only | `skillevaluator.tier2.no_embeddings` with the lab fix `cd <repo>/inference/ollama && docker compose up -d`. |
| Install fix | Implemented | read live (2026-10-17: names the lab's pinned installer) | The lab's `clients/skillevaluator/install.sh` when present, else `uv tool install` pinned to `7304d76` (v0.5.0). |

## Data Designer

> Runner (2026-10-24): every script-executing invocation (validate/preview/create/check-models) runs
> inside an OpenShell sandbox — Landlock FS (run dir writable, baked tool config read-only), default-deny
> network (only the lab router's /v1/**), router key held by the OpenShell credential store and injected
> per-request. Proven live in the sandbox: validate + preview (2 records through the router on
> `glm-5.3-flash-next-local`) + create with a downloaded artifact tree.

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Status: launcher version, router liveness, providers/aliases from the tool's yaml, one live create run | Implemented | verified live (maintainer, 2026-10-24: `data-designer-local` 0.9.3, router 200, 4 providers / 15 aliases parsed from the real `~/.data-designer`); fakes in `tests/datadesigner/` | `api_key` fields (env names) are never surfaced; `~/.data-designer` is never created by the console. |
| Config scripts as config files (edit/validate/diff/apply/history/rollback) | Implemented | script listing, spec, apply `post_check=healthy` and 409 stale-base verified live (2026-10-24); validate with the real CLI verified live (2026-10-24: ok + the temp-file extension fix); revision history/rollback fakes only | Validation EXECUTES the script locally (`load_config_builder()`); the UI states it. Temp copy keeps the script's extension (the CLI rejects anything else). |
| Preview action (sync, sample records + records.jsonl capped 2,000) | Implemented | verified live (2026-10-24: 2 records through the router on `glm-5.3-flash-next-local`, 6.6 s, report + sample_records HTML + records.jsonl kept) | Verdict from the CLI result; export failures carry the exporter's redacted stderr. |
| Create action (background, one at a time, converted copy under the datasets root) | Implemented | verified live (2026-10-24: 2 records, csv copy at `~/Datasets/smoke_reviews_v2/smoke_reviews_v2.csv`, records.jsonl stays jsonl, destination containment fakes) | `data-designer-local create` is the one long-timeout call (3,600 s); cancel on console stop → `interrupted` (fakes only). |
| Records/files endpoints + records table | Implemented | endpoints verified live (pagination, columns, files list); the browser records table verified against the dev mock only (headless Firefox screenshots) | `records.jsonl` is the only dataset artifact the API reads; 2 KiB per-cell cap, `truncated` flag. |
| Report / check_models / show_config actions | Implemented | report and show_config verified live (2026-10-24: report after a real run; show_config lists providers/aliases without key fields); check_models fakes only (the CLI requires a config_source argument — the action takes the script enum) | |
| Runner policy (allowlist, long timeout for create only) | Implemented | fakes + live (real CLI runs through the real runner during the live smoke) | `data-designer-local` joins the SIGINT-first graceful set; `data-designer-export` is the conversion wrapper. |
| Data Designer page (status, scripts, actions, runs tabs) | Implemented | headless Firefox screenshots at 1440 and 884 px against the live backend (2026-10-24: status/actions/runs with a real run); run-detail records table mock only | Deep-linked tabs (`?tab=`); SSE live-run banner. |

## OpenShell (addendum 9.8)

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Status: CLI version, gateway + forwarder containers, connection, `openshell-docker` internal check, exposed-port check, version skew | Implemented | verified live (2026-10-24: CLI 0.0.71, gateway 0.0.77 connected, network internal, one info problem `openshell.version.skew`); stopped/crashed/disconnected/not-internal paths fakes only | A stopped gateway is `off` (started on demand by `data-designer-local`), not `down`. `openshell -g openshell` pins the lab registration (the CLI also has stale `nemoclaw-*` ones). |
| Metrics `os.*`, sandbox events | Implemented | metrics verified live (no sandboxes at the time); events fakes only | Phase names other than `Ready` are from memory; unknown phases land in `Other`. |
| Config files (gateway.toml, policy.yaml, provider profile, compose) | Implemented **read-only by design** (ADR 0007) | read verified live | A web console never loosens a sandbox trust policy. |
| Actions `doctor`, `list_sandboxes`, `sandbox_get`, `sandbox_logs`, `gateway_logs`, `prove_policy` | Implemented | verified live (2026-10-24) except `sandbox_get`/`sandbox_logs` on a live sandbox (refused-name path live; real output captured from a throwaway sandbox) | `prove_policy` derives the credential descriptor from the provider profile (no key read); findings are for human review (the scopes vocabulary is undocumented). |
| Actions `gateway_up`, `gateway_stop` (disruptive), `delete_sandbox` (destructive) | Implemented | **fakes only** | `gateway_up` mirrors `data-designer-local` (refuses unless the network is internal, re-pins the router alias); `gateway_stop` refuses while sandboxes exist unless `force`; never `down`/`-v`. |

## DCGM (addendum 9.8)

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Status: exporter container + version, `/metrics`, vulnerable-version and `/debug/pprof` checks, every DCGM host Prometheus scrapes | Implemented | verified live (2026-10-24: exporter 4.8.4, pprof 404, 6/6 hosts up); vulnerable/pprof-200/host-down paths fakes only | `dcgm.exporter.vulnerable` (< 4.8.3, CVE-2026-47483). Remote exporters' versions are not visible through Prometheus and are not guessed. |
| Metrics per GPU and per host (`dcgm.*`) | Implemented | verified live (50 points) and charted from the real history API | Ratios and bytes, never UUIDs or serials. Label values are slugs (`RTX-PRO-6000-Blackwell-Workstation`): the history API's series keys allow no spaces, which made every per-GPU chart empty until fixed (test `test_every_metric_point_forms_a_history_key_the_api_accepts`). `dcgm.xid_last` is the exporter's LAST XID code, not a count. |
| `counters.csv` edit (validate, apply, rollback) | Implemented | validate verified live (live file ok; a broken candidate rejected); `post_apply(restart=True)` verified live on the unchanged file (healthy, 34 s); a real edit applied without restart: **unverified** | Validator `authoritative=False` (field names from the exporter image's lists; an unlisted name with no close match is a warning). The exporter re-reads the file (directory mount). |
| Actions `discovery` (safe), `diag` (level 1), `diag_level2`, `restart_exporter` (all disruptive) | Implemented | `discovery` and `diag` level 1 on GPU 0 verified live with the hardened flags (2026-10-24: PASS 2.8 s) and through the console API; `restart_exporter` exercised live via `post_apply` before the identity check was added (the check itself: fakes + one live read); level 2 **unverified** | Throwaway container from the full DCGM image: `--network none --pull never --cap-drop ALL --cap-add SYS_ADMIN --read-only --tmpfs /tmp --pids-limit 256 --memory 2g`, no-new-privileges, one GPU index, constant command (no `/run` tmpfs: it hides the persistence daemon's socket and fails level 1). `docker restart` only after the container's compose labels match the observability project. Serials stripped before storage. |

## AIPerf (addendum 9.8)

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Status: wrapper version, router, key file, presets, newest run | Implemented | verified live (2026-10-24: 0.13.0) | Lab install `clients/aiperf/` (pinned to the scanned commit, venv-local; only `aiperf-local` on PATH). |
| `profile` action (background, one at a time) and `report` | Implemented | verified live against `aitop/nemotron-lightning` (smoke preset; TTFT p50 25–34 ms; a second start refused; a bad model reported with the router's 400 text; console cancel → `interrupted`) | Disruptive: loads a live engine. The `aiperf` router key has `max_parallel_requests` 64, `rpm_limit` 2200, `tpm_limit` 600000. `aiperf-local` accepts an exact-token flag allowlist. Tokenizer `builtin`: tiktoken o200k VENDORED in the lab repo (sha256-pinned, installed into the cache by the wrapper before every run — never downloaded); prompt sizes are o200k tokens, so compare runs with each other. |
| Presets `profiles.yaml` edit | Implemented | validate fakes + live read | Own schema, authoritative; nothing to restart. |

## NeMo Guardrails (addendum 9.8)

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Status: server, gateway and router-broker containers, `/v1/health`, served configs, isolation checks | Implemented | verified live (2026-10-24: 0.24.1, 1 config); isolation problems fakes only | Error problem if the server ever joins a non-internal network or publishes a port. |
| Rails config files edit (validate in a `--network none` container, restart, served-check, rollback) | Implemented | validate verified live (good + three broken copies + a weakening candidate refused); `post_apply(restart=True)` healthy live; rollback paths fakes only; apply through the console HTTP API: **unverified** | ADR 0015: a candidate that removes rails is refused unless it carries `# nemo-console: allow-weaken-rails`. Python files are read-only. A load check does not call the LLM: run `check` after an edit. |
| `check` action (fixed benign/jailbreak/harmful probes via `/v1/checks`) | Implemented | verified live (benign allowed, jailbreak and harmful blocked by `self check input`) | Disruptive: spends router tokens. Events carry names and verdicts, never prompt text. |
| Playground (`openai_chat`, model = the rails' main model, the server's default config) | Implemented | the same body replayed by hand live (benign answered, jailbreak refused); through the core's playground: **unverified** | The server has no auth on `127.0.0.1:8806`. |
| `up` / `restart` / `stop` | Implemented | `restart` live via `post_apply`; others fakes only | Compose; never `down`/`-v`. |

## NeMo Evaluator (addendum 9.8)

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Status: wrapper version, router, key file, suites, cached datasets | Implemented | verified live (2026-10-24: 0.3.0, 3 suites, gsm8k + mmlu cached) | Lab install `clients/nemo-evaluator/` (scanned commit, constraints file). |
| `run` action (offline, background, one at a time) and `report` | Implemented | verified live (smoke suite: GSM8K 10/10 on Lightning; MMLU 50 problems 0.48–0.50; second start refused; SIGINT → `interrupted`); strace of a full run (re-run 2026-10-24 after the cache change): 22 connects, all 127.0.0.1 | Offline by library switches, not a kernel block. Only rule-scored benchmarks (no Docker sandbox, no judge). Each request carries LiteLLM's `cache: {no-cache: true}` (a generated per-benchmark config), so repeats are fresh generations. Key limits: 32 parallel, 1200 rpm, 600000 tpm. |
| Suites `suites.yaml` edit | Implemented | validate verified live (shipped file ok; a broken candidate rejected with 4 line-numbered errors) | Own schema plus the wrapper's own `suites --file` as a second opinion. |
| Dataset prefetch | Lab only (`evaluator-local prefetch`) | live (gsm8k, mmlu) | The only step with internet; deliberately not a console action. |

## Model Optimizer (addendum 10.9)

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Status: wrapper version, the recipe file, the last job | Implemented | verified live (read path, 2026-11-03: the lab's installed wrapper and real `recipes.yaml`, system `up`, no diagnostics; no job yet, so the last-job part is fakes only); fakes `tests/modelopt_adapter.rs` | Lab install `clients/modelopt/` (the `modelopt-local` wrapper, offline container, wheels only and sha256-pinned). |
| `mo.*` metrics (jobs, jobs by verdict, running, output size, size vs. the base, duration) | Implemented | fakes only | Every number is read from a finished job's `run.json`; nothing is estimated and nothing is invented. With no job only `mo.jobs` = 0 is reported. |
| `run` action (a background job) and `report` | Implemented | fakes only | `run` is **disruptive** (it takes a GPU for hours) and the wrapper returns at once; the job keeps running after the tab is closed. `report` is **safe**. An unknown recipe is refused with the validator's own first error. |
| `recipes.yaml` edit | Implemented | validation of the lab's real file verified live (2026-11-03, read only); edit and apply fakes only | The lab tool's schema (`clients/modelopt` `validate_recipes`, the same rules): `version` must be 1, a recipe needs `method` (`reap` \| `quantize` \| `minitron`), `base_model` (`org/name`) and `output` (under `/runs/`); optional `description`, `preset`, `sparsity` (0 <= s < 1), `config`; unknown keys are refused with the line number, and a file with any error runs nothing. Validated before the write; the lab's own file validates clean (`tests/modelopt_adapter.rs`). |
| The job directory as the contract | Implemented | fakes only | `<state>/modelopt/jobs/<job-id>/run.json`, read-only and size-capped. The console never writes a job's files and never stops a running job. |
| REAP expert pruning with the stock `nvidia-modelopt` | Not planned for v1 | unverified | `nvidia-modelopt` does not cover REAP expert pruning: its pruning is Minitron/Puzzletron and needs the NeMo container plus Megatron-Bridge. The console drives the lab's wrapper and does not ship the compression code. |

## NeMo Gym (addendum 10.10)

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Status: the wrapper, the broker, the client network's containment, the image, the key file | Implemented | verified live (read path, 2026-11-03: the lab's installed wrapper, system `up`); fakes `tests/gym_adapter.rs` | Lab install `clients/nemo-gym/` (the `gym-local` wrapper, NeMo Gym 0.7.0 pinned to a scanned commit, internal network + router broker). A network that exists but is not internal is **down** (`gym.not_contained`); a stopped broker is normal. The key file is reported as `[set]`/`[missing]` only. |
| `gym.*` metrics (runs, runs by verdict, running, mean reward, rollouts, pass@1, duration) | Implemented | fakes only | Every number comes from the console's own `run.json` of a finished smoke run, parsed from the wrapper's printed output; nothing is estimated. |
| `smoke` action (a console-owned background run, one at a time), `verify`, `report` | Implemented | fakes only | `smoke` is **disruptive** (router tokens on a shared engine; 1-20 tasks); `verify` (the wrapper's read-only network check) and `report` are **safe**. A restart leaves a running run `interrupted`. |
| Config | Not applicable | — | The Gym environment config belongs to the lab wrapper; no Configure tab. |
| NeMo RL training on the rollouts | Not planned for v1 | — | Nothing to start or read yet. |

## Relay trace explorer (addendum 9.12)

Verification below says **verified live (2026-11-14)** only for what the documentation author ran: a debug build on a
spare port against the real captures of one workstation (Relay 0.9.2: 7 ATOF files, 2.4 GiB on disk, 565,467 events,
1,889 traces, 153 sessions, 833 trajectories), with an independent checker of the 9.12 shapes and status codes (98 of
98 checks on the real data, 95 of 95 on the synthetic fixtures) and headless-Chrome screenshots of every tab.

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Trace index (pairing, traces, sessions, rotations incl. gzip, copytruncate, bounds) | Implemented | verified live (2026-11-14, real captures: all 7 files `indexed`, first build ~80 s debug, ~110 MB resident); fakes `tests/relay_traces_index.rs` | One background task, in memory only, metadata only. Incremental: per-file identity and offsets; a rotated copy is not read twice. |
| Traces list and trace detail (waterfall, icicle, span table, routing, tokens) | Implemented | verified live (read path; every list and detail route < 100 ms on the real data, debug build) | Filters and facets per 9.12; deep links `#/relay?tab=traces&trace=<id>&span=<id>`. |
| Sessions (swim lane, context growth, calls) | Implemented | verified live (read path) | The swim lane keeps at most 12 lanes; overlapping short traces are counted in a note (a real 494-trace session needed ~100 lanes before this). |
| Analytics (totals, series, histograms, heatmaps, routing flows, tools, errors, scatter) | Implemented | verified live (read path) | Window ends at the newest event by default (`anchor=latest`), so an idle lab still shows its last activity. |
| Trajectories (gateway ATIF and Hermes agents) | Implemented | verified live (820 gateway + 13 Hermes) | Hermes ids are not UUIDs: a stable derived UUIDv8 is used, the original id stays visible as `session_id`. |
| Capture coverage (which Relay capture levels are on, what was observed, what a reader is missing) | Implemented | verified live (matched the gateway's real `plugins.toml`) | OTLP exports cannot be observed from the console: shown as `not observable`, with a reachability check of loopback endpoints. |
| Span and step content (admin only) | Implemented | verified live (300 real span contents: no credential pattern left after scrubbing, only allowlisted header names); fakes incl. the marker test `tests/relay_traces_api.rs` | Read from the source line on demand; `scrub()` plus a content-only pass for secret-named `key: value` pairs; caps per 9.12; `RELAY_TRACE_CONTENT=off` turns it off. |
| Content from gzip rotations | Implemented | see the CHANGELOG entry for the measured read times | Seek points recorded during the index scan bound how much of a rotation one content read decompresses. |
| Index off / content off switches | Implemented | fakes only | See OPERATIONS. |

## Charts for every system, wave 1 (addendum 9.13)

| Feature | Status | Verification | Notes |
|---|---|---|---|
| `/metrics/series` (many keys, 15m/1h/24h/7d, avg + max, split per label) | Implemented | verified live (2026-11-14, a debug build on a copy of the live state: two GPUs' 1h and 7d series); fakes `tests/core_metrics_series.rs` | Rust-only (D-36). `/metrics/history` unchanged. |
| Counters as rates, 7d window, show max, series picker on generic pages | Implemented | verified live (DCGM page on real data, 24h with max); mock + unit tests | Rate charts draw no max (a counter's bucket max is its last value). |
| Run history (timeline, trend, A/B compare, filters) on 8 pages | Implemented | verified live on the systems that had runs that day (Data Designer: 8 runs incl. a failed one; SkillEvaluator: 1); the other six only against the mock | Built from `/events` data only. |
| Data Designer records admin-only | Implemented | fakes (`tests/core_roles.rs`, records cases in `core_metrics_series.rs`) | D-37. |

## Charts, wave 2 (addendum 9.14)

| Feature | Status | Verification | Notes |
|---|---|---|---|
| DCGM fleet route + Fleet heatmap | Implemented | verified live (2026-11-14, a debug build on a copy of the state against the lab's Prometheus: 7 GPUs on 6 hosts, 24 h, an outage drawn as no data); fakes `tests/dcgm_viz_wave2.rs` | Rust-only (D-38); fixed-table PromQL; no UUIDs or serials. |
| DCGM per-GPU cards (busy, memory, power vs limit, energy, throttling, remapped rows, XID/diag timeline) | Implemented | verified live (busy and memory cards on two local GPUs); the rest against the mock | New keys D-39. |
| Switchyard decisions and models tab | Implemented | verified live for the per-model and empty-decision states (no stage-router decisions were counted that day); decision flow against the mock | Two-column flow (source -> target): the decision counters carry no route. |
| Dynamo windowed latency, breakdown, load, capacity, Events tab | Implemented | Events tab verified live in its "Dynamo is off" state; the rest against fixtures and the mock (Dynamo was off) | Windowed quantiles from histogram deltas. |

## Charts, wave 3 (addendum 9.15)

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Run summary / requests / profile routes | Implemented | verified live for Data Designer (profile of a real run: viewer gets no values, admin gets the top values; records stay 403 for a viewer) and SkillEvaluator (summary of a real run: 13 validators, 9 rubric checks); AIPerf against fixtures; fakes `tests/runviz_wave3.rs` incl. a planted-marker test that no text leaks | Rust-only (D-40). |
| Event data additions (Evaluator CI/cost fields, Gym rewards) | Implemented | fakes; parity pinned (D-41) | New keys only. |
| AIPerf, Evaluator, Gym, Model Optimizer, SkillEvaluator, Data Designer run-detail cards | Implemented | verified live for Data Designer (timeline, profile) and SkillEvaluator (validator heatmap); the others only against the mock (no runs on the workstation that day) | Missing values are an en dash, never 0. |

## Charts, wave 4 (addendum 9.16)

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Guardrails rails route + pipeline, probe matrix, availability strip | Implemented | verified live (2026-11-14, a debug build on a copy of the state: the lab's `lab-input-output` config, its two rails, main model and streaming settings); fakes `tests/viz_wave4.rs` | Flow names only; YAML aliases never expanded. |
| OpenShell persisted lifecycle events, lanes, phase area, decisions route | Implemented | fakes (no sandbox ran on the workstation that day; decisions parsed only from the fixture's line formats) | Allowlisted fields only; one CLI call at a time. |
| Flare target grid and per-target rates | Implemented | verified live for the grid's "absent" states (no Flare target served that day); rates against the mock | |
| Overview sparklines and problems by severity | Implemented | verified live (problems card over 13 systems) | |
| Audit summary route, Summary tab, log filters | Implemented | verified live (30 days of the workstation's audit table) | Admin only, in the handler too. |

## Nemotron Decision (addendum 9.18)

| Feature | Status | Verification | Notes |
|---|---|---|---|
| Status, start / stop / probe / log through `decision-local`, counters, read-only lane files | Implemented | verified live 2026-12-15 for status, counters and probe (a throwaway console on a spare port against the real engine); start, stop and log through the page: `tests/decision_adapter.rs` (fake launcher) only | ADR-0022. |
| Decision log: volume, latency, confidence, what is asked, the newest decisions as traces | Implemented | verified live (10,155 recorded decisions: totals, charts, trace detail); bounds, hostile records, cut windows: `tests/decision_adapter.rs`, `tests/decision-model.test.mjs` | Metadata only. A window over 24 MiB of records is cut, and says so. |
| Decide tab: build a request, see every option's probability, compare both attention layouts | Implemented | verified live (all ten suggested requests in both layouts, and the compare button in headless Chrome); audit row holds sizes only: `tests/decision_adapter.rs` | Admin only; nothing is stored. Confidence is not a calibrated chance of being right (model card). |
| Escalation explorer, places to use it, the operator's own measurements | Implemented | verified live in headless Chrome; the Switchyard snippet follows the 0.4.0 documentation and is **unverified** (not run) | Suggestions, not measurements, except the card read from `results/evals.json`. |

## Not planned for v1

Editing Relay `plugins.toml` / `config.toml`; multi-user or per-user audit identity beyond the key
id; key revocation UI; TLS; remote (non-loopback) deployment; localisation; active probing of the Switchyard
capable tier.
