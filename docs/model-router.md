# Model router

The router is optional and defaults off. Its configuration is the `router` settings block (`PUT /orchestrator/api/settings/router`); `modelRouter` is the settings response's explanation/catalog field. Enabling it attaches selection to plugin-owned sessions before prompt assembly and applies the same executable provider/model to the actual request. A manually chosen route stays manual. Disabling routing preserves the native request and performs no catalog read.

Profiles separate the upstream `provider` from the executable `route`. The Muze example uses `provider: "muze"`, `route: "magpie-responses"`, and `transport: "responses"`. The exact model ID retains its `muze/` prefix. No `muze -> magpie` alias is needed. Muze chat was observed returning HTTP 403 / Cloudflare 1010 and must not be selected as chat. Explicit task transport is a hard gate in both directions; omitted transport imposes no caller constraint. Legacy profiles inherit transport from their executable adapter. A contradictory profile transport and adapter is ineligible.

Catalog authority is `config` when reading the host's configured model list; this cannot detect upstream delisting. Configure `catalogUrl` for a read-only complete `/v1/models` endpoint to get `live` authority. Live rows are intersected by exact ID with registered host routes. A failed provider, incomplete response (`has_more`, `hasMore`, or `complete: false`), or failed refresh cannot authorize a stale model. Catalog snapshots have a 20-second TTL; an explicit refresh observes delisting immediately.

The pure selector merges stage, subtask, then task overrides. Eligibility checks transport, catalog, required input/output modalities, context, reasoning depth, structured output, multistep, latency and cost before scoring. Null capabilities remain unknown. A required capability with unknown evidence excludes the profile. Advertised effort names establish support only; their order never establishes reasoning quality. An explicit effort ranking is required before strongest/weakest selection is meaningful.

## Switching an existing conversation

Call `orchestrator_model_route` with `{"session_id":"self","model":{"provider":"<provider>","model":"<exact ID>"}}`. Replace `self` with an owned worker's session ID to switch that worker. Read `models` and `models/<provider>` for executable IDs. This works with automatic routing off. A successful `selected` + `effective: "next_request"` applies at the next prompt assembly; it does not cancel a request already assembled, wake a worker, create a replacement, or change defaults.

`routing` and optional `task` are for automatic scoring only. Never put a model ID in `task` to pin it. With auto enabled, `routing: {}` releases the manual choice. With auto disabled the tool returns `refused` and `effective: "unchanged"` without releasing it. To change the default for **future** workers on explicit request, read `settings/executor` and pass its revision and complete edited value to `orchestrator_settings_save`. A single JSON-encoded object is accepted and undergoes the same checks as an object.

## Feature → profile → selection rules

| Task evidence | Exact-profile requirement | Decision and explanation |
| --- | --- | --- |
| Explicit transport or phase transport | Executable route agrees with `chat` / `responses` / `anthropic` | Incompatible transport is excluded before scoring |
| Media blocks or task input modalities | Every required input modality is advertised | Missing or unknown input support is excluded |
| Output modality / JSON, code, report shape | Output modalities and output-shape allowlist | Unsupported shape is excluded; empty allowlist stays empty |
| Estimated or explicit context tokens | Known context window at least the requirement | Too small or unknown context is excluded |
| Single-step / planning / long-chain | Explicit reasoning depth, multistep and structured evidence | Required unknown capability is excluded; effort names do not certify quality |
| Hard latency or price ceiling | Known p50 / input-price multiplier within limit | Unknown measurement cannot satisfy a hard ceiling |
| Slider 0–100 plus scene weights | Eligible profile's quality, speed, cost, reliability and context fit | Weighted final 0–100 score, with each contribution and exclusions retained |
| Recent request outcomes | Exact vendor/model, scene, transport and context-band feedback | 429/503/empty-body failures lower matching scores; cancellations are ignored |

