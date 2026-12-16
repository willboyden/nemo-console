# Nemo Console: Python -> Rust backend port (contract)

Status: **fixed 2026-10-27** (phase 1). Base: `main` aa2f810, branch `rust-backend`.
The general porting rules apply. This file adds the app-specific
contract. **Changes after lock are numbered, additive addenda only** (section 15); never rename or retype a locked
item.

The Python backend (`backend/src/nemo_console`, FastAPI, 14.7k lines) is the reference. The Rust crate
(`backend/crates/nemo-console`, lib `nemo_console` + bin `nemo-console`) must be a drop-in replacement: same HTTP API,
same CLI, same files, same metrics, same argv. The frontend (`frontend/`) is the API contract and does not change.

## 0. How to build and check

```sh
cd backend
export PATH=$HOME/.cargo/bin:$PATH CARGO_BUILD_JOBS=8   # workstreams: also CARGO_TARGET_DIR=$PWD/target/<ws>
cargo fmt --check && cargo clippy --all-targets --all-features -- -D warnings && cargo test
cargo deny check && cargo audit
node tools/gen-test-map.mjs                 # regenerate TEST-MAP.md (never edit it by hand)
node parity/check-test-map.mjs              # unmapped = 0 is the bar (--allow-unmapped during the port;
                                            #   --no-pending: no `#[ignore = "pending WS-X"]` left, the merge gate)
node parity/run.mjs --a python --b rust     # differential harness (parity/README.md; --only <regex>)
node parity/xstate.mjs                      # each implementation reads the state the other wrote (addendum A-2)
node parity/launcher.mjs                    # open/stop across implementations (addendum A-2)
node parity/startup.mjs                     # bad settings: same exit codes and messages (addendum A-2)
cd ../frontend && E2E_BACKEND=rust node e2e/run.mjs   # browser suite against the Rust binary (default: python)
```

## 1. Decision table: Python mechanism -> Rust

| Python | Rust (crate) | Where | Notes |
|---|---|---|---|
| FastAPI + Starlette + uvicorn | axum 0.8 (one `fallback` handler) + hyper, tokio | `src/api/mod.rs` | Routing is done by hand (`ROUTES` table, Starlette order, decoded path) so 404/405/HEAD/route-label semantics match exactly. |
| `SecurityMiddleware` (pure ASGI) | `api::handle` (pre-check, auth, headers, metrics, audit around every request) | `src/api/mod.rs` | Header set/order and messages pinned by tests/fixtures/api_golden.json. |
| FastAPI dependencies (`Depends`) | explicit calls in each handler, in Python's declaration order (`dep_adapter`, `dep_id`, `dep_viewer`, `dep_admin`) | `src/api/{observe,configure,act,admin}.rs` | Order matters: body JSON parse -> deps (raise at once) -> query/body validation (collected) -> handler. |
| pydantic request models + `RequestValidationError` | hand-written validators with pydantic's texts/locs (`api::bodies`), lax coercions (`services::pyvalidate`) | `src/api/bodies.rs` | `"; ".join(f"{loc}: {msg}" for err in errors[:5])`, 422 `invalid_request`. Golden: 126 cases. |
| `json.loads` of the body (NaN/Infinity, char positions, 400 on non-text) | `api::pyjson::loads` | `src/api/pyjson.rs` | `body.<pos>: JSON decode error`; FastAPI 0.141 `strict_content_type`: no Content-Type = raw bytes. |
| pydantic response models (`model_dump`) | serde structs, `Option` -> `null`, `f64` for every Python float | `src/domain/models.rs` | serde_json with `preserve_order` + `float_roundtrip`. |
| pydantic-settings (`NEMO_CONSOLE_*`, dotenv, `__` nesting, JSON for complex fields) | `config::Settings::from_sources` (hand-written, same precedence, lax coercion, field validators) | `src/config.rs` | Startup error -> stderr + exit 1. |
| `services/common.redact` (`re` with look-arounds) | fancy-regex 0.19 (same patterns), char-based chunking | `src/services/common.rs` | Linear: 4000-code-point chunks. |
| `asyncio.create_subprocess_exec` runner | tokio::process + nix (killpg) | `src/services/runner.rs` | Process GROUP instead of new session (D-3). |
| httpx.AsyncClient (trust_env=False, no redirects, 10 s / 3 s) | reqwest 0.13 rustls, `no_proxy`, redirect none, `services::http::Http` | `src/services/http.rs` | Errors carry the httpx class name (`ConnectError`, `ReadTimeout`, ...). |
| sqlite3 (WAL, one connection + lock) | rusqlite 0.40 bundled, `Mutex<Connection>` | `src/services/store.rs` | Same file, same schema, migrations embedded. |
| `StreamingResponse` (SSE) | `Body::from_stream(async_stream)` | `src/services/events.rs` | Same frames, heartbeats, idle timeout, shutdown event. |
| asyncio background task (metrics poller, capable probe, adapter runs) | `tokio::spawn` | `server.rs`, `engines.rs`, adapters | Adapters own their run tasks (aiperf/dd/evaluator/skilleval). |
| prometheus_client `generate_latest` | hand-written exposition (byte-identical incl. `_created`, `le` first, Go floats) | `src/services/telemetry.rs` | |
| `os.environ` (+ monkeypatch in tests) | `services::environ::Environ` (process env, or a fixed map in tests) | `src/services/environ.rs` | `std::env::set_var` is unsafe in edition 2024 and `unsafe_code = forbid`. |
| `logging` JSON formatter | tracing + a JSON layer `{"ts","level","logger","msg"}` (redacted) | `src/server.rs` | Logger = module path with `.`. |
| `desktop.py` (`open`/`stop`) | `desktop.rs`, same messages/exit codes; server child = `<exe> -I -m nemo_console.main` | `src/desktop.rs` | See D-4. |
| CLI `nemo-console [mint-key|open|stop]` | manual argv dispatch (unknown args = serve, like Python) | `src/main.rs` | clap is not used: it would reject what Python accepts. |
| `tomllib` | `services::pytoml`: a hand port of CPython 3.13's `tomllib` (A-6) | `src/services/pytoml.rs` | At lock this row said the `toml` crate (TOML 1.1, risk R-3); A-6 replaced it and the crate left Cargo.toml (A-7). |
| PyYAML `safe_load`/`safe_dump` | `services::pyyaml`: an exact port of PyYAML 6.0.3 (loader, resolver, constructors, safe dumper; A-1, A-4, A-7) | `src/services/pyyaml/` | At lock this row said `yaml-rust2` (risk R-2); replaced, and the crate left Cargo.toml (A-7). |
| `shlex.split` | shlex 2.0 | workstream A (dynamo) | verify against Python on the dynamo fixtures. |
| `difflib.get_close_matches` | hand port of SequenceMatcher (no crate) | workstream B (dcgm), workstream B (aiperf `_close`) | Risk R-4. |
| `hashlib.md5` (Starlette ETag) / sha256 | md-5 0.11 / sha2 0.11 | static files / everywhere | |
| `secrets.token_urlsafe`, `uuid4().hex` | getrandom 0.4 + base64 url-safe no pad, uuid 1.27 | `services/auth.rs` | |
| `email.utils.formatdate(usegmt)` | httpdate | static files | |
| Python `repr(float)`, `repr(str)`, `json.dumps` | `services::pyfmt` | `src/services/pyfmt.rs` | Use these for every text Python builds with `{x}` / `{x!r}` / `json.dumps`. |

Crates (declared in `backend/Cargo.toml` + the crate manifest; versions obey the 14-day cooldown, A-7): anyhow,
async-stream, async-trait, axum, base64, bytes, chrono (clock; A-2), fancy-regex, futures, getrandom, hex, http,
http-body-util, httpdate, hyper, hyper-util (tokio, server-graceful; A-9), indexmap, md-5, nix, percent-encoding, regex,
reqwest (json, rustls, stream, query), rusqlite (bundled), serde, serde_json (float_roundtrip, preserve_order), sha2,
shlex, signal-hook (A-2), subtle, tempfile, thiserror, time, tokio, tokio-stream, tokio-util, tower, tracing,
tracing-subscriber, url, uuid; dev: proptest, tempfile, wiremock. The lock-time list also had `toml` and `yaml-rust2`
(removed in A-7) and `clap` (declared, never used; removed in A-9). **No workstream edits Cargo.toml.** A crate that is
truly missing is requested from the integrator (addendum).

## 2. Module map (every Python file -> Rust file, ONE owner)

| Python | Rust | Owner |
|---|---|---|
| `main.py` (app factory, static files, `run`, `mint_key`, ConsoleServer) | `src/api/mod.rs` (`app`, `handle`, ROUTES), `src/api/static_files.rs`, `src/server.rs`, `src/main.rs` | core |
| `config.py` | `src/config.rs` | core |
| `container.py` | `src/container.rs` | core |
| `desktop.py` | `src/desktop.rs` | core |
| `metrics_keys.py` | `src/api/observe.rs` (`KEY_RE`) | core |
| `api/errors.py` | `src/api/mod.rs` (`problem`, `validation_error`), `src/services/errors.rs` | core |
| `api/deps.py` | `src/api/mod.rs` (`dep_*`, `exclusive`) | core |
| `api/security.py` | `src/api/mod.rs` (`handle`, `Precheck`, headers, audit) | core |
| `api/routers/observe.py` | `src/api/observe.rs` | core |
| `api/routers/configure.py` | `src/api/configure.rs` | core |
| `api/routers/act.py` | `src/api/act.rs` | core |
| `api/routers/admin.py` | `src/api/admin.rs` | core |
| (FastAPI body/query validation) | `src/api/bodies.rs`, `src/api/pyjson.rs`, `src/services/pyvalidate.rs` | core |
| `domain/models.py` | `src/domain/models.rs` | core |
| `adapters/__init__.py` | `src/adapters/mod.rs` | core |
| `adapters/base.py` | `src/adapters/base.rs` | core |
| `services/audit.py` | `src/services/audit.rs` | core |
| `services/auth.py` | `src/services/auth.rs` | core |
| `services/common.py` | `src/services/common.rs` | core |
| `services/config_store.py` | `src/services/config_store.rs` | core |
| `services/engines.py` | `src/services/engines.rs` (+ `src/adapters/switchyard_capable.rs` for `capable_models`) | core |
| `services/errors.py` | `src/services/errors.rs` | core |
| `services/events.py` | `src/services/events.rs` | core |
| `services/metrics.py` | `src/services/metrics.rs` | core |
| `services/missing.py` | `src/services/missing.rs` | core |
| `services/params.py` | `src/services/params.rs` | core |
| `services/playground.py` | `src/services/playground.rs` | core |
| `services/routing.py` | `src/services/routing.rs` | core |
| `services/runner.py` | `src/services/runner.rs` | core |
| `services/settings.py` | `src/services/settings.rs` | core |
| `services/status.py` | `src/services/status.rs` | core |
| `services/store.py` + `migrations/0001_init.sql` | `src/services/store.rs` + `migrations/0001_init.sql` (copy) | core |
| `services/telemetry.py` | `src/services/telemetry.rs`, `src/server.rs` (logging) | core |
| `services/topology.py` | `src/services/topology.rs` | core |
| (new) | `src/services/{http,environ,pyfmt}.rs` (and, until A-9, `src/adapters/stub.rs`) | core |
| `adapters/switchyard.py` | `src/adapters/switchyard.rs` (+ `switchyard/`) | workstream A |
| `adapters/relay.py` | `src/adapters/relay.rs` (+ `relay/`) | workstream A |
| `adapters/dynamo.py` | `src/adapters/dynamo.rs` (+ `dynamo/`) | workstream A |
| `adapters/dcgm.py` | `src/adapters/dcgm.rs` (+ `dcgm/`) | workstream B |
| `adapters/aiperf.py` | `src/adapters/aiperf.rs` (+ `aiperf/`) | workstream B |
| `adapters/guardrails.py` | `src/adapters/guardrails.rs` (+ `guardrails/`) | workstream B |
| `adapters/openshell.py` | `src/adapters/openshell.rs` (+ `openshell/`) | workstream B |
| `adapters/datadesigner.py` | `src/adapters/datadesigner.rs` (+ `datadesigner/`) | workstream C |
| `adapters/evaluator.py` | `src/adapters/evaluator.rs` (+ `evaluator/`) | workstream C |
| `adapters/skillevaluator.py` | `src/adapters/skillevaluator.rs` (+ `skillevaluator/`) | workstream C |
| `backend/tests/core/*` | `tests/core_*.rs`, `tests/common/mod.rs`, `tests/core_api_golden.rs`, `tests/core_routes_table.rs` | core |
| `backend/tests/<sys>/*` (+ fixtures) | `tests/<sys>_*.rs`, `tests/fixtures/<sys>/**` | that system's WS |

A workstream owns ONLY: `src/adapters/<mod>.rs`, `src/adapters/<mod>/**`, `tests/<mod>_*.rs`,
`tests/fixtures/<mod>/**`, and its `tests/<ws>_core_*.rs` (section 10). Everything else is core (the integrator).

## 3. Routes (32 rows; generated table: `parity/routes.python.json`, checked by `tests/core_routes_table.rs`)

All under `/api/v1` except `/metrics` and the static catch-all. Middleware guard = bearer required on `/api/*` and
`/metrics` except `/api/v1/health`. Matching order = this order (Starlette); a path that matches with another
method answers 405 `{"error":{"code":"method_not_allowed","message":"Method Not Allowed"}}` with no Allow header;
because the GET catch-all matches every path, every non-GET to an unknown path is a 405, never a 404.

| Method | Path | Role dep | Body model | Python handler | Metric `route` label |
|---|---|---|---|---|---|
| GET, HEAD | /api/v1/openapi.json | (none; bearer by middleware) | | FastAPI openapi (served from `assets/openapi.json`, `tools/gen_openapi.py`) | `unmatched` |
| GET | /api/v1/health | public | | observe.health | /health |
| GET | /api/v1/overview | viewer | | observe.overview | /overview |
| GET | /api/v1/topology | viewer | | observe.topology | /topology |
| GET | /api/v1/systems | viewer | | observe.systems | /systems |
| GET | /api/v1/systems/{system_id}/status | viewer | | observe.system_status | /systems/{system_id}/status |
| GET | .../metrics | viewer | | observe.system_metrics | (router-relative path) |
| GET | .../metrics/history `?window=15m&key=` | viewer | | observe.metrics_history | |
| GET | .../events `?limit=1..500 (100)` | viewer | | observe.events | |
| GET | .../events/stream (SSE) | viewer | | observe.events_stream | |
| GET | .../runs/{run_id}/records `?limit=1..200 (50)&offset>=0` | viewer (admin in Rust since D-37) | | observe.dd_run_records | |
| GET | .../runs/{run_id}/files | viewer | | observe.dd_run_files | |
| GET | .../config | viewer | | configure.config_list | |
| GET | .../config/{file_id} | viewer (viewers get `redact(keep_env_names)` content) | | configure.config_get | |
| POST | .../config/{file_id}/validate | admin | ValidateBody | configure.config_validate | |
| POST | .../config/{file_id}/apply | admin | ApplyBody | configure.config_apply | |
| GET | .../config/{file_id}/history | viewer | | configure.config_history | |
| POST | .../config/{file_id}/rollback | admin | RollbackBody | configure.config_rollback | |
| GET | .../params | viewer | | configure.params_get | |
| POST | .../params/preview | admin | ParamsBody | configure.params_preview | |
| PUT | .../params | admin | ParamsPutBody | configure.params_put | |
| GET | .../actions | viewer | | act.actions_list | |
| POST | .../actions/{action} | viewer (+ ActionSpec.role) | ActionBody | act.action_run | |
| GET | .../playground | viewer | | act.playground_spec | |
| POST | .../playground/chat | admin | ChatBody | act.playground_chat | |
| GET | /api/v1/routing/summary `?window=1h` | viewer | | admin.routing | /routing/summary |
| GET | /api/v1/audit `?limit=1..500&system=` | admin | | admin.audit | /audit |
| GET | /api/v1/settings | viewer (state_dir hidden from non-admins) | | admin.settings_get | /settings |
| PUT | /api/v1/settings | admin | SettingsBody | admin.settings_put | /settings |
| GET | /metrics | viewer | | admin.console_metrics (`text/plain; version=0.0.4; charset=utf-8`) | /metrics |
| GET | /{path:path} | public | | main.static | /{path:path} |

`route` label when nothing matched: `unmatched` for guarded paths, `static` otherwise. Methods outside
GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS are labelled `OTHER`. HEAD answers carry headers and no body.

Error envelope (every failure, including framework ones): `{"error":{"code":..., "message": redact(msg)[:1200]}}`.
Codes by status for framework errors: 400 bad_request, 401 unauthorized, 403 forbidden, 404 not_found, 405
method_not_allowed, 409 conflict, 413 payload_too_large, 421 misdirected_request, 422 invalid_request, 429
too_many_requests, 502 bad_gateway, 503 unavailable. Middleware denials prefix the message with the code in words
(`unauthorized: a valid bearer API key is required`). The frontend reads `error.message` / `error.code`
(`frontend/js/api.js`, `sse.js`) and shows the message for 401/403/409/413/415/421/429/502/503 (`errors.js`).

## 4. Settings (env `NEMO_CONSOLE_*`, file `~/.config/nemo-console/env`)

Every field of the Python `Settings` class, same name/type/default (src/config.rs `FIELDS` lists them in order):
host `127.0.0.1`, port 8793, state_dir `~/.local/share/nemo-console`, repo_root (walk up from the executable to a
dir holding `inference/dynamo/docker-compose.yml`, else CWD), frontend_dir (checkout's `frontend/`), allowed_hosts [],
urls (8 defaults, merged), allowed_url_hosts [127.0.0.1, localhost, ::1], playground_key_env {switchyard, relay:
LITELLM_API_KEY} (merged), engine_probes (5, merged), engine_start (5, merged), topology_engines (5), dynamo_opt_in
true, dynamo_start, default_model_start, dynamo_exclusive_engines/coexisting/ignored/dark (lists REPLACE), trust_loopback
false, background_tasks true, poll_interval_s 2.0, ring_seconds 900, status_ttl_s 2.0, adapter_timeout_s 8.0,
action_timeout_s 900.0, action_timeouts {}, body_cap_bytes 1 MiB, config_cap_bytes 256 KiB, sse_max_connections 8,
sse_idle_timeout_s 300.0, sse_heartbeat_s 15.0, shutdown_grace_s 5 (1..60), playground_max_tokens 4096,
revisions_keep 50, otlp_endpoint null, extra_bin_dirs [~/.local/bin], dd_scripts_dir, dd_datasets_root,
dd_config_dir, dcgm_exporter_container, dcgm_diag_image, dcgm_prometheus_jobs, openshell_containers,
guardrails_container, switchyard_container/compose_project/compose_service/image/log_path, relay_unit,
dynamo_compose_project, dynamo_services/containers (merged, validated, roles frontend/worker/mocker/sv_frontend),
guardrails_compose_project, dcgm_compose_project, layout (12 keys, merged, validated), capable_probe false,
capable_probe_interval_s 300 (300..86400), capable_probe_timeout_s 60 (2..300), capable_probe_retry_s 30 (0..300),
capable_probe_key_env LITELLM_API_KEY (credential-name rule).

Sources: defaults < env file (dotenv: `export`, quotes, ` #` comments; skipped when `NEMO_CONSOLE_NO_USER_ENV` is set)
< process env < init values (tests). Names case-insensitive. list/dict/model fields take JSON
(`error parsing value for field "<f>" from source "EnvSettingsSource"` otherwise). `NEMO_CONSOLE_<FIELD>__<KEY>`
sets one key of a dict field, deep-merged across sources. Lax coercion (`yes/on/t/1`, `8_000`, ` 80 `). Field
validator messages are Python's (`Value error, not a container name: '-v'`). Invalid settings: the pydantic-style
report on stderr, exit 1 (D-1). `resolved_paths()` gives the adapters the same 37 named absolute paths. Only `urls`,
`poll_interval_s` and `playground_key_env` are mutable at runtime (`PUT /settings`, stored as overrides).

## 5. Persisted state (Rust reads what Python wrote, writes the same)

5.1 `<state>/console.db` (0600, dir 0700), SQLite WAL, `busy_timeout=5000`, `foreign_keys=ON`; tables `keys(id, role,
sha256, created REAL, note)`, `audit(id AUTOINCREMENT, ts REAL, actor, role, method, path, system, status, params
TEXT)` with append-only triggers, `revisions(id, system, file_id, ts, actor, sha256, note, content BLOB)` (keep
`revisions_keep` newest per file, ordered `ts DESC, rowid DESC`), `rollup(system, series, bucket, avg, max, n)` (1-min
buckets, 8 days), `settings(k, v)` (`overrides` = Python `json.dumps` of {urls, playground_key_env, poll_interval_s
(float)}; `params:<system>` = saved param values), `schema_version`.
5.2 Keys: `nck_` + `token_urlsafe(32)`; id = first 12 hex of uuid4; stored as hex sha256 only; verification compares
every row in constant time. First start writes `<state>/bootstrap-admin.key` (0600, O_EXCL + fchmod).
`nemo-console mint-key [admin|viewer]` writes `<state>/minted-<role>-<kid>.key` (0600) and prints `<role> key written
to <path> (0600); it is not shown here`.
5.3 Audit `params`: Python `json.dumps` text (`", "`/`": "`, ensure_ascii) of `redact_obj(summarize_body(body))`; over
8000 chars -> `{"_truncated": true, "bytes": N, "keys": [...20 sorted]}`; unparseable body -> `"[unparseable json, N
bytes]"`; non-JSON -> `"[N bytes, non-json]"`; empty -> null. Only mutating `/api/*` calls by a non-public principal
are rows; denials are counted (`nemo_console_denied_requests_total`) and logged once a minute.
5.4 Config writes: atomic (`.<name>.<random>.tmp` in the same dir, fchmod to the old mode or 0600, fsync, rename, fsync
dir); a new file's parent is created 0700; rollback to "absent" deletes the file.
5.5 Launcher: `<state>/console.pid` and `<state>/console.log` (0600, O_NOFOLLOW, rotated at 10 MiB to `.1`).
5.6 Adapter state (owned by the workstreams, same layout as Python): `<state>/aiperf/runs/<run>/run.json`,
`<state>/dcgm/runs/<run>/run.json`, `<state>/datadesigner/{runs,tmp}`, `<state>/evaluator/{runs,tmp}`,
`<state>/skillevaluator/runs`, `<state>/guardrails/checks.jsonl` (+ validate temp dirs), `<state>/openshell/tmp`,
`<state>/dynamo/override.yml` (0600). `run.json` = `json.dumps(meta, indent=1)` written via `.run.json.tmp` + chmod 0600
+ rename: use `pyfmt::json_dumps_with(.., JsonOpts{indent: Some(1), ..})`.
5.7 User dirs created at start (0700): `dd_scripts_dir`, `dd_datasets_root` (never `~/.data-designer`).

## 6. fixed shared interfaces (implemented in the skeleton; workstreams use, never change)

6.1 `container::AppState` (+ `build_container(Settings, Overrides)`, `Overrides{adapters, runner, http, registry,
environ}`), `domain::models::*` (field-for-field the pydantic models).
6.2 Errors: `services::errors::ApiError{status, code, message}`, `api::problem`, `api::validation_error`,
`ApiError::not_ported` (skeleton only).
6.3 Adapter seam: `adapters::base::{SystemAdapter, AdapterContext, AdapterError, AdapterRef, EventStream,
CommandRunner, CommandResult, RunOpts, RunnerError}`; registry `adapters::build_adapter`; each module's
`pub const LABEL` and `pub fn build(ctx: &AdapterContext, cfg: &Settings) -> Result<AdapterRef, AdapterError>`
(Python's `build_adapter` + `container._configure_<sys>`: read your deployment names from `cfg`). Python exception ->
`AdapterError`: KeyError -> `UnknownId`, FileNotFoundError -> `FileNotFound`, NotImplementedError -> `NotImplemented`,
ValueError -> `Invalid`, TimeoutError -> `Timeout`, other -> `Failed{class, message}` (class = Python class name: the
core prints `f"{type(e).__name__}: {e}"`). Optional extras with defaults: `param_catalog`, `preview_params`,
`apply_params`, `param_warnings` (Dynamo), `playground`, `playground_url`, `records_page`/`run_files` (DataDesigner;
others answer `NoSuchEndpoint` -> 404). `follow_events(self: Arc<Self>, since)` returns a `'static` stream.
6.4 HTTP: `services::http::{Http, HttpResponse, HttpError}` (`ctx.http`); use `e.class` where Python prints
`type(e).__name__`; `e.is_timeout()` = `httpx.TimeoutException`.
6.5 Runner: `services::runner::{SubprocessRunner, ALLOWED_BINARIES, max_timeout, which}`; adapters call
`ctx.runner.run(&argv, RunOpts::timeout(t).max_bytes(n)[.stdin(..)][.cwd(..)])`; argv[0] is a bare allowlisted name.
6.6 SSE: `services::events::{event_stream, SseLimiter, Shutdown}`; frames `: connected`, `: keep-alive`,
`event: idle-timeout`, `event: shutdown`, `event: error`, `data: <json.dumps(redact_obj(event))>`.
6.7 Text: `services::common::{redact, redact_keep_env, redact_obj, find_secret, key_is_sensitive, sha256_hex, cap,
cap_default, KNOWN}`; `services::pyfmt::{float_repr, str_repr, list_repr, go_float, json_dumps, json_dumps_with,
JsonOpts, char_len, char_prefix, char_suffix_from}`; `services::pyvalidate`; `services::params::validate_values`.
6.8 Config files: `services::config_store::{ConfigStore, atomic_write, mtime_f64}` (the adapter never writes a config
file; `config_path` must return the allowlisted absolute path).
6.9 Metrics / registry: `services::telemetry::Telemetry`; `services::metrics::MetricsPoller`.
6.10 Settings: `config::Settings` (+ `settings_for_test`, `from_sources`), `services::environ::Environ` (never read
`std::env` in an adapter: use `ctx.environ`).
6.11 Test fixtures: `tests/common/mod.rs` (`Env`, `FakeAdapter`, `FakeRunner`, `TestReq`, `assert_secure`,
`env_with_router`, `LogCapture`) and `tests/support_b/mod.rs` (`HookRunner`, `HookAdapter`, `state_with`): use them
from any test file with `mod common;` / `mod support_b;`; changes go through the integrator. Every upstream URL of `Env`
defaults to a CLOSED port (127.0.0.1:9): a test must never reach a live lab service (the Python conftest relies on
respx intercepting the real :4000/:4010 URLs; Rust tests use wiremock).
6.12 Test seams in core (Python tests monkeypatch module globals): `desktop::Launcher` (check, start_background,
open_browser, notify, pid_cmdline, signal, timings) + `open_console_with`/`stop_console_with`;
`config::default_repo_root_from`, `config::user_env_file_in`; `SubprocessRunner::with_environ` + `stop_grace`;
`ConfigStore::set_keep`; `StatusService::clear`; `CapableProbe::{set_result, has_task, join}`;
`server::{graceful_shutdown_s, on_exit_signal}`; `container::Overrides{registry, environ}`.

## 7. Prometheus (`GET /metrics`, viewer)

`nemo_console_http_requests_total{method,route,status}` counter (+ `_created`), `nemo_console_http_request_seconds
{method,route}` histogram (default buckets, `le` first, + `_created`), `nemo_console_denied_requests_total{status}`
counter (401/403/421/429; + `_created`), `nemo_console_sse_connections` gauge. HELP texts as Python. No lab Prometheus
job scrapes it today (grep of the lab's observability config, 2026-10-27), but the names are part of the contract.

## 8. Subprocess argv (per adapter; exact argv = the Python source; the harness diffs the fake CLIs' argv logs)

Allowlist: docker, systemctl, nemo-relay, skillevaluator, skillevaluator-local, data-designer-local,
data-designer-export, openshell, aiperf-local, guardrails-local, evaluator-local. Child env = PATH (+extra bin dirs),
HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS, DOCKER_HOST/CONTEXT/CONFIG, LANG, LC_ALL (+ SKILL_EVAL_*/SKILLEVAL_*,
LOCAL_AI_LAB, LITELLM_URL for the SkillEvaluator binaries only). Caps: 600 s; 4800 s for `skillevaluator[-local]
tier3` and `evaluator-local run`; 3600 s for `data-designer-local create` and `aiperf-local profile`. SIGINT + 5 s grace
then SIGKILL of the whole group for the SkillEvaluator/DD/AIPerf/Evaluator wrappers; SIGKILL otherwise. Output capped
per stream (`max_bytes`), a runaway producer is killed. stdout/stderr are UTF-8-decoded with replacement and redacted.

