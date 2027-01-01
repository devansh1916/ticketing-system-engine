import express from 'express';
import db from './db.js';
db.pool.query('SELECT NOW()');

const app= express();

app.use(express.json());

app.get('/check',(req,res) => {
    res.json({
        status:'API is running',
        time: new Date()
    })
})
async function preloadSeats(eventId) {
  const listKey = `event:${eventId}:seats`;
  const lockKey = `preload:lock:${eventId}`;

  const acquired = await db.redisClient.set(lockKey, 'locked', {
    NX: true,
    EX: 30, 
  });

  if (!acquired) {
    console.log(`Another replica is already preloading event ${eventId}. Skipping.`);
    return;
  }

  try {
    const { rows } = await db.pool.query(
        `SELECT id, row_letter, seat_number
        FROM seats
        WHERE event_id = $1 AND status = 'AVAILABLE'
        ORDER BY id ASC`,
        [eventId]
    );

    if (rows.length === 0) {
        console.log(`No available seats to preload for event ${eventId}`);
        return;
    }

        await db.redisClient.del(listKey);
        const chunkSize = 5000;
        for (let i = 0; i < rows.length; i += chunkSize) {
            const chunk = rows.slice(i, i + chunkSize).map((seat) => JSON.stringify(seat));
            await db.redisClient.rPush(listKey, chunk);
        }
        console.log(`Preloaded ${rows.length} seats into Redis (${listKey})`);

    } catch (err) {
        await db.redisClient.del(lockKey);
        throw err;
  }
}

await preloadSeats(1);

app.post('/api/book',async (req,res) => {
    const {userID , eventID} =req.body;
    if (!userID || !eventID) {
        return res.status(400).json({ error: 'userID and eventID are required' });
    }
    const listKey = `event:${eventID}:seats`;
    try {
        const rawSeat = await db.redisClient.lPop(listKey);
        if (!rawSeat) {
            return res.status(409).json({ error: 'Sorry, this event is sold out!' });
        }
        const seat = JSON.parse(rawSeat);
        const holdDuration = 10; // minutes
        const expire_time = Date.now() + holdDuration * 60000;

        const holdKey = `hold:${eventID}:${seat.id}`;
        await db.redisClient
      .multi()
      .set(holdKey, JSON.stringify({ userId: String(userID), rawSeat }), { EX: 600 })
      .zAdd(`event:${eventID}:holds`, {
        score: expire_time,
        value: rawSeat, 
      })
      .xAdd(
        'booking_events',
        '*',
        {
          eventId: String(eventID),
          seatId: String(seat.id),
          userId: String(userID),
          status: 'HELD',
          expiresAt: new Date(expire_time).toISOString(),
        },
        {
          TRIM: {
            strategy: 'MAXLEN',
            strategyModifier: '~',
            threshold: 100000,
          },
        }
      )
      .exec();

        return res.json({
            message: 'Ticket is in cart! ',
            seatId: seat.id,
            seat: `Row ${seat.row_letter}, Seat ${seat.seat_number}`,
            status: 'Held',
            expiresAt: new Date(expire_time).toISOString(),
            instructions: `You have ${holdDuration} minutes to complete payment`,
        });

    } catch (error) {
        console.error('Booking error:', error);
        return res.status(500).json({ error: 'Internal server error during booking.' });
  }

})

app.post('/api/confirm', async (req, res) => {
  const { userID, eventID, seatId } = req.body;

  if (!userID || !eventID || !seatId) {
    return res.status(400).json({ error: 'userID, eventID, and seatId are required' });
  }

  try {
    const holdKey = `hold:${eventID}:${seatId}`;
    const holdRaw = await db.redisClient.get(holdKey);

    if (!holdRaw) {
      return res.status(409).json({ error: 'Hold expired or does not exist.' });
    }

    const hold = JSON.parse(holdRaw);
    if (hold.userId !== String(userID)) {
      return res.status(403).json({ error: 'You do not hold this seat.' });
    }

    await db.redisClient
      .multi()
      .del(holdKey)
      .zRem(`event:${eventID}:holds`, hold.rawSeat)
      .xAdd(
        'booking_events',
        '*',
        {
          eventId: String(eventID),
          seatId: String(seatId),
          userId: String(userID),
          status: 'BOOKED',
          expiresAt: '',
        },
        {
          TRIM: {
            strategy: 'MAXLEN',
            strategyModifier: '~',
            threshold: 100000,
          },
        }
      )
      .exec();

    return res.status(200).json({
      message: 'Booking confirmed!',
      seatId,
      status: 'BOOKED',
    });
  } catch (err) {
    console.error('Confirm error:', err);
    return res.status(500).json({ error: 'Internal server error during confirmation.' });
  }
});

const PORT = process.env.API_PORT || 3000;

app.listen(PORT, () => {
    console.log(`Listening on http://localhost:${PORT}`);
});