| Scene | Minimum reasoning | Minimum context | Multistep / structured | Preference weights: quality / speed / cost / reliability / context |
| --- | ---: | ---: | --- | --- |
| general | 1 | task estimate | no / no | .50 / .18 / .15 / .12 / .05 |
| ctf | 2 | 32768 | yes / no | .30 / .32 / .05 / .20 / .13 |
| forensics | 2 | 65536 | yes / yes | .33 / .07 / .08 / .32 / .20 |
| multimodal | 1 | task estimate | no / no | .40 / .15 / .10 / .15 / .20; required input media is still a hard gate |

Add a model by adding one exact-ID profile to `profiles`, using only catalog/measurement evidence and `null` for unknowns. Add a scenario by adding a named `scenes` record with weights and minimums; no code changes are needed. The settings page's advanced editor accepts the complete configuration, while stage/subtask controls reuse the same slider. Precedence is global → stage → subtask → task. Use the existing worker-create `routing` argument or `orchestrator_model_route` for a task/phase override; no request is sent merely to preview a score.

## Ten Muze profiles

[The example](../examples/model-router-muze.json) contains ten distinct exact directory IDs from the original sanitized catalog captured 2026-12-14. Nine advertise input text/image/pdf and context 922000; `gpt-6.3-astra` additionally advertises audio. `codex-auto-review` has unknown input modalities/context and no advertised efforts. Text output is supported by the user's nonempty-response observations; other output modalities remain unknown. Reasoning quality, multistep and structured reliability remain null for all ten. Therefore the conservative example cannot select a winner for a task requiring verified reasoning depth until that evidence is supplied.

| Exact model ID | User-supplied small-request p50 ms | Input-price multiplier |
| --- | ---: | ---: |
| muze/gpt-6.1-sol | 4011 | 2 |
| muze/gpt-5.6-sol | 3079 | 5 |
| muze/gpt-5.6-luna | 2404 | 0.2 |
| muze/gpt-6.1-terra | 5771 | 1 |
| muze/gpt-6-luna | 6383 | 0.1 |
| muze/codex-auto-review | 7307 | 0.2 |
| muze/gpt-6-astra | 7211 | 10 |
| muze/gpt-6.2-sol | 6780 | 2 |
| muze/gpt-6.2-astra | 5747 | 8 |
| muze/gpt-6.3-astra | 3181 | 8 |

These latency values are user-supplied measurements, not measurements made by this implementation. HTTP 200 with a nonempty response was observed 20/20 times total across the ten models; this does not establish a per-model success rate. `successRate` remains null. Raw prompt/completion/cache prices are retained unchanged in `rawPricing`. The multiplier baseline is 1 USD per million input tokens: `priceMultiplier = rawPricing.prompt * 1000000 / 1`. Completion prices are not mixed with input prices.

## Four scenes and evidence limits

Every preview returns all ten candidates and their exclusion reasons. General text work has known p50 and input price evidence but unverified reasoning quality, so there is no certified quality ranking. CTF requires multistep and deeper reasoning; both are unverified for all ten. Forensics adds structured reliability and larger context: nine meet the advertised context, but quality/structured/multistep evidence remains missing. Multimodal tasks can use the input claims to distinguish audio support (only 6.3-astra advertised it), but cannot infer visual reasoning quality. Codex input/context remain unknown in every scene. Do not replace these exclusions with model-name-based rankings.

## Hooks, feedback and verification

The assembly hook supplies the chosen executable route to downstream prompt assembly. The request hook removes inherited effort when the selected model has no advertised effort. Durable overrides survive service recreation. Only requests owned by the router contribute route/scene/feature-bucket feedback; manual sessions and cancellation are excluded. Feature buckets separate transport and context bands. Feedback events are deduplicated, and latency feedback uses median observations.

Backend regression tests cover assembly/request consistency, disabled and manual no-op behavior, disabling between assembly and request, real request failure attribution, replay deduplication, transport incompatibility, incomplete/failed catalog rejection, delisting refresh, nullable capabilities and exact ten-profile evidence. The six regressions from commit 16fc809 remain included. Run `pnpm typecheck` and the targeted `tests/model-router*.spec.ts` files; the UI test is a separate integration responsibility.