| Adapter | Binaries (argv shapes; see the `.py` for every flag) |
|---|---|
| core | `docker inspect -f {{.State.Status}} <container>` (engine probe, 5 s, 200 B) |
| switchyard | `docker inspect --format ... <ctr>`, `docker exec <ctr> tail -n N <log>`, `docker run --rm -i --pull never --network none --read-only --cap-drop ALL ... --entrypoint switchyard-server <image> --config /dev/stdin --dry-run` (validate, candidate on stdin), `docker compose -f <dir>/docker-compose.yml up -d --force-recreate --no-build` |
| relay | `systemctl --user --timestamp=unix show <unit> -p ...`, `systemctl --user restart|status ...`, `nemo-relay --version|plugins list --json|agents --json|doctor --offline --json|plugins validate --json -- <id>` |
| dynamo | `docker inspect <names...>`, `docker exec <worker> python3 -c <script>`, `docker logs --timestamps ...`, `docker ps --format {{.Names}}`, `docker compose --project-directory <dir> -f ... up/down/config -q ...` |
| dcgm | `docker inspect --format ... <exporter>`, `docker image inspect --format {{.Id}} <image>`, `docker logs --since ... <exporter>`, `docker restart <exporter>`, `docker run --rm --pull never --name ... --gpus all --cap-drop ALL ... <diag image> sh -c <fixed script>`, `docker rm -f <name>` |
| aiperf | `aiperf-local --version`, `aiperf-local profile ...` (long, background task) |
| guardrails | `docker inspect ...`, `docker network inspect --format {{.Internal}} <net>`, `docker restart --time 10 <ctr>`, `docker compose -f <compose> up -d --no-build|stop`, `guardrails-local validate ...` |
| openshell | `openshell --version`, `openshell -g openshell <args>`, `openshell doctor check`, `openshell policy prove --policy <p> --credentials <tmp>`, `docker inspect ...`, `docker network inspect|connect|disconnect ...`, `docker logs --tail N <gw>`, `docker compose -f <compose> up -d|stop` |
| datadesigner | `data-designer-local --version`, `... preview <script> -n N --save-results -o <run_dir>`, `... create <script> --num-records N --dataset-name <name> ...`, validate / check-models, `data-designer-export ...` |
| evaluator | `evaluator-local --version|cached --json|suites --file <tmp>|run --suite <s> --output-dir <dir>` |
| skillevaluator | `skillevaluator-local|skillevaluator --version|tier1|tier2|tier3 ...` |

## 9. Workstreams (each in its own worktree `rust-backend-<ws>` branched from the lock commit)

