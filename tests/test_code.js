// Runs integration/Code.gs against a fake Google Sheet.
// From the project folder: osascript -l JavaScript tests/test_code.js
ObjC.import('Foundation');
const src = $.NSString.stringWithContentsOfFileEncodingError('integration/Code.gs', $.NSUTF8StringEncoding, null).js;

// Fixed clock: Tuesday 29 December 2026, 12:00 in Lagos (UTC+1)
let clock = Date.UTC(2026, 11, 29, 11, 0);
const RealDate = Date;
class FakeDate extends RealDate { constructor(...a) { a.length ? super(...a) : super(clock); } static now() { return clock; } }

const D = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const M = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function formatDate(date, tz, f) {
  const d = new RealDate(date.getTime() + 3600000), z = n => String(n).padStart(2, '0');
  const t = { yyyy: d.getUTCFullYear(), MMMM: M[d.getUTCMonth()], MM: z(d.getUTCMonth() + 1), dd: z(d.getUTCDate()), d: d.getUTCDate(),
    EEEE: D[d.getUTCDay()], HH: z(d.getUTCHours()), mm: z(d.getUTCMinutes()), ss: z(d.getUTCSeconds()), u: d.getUTCDay() || 7 };
  return f.replace(/yyyy|MMMM|MM|dd|d|EEEE|HH|mm|ss|u/g, k => t[k]);
}
function makeSheet() {
  const data = [];
  return { data, getMaxRows: () => 1000, setFrozenRows() {}, getLastRow: () => data.length, insertRowAfter() {},
    // Like Google Sheets, turn date-looking text into a Date (midnight in Lagos)
    appendRow: r => { data.push(r.map(v => /^\d{4}-\d\d-\d\d$/.test(v) ? new RealDate(RealDate.parse(v) - 3600000) : v)); },
    getDataRange: () => ({ getValues: () => data.map(r => r.slice()) }),
    getRange: (r) => { const g = { setNumberFormat: () => g, setValues: v => { data[r - 1] = v[0].slice(); return g; } }; return g; } };
}
function boot() {
  const sheets = {}, props = {};
  const ss = { getSpreadsheetTimeZone: () => 'Africa/Lagos', getSheetByName: n => sheets[n] || null, insertSheet: n => (sheets[n] = makeSheet()) };
  const f = new Function('SpreadsheetApp', 'PropertiesService', 'Utilities', 'LockService', 'ContentService', 'console', 'Date',
    src + '\nsetup(); return { doPost, rows };');
  const app = f({ getActive: () => ss },
    { getScriptProperties: () => ({ getProperty: k => props[k] || null, setProperty: (k, v) => { props[k] = v; } }) },
    { formatDate, getUuid: () => 'secret' }, { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    { MimeType: {}, createTextOutput: s => ({ setMimeType: () => JSON.parse(s) }) }, { log() {}, error() {} }, FakeDate);
  app.post = (action, body, key) => app.doPost({ parameter: { action, key: key || 'secret' }, postData: { contents: JSON.stringify(body) } });
  app.rider = id => app.rows('Riders').find(r => r.rider_id === id);
  app.sheets = sheets;
  return app;
}
const log = []; let failed = 0;
function test(name, fn) { try { fn(); log.push('PASS  ' + name); } catch (e) { failed++; log.push('FAIL  ' + name + ': ' + e.message); } }
function eq(a, b) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(JSON.stringify(a) + ' should be ' + JSON.stringify(b)); }

