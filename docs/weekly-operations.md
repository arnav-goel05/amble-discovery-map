# Weekly refresh operations

The weekly pipeline is prepared but not activated. `"enabled": false` in
`data/weekly-refresh-config.json` remains unchanged. Disabled invocations exit
successfully without collecting events, calling providers or modifying restaurants.

Run the complete workflow from the repository root:

```sh
npm run weekly:refresh
```

The wrapper owns `outputs/weekly-refresh/.lock`, follows only valid same-run event
continuations, and refreshes the 15 configured restaurant regions after successful
event completion. It stops on the first intervention, unavailable stage, invalid
continuation or repeated no-progress result. It does not resolve ambiguous venues,
silently restart a run or automatically add `--retry-unavailable`.

Each run writes `outputs/weekly-refresh/runs/<run-id>/status.json` and updates
`outputs/weekly-refresh/latest.json`. Explicit resume updates that same run report
and increments `resumeCount`; new runs have independent identities. Child exceptions
also produce terminal status, so a failed process is not left reported as running.

| Status             | Meaning                                                                          | CLI exit |
| ------------------ | -------------------------------------------------------------------------------- | -------- |
| `disabled`         | No pipeline commands invoked                                                     | 0        |
| `success`          | Both data pipelines completed; local release handoff prepared                    | 0        |
| `stale`            | Completed partial event run preserved the previous snapshot; restaurants skipped | 0        |
| `blocked`          | Intervention/no-progress needs explicit attention; no automatic continuation     | 5        |
| `release_failed`   | Child process, validation or handoff failed; no production release               | 1        |
| `partial`          | Restaurant coverage failed; successful event candidate is not released           | 1        |
| `overlap_rejected` | Another wrapper holds the lock                                                   | 4        |

Defaults are a 30-minute deadline per child, two hours for the entire workflow and
16 MiB of captured output per child. Override the positive integer values in the
optional `execution.commandTimeoutMs`, `execution.workflowTimeoutMs` and
`execution.maxOutputBytes` configuration fields. A timeout/output overflow stops
the child process group on Unix and produces a terminal failure; it never retries.

## Schedule activation

The templates target **Monday 03:15 Asia/Singapore**. The systemd timer allows up
to ten minutes of randomized delay and catches one missed invocation after boot.
The service runs as a dedicated `amble` account, has a two-hour ceiling, kills its
process group on termination and does not restart automatically.

An operator must first provision a dedicated Linux checkout, Node.js 24+, browser
dependencies, required pipeline evidence/assets and any already approved provider
credentials. Replace `/srv/amble` and the npm path with the actual installation,
provision writable private output/log directories and enable the existing config.
Install **either** `deploy/amble-weekly.cron` **or** the service/timer pair; never both.
No scheduler is installed or activated by the code or tests.

Both templates invoke `npm run weekly:refresh -- --scheduled`. If the previous
report is `blocked`, `release_failed` or `partial`, a scheduled invocation stops
without calling a provider. The operator must resolve it explicitly. This avoids
quietly repeating an unresolved failure at the next scheduled wakeup.

## Explicit recovery

Open `latest.json` and its `statusRef`. Inspect the first failed gate or the
intervention in the private stage evidence. Resolve the current evidence/source
problem before using the saved `resumeCommand`:

```sh
npm run weekly:refresh -- --resume <weekly-run-id>
```

Resume is accepted only for a blocked run whose configuration is unchanged. It
continues the same event run or restaurant region, retains completed coverage and
does not repeat successful upstream work. It refuses path traversal and run-ID
changes. A persistent intervention stops again after one attempted command.

If a restaurant source has recovered and an unavailable result must be retried,
the operator may explicitly add `--retry-unavailable` to that resume command.
That flag is rejected without a resume identity and is never added by a scheduler.
Failed runs without a safe resume point require a new explicit run after repair.
Remove a leftover `.lock` only after confirming its recorded PID is no longer alive.
Do not copy prior artifacts or promote an ambiguous venue without current evidence.

## Production handoff

On complete success the wrapper validates the current snapshot's manifest and
artifact hashes, freshness, matching event-run publication identity and successful
POI separation/build/event UI/staged-browser evidence. It then writes a private
`release-handoff.json` beside the status report. Missing or failed evidence blocks
the handoff instead of reporting success.

This is a **validated local candidate**, not a production deployment. The public
Cloudflare Worker embeds event data at build time, so local snapshot activation
does not update amblefinds.com. The handoff explicitly records `not_released`, no
candidate commit SHA, and the prerequisites for the canonical
`.github/workflows/release-production.yml` exact-SHA gate. An owner-authorized
commit/push of `develop` and explicit release instruction are still required.
The weekly wrapper never commits, pushes, dispatches release or deploys.

The local `GET /api/weekly-refresh/status` exposes only domain status and coverage
counts. It never returns paths, commands, evidence or credentials. This endpoint
is not exposed by the current public Cloudflare Worker. Reports remain private,
ignored operator artifacts; no new notification message is sent automatically.

Each actual run also saves a private `cost-report.json` when local monitoring inputs are available. It separates recorded estimates and outstanding reservations from invoice-backed actual charges; missing billing evidence remains unknown. Report-only alerts never change provider admission, existing spending limits, or publication. If reporting fails, `monitoring.status` is `unavailable` and the pipeline outcome is retained. Disabled, overlapping, or scheduled runs stopped before admission do not create a report. See `docs/cost-monitoring.md` for the local report and optional usage imports.