| WS | Owned Rust files | Python sources (lines) | pytest ids | Core APIs used |
|---|---|---|---|---|
| core (integration) | everything not listed below | main, config, container, desktop, api/*, services/*, domain/*, adapters/{__init__,base}, metrics_keys (~4,000) | 234 core + 3 integration | - |
| workstream A | `src/adapters/{switchyard,relay,dynamo}.rs` (+ dirs), `tests/{switchyard,relay,dynamo}_*.rs`, `tests/wsa_core_*.rs`, `tests/fixtures/{switchyard,relay,dynamo}/` | adapters/switchyard.py (841), relay.py (1275), dynamo.py (1866) | 251 (switchyard 76, relay 79, dynamo 91, core 5) | base, http, runner, pyfmt, common (redact, sha256), config (names, DEFAULT_DYNAMO_*), switchyard_capable, config_store (`atomic_write` for dynamo's override), Environ |
| workstream B | `src/adapters/{dcgm,aiperf,guardrails,openshell}.rs` (+ dirs), `tests/{dcgm,aiperf,guardrails,openshell}_*.rs`, `tests/wsb_core_*.rs`, `tests/fixtures/{dcgm,aiperf,guardrails,openshell}/` | dcgm.py (1034), aiperf.py (873), guardrails.py (808), openshell.py (957) | 300 (aiperf 125, dcgm 72, openshell 59, guardrails 43, core 1) | base, http, runner, pyfmt, common, config (DCGM_* consts, regexes), Environ (see the YAML note below) |
| workstream C | `src/adapters/{datadesigner,evaluator,skillevaluator}.rs` (+ dirs), `tests/{datadesigner,evaluator,skillevaluator}_*.rs`, `tests/fixtures/{datadesigner,evaluator,skillevaluator}/` | datadesigner.py (1102), evaluator.py (810), skillevaluator.py (1008) | 148 (dd 53, evaluator 51, skilleval 44) | base, http, runner, pyfmt, common, Environ; `records_page`/`run_files` trait extras (DataDesigner) |

Note on YAML (used by workstream A dynamo, workstream B aiperf/guardrails/openshell, workstream C datadesigner/evaluator): a shared
PyYAML-compatible loader would be a shared file. Rule: each workstream keeps its YAML handling inside its own files
(a private module per adapter, built on `yaml-rust2`'s event parser with YAML 1.1 implicit resolution as PyYAML's
SafeLoader: `yes/no/on/off/y/n/true/false` bools, `~`/`null`, ints with `0x`/`0o`/`_`/sexagesimal, floats,
timestamps kept as text unless the adapter needs a datetime). After the merge the integrator folds the copies into one
`services::pyyaml` (addendum). Same for TOML error texts (`tomllib.TOMLDecodeError` "... (at line L, column C)") and
`difflib`. Python behaviour wins; record any unreachable difference as a deviation in your report.

workstream A follow-up from the core port: `tests/core/test_dynamo_policy.py::test_defaults_describe_the_lab_and_lists_replace`
also asserts that the Dynamo adapter's default `CardPolicy()` equals the policy built from the Settings defaults; the
core Rust test covers the Settings half only. workstream A adds the CardPolicy half as
`tests/wsa_core_dynamo_policy.rs::test_card_policy_defaults_equal_the_settings_defaults`.

Per-workstream definition of done: every owned pytest id `mapped` (or justified `N/A`) in TEST-MAP.md; the parity
harness shows 0 diffs on the workstream's routes (`node parity/run.mjs --a python --b rust`, both scenarios);
fmt/clippy/test clean; the e2e pages of its systems render (`E2E_BACKEND=rust`). Do not edit shared files; a
missing core API is requested from the integrator (it becomes an addendum).

## 10. Tests and TEST-MAP

`backend/TEST-MAP.md` is generated (`node backend/tools/gen-test-map.mjs`). Placement (fixed):
`tests/<dir>/test_<stem>.py::<name>[params]` -> `backend/crates/nemo-console/tests/<dir>_<stem>.rs`, `fn <name>`; a
workstream-owned test of `tests/core/` -> `tests/<wsa|wsb|wsc>_core_<stem>.rs`; integration tests (written after the merges) ->
`tests/integration_core_<stem>.rs`. One Rust test covers all parametrisations. Exceptions in the Rust file:
`// pytest-map: <id> -> <file>::<fn>` and `// pytest-na: <id> -- <reason>` (Python-only mechanics only). Fixtures
are COPIED into `tests/fixtures/<sys>/` (Python will be removed). Extra Rust-native tests are welcome (proptest for
parsers, one explicit test per security control).

## 11. Security controls (Python -> Rust -> test)

| Control | Python | Rust | Test |
|---|---|---|---|
| Host allowlist (421) | api/security.py:60 | api/mod.rs `Precheck::check` | core_security::test_bad_host_is_421, golden |
| Origin check on non-GET (403 cross_origin) | api/security.py:64 | api/mod.rs `Precheck::check`, `netloc` | core_security::test_cross_origin_post_is_403, netloc_like_urlsplit |
| CSRF header `X-Console: 1` (403) | api/security.py:66 | api/mod.rs | core_security::test_missing_csrf_header_is_403_even_with_bearer |
| Body cap: Content-Length (413) and streamed | api/security.py:69,103 | api/mod.rs `Precheck`, `read_body` | core_security::test_body_cap_content_length_and_chunked |
| Security headers on every answer; `no-store` on API | api/security.py:26,113-117 | api/mod.rs `add_security_headers` | core_security::test_headers_on_401_and_404_and_405 (+ 500, 422) |
| 500 never leaks (redacted, headers kept) | api/security.py:126 | api/mod.rs `catch_unwind` + `problem` | core_security::test_headers_on_validation_errors_and_500 |
| Bearer keys sha256 + constant time | services/auth.py:67 | services/auth.rs `authenticate` (subtle) | core_security::test_bearer_keys_roles_and_wrong_key |
| Loopback trust opt-in, off with proxy headers / non-loopback host / allowed_hosts | services/auth.py:77, config.py:413 | auth.rs `principal_for`, config.rs `effective_loopback_trust` | core_security::test_x_forwarded_for_disables_loopback_trust, core_audit_fixes::test_loopback_trust_refused_when_exposure_plausible |
| Role deps (viewer/admin, 401/403) | api/deps.py | api/mod.rs `dep_viewer`/`dep_admin` | core_roles::*, core_security::test_bearer_keys_roles_and_wrong_key |
| Key files 0600 exclusive | services/auth.py:29 | auth.rs `write_private_file` | core_security::test_keys_are_stored_hashed_and_bootstrap_file_is_0600 |
| State dir 0700, db 0600 | services/store.py:14,23 | store.rs | same |
| Static allowlist, traversal judged before resolve, symlink escape | main.py:86,109 | api/static_files.rs | core_security::test_static_allowlist_and_traversal, core_audit2::test_static_rejects_dotdot_before_resolving, core_audit_fixes::test_nul_in_static_path_is_404_not_500 |
| `Cache-Control: no-cache` + ETag/304 on static | main.py:117-130 | static_files.rs `file_response` | core_security::test_static_files_are_revalidated_on_every_load |
| OpenAPI behind auth, no Swagger/ReDoc | main.py:74 | ROUTES (openapi guarded), no /docs | core_roles::test_openapi_json_is_behind_auth, core_security::test_no_swagger_or_redoc |
| Redaction of every output (patterns + KNOWN values) | services/common.py:82 | services/common.rs | core_redaction::* |
| Secret refusal in config content and rollback targets | services/common.py:123, config_store.py:130,179 | common.rs `find_secret`, config_store.rs | core_config_store::test_secret_looking_content_is_refused, core_audit_fixes::test_rollback_validates_and_scans_the_target_revision |
| Viewer config reads redacted (env names kept) | api/routers/configure.py:63 | api/configure.rs `config_get` | core_audit2::test_viewer_gets_redacted_config_admin_gets_raw |
| Config CAS (409), symlink refusal, path-changed refusal, atomic write, auto-rollback | services/config_store.py:89-197 | config_store.rs | core_config_store::* |
| One mutation per system (409 busy) | api/deps.py:85 | api/mod.rs `exclusive` | core_actions_params::test_second_mutation_while_busy_is_409 |
| Confirm for disruptive/destructive actions and apply/rollback/params | act.py:43, configure.py:126, config_store.py:153,168 | act.rs, configure.rs, config_store.rs | core_actions_params::test_confirm_enforced_for_disruptive_and_destructive, core_config_store::test_confirm_is_required |
| Param validation against specs | services/params.py | services/params.rs | core_actions_params::test_param_validation_against_action_spec |
| Credential env-name allowlist (never values) | config.py:159, settings.py | config.rs `credential_env_allowed`, settings.rs | core_audit2::test_playground_key_env_must_be_allowlisted, core_audit2::test_env_supplied_disallowed_key_name_is_ignored |
| Loopback-only URL settings, no userinfo | services/settings.py:26 | settings.rs `validate_url` | core_observe::test_settings_roundtrip_and_validation |
| Playground: model id regex, max_tokens clamp, server-side credential, identity encoding, secret scrubbed from stream, never persisted | act.py:21, playground.py | act.rs, playground.rs | core_playground::*, core_audit_fixes::test_playground_requests_ask_for_identity_encoding |
| SSE connection cap (429) and slot release | observe.py:80, events.py | observe.rs, events.rs (`Slot` drop) | core_sse::*, core_audit_fixes::test_sse_slots_do_not_leak_on_aborted_streams |
| Audit append-only, content summarised, denials not rows | migrations, audit.py, security.py | migrations, audit.rs, api/mod.rs | core_observe::test_audit_is_append_only_and_records_mutations, core_audit_fixes::test_denied_requests_are_not_audit_rows_but_are_counted |
| Runner: allowlist, argv only, NUL/length checks, minimal env, timeouts, output cap, group kill | services/runner.py | runner.rs | core_runner::* |
| Settings identifiers reaching argv refuse `-x` | config.py:292-391 | config.rs validators | core_runner::test_addendum_98_container_and_image_settings_refuse_option_like_values, core_deployment_settings::test_invalid_identifiers_are_refused |
| Launcher: loopback URL only, all listeners ours, O_NOFOLLOW pid/log, recycled pid never signalled | desktop.py:44,81,115,226,241 | desktop.rs | core_desktop::* |
| HTTP client: no proxies from env, no redirects | container.py:37 | services/http.rs | core_audit_fixes (playground), adapters' tests |

## 12. Skeleton behaviour (phase 1) and parity status

**Historical (phase 1).** Every adapter is ported; the stub adapter, `AdapterError::NotPorted` and the 501
`not_ported` envelope were removed in A-9, and parity is the one D-6 difference (A-8). At lock, every adapter module was a stub (`adapters::stub::NotPortedAdapter`): every per-system route answers **501**
`{"error":{"code":"not_ported","message":"not ported: <module>"},"detail":"not ported: <module>"}` (the brief's
`detail` next to the app's own envelope so the UI shows the message), and the aggregate views (/health, /overview,
/systems, /topology) show the system as `unknown` with problem `console.adapter.error` (`NotPortedError`). Everything
else is implemented.

Parity at lock (2026-10-27, `node parity/run.mjs --a python --b rust --allow-diff-routes
parity/allow-diffs.txt`): 1301 cases (full 940, empty 346, loopback 15), 309 equal, 993 differing, all of
them on the routes in `allow-diffs.txt` (per-system routes answering 501, plus their knock-on effects on /health,
/overview, /systems, /topology, /routing/summary, /audit, /metrics and the whole-run argv set). Routes with 0 diffs:
GET/PUT /settings, GET/HEAD /openapi.json, every static file case, and every middleware refusal (Host, Origin, CSRF,
auth, body caps, methods). Python vs Python: 1301/1301 equal. A workstream removes its systems' effect from the
allow-list as it lands (the aggregate lines go when all ten are ported).
E2E at lock (`E2E_BACKEND=rust`): the overview, audit and settings pages render; the ten system pages fail only on 501
"not ported" answers (183 findings, all of them 501/not-ported).

## 13. Deviations (deliberate differences; each with its reason)

- **D-1 Settings error text.** Python dies with a pydantic traceback ending in `N validation error(s) for Settings`;
  Rust prints the same header and per-field `loc` + message + `[type=...]` lines without the traceback, the
  `input_value=` echo (could be a secret) and the docs URL. Exit code 1 in both.
- **D-2 OTLP.** Python only exports when optional opentelemetry packages are installed (they are not dependencies);
  Rust never exports and logs the same one warning when `otlp_endpoint` is set.
- **D-3 Child session.** Python starts children with `start_new_session=True` (setsid); Rust uses a new process group
  (`process_group(0)`): setsid between fork and exec needs `unsafe`. Group signals are identical; the console has no
  controlling terminal under the launcher, so nothing observable changes.
- **D-4 Launcher child argv.** `open` starts `<exe> -I -m nemo_console.main` (Python: `<python> -I -m
  nemo_console.main`). The Rust binary treats those args as "serve" (Python ignores unknown args too), so `stop` keeps
  Python's exact `argv[1:] == SERVER_ARGS` check and either implementation stops a console started by the other.
- **D-5 Timing of the audit row / latency metric for streamed answers.** Python's middleware finishes after the
  stream ends; Rust records when the response head is ready (status is the same; `ts`/latency are volatile anyway).
- **D-6 Non-text JSON values.** NaN/Infinity/-Infinity literals in request bodies parse (for pydantic's typed-field
  messages), but inside free-form objects (`params`, `values`) they become `null`; lone UTF-16 surrogates in strings
  become U+FFFD (Rust strings are UTF-8). Python would 500 later on such values (Starlette's JSONResponse refuses NaN).
  Params (A-6, workstream A's request): a NaN for a float param reaches the adapter in Python, whose validator refuses it
  (422 `params_invalid` "gpu_memory_utilization: nan outside [0.05, 1.0]"); in Rust the core check refuses the `null`
  first (422 `invalid_param` "param 'gpu_memory_utilization': expected float"). Keeping NaN would mean changing the
  fixed adapter value type (serde_json cannot hold a non-finite number) for one edge case; both refuse with 422, so
  the parity case `params.dynamo.preview.nan` is allowed permanently (parity/allow-diffs.txt).
- **D-7 Static multi-range requests.** Single `Range` requests, 400 and 416 match Starlette; a request for several
  ranges gets the whole file (200) instead of `multipart/byteranges` (no browser sends it for these files).
- **D-8 Invalid UTF-8 from children.** Python's `decode("utf-8", "replace")` emits one U+FFFD per bad byte; Rust's
  `from_utf8_lossy` one per maximal invalid sequence.
- **D-9 Transport layer.** uvicorn (h11) answers some malformed requests itself; Rust reproduces the one a client can
  plausibly send (HTTP/1.1 without Host, or several Host headers: 400 `text/plain; charset=utf-8` "Invalid HTTP request
  received.", no app headers, not counted). Other malformed requests get hyper's own 400. Rust answers carry hyper's
  `date` header and no `server: uvicorn` header (neither is security-relevant or read by a client).
- **D-10 Naive timestamps (workstream A).** Python's `datetime.fromisoformat(ts).timestamp()` reads an offset-less timestamp
  (Switchyard routing records, Relay ATOF events, docker times) in the host's LOCAL time zone; Rust reads it as UTC (no
  time-zone database). Same result on a UTC host; ages and ordering of offset-less records shift by the UTC offset
  elsewhere. Records with an offset or `Z` are exact.
- **D-11 Corrupt gzip rotation (workstream A, Relay).** A `.jsonl.N.gz` ATOF rotation that is not gzip, or is truncated, reads
  as an OSError "<name>: not a readable gzip file"; corrupt deflate data inside a valid member surfaces as Python's
  `zlib.error` text ("Error -3 while decompressing data: <reason>"), but the `<reason>` wording comes from the
  hand-written inflater (services/gzip.rs), not zlib's.
- **D-12 Parser limits (integration, A-6).** Python's limits depend on the caller's stack; Rust's are fixed and never crash
  the process (unbounded recursion used to abort it with a stack overflow): JSON bodies nested deeper than 512 levels
  get 400 "There was an error parsing the body" (Python: about 9,998 levels, then the same 400; neither writes an
  audit row: Python's audit middleware catches only ValueError, so its RecursionError escapes); a TOML document
  deeper than Python accepts from a shallow stack (496 arrays, 330 inline tables) or a key with more than 1,000 parts
  fails with Python's RecursionError text and `TomlDecodeError::class()` "RecursionError" (OpenShell propagates it
  like Python; Switchyard, Relay and the capable-tier check treat it as a decode error, where Python would answer
  500 on a validate route); a decimal TOML int over 4,300 digits fails with Python's ValueError (class "ValueError");
  a 0x/0o/0b int (TOML or YAML) over 14,300 bits keeps the text `<int with more than 4300 digits>` (Python loads it
  but cannot `str()` it). JSON ints over 4,300 digits are a 400 in both; YAML ints over 4,300 digits are Python's
  ValueError in both. YAML nesting past 490 levels is RecursionError (Python: 489-492, by its stack); a YAML cycle
  or an alias bomb loads (as in Python) but cannot become a `PyValue` tree (RecursionError / MemoryError for the
  adapters that read trees: Dynamo, Guardrails, OpenShell, AIPerf).
- **D-13 Big ints (workstream A).** Python ints are unbounded. JSON (request bodies, docker inspect, upstream answers) keeps
  ints within i128 exactly and turns larger ones into floats; TOML keeps any size as exact decimal text (D-12 aside);
  YAML keeps ints beyond i64 as exact decimal text (`PyValue::BigInt`).
- **D-14 Rejected Relay route fields (workstream A).** Python reports the rejected plugin-route fields in set-iteration order
  (`_PLUGIN_REJECTED & set(r)`, which varies with PYTHONHASHSEED); Rust reports them in a fixed order.
- **D-15 Malformed `docker inspect` entries (workstream A, Dynamo).** An entry of the inspect array that is not an object is
  skipped; Python's `d.get(...)` raises AttributeError out of the status call.
- **D-16 Live smoke tests (workstream A).** `test_live_smoke.py` (Switchyard, Relay, Dynamo) skip unless the live stack
  answers, and Dynamo's probes :8020 at collection time; the Rust ports run only with `NEMO_LIVE=1` (Switchyard,
  Dynamo) or `NEMO_CONSOLE_LIVE=1` (Relay) and check that before touching anything, so a hermetic `cargo test` never
  reaches the lab.
- **D-17 Data Designer copies (workstream C).** `shutil.copy2` copies extended attributes; the Rust copy keeps contents, mode
  and access/modification times only. `int(total)` beyond u64 becomes a JSON float.
- **D-18 YAML sexagesimal ints beyond i128 (workstream C).** `1:30:...` ints whose value leaves i128 are exact only when every
  part is non-negative (YAML does not produce other cases from plain scalars).
- **D-19 Digits (workstream B).** Only ASCII digits are accepted where Python's `int()` / `str.isdigit()` / `strptime` also take
  other Unicode decimal digits: the DCGM GPU index, the version tuples of the CLI probes, `strptime` fields, label
  `isdigit` checks. (YAML `!!int` / `!!float` DO take them since A-7, as PyYAML does.)
- **D-20 JSON from tools and upstreams (workstream B, workstream C).** Where an adapter parses JSON with serde (Prometheus answers,
  workstream B's run files), NaN / Infinity literals are refused (Python's `json` accepts them); integers beyond u64 become
  floats; UTF-16 / UTF-32 JSON bytes are not auto-detected (Python's `json.loads(bytes)` detects them). Tool-written
  JSON nested deeper than 512 levels (pyjson) or 900 (`support::json_depth_ok`) is treated as unreadable.
- **D-21 Guardrails validate copy (workstream B).** The temp copy is made with `std::fs::copy`, which keeps the permission bits;
  `shutil.copyfile` does not (the copy lives in a 0700 directory either way).
- **D-22 Lax parsing of `checks.jsonl` (workstream B).** pydantic's lax coercions when reading Guardrails' `checks.jsonl`
  (e.g. a `ts` given as a string) are not reproduced: such a value is not coerced.
- **D-23 `_default_config` (workstream B, Guardrails).** A config file that is not UTF-8 is read lossily (D-8) instead of
  raising UnicodeDecodeError.
- **D-24 Python exceptions from the YAML loader (workstream B).** A Python exception PyYAML lets escape (ValueError for an
  impossible date, KeyError for `!!bool maybe`, ...) becomes `AdapterError::Failed` with the same class name and
  text, answered as an adapter failure where Python's unhandled exception is a bare 500.
- **D-25 YAML values (workstream C).** `!!set` keeps document order (Python: hash order); `repr()` / `str()` of values nested
  deeper than 490 through alias chains raise RecursionError (Python manages a few thousand frames); non-UTF-8 file
  names in the Data Designer run-file listing are shown lossily.
- **D-26 Transport limits (A-9).** uvicorn has no header-read timeout, no body-read timeout and no connection cap
  (`limit_concurrency` is unset); it closes an idle keep-alive connection after 5 s. Rust: a connection that has not
  sent a complete request head within 5 s is closed (this also closes idle keep-alive connections after 5 s, as
  uvicorn does); a request body that has not fully arrived within 30 s is answered **408**
  `{"error":{"code":"request_timeout",...}}`; at most 256 connections are open at once (the 257th is closed on
  accept; an open SSE stream counts). A body cut short by the client is answered 400 "There was an error parsing the
  body", as FastAPI answers a `ClientDisconnect` (parity, not a deviation; nobody reads that answer).
- **D-27 File reads in run directories (A-9).** Data Designer reads `records.jsonl` and the batch files with
  O_NOFOLLOW (a symlink planted in a run directory is an error; Python's `open` follows it), stops a file at a line
  over 16 MiB or after 1 GiB in all, and its `copy2` copies a symlink as a symlink (Python's `shutil.copy2` copies
  what it points to). AIPerf reads at most 16 MiB of `profile_export.jsonl` (it uses the first 500 lines only).
  `/`, `/index.html` and `/favicon.*` are served only when they resolve inside the frontend directory (Python serves
  those two through `FileResponse`, which follows a symlink anywhere); the static directories were already contained.
  The private files the core writes (`plumbing::write_private`, the support-run metadata) are written to a random
  O_EXCL temp file, mode 0600, then renamed (Python writes them in place).
- **D-28 Upstream URLs are also parsed as the HTTP client parses them (A-9).** A URL Python's checks accept is
  additionally parsed with the `url` crate (the parser reqwest uses); it must be `http`, without user info, query or
  fragment, and its host and port must be the ones the Python checks allowed. A URL the two parsers read differently
  (for example `http://127.1:4010` with `127.1` allow-listed: the client would connect to 127.0.0.1) is refused with
  the same message as a host outside the allow-list.
- **D-29 Background-task panics (A-9).** A panic in one metrics-poller tick, one engines refresh, a support-run start
  or an AIPerf profile run is caught, logged once (redacted, `<task> failed: ...`) and the task carries on with its
  next tick; a lock left poisoned by a panic is recovered rather than failing every later request. Python's asyncio
  tasks log an escaped exception and stop; the poller and the refresher catch `Exception` per tick, so the visible
  behaviour is the same except that Rust survives a bug that would have killed a Python task.
- **D-30 Run ids from one clock reading (A-9).** Python stamps a run id as `strftime(gmtime())` + the milliseconds of a
  SECOND `time.time()`; when the second ends between the two readings the id falls almost a second behind and sorts
  before an older run (the clean-clone parity run caught it: a Data Designer run `…34-000` created after `…34-941`).
  Every Rust run id (`plumbing::run_stamp`) now takes both parts from one reading. The parity harness sends actions
  only between 50 and 700 ms into a second, so both stamps land in the request's second and the order compares.
- **D-31 Systems added after the port (Model Optimizer, ADR-0017; NeMo Gym, ADR-0018).** The Python reference
  (`aa2f810`) predates both adapters, so wherever the Rust backend lists its systems it has two more entries: the
  shared aggregate payloads (`/health`, `/overview`, `/systems`; the case ids in `parity/allow-diffs.txt`) and the
  layout keys named by the "unknown layout key" settings error (`parity/startup.mjs` drops exactly the `, modelopt,
  gym` tail of that one line). Every other difference on those routes and in that message still fails the gate.
- **D-33 NVIDIA Flare (ADR-0020), a third system added after the port.** Like D-31: the Python reference has no Flare
  adapter (`stub:flare` in `parity/allow-diffs.txt`), the aggregate payloads carry one more entry (the same case ids as
  D-31), and the "unknown layout key" error names `flare` after `gym` (`parity/startup.mjs` drops exactly that tail).
- **D-32 Secret masks stop at the end of a line (0.9.0 security audit).** The Python reference's Bearer and
  key=value masks let `\s` cross a newline, so a line ending in "bearer" swallowed the next line (an OpenShell provider
  profile read back as `auth_style: bearer [redacted]: authorization`). The Rust masks match within one line, so
  config reads of such files differ (case ids `cfgread.openshell.provider-profile` and `.viewer` in
  `parity/allow-diffs.txt`). Every other difference on that route still fails the gate.
- **D-34 The Relay trace explorer (addendum 9.12, ADR-0021), eleven routes added after the port.** Eleven read-only GETs
  under `/api/v1/systems/{system_id}/` (`traces/index`, `traces`, `traces/{trace_id}`, the admin-only
  `traces/{trace_id}/spans/{span_id}/content`, `sessions`, `sessions/{session_key}`, `analytics`, `trajectories`,
  `trajectories/{trajectory_id}`, the admin-only `trajectories/{trajectory_id}/steps/{step_id}/content`, `capture`) read
  NeMo Relay's capture files into an in-memory index (`adapters/relay_traces`, one standing background task, started and
  stopped with the server). The Python reference has none of them: `tests/core_routes_table.rs` lists them as
  `RUST_ONLY` and marks their rows `"rust_only": "D-34"` in `parity/routes.rust.json`, so `parity/check-routes.mjs`
  lists them, checks that Python has none of them and leaves them out of the route-set comparison; the corpus has no
  cases for them (Python would answer 404). `assets/openapi.json` lists them (entries added by hand in the generated
  style; `parity/gen/gen_openapi.py` would drop them again, which
  `core_roles::test_openapi_and_app_routes_are_exactly_the_enumerated_ones` catches), so the document differs from the
  reference's by exactly those eleven paths (case ids `global.openapi.admin`, `.viewer` and their `.after` repeats in
  `parity/allow-diffs.txt`). Shared code: `services/gzip.rs` gains a streaming reader (`GzReader`, an `std::io::Read`
  over every member with CRC and length checks, bounded memory, `UnexpectedEof` after what could be decoded from a
  truncated file) and a faster CRC (`crc_update_fast`, same values), and the reader can record seek points
  (`GzReader::with_checkpoints`: a `GzCheckpoint` at a deflate block boundary about every 32 MiB of output, with its bit
  offset, output offset, member start and the 32 KiB window; at most 160 per file, the spacing doubles past that, so
  under about 5 MiB per file) and start again from one (`GzReader::resume`, which skips the CRC and length check of the
  member it starts inside only). The trace index keeps a file's points with its identity (device, inode, size, mtime)
  and the content route resumes at the nearest point at or before the line (after the usual head check; points of
  another file are never used), so a line deep in a large rotation costs at most about one spacing of decompression. The
  one-shot reader (`read_tail`, the Relay events route's) is unchanged: no line of the old code was edited. Content text
  also gets a trace-explorer-only credential-pair pass after `scrub()` (`adapters/relay_traces/secrets.rs`, the `regex`
  crate: JSON pairs plain, escaped and single-quoted, YAML/env/query forms); the shared `scrub()` is unchanged.
  `adapters/relay.rs` gains the `trace_explorer` / `start_background` / `stop_background` implementations and helpers
  (`scrub_count`, `ident_ok`, `atof_rotation`), and makes its file-opening helpers `pub(crate)`; its existing routes
  behave as before.
- **D-35 The Relay secret scrubber's `key = "value"` rule is linear (security audit of the trace explorer, F1 and R1).**
  The Python reference's third `SECRET_PATTERNS` entry, `(?im)^(\s*KEY\s*=\s*)(["'])(?!\[REDACTED)[^"'\n]+\2`, needs a
  back-reference and a look-ahead; the port ran it on fancy-regex, which gives up past its backtrack limit (about a
  thousand blank lines before an unclosed quote), where the Rust `scrub()` then copied the rest of the text unredacted.
  `adapters/relay.rs` now runs it on the `regex` crate (linear, no limit): the back-reference becomes one alternative
  per quote and the look-ahead a check in the replacement (a value already starting with `[REDACTED` is left as it is,
  which is what the original's failed match leaves). The blanks around `=` stay D-32's same-line `[^\S\r\n]*`. On every
  input both can finish the output is the same, checked against the old pattern as an oracle
  (`tests/relay_relay_scrub.rs`, 400 generated texts); Python's `re` has no backtrack limit and redacts correctly, so
  the two now agree on the pathological inputs too. No fail-closed backstop remains in `scrub()` (nothing in it can give
  up). The trace explorer's content goes through the same `scrub_count()` and then its own credential-pair pass
  (`adapters/relay_traces/secrets.rs`).
- **D-36 The series route (addendum 9.13), one route added after the port.** `GET
  /api/v1/systems/{system_id}/metrics/series` (viewer, every system): `keys` = 1..12 canonical keys separated by the
  commas outside braces (so a labelled key such as `sy.tokens{kind=prompt,model=x}` keeps its own commas), `window` =
  `15m|1h|24h|7d` (default `1h`), `split` = `0|1` (default `0`); answer `{window, step_s, from, to, series: [{key,
  label, points: [[ts, avg, max]]}], truncated}`. `15m` reads the in-memory ring (raw points, `max` = the value,
  `step_s` = the poll interval, `from` = now - 900); `1h` and `24h` the `rollup` table at 60 s after the same flush
  of pending minutes the history route does (`from` = the first minute's start); `7d` regroups the rollups into
  600 s buckets in SQL (`bucket / 10`; avg = `SUM(avg * n) / SUM(n)`, max = `MAX(max)`; `from` aligned down to a
  10-minute boundary so the first bucket is never partial). A bare key matches its label variants with a range scan of
  the `(system, series, bucket)` primary key (`key{` <= series < `key|`). `split=0` sums the variants per bucket (avg
  and max each summed, `label` null); `split=1` gives one series per stored name, ordered by name, `label` = the
  name's labels parsed into an object (`services::metrics::series_labels`, the inverse of `series_name`: `k=v` pairs,
  a part without `=` continues the previous value, a value in double quotes is unwrapped; a name without labels gives
  `{}`), at most 32 per key (`truncated: true` when any key lost some). A key without data is one series with
  `label` null and `points: []`; non-finite values are left out. 422 `invalid_request` for a `keys` parameter longer
  than 12 x 266 + 11 = 3203 characters (`SERIES_KEYS_MAX_LEN`: 12 keys of the longest form `KEY_RE` accepts and their
  commas; checked before splitting), an unknown window, more than 12 keys, an empty or malformed key, `split` other
  than `0`/`1`. Cost bounds (wave-1 audit): the work runs on the blocking pool (`spawn_blocking`); each distinct key
  is read once and a repeated key gets a copy of its answer (the contract answers every requested key); the rollups
  are read on a read-only SQLite connection of the request's own (WAL readers do not wait for the writer), so a long
  read never holds the store lock the poller's flush and the audit log write through (it falls back to the store's
  connection only when that cannot be opened; `series_stats().fallbacks` counts it); `split=0` sums the variants in
  SQL (one row per bucket leaves the database); `split=1` first reads the first 33 distinct names (`LIMIT`; the 33rd
  only sets `truncated`) and then the points of the first 32 only, bounded by the 32nd name, so a key with hundreds
  of variants never reads the rest. Measured (release profile, 256 variants x 8 days = 2.95 M rollup rows, 12 copies
  of the key): `7d` split=0 0.91 s, split=1 0.32 s; `24h` 0.17 s / 0.27 s; `1h` 0.10 s / 0.03 s (the audit measured
  13.5-18.4 s for `7d` before; `tests/core_metrics_series.rs::measure_worst_case_series`, ignored, run by hand). The
  history route and `WINDOWS` (no `7d`) are untouched. Parity: like D-34, `tests/core_routes_table.rs` lists it in
  `RUST_ONLY` (row `"rust_only": "D-36"` in `parity/routes.rust.json`), the corpus has no case for it, and
  `assets/openapi.json` gains its entry by hand in the generated style (its `window` and `split` enums are checked
  against `SERIES_WINDOWS` by a test), so the `global.openapi.*` cases differ by one more path; those four cases are
  pinned in `parity/pinned-diffs.json` to exactly the twelve added paths (D-34 and D-36), so any other difference in
  the document fails the run. Tests: `tests/core_metrics_series.rs`.
  Worst case with 12 DISTINCT keys sharing the 256-series budget (7d, release, from the re-audit): about 3.0 s
  (split=0) and 4.2 s (split=1), a 10.7 MB answer: inherent data volume, off the async workers and off the store
  lock. A cap on concurrent series reads (a small semaphore) is a possible follow-up.
- **D-37 Data Designer run records are admin-only (addendum 9.13).** `GET
  /api/v1/systems/{system_id}/runs/{run_id}/records` returns model-written rows, like Relay span content (ADR-0021),
  so its role dependency is `admin` (the handler's `dep_admin`, the route table's role, the role test's admin-GET
  list); viewers keep the run list, run detail and the artifact list (`/files`: paths and sizes). The Python reference
  declares `viewer`, so: `tests/core_routes_table.rs` lists the row in `ROLE_CHANGED` and writes it to
  `parity/routes.rust.json` with `"auth_deviation": {"python": "viewer", "deviation": "D-37"}`;
  `parity/check-routes.mjs` checks that Python still has exactly that old role, that the Rust role is stricter (admin >
  viewer > public; a loosening is never accepted as a deviation) and that the deviation has its bullet here, and
  compares the row with the Python role. Of the corpus, only `ddrun.preview.records.viewer` differs (Python 200 with
  the rows, Rust 403 `forbidden`), and with it the console's own request counters read afterwards by `metrics.viewer`
  and `metrics.admin` (the records route's `status="200"` total is one lower and a `status="403"` series appears; no
  other line differs). The three cases are pinned in `parity/pinned-diffs.json` to exactly those differences
  (`parity/run.mjs` reads the file next to the allow list; `lib/compare.mjs` `pinMismatch`: every diff must match a
  pinned path and value, and every pinned one must be seen), so any other difference in them fails the run. The role sweep (`roleSweepCases`) builds its
  viewer cases from the Python table, where the route is a viewer route, so it adds none; its no-key case is 401 on
  both. The OpenAPI document carries no roles, so it is unchanged for this route.
- **D-38 The DCGM fleet route (addendum 9.14), one route added after the port.** `GET
  /api/v1/systems/{system_id}/fleet` (viewer; DCGM only: every other system answers 404 `not_found` after the role
  check and before the query is read, through the adapter port's `dcgm_fleet`, whose default is `NoSuchEndpoint` like
  the trace explorer's): `metric` = `util|temp|power|fb_used` (required), `window` = `1h|24h|7d` (default `24h`); 422
  `invalid_request` for anything else (an empty value included). Answer `{metric, unit, window, step_s, from, to,
  rows: [{host, job, gpu, model, points: [[ts, value]]}], truncated}`. The PromQL is
  `max by (job, host, gpu, modelName) (<FAMILY>{job=~"<jobs>"})`: `<FAMILY>` from the fixed table `FLEET_METRICS`
  (`DCGM_FI_DEV_GPU_UTIL` / `_GPU_TEMP` / `_POWER_USAGE` / `_FB_USED`), `<jobs>` the configured
  `dcgm_prometheus_jobs` that pass the adapter's job-name check (`[A-Za-z0-9_-]{1,64}`, the same `jobs_regex()` the
  instant queries use), so no request text reaches the expression (ADR-0014); grouping by those four labels means no
  UUID, serial or address ever comes back (E-8). `query_range` on the configured Prometheus URL with the instant
  queries' client and 5 s timeout (async), the body read with a cap of 16 MiB (`FLEET_MAX_BYTES`: a `Content-Length`
  over it is refused before reading, otherwise reading stops at the first chunk past it; `Http::get_query_capped`),
  parsed and turned into rows on the blocking pool (`fleet_rows`: at most 1,024 series looked at, ordered and cut to
  64 BEFORE any points are built), step 60 / 300 / 1800 s, `to` = now aligned
  down to the step, `from` = `to` - the window. Values are scaled to the per-GPU keys' units (util ratio, temp C,
  power W, fb_used B); NaN/Inf samples are left out; `host` is named as for `dcgm.host_up` (`host` label, else `local`
  for job `dcgm`, else the job); rows without a short numeric `gpu` label are dropped; at most 64 rows (`FLEET_MAX_ROWS`)
  ordered by host, then GPU numerically, then job (`truncated: true` when more). Prometheus refused / timed out ->
  200 with `rows: []` and `problem: {code: "dcgm.prometheus.unreachable", message}`; an error status, a non-success
  document or a body over the cap -> `dcgm.prometheus.bad_answer`; no configured job -> `dcgm.fleet.no_jobs` without a
  request; `problem` is absent on success. One request reaches Prometheus at a time (single flight: a waiting request
  answers from the cache the first one filled). Successful answers are cached 30 s per (metric, window) in the adapter
  (at most 12 entries); a Prometheus failure is answered from memory for 5 s for EVERY (metric, window)
  (`FLEET_FAIL_CACHE_S`), so concurrent requests during an outage do not each wait for the timeout; a success clears
  it. Parity: like D-36, `tests/core_routes_table.rs` lists it in
  `RUST_ONLY` (row `"rust_only": "D-38"`), the corpus has no case for it, and `assets/openapi.json` gains its entry by
  hand in the generated style (its `metric` and `window` enums are checked against `FLEET_METRICS` / `FLEET_WINDOWS`
  by `tests/dcgm_viz_wave2.rs::test_the_openapi_entry_of_the_fleet_route_matches_the_code`); the four
  `global.openapi.*` pins in `parity/pinned-diffs.json` gain exactly that path. Tests: `tests/dcgm_viz_wave2.rs`.
- **D-39 New metric keys (addendum 9.14).** The DCGM, Switchyard and Dynamo adapters emit more keys from the sources
  they already read, APPENDED after every key the Python reference emits (so, under the 256-series cap per system,
  the older keys keep their places and nothing before the new points moves). DCGM (`GPU_METRICS_9_14` and friends,
  labels `{gpu, model}`): `dcgm.fb_reserved_b` (`FB_RESERVED`, MiB -> B), `dcgm.mem_temp_c` (`MEMORY_TEMP`; 0 = no
  sensor, so no point), `dcgm.mem_clock_mhz` (`MEM_CLOCK`), `dcgm.enc_util` / `dcgm.dec_util` (`ENC_UTIL` /
  `DEC_UTIL`, % -> ratio), `dcgm.power_limit_w` (`POWER_MGMT_LIMIT`, else `ENFORCED_POWER_LIMIT`, per GPU),
  `dcgm.energy_mj_total` (`TOTAL_ENERGY_CONSUMPTION`, mJ), `dcgm.violation_us_total{reason}` (the six `*_VIOLATION`
  counters, documented in ns by the exporter's counters.csv, x 0.001), `dcgm.remapped_rows{kind}`
  (`CORRECTABLE_` / `UNCORRECTABLE_REMAPPED_ROWS`), `dcgm.row_remap_failure`. Switchyard (`points_9_14`; per key
  `/v1/stats` first, `/metrics` when the stats lack that block): `sy.model.latency_ms{model, q=p50|p99}`
  (`models.*.model_call_latency.p50_ms|p99_ms`, else the `switchyard_model_call_latency_ms` buckets per model; a
  block whose `count` is 0 gives nothing), `sy.model.errors_total{model}` (`errors`, else `switchyard_errors_total`),
  `sy.model.cache_hit_ratio{model}` (`cache_hit_rate`), `sy.model.max_context_tokens{model}`
  (`max_observed_context_tokens`), `sy.routing_overhead_ms{q}` (`routing_overhead.p50_ms|p99_ms`, else the
  `switchyard_routing_overhead_ms` buckets summed over algorithms), `sy.fallbacks_total{reason}`
  (`routing_fallbacks.*`), `sy.decisions_total{source, target}`
  (`algorithm_stats.stage_router.routing_decisions.<source>.targets.<target>`, else
  `switchyard_stage_router_routing_decisions_total{decision_source, target_name}`), `sy.client_responses_total{outcome}`
  (`switchyard_client_responses_total`). Upstream text is untrusted (wave-2 audit): every Switchyard label value goes
  through `switchyard::label_value` (characters outside `A-Z a-z 0-9 _ . : / -` become `-`, runs collapse, `-` trimmed,
  at most 64 characters, empty -> no point; a name that already fits is unchanged, so the new keys join
  `sy.model.calls{model}`), at most 64 values per key and scrape (`MAX_GROUPS`), at most 256 distinct `le` bounds per
  histogram group (`MAX_BUCKETS`), bounds that are not `+Inf` or finite and non-finite samples are ignored, bucket
  sums use maps (linear in the scrape). Dynamo: `dyn.ttft_window_ms{q=p50|p95|p99}` /
  `dyn.itl_window_ms{q}` (frontend `dynamo_frontend_time_to_first_token_seconds` /
  `_inter_token_latency_seconds`), `dyn.phase_ms{phase=queue|prefill|decode|inference, q=p50|p95}` (worker
  `vllm:request_queue_time_seconds` / `_prefill_time_` / `_decode_time_` / `_inference_time_seconds`): quantiles of
  the bucket DELTAS since the previous POLL (`HistWindows`: per family the read of the previous poll, per label set).
  Only the poller moves a baseline: the adapter port gains `poll_metrics()` (default: `metrics()`), which
  `MetricsPoller::tick` calls through `StatusService::poll_metrics`; Dynamo's `poll_metrics` reads and then makes this
  read the next baseline, its `metrics()` (the `/systems/dynamo/metrics` route, the UI) compares with the previous
  poll and changes nothing, so the window is one poll interval (longer after a poll that aborted midway, which neither advances nor clears the baseline) whatever the interval is (a `PUT /settings`
  change included) and however often the UI reads. No point before the first poll, when nothing finished, on a
  counter reset (a bucket of a label set went down: on a poll the reset read becomes the baseline) or, on a poll, after
  the family was absent or the frontend unreadable (the window starts afresh); a label set only one read has adds
  nothing; at most 64 label sets of 256 bounds per family and scrape (`HIST_MAX_SETS`, `HIST_MAX_BUCKETS`),
  non-finite bounds and counts ignored, maps not searches (linear),
  `dyn.preemptions_total` (`vllm:num_preemptions_total`), `dyn.capacity{kind=context_length|kv_blocks|max_num_seqs|
  max_batched_tokens}` (the frontend's `dynamo_frontend_model_*` gauges, the largest across models),
  `dyn.spec_accept_pos{pos}` (`vllm:spec_decode_num_accepted_tokens_per_pos_total{position}` /
  `vllm:spec_decode_num_drafts_total`, since the worker started; `position` must be one or two digits, at most 32
  positions). A value the source does not report, or a non-finite one, is absent, never 0. One guard for every adapter
  in `MetricsPoller::record`: a point with a NaN/Inf value or a series name longer than `MAX_SERIES_NAME` (266, the
  longest key `KEY_RE` accepts) is dropped before the ring and the rollups (`record_stats()` counts them). And a series
  without a point for `SERIES_IDLE_EVICT_S` (30 min) leaves the ring and gives its slot of the 256 back (its pending
  minute is written first; its rollups stay), so label churn cannot fill the cap for good; the cap itself still
  admits series first come, first served. Series budget: DCGM 31 per local GPU + 4 per Prometheus host (this lab: 2 GPUs + 6 hosts = 86 of 256; 7 GPUs
  still fit, with 8 the last of the NEW per-GPU keys are the ones the cap drops); Switchyard about 6 per model plus
  decision paths; Dynamo about 27 more. Parity: of the corpus only the seven `/systems/{id}/metrics` cases of these
  systems differ (`read.*.metrics`, `reread.*.metrics`, `sysv.metrics.viewer`), every difference an appended point
  (`A` absent); they are pinned in `parity/pinned-diffs.json` to exactly those points. Tests:
  `tests/dcgm_viz_wave2.rs`, `tests/switchyard_viz_wave2.rs`, `tests/dynamo_viz_wave2.rs`.
- **D-40 Three per-run visualisation routes (addendum 9.15), added after the port.** All `GET`, viewer, under
  `/api/v1/systems/{system_id}/runs/{run_id}/`: `summary` (AIPerf and SkillEvaluator), `requests` (AIPerf) and
  `profile` (Data Designer), through three adapter-port methods (`run_summary`, `run_requests`, `run_profile`) whose
  defaults answer `NoSuchEndpoint`, so every other system answers 404 `not_found` (after the role check, whatever the
  run id). The adapter checks the run id with its own `RUN_ID_RE` (AIPerf: lowercase preset; SkillEvaluator and Data
  Designer: `\d{8}T\d{6}-\d{3}-[A-Za-z0-9._-]{1,128}`): a refused id is 422 `invalid_request` (unlike `/records`
  and `/files`, which answer 404 for it: the Python reference's behaviour, kept there); a run without a readable
  `run.json` is 404 "unknown run". Nothing from the request but that run id reaches a path. Files are read in
  `adapters/runviz.rs` on the blocking pool, at most two reads at a time (`MAX_PARALLEL`). Files (wave-3 audit F2):
  the run directory is opened once with `O_DIRECTORY | O_NOFOLLOW` (`RunDir`), the AIPerf `artifacts` directory and
  every file relative to it with `openat` (`O_NOFOLLOW`; files also `O_NONBLOCK | O_CLOEXEC`), so no symlink below
  the runs directory is followed and a parent renamed between a check and the open cannot redirect a read; only
  regular files with exactly one link are read (a FIFO neither blocks nor is read, a hardlink to a file elsewhere is
  refused), each size-capped. A run left at `running` reads as `interrupted`, as `load_meta` does. Memory (wave-3
  audit F1: a byte cap alone did not bound the parsed tree; a 16 MiB line `[0,0,...]` peaked at 1.2 GiB): every JSON
  document these routes parse (`run.json`, the AIPerf summary, the Tier 1 result) is at most 1 MiB (`DOC_MAX_BYTES`;
  larger reads as absent), and every document or line is counted before parsing (`json_nodes`: one more than its
  `,` `:` `[` `{` outside strings) and refused past 100,000 values (`JSON_MAX_NODES`, about 10 MiB of tree);
  `tests/runviz_memory.rs` runs each hostile shape in a fresh process and checks the peak resident set (`VmHWM`):
  5-37 MiB, the 200 MiB bound asserted. Answers:
  * AIPerf `summary`: `{run_id, preset, model, verdict, concurrency, requests, isl, osl, duration_s, metrics,
    http_phases_ms}` from `run.json` and `artifacts/profile_export_aiperf.json` (at most 1 MiB here, not `MAX_JSON_BYTES`): every
    top-level object with at least one finite statistic and a name matching `[a-z][a-z0-9_]{0,63}`, in file order, at
    most 100, each `{unit, avg, min, max, std, p1, p5, p10, p25, p50, p75, p90, p95, p99}` (absent or non-finite ->
    null; `count` and `sum` dropped; a unit not matching `[A-Za-z%][A-Za-z0-9/%._ -]{0,31}` -> null). `http_phases_ms`
    = the `avg` of `http_req_dns_lookup` / `_connecting` / `_sending` / `_waiting` / `_receiving` in ms (null when none
    is there); `duration_s` = `benchmark_duration` (sec), else `run.json` `metrics.duration_s`. `preset`, `model` and
    `verdict` pass the adapter's checks or are null; the numbers are finite numbers or null. No metric without numbers
    (`input_config`, `run_info`, `error_summary`, ids, times) reaches the answer. Without a profile `metrics` is `{}`.
  * AIPerf `requests`: from `artifacts/profile_export.jsonl` (16 MiB, `MAX_EXPORT_BYTES`; a longer file is cut at the
    last whole line and the answer says `truncated`), at most 200,000 lines looked at (every line counts, a request or
    not). A line over 256 KiB (`REQUEST_LINE_MAX`; real records are about 2 KiB) or 100,000 values is not parsed: it
    is counted in an extra answer key `skipped` and sets `truncated`. Two passes over the bytes: the
    first parses each line once (a request = a JSON object), finds the first `request_start_ns` and numbers the
    `worker_id`s by first appearance in the file (at most 1,024 workers, ids of at most 128 bytes; others null); the
    second re-parses only the rows returned: all when there are at most 5,000, else 5,000 evenly spaced (`k * (total -
    1) / 4999`, first and last included). Row `{i, start_ms, end_ms, latency_ms, ttft_ms, itl_avg_ms, input_tokens,
    output_tokens, worker, error_code}`: `i` = the request's index in the file; times relative to the first start;
    `latency_ms` / `ttft_ms` / `itl_avg_ms` from the record metrics `request_latency` / `time_to_first_token` /
    `inter_token_latency` (`{value, unit}`, unit ms, ns, us or s converted, any other unit null); tokens from
    `input_sequence_length` (else `usage_prompt_tokens`, `error_isl`) and `output_sequence_length` (else
    `output_token_count`, `usage_completion_tokens`); `error_code` = an integer `error.code` in 0..999999 or a string
    of 1..6 digits, 0 when the record has a non-empty `error` without such a code, null without an error. No request,
    correlation, conversation or worker id, no error text: `error.message` and `error.type` are never read.
  * SkillEvaluator `summary`: `{run_id, skill, tiers, verdict, tier1, tier3}`. `tier1` (null when
    `skillevaluator-tier1.json` is absent, over 1 MiB here (not `MAX_RESULT_BYTES`), over 100,000 values or not an
    object): `validators` (at most 64;
    name matching `[A-Za-z0-9][A-Za-z0-9 &._/()+:-]{0,79}`, others left out; `passed` a bool or null; `status` a word
    or null; `findings` = counts by severity `critical/high/medium/low/info`, case-insensitive, a finding without a
    severity counted as `info` as `failed_checks` does, an unknown severity not counted), `rubric` (at most 32 of
    `rubric_eval.checks`: `id` matching `[a-z][a-z0-9_]{0,63}`, `importance` high/medium/low or null, `score`, `pass`,
    `judge_pass`), `dimensions` (`quality_summary[0].dimensions.<name>.score`, at most 16). `tier3` (null unless
    `run.json` has a `tier3` object): `agents` (at most 8, the adapter's name and model checks) with `skill_lift`,
    `with_skill`, `without_skill` and `metrics` (at most 16, `[{name, with_skill, without_skill, delta}]`) from the
    numbers `summarize_tier3` already stored. Never a finding message, title, check or suggestion, criterion text,
    note, summary, conclusion, recommendation or error text.
  * Data Designer `profile`: `{run_id, rows, columns, columns_dropped, values_hidden, truncated}` over
    `records.jsonl` (the lines the console exported), at most 64 MiB read; a line over 1 MiB (`PROFILE_LINE_MAX`) is
    skipped without being held whole (`BufRead::skip_until`), so are lines over 100,000 values; at most 2,000 records
    (`MAX_PREVIEW_RECORDS`), values measured as `/records` shows them (`cap_value`: strings cut to 2,048 characters).
    `truncated` is true whenever a cap stopped or thinned the read (a 2,001st record, the byte cap before the end of
    the file, a skipped line, a dropped column; wave-3 audit F3: these were silent). Columns in first-seen order, at
    most 200; a name that is not an identifier (`[A-Za-z_][A-Za-z0-9_]{0,63}`, owner's decision F4) or past the 200th
    is dropped and counted in `columns_dropped` (distinct names, counted up to 1,000). Per column `{name, types: {string,
    number, bool, null, object, array}, non_null, distinct, distinct_capped, length, numeric, top}`: `types.null` =
    records without a non-null value (absent keys count as null, so the counts add up to `rows`); `distinct` over
    non-null values, counted with per-request keyed 64-bit hashes up to 1,000 (`distinct_capped` past it);
    `length` / `numeric` = nearest-rank `{min, p50, p95, max}` of string lengths / finite numbers, null when there are
    none; `top` = the 10 most frequent non-null values (ties by first appearance) of a column with at most 50 distinct
    values, a string or the JSON text of an object / array cut to 64 characters, numbers and booleans as they are.
    `top` and `numeric` are cell values (a nearest-rank quantile IS a value of the column), so both are ONLY for an
    admin (the handler passes `principal.role == Admin`; loopback trust is admin; owner's decision F4: viewers get
    aggregates, never row values): a viewer gets `top: null` and `numeric: null` everywhere and `values_hidden: true`,
    and those values are not even collected for a viewer. `length` (string lengths are not content) is for both.
  Parity: like D-36 and D-38, `tests/core_routes_table.rs` lists the three in `RUST_ONLY` (rows `"rust_only": "D-40"`
  in `parity/routes.rust.json`), the corpus has no case for them, and `assets/openapi.json` gains their entries by
  hand in the generated style (checked by `the_openapi_entries_of_the_run_routes_match_the_code`); the four
  `global.openapi.*` pins in `parity/pinned-diffs.json` gain exactly those three paths. Tests:
  `tests/runviz_wave3.rs`, `tests/runviz_memory.rs`.
- **D-41 Wider run event data (addendum 9.15).** New keys only. `evaluator.run`: each `benchmarks[]` entry gains
  `ci_low`, `ci_high`, `tokens`, `elapsed_s`, `failure_rate`, copied from the run's stored `results` (which
  `Inner::results` already keeps from summary.json) when they are finite numbers (an integer stays an integer), else
  null. `gym.smoke`: `rewards`, the per-task rewards `run.json` keeps (finite numbers, at most 20,
  `EVENT_MAX_REWARDS`), null when the run recorded none. Parity: of the corpus only `reread.evaluator.events`
  differs, by exactly the five keys of its one benchmark (`A` absent), pinned in `parity/pinned-diffs.json`; the gym
  change is not visible to the harness (the Python reference has no NeMo Gym adapter: `stub:gym`, D-8). Tests:
  `tests/runviz_wave3.rs` (`evaluator_events_carry_the_benchmark_numbers`, `gym_events_carry_at_most_20_rewards`).
- **D-42 Three wave-4 routes (addendum 9.16), added after the port; OpenShell events persisted.** All `GET`.
  * `/api/v1/systems/{system_id}/rails` (viewer; Guardrails only, every other system 404 `not_found` before anything
    is read, through the adapter port's `rails`, default `NoSuchEndpoint`): `{configs: [{id, main_model, input, output,
    streaming: {enabled, chunk_size, context_size} | null, retrieval}], problems: [{config, code, count}]}`. Config ids
    as the adapter lists them (`guardrails_rails::config_ids_in`, which `GuardrailsAdapter::config_ids` now calls; it
    looks at no more than 4,096 directory entries), at most 64 (`configs.capped`, config null). Per config `config.yml`, else `config.yaml`, opened relative to an
    `O_NOFOLLOW` directory descriptor (`runviz::RunDir`: no symlink, no hard link, regular file, at most 256 KiB:
    `config.too_large`; `config.unreadable`, `config.not_utf8`, `config.yaml_error`, `config.not_a_mapping`). The YAML
    is COMPOSED (`pyyaml::compose`), never constructed, so an alias points at a shared node (an alias bomb or a large
    aliased scalar costs nothing) and only the fixed key path is walked. Bounds after the pre-merge audit (F3): a key
    lookup scans at most 256 entries of a mapping (`MAP_SCAN`; a key past them is not found) and `models` at most 32
    distinct items (`MODELS_SCAN`; an alias of an item already seen is skipped), so aliasing one large mapping into
    `models` many times stays linear (the audit measured 2.75 s per config before). `models[type=main].model` (the
    first; must pass the adapters' model check and come out of `redact()` unchanged, else null and
    `main_model.dropped`), `rails.{input,output,retrieval}.flows` (string scalars matching `[A-Za-z0-9 _.-]{1,80}` that
    `redact()` leaves unchanged, else dropped and counted in `flows.dropped`; at most 64 per list, the rest
    `flows.capped`), `rails.output.streaming.{enabled (YAML 1.1 bool), chunk_size, context_size (plain decimal
    ints 0..10^9, else null)}`, else a top-level boolean `streaming` as `{enabled, null, null}`, else null. Merge keys
    (`<<`) are not applied. No prompt, instruction, parameter or `.co` text is read into the answer. Runs on the
    run-visualisation blocking pool (`runviz::blocking`, 2 at a time). A config that cannot be read is still listed
    with empty lists.
  * `/api/v1/systems/{system_id}/decisions?sandbox=&limit=` (viewer; OpenShell only, 404 for the others before the
    query is read): `sandbox` must match the adapter's `NAME_RE` (else 422), `limit` 1..2000, default 500 (pydantic
    422 texts); a name not in the live list (`sandbox list`, the 2 s snapshot; a failed list counts as "not live") is
    404 "unknown sandbox". The CLI call is the `sandbox_logs` action's runner path (`sandbox_log`: `openshell -g
    openshell logs NAME -n 2000`, 30 s; output cap 1 MiB `DECISIONS_MAX_BYTES`, so 2,000 lines of up to ~520 bytes
    fit; the action itself keeps 512,000), the text ANSI-stripped and redacted, then parsed on the blocking pool (`openshell_viz::decisions`): a row only from a line
    `[ts] [src] [OCSF ] [ocsf] CLASS:ACTIVITY [LEVEL] VERDICT [TARGET] ...` whose verdict is `ALLOWED`/`ALLOW`
    (`allowed`) or `DENIED`/`DENY`/`BLOCKED` (`denied`); `category` from `CATEGORIES` (SSH, CONFIG, NET/NETWORK, HTTP,
    DNS, PROC/PROCESS, FILE/FS, POLICY, AUTH), `kind` from `KINDS` (OPEN, CLOSE, CONNECT, REQUEST, APPLYING, BUILT,
    EXEC, READ, WRITE, RESOLVE, LOAD), anything else `other`; `target` only `host:port` (a DNS name of
    letters/digits/`-` labels, an IPv4 address or `[IPv6]`, and a port 1..65535; at most 120 characters): the token
    after the verdict, else the token after the first ` -> `, else null (audit F6: no other word of the line is ever
    shown); only the first 1,024 bytes of a line are looked at; a non-finite time drops the row. Answer `{sandbox, rows: [{ts, category, verdict, kind, target}], truncated}`,
    rows oldest first, the newest `limit` of at most 2,000 kept; `truncated` when rows were dropped (more than 2,000,
    more than `limit`, or the CLI output reached its cap). Output that reaches the cap is a capped SUCCESS (audit F2:
    the runner SIGKILLs the command there, exit -9 without `timed_out`): stdout up to its last newline is parsed (the
    cut last line is dropped) and `truncated` is set. A failed CLI call (any other non-zero exit, a timeout) answers
    200 with `rows: []` and `problem: {code: "openshell.logs.failed", message}` (a fixed message; nothing of the CLI's
    text). Parsed answers are cached 10 s per sandbox (at most 32 sandboxes, the oldest evicted); the cache lock is held across the CLI call, so one `openshell logs` runs
    at a time for this route.
  * `/api/v1/audit/summary?window=24h|7d|30d` (ADMIN, default `7d`, 422 otherwise; the handler checks the role too):
    `{window, from, to, bucket_s, by_day: [{day, system, count}], by_actor: [{actor, system, count}], errors:
    [{ts_bucket, count}], denied_total, truncated}` over audit rows with `from <= ts <= to` (`to` = now). `day` is a
    UTC `YYYY-MM-DD`; `system` a known system id, null for a row without one, `other` for any other stored value;
    `actor` as stored when it matches `[A-Za-z0-9][A-Za-z0-9_.:@-]{0,63}`, else null (merged); at most 200 (actor,
    system) rows, the busiest first (`truncated`); `errors` = rows with status >= 400 per `bucket_s` (3,600 / 21,600 /
    86,400 s), only non-empty buckets; `denied_total` = rows with status 401 or 403 (requests refused before a handler
    are never audit rows: they are only counted by the denial log). No path, no params. Run on the blocking pool on a
    read-only connection of its own (the store's connection only when that cannot be opened).
  * OpenShell sandbox events are also written to `<state>/openshell/events.jsonl` (directory 0700, file 0600, opened
    relative to an `O_NOFOLLOW` directory descriptor, regular single-link file only; `openshell_viz::append`). ONE
    ordered writer (audit F7e): each poll's events are queued (at most 64 batches; past that a batch is dropped with a
    warning) and a single drainer on the blocking pool, spawned before the request can be dropped, writes the batches
    in poll order; the queue lock is held only to push or pop, the writer lock only on the blocking pool, and the
    "read back yet" check on the async workers is an `AtomicBool` (F7f). Only the ring's fields; each event is checked
    again before it is written (name `NAME_RE`, id `[A-Za-z0-9._:-]{0,64}`, phase `[A-Za-z0-9 _.-]{0,24}`, the four
    actions, a time from 0 to now + 1 day: F5) and its summary rebuilt from them. An append to a file whose last byte
    is not a newline starts with one (F7c). Past 6,000 lines the file is rewritten (exclusive temp file + `renameat`)
    to the newest 5,000 lines that are still valid events, each written again from its checked fields (F7a). On the
    first poll or read after a start, stale `.events.jsonl.<16 hex>.tmp` files of an interrupted rewrite are removed
    (at most 1,024 directory entries looked at; F7b) and the file's tail (at most 8 MiB, read through a ring of the
    newest 8,192 non-empty lines, so memory never follows the number of lines: F7d; lines over 4 KiB skipped, every
    field checked again, summaries rebuilt) is read back:
    the newest 200 events seed the ring, and the sandboxes they leave alive become the baseline, so a restart neither
    repeats `present` for every sandbox nor misses one deleted while the console was down (that deletion is reported at
    the next poll). The ring, `RING`, `recent_events` and `follow_events` are otherwise unchanged.
  Parity: like D-36, D-38 and D-40, `tests/core_routes_table.rs` lists the three in `RUST_ONLY` (rows
  `"rust_only": "D-42"`), the corpus has no case for them, and `assets/openapi.json` gains their entries by hand in the
  generated style (checked by `tests/viz_wave4.rs::the_openapi_entries_of_the_wave4_routes_match_the_code`); the four
  `global.openapi.*` pins in `parity/pinned-diffs.json` gain exactly those three paths. The persisted events change no
  corpus answer (each backend starts with an empty state directory). Tests: `tests/viz_wave4.rs`.
- **D-43 `GET /audit` gains optional filters (addendum 9.16).** Still admin. `since`, `until` (epoch seconds 0..10^11,
  inclusive), `actor` (the stored actor, same check as the summary), `status` (`ok` = status < 400, `error` = status
  >= 400); an empty value means no filter; anything else (non-numbers, `nan`, `inf`, out of range, `since` > `until`,
  another status word) is 422 `invalid_request`. Without filters the query is unchanged
  (`SELECT * FROM audit [WHERE system=?] ORDER BY id DESC LIMIT ?`), so every corpus case answers as before; the read
  now runs on the blocking pool. Parity: only the OpenAPI document differs: the `/api/v1/audit` entry gains a
  `description` and the four parameters (`parameters/2..5`), pinned with their exact values in the four
  `global.openapi.*` entries. Tests: `tests/viz_wave4.rs`.
- **D-44 Relay runtime (addendum 9.17): new Relay metric keys, capture additions, one admin route added after the
  port.** All in the Relay adapter (`adapters/relay.rs`, pure parts in `adapters/relay_runtime.rs`).
  * Metric keys on the existing Relay poll (`metrics()`), so `GET /systems/relay/metrics/series` serves them with no new
    route: `relay.gw_cpu` (cores), `relay.gw_rss` and `relay.gw_mem_accounted` (B, kibibytes x 1024),
    `relay.gw_threads`, `relay.gw_fds`, `relay.gw_disk_read` / `relay.gw_disk_write` (B/s), `relay.atof_fs_free` (B, the
    smallest available capacity) and `relay.atof_fs_used` (ratio, 1 - available/total of THAT filesystem, paired by its
    labels), `relay.gw_cpu_pressure` / `relay.gw_mem_pressure` (ms/s), `relay.gw_limit_events` (sum), `relay.route_rps`
    / `relay.route_failures` (req/s; 0, not absent, while requests are counted and the failure counter does not exist
    yet: `sum(rate(failures[5m])) or (sum(rate(requests[5m])) * 0)`), `relay.route_tokens` (tok/s),
    `relay.route_overhead_p95` (ms, the older `_ms_bucket` name as the `or` fallback; only a label-less value counts).
    There is NO freshness key: a sample's Prometheus timestamp is its OTLP export time (Relay re-exports the last sample
    every few seconds), so freshness comes from the capture answer's newest ATOF mark. Four FIXED instant queries
    (`relay_runtime::QUERIES`: one `__name__=~` query for every gauge, the two pressure rates and the three routing
    rates each told apart by a constant `label_replace` label `k`, the quantile), all `job="nemo-relay"`, run at once,
    1.5 s timeout each, the points cached 15 s and refreshed by one caller at a time (the others get points up to 60 s
    old while a refresh runs, else wait for it), so a slow Prometheus costs a poll at most about 1.5 s once per 15 s; an
    answer read up to 4 MiB (`get_query_capped`), at most 200 series looked at. Prometheus is asked only when
    `urls.prometheus` is SET and names a loopback host over http(s) without user info (the container always sets it,
    default `http://127.0.0.1:9090`; a context without it, such as the existing adapter tests', asks nothing). A key is
    emitted only for a finite value >= 0; labels are never forwarded (the filesystem label holds a home path); with
    several series of one gauge the largest is shown (one series per name while the gateway process is the only scope).
    A failed, empty, oversized or non-success answer omits its keys; `available` is unchanged; when the gateway itself
    is down the snapshot is the old `available: false` one.
  * Trace index: `nemo.relay.resource_metrics` marks (about 17 KB each) are counted and their newest time kept
    (`Counters::resource_last_us` -> `Info::resource_last_us`) and NOTHING else: no mark row, no measurement, no label
    symbol, so they are in no trace, session, analytics answer, mark count or orphan count. The rows-reuse stamp leaves
    them out, so a new sample alone publishes a snapshot without a new derive.
  * Capture answer (`GET /systems/{system_id}/capture`, viewer): new `resources: {configured, enabled, scope,
    interval_s, gpu, network}` from the first `[[components]] kind = "resource_metrics"` that is not `enabled = false`
    (`configured`), `polling.enabled == true` (`enabled`), `measurement_scope` (identifier-checked, else null),
    `polling.interval_millis / 1000` when enabled (else null), `gpu.enabled` / `network.enabled` as booleans; all six
    null when `plugins.toml` cannot be read. The `resource_metrics` level row (it existed, from an older guess at a
    `resource_metrics` table inside the observability component, which is no longer read) now follows that component:
    `enabled` = configured and polling on; `state` `active` when the newest resource mark is no older than 3 x interval
    (60 s when the interval is not given), `stale` when older, `idle` when on with none seen, `off` when not on,
    `unknown` when the file cannot be read or the index is off; `observed: {last_ts}`; `detail` unchanged (`{polling,
    interval_ms}`); one extra key `group: "other"` on that row only. The hint `capture.metrics.resource_off` is replaced
    by `relay.resources.off` (when the row is `off`, whatever the observability component says; its message names
    `python3 -I ops/nemo-relay-levels.py resources on`). The ATOF and payload rows keep following the TRAFFIC only (the
    index's newest stored event, which leaves resource marks out), so a sampler writing a mark a minute does not make an
    idle capture look active.
  * `/api/v1/systems/{system_id}/diagnostics` (ADMIN; the role is checked first, so a viewer gets 403 on every system;
    then a cross-site request, `Sec-Fetch-Site: cross-site` or `same-site`, or an `Origin` that is `null` or names
    another host than `Host` (the precheck's non-GET test, `api::cross_site_get`), is 403 `cross_origin` before anything
    runs, because the route starts processes; then Relay only, 404 `not_found` for the others), through the adapter
    port's `relay_diagnostics` (default `NoSuchEndpoint`). Two calls through the adapter's runner (the same `nemo-relay`
    resolution as `plugins validate`: argv, no shell, the runner's environment, which keeps `HOME` and
    `XDG_RUNTIME_DIR`, so the CLI finds the account's private gateway credential under `~/.config/nemo-relay`).
    `urls.relay` must be http(s) to a loopback address or `localhost` without user info (`relay_runtime::loopback_url`,
    the same check as for Prometheus), else the answer is reason `error` and the CLI is not run. Snapshot pages:
    `nemo-relay diagnostics --gateway-url=<urls.relay> --max-response-bytes 1048576`; Relay caps a page at its
    `max_snapshot_bytes` (128 KiB on 0.11.1) and starts it at the OLDEST retained event, so while a page carries a
    `continuation` object the same call is made again with `--query '{"continuation":<that object>}'` (the object
    exactly as received, re-serialized compactly; not sent when that text is over 3,072 bytes or over 4,096 URI-encoded
    bytes with `query=`, the CLI's cap; not sent twice: a continuation that comes back again stops the reading), at most
    4 pages (`DIAG_MAX_PAGES`). Then, when page 1 gave a snapshot, `--memory --max-response-bytes 262144`. 15 s timeout
    each and ONE deadline of 30 s for the whole read (`diag_deadline`; a call past it is not made, a call running at it
    is stopped: page 1 then gives `unreachable`, a later page keeps what was gathered with `truncated`, the memory call
    gives `memory: null`); all the calls share ONE output budget of 2 MiB (each call's cap is what is left; no further
    call below 64 KiB left); every output parsed and mapped on the blocking pool (`relay_runtime::parse_page`,
    `next_query`, `map_pages`). A page after the first that fails ends the reading and keeps what the earlier pages
    gave. The adapter keeps the answer 30 s (a failure 5 s) under a tokio mutex held across the CLI calls: one read at a
    time, waiting callers get its answer. Answer `{available, reason, relay_version, captured_at, elapsed_s, totals:
    {recorded, successes, failures, unspecified, evictions}, last_failure_at, components: [{key, instances, successes,
    failures, occurrences, last_failure_at}], events: [{seq, at, component, code, failure_class, severity, outcome,
    count}], loss: {name: n}, retention: {events_retained, oldest_seq, latest_seq, truncated}, memory: {reserved_bytes,
    events, event_capacity, detail_bytes, detail_capacity_bytes} | null}`. Totals, `lifetime` fields, `captured_at`,
    `relay_version` and `loss` come from page 1; components from every page; events from every page (an event seen
    twice, by sequence, counts once). `retention`: `oldest_seq` / `latest_seq` the smallest / largest of Relay's
    `coverage.retention` figures of the pages read and the gathered sequences, `events_retained` the larger of Relay's
    figure and the number of distinct events gathered, `truncated` = the last page read still says `query_truncated` or
    carries a continuation (also after a failed later page, a loop, a refused continuation or the page limit). The
    continuation object itself (it holds an instance id) is never read into the answer. Counts from Relay's decimal
    strings, non-negative JSON integers or `{value, saturated}` counters (saturated or above 2^53 -> 2^53; anything else
    null). Components grouped by `identity.key` (`[a-z0-9_.-]{1,96}`; others dropped and counted in
    `loss.console_dropped`, as are the instances of groups past the first 64), sums of their lifetime totals, the newest
    `lifetime.last_failure_at`, sorted by failures (desc) then key. Events newest first by `sequence`, the newest 256 of
    all pages (the first 4,096 list entries of each); `component`, `code` (`classification.canonical_code`),
    `failure_class`, `severity`, `outcome` must match the same pattern (else `"other"`; null stays null). Timestamps
    only in the RFC 3339 shape Relay prints and parseable, else null. `relay_version` `N.N.N[-+.suffix]` or null. `loss`
    = the 18 `coverage.loss` names of 0.11.1 (`LOSS_NAMES`) that parse, plus `console_dropped`. NEVER read into the
    answer: `detail`, `correlation`, `origin`, `context`, ownership, instance, process and collector ids, `source` other
    than `relay_version`. `reason` (with it every other field is null or empty, and the memory call is not made):
    `disabled` (no JSON, the CLI's text says "diagnostic inspection unavailable": 0.11.1 prints that, exit 0, when the
    gateway runs without diagnostics), `unreachable` (the same text with "failed to connect" / "connection refused" /
    "timed out", or the call timed out), `unsupported_version` ("unrecognized subcommand": a 0.9.x CLI), `error`
    (anything else: a missing binary, garbage, output cut at the cap, a JSON object without any of `lifetime`,
    `components`, `events`, `coverage`, a non-zero exit). Nothing of the CLI's text is returned.
  Parity: like D-36, D-38, D-40 and D-42, `tests/core_routes_table.rs` lists the route in `RUST_ONLY` (row `"rust_only":
  "D-44"` in `parity/routes.rust.json`), `tests/core_roles.rs` lists it with the admin-only GETs, the corpus has no case
  for it, and `assets/openapi.json` gains its entry by hand in the generated style (checked by
  `tests/relay_runtime.rs::the_route_table_and_openapi_entry_match_the_code`); the four `global.openapi.*` pins in
  `parity/pinned-diffs.json` gain exactly that path. The harness's fake Prometheus now also gets the four fixed queries
  from the Relay poll: `read.relay.metrics` and `reread.relay.metrics` are pinned to exactly those four upstream
  requests (the fake's generic labelled answers map to no Relay key: the quantile takes only a label-less value, so the
  answer is unchanged), and the whole-run sets `global:full`, `global:lifecycle` and `global:probe-broken` to exactly
  the four requests (`parity/run.mjs` now looks up a pin for a `global:<scenario>` case too, so any other extra request
  still fails). Tests: `tests/relay_runtime.rs`.
- **D-45 Nemotron Decision (addendum 9.18, ADR-0022), a system added after the port.** The Python reference has no such
  adapter: `stub:decision` in `parity/allow-diffs.txt`, one more key in the "unknown layout key" error
  (`parity/startup.mjs`), one more entry in the shared aggregates. Three Rust-only routes (`"rust_only": "D-45"`):
  `GET /systems/{id}/decision-log` (viewer), `GET /systems/{id}/decision-evals` (viewer), `POST /systems/{id}/decide`
  (admin); every other system answers 404. `assets/openapi.json` gains their entries by hand, the four
  `global.openapi.*` pins exactly those three paths. `services::audit::summarize_request` gives
  that route an allowlist, so the audit row of a decision holds sizes and labels, never text. Tests: `tests/decision_adapter.rs`.
- **Test-only (workstream B):** in the DCGM `post_apply` restart test the fake upstream answers 503 instead of refusing the
  connection.
- **Moot since A-7 (the private copies are deleted):** workstream B's "alias expansion over 1,000,000 nodes raises
  ConstructorError" (now: the loader shares objects; tree conversion refuses past 1,000,000 values with MemoryError,
  D-12), its tomllib limits (ints beyond i128, nesting past 400: now exact BigInt text and Python's frame budget,
  D-12), "recursive alias as null", the private `safe_dump` folding, and `!!omap` / `!!pairs` (now tuples).
- **Python bugs kept for parity (behaviour reproduced on purpose; fix both sides together after cutover):**
  - Data Designer does not catch KeyError / TypeError raised by YAML constructors (see the minor 500s below).
  - The evaluator does not catch UnicodeDecodeError when reading `suites.yaml`.
  - Data Designer `_export_batches` DATA LOSS: once `records.jsonl` holds `MAX_PREVIEW_RECORDS` (2,000) lines, the
    loop `continue`s before the user-copy step, so every later batch is silently missing from the user's csv /
    jsonl / json copy (parquet batches are still copied). Reproduced in `DataDesignerAdapter::export_batches`.
  - YAML dates: an impossible date (`2026-02-30`) makes PyYAML's constructor raise ValueError, which escapes
    `except yaml.YAMLError`: Guardrails, AIPerf and OpenShell validate answer 500 (workstream B parity cases, equal).
  - Minor uncaught 500s (workstream C goldens, reproduced with Python's class and text): SkillEvaluator reports of stored
    runs with odd run.json values (ValueError "Unknown format code 'f' for object of type 'str'", TypeError
    "sequence item 0: expected str instance, int found" / "can only join an iterable" / "unsupported format string
    passed to dict.__format__" / "can only concatenate str (not "int") to str", AttributeError "'str' object has no
    attribute 'get'" in tier-1 summaries); Evaluator validate / suites and Data Designer providers / aliases /
    show_config on YAML that PyYAML's constructor rejects with a Python exception (`!!int x` ValueError, `!!bool
    maybe` KeyError, `!!timestamp foo` AttributeError "'NoneType' object has no attribute 'groupdict'", month 13
    ValueError, a huge int as float OverflowError, NaN to int ValueError).
- YAML error wording (workstream A's yaml-rust2 copy) is no longer a deviation: the Dynamo adapter uses `services::pyyaml`, the
  exact engine (A-6).

## 14. Risks and open points (owners)

- R-1 Python adapters' exact strings embed `repr()`, `str(float)`, `json.dumps`, `%` formats: use `pyfmt` (all WS).
- R-2 PyYAML 1.1 semantics (bools, timestamps, error texts with marks) have no Rust equivalent; write the resolver and
  pin it with goldens generated from Python (workstream A/B/C, merged later at integration). **Closed** by
  `services::pyyaml` (A-7).
- R-3 `tomllib` is TOML 1.0, the toml crate parses TOML 1.1 (accepts multi-line inline tables, `\e`, optional
  seconds); error messages differ. Validators must reject what tomllib rejects (workstream A switchyard/relay, workstream B openshell).
  **Closed** by `services::pytoml` (A-6).
- R-4 `difflib.get_close_matches` / SequenceMatcher (workstream B dcgm, aiperf) and `shlex.split` (workstream A dynamo) must be
  ported exactly; pin with goldens.
- R-5 `datetime.fromisoformat` / `strptime` / `time.strftime` used for timestamps (workstream A relay/dynamo/switchyard, workstream B
  openshell/dcgm): Python 3.13 accepts more ISO forms than RFC 3339 parsers.
- R-6 Range requests, HEAD on static files and percent-decoding edge cases are covered by the harness corpus, not by
  Python tests.

## 15. Addenda (numbered, additive only)

### A-1 (2026-10-27) Shared YAML and TOML engines: the merge plan (R-2, R-3)

During phase 2 each workstream keeps a PRIVATE YAML/TOML module inside its own files (section 9). After the merges
the integrator folds them into two core modules with a fixed API:

- `services::pyyaml` = PyYAML 6.0.3 `yaml.safe_load` / `yaml.safe_dump` (the backend venv pins 6.0.3, pure-Python
  SafeLoader). API: `PyValue` (None, Bool, Int(i64), BigInt(String), Float, Str, Bytes, Date, DateTime, List,
  Dict(Vec<(PyValue, PyValue)>), Set; Python equality), `safe_load(&str) -> Result<PyValue, YamlError>`,
  `YamlError { problem /* e.problem */, full /* str(e) */, problem_mark: Option<Mark{line, column}> /* 0-based */ }`,
  `DumpOpts { sort_keys, allow_unicode, default_flow_style, width }` with `DumpOpts::SAFE_DUMP` = PyYAML's defaults
  (sort_keys true, allow_unicode false, block style, width 80) and `safe_dump(&PyValue, &DumpOpts) -> String`.
  Users: dynamo (workstream A), aiperf / guardrails / openshell (`safe_dump(sort_keys=False)`) (workstream B), datadesigner /
  evaluator (workstream C). aiperf, guardrails, dynamo and evaluator read `e.problem_mark.line`; others `str(e)` or
  `e.problem`.
- `services::pytoml` = an exact port of CPython 3.13 `Lib/tomllib/_parser.py` (TOML 1.0, not 1.1): `loads(&str) ->
  Result<TomlValue, TomlDecodeError>`, `TomlDecodeError { msg, line, column }` whose `Display` is tomllib's `str(e)`
  (`"<msg> (at line L, column C)"` / `"... (at end of document)"`), `TomlValue` keeping insertion order and the
  date/time/datetime kinds, plus `py_str()` for Python's `str()` of a value. Users: switchyard and relay (workstream A,
  `str(e)` and the line number parsed from it), openshell (workstream B), and core's `capable_models`. When it lands, the
  `toml` crate leaves Cargo.toml (Nemo never writes TOML).

Source of the YAML engine: the exact PyYAML 6.0.3 port of a sibling project (Agent Hub's Rust port:
`hub-core/src/yaml/` + `value.rs`). Its public API already matches (`yaml::load(text, Loader::Safe)`,
`yaml::dump(&PyValue, &DumpOpts)`, `YamlError { problem, full }`); what Nemo adds in its copy is `problem_mark`
(requested from the hub as an addendum so the two copies stay identical). The copy is taken (separate repos, no
shared crate) at a pinned hub commit once its goldens pass, with that commit in the module header. Until then the
engine is the best of the three workstream copies (the one passing the most goldens, fixed until all pass). No
equivalent exists for TOML: the integrator ports tomllib (about 700 lines of Python).

Procedure (at each workstream merge, then once at the end):
1. Collect every workstream's YAML/TOML goldens into `tests/fixtures/pyyaml/` and `tests/fixtures/pytoml/` with their
   generators in `parity/gen/` (Python 3.13 + PyYAML 6.0.3 from `backend/.venv`); add a corpus of the edge cases
   no adapter test pins: YAML 1.1 bools/null/octal/sexagesimal/timestamps, merge keys, anchors, duplicate keys,
   error documents (problem, context, marks); TOML 1.1-only constructs that tomllib REJECTS (multi-line inline
   tables, `\e`, `\xHH`, times without seconds) and one document per tomllib error message.
   `tests/core_pyyaml.rs` and `tests/core_pytoml.rs` replay them all against the shared modules.
2. Point each adapter's private calls at `services::pyyaml` / `services::pytoml` (thin wrappers at first), delete the
   private copies, and keep the adapters' own tests green: they are the behavioural check of the swap.
3. Remove `yaml-rust2` / `toml` from Cargo.toml when nothing references them; `cargo deny check`.
4. The parity harness's config validate/apply cases (every YAML/TOML file of the seeded repo, plus refusals) must stay
   at 0 diffs.

### A-2 (2026-10-27) Phase-2 core changes (integration)

- Startup follows uvicorn's order: the lifespan (user dirs, bootstrap key, secret registration, poller) runs BEFORE
  the bind, so a failed bind (exit 3) leaves the same state. The `uvicorn.error` log lines are reproduced ("Started
  server process [pid]", "Waiting for application startup.", "Application startup complete.", "Uvicorn running on
  http://host:port (Press CTRL+C to quit)", "Shutting down", "Waiting for application shutdown.", "Application
  shutdown complete.", "Finished server process [pid]") and the bind error is uvicorn's exact text.
- After a graceful SIGTERM shutdown the process re-raises SIGTERM (it ends KILLED BY SIGTERM, like uvicorn); SIGINT
  ends with exit 0 (Python suppresses the re-raised KeyboardInterrupt). New dependency: `signal-hook 0.4.5`
  (`emulate_default_handler`: our crate forbids `unsafe`).
- Log timestamps are local time with the numeric offset (`logging.Formatter.formatTime` with `%z`). New dependency:
  `chrono 0.4.45` (clock).
- pydantic-core prints a FLOAT field bound with Rust's `Display` (`ge=300.0` reads "300"); config.rs does the same.
- Pinned by new checks: `node parity/xstate.mjs` (Rust reads a Python-written `console.db` and vice versa, at the
  services level with every table and at the HTTP level with keys/audit/settings, both orders; fixture
  `tests/fixtures/xstate/` from `parity/gen/gen_xstate_fixture.py`), `node parity/launcher.mjs` (open/stop, incl.
  each implementation stopping a console the other started), `node parity/startup.mjs` (26 bad settings + a
  taken port), harness scenarios `lifecycle` and `probe-broken` (background poller and rollups, the capable probe,
  SSE heartbeat / idle timeout / SIGTERM shutdown and the exit status), `tests/core_lifecycle.rs`.
- Harness: `--only <regex>`; whole-run argv / upstream sets are built from the complete logs (calls between cases are
  counted); `check-test-map.mjs` reports `pending WS-` ignores (`--no-pending` fails on any).

### A-3 (2026-10-27) Integration gate (integration, after each workstream merge)

`cargo fmt --check`, clippy `-D warnings`, `cargo test`, `cargo deny check`, `cargo audit`; `node
parity/check-test-map.mjs` (`--no-pending` once every dependency of the remaining ignores has landed);
`node parity/run.mjs --a python --b rust --allow-diff-routes parity/allow-diffs.txt` (the merged
workstream has removed its lines; the aggregate lines go when all ten adapters are ported); `xstate.mjs`,
`launcher.mjs`, `startup.mjs`; the frontend unit tests; `E2E_BACKEND=rust node frontend/e2e/run.mjs` (the merged
systems' pages must render).

### A-4 (2026-10-27) `services::pyyaml` landed; Python float repr and str repr made exact (integration)

- `services::pyyaml` is the Agent Hub's exact PyYAML 6.0.3 port, copied read-only from Agent Hub's Rust port at commit
  a214dd6 (`hub-core/src/yaml/` + `value.rs` + `py/{text,float}.rs`; the commit is in the module
  header). Nemo's changes, all marked "Nemo": module paths; `py::float::repr` delegates to `services::pyfmt::float_repr`;
  entry points `safe_load(&str) -> Result<PyValue, YamlError>` and `safe_dump(&PyValue, &DumpOpts)` with
  `DumpOpts::SAFE_DUMP` (PyYAML defaults) and `DumpOpts::SAFE_DUMP_UNSORTED` (`sort_keys=False`); `pyunicode` is
  crate-visible. `YamlError.problem_mark: Option<Mark>` (0-based `index`/`line`/`column`) is what aiperf, guardrails,
  dynamo and evaluator read as `e.problem_mark.line`. To refresh: copy a newer hub commit, re-apply the "Nemo" edits,
  regenerate the goldens.
- Goldens: `tests/core_pyyaml.rs` replays `tests/fixtures/pyyaml/yaml_{load,dump,random}.json` (2,089 loads, 13,238
  dump checks over 4 option sets, 4,600 random checks), generated by `parity/gen/gen_yaml_golden.py` with the
  backend venv's PyYAML from: every text `yaml.load` and value `yaml.safe_dump` saw in Nemo's pytest suite
  (`yaml_capture.py` -> `yaml_captured.json`), the YAML files under `backend/tests` (the parity harness's fixture copies were the same files; A-9), the
  hub's scalar/string matrix, malformed corpus and nesting cases, and a seeded random batch. `yaml_codec.py` is the
  typed JSON encoding; `gen_unicode_tables.py` regenerates `pyunicode.rs`.
- `pyfmt::float_repr` (CORE fix; workstreams get it on merge): CPython's repr picks the nearest shortest candidate
  with ties to even; Rust's `{:e}` could pick the other on a decimal tie (`-1133092563735992.25` printed `...2.3`, Python
  `...2.2`). Now: shortest digit count from `{:e}`, then the correctly rounded `{:.(n-1)e}` when it round-trips. Pinned
  by `tests/fixtures/pyfmt/float_repr.txt` (9,018 values from `parity/gen/gen_float_repr_golden.py`).
- `pyfmt::str_repr` uses the exact CPython 3.13 `str.isprintable()` table (Unicode 15.1.0) instead of an
  approximation, so `repr()` in messages escapes exactly what Python escapes.
- TOML: no core copy yet. workstream A's `adapters/switchyard/tomllib.rs` (a CPython 3.13 tomllib port) is the candidate for
  `services::pytoml`; it is folded into core at the workstream A merge, with every workstream's TOML goldens replayed.

### A-5 (2026-10-27) The e2e runner is hermetic by default (workstream A addendum 2)

`frontend/e2e/run.mjs` used the caller's PATH and the backend's default URLs, so every run, Python's `make e2e`
included, sent unauthenticated GETs from the status/metrics pollers to the live router :4000, Switchyard :4010, Relay
:4040, Dynamo :8020/:8081, DCGM :9400, Prometheus :9090 and Guardrails :8806, and ran the host's `docker`,
`systemctl` and `nemo-relay` (allowlisted CLIs found on PATH; no keys were passed: the child env is built from
scratch and `NEMO_CONSOLE_NO_USER_ENV=1`). Now, for both backends alike: `NEMO_CONSOLE_URLS` maps every
`DEFAULT_URLS` key to the closed `http://127.0.0.1:9`, PATH is an empty directory (every CLI is "not found"), and the
runner fails before opening a page unless `GET /api/v1/settings` shows every effective URL closed (a new
`DEFAULT_URLS` key cannot slip through). `E2E_LIVE=1` restores the old behaviour for a deliberate live run.

