# Ultrasound Capture Admission System

> A resident service sitting beside the ultrasound workstation: it listens to RIS orders and
> workstation result messages, decides within a second whether each capture's metadata is
> admissible, and only writes back to PACS after a team lead confirms.

It runs as a long-lived service — inbound HL7 v2 over MLLP, a five-state admission lifecycle, and
a one-screen live board with three swimlanes (technician to fix / lead to review / outbound
write-back). Sonographers see exactly which parameters are missing and what to re-shoot; the lead
confirms or rejects each record with a mandatory reason. The system gates **capture metadata only**:
it never reads image pixels, never suggests a diagnosis, and never signs on anyone's behalf.

## Who It Is For

- **Ultrasound sonographers** — at the moment they press submit, a verdict: admissible or not, which
  items are missing, how to fix each one.
- **Ultrasound team leads** — work through the review queue against the raw parameter matrix and the
  reasoning, then confirm (release to PACS) or reject with a reason.
- **Hospital IT interface engineers** — inbound connections, ACK counters, retry-queue depth, and
  error codes for troubleshooting and handover reconciliation.

## Core Capabilities

- **Verdict at capture time, not at queue time** — the board updates within a second of the result
  message arriving.
- **Actionable missing-item guidance** — not "parameters incomplete" but "re-shoot the inferior liver
  plane, annotate the body-position note, calibrate the scale to depth".
- **Catches cross-field inconsistency** — frequency, depth, gain, and frame rate may each sit in range
  while their combination is not clinically coherent; the gate blocks it and names the fields involved.
- **Semantic check on free-text position notes** — annotations like "visible below the liver" are
  checked against the ordered body part; anything ambiguous is routed to a human.
- **Confirmation is a hard gate** — the outbound PACS client is unreachable from any code path until a
  lead confirms; this is enforced in code, not by convention.
- **Deterministic degradation** — if the model endpoint is unreachable the system falls back to
  per-item missing checks, marks the verdict degraded, and forces human review. It never auto-releases.
- **Every release and rejection is auditable** — who, when, on what reason, replayable per exam number.

## Quick Start

Requires Node.js ≥ 20 and npm.

```bash
npm install
cp .env.example .env     # fill in FHIR_BASE_URL, FHIR_CLIENT_ID / FHIR_CLIENT_SECRET,
                         # FHIR_STATUS_DOMAIN; all credentials are read from the environment only
npm start                # resident service: MLLP listener + HTTP/WebSocket board
```

Then open **http://127.0.0.1:8080/board** — the first screen is the three-swimlane live queue with
per-record confirm / reject actions.

```bash
npm test                 # test suite
npm run build            # TypeScript compile
npm run bench:gate       # rule-vs-model comparison report
npm run scale:accept     # batch admission acceptance over real message shapes
```

## Repository Layout

```
src/
  server.ts        resident entrypoint: MLLP listener + HTTP API + WebSocket
  config.ts        environment loading and validation (credential slots)
  inbound/         MLLP framing, per-connection encoding negotiation, HL7 v2 parsing, ACK
  domain/          capture record, three-key binding, idempotency key, five-state lifecycle
  gate/            admission engine: rule gates, cross-field rule table, model gateway, degradation
  outbound/        FHIR R4 client, OAuth2 token handling, write-back retry queue
  web/             REST API, handover export, WebSocket hub, server-rendered board
  audit/  db/  view/   audit trail, SQLite schema, board view models
tests/             unit, end-to-end, and robustness suites
scripts/           baseline export, handover export, comparison and scale-acceptance benchmarks
docs/              concepts/, screenshots/, examples, benchmark reports
baselines/         rule baseline tolerance table
```

---

Full documentation, including configuration tables, API endpoints, error and degradation codes, and
acceptance checks, see **README.md** (Chinese).

---

## Follow Us

Scan the QR code to follow our official account for updates and community access:

![Follow Us](qrcode.jpg)