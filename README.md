# Autonomous Hotel Operations Engine

A Node.js and TypeScript service that operates a 20-room, 4-floor hotel across a simulated operational day (`06:00`–`22:00`) via REST API.

## Features

- **Rate-Limited API Client (`src/api/`):** Central Axios client with a sliding-window rate limiter (`<= 4 req/s`), request timeouts, safe `GET` retries, Zod payload validation, and idempotency safeguards so uncertain `POST` failures (e.g., `504` timeouts on guest replies) are not blindly retried.
- **Event & Booking Reconciliation (`src/services/eventService.ts`, `bookingService.ts`):** Drains paginated `GET /events` streams with persisted cursor state, handles out-of-order events safely, and merges paginated hourly `GET /bookings` reports without overwriting newer event-driven state.
- **Deterministic Room Allocation (`src/services/roomAllocationService.ts`):** Enforces room capacity (`single < double < family`), mandatory floor-1 accessibility for step-free guests, floor/quiet/room preferences parsed from guest comments, and preserves floor-1 and larger rooms when possible.
- **Housekeeping & Maintenance (`src/services/housekeepingService.ts`, `maintenanceService.ts`):** Schedules up to 2 concurrent cleaners (4h SLA) and 1 repair technician (2h SLA), verifies live room state via `GET /rooms` before starting jobs, and prioritizes by SLA urgency.
- **Guest Messaging & Notices (`src/services/guestMessageService.ts`, `noticeService.ts`):** Multi-topic classification with safety/refund escalation rules, automatic maintenance dispatch for room complaints, and plain-English management notice parsing with live CLI/file-based operator controls.

## Project Structure

```text
src/
  config/       # Zod-validated environment config
  api/          # HTTP client, rate limiter, schemas & normalizers
  services/     # Domain services (bookings, allocation, cleaning, repairs, messages, notices, events)
  engine/       # Orchestration loop, sequential scheduler, SLA deadline monitor
  utils/        # Structured JSONL logger (secret-redacting), hotel time helpers, atomic state persistence
  tests/        # Vitest unit and integration tests
  inspectApi.ts # Read-only GET endpoint inspector
  index.ts      # Application entrypoint
```

## Setup

### Requirements
- Node.js `>= 20`
- npm

### Install & Configure

```bash
npm install
cp .env.example .env
```

Set `HOTEL_API_KEY` in `.env` before running against the live API.

### Scripts

```bash
npm run typecheck    # TypeScript check
npm run build        # Compile to dist/
npm test             # Run Vitest suite
npm start            # Run compiled application
npm run dev          # Run directly via tsx
npm run inspect-api  # Read-only check of GET endpoints
```

## Operator Controls

While running, you can intervene manually via the terminal CLI or by writing commands to `data/operator-actions.json`:

- Terminal commands: `status`, `notices`, `ack <noticeId>`, `block <room> [reason]`, `unblock <room>`, `assign <bookingId> <room>`, `clean <room>`, `repair <room>`, `reply <messageId>|<escalate>|<topics>|<text>`
- File queue (`data/operator-actions.json`):
  ```json
  [
    { "action": "block", "room": 405, "reason": "Reserved" },
    { "action": "ack_notice", "notice_id": "N12" }
  ]
  ```