### A-6 (2026-10-27) workstream A merged; its helpers folded into core; parser limits (integration)

- Merged `rust-backend-a` 58fa91e (Switchyard, Relay, Dynamo) with `git merge`, no conflicts.
- Core modules now (fixed; every workstream uses these, not private copies):
  - `services::pytoml` = workstream A's CPython 3.13 tomllib port (was `adapters/switchyard/tomllib.rs`; 162 goldens in
    tests/switchyard_tomllib.rs). API: `loads(&str) -> Result<Table, TomlDecodeError>`, `Table` = `IndexMap<String,
    TomlVal>`, `TomlDecodeError(pub String)` = `str(e)`, `TomlVal::{repr, py_str, as_str, as_table, as_array}`. It
    supersedes A-1's sketch. The core's `capable_models` / `capable_models_text` read it (the `toml` crate is no
    longer used by Nemo's code; it and `yaml-rust2` leave Cargo.toml once workstream B/workstream C have dropped their private
    copies).
  - `services::pyutil` (was `adapters/switchyard/pyutil.rs`): Python `str` helpers, `float(str)`,
    `datetime.fromisoformat`, `PyJson` repr/str/truthiness.
  - `services::shlex` (was `adapters/dynamo/shlex.rs`), `services::gzip` (was `adapters/relay/gzip.rs`).
  - Dynamo's yaml-rust2 copy (`adapters/dynamo/pyyaml.rs`) is deleted: Dynamo reads YAML through `services::pyyaml`
    (`PyValue`). Nemo additions to the engine: `YamlError.exc_class` (`type(exc).__name__`: ScannerError /
    ParserError / ComposerError / ConstructorError / ReaderError, or the escaping Python exception; Dynamo puts it in
    "cannot read the repo compose: <class>"), pinned by a new `class` field in the goldens; `PyValue::truthy`,
    `PyValue::is_map`.
