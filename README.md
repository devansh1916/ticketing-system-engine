# High-Concurrency Ticketing Engine

![Node.js](https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-316192?style=for-the-badge&logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-DC382D?style=for-the-badge&logo=redis&logoColor=white)
![Nginx](https://img.shields.io/badge/Nginx-009639?style=for-the-badge&logo=nginx&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2CA5E0?style=for-the-badge&logo=docker&logoColor=white)
![Artillery](https://img.shields.io/badge/Artillery.io-2A2147?style=for-the-badge&logo=artillery&logoColor=white)
![k6](https://img.shields.io/badge/k6-7D64FF?style=for-the-badge&logo=k6&logoColor=white)

A high-throughput backend API engineered to process event ticket reservations under sudden traffic spikes with a strict guarantee of **zero double-bookings** and **durable asynchronous persistence**.

This project documents an iterative systems-engineering journey—starting with database-level pessimistic locking in PostgreSQL, benchmarking its exact breaking point, re-architecting the booking hot path with **Redis**, scaling horizontally across stateless API replicas behind **Nginx**, and adding an asynchronous **Redis Streams** write-behind worker with an automated **ZSET** expired-hold reaper.

---

## The Problem & Architectural Evolution

In high-concurrency ticketing, naive application-level checks (`SELECT` then `UPDATE`) fail immediately: if 500 users request a seat at the same millisecond, every thread reads the seat as `AVAILABLE` before the first write commits, causing massive overselling.

### Phase 1: PostgreSQL Row-Level Locking (Baseline)
* **Mechanism:** Wrapped seat selection and reservation in an ACID transaction using `SELECT ... FOR UPDATE SKIP LOCKED`.
* **Result:** 100% concurrency-safe (`0` double-bookings), but hit a hard **~185 RPS ceiling** on local hardware due to connection pool limits, row-lock contention, and synchronous disk I/O (`fsync`).

### Phase 2: Redis Atomic Seat Dispensing
* **Mechanism:** Moved the "Best Available" booking hot path completely into RAM using a **Redis List** (`event:<id>:seats`):
  1. **Startup Preload:** Available seats are fetched from PostgreSQL in order (`ORDER BY id ASC`) and batch-loaded into Redis via `RPUSH` (in chunks of 5,000).
  2. **Atomic Dispensing:** `/api/book` executes `LPOP`—an $O(1)$ atomic operation processed on Redis's single-threaded event loop, making double-bookings impossible with zero lock contention.
  3. **Temporary Holds:** Claimed seats are stored as hold keys (`hold:<eventId>:<seatId>`) with a native 10-minute TTL (`EX: 600`).
* **Design Trade-off:** A Redis List is optimized for ordered "Best Available" auto-assignment ($O(1)$ pop, minimal memory overhead). For an interactive stadium seat map requiring random access to specific seats, the data structure would pivot to a Redis Set (`SREM`) or per-seat String locks (`SET ... NX EX`).

### Phase 2.5: Horizontal Scaling, Nginx & Distributed Startup Lock
* **Multi-Core Parallelism:** Scaled the stateless Node.js API service to **4 replicas** (`deploy.replicas: 4`) so each container utilizes its own CPU core and event loop.
* **Nginx Reverse Proxy & Load Balancing:** Placed Nginx (`nginx:alpine`) in front of the API cluster with `worker_processes auto;` and persistent upstream connections (`keepalive 64`). Docker's internal DNS resolves `api:3000` to all 4 replica IPs, allowing Nginx to distribute requests round-robin.
* **Distributed Startup Lock:** Implemented an atomic Redis lock (`SET preload:lock:<eventId> 'locked' NX EX 30`) inside `preloadSeats`. When all 4 replicas boot simultaneously, exactly one wins the lock and preloads the 50,000 seats while the other three skip immediately—preventing duplicate or corrupted inventory.

### Phase 3: Durable Async Persistence & Expired-Hold Reaper (Current)
* **Atomic Hot Path (`POST /api/book`):** After `LPOP` claims a seat, the API executes a single Redis `MULTI` batch to set the 10-minute hold key (`SET EX 600`), record the expiration timestamp in a Sorted Set (`ZADD event:<id>:holds`), and append the reservation event to the `booking_events` Redis Stream (`XADD` capped at `MAXLEN ~ 100000`).
* **Checkout Confirmation (`POST /api/confirm`):** Validates hold ownership against `hold:<eventId>:<seatId>`, deletes the hold key, removes the seat from `event:<id>:holds` (`ZREM`) so it cannot be reaped, and emits a `BOOKED` event to `booking_events`.
* **Asynchronous Batch Worker (`src/worker.js`):** Runs in a dedicated container with two independent loops:
  1. **Write-Behind DB Sync:** Uses a duplicated Redis client for blocking `XREADGROUP` consumer group reads (`COUNT 200`, `BLOCK 2000`), persists each batch to PostgreSQL via a single bulk `UPDATE ... FROM UNNEST(...)`, and calls `XACK` only after PostgreSQL commits.
  2. **Expired-Hold Reaper:** Polls `event:<id>:holds` every 5 seconds via `ZRANGEBYSCORE` ($O(\log N + M)$), atomically removes expired holds (`ZREM`), pushes unclaimed seats back to `event:<id>:seats` (`RPUSH`), and resets them to `AVAILABLE` in PostgreSQL.

---

## Benchmarks & Load Testing

All tests were executed against the containerized stack on local hardware to measure relative architectural gains and pinpoint system bottlenecks at each stage.

### 1. Phase 1 vs. Phase 2 (`load_test.yml` — 7,450 requests, ramping to 250 RPS)

| Metric | Phase 1: PostgreSQL | Phase 2: Redis `LPOP` | Improvement |
| :--- | :--- | :--- | :--- |
| **Success Rate (`200 OK`)** | 7,450 / 7,450 (100%) | 7,450 / 7,450 (100%) | Zero overselling |
| **Aggregate Mean Latency** | 905.6 ms | **67.1 ms** | **13.5x faster** |
| **Aggregate p50 (Median)** | 22.9 ms | **10.1 ms** | **2.3x faster** |
| **Aggregate p99** | 4,676.2 ms | **572.6 ms** | **8.2x faster** |
| **Peak-Load p50** (232 vs. 247 RPS) | 2,143.5 ms | **15.0 ms** | **143x faster** |
| **Peak-Load p99** (232 vs. 247 RPS) | 4,065.2 ms | **133.0 ms** | **30.5x faster** |
| **Post-Test Queue Backlog** | 867 requests (~4.4s) | **0 requests** | **Eliminated** |

### 2. Phase 2 Ceiling Search (Single API Replica — 50,000 seats, ramping 200 → 1,200 RPS)
* **Host-to-Container Bottleneck (~267 RPS):** Running Artillery from the Windows host against `127.0.0.1:3000` saturated Docker Desktop's Windows-to-WSL2 TCP port-forwarding proxy and exhausted Windows ephemeral ports (`ECONNREFUSED`, `ECONNRESET`, `EADDRINUSE`).
* **Container-to-Container Ceiling (~500–560 RPS):** Moving Artillery into a Docker container on the same internal Linux bridge network eliminated all connection errors:
  * **At 230 RPS:** `3.0 ms` p50 / `48.9 ms` p99 (where Phase 1 collapsed to `>4,000 ms` p99).
  * **At 387 RPS:** `3.0 ms` p50 / `314.2 ms` p99 with `0` failed requests.
  * **Single-Node Ceiling:** **~500–560 RPS** (~3x Phase 1), bounded by single-core Node.js/Express CPU saturation (`12,855` `ERR_SOCKET_TIMEOUT` failures above 560 RPS).

### 3. Horizontal Scaling, Load-Generator Ceiling & Phase 3 Durability

| Phase | Architecture & Load Generator | Sustained / Peak RPS | Median (p50) | Tail Latency | Bottleneck |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Phase 1** | 1 API + PostgreSQL (`FOR UPDATE`) | ~185 RPS | 2,143.5 ms *(at 232 RPS)* | 4,065.2 ms *(p99)* | DB pool & disk `fsync` |
| **Phase 2** | 1 API + Redis `LPOP` (Artillery) | ~500–560 RPS | 3.0 ms *(at 387 RPS)* | 314.2 ms *(p99)* | Single-core Node.js CPU |
| **Phase 2.5a** | 4 APIs + Nginx + Redis (Artillery) | **~880 RPS** | **19.1 ms** *(agg)* | **115.6 ms *(p99)*** | Artillery (Node.js) CPU |
| **Phase 2.5b** | 4 APIs + Nginx + Redis (k6 — 1.5k cap) | **1,500 RPS** *(0 drops)* | **2.07 ms** | **13.13 ms *(p95)*** | None (healthy headroom) |
| **Phase 2.5c** | 4 APIs + Nginx + Redis (k6 — 4k ramp) | **2,232 avg / ~3,000+ peak** | **15.53 ms** | **221.94 ms *(p95)*** | Host CPU (3,359 dropped) |
| **Phase 3** | **4 APIs + Nginx + Redis Streams + Async Worker (k6 — 4k ramp)** | **2,535.91 avg / ~4,000 peak** | **8.64 ms** | **74.67 ms *(p95)*** | **Host CPU (197 dropped)** |

**Key Takeaways:**
* **Eliminating the Node.js Bottleneck:** On the exact same Artillery script (`44,250` requests), scaling from 1 to 4 replicas dropped failures from `12,855` to **`0`** (`100% 200 OK`), cut aggregate `p50` by **51x** (`982.6 ms` → `19.1 ms`), and cut `p99` by **60x** (`6,976.1 ms` → `115.6 ms`).
* **Identifying the Load-Generator Ceiling:** Artillery's single-threaded Node.js runtime saturated at ~880 RPS (`127.8 ms` client session length vs. `44.3 ms` API response). Switching to **k6** (Go-based) immediately unlocked **1,500 RPS** at **`2.07 ms` median** (`44,737 / 44,738` `200 OK`, using only `62` VUs).
* **Full Durability Without Sacrificing Throughput (>13.5x Phase 1):** Adding the `MULTI` transaction (`SET` + `ZADD` + `XADD`) and background PostgreSQL persistence achieved **2,535.91 avg / ~4,000 peak RPS** across an 18.1-second burst with **100.00% success** (`45,784 / 45,784` `200 OK`, `8.64 ms` median, `74.67 ms` p95).
* **100% Redis / PostgreSQL Parity Verified:** Post-test checks confirmed exact inventory parity across both stores (`4,216` seats remaining in `event:1:seats`, `45,784 HELD` / `4,216 AVAILABLE` in PostgreSQL, and `0` pending messages in `XPENDING booking_events db_workers`).

---

## Getting Started

The entire stack (Nginx + 4 Node.js API replicas + Async Background Worker + PostgreSQL + Redis) is containerized with health-checked startup dependencies.

### Prerequisites
* Docker & Docker Compose

### Installation & Execution
1. **Clone the repository:**
   ```bash
   git clone [https://github.com/YourUsername/ticketing-system-engine.git](https://github.com/YourUsername/ticketing-system-engine.git)
   cd ticketing-system-engine
   ```

2. **Boot the Architecture:**
   ```bash
   docker compose up -d --build
   ```

3. **Reset the Database & Redis (if needed):**
   ```bash
   docker compose down -v && docker compose up -d --build
   ```

---

## API Reference

### 1. Hold a Seat (`POST /api/book`)

**Request Body:**
```json
{
  "userID": 99,
  "eventID": 1
}
```

**Success Response (`200 OK`):**
```json
{
  "message": "Ticket is in cart!",
  "seatId": 1,
  "seat": "Row A, Seat 1",
  "status": "Held",
  "expiresAt": "2027-01-01T19:44:00.434Z",
  "instructions": "You have 10 minutes to complete payment"
}
```

**Failure Response (`409 Conflict` / Sold Out):**
```json
{
  "error": "Sorry, this event is sold out!"
}
```

### 2. Confirm a Reservation (`POST /api/confirm`)

**Request Body:**
```json
{
  "userID": 99,
  "eventID": 1,
  "seatId": 1
}
```

**Success Response (`200 OK`):**
```json
{
  "message": "Booking confirmed!",
  "seatId": 1,
  "status": "BOOKED"
}
```

**Failure Responses:**
* **`403 Forbidden`:** `{"error": "You do not hold this seat."}`
* **`409 Conflict`:** `{"error": "Hold expired or does not exist."}`

---

## Running the Stress Tests

Reset PostgreSQL and Redis between full-scale runs so the startup lock reloads all 50,000 seats cleanly:
```powershell
docker exec -it ticketing_db psql -U postgres -d ticketing -c "UPDATE seats SET status = 'AVAILABLE';"
docker exec -it ticketing_redis redis-cli FLUSHALL
docker compose restart api worker
```

1. **Artillery Ceiling Test (Container-to-Container via Nginx):**
   ```powershell
   docker run --rm --network ticketingsystem_default -v "${PWD}:/scripts" artilleryio/artillery:latest run --output /scripts/test3.json /scripts/load_test_ceiling.yml
   ```

2. **k6 High-Concurrency Durability Test (Container-to-Container via Nginx):**
   ```powershell
   docker run --rm --network ticketingsystem_default -v "${PWD}:/scripts" grafana/k6:latest run /scripts/k6_load_test.js
   ```

3. **Verify Redis & PostgreSQL Parity After the Run:**
   ```powershell
   docker exec -it ticketing_redis redis-cli LLEN event:1:seats
   docker exec -it ticketing_db psql -U postgres -d ticketing -c "SELECT status, COUNT(*) FROM seats GROUP BY status;"
   docker exec -it ticketing_redis redis-cli XPENDING booking_events db_workers
   ```