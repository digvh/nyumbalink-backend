import { io } from 'socket.io-client';

const SERVER = 'http://localhost:5000';
const OWNER_TOKEN = process.argv[2];
const GUEST_TOKEN = process.argv[3];
const GUEST_ID = process.argv[4];

if (!OWNER_TOKEN || !GUEST_TOKEN || !GUEST_ID) {
  console.error('Usage: node socket-test.mjs <OWNER_TOKEN> <GUEST_TOKEN> <GUEST_ID>');
  process.exit(1);
}

// Owner connects
const owner = io(SERVER, { auth: { token: OWNER_TOKEN } });
owner.on('connect', () => console.log('✅ Owner socket connected:', owner.id));
owner.on('connect_error', (e) => console.error('❌ Owner connect_error:', e.message));
owner.on('presence:update', (p) => console.log('👤 presence:', p));
owner.on('message:new', (m) => console.log('📨 Owner got message:new:', m.content));

// Guest connects
const guest = io(SERVER, { auth: { token: GUEST_TOKEN } });
guest.on('connect', () => console.log('✅ Guest socket connected:', guest.id));
guest.on('connect_error', (e) => console.error('❌ Guest connect_error:', e.message));
guest.on('message:new', (m) => console.log('📨 Guest got message:new:', m.content));

// Send a message via REST after both connect
setTimeout(async () => {
  console.log('--- Sending REST message owner → guest ---');
  const res = await fetch(`${SERVER}/api/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${OWNER_TOKEN}`,
    },
    body: JSON.stringify({ receiverId: GUEST_ID, content: 'Realtime test message!' }),
  });
  const json = await res.json();
  console.log('REST result:', json.success);
}, 1500);

// Keep open for 6 seconds then exit
setTimeout(() => {
  owner.close();
  guest.close();
  console.log('Done.');
  process.exit(0);
}, 6000);