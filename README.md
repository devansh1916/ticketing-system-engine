# High-Concurrency Ticketing Engine

![Node.js](https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-316192?style=for-the-badge&logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-DC382D?style=for-the-badge&logo=redis&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2CA5E0?style=for-the-badge&logo=docker&logoColor=white)
![Artillery](https://img.shields.io/badge/Artillery.io-2A2147?style=for-the-badge&logo=artillery&logoColor=white)

A high-throughput backend API engineered to process event ticket reservations under sudden traffic spikes with a strict guarantee of **zero double-bookings**.

This project documents an iterative systems-engineering journey—starting with database-level pessimistic locking in PostgreSQL, benchmarking its exact breaking point, and re-architecting the booking hot path with **Redis** to eliminate database lock contention.

---

## The Problem & Architectural Evolution

In high-concurrency ticketing, naive application-level checks (`SELECT` then `UPDATE`) fail immediately: if 500 users request a seat at the same millisecond, every thread reads the seat as `AVAILABLE` before the first write commits, causing massive overselling.

### Phase 1: PostgreSQL Row-Level Locking (Baseline)
* **Mechanism:** Wrapped seat selection and reservation in an ACID transaction using `SELECT ... FOR UPDATE SKIP LOCKED`.
* **Result:** 100% concurrency-safe (`0` double-bookings), but hit a hard **~185 RPS ceiling** on local hardware due to connection pool limits, row-lock contention, and synchronous disk I/O (`fsync`).

### Phase 2: Redis Atomic Seat Dispensing (Current)
* **Mechanism:** Moved the "Best Available" booking hot path completely into RAM using a **Redis List** (`event:<id>:seats`):
  1. **Startup Preload:** Available seats are fetched from PostgreSQL in order (`ORDER BY id ASC`) and batch-loaded into Redis via `RPUSH` (in chunks of 5,000).
  2. **Atomic Dispensing:** `/api/book` executes `LPOP`—an $O(1)$ atomic operation processed on Redis's single-threaded event loop, making double-bookings impossible with zero lock contention.
  3. **Temporary Holds:** Claimed seats are stored as hold keys (`hold:<eventId>:<seatId>`) with a native 10-minute TTL (`EX: 600`).
* **Design Trade-off:** A Redis List is optimized for ordered "Best Available" auto-assignment ($O(1)$ pop, minimal memory overhead). For an interactive stadium seat map requiring random access to specific seats, the data structure would pivot to a Redis Set (`SREM`) or per-seat String locks (`SET ... NX EX`).

---

## Benchmarks & Load Testing

All tests were executed using **Artillery** against the containerized stack on local hardware to measure relative architectural gains and pinpoint system bottlenecks.

### 1. Apples-to-Apples Comparison (`load_test.yml` — 7,450 requests, ramping to 250 RPS)

| Metric | Phase 1: PostgreSQL | Phase 2: Redis `LPOP` | Improvement |
| :--- | :--- | :--- | :--- |
| **Success Rate (`200 OK`)** | 7,450 / 7,450 (100%) | 7,450 / 7,450 (100%) | Zero overselling |
| **Aggregate Mean Latency** | 905.6 ms | **67.1 ms** | **13.5x faster** |
| **Aggregate p50 (Median)** | 22.9 ms | **10.1 ms** | **2.3x faster** |
| **Aggregate p99** | 4,676.2 ms | **572.6 ms** | **8.2x faster** |
| **Peak-Load p50** (232 vs. 247 RPS) | 2,143.5 ms | **15.0 ms** | **143x faster** |
| **Peak-Load p99** (232 vs. 247 RPS) | 4,065.2 ms | **133.0 ms** | **30.5x faster** |
| **Post-Test Queue Backlog** | 867 requests (~4.4s) | **0 requests** | **Eliminated** |

### 2. Phase 2 Ceiling Search (`load_test_ceiling.yml` — 50,000 seats, ramping 200 → 1,200 RPS)

Pushing past 250 RPS exposed an important infrastructure bottleneck before the application itself saturated:
* **Host-to-Container Bottleneck (~267 RPS):** Running Artillery from the Windows host against `127.0.0.1:3000` saturated Docker Desktop's Windows-to-WSL2 TCP port-forwarding proxy and exhausted Windows ephemeral ports (`ECONNREFUSED`, `ECONNRESET`, `EADDRINUSE`).
* **Container-to-Container Ceiling (~500–560 RPS):** Moving Artillery into a Docker container on the same internal Linux bridge network eliminated all connection errors:
  * **At 230 RPS:** `3.0 ms` p50 / `48.9 ms` p99 (where Phase 1 collapsed to `>4,000 ms` p99).
  * **At 387 RPS:** `3.0 ms` p50 / `314.2 ms` p99 with `0` failed requests.
  * **True Local Ceiling:** **~500–560 RPS** (~3x Phase 1), bounded by single-core Node.js/Express CPU saturation and shared local VM resources rather than Redis.

*Note: Benchmarks reflect a single Node.js container on shared local hardware. Horizontally scaling API instances behind a load balancer on dedicated Linux nodes scales throughput linearly while Redis preserves global atomicity.*

---

## Getting Started

The entire stack (Node.js API + PostgreSQL + Redis) is containerized with health-checked startup dependencies.

### Prerequisites
* Docker & Docker Compose

### Installation & Execution
1. **Clone the repository:**
   ```bash
   git clone [https://github.com/YourUsername/ticketing-system-engine.git](https://github.com/YourUsername/ticketing-system-engine.git)
   cd ticketing-system-engine

2. **Boot the Architecture:**
   ```bash
   docker compose up -d --build

4. **Reset the Database(if needed):**
   ```bash
   docker compose down -v && docker compose up -d --build

##  API Reference
1. **Request Body:**
   ```JSON
   {
   "userId": 99,
   "eventId": 1
   }

2. **Success Response:**
   ```JSON
   {  
   "message": "Ticket is in cart! (Through Redis)",
   "seat": "Row A, Seat 1",
   "status": "Held",
   "expiresAt": "Sat, 11:26 PM",
   "instructions": "You have 10 minutes to complete payment"
   }

3. **Failure Response:**
   ```JSON
   {
   "error": "Sorry, no seats are currently available!"
   }

### Running the Stress Tests
1. **Standard Benchmark**
   ```bash
   npx artillery run --output test2_redis.json load_test.yml

2. **Ceiling Test**
   ```bash
   docker run --rm --network ticketingsystem_default -v "${PWD}:/scripts" artilleryio/artillery:latest run --output /scripts/test2_linux_ceiling.json /scripts/load_test_ceiling.yml
  


