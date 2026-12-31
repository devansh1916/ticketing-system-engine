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
    const listKey = `event:${eventID}:seats`;
    //const cacheKey = `seat:${eventID}:${userID}`


    //Redis Check
    // try {
    //     const cacheSeat = await db.redisClient.hGetAll(cacheKey)
    //     if(cacheSeat && Object.keys(cacheSeat).length > 0) {
    //         const seat = cacheSeat;
    //         console.log("CACHE HIT!")
    //         return res.json({
    //             message: "Ticket is in cart! (Through Redis)",
    //             seat: cacheSeat,
    //             instructions:`You have ${10} minutes to complete payment`
    //         });
    //     }
    // }
    // catch (e) {
    //     console.log("Unexpected Redis Error",e)
    // }
    try {
        const rawSeat = await db.redisClient.lPop(listKey);
        if (!rawSeat) {
            return res.status(409).json({ error: 'Sorry, this event is sold out!' });
        }
        const seat = JSON.parse(rawSeat);
        const holdDuration = 10; // minutes
        const expire_time = new Date(Date.now() + holdDuration * 60000);

        const holdKey = `hold:${eventID}:${seat.id}`;
        await db.redisClient.set(
            holdKey,
            JSON.stringify({ userID, seatId: seat.id, expiresAt: expire_time.toISOString() }),
            { EX: holdDuration * 60 }
        );
        // await db.redisClient.hSet(cacheKey, {...finalSeat,expire_time : finalSeat.expire_time.toISOString()})
        // await db.redisClient.expire(cacheKey, 600);
        return res.json({
            message: 'Ticket is in cart! (Through Redis)',
            seat: `Row ${seat.row_letter}, Seat ${seat.seat_number}`,
            status: 'Held',
            expiresAt: expire_time.toLocaleString(undefined, {
                weekday: 'short',
                hour: 'numeric',
                minute: '2-digit',
                hour12: true,
            }),
            instructions: `You have ${holdDuration} minutes to complete payment`,
        });

    } catch (error) {
        console.error('Booking error:', error);
        return res.status(500).json({ error: 'Internal server error during booking.' });
  }

})

const PORT = process.env.API_PORT || 3000;

// process.on('SIGINT', async () => {
//     console.log("Stopping server...");

//     await redisClient.quit(); 
    
//     process.exit(0);
// });

// setInterval(async () => {
//     try {
//         const releaseQuery = `
//             UPDATE seats 
//             SET status = 'AVAILABLE', holder_id = NULL, expire_time = NULL 
//             WHERE status = 'HELD' AND expire_time <= NOW()
//             RETURNING id, row_letter, seat_number;
//         `;
        
//         const { rows } = await db.pool.query(releaseQuery);
        
//         if (rows.length > 0) {
//             console.log(` Released ${rows.length} expired seats back to the public pool.`);
//             rows.forEach(seat => console.log(`   - Freed up Row ${seat.row_letter}, Seat ${seat.seat_number}`));
//         }
//     } catch (error) {
//         console.error("Unkown Release Error", error);
//     }
// }, 60000);
app.listen(PORT, () => {
    console.log(`Listening on http://localhost:${PORT}`);
});


