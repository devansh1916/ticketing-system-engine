DROP TABLE if EXISTS seats;
DROP TABLE if EXISTS events;
DROP TABLE if EXISTS users;

CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE events (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    total_Seats INTEGER NOT NULL,
    date TIMESTAMP NOT NULL
);

CREATE TABLE seats (
    id SERIAL PRIMARY KEY,
    event_id INTEGER References events(id),
    row_letter CHAR(1) NOT NULL,
    seat_number INTEGER NOT NULL,

    status TEXT NOT NULL DEFAULT 'AVAILABLE',
    
    holder_id INTEGER REFERENCES users(id),

    expire_time TIMESTAMP
);

CREATE INDEX idx_seats_status ON seats(event_id,status);

INSERT INTO events(name , total_seats,date)
VALUES ('Concert-Tour',100,NOW()+ INTERVAL '1 month');

INSERT INTO users (email)
SELECT 'user' || i || '@example.com'
FROM generate_series(1, 10000) AS i;


INSERT INTO seats (event_id, row_letter, seat_number)
SELECT 1, CHR(65+((i/10)%26)), (i%10) +1 FROM generate_Series(0,9999) AS i;