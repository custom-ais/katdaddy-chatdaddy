import { normalizePhone } from '../shared/domain.mjs';

const fullName = a => String(a.customerName || '').trim().replace(/\s+/g, ' ').toLowerCase();
const verifiedPhone = a => a.phoneVerified === true ? normalizePhone(a.phone) : null;

// Use the full booking history before selecting dates. A tester can book in
// another month, or return with a new Jobber client ID. A name or a shared
// phone number alone must never remove another customer's job.
export async function reportBookings(store, appointments) {
  const linked = appointments.filter(a => a.source === 'ai_bot' && a.jobber?.accountId && a.jobber.jobId);
  const key = a => 'billing:tester:' + a.id;
  const markers = await store.kvGetMany(linked.map(key));
  if (!markers.size) return appointments;
  const tests = linked.filter(a => {
    const marker = markers.get(key(a));
    return marker?.accountId === a.jobber.accountId && marker.jobId === a.jobber.jobId;
  });
  return appointments.filter(a => a.source !== 'ai_bot' || !tests.some(test => {
    if (test.jobber.accountId !== a.jobber?.accountId) return false;
    if (test.jobber.jobId === a.jobber.jobId) return true;
    const name = fullName(test);
    if (!name || name !== fullName(a)) return false;
    if (test.jobber.clientId && test.jobber.clientId === a.jobber.clientId) return true;
    const phone = verifiedPhone(test);
    return phone !== null && phone === verifiedPhone(a);
  }));
}
