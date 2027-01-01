import db from './db.js';

const { pool, redisClient } = db;


const STREAM_KEY = 'booking_events';
const GROUP_NAME = 'db_workers';
const CONSUMER_NAME = `worker-${process.pid}`;
const EVENT_ID = 1;

const streamClient = redisClient.duplicate();
streamClient.on('error', (err) => console.error('Worker Stream Redis Error:', err));

async function ensureConsumerGroup() {
  try {
    await streamClient.xGroupCreate(STREAM_KEY, GROUP_NAME, '0', {
      MKSTREAM: true,
    });
    console.log(`Created consumer group: ${GROUP_NAME}`);
  } catch (err) {
    if (err.message.includes('BUSYGROUP')) {
      console.log(`Consumer group ${GROUP_NAME} already exists.`);
    } else {
      throw err;
    }
  }
}

async function processBookingEvents() {
  while (true) {
    try {
      const response = await streamClient.xReadGroup(
        GROUP_NAME,
        CONSUMER_NAME,
        [{ key: STREAM_KEY, id: '>' }],
        { COUNT: 200, BLOCK: 2000 }
      );

      if (!response) continue;

      const messages = response[0].messages;
      if (messages.length === 0) continue;

      const seatIds = [];
      const statuses = [];
      const messageIds = [];

      for (const msg of messages) {
        messageIds.push(msg.id);
        seatIds.push(Number(msg.message.seatId));
        statuses.push(msg.message.status);
      }

      await pool.query(
        `UPDATE seats AS s
         SET status = v.status
         FROM (
           SELECT UNNEST($1::int[]) AS id, UNNEST($2::text[]) AS status
         ) AS v
         WHERE s.id = v.id`,
        [seatIds, statuses]
      );

      await streamClient.xAck(STREAM_KEY, GROUP_NAME, messageIds);
      console.log(`Synced & XACKed ${messageIds.length} booking events to Postgres.`);
    } catch (err) {
      console.error('Stream worker error:', err);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

async function reapExpiredHolds() {
  try {
    const now = Date.now();
    const expiredSeats = await redisClient.zRangeByScore(
      `event:${EVENT_ID}:holds`,
      '-inf',
      now
    );

    if (expiredSeats.length === 0) return;

    const reclaimedSeatIds = [];

    for (const seatData of expiredSeats) {
      const removed = await redisClient.zRem(`event:${EVENT_ID}:holds`, seatData);
      if (removed === 1) {
        await redisClient.rPush(`event:${EVENT_ID}:seats`, seatData);
        const seat = JSON.parse(seatData);
        reclaimedSeatIds.push(Number(seat.id));
      }
    }

    if (reclaimedSeatIds.length > 0) {
      await pool.query(
        `UPDATE seats SET status = 'AVAILABLE' WHERE id = ANY($1::int[]) AND status = 'HELD'`,
        [reclaimedSeatIds]
      );
      console.log(`Reaped ${reclaimedSeatIds.length} expired holds back to pool.`);
    }
  } catch (err) {
    console.error('Reaper error:', err);
  }
}

async function start() {
  await streamClient.connect();
  console.log('Worker stream client connected to Redis.');

  await ensureConsumerGroup();


  setInterval(reapExpiredHolds, 5000);


  await processBookingEvents();
}

start().catch((err) => {
  console.error('Worker fatal error:', err);
  process.exit(1);
});