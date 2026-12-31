// Google Sheet tracker for SwiftDrop. The Aethex agent talks to this script.
//
// The ?action= in the URL says what to do:
//   prep    = before the call, get the rider's info
//   book    = during the call, save an inspection
//   outcome = during the call, save how it went
//   webhook = after the call, Aethex sends the report
//
// Apps Script can't read headers, so can't check Aethex's signature here.
// Using a secret key in the URL instead.
const TZ = 'Africa/Lagos';
const SESSIONS = { 1: ['10:00', '10 AM'], 3: ['14:00', '2 PM'], 5: ['11:00', '11 AM'] }; // 1 = Mon, 3 = Wed, 5 = Fri

const TABS = {
  Riders: ['rider_id', 'name', 'phone', 'registration_status', 'nin_uploaded', 'licence_uploaded',
    'status', 'priority', 'next_step', 'inspection_date', 'inspection_time', 'blocker', 'open_questions',
    'callback_time', 'call_language', 'last_summary', 'last_call_at', 'call_count'],
  Calls: ['started_at', 'ended_at', 'rider_id', 'outcome', 'summary', 'duration_seconds',
    'call_id', 'conversation_id', 'transcript'],
  Settings: ['setting', 'value'],
  Raw: ['received_at', 'action', 'body'],
};

// what the ops team sees for each outcome: [status, priority, next step]
const OUTCOMES = {
  inspection_booked: ['Inspection booked', 'Low', 'Expect rider at inspection'],
  registration_pending: ['Registration pending', 'Medium', 'Check app progress and follow up'],
  callback_requested: ['Callback requested', 'Medium', 'Call the rider back'],
  already_registered: ['Says already registered', 'Medium', 'Verify the account and update records'],
  not_interested: ['Not interested', 'Low', 'Close; no more calls'],
  account_help: ['Needs account help', 'High', 'Support to contact the rider'],
  urgent_escalation: ['URGENT', 'Urgent', 'Call the rider now'],
  do_not_call: ['Do not call', 'Low', 'Remove from call lists'],
  wrong_person: ['Wrong number', 'Medium', 'Find the correct phone number'],
};

// backup in case the agent forgets to log an accident (this happened in testing)
const URGENT_WORDS = /\b(accident|bleeding|injur(y|ed)|crash(ed)?|ambulance|hospital|unconscious)\b/i;

// Only run this once! Makes the tabs, the fake riders and the secret key.
function setup() {
  const ss = SpreadsheetApp.getActive();
  Object.keys(TABS).forEach(name => {
    if (ss.getSheetByName(name)) return;
    const s = ss.insertSheet(name);
    s.getRange(1, 1, s.getMaxRows(), TABS[name].length).setNumberFormat('@'); // keep everything as text
    s.appendRow(TABS[name]);
    s.setFrozenRows(1);
    if (name === 'Riders') {
      append('Riders', { rider_id: 'R001', name: 'Tunde Bakare', phone: '+2340000000001', registration_status: 'Started', nin_uploaded: 'yes', licence_uploaded: 'yes' });
      append('Riders', { rider_id: 'R002', name: 'Blessing Okafor', phone: '+2340000000002', registration_status: 'Started', nin_uploaded: 'no', licence_uploaded: 'no' });
      append('Riders', { rider_id: 'R003', name: 'Emeka Nwosu', phone: '+2340000000003', registration_status: 'Started', nin_uploaded: 'yes', licence_uploaded: 'no' });
      append('Riders', { rider_id: 'R004', name: 'Sani Musa', phone: '+2340000000004', registration_status: 'Started', nin_uploaded: 'no', licence_uploaded: 'yes' });
    }
    if (name === 'Settings') {
      append('Settings', { setting: 'session_capacity', value: '' });          // empty = no limit
      append('Settings', { setting: 'closed_dates', value: '2027-01-01' });    // separate dates with commas
    }
  });
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('KEY')) props.setProperty('KEY', Utilities.getUuid());
  console.log('SHEET_KEY=' + props.getProperty('KEY'));
}

function doPost(e) {
  const p = (e && e.parameter) || {};
  const key = PropertiesService.getScriptProperties().getProperty('KEY');
  if (!key || p.key !== key) return json({ ok: false, error: 'unauthorized' });
  const handler = { prep, book: bookInspection, outcome: logOutcome, webhook: callEnded }[p.action];
  if (!handler) return json({ ok: false, error: 'unknown action' });

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(6000); // Aethex only waits 9 seconds, so don't wait too long here
    const raw = (e.postData && e.postData.contents) || '{}';
    append('Raw', { received_at: now(), action: p.action, body: raw });
    const body = JSON.parse(raw);
    // wasn't sure if the tool data comes nested or not, so this handles both
    const args = body.arguments || body.args || body.parameters || {};
    return json(handler(Object.assign({}, body, typeof args === 'string' ? JSON.parse(args) : args)));
  } catch (err) {
    console.error(err);
    return json({ ok: false, error: 'The tracker could not save this. The team will confirm.' });
  } finally {
    lock.releaseLock();
  }
}

