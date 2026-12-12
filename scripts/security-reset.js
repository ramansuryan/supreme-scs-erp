// Emergency: let a user log in from any computer again and clear a lock-out.
// Usage (on the server, in the app folder):  node scripts/security-reset.js <username>
//        Docker:                              docker compose exec erp node scripts/security-reset.js <username>
require('../src/server');
const db = require('../src/db');
const username = String(process.argv[2] || '').trim().toLowerCase();
const u = username && db.prepare('SELECT id, name FROM users WHERE lower(username) = ?').get(username);
if (!u) { console.error('Usage: node scripts/security-reset.js <username>  (user not found)'); process.exit(1); }
db.prepare("UPDATE users SET device_check = 'OFF', otp_check = 'OFF', failed_logins = 0, locked_until = NULL WHERE id = ?").run(u.id);
db.prepare("INSERT INTO audit_log(user_id, action, entity, entity_id, details) VALUES (NULL, 'SECURITY_RESET', 'users', ?, ?)").run(u.id, JSON.stringify({ by: 'server console', username }));
console.log(`${u.name}: can log in from any computer without a code and is unlocked. Set the device and OTP rules again under Users once you are in.`);
process.exit(0);