- workstream B / workstream C: replace your private PyYAML and tomllib copies with `services::pyyaml` / `services::pytoml` when you
  next merge `rust-backend` (or the integrator does it at your merge). Keep your goldens: they move to
  tests/fixtures/{pyyaml,pytoml}/ or stay with your adapter tests, replayed against the core modules.
- Parser limits (D-12): `services::pytoml` bounds nesting by Python's frame budget (2 frames per array level, 3 per
  inline table, 992 in all) and parses a document with more than 32 `[`/`{` on a scoped thread with a 16 MiB stack;
  `api::pyjson` bounds nesting at 512 and applies Python's 4,300-digit int limit. Both used to recurse without bound:
  a deeply nested TOML file or JSON body aborted the whole process with a stack overflow. Pinned by
  tests/core_pytoml.rs, the pyjson unit tests and parity cases `sec.body.json-*`.
- Integration tests reach adapter internals through `from_settings` constructors or behaviour through the
  `SystemAdapter` trait (no downcasting; the trait is unchanged).
- Parity allow-list (parity/allow-diffs.txt): per-system routes are no longer allowed wholesale; a
  `stub:<system_id>` line allows only cases whose request path names that system. workstream A's systems have no line, so
  every Switchyard / Relay / Dynamo case must be equal. Each workstream deletes its own `stub:` lines at its merge.