// ---- main functions ----

function prep(b) {
  const rider = findRider(b.rider_id);
  if (!rider) return { ok: false, error: 'rider not found' };
  if (rider.status === 'Do not call') return { ok: false, error: 'rider asked not to be called' };
  // I only test one call at a time, so close any old calls still open
  rows('Calls').filter(c => !c.ended_at).forEach(c => update('Calls', c, { ended_at: now(), outcome: c.outcome || 'abandoned' }));
  append('Calls', { started_at: now(), rider_id: rider.rider_id });
  const missing = missingDocs(rider);
  return {
    ok: true,
    variables: {
      today: Utilities.formatDate(new Date(), TZ, 'EEEE d MMMM yyyy'),
      rider_id: rider.rider_id,
      first_name: rider.name.split(' ')[0],
      registration_status: rider.registration_status,
      missing_documents: missing.length ? missing.join(' and ') : 'none',
      session_options: openSessions().map(s => `${s.label} (${s.date})`).join('; ') || 'none available',
    },
  };
}

function bookInspection(b) {
  const rider = findRider(b.rider_id);
  if (!rider) return { ok: false, error: 'rider not found' };
  const open = openSessions(rider.rider_id);
  const session = open.find(s => s.date === b.session_date);
  if (!session) return { ok: false, error: 'That session is not available.', available: open };
  update('Riders', rider, { inspection_date: session.date, inspection_time: session.time, status: 'Inspection booked' });
  const call = openCall(b, rider.rider_id);
  update('Calls', call, ids(b));
  return { ok: true, booked: session.label, place: 'SwiftDrop Yaba office, near Herbert Macaulay Way' };
}

function logOutcome(b) {
  const rider = findRider(b.rider_id);
  if (!rider) return { ok: false, error: 'rider not found' };
  const rule = OUTCOMES[b.outcome];
  if (!rule) return { ok: false, error: 'unknown outcome' };
  if (b.outcome === 'inspection_booked' && !rider.inspection_date) {
    return { ok: false, error: 'No booking is saved. Call book_inspection first.' };
  }
  const known = v => v === 'yes' || v === 'no';
  const change = { status: rule[0], priority: rule[1], next_step: rule[2], last_summary: b.summary || '' };
  if (known(b.nin_uploaded)) change.nin_uploaded = b.nin_uploaded;
  if (known(b.licence_uploaded)) change.licence_uploaded = b.licence_uploaded;
  ['blocker', 'open_questions', 'callback_time', 'call_language'].forEach(k => { if (b[k]) change[k] = b[k]; });

  const missing = missingDocs(Object.assign({}, rider, change));
  if (missing.length && ['inspection_booked', 'registration_pending'].includes(b.outcome)) {
    change.next_step += `; chase ${missing.join(' and ')}`;
    if (b.outcome === 'inspection_booked') change.priority = 'Medium';
  }
  if (b.open_questions) change.next_step += '; answer open questions';
  if (['not_interested', 'do_not_call'].includes(b.outcome)) {
    change.inspection_date = ''; // give the slot back
    change.inspection_time = '';
  }
  update('Riders', rider, change);
  update('Calls', openCall(b, rider.rider_id), Object.assign(ids(b), { outcome: b.outcome, summary: b.summary || '' }));
  return { ok: true };
}

// Runs after every call, so we still get a record if the rider hangs up.
function callEnded(b) {
  if (b.event && b.event !== 'call.ended') return { ok: true, ignored: b.event };
  const riderId = b.metadata && b.metadata.rider_id;
  const match = matchCall(b);
  if (match && match.ended_at) return { ok: true, duplicate: true }; // already saved this one
  const call = match || openCall(b, riderId);
  const transcript = b.transcript_text || JSON.stringify(b.transcript || '');
  update('Calls', call, Object.assign(ids(b), {
    ended_at: b.ended_at || now(),
    duration_seconds: b.duration_seconds || '',
    transcript,
    outcome: call.outcome || 'needs_review',
  }));
  const rider = findRider(call.rider_id);
  if (!rider) return { ok: true, rider: 'unmatched' };
  const change = { last_call_at: b.ended_at || now(), call_count: Number(rider.call_count || 0) + 1 };
  if (call.outcome === 'needs_review' && URGENT_WORDS.test(transcript)) {
    Object.assign(change, { status: 'URGENT', priority: 'Urgent', next_step: 'Possible accident, no outcome logged; call the rider now' });
  } else if (call.outcome === 'needs_review') {
    Object.assign(change, { status: 'Needs review', priority: 'Medium', next_step: 'No outcome logged; read the transcript and call back' });
  }
  update('Riders', rider, change);
  return { ok: true };
}

