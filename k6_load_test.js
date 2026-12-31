import http from 'k6/http';
import { check } from 'k6';

export const options = {
  scenarios: {
    ticket_rush: {
      executor: 'ramping-arrival-rate',
      startRate: 1000,
      timeUnit: '1s',
      preAllocatedVUs: 300,
      maxVUs: 1500,
      stages: [
        { duration: '5s', target: 2000 }, // ~7,500 reqs
        { duration: '7s', target: 3000 }, // ~17,500 reqs
        { duration: '6s', target: 4000 }, // ~21,000 reqs
      ],
    },
  },
};

export default function () {
  const payload = JSON.stringify({
    userID: Math.floor(Math.random() * 100000) + 1,
    eventID: 1,
  });

  const params = {
    headers: { 'Content-Type': 'application/json' },
  };

  const res = http.post('http://nginx:80/api/book', payload, params);

  check(res, {
    'status is 200': (r) => r.status === 200,
  });
}