### A-7 (2026-10-28) workstream B and workstream C merged; one YAML engine, one tomllib; cooldown gate (integration)

- Merged `rust-backend-b` 582cfd2 and `rust-backend-c` 16ae36d with `git merge` (only TEST-MAP.md conflicted; it
  is generated: `node backend/tools/gen-test-map.mjs`).
- `services::pyyaml` is ONE engine (fixed API, supersedes A-1/A-4's): loading = workstream C's port
  (`services/pyyaml/load.rs` + the arena object model `services::pyobj`): `safe_load(&str) -> Result<Doc,
  YamlError>`, `compose(&str) -> Result<Composed, YamlError>` (nodes with tags and start marks, for AIPerf's
  `_line_map`), `YamlError::{class, text, problem, context, problem_or_str, problem_mark, is_yaml, full}` (the REAL
  `problem` attribute: `getattr(e, 'problem', e)` is `problem_or_str`). Tree consumers use `safe_load_value` /
  `to_value` (`PyValue`, now with `Tuple`). Dumping = the Agent Hub's exact SafeRepresenter/emitter (`safe_dump`,
  `DumpOpts::SAFE_DUMP*`). The hub's loader half, workstream B's `adapters/aiperf/pyyaml/` and workstream C's private copy are
  deleted. Every golden set passes: the hub corpus (core_pyyaml.rs), workstream B's 76 + 1,000 (aiperf_pyyaml_golden.rs,
  incl. compose key marks, `problem` and dump bytes), workstream C's 2,695 (evaluator_yaml_golden.rs), Dynamo's. Found on the
  way: Unicode decimal digits in `!!int`/`!!float` (`int('١٢٣')`), Python's 4,300-digit int limit, Dynamo's override
  diagnostic now shows the real `problem`. Reported to the Agent Hub: its engine's `YamlError::problem` is the first
  line of `str(e)` (not PyYAML's attribute), it has no tuples for `!!omap`/`!!pairs` and no cycles.
- `services::pytoml` is the one tomllib (workstream B's `adapters/openshell/tomllib.rs` deleted): passes workstream A's 162 and
  workstream B's 67 + 1,500 fuzz goldens (fixed: year 0 is an invalid date). `TomlDecodeError::{class, is_decode}`;
  `TomlVal::get`.
- Shared services folded from the workstreams: `pystr` (workstream B; `pyutil`'s and `pyobj`'s str helpers now delegate to
  it), `plumbing` (workstream B's `aiperf/wsb.rs`), `difflib` (workstream B), `support` and `pyobj` (workstream C), with `pyutil`, `shlex`,
  `gzip` (workstream A, A-6). Adapter-specific helpers stay with their adapter (`datadesigner/files.rs`).
- Security (workstream C's report): the request-body JSON parser was already bounded at A-6; Python answers the 400 KB
  attack body (200,000 nested arrays) with 400 on every route, not 500 (checked against a hermetic Python backend),
  and so does Rust; parity cases `sec.body.json-attack-400k*`. Too-deep bodies write no audit row (as Python).
  Recursive parsers and serializers audited: JSON (bounded 512; `support::json_depth_ok` pre-scan), TOML (frame
  budget + big-stack thread), YAML (iterative composer, depth-guarded construction and traversals, iterative dumper),
  `to_value` (bounded by depth and value count).
- `tests/fixtures/xstate/console.db` is committed (the root `*.db` ignore hid it; `.gitignore` now excepts
  `backend/crates/nemo-console/tests/fixtures/**/*.db`).
- Lead integration tests: `tests/integration_core_deployment_settings.rs`, `tests/integration_core_observe.rs`;
  `DcgmAdapter`, `GuardrailsAdapter`, `OpenShellAdapter` gained `from_settings` like the workstream A adapters (every
  registry `build` is one constructor). TEST-MAP: 936 of 936 mapped, `check-test-map --no-pending` PASS.
- Poller gap (workstream C): in the lifecycle and probe-broken scenarios the whole-run upstream sets are now equal (Relay
  /health and Dynamo /metrics included), with all ten adapters ported.
- Parity: the allow-list holds only `params.dynamo.preview.nan` (D-6). Caveat: `--filter` / `--only` on the
  lifecycle and probe-broken scenarios still compares the WHOLE-RUN upstream set (background tasks call between and
  after cases), so a filtered run can show a `global:<scenario>` diff a full run does not; judge those scenarios on
  full runs.
- Crate cooldown (owner's policy: every crates.io package at least 14 days old; security fixes bypass it, nothing
  else does): `python3 -I backend/tools/crate-age.py` (copied from Engine Console; `--suggest` prints the downgrade),
  exceptions in `backend/tools/crate-age-exceptions.toml` (rustls 0.23.46, rustls-webpki 0.103.16, webpki-root-certs
  1.0.10: RustSec fixes). 21 packages were downgraded. Part of the A-3 gate from now on. `toml` and `yaml-rust2` left
  Cargo.toml (A-1 step 3).


### A-8 (2026-10-28) Cutover: the Python backend leaves the checkout; version 0.4.0 (integration, branch `rust-cutover`)

The plan, and what this branch does (each step is done unless it says otherwise):

1. **Layout.** The Python backend (`backend/src`, `backend/tests`, `pyproject.toml`, `uv.lock`) is removed. The Cargo
   workspace moves from `rust/` to `backend/`, so the e2e gate's `backend/` + `frontend/` tree pair (scripts/
   e2e-gate.sh, .githooks/pre-push) still covers all server code. The parity harness is a development tool, not
   server code: it moves to the top-level `parity/` (`skeleton-allow.txt` becomes `allow-diffs.txt`), with the
   generators that need the Python implementation (`gen_api_golden.py`, `gen_openapi.py`, `gen_xstate_fixture.py`)
   in `parity/gen/`. `crate-age.py`, its exceptions and `gen-test-map.mjs` stay with the workspace in `backend/tools/`.
   PORTING.md and TEST-MAP.md move with it (`backend/`).
2. **The Python reference.** `parity/ref.mjs`: `python@<tag or commit>` extracts that revision's `backend/` with
   `git archive` into `parity/.ref/<rev>/` (gitignored; never a git worktree) and builds its venv once with
   `uv sync --frozen`, offline from the uv cache (`PARITY_UV_ONLINE=1` allows PyPI on a new machine). Plain `python` is
   `DEFAULT_REF` = `aa2f810` (main's last Python commit: 0.3.1 plus two unreleased commits, the code the port was
   checked against). Tag `v0.3.1` is two commits older: parity against it differs on the deployment-name settings and
   the capable-tier probe. **Owner:** tag `aa2f810` (for example `v0.3.2` or `python-final`) and set `DEFAULT_REF` to
   the tag. Every check takes the reference: `run.mjs --a python@<rev>`, `xstate.mjs` / `launcher.mjs` /
   `startup.mjs --python python@<rev>`; both backends run from the same cwd (the fake CLIs record it), and each side's
   own release in `version` fields is normalised to `<version>`. The generators' docstrings run them with the
   reference's venv (`REF=$(node parity/ref.mjs)`); `gen_yaml_golden.py` reproduces the committed goldens from it.
3. **Everything that named the Python backend.** Makefile (`setup` = `cargo build --locked` + hooks; `build`,
   `release`, `run`, `test`, `lint` = rustfmt, `typecheck` = clippy, `deny`, `audit`, `crate-age`, `frontend-test`,
   `e2e` (builds first), `parity`, `all`, `install-desktop` = the release binary); `scripts/e2e-gate.sh` (builds the
   backend before the suite); `.githooks/pre-push` (message); CI `ci.yml` (backend job: the pinned toolchain through the
   runner's rustup, fmt, clippy, test, cargo-deny and cargo-audit installed with `cargo install --locked` at exact
   versions, crate-age; frontend job unchanged; e2e job builds and runs the suite; actions still pinned by commit, no
   new third-party action); `deploy/nemo-console.service` (ExecStart = the release binary); the desktop entry (through
   `make install-desktop`); `frontend/e2e/run.mjs` (Rust only, `E2E_BIN`). Docs: README, OPERATIONS, ARCHITECTURE (a
   0.4.0 mapping note; historical sections keep their Python names), FEATURE-MATRIX (every "verified live" is marked as
   observed with the Python backend; the Rust backend is implemented and parity-checked, not yet run live), THREAT-MODEL
   (file references, supply-chain note), PUBLISHING-CHECKLIST, SECURITY (supported versions), RELEASE-NOTES, CHANGELOG,
   ADR 0016 (new) and ADR 0002 (amended). ADRs written for the Python backend keep their text (records of decisions).
4. **Version 0.4.0** (`backend/Cargo.toml`; the served OpenAPI document; the API golden replays the reference's 0.3.1 as
   the backend's own version). CHANGELOG: "backend rewritten in Rust", the deviations summary, Python failures not
   reproduced, Python bugs kept.
5. **Clean-clone gate** (results below): a literal `git clone` of `rust-cutover` into a temp directory outside this
   repository, `make setup`, every gate of `make all`, parity against the reference, the cross checks.
6. **Not done here (owner / release-verifier):** push, tags (`v0.4.0`; the Python reference tag of step 2), the GitHub
   release, CI on GitHub, and the first run of the Rust binary against the real systems (to turn "parity-checked" into
   "verified live" in FEATURE-MATRIX).

**Clean-clone gate, 2026-10-28 (step 5): PASS.** I cloned `rust-cutover` at d51f7df with a literal `git clone` into a
temp directory outside this repository and ran, with no keys in the environment: `make setup`, then `make all`. That
covers:
- rustfmt and clippy `-D warnings`: clean;
- `cargo test --locked`: 822 passed, 0 failed;
- cargo-deny (advisories, bans, licenses, sources) and cargo-audit (266 crates): ok;
- crate-age: 265 packages, 0 too new, the 3 security exceptions;
- frontend `node --test`: 122 passed;
- browser e2e, hermetic: 13 routes, 46 pages and tabs, no error state; the pass was recorded.

After `make all`, from the same clone:
- `make parity`: the reference was extracted and its venv built offline in the clone; 1,357 cases, 1,356 equal, only
  D-6.
- `xstate.mjs`, `launcher.mjs`, `startup.mjs`: PASS.
- `check-test-map --no-pending`: PASS (936 of 936).
- `check-routes`: PASS (32 routes).
- The harness self-tests: 6 passed.

### A-9 (2026-10-28) Audit fixes before release (integration, branch `rust-cutover`)

An independent pre-release audit returned SHIP-WITH-FIXES; each fix has a test that fails without it.

1. **Roles enforced structurally.** `api::route_guard` checks every route's table role before its handler runs, after
   the JSON body is parsed and in FastAPI's dependency order (`{system_id}` 404, `{file_id}` / `{action}` 404, then
   401 / 403); the handlers keep their own checks. `tests/core_route_guard.rs` sends every route of the table as an
   unauthenticated non-loopback client and as a viewer with a valid `{}` body, and proves the guard on a table whose
   handler has no role check.
2. **CI runs the parity gates** (`parity` job: harness self-tests, test map, route coverage, the differential run
   against `python-final`, xstate, startup, launcher). `docs/RELEASING.md` (named by `rust-toolchain.toml`) written.
3. **Background tasks are panic-contained** (`services::common::contained`, D-29); a panic hook logs panics through
   `redact`; `RecoverLock::lock_recovering` replaces every `Mutex::lock` in the services. `tests/core_panics.rs`.
4. **Transport limits** (`server::serve_connections`, `ServeLimits`, `api::BODY_READ_TIMEOUT_MS`; D-26).
   `tests/core_transport.rs` boots the real listener on an ephemeral port: dispatch, the h11-style rejections, the
   real peer address for loopback trust, idle and slow-header close, the connection cap, a truncated body (400) and a
   slow body (408).
5. **Redaction and the secret scan fail closed** on a regex engine error (backtrack limit): `sub_with` redacts the
   whole chunk, `find_secret` / `key_is_sensitive` count the error as a match.
6. **URL cross-check** with the `url` crate (D-28).
7. **Publication hygiene.** Personal paths, private repository and host names, process wording and lock markers
   removed from docs, comments and generators; DCGM fixtures use `node1..5` and 192.0.2.0/24; the xstate fixture was
   regenerated with the Python reference using fixed, obviously fake keys (`nck_TEST-ONLY-not-a-secret-*`). Product
   defaults that name the original deployment (the Prometheus job names `dcgm-sparks` / `dcgm-aitop100`, the model
   alias `aitop/nemotron-lightning`) are unchanged: they are settings defaults shared with the Python release, and
   changing them is a behaviour change for existing users. Python test ids in `TEST-MAP.md` / `parity/pytest-ids.txt`
   keep their names (they are the frozen reference's ids).
8. **Release plumbing.** The stub adapter, `AdapterError::NotPorted` and the 501 `not_ported` envelope are removed;
   `clap` (declared, never used) left the workspace; sections 1, 2, 12 and 14 corrected; `deploy/nemo-console.service`
   has `MemoryMax` / `TasksMax`; THREAT-MODEL and SECURITY name the Rust files and 0.4.x.
9. **File hardening** (D-27): O_NOFOLLOW and caps in Data Designer and AIPerf reads, containment for the listed static
   files, atomic 0600 writes, `copy2` without following a symlink source; static file bodies are read with `tokio::fs`.
   `tests/core_file_hardening.rs`.
10. **Smaller items.** Header values that are not ASCII are decoded as latin-1, as Starlette does (a non-ASCII `Origin`
    is no longer read as absent; `tests/core_header_latin1.rs`); `check-test-map` accepts a mapped Rust fn only when it
    carries `#[test]` / `#[tokio::test]` (a helper of the same name no longer counts).
11. **Reference tag.** `parity/ref.mjs` defaults to tag `python-final`, which must name aa2f810 (a moved tag is
    refused; without the tag the pinned commit is used).
12. **Found while gating:** the run-id race of D-30 (an intermittent order difference in the full scenario); the
    parity role sweep (36 cases: every guarded route without a key, every admin route as a viewer) runs in the full
    scenario; the harness reads the crate's fixtures, so its duplicate `parity/fixtures/` copy is gone.


**Clean-clone gate for A-9, 2026-10-28: PASS.** A literal `git clone` of `rust-cutover` at 1616fda into a temp
directory outside this repository, no keys in the environment: `make setup`, then `make all`: rustfmt and clippy
`-D warnings` clean; `cargo test --locked` 842 passed, 0 failed; cargo-deny (advisories, bans, licenses, sources) and
cargo-audit (266 crates) ok; crate-age 265 packages, 0 too new, 2 security exceptions; frontend `node --test` 122
passed; browser e2e, hermetic: 13 routes, 46 pages and tabs, no error state (pass recorded). Then, from the same
clone: `make parity` 1,393 cases, 1,392 equal, only D-6 (the reference built offline in the clone, from commit
aa2f810 since the `python-final` tag is not in the clone yet), and the full scenario five more times with no other
difference; `xstate.mjs`, `startup.mjs`, `launcher.mjs` PASS; `check-test-map --no-pending` PASS (936 of 936);
`check-routes` PASS (32 routes); `gen-test-map --check` up to date; harness self-tests 8 passed. A first clean-clone
run (at 3a47eaf) found the D-30 race and a clippy lint in a new test; both are fixed in 0101aaa and 1616fda. Each
A-9 fix was also checked the other way: with the fix reverted, its test fails (route guard, header timeout,
connection cap, truncated body, body timeout, poller containment, poison recovery, latin-1 header, regex fail-closed,
URL cross-check, O_NOFOLLOW, static containment, `copy2`, AIPerf cap, private writes).