// ---- helper functions ----

// Gets sessions in the next 7 days, skipping ones that are closed or full.
function openSessions(exceptRider) {
  const settings = {};
  rows('Settings').forEach(r => { settings[r.setting] = r.value; });
  const closed = settings.closed_dates ? settings.closed_dates.split(',').map(s => s.trim()) : [];
  const capacity = Number(settings.session_capacity) || Infinity;
  const booked = rows('Riders').filter(r => r.rider_id !== exceptRider).map(r => r.inspection_date);
  const current = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm');
  const out = [];
  for (let i = 0; i <= 7; i++) {
    const day = new Date(Date.now() + i * 86400000);
    const session = SESSIONS[Utilities.formatDate(day, TZ, 'u')]; // 'u' gives the day number, Monday is 1
    if (!session) continue;
    const date = Utilities.formatDate(day, TZ, 'yyyy-MM-dd');
    if (`${date} ${session[0]}` <= current || closed.includes(date)) continue;
    if (booked.filter(d => d === date).length >= capacity) continue;
    out.push({ date, time: session[1], label: `${Utilities.formatDate(day, TZ, 'EEEE d MMMM')} at ${session[1]}` });
  }
  return out;
}

function missingDocs(r) {
  return [r.nin_uploaded === 'yes' ? '' : 'NIN slip', r.licence_uploaded === 'yes' ? '' : 'driving licence'].filter(Boolean);
}

function ids(b) {
  const out = {};
  if (b.call_id) out.call_id = b.call_id;
  if (b.conversation_id) out.conversation_id = b.conversation_id;
  return out;
}

function matchCall(b) {
  return rows('Calls').reverse().find(c => (b.call_id && c.call_id === b.call_id) ||
    (b.conversation_id && c.conversation_id === b.conversation_id));
}

// Finds the row for this call. Tries the ID first, then the latest open row, then makes a new one.
function openCall(b, riderId) {
  const found = matchCall(b) || rows('Calls').reverse().find(c =>
    !c.ended_at && !c.call_id && !c.conversation_id && (!riderId || c.rider_id === riderId));
  if (found) return found;
  append('Calls', Object.assign({ started_at: b.started_at || now(), rider_id: riderId || '' }, ids(b)));
  return rows('Calls').pop();
}

function findRider(id) {
  return rows('Riders').find(r => id && r.rider_id === String(id).trim());
}

function sheet(name) { return SpreadsheetApp.getActive().getSheetByName(name); }

function rows(name) {
  const tz = SpreadsheetApp.getActive().getSpreadsheetTimeZone();
  return sheet(name).getDataRange().getValues().slice(1).map((v, i) => {
    const r = { _row: i + 2 };
    TABS[name].forEach((h, c) => { r[h] = text(v[c], tz); });
    return r;
  });
}

// Sheets kept turning my dates into Date objects, so this turns them back into text.
function text(v, tz) {
  if (Object.prototype.toString.call(v) !== '[object Date]') return String(v);
  return Utilities.formatDate(v, tz, 'yyyy-MM-dd HH:mm:ss').replace(' 00:00:00', '');
}

// Saves a row as text. Not using appendRow() because it messed up the dates.
function write(name, rowNumber, obj) {
  sheet(name).getRange(rowNumber, 1, 1, TABS[name].length).setNumberFormat('@')
    .setValues([TABS[name].map(h => safe(obj[h]))]);
}

function append(name, obj) {
  const s = sheet(name);
  const last = s.getLastRow();
  if (last >= s.getMaxRows()) s.insertRowAfter(last);
  write(name, last + 1, obj);
}

function update(name, row, change) {
  Object.keys(change).forEach(h => { row[h] = String(change[h]); });
  write(name, row._row, row);
}

// Stops text starting with = from running as a formula. Also cuts long text (cells max out at 50,000 characters).
function safe(v) {
  const s = String(v === undefined || v === null ? '' : v).slice(0, 49000);
  return /^[=@]/.test(s) ? "'" + s : s;
}

function now() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'); }

function json(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
