import 'dotenv/config';
import pg from 'pg';
import {createClient} from 'redis';


const redisClient = createClient({
  url: process.env.REDIS_URL || 'redis://localhost:6379',
});

redisClient.on('error', err => console.log("Redis error",err));

await redisClient.connect();
console.log("Redis Connected");

const {Pool} = pg;

const pool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,      
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: process.env.DB_PORT,
});

pool.on('error',(err,client)=> {
    console.log('Unexpected Error',err)
    process.exit(-1);
})

async function CheckConnection() {
    try {
        const res= await pool.query('SELECT NOW()');
        console.log("Connection Succesful");
        console.log(res.rows[0]);
    }
    catch (e) {
        console.log("Connection failed",e.stack);
    }
}

CheckConnection();

export default { 
    pool,
    redisClient,
 };