test('rejects a wrong key', () => eq(boot().post('prep', { rider_id: 'R001' }, 'nope').error, 'unauthorized'));
test('prep offers only open sessions and skips the closed 1 January', () => {
  const v = boot().post('prep', { rider_id: 'R002' }).variables;
  eq(v.session_options, 'Wednesday 30 December at 2 PM (2026-12-30); Monday 4 January at 10 AM (2027-01-04)');
  eq([v.first_name, v.missing_documents, v.today], ['Blessing', 'NIN slip and driving licence', 'Tuesday 29 December 2026']);
});
test('a closed date stored as a real Date is still closed', () => {
  const a = boot(); a.sheets.Settings.data[2][1] = new RealDate(Date.UTC(2026, 11, 31, 23, 0)); // 1 Jan, midnight in Lagos
  eq(a.post('prep', { rider_id: 'R001' }).variables.session_options.includes('2027-01-01'), false);
});
test('happy path: book, log, webhook', () => {
  const a = boot(); a.post('prep', { rider_id: 'R001' });
  eq(a.post('book', { call_id: 'c1', arguments: { rider_id: 'R001', session_date: '2026-12-30' } }).ok, true);
  eq(a.post('outcome', { call_id: 'c1', rider_id: 'R001', outcome: 'inspection_booked', summary: 'Booked', nin_uploaded: 'yes', licence_uploaded: 'yes' }).ok, true);
  const hook = { event: 'call.ended', call_id: 'c1', conversation_id: 'v1', duration_seconds: 90, transcript_text: 'hi' };
  a.post('webhook', hook);
  eq(a.post('webhook', hook).duplicate, true);
  const r = a.rider('R001'), calls = a.rows('Calls');
  eq([r.status, r.inspection_date, r.inspection_time, r.next_step, r.call_count], ['Inspection booked', '2026-12-30', '2 PM', 'Expect rider at inspection', '1']);
  eq([calls.length, calls[0].outcome, calls[0].conversation_id, calls[0].transcript], [1, 'inspection_booked', 'v1', 'hi']);
});
test('works when tools send no call ID', () => {
  const a = boot(); a.post('prep', { rider_id: 'R002' });
  a.post('outcome', { rider_id: 'R002', outcome: 'registration_pending', summary: 's', nin_uploaded: 'yes', licence_uploaded: 'no', open_questions: 'When are payouts?' });
  a.post('webhook', { event: 'call.ended', call_id: 'c2', conversation_id: 'v2' });
  eq(a.rows('Calls').length, 1); eq(a.rows('Calls')[0].outcome, 'registration_pending');
  eq(a.rider('R002').next_step, 'Check app progress and follow up; chase driving licence; answer open questions');
});
test('refuses unavailable dates and unbacked booking claims', () => {
  const a = boot();
  ['2027-01-01', '2026-12-31', '2026-12-28'].forEach(d => eq(a.post('book', { rider_id: 'R001', session_date: d }).ok, false));
  eq(a.post('outcome', { rider_id: 'R001', outcome: 'inspection_booked', summary: '' }).ok, false);
});
test('respects capacity but lets the same rider rebook', () => {
  const a = boot(); a.sheets.Settings.data[1][1] = '1';
  eq(a.post('book', { rider_id: 'R001', session_date: '2026-12-30' }).ok, true);
  eq(a.post('book', { rider_id: 'R002', session_date: '2026-12-30' }).ok, false);
  eq(a.post('book', { rider_id: 'R001', session_date: '2026-12-30' }).ok, true);
});
test('accident is urgent', () => {
  const a = boot(); a.post('outcome', { rider_id: 'R003', outcome: 'urgent_escalation', summary: 'Accident' });
  eq([a.rider('R003').priority, a.rider('R003').next_step], ['Urgent', 'Call the rider now']);
});
test('hang-up with no outcome needs review', () => {
  const a = boot(); a.post('prep', { rider_id: 'R004' }); a.post('webhook', { event: 'call.ended', call_id: 'c4' });
  eq([a.rider('R004').status, a.rows('Calls')[0].outcome], ['Needs review', 'needs_review']);
});
test('accident with no outcome logged is still urgent', () => {
  const a = boot(); a.post('prep', { rider_id: 'R003' });
  a.post('webhook', { event: 'call.ended', call_id: 'c5', transcript_text: 'user: My leg is bleeding.' });
  eq([a.rider('R003').status, a.rider('R003').priority], ['URGENT', 'Urgent']);
});
test('do not call frees the slot and blocks later calls', () => {
  const a = boot(); a.post('book', { rider_id: 'R001', session_date: '2026-12-30' });
  a.post('outcome', { rider_id: 'R001', outcome: 'do_not_call', summary: '' });
  eq(a.rider('R001').inspection_date, ''); eq(a.post('prep', { rider_id: 'R001' }).ok, false);
});
test('caller text cannot become a formula', () => {
  const a = boot(); a.post('outcome', { rider_id: 'R001', outcome: 'account_help', summary: '=IMPORTXML("x")' });
  eq(a.rider('R001').last_summary[0], "'");
});
test('a session that has started is not offered', () => {
  clock = Date.UTC(2026, 11, 30, 13, 0); // Wednesday 2 PM in Lagos
  eq(boot().post('prep', { rider_id: 'R001' }).variables.session_options.includes('2026-12-30'), false);
});
log.concat(failed ? failed + ' FAILED' : 'All passed').join('\n');
