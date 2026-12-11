/**
 * Daily Work Diary  -  Backend (Google Apps Script)
 * --------------------------------------------------
 * A separate app with the same users as Farm Livelihood Desk (State, District, Block),
 * plus the Community Livelihood Manager (CLM) at block level and BASIX staff at all three levels.
 *
 * Every morning each staff member writes the tasks they will do today. In the evening they
 * update each task: status, what was done (detail activity) and the outcome. The supervisor
 * reviews the day, can add tasks, and approves it.
 *
 *   CLM                      -> LC Farm / LC Livestock of the block
 *   BASIX Community Coordinator (block)        -> LC Livestock of the block
 *   LC Farm, LC Livestock    -> District Coordinator
 *   BASIX Subject Matter Specialist (district) -> District Coordinator
 *   District Coordinator     -> PM Farm, PM Livestock or SMM
 *   PM Farm, PM Livestock, SLC -> SMM
 *   BASIX Value Chain Expert / Team Leader     -> PM Livestock or SMM
 *   (any person can be given a different approver in the ReportsTo column of the Users tab)
 *
 * No back-dated entry: tasks are written and updated only on the same day.
 * Bound to its own Google Sheet (Extensions > Apps Script). Front end: Index.html.
 * v1.71: the same front end can also be hosted on GitHub Pages. The page then calls doPost() below
 *        (only api, ping and visitorInfo can be called). Put the GitHub page link in Settings > AppUrl
 *        so that email links open it.
 *
 * Security model (same as Farm Livelihood Desk)
 *  - The web app runs as the owner ("Execute as: Me"). Staff never get access to the Sheet.
 *  - Login = 10-digit mobile number + password, stored only as salted SHA-256 hashes (hidden "Auth" tab).
 *  - Every call carries a session token and is checked for role and geography.
 */

// =================== SETTINGS ===================
const APP_NAME = 'Daily Work Diary';
const APP_VERSION = '1.72';
const TZ = 'Asia/Kolkata';
const SESSION_SECONDS = 4 * 60 * 60;   // auto logout after 4 hours of no activity
const MAX_FAILED = 5;                  // wrong passwords before lock
const LOCK_MINUTES = 15;
const HASH_ROUNDS = 300;               // same as Farm Livelihood Desk, so copied passwords keep working
const MAX_FILE_MB = 5;
const FUTURE_DAYS = 7;                 // a supervisor can add a task up to 7 days ahead
const MAX_RANGE_DAYS = 93;             // longest period on the dashboard
const MAX_REGISTER_DAYS = 31;          // longest period in the work register
const REVIEW_LOOKBACK_DAYS = 60;       // days waiting for approval are shown up to 60 days back
const WORK_STATUS = ['Done', 'Partly done', 'Not done'];
const DEFAULT_WEEKLY_OFF_ = 'Sat, Sun';            // weekly off: every Saturday and Sunday
const LEAVE_TYPES = ['Casual leave', 'Medical leave', 'Earned leave', 'Compensatory leave', 'Maternity / paternity leave', 'Other leave'];

const SH = {
  SETTINGS: 'Settings', DISTRICTS: 'Districts', BLOCKS: 'Blocks', USERS: 'Users', AUTH: 'Auth',
  AUDIT: 'AuditLog', NEWLOGINS: 'NewLogins', DAYS: 'DayLog', TASKS: 'DailyTasks', LEAVES: 'Leaves', HOLIDAYS: 'Holidays', TYPES: 'TaskTypes',
  ASG: 'AssignedTasks', ASGH: 'AssignedHistory', ASGX: 'AssignedExtensions'
};

const HEADERS = {
  Settings: ['Key', 'Value'],
  Districts: ['DistrictCode', 'DistrictName'],
  Blocks: ['BlockCode', 'BlockName', 'DistrictCode'],
  Users: ['UserID', 'Name', 'Mobile', 'Email', 'Designation', 'Role', 'DistrictCode', 'BlockCode', 'Status', 'CreatedOn', 'ReportsTo', 'CanView'],
  Auth: ['UserID', 'Salt', 'Hash', 'MustChange', 'FailedCount', 'LockedUntil', 'LastLogin'],
  AuditLog: ['On', 'UserID', 'Action', 'Details'],
  NewLogins: ['UserID', 'Name', 'Mobile', 'TempPassword', 'CreatedOn'],
  DayLog: ['DayID', 'Date', 'UserID', 'UserName', 'Role', 'DistrictCode', 'BlockCode', 'Org', 'DayType', 'Status',
    'Tasks', 'Done', 'Partly', 'NotDone', 'Open', 'PlannedOn', 'PlanLate', 'ReportedOn', 'PlanApprovedBy', 'PlanApprovedOn',
    'ReviewedBy', 'ReviewerID', 'ReviewedOn', 'Comment', 'LastUpdated', 'PlanComment', 'PlannedTasks', 'PlannedDone', 'PlannedPartly', 'Unplanned', 'UnplannedDone', 'SendAsked'],
  DailyTasks: ['TaskID', 'DayID', 'Date', 'UserID', 'UserName', 'Title', 'Details', 'Place', 'AddedBy', 'AddedByName', 'AddedOn',
    'BySupervisor', 'WorkStatus', 'Activity', 'Outcome', 'UpdatedOn', 'FileId', 'FileName', 'Removed', 'PlanOK', 'PlanOKBy', 'Category', 'SubCategory', 'PlaceType', 'Unplanned', 'TimeFrom', 'TimeTo',
    'CarriedFrom', 'CarriedTo', 'FirstDate'],
  Leaves: ['LeaveID', 'UserID', 'UserName', 'FromDate', 'ToDate', 'LeaveType', 'Reason', 'EnteredBy', 'EnteredByName', 'EnteredOn', 'Status', 'ChangedOn', 'HalfDay'],
  Holidays: ['Date', 'Name', 'DistrictCode', 'AddedBy', 'AddedOn'],
  TaskTypes: ['Category', 'SubCategory', 'Order', 'Active'],
  AssignedTasks: ['AsgID', 'Title', 'Details', 'Priority', 'AssignedTo', 'AssigneeName', 'AssigneeRole', 'Level', 'Org', 'DistrictCode', 'BlockCode',
    'CreatedBy', 'CreatorName', 'AssignedOn', 'StartDate', 'OriginalDeadline', 'CurrentDeadline', 'Progress', 'Status',
    'FirstSubmittedOn', 'FinalSubmittedOn', 'ApprovedOn', 'ApprovedBy', 'LastUpdated', 'Target', 'TargetUnit', 'Achieved', 'GroupID'],
  AssignedHistory: ['EntryID', 'AsgID', 'On', 'UserID', 'UserName', 'Type', 'Progress', 'Remarks', 'Version', 'FileId', 'FileName'],
  AssignedExtensions: ['ExtID', 'AsgID', 'RequestedBy', 'RequesterName', 'RequestedOn', 'OldDeadline', 'NewDeadline', 'Reason', 'Status', 'DecidedBy', 'DecidedOn', 'Comment']
};

// Role codes used in the Users tab. diary = writes a daily plan. org = TRLM or BASIX.
const ROLE_INFO = {
  ADMIN:    { label: 'System Admin', level: 'State', org: 'TRLM', diary: false },
  SMM:      { label: 'State Mission Manager', level: 'State', org: 'TRLM', diary: true },
  PM_FARM:  { label: 'Program Manager - Farm', level: 'State', org: 'TRLM', diary: true },
  PM_LS:    { label: 'Program Manager - Livestock', level: 'State', org: 'TRLM', diary: true },
  SLC:      { label: 'State Livelihood Coordinator', level: 'State', org: 'TRLM', diary: true },
  DC:       { label: 'District Coordinator (Farm & Livestock)', level: 'District', org: 'TRLM', diary: true },
  DMC:      { label: 'District Mission Coordinator', level: 'District', org: 'TRLM', diary: false },   // view only
  LC_FARM:  { label: 'Block LC - Farm', level: 'Block', org: 'TRLM', diary: true },
  LC_LS:    { label: 'Block LC - Livestock', level: 'Block', org: 'TRLM', diary: true },
  CLM:      { label: 'Community Livelihood Manager', level: 'Block', org: 'TRLM', diary: true },
  BX_STATE: { label: 'Value Chain Expert - BASIX (State)', level: 'State', org: 'BASIX', diary: true },
  BX_DIST:  { label: 'Subject Matter Specialist - BASIX (District)', level: 'District', org: 'BASIX', diary: true },
  BX_BLOCK: { label: 'Community Coordinator - BASIX (Block)', level: 'Block', org: 'BASIX', diary: true },
  BX_TL:    { label: 'Team Leader - BASIX (State)', level: 'State', org: 'BASIX', diary: true },
  BX_VIEW:  { label: 'TSA Viewer - BASIX (view only)', level: 'State', org: 'BASIX', diary: false },
  // TRESP team (state level)
  TR_PM_IB:  { label: 'Programme Manager (Institution Building)', level: 'State', org: 'TRESP', diary: true },
  TR_APM_FI: { label: 'Additional Programme Manager (Financial Inclusion)', level: 'State', org: 'TRESP', diary: true },
  TR_MIS:    { label: 'MIS cum DEO', level: 'State', org: 'TRESP', diary: true },
  TR_PM_ME:  { label: 'Programme Manager (Monitoring & Evaluation)', level: 'State', org: 'TRESP', diary: true },
  TR_FM:     { label: 'Finance Manager', level: 'State', org: 'TRESP', diary: true }
};
const ROLE_ORDER_ = ['SMM', 'PM_FARM', 'PM_LS', 'SLC', 'TR_PM_IB', 'TR_APM_FI', 'TR_PM_ME', 'TR_FM', 'TR_MIS', 'BX_TL', 'BX_VIEW', 'BX_STATE', 'DC', 'DMC', 'BX_DIST', 'LC_FARM', 'LC_LS', 'CLM', 'BX_BLOCK', 'ADMIN'];
const ORGS_ = ['TRLM', 'TRESP', 'BASIX'];
const IN_CHARGE_ = { LC_FARM: 'LC Farm (in-charge)', LC_LS: 'LC Livestock (in-charge)', DC: 'District Coordinator (in-charge)', CLM: 'CLM (in-charge)' };

// =================== WEB APP ENTRY ===================
function doGet() {
  bumpVisits_();
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle(APP_NAME)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * Entry point for the page hosted on GitHub Pages (or any other site).
 * The page sends {fn, args} as text/plain JSON; the answer is JSON {ok, result} or {ok:false, error}.
 * Only these three functions can be reached from outside: api (which checks the session token and role
 * on every action), ping and visitorInfo. Deploy as: Execute as Me, Who has access: Anyone.
 */
function doPost(e) {
  let out;
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const fn = String(req.fn || ''), a = Array.isArray(req.args) ? req.args : [];
    if (fn === 'api') out = { ok: true, result: api(a[0], String(a[1] || ''), a[2]) };
    else if (fn === 'ping') out = { ok: true, result: ping() };
    else if (fn === 'visitorInfo') { if (req.visit) bumpVisits_(); out = { ok: true, result: visitorInfo() }; }
    else out = { ok: false, error: 'Unknown request.' };
  } catch (err) {
    out = { ok: false, error: 'Bad request: ' + String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

/** Single entry point for the browser. */
function api(token, action, data) {
  try {
    data = data || {};
    APPROVER_MEMO_.map = null; PLANBY_MEMO_ = '';
    migrate_();
    if (action === 'login') return { ok: true, data: login_(data) };
    DUAL_MEMO_.g = null;
    let u = session_(token);
    if (isLinked_(u)) u = Object.assign({}, primaryOf_(u), { token: u.token, mustChange: u.mustChange });   // one person, two posts: one diary
    if (data.userId) { const tx = findUser_(String(data.userId)); if (tx && isLinked_(tx)) data.userId = primaryOf_(tx).UserID; }
    if (data.user) { const tx = findUser_(String(data.user)); if (tx && isLinked_(tx)) data.user = primaryOf_(tx).UserID; }
    if (u.mustChange && ['changePassword', 'logout', 'bootstrap'].indexOf(action) < 0) throw new Error('MUST_CHANGE');
    const fn = ACTIONS[action];
    if (!fn) throw new Error('Unknown action: ' + action);
    return { ok: true, data: fn(u, data) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

const ACTIONS = {
  bootstrap: bootstrap_,
  changePassword: changePassword_,
  logout: logout_,
  switchRole: switchRole_,
  myDay: myDay_,
  getDay: getDay_,
  addTask: addTask_,
  addDoneWork: addDoneWork_,
  submitPlan: submitPlan_,
  reviewMany: reviewMany_,
  editTask: editTask_,
  removeTask: removeTask_,
  updateTask: updateTask_,
  resubmitDay: resubmitDay_,
  sendReport: sendReport_,
  noPlanDay: noPlanDay_,
  reportNoApproval: reportNoApproval_,
  getFile: getFile_,
  approvals: approvals_,
  reviewDay: reviewDay_,
  addTaskFor: addTaskFor_,
  addTaskForMany: addTaskForMany_,
  assigned: assigned_,
  applyLeave: applyLeave_,
  cancelLeave: cancelLeave_,
  listLeaves: listLeaves_,
  listHolidays: listHolidays_,
  listTaskTypes: listTaskTypes_,
  saveTaskType: saveTaskType_,
  setTaskTypeActive: setTaskTypeActive_,
  renameTaskType: renameTaskType_,
  deleteTaskType: deleteTaskType_,
  savePlaces: savePlaces_,
  saveHoliday: saveHoliday_,
  deleteHoliday: deleteHoliday_,
  setWeeklyOff: setWeeklyOff_,
  dashboard: dashboard_,
  onTimeReport: onTimeReport_,
  timeSpent: timeSpent_,
  activityReport: activityReport_,
  dayActivities: dayActivities_,
  approvedWork: approvedWork_,
  asgList: asgList_,
  asgGet: asgGet_,
  asgCreate: asgCreate_,
  asgReport: asgReport_,
  asgReview: asgReview_,
  asgExtRequest: asgExtRequest_,
  asgExtDecide: asgExtDecide_,
  asgCancel: asgCancel_,
  asgFile: asgFile_,
  asgDelete: asgDelete_,
  perfSummary: perfSummary_,
  calendar: calendar_,
  register: register_,
  monthReport: monthReport_,
  exportTable: exportTable_,
  listUsers: listUsers_,
  saveUser: saveUser_,
  resetPassword: resetPassword_,
  setUserStatus: setUserStatus_,
  deleteUser: deleteUser_,
  listAccess: listAccess_,
  setAccess: setAccess_
};

// =================== SHEET HELPERS ===================
let SS_OBJ_ = null;
var PLANBY_MEMO_ = '';
const READ_MEMO_ = {};                         // per request
const SHARED_CACHE_ = { Users: 300, Districts: 1800, Blocks: 1800, Settings: 900, Holidays: 900, TaskTypes: 900 };   // seconds; cleared on every write
const INDEXED_ = { DayLog: true, DailyTasks: true };   // big, growing tabs: read only the recent part
let PROPS_MEMO_ = null;

function ss_() {
  if (SS_OBJ_) return SS_OBJ_;
  const id = PropertiesService.getScriptProperties().getProperty('SS_ID');
  SS_OBJ_ = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
  return SS_OBJ_;
}
function copyRows_(rows) { return rows.map(function (o) { return Object.assign({}, o); }); }
function forget_(name) {
  Object.keys(READ_MEMO_).forEach(function (k) { if (k === name || k.indexOf(name + '@') === 0) delete READ_MEMO_[k]; });
  if (SHARED_CACHE_[name]) { try { CacheService.getScriptCache().remove('R_' + name); } catch (e) { } }
  if (name === SH.USERS) APPROVER_MEMO_.map = null;
  if (name === SH.SETTINGS) PLANBY_MEMO_ = '';
}
/** Simple trigger: when someone edits a tab by hand, its cached copy is cleared. */
function onEdit(e) {
  try { forget_(e.range.getSheet().getName()); } catch (x) { }
}
const CHECKED_ = {};
function sheet_(name) {
  let s = ss_().getSheetByName(name);
  if (!s && HEADERS[name]) {                   // missing tabs are created automatically
    s = ss_().insertSheet(name);
    s.getRange(2, 1, Math.max(s.getMaxRows() - 1, 1), HEADERS[name].length).setNumberFormat('@');
    s.setFrozenRows(1);
    if (name === SH.AUTH) s.hideSheet();
  }
  if (!s) throw new Error('Sheet "' + name + '" is missing. Run Daily Work Diary > Set up.');
  const h = HEADERS[name];
  if (h && !CHECKED_[name]) {          // adds new columns automatically after a code update
    if (s.getMaxColumns() < h.length) s.insertColumnsAfter(s.getMaxColumns(), h.length - s.getMaxColumns());
    if (String(s.getRange(1, h.length).getValue()) !== h[h.length - 1]) {
      s.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold').setBackground('#1e5b3a').setFontColor('#ffffff');
    }
    CHECKED_[name] = true;
  }
  return s;
}
function norm_(v) {
  if (v instanceof Date) {
    const hasTime = v.getHours() || v.getMinutes();
    return Utilities.formatDate(v, TZ, hasTime ? 'yyyy-MM-dd HH:mm' : 'yyyy-MM-dd');
  }
  return v === null || v === undefined ? '' : String(v).trim();
}
function read_(name) {
  if (READ_MEMO_[name]) return copyRows_(READ_MEMO_[name]);
  if (SHARED_CACHE_[name]) {
    try {
      const hit = CacheService.getScriptCache().get('R_' + name);
      if (hit) { READ_MEMO_[name] = JSON.parse(hit); return copyRows_(READ_MEMO_[name]); }
    } catch (e) { }
  }
  const out = readRows_(name, 2);
  READ_MEMO_[name] = out;
  if (SHARED_CACHE_[name]) {
    try { const js = JSON.stringify(out); if (js.length < 95000) CacheService.getScriptCache().put('R_' + name, js, SHARED_CACHE_[name]); } catch (e) { }
  }
  return copyRows_(out);
}
function readRows_(name, startRow) {
  const s = sheet_(name), h = HEADERS[name], last = s.getLastRow();
  startRow = Math.max(2, startRow || 2);
  if (last < startRow) return [];
  const vals = s.getRange(startRow, 1, last - startRow + 1, h.length).getValues();
  const out = [];
  vals.forEach(function (r, i) {
    if (r.join('') === '') return;
    const o = { _row: startRow + i };
    h.forEach(function (k, j) { o[k] = norm_(r[j]); });
    out.push(o);
  });
  return out;
}
// ---- Big tabs (DayLog, DailyTasks): the first row written in each month is remembered,
//      so a screen reads only the months it needs. Never sort or delete rows in these two tabs by hand.
function props_() { if (!PROPS_MEMO_) PROPS_MEMO_ = PropertiesService.getScriptProperties().getProperties(); return PROPS_MEMO_; }
function noteAppend_(name, row) {
  if (!INDEXED_[name]) return;
  const k = 'RX_' + name + '_' + today_().slice(0, 7);
  if (props_()[k]) return;
  PropertiesService.getScriptProperties().setProperty(k, String(row));
  PROPS_MEMO_[k] = String(row);
}
function startRowFor_(name, fromDate) {
  const all = props_(), pre = 'RX_' + name + '_';
  const months = Object.keys(all).filter(function (k) { return k.indexOf(pre) === 0; }).map(function (k) { return k.slice(pre.length); }).sort();
  if (!months.length) return 2;
  const target = addDays_(fromDate, -(FUTURE_DAYS + 1)).slice(0, 7);   // a task can be written up to 7 days before its date
  const last = sheet_(name).getLastRow();
  for (let i = 0; i < months.length; i++) {
    if (months[i] >= target) { const r = Number(all[pre + months[i]]) || 2; return r > last + 1 ? 2 : r; }
  }
  return null;                                  // nothing written since then
}
/** Rows of a big tab that may have Date >= fromDate (callers still filter by date). */
function readSince_(name, fromDate) {
  if (!INDEXED_[name]) return read_(name);
  const start = startRowFor_(name, fromDate);
  if (start === null) return [];
  const key = name + '@' + start;
  if (!READ_MEMO_[key]) READ_MEMO_[key] = readRows_(name, start);
  return copyRows_(READ_MEMO_[key]);
}
function append_(name, obj) {
  forget_(name);
  const h = HEADERS[name], s = sheet_(name), row = s.getLastRow() + 1;
  s.getRange(row, 1, 1, h.length).setNumberFormat('@')
    .setValues([h.map(function (k) { return obj[k] === undefined || obj[k] === null ? '' : String(obj[k]); })]);
  noteAppend_(name, row);
  return row;
}
function patch_(name, rowNum, changes) {
  forget_(name);
  const h = HEADERS[name], r = sheet_(name).getRange(rowNum, 1, 1, h.length);
  const cur = r.getValues()[0].map(norm_);
  Object.keys(changes).forEach(function (k) {
    const j = h.indexOf(k);
    if (j >= 0) cur[j] = changes[k] === null || changes[k] === undefined ? '' : String(changes[k]);
  });
  r.setNumberFormat('@').setValues([cur]);
}
function deleteRows_(name, rows) {
  if (!rows.length) return;
  forget_(name);
  const s = sheet_(name);
  rows.slice().sort(function (a, b) { return b - a; }).forEach(function (r) { s.deleteRow(r); });
}
function withLock_(fn, waitMs) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(waitMs || 25000)) throw new Error('The app is busy saving other work. Please try again in a minute.');
  try { return fn(); } finally { SpreadsheetApp.flush(); lock.releaseLock(); }
}
function nextId_(rows, field, prefix) {
  let max = 0;
  rows.forEach(function (o) { const m = String(o[field] || '').match(/(\d+)$/); if (m) max = Math.max(max, Number(m[1])); });
  return prefix + String(max + 1).padStart(5, '0');
}
let ID_SEQ_ = 0;
function uid_(prefix) { ID_SEQ_++; return prefix + Date.now().toString(36).toUpperCase() + String(ID_SEQ_ % 100).padStart(2, '0') + Math.floor(Math.random() * 90 + 10); }
function getSetting_(key, def) {
  try {
    const r = read_(SH.SETTINGS).find(function (o) { return o.Key === key; });
    return r && r.Value !== '' ? r.Value : def;
  } catch (e) { return def; }
}
function setSetting_(key, value) {
  const r = read_(SH.SETTINGS).find(function (o) { return o.Key === key; });
  if (r) patch_(SH.SETTINGS, r._row, { Value: value }); else append_(SH.SETTINGS, { Key: key, Value: value });
}
function audit_(uid, action, details) {
  // appendRow is atomic, so the log is safe to write with or without the lock
  try { sheet_(SH.AUDIT).appendRow([now_(), uid || '', action, details || ''].map(String)); forget_(SH.AUDIT); } catch (e) { }
}

// =================== DATE HELPERS ===================
function now_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm'); }
function today_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'); }
function nowTime_() { return Utilities.formatDate(new Date(), TZ, 'HH:mm'); }
function isDate_(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }
function ymd_(s) { return String(s).slice(0, 10).split('-').map(Number); }
function addDays_(s, n) { const p = ymd_(s); return new Date(Date.UTC(p[0], p[1] - 1, p[2] + n)).toISOString().slice(0, 10); }
function weekday_(s) { const p = ymd_(s); return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay(); }
function dayDiff_(a, b) { const x = ymd_(a), y = ymd_(b); return Math.round((Date.UTC(y[0], y[1] - 1, y[2]) - Date.UTC(x[0], x[1] - 1, x[2])) / 86400000); }
function datesBetween_(a, b) { const out = []; for (let d = a; d <= b && out.length < 400; d = addDays_(d, 1)) out.push(d); return out; }
function monthEnd_(m) { const y = Number(m.slice(0, 4)), mm = Number(m.slice(5, 7)); return m + '-' + String(new Date(Date.UTC(y, mm, 0)).getUTCDate()).padStart(2, '0'); }
const WD_ = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function cleanMobile_(m) {
  m = String(m || '').replace(/\D/g, '');
  if (m.length === 12 && m.indexOf('91') === 0) m = m.slice(2);
  if (m.length === 11 && m.charAt(0) === '0') m = m.slice(1);
  return m;
}
function txt_(v, max) { return String(v === null || v === undefined ? '' : v).trim().slice(0, max || 1000); }

// =================== PASSWORDS & SESSIONS ===================
function hex_(bytes) { return bytes.map(function (b) { return ((b + 256) % 256).toString(16).padStart(2, '0'); }).join(''); }
function hash_(pw, salt) {
  let h = salt + '|' + pw;
  for (let i = 0; i < HASH_ROUNDS; i++) {
    h = hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, h + salt, Utilities.Charset.UTF_8));
  }
  return h;
}
function newSalt_() { return Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, ''); }
function tempPassword_() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const u = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  let s = '';
  for (let i = 0; i < 8; i++) s += chars.charAt(parseInt(u.substr(i * 2, 2), 16) % chars.length);
  return s + (parseInt(u.substr(20, 2), 16) % 10);
}
function setPassword_(uid, pw, mustChange) {
  const salt = newSalt_();
  const rec = { UserID: uid, Salt: salt, Hash: hash_(pw, salt), MustChange: mustChange ? 'Y' : 'N', FailedCount: 0, LockedUntil: '' };
  const a = read_(SH.AUTH).find(function (x) { return x.UserID === uid; });
  if (a) patch_(SH.AUTH, a._row, rec); else append_(SH.AUTH, rec);
}
function sameMobileIds_(uid) {
  const users = read_(SH.USERS), me = users.find(function (x) { return x.UserID === uid; });
  if (!me) return [uid];
  const m = cleanMobile_(me.Mobile);
  return users.filter(function (x) { return x.UserID && cleanMobile_(x.Mobile) === m; }).map(function (x) { return x.UserID; });
}
function setPasswordAll_(uid, pw, mustChange) {
  const salt = newSalt_(), hash = hash_(pw, salt), auths = read_(SH.AUTH);
  sameMobileIds_(uid).forEach(function (id) {
    const rec = { UserID: id, Salt: salt, Hash: hash, MustChange: mustChange ? 'Y' : 'N', FailedCount: 0, LockedUntil: '' };
    const a = auths.find(function (x) { return x.UserID === id; });
    if (a) patch_(SH.AUTH, a._row, rec); else append_(SH.AUTH, rec);
  });
}
/** A new role for an existing mobile number gets the same password. Returns true if linked. */
function linkAuth_(uid, mobile) {
  const others = read_(SH.USERS).filter(function (x) { return x.UserID && x.UserID !== uid && cleanMobile_(x.Mobile) === mobile; });
  const auths = read_(SH.AUTH);
  for (let i = 0; i < others.length; i++) {
    const a = auths.find(function (y) { return y.UserID === others[i].UserID && y.Hash; });
    if (a) { append_(SH.AUTH, { UserID: uid, Salt: a.Salt, Hash: a.Hash, MustChange: a.MustChange, FailedCount: 0, LockedUntil: '', LastLogin: '' }); return true; }
  }
  return false;
}
function validPassword_(pw) { return pw.length >= 8 && /[A-Za-z]/.test(pw) && /\d/.test(pw); }

/** Runs fn under the lock only if it is free within a few seconds; otherwise skips it (for book-keeping writes). */
function ifLockFree_(fn, waitMs) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(waitMs || 5000)) return false;
  try { fn(); return true; } finally { SpreadsheetApp.flush(); lock.releaseLock(); }
}
/** Login checks the password without waiting for other work; only the counters are written under a short lock. */
function login_(d) {
  const mobile = cleanMobile_(d.mobile), pw = String(d.password || '');
  const generic = { ok: false, msg: 'Wrong mobile number or password.' };
  if (!/^\d{10}$/.test(mobile) || !pw) return generic;
  const accts = read_(SH.USERS).filter(function (x) { return cleanMobile_(x.Mobile) === mobile && x.UserID; });
  if (!accts.length) { audit_('', 'LOGIN_FAILED', 'Unknown mobile ending ' + mobile.slice(-4)); return generic; }
  const active = accts.filter(function (x) { return x.Status === 'Active'; });
  if (!active.length) { audit_(accts[0].UserID, 'LOGIN_BLOCKED', 'Inactive account'); return { ok: false, msg: 'This account is disabled. Contact the Admin.' }; }
  const auths = read_(SH.AUTH);
  // a person with several roles starts in the role that writes a diary
  const withHash = active.filter(function (x) { return auths.some(function (y) { return y.UserID === x.UserID && y.Hash; }); });
  const u0 = withHash.find(function (x) { return ri_(x.Role).diary; }) || withHash[0] || active[0];
  const u = withHash.find(function (x) { return x.UserID === primaryOf_(u0).UserID; }) || u0;     // two posts at one place: the main record
  const a = auths.find(function (x) { return x.UserID === u.UserID; });
  if (!a) return generic;
  const nowMs = Date.now();
  if (Number(a.LockedUntil || 0) > nowMs) {
    return { ok: false, msg: 'Too many wrong attempts. Try again in ' + Math.ceil((Number(a.LockedUntil) - nowMs) / 60000) + ' minutes.' };
  }
  if (hash_(pw, a.Salt) !== a.Hash) {
    let f = 0;
    const counted = ifLockFree_(function () {
      forget_(SH.AUTH);
      const cur = read_(SH.AUTH).find(function (x) { return x.UserID === u.UserID; }) || a;
      f = Number(cur.FailedCount || 0) + 1;
      const ch = { FailedCount: f };
      if (f >= MAX_FAILED) { ch.LockedUntil = nowMs + LOCK_MINUTES * 60000; ch.FailedCount = 0; }
      patch_(SH.AUTH, cur._row, ch);
    }, 8000);
    audit_(u.UserID, f >= MAX_FAILED ? 'ACCOUNT_LOCKED' : 'LOGIN_FAILED', counted ? 'Attempt ' + f : 'Attempt not counted (busy)');
    return generic;
  }
  const token = Utilities.getUuid() + Utilities.getUuid();
  CacheService.getScriptCache().put('S_' + token, JSON.stringify({ uid: u.UserID, mc: a.MustChange === 'Y' }), SESSION_SECONDS);
  // book-keeping only: skipped if the app is busy, the login still works
  ifLockFree_(function () { patch_(SH.AUTH, a._row, { FailedCount: 0, LockedUntil: '', LastLogin: now_() }); }, 5000);
  audit_(u.UserID, 'LOGIN', '');
  return { ok: true, token: token, mustChange: a.MustChange === 'Y', roles: active.length };
}

function session_(token) {
  if (!token) throw new Error('SESSION_EXPIRED');
  const cache = CacheService.getScriptCache(), raw = cache.get('S_' + token);
  if (!raw) throw new Error('SESSION_EXPIRED');
  const s = JSON.parse(raw);
  const u = read_(SH.USERS).find(function (x) { return x.UserID === s.uid; });
  if (!u || u.Status !== 'Active' || !ROLE_INFO[u.Role]) { cache.remove('S_' + token); throw new Error('SESSION_EXPIRED'); }
  cache.put('S_' + token, raw, SESSION_SECONDS);
  u.mustChange = !!s.mc;
  u.token = token;
  return u;
}
function logout_(u) {
  CacheService.getScriptCache().remove('S_' + u.token);
  audit_(u.UserID, 'LOGOUT', '');
  return true;
}
function changePassword_(u, d) {
  const np = String(d.newPassword || '');
  if (!validPassword_(np)) throw new Error('New password must have at least 8 characters, with letters and numbers.');
  return withLock_(function () {
    const a = read_(SH.AUTH).find(function (x) { return x.UserID === u.UserID; });
    if (!a || hash_(String(d.oldPassword || ''), a.Salt) !== a.Hash) throw new Error('Current password is wrong.');
    if (String(d.oldPassword) === np) throw new Error('New password must be different from the current one.');
    setPasswordAll_(u.UserID, np, false);
    CacheService.getScriptCache().put('S_' + u.token, JSON.stringify({ uid: u.UserID, mc: false }), SESSION_SECONDS);
    audit_(u.UserID, 'PASSWORD_CHANGED', '');
    return true;
  });
}
/** Switch the logged-in person to another of their roles (same mobile number). */
function switchRole_(u, d) {
  const t = read_(SH.USERS).find(function (x) { return x.UserID === d.userId; });
  if (!t || t.Status !== 'Active' || !ROLE_INFO[t.Role] || cleanMobile_(t.Mobile) !== cleanMobile_(u.Mobile)) throw new Error('This role is not available.');
  CacheService.getScriptCache().put('S_' + u.token, JSON.stringify({ uid: t.UserID, mc: false }), SESSION_SECONDS);
  audit_(u.UserID, 'SWITCH_ROLE', u.UserID + ' -> ' + t.UserID);
  return true;
}

// =================== ROLES, APPROVERS, VISIBILITY ===================
function ri_(role) { return ROLE_INFO[role] || { label: role || '', level: '', org: 'TRLM', diary: false }; }
function roleLabel_(code) { return ri_(code).label; }
function activeUsers_() { return read_(SH.USERS).filter(function (x) { return x.UserID && x.Status === 'Active' && ROLE_INFO[x.Role]; }); }
function diaryUsers_() { return activeUsers_().filter(function (x) { return ri_(x.Role).diary && !isLinked_(x); }); }   // a linked second post has no diary of its own
function findUser_(id) { return read_(SH.USERS).find(function (x) { return x.UserID === id; }) || null; }

/** Who approves the daily work of person x (list of UserIDs). */
function approversFor_(x, act) {
  const mob = cleanMobile_(x.Mobile);
  const ok = function (y) { return y.UserID !== x.UserID && cleanMobile_(y.Mobile) !== mob && y.Role !== 'DMC'; };
  const by = function (roles, f) {
    return act.filter(function (y) { return roles.indexOf(y.Role) >= 0 && ok(y) && (!f || f(y)); }).map(function (y) { return y.UserID; });
  };
  const own = ri_(x.Role).org === 'TRESP' ? [] : String(x.ReportsTo || '').split(/[,;\s]+/).filter(Boolean);   // TRESP: always the SMM
  if (own.length) {
    const ids = act.filter(function (y) { return own.indexOf(y.UserID) >= 0 && ok(y); }).map(function (y) { return y.UserID; });
    if (ids.length) return ids;
  }
  const sameB = function (y) { return y.BlockCode === x.BlockCode; }, sameD = function (y) { return y.DistrictCode === x.DistrictCode; };
  let ids = [];
  switch (x.Role) {
    case 'CLM': ids = by(['LC_FARM', 'LC_LS'], sameB); break;
    case 'BX_BLOCK': ids = by(['LC_LS'], sameB); if (!ids.length) ids = by(['LC_FARM'], sameB); break;
    case 'LC_FARM': case 'LC_LS': case 'BX_DIST': ids = by(['DC'], sameD); break;
    case 'DC': ids = by(['PM_FARM', 'PM_LS', 'SMM']); break;
    case 'PM_FARM': case 'PM_LS': case 'SLC': ids = by(['SMM']); break;
    case 'BX_STATE': case 'BX_TL': ids = by(['PM_LS', 'SMM']); break;
    case 'TR_PM_IB': case 'TR_APM_FI': case 'TR_MIS': case 'TR_PM_ME': case 'TR_FM': ids = by(['SMM']); break;
    case 'SMM': return [];                      // the SMM's own day needs no approval
  }
  if (!ids.length && ri_(x.Role).level === 'Block') ids = by(['DC'], sameD);   // post vacant: next level up
  if (!ids.length) ids = by(['SMM']);
  return ids;
}
const APPROVER_MEMO_ = { map: null };
/**
 * One person, two posts at the same place (for example LC Farm and LC Livestock of a block, one of them as in-charge):
 * user records with the same mobile number, the same level, district and block. They keep ONE diary (the main record);
 * the other record is linked to it. The main record is the one not marked "in-charge" (else LC Farm, else the oldest).
 */
const DUAL_MEMO_ = { g: null };
function dualGroups_() {
  if (DUAL_MEMO_.g) return DUAL_MEMO_.g;
  const by = {}, primary = {}, sibs = {};
  activeUsers_().forEach(function (x) {
    if (!ri_(x.Role).diary) return;
    const mob = cleanMobile_(x.Mobile); if (!mob) return;
    const k = mob + '|' + ri_(x.Role).level + '|' + (x.DistrictCode || '') + '|' + (x.BlockCode || '');
    (by[k] = by[k] || []).push(x);
  });
  Object.keys(by).forEach(function (k) {
    const g = by[k]; if (g.length < 2) return;
    const rank = function (x) { return (/charge/i.test(x.Designation || '') ? 10 : 0) + (x.Role === 'LC_FARM' ? 0 : 1); };
    g.sort(function (a, b) { return rank(a) - rank(b) || String(a.CreatedOn || '').localeCompare(String(b.CreatedOn || '')) || String(a.UserID).localeCompare(String(b.UserID)); });
    g.forEach(function (x) { primary[x.UserID] = g[0]; sibs[x.UserID] = g; });
  });
  DUAL_MEMO_.g = { primary: primary, sibs: sibs };
  return DUAL_MEMO_.g;
}
function primaryOf_(x) { return x ? (dualGroups_().primary[x.UserID] || x) : x; }
function isLinked_(x) { return !!x && primaryOf_(x).UserID !== x.UserID; }        // the second post of a person: no diary of its own
function siblingsOf_(x) { return x ? (dualGroups_().sibs[x.UserID] || [x]) : []; }
function approverMap_() {
  if (APPROVER_MEMO_.map) return APPROVER_MEMO_.map;
  const act = activeUsers_(), m = {};
  act.forEach(function (x) { if (ri_(x.Role).diary) m[x.UserID] = approversFor_(x, act); });
  APPROVER_MEMO_.map = m;
  return m;
}
function approversOf_(x) { return approverMap_()[x.UserID] || []; }
function isApprover_(u, x) {
  if (!x) return false;
  const a = approversOf_(x);
  return siblingsOf_(u).some(function (y) { return a.indexOf(y.UserID) >= 0; });     // any of the person's posts
}
function approveesOf_(u) { return diaryUsers_().filter(function (x) { return isApprover_(u, x); }); }
/** Is u anywhere above x in the approval chain (direct approver, approver's approver, ...)? */
function isAbove_(u, x) {
  const g = siblingsOf_(u);
  if (g.length > 1) return g.some(function (y) { return isAbove1_(y, x); });
  return isAbove1_(u, x);
}
function isAbove1_(u, x) {
  if (!u || !x || u.UserID === x.UserID) return false;
  if (extraAbove_(u, x)) return true;
  if (isApprover_(u, x)) return true;
  // state users (other than the SMM) do not reach another team (TRESP, BASIX) through the chain
  if (ri_(u.Role).level === 'State' && u.Role !== 'SMM' && ri_(u.Role).org !== ri_(x.Role).org) return false;
  const m = approverMap_(), seen = {};
  let frontier = [x.UserID];
  for (let depth = 0; depth < 8 && frontier.length; depth++) {
    const next = [];
    for (let i = 0; i < frontier.length; i++) {
      const ups = m[frontier[i]] || [];
      for (let j = 0; j < ups.length; j++) {
        if (ups[j] === u.UserID) return true;
        if (!seen[ups[j]]) { seen[ups[j]] = true; next.push(ups[j]); }
      }
    }
    frontier = next;
  }
  return false;
}
/**
 * Seniors outside the approval chain who may still add work:
 *  - State Livelihood Coordinator -> all district and block staff
 *  - BASIX state staff -> BASIX district and block staff; BASIX district staff -> BASIX block staff of the district
 */
function extraAbove_(u, x) {
  const lx = ri_(x.Role).level;
  if (u.Role === 'SLC') return (lx === 'District' || lx === 'Block') && ri_(x.Role).org === 'TRLM';
  if (u.Role === 'BX_TL') return ri_(x.Role).org === 'BASIX' && x.Role !== 'BX_VIEW';     // team leader: all BASIX staff
  if (u.Role === 'BX_STATE') return x.Role === 'BX_DIST' || x.Role === 'BX_BLOCK';
  if (u.Role === 'BX_DIST') return x.Role === 'BX_BLOCK' && !!x.DistrictCode && x.DistrictCode === u.DistrictCode;
  return false;
}
/** Everyone below u in the approval chain: u can add work to their diary. */
function subordinatesOf_(u) { return diaryUsers_().filter(function (x) { return isAbove_(u, x); }); }
/** Can u remove task t (added by a senior)? Only the senior who added it, or someone above that senior. */
function canRemoveSeniorTask_(u, t) {
  if (t.WorkStatus) return false;
  if (t.CarriedFrom && t.BySupervisor !== 'Y') return isAbove_(u, findUser_(t.UserID));   // unfinished work carried forward: a senior may drop it
  if (t.BySupervisor !== 'Y') return false;
  if (!isAbove_(u, findUser_(t.UserID))) return false;
  return t.AddedBy === u.UserID || isAbove_(u, findUser_(t.AddedBy));
}
function namesOf_(ids) {
  const m = {}; read_(SH.USERS).forEach(function (x) { m[x.UserID] = x; });
  return ids.map(function (id) { const x = m[id]; return x ? x.Name + ' (' + shortPost_(x) + ')' : id; });
}
function shortPost_(x) {
  const g = siblingsOf_(x);
  if (g.length > 1) return g.map(function (y) { return y.Designation || roleLabel_(y.Role); }).join(' & ');   // one person, two posts
  return x.Designation || roleLabel_(x.Role);
}

/** Can u see the diary of x? */
function canSeeUser_(u, x) {
  if (!x) return false;
  const g = siblingsOf_(u);
  if (g.length > 1) return g.some(function (y) { return canSeeUser1_(y, x); });
  return canSeeUser1_(u, x);
}
function canSeeUser1_(u, x) {
  if (!x) return false;
  if (x.UserID === u.UserID || isApprover_(u, x) || isAbove_(u, x)) return true;
  const lx = ri_(x.Role).level, ox = ri_(x.Role).org;
  // the Admin or SMM can let a state user see the TRESP team and/or the BASIX staff
  if (ri_(u.Role).level === 'State' && ox !== 'TRLM' && canViewOrgs_(u).indexOf(ox) >= 0) return true;
  // ... and, view only, the TRLM district and block staff (their plans and work)
  if (ri_(u.Role).level === 'State' && ox === 'TRLM' && lx !== 'State' && canViewOrgs_(u).indexOf('TRLM') >= 0) return true;
  switch (u.Role) {
    case 'ADMIN': case 'SMM': return true;
    case 'BX_VIEW': case 'BX_TL': return ox === 'BASIX';
    case 'PM_FARM': case 'PM_LS': case 'SLC': return lx !== 'State' && ox === 'TRLM';      // TRLM district and block staff
    case 'DC': case 'DMC': return !!x.DistrictCode && x.DistrictCode === u.DistrictCode;
    case 'LC_FARM': case 'LC_LS': return !!x.BlockCode && x.BlockCode === u.BlockCode;
    default: return false;
  }
}
/** Teams whose dashboard u may open: TRLM, TRESP, BASIX. */
function teamsOf_(u, staff) {
  if (u.Role === 'ADMIN' || u.Role === 'SMM') return ORGS_.slice();
  const t = {};
  t[ri_(u.Role).org] = true;
  (staff || []).forEach(function (x) { t[ri_(x.Role).org] = true; });
  canViewOrgs_(u).forEach(function (o) { t[o] = true; });
  if (u.Role === 'BX_VIEW' || u.Role === 'BX_TL') t.BASIX = true;
  return ORGS_.filter(function (o) { return t[o]; });
}
function canViewOrgs_(u) { return String(u.CanView || '').split(/[,;\s]+/).filter(function (o) { return ORGS_.indexOf(o) >= 0; }); }
/** Admin / SMM: which state users may see the TRESP and BASIX dashboards. */
function listAccess_(u) {
  if (u.Role !== 'ADMIN' && u.Role !== 'SMM') throw new Error('Only the Admin or SMM can change dashboard access.');
  return activeUsers_().filter(function (x) { return ri_(x.Role).level === 'State' && ['ADMIN', 'SMM'].indexOf(x.Role) < 0; })
    .sort(staffSort_(masters_())).map(function (x) {
      return { id: x.UserID, name: x.Name, post: shortPost_(x), role: x.Role, org: ri_(x.Role).org, canView: canViewOrgs_(x),
        builtIn: (x.Role === 'BX_VIEW' || x.Role === 'BX_TL' ? ['BASIX'] : []).concat(['PM_FARM', 'PM_LS', 'SLC'].indexOf(x.Role) >= 0 ? ['TRLM'] : []),
        noTRLM: x.Role === 'BX_VIEW' };
    });
}
function setAccess_(u, d) {
  if (u.Role !== 'ADMIN' && u.Role !== 'SMM') throw new Error('Only the Admin or SMM can change dashboard access.');
  const orgs = (d.orgs || []).filter(function (o) { return o === 'TRESP' || o === 'BASIX' || o === 'TRLM'; });
  return withLock_(function () {
    const x = findUser_(String(d.userId || ''));
    if (!x || ri_(x.Role).level !== 'State') throw new Error('Choose a state level user.');
    patch_(SH.USERS, x._row, { CanView: orgs.join(',') });
    audit_(u.UserID, 'VIEW_ACCESS', x.UserID + ' ' + (orgs.join(',') || 'none'));
    return true;
  });
}
function masters_() {
  const dName = {}, bName = {};
  read_(SH.DISTRICTS).forEach(function (d) { dName[d.DistrictCode] = d.DistrictName; });
  read_(SH.BLOCKS).forEach(function (b) { bName[b.BlockCode] = b.BlockName; });
  return { dName: dName, bName: bName };
}
function placeOf_(x, m) {
  m = m || masters_();
  if (x.BlockCode) return (m.bName[x.BlockCode] || x.BlockCode) + ', ' + (m.dName[x.DistrictCode] || x.DistrictCode);
  if (x.DistrictCode) return m.dName[x.DistrictCode] || x.DistrictCode;
  return 'State';
}
function staffSort_(m) {
  return function (a, b) {
    const k = function (x) { return [m.dName[x.DistrictCode] || (x.DistrictCode ? x.DistrictCode : ''), m.bName[x.BlockCode] || '', String(ROLE_ORDER_.indexOf(x.Role)).padStart(2, '0'), x.Name].join('|'); };
    const ka = (a.DistrictCode ? '1' : '0') + k(a), kb = (b.DistrictCode ? '1' : '0') + k(b);
    return ka < kb ? -1 : (ka > kb ? 1 : 0);
  };
}
/** Diary users that u can see, with the screen's filters. */
function visibleStaff_(u, f) {
  f = f || {};
  const m = masters_();
  return diaryUsers_().filter(function (x) {
    return canSeeUser_(u, x) && (!f.org || ri_(x.Role).org === f.org) && (!f.district || x.DistrictCode === f.district) &&
      (!f.block || x.BlockCode === f.block) && (!f.role || x.Role === f.role) && (!f.user || x.UserID === f.user) &&
      (!f.level || ri_(x.Role).level === f.level);
  }).sort(staffSort_(m));
}
function userBrief_(x, m) {
  return { id: x.UserID, name: x.Name, role: x.Role, post: shortPost_(x), roleLabel: roleLabel_(x.Role), org: ri_(x.Role).org,
    level: ri_(x.Role).level, district: x.DistrictCode, block: x.BlockCode, place: placeOf_(x, m) };
}

function bootstrap_(u) {
  const users = read_(SH.USERS), m = masters_(), ri = ri_(u.Role);
  const staff = visibleStaff_(u, {}), approvees = approveesOf_(u), subs = subordinatesOf_(u);
  return {
    appName: APP_NAME, version: APP_VERSION, today: today_(), now: nowTime_(),
    me: { id: u.UserID, name: u.Name, role: u.Role, roleLabel: ri.label, level: ri.level, org: ri.org,
      district: u.DistrictCode, block: u.BlockCode, designation: u.Designation, mustChange: u.mustChange },
    perms: {
      diary: !!ri.diary,
      approve: approvees.length > 0,
      assign: subs.length > 0,
      asgAssign: u.Role === 'SMM' || u.Role === 'ADMIN' || diaryUsers_().some(function (x) { return asgCanAssign_(u, x); }),
      team: staff.some(function (x) { return x.UserID !== u.UserID; }),
      admin: u.Role === 'ADMIN',
      viewOnly: !ri.diary && u.Role !== 'ADMIN',
      access: u.Role === 'ADMIN' || u.Role === 'SMM'
    },
    myApprovers: ri.diary ? namesOf_(approversOf_(u)) : [],
    approvees: approvees.map(function (x) { return userBrief_(x, m); }),
    subordinates: subs.sort(staffSort_(m)).map(function (x) { return userBrief_(x, m); }),
    staff: staff.map(function (x) { return userBrief_(x, m); }),
    orgs: staff.reduce(function (o, x) { o[ri_(x.Role).org] = true; return o; }, {}),
    teams: teamsOf_(u, staff),
    districts: read_(SH.DISTRICTS).map(function (d) { return { code: d.DistrictCode, name: d.DistrictName }; }),
    blocks: read_(SH.BLOCKS).map(function (b) { return { code: b.BlockCode, name: b.BlockName, district: b.DistrictCode }; }),
    myRoles: users.filter(function (x) { return x.UserID && x.Status === 'Active' && ROLE_INFO[x.Role] && cleanMobile_(x.Mobile) === cleanMobile_(u.Mobile) && !isLinked_(x); })
      .map(function (x) { return { id: x.UserID, role: x.Role, roleLabel: roleLabel_(x.Role), district: x.DistrictCode, block: x.BlockCode, current: x.UserID === u.UserID }; }),
    roles: Object.keys(ROLE_INFO).map(function (k) { return { code: k, label: ROLE_INFO[k].label, level: ROLE_INFO[k].level, org: ROLE_INFO[k].org, diary: ROLE_INFO[k].diary }; }),
    leaveTypes: LEAVE_TYPES, workStatus: WORK_STATUS, futureDays: FUTURE_DAYS,
    planBy: planBy_(), weeklyOff: String(getSetting_('WeeklyOff', DEFAULT_WEEKLY_OFF_)),
    taskTypes: taskTypeTree_(true), places: placeOptions_()
  };
}

// =================== ASSIGNED TASKS (work with a start date and a deadline) ===================
// A senior assigns a task with a timeline; the staff member reports progress and submits it when completed;
// the person who assigned it approves or returns it. Extensions of the deadline can be requested.
const ASG_OPEN_ = { Assigned: 1, 'In Progress': 1, Returned: 1 };
function asgM_() { const m = masters_(); m.uMap = {}; read_(SH.USERS).forEach(function (x) { m.uMap[x.UserID] = x; }); return m; }
/** Who can assign a task to whom:
 *  State users -> District, Block and CLM staff; District staff -> Block and CLM staff of their district;
 *  Block staff -> CLMs of their block. TRLM users may also assign to BASIX staff; SMM and Admin to anyone. */
function asgCanAssign_(u, x) {
  if (!x || x.Status !== 'Active' || x.UserID === u.UserID || !ri_(x.Role).diary) return false;
  if (u.Role === 'ADMIN' || u.Role === 'SMM') return true;
  if (isAbove_(u, x)) return true;
  const a = ri_(u.Role), b = ri_(x.Role);
  if (!a.diary || ['DMC', 'BX_VIEW'].indexOf(u.Role) >= 0) return false;
  if (!(a.org === b.org || (a.org === 'TRLM' && b.org === 'BASIX'))) return false;
  const lvA = u.Role === 'CLM' ? 'CLM' : a.level, lvB = x.Role === 'CLM' ? 'CLM' : b.level;
  if (lvA === 'State') return lvB === 'District' || lvB === 'Block' || lvB === 'CLM';
  if (lvA === 'District') return (lvB === 'Block' || lvB === 'CLM') && !!u.DistrictCode && x.DistrictCode === u.DistrictCode;
  if (lvA === 'Block') return lvB === 'CLM' && !!u.BlockCode && x.BlockCode === u.BlockCode;
  return false;
}
function asgInvolved_(u, t) { return siblingsOf_(u).some(function (y) { return t.AssignedTo === y.UserID || t.CreatedBy === y.UserID; }); }
function asgCanSee_(u, t) {
  if (asgInvolved_(u, t) || u.Role === 'ADMIN' || u.Role === 'SMM') return true;
  const x = findUser_(t.AssignedTo); return !!x && canSeeUser_(u, x);
}
function asgCanReview_(u, t) { return siblingsOf_(u).some(function (y) { return y.UserID === t.CreatedBy; }) || u.Role === 'SMM' || u.Role === 'ADMIN'; }
function asgIsMine_(u, t) { return siblingsOf_(u).some(function (y) { return y.UserID === t.AssignedTo; }); }
function asgTime_(t, today) {
  const dl = t.CurrentDeadline;
  if (t.Status === 'Cancelled') return { ts: 'Cancelled', days: 0 };
  if (!isDate_(dl)) return { ts: 'Pending', days: 0 };
  if (t.Status === 'Approved') {
    const d = daysBetween_(dl, String(t.FinalSubmittedOn || t.ApprovedOn).slice(0, 10));
    return d > 0 ? { ts: 'Delayed', days: d } : { ts: 'On Time', days: 0 };
  }
  if (t.Status === 'Submitted') return { ts: 'Under Review', days: Math.max(0, daysBetween_(dl, String(t.FinalSubmittedOn).slice(0, 10))) };
  const d = daysBetween_(dl, today);
  if (t.Status === 'Returned') return { ts: 'Returned', days: Math.max(0, d) };
  return d > 0 ? { ts: 'Pending Overdue', days: d } : { ts: 'Pending', days: 0 };
}
function daysBetween_(a, b) {
  const p = function (x) { return String(x).slice(0, 10).split('-').map(Number); }, x = p(a), y = p(b);
  return Math.round((Date.UTC(y[0], y[1] - 1, y[2]) - Date.UTC(x[0], x[1] - 1, x[2])) / 86400000);
}
function asgOut_(t, today, pend, m) {
  const ti = asgTime_(t, today), x = m.uMap ? m.uMap[t.AssignedTo] : null;
  return { id: t.AsgID, title: t.Title, details: t.Details, priority: t.Priority || 'Medium', to: t.AssignedTo, toName: t.AssigneeName,
    toPost: x ? shortPost_(x) : roleLabel_(t.AssigneeRole), toRole: t.AssigneeRole, level: t.AssigneeRole === 'CLM' ? 'CLM' : t.Level, org: t.Org,
    place: x ? placeOf_(x, m) : '', by: t.CreatedBy, byName: t.CreatorName, on: t.AssignedOn, start: t.StartDate,
    deadline: t.CurrentDeadline, firstDeadline: t.OriginalDeadline, progress: Number(t.Progress) || 0, status: t.Status,
    firstSub: t.FirstSubmittedOn, lastSub: t.FinalSubmittedOn, approvedOn: t.ApprovedOn, approvedBy: t.ApprovedBy,
    target: Number(t.Target) || 0, unit: t.TargetUnit, achieved: Number(t.Achieved) || 0, canDel: !!(m.me && asgCanReview_(m.me, t)),
    ts: ti.ts, days: ti.days, daysLeft: isDate_(t.CurrentDeadline) ? daysBetween_(today, t.CurrentDeadline) : 0, extPending: !!(pend && pend[t.AsgID]) };
}
function asgSum_(list) {
  const s = { total: 0, onTime: 0, delayed: 0, pending: 0, overdue: 0, review: 0, returned: 0, cancelled: 0 };
  list.forEach(function (t) {
    if (t.ts === 'Cancelled') { s.cancelled++; return; }
    s.total++;
    ({ 'On Time': function () { s.onTime++; }, Delayed: function () { s.delayed++; }, Pending: function () { s.pending++; },
      'Pending Overdue': function () { s.overdue++; }, 'Under Review': function () { s.review++; }, Returned: function () { s.returned++; } }[t.ts] || function () { })();
  });
  s.done = s.onTime + s.delayed;
  s.donePct = s.total ? Math.round(s.done / s.total * 1000) / 10 : null;
  s.onTimePct = s.done ? Math.round(s.onTime / s.done * 1000) / 10 : null;
  return s;
}
function asgList_(u, d) {
  d = d || {};
  const today = today_(), m = asgM_(), pend = {};
  read_(SH.ASGX).forEach(function (e) { if (e.Status === 'Pending') pend[e.AsgID] = true; });
  m.me = u;
  let all = read_(SH.ASG).filter(function (t) { return t.AsgID && asgCanSee_(u, t); }).map(function (t) { return asgOut_(t, today, pend, m); });
  const scopes = { mine: 0, byme: 0, review: 0, all: all.length };
  const isMe = function (id) { return siblingsOf_(u).some(function (y) { return y.UserID === id; }); };
  const inScope = function (t, sc) {
    if (sc === 'mine') return isMe(t.to);
    if (sc === 'byme') return isMe(t.by);
    if (sc === 'review') return (t.status === 'Submitted' || t.extPending) && (isMe(t.by) || u.Role === 'SMM' || u.Role === 'ADMIN');
    return true;
  };
  all.forEach(function (t) { ['mine', 'byme', 'review'].forEach(function (k) { if (inScope(t, k) && (k !== 'mine' || ASG_OPEN_[t.status])) scopes[k]++; }); });
  const sc = ['mine', 'byme', 'review', 'all'].indexOf(d.scope) >= 0 ? d.scope : 'mine';
  let list = all.filter(function (t) { return inScope(t, sc); });
  if (d.level) list = list.filter(function (t) { return t.level === d.level; });
  if (d.org) list = list.filter(function (t) { return t.org === d.org; });
  if (isDate_(d.from)) list = list.filter(function (t) { return t.deadline >= d.from; });
  if (isDate_(d.to)) list = list.filter(function (t) { return t.deadline <= d.to; });
  const sum = asgSum_(list);
  if (d.ts) list = list.filter(function (t) { return t.ts === d.ts; });
  const order = { 'Pending Overdue': 0, Returned: 1, 'Under Review': 2, Pending: 3, Delayed: 4, 'On Time': 5, Cancelled: 6 };
  list.sort(function (a, b) { return (order[a.ts] - order[b.ts]) || (a.deadline < b.deadline ? -1 : a.deadline > b.deadline ? 1 : 0); });
  // staff-wise summary (for "assigned by me" and "all")
  const byStaff = {};
  all.filter(function (t) { return inScope(t, sc) && (!d.level || t.level === d.level) && (!d.org || t.org === d.org) &&
      (!isDate_(d.from) || t.deadline >= d.from) && (!isDate_(d.to) || t.deadline <= d.to); })
    .forEach(function (t) { (byStaff[t.to] = byStaff[t.to] || { id: t.to, name: t.toName, post: t.toPost, place: t.place, level: t.level, list: [] }).list.push(t); });
  const staff = Object.keys(byStaff).map(function (k) { const o = byStaff[k], s2 = asgSum_(o.list); delete o.list; o.sum = s2; return o; })
    .sort(function (a, b) { return (b.sum.overdue - a.sum.overdue) || a.name.localeCompare(b.name); });
  const people = d.people ? diaryUsers_().filter(function (x) { return asgCanAssign_(u, x); }).sort(staffSort_(m)).map(function (x) { return userBrief_(x, m); }) : null;
  return { people: people, scope: sc, scopes: scopes, sum: sum, list: list.slice(0, 400), more: Math.max(0, list.length - 400), staff: sc === 'mine' ? [] : staff, today: today };
}
function asgFind_(id) {
  const t = read_(SH.ASG).find(function (x) { return x.AsgID === id; });
  if (!t) throw new Error('Task not found.');
  return t;
}
function asgHist_(t, u, type, extra) {
  const rec = { EntryID: uid_('AH'), AsgID: t.AsgID, On: now_(), UserID: u.UserID, UserName: u.Name, Type: type };
  Object.keys(extra || {}).forEach(function (k) { rec[k] = extra[k]; });
  append_(SH.ASGH, rec);
}
function asgSave_(t, ch) { ch.LastUpdated = now_(); patch_(SH.ASG, t._row, ch); Object.keys(ch).forEach(function (k) { t[k] = ch[k]; }); }
function asgGet_(u, d) {
  const raw = asgFind_(String(d.id || ''));
  if (!asgCanSee_(u, raw)) throw new Error('Task not found.');
  const today = today_(), exts = read_(SH.ASGX).filter(function (e) { return e.AsgID === raw.AsgID; });
  const pending = exts.find(function (e) { return e.Status === 'Pending'; }), pm = {}; if (pending) pm[raw.AsgID] = true;
  const t = asgOut_(raw, today, pm, asgM_());
  const hist = read_(SH.ASGH).filter(function (h) { return h.AsgID === raw.AsgID; }).map(function (h) {
    return { id: h.EntryID, on: h.On, by: h.UserName, type: h.Type, progress: h.Progress, remarks: h.Remarks, version: h.Version, fileName: h.FileId ? h.FileName : '' }; });
  const mine = asgIsMine_(u, raw), open = !!ASG_OPEN_[raw.Status];
  return { task: t, history: hist, extensions: exts.map(function (e) { return { id: e.ExtID, by: e.RequesterName, on: e.RequestedOn, from: e.OldDeadline, to: e.NewDeadline, reason: e.Reason, status: e.Status, decidedBy: e.DecidedBy, comment: e.Comment }; }),
    pendingExt: pending ? pending.ExtID : '',
    group: raw.GroupID ? read_(SH.ASG).filter(function (y) { return y.GroupID === raw.GroupID; }).length : 1,
    can: { del: asgCanReview_(u, raw), report: mine && open, requestExt: mine && open && !pending, review: raw.Status === 'Submitted' && asgCanReview_(u, raw),
      decideExt: !!pending && asgCanReview_(u, raw), cancel: open && asgCanReview_(u, raw) } };
}
function asgCreate_(u, d) {
  const title = String(d.title || '').trim(), details = String(d.details || '').trim().slice(0, 3000);
  if (title.length < 3) throw new Error('Write the task (at least 3 characters).');
  if (title.length > 250) throw new Error('The task title is too long (max 250 characters).');
  const today = today_(), start = isDate_(d.start) ? d.start : today;
  if (!isDate_(d.deadline)) throw new Error('Choose the deadline.');
  if (d.deadline < start) throw new Error('The deadline cannot be before the start date.');
  if (d.deadline < today) throw new Error('The deadline cannot be in the past.');
  const priority = ['High', 'Medium', 'Low'].indexOf(d.priority) >= 0 ? d.priority : 'Medium';
  let target = '', unit = '';
  if (d.target !== undefined && d.target !== null && String(d.target).trim() !== '') {
    target = Number(d.target);
    if (!(target > 0) || target > 10000000) throw new Error('The target must be a number greater than 0.');
    unit = String(d.unit || '').trim().slice(0, 50);
    if (!unit) throw new Error('Write the unit of the target, for example PGs, farmers or trainings.');
  }
  const ids = [].concat(d.to || []).map(String).filter(Boolean);
  if (!ids.length) throw new Error('Choose who will do this task.');
  if (ids.length > 200) throw new Error('Choose at most 200 people at a time.');
  const people = ids.map(function (id) { const x = findUser_(id); if (!asgCanAssign_(u, x)) throw new Error('You cannot assign a task to ' + (x ? x.Name : 'this person') + '.'); return x; });
  const att = d.file && d.file.data ? saveEvidence_('ASSIGN', d.file) : null;      // one copy, shared by all the people of this assignment
  return withLock_(function () {
    const rows = read_(SH.ASG), group = ids.length > 1 ? uid_('G') : '', made = [];
    let max = 0; rows.forEach(function (o) { const mm = String(o.AsgID || '').match(/(\d+)$/); if (mm) max = Math.max(max, Number(mm[1])); });
    people.forEach(function (x) {
      max++;
      const t = { AsgID: 'AT' + String(max).padStart(5, '0'), Title: title, Details: details, Priority: priority, AssignedTo: x.UserID, AssigneeName: x.Name,
        AssigneeRole: x.Role, Level: ri_(x.Role).level, Org: ri_(x.Role).org, DistrictCode: x.DistrictCode || '', BlockCode: x.BlockCode || '',
        CreatedBy: u.UserID, CreatorName: u.Name, AssignedOn: now_(), StartDate: start, OriginalDeadline: d.deadline, CurrentDeadline: d.deadline,
        Progress: 0, Status: 'Assigned', LastUpdated: now_(), Target: target, TargetUnit: unit, Achieved: target ? 0 : '', GroupID: group };
      append_(SH.ASG, t);
      asgHist_(t, u, 'Assigned', { Remarks: 'Assigned to ' + x.Name + ', deadline ' + d.deadline + (target ? ', target ' + target + ' ' + unit : ''),
        FileId: att ? att.id : '', FileName: att ? att.name : '' });
      notify_(x.UserID, 'New task: ' + title, 'You have a new task from ' + u.Name + '.\nTask: ' + title + '\nDeadline: ' + d.deadline);
      made.push(t.AsgID);
    });
    audit_(u.UserID, 'ASG_CREATED', made.join(','));
    return { ids: made };
  });
}
function asgReport_(u, d) {
  const remarks = String(d.remarks || '').trim();
  if (remarks.length < 3) throw new Error('Write what was done.');
  const p = (d.progress === undefined || d.progress === null || d.progress === '') ? 100 : Math.round(Number(d.progress));
  if (!(p >= 0 && p <= 100)) throw new Error('Work completed must be between 0 and 100%.');
  const pre = asgFind_(String(d.id || ''));
  if (!asgIsMine_(u, pre) || !ASG_OPEN_[pre.Status]) throw new Error('You cannot report on this task now.');
  const ev = d.file && d.file.data ? saveEvidence_(pre.AsgID, d.file) : null;
  const fileCh = { FileId: ev ? ev.id : '', FileName: ev ? ev.name : '' };
  return withLock_(function () {
    const t = asgFind_(String(d.id || ''));
    if (!asgIsMine_(u, t) || !ASG_OPEN_[t.Status]) throw new Error('You cannot report on this task now.');
    let achCh = {}, achText = '';
    if (Number(t.Target) > 0 && d.achieved !== undefined && d.achieved !== null && String(d.achieved).trim() !== '') {
      const a = Number(d.achieved); if (!(a >= 0)) throw new Error('Achieved must be 0 or more.');
      achCh = { Achieved: a }; achText = 'Achieved ' + a + ' of ' + t.Target + ' ' + t.TargetUnit + '. ';
    }
    if (p < 100) {
      asgSave_(t, Object.assign({ Progress: p, Status: 'In Progress' }, achCh));
      asgHist_(t, u, 'Progress report', Object.assign({ Progress: p, Remarks: (achText + remarks).slice(0, 2000) }, fileCh));
      notify_(t.CreatedBy, 'Progress: ' + t.Title, u.Name + ' reported ' + p + '% done.');
      return { partial: true, progress: p };
    }
    const version = read_(SH.ASGH).filter(function (h) { return h.AsgID === t.AsgID && h.Type === 'Completion report'; }).length + 1, ts = now_();
    asgSave_(t, Object.assign({ Status: 'Submitted', Progress: 100, FirstSubmittedOn: t.FirstSubmittedOn || ts, FinalSubmittedOn: ts }, achCh));
    asgHist_(t, u, 'Completion report', Object.assign({ Progress: 100, Remarks: (achText + remarks).slice(0, 2000), Version: version }, fileCh));
    notify_(t.CreatedBy, 'Task completed: ' + t.Title, u.Name + ' reported the task as completed. Please approve it.');
    audit_(u.UserID, 'ASG_SUBMITTED', t.AsgID);
    return { partial: false };
  });
}
function asgReview_(u, d) {
  const ok = d.decision === 'Approve';
  if (!ok && d.decision !== 'Return') throw new Error('Choose Approve or Return.');
  const comment = String(d.comment || '').trim();
  if (!ok && comment.length < 5) throw new Error('Write the reason for returning it.');
  return withLock_(function () {
    const t = asgFind_(String(d.id || ''));
    if (t.Status !== 'Submitted' || !asgCanReview_(u, t)) throw new Error('This task is not waiting for your approval.');
    if (ok) asgSave_(t, { Status: 'Approved', ApprovedOn: now_(), ApprovedBy: u.Name });
    else asgSave_(t, { Status: 'Returned', Progress: 90 });
    asgHist_(t, u, ok ? 'Approved' : 'Returned', { Remarks: comment });
    notify_(t.AssignedTo, (ok ? 'Task approved: ' : 'Task returned: ') + t.Title, ok ? 'Approved by ' + u.Name + '.' : 'Returned by ' + u.Name + '. Reason: ' + comment);
    audit_(u.UserID, ok ? 'ASG_APPROVED' : 'ASG_RETURNED', t.AsgID);
    return true;
  });
}
function asgExtRequest_(u, d) {
  const reason = String(d.reason || '').trim();
  if (!isDate_(d.newDeadline)) throw new Error('Choose the new deadline.');
  if (reason.length < 5) throw new Error('Write the reason for more time.');
  return withLock_(function () {
    const t = asgFind_(String(d.id || ''));
    if (!asgIsMine_(u, t) || !ASG_OPEN_[t.Status]) throw new Error('You cannot ask for more time on this task.');
    if (d.newDeadline <= t.CurrentDeadline) throw new Error('The new deadline must be after the present deadline.');
    if (read_(SH.ASGX).some(function (e) { return e.AsgID === t.AsgID && e.Status === 'Pending'; })) throw new Error('A request for more time is already waiting.');
    append_(SH.ASGX, { ExtID: uid_('AX'), AsgID: t.AsgID, RequestedBy: u.UserID, RequesterName: u.Name, RequestedOn: now_(), OldDeadline: t.CurrentDeadline,
      NewDeadline: d.newDeadline, Reason: reason.slice(0, 1000), Status: 'Pending' });
    asgHist_(t, u, 'More time requested', { Remarks: 'To ' + d.newDeadline + ': ' + reason });
    notify_(t.CreatedBy, 'More time requested: ' + t.Title, u.Name + ' asks for a new deadline of ' + d.newDeadline + '. Reason: ' + reason);
    return true;
  });
}
function asgExtDecide_(u, d) {
  const ok = d.decision === 'Approve';
  return withLock_(function () {
    const e = read_(SH.ASGX).find(function (x) { return x.ExtID === d.extId && x.Status === 'Pending'; });
    if (!e) throw new Error('The request was not found or is already decided.');
    const t = asgFind_(e.AsgID);
    if (!asgCanReview_(u, t)) throw new Error('You cannot decide this request.');
    patch_(SH.ASGX, e._row, { Status: ok ? 'Approved' : 'Rejected', DecidedBy: u.Name, DecidedOn: now_(), Comment: String(d.comment || '').slice(0, 500) });
    if (ok) asgSave_(t, { CurrentDeadline: e.NewDeadline });
    asgHist_(t, u, ok ? 'More time given' : 'More time refused', { Remarks: (ok ? 'New deadline ' + e.NewDeadline + '. ' : '') + String(d.comment || '') });
    notify_(t.AssignedTo, (ok ? 'More time given: ' : 'More time refused: ') + t.Title, ok ? 'New deadline: ' + e.NewDeadline : 'The deadline stays ' + t.CurrentDeadline);
    return true;
  });
}
function asgCancel_(u, d) {
  const reason = String(d.reason || '').trim();
  if (reason.length < 3) throw new Error('Write why the task is cancelled.');
  return withLock_(function () {
    const t = asgFind_(String(d.id || ''));
    if (!ASG_OPEN_[t.Status] || !asgCanReview_(u, t)) throw new Error('This task cannot be cancelled now.');
    asgSave_(t, { Status: 'Cancelled' });
    asgHist_(t, u, 'Cancelled', { Remarks: reason });
    notify_(t.AssignedTo, 'Task cancelled: ' + t.Title, 'Cancelled by ' + u.Name + '. ' + reason);
    return true;
  });
}
/** Delete an assigned task for good (the person who assigned it, the SMM or the Admin): the task, its history,
 *  requests for more time and documents. With all:true, every copy given to other people in the same assignment too. */
function asgDelete_(u, d) {
  return withLock_(function () {
    const t = asgFind_(String(d.id || ''));
    if (!asgCanReview_(u, t)) throw new Error('Only the person who assigned this task (or the SMM / Admin) can delete it.');
    const ids = {}; ids[t.AsgID] = 1;
    if (d.all && t.GroupID) read_(SH.ASG).forEach(function (y) { if (y.GroupID === t.GroupID && asgCanReview_(u, y)) ids[y.AsgID] = 1; });
    const files = {};
    const hist = read_(SH.ASGH).filter(function (h) { return ids[h.AsgID]; });
    hist.forEach(function (h) { if (h.FileId) files[h.FileId] = 1; });
    // a document shared by copies that stay is kept
    read_(SH.ASGH).forEach(function (h) { if (!ids[h.AsgID] && h.FileId) delete files[h.FileId]; });
    deleteRows_(SH.ASGH, hist.map(function (h) { return h._row; }));
    deleteRows_(SH.ASGX, read_(SH.ASGX).filter(function (e) { return ids[e.AsgID]; }).map(function (e) { return e._row; }));
    const rows = read_(SH.ASG).filter(function (y) { return ids[y.AsgID]; });
    deleteRows_(SH.ASG, rows.map(function (y) { return y._row; }));
    Object.keys(files).forEach(function (f) { try { DriveApp.getFileById(f).setTrashed(true); } catch (e) { } });
    rows.forEach(function (y) { if (ASG_OPEN_[y.Status]) notify_(y.AssignedTo, 'Task removed: ' + y.Title, u.Name + ' removed this task. You do not need to do it.'); });
    audit_(u.UserID, 'ASG_DELETED', Object.keys(ids).join(',') + ' "' + t.Title + '"');
    return { deleted: rows.length };
  });
}
function asgFile_(u, d) {
  const h = read_(SH.ASGH).find(function (x) { return x.EntryID === String(d.entryId || '') && x.FileId; });
  if (!h || !asgCanSee_(u, asgFind_(h.AsgID))) throw new Error('File not found.');
  const blob = DriveApp.getFileById(h.FileId).getBlob();
  return { name: h.FileName || blob.getName(), mime: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) };
}
/** Run once from the editor (select it, then Run) if Google has not yet asked for Drive permission. */
function authorizeDrive() { DriveApp.getRootFolder(); return 'Drive access OK'; }
/** Open assigned tasks of one person, for My day and Home. */
function asgOpenOf_(u) {
  try {
    const today = today_(), m = asgM_();
    return read_(SH.ASG).filter(function (t) { return t.AsgID && ASG_OPEN_[t.Status] && asgIsMine_(u, t); })
      .map(function (t) { return asgOut_(t, today, null, m); })
      .sort(function (a, b) { return a.deadline < b.deadline ? -1 : 1; })
      .map(function (t) { return { id: t.id, title: t.title, deadline: t.deadline, ts: t.ts, days: t.days, daysLeft: t.daysLeft, progress: t.progress, byName: t.byName, status: t.status }; });
  } catch (e) { return []; }
}

// =================== HOLIDAYS, LEAVE, DAY STATE ===================
/** WeeklyOff setting: Sun, Sat, or the n-th weekday of the month, e.g. "Sun, 2Sat, 4Sat". */
function weeklyOff_() { return String(getSetting_('WeeklyOff', DEFAULT_WEEKLY_OFF_)).split(/[,;]/).map(function (s) { return s.trim(); }).filter(Boolean); }
function isWeeklyOff_(date, offs) {
  const wd = WD_[weekday_(date)], nth = Math.floor((Number(date.slice(8, 10)) - 1) / 7) + 1;
  return offs.some(function (o) { return o.toLowerCase() === wd.toLowerCase() || o.toLowerCase() === (nth + wd).toLowerCase(); });
}
function holidayMap_() {
  const m = {};
  read_(SH.HOLIDAYS).forEach(function (h) { if (isDate_(h.Date)) (m[h.Date] = m[h.Date] || []).push(h); });
  return m;
}
function holidayName_(date, x, c) {
  const h = (c.hol[date] || []).find(function (y) { return !y.DistrictCode || y.DistrictCode === x.DistrictCode; });
  if (h) return h.Name || 'Holiday';
  return isWeeklyOff_(date, c.offs) ? 'Weekly off (' + WD_[weekday_(date)] + ')' : '';
}
function leaveMap_() {
  const m = {};
  read_(SH.LEAVES).forEach(function (l) { if (l.Status === 'Active' && isDate_(l.FromDate) && isDate_(l.ToDate)) (m[l.UserID] = m[l.UserID] || []).push(l); });
  return m;
}
function leaveOn_(lm, uid, date) { return (lm[uid] || []).find(function (l) { return l.FromDate <= date && l.ToDate >= date; }) || null; }
function startOf_(x) {
  const made = String(x.CreatedOn || '').slice(0, 10);       // counting starts on the day the login is made
  const s = [getSetting_('StartDate', ''), isDate_(made) ? made : '', getSetting_('ArchivedBefore', '')]
    .map(function (v) { return String(v).slice(0, 10); }).filter(isDate_).sort();
  return s.length ? s[s.length - 1] : '2000-01-01';
}
/** Everything needed to work out day states between two dates. */
function ctx_(from, to) {
  const days = {};
  readSince_(SH.DAYS, from).forEach(function (d) { if (d.Date >= from && d.Date <= to) days[d.UserID + '|' + d.Date] = d; });
  return { from: from, to: to, today: today_(), days: days, hol: holidayMap_(), offs: weeklyOff_(), lv: leaveMap_(), starts: {} };
}
/*
 * Day status (DayLog.Status) through the day:
 *   Planned -> PlanSubmitted -> PlanApproved -> Reported -> Approved
 *   (PlanReturned: plan sent back for changes; Returned: completion sent back for correction)
 */
const CODE_LABEL_ = {
  P: 'Plan written, not submitted', Q: 'Plan waiting for approval', B: 'Plan returned for changes', V: 'Plan approved, completion pending',
  R: 'Completion waiting for approval', A: 'Day approved', T: 'Completion returned for correction',
  U: 'Plan not approved in time', S: 'Completion not updated', N: 'No task updated', O: 'Plan not written yet',
  L: 'On leave', H: 'Holiday', F: 'Work added ahead', '-': ''
};
const PLAN_CODE_ = { Planned: 'P', PlanSubmitted: 'Q', PlanReturned: 'B', PlanApproved: 'V' };
/** State of one person on one date. code: A R T P S N O L H F - */
function stateOf_(x, date, c) {
  const st = { date: date, code: '-', label: '', holiday: '', leave: '', extra: false, day: null };
  if (!c.starts[x.UserID]) c.starts[x.UserID] = startOf_(x);
  const day = c.days[x.UserID + '|' + date] || null, has = !!day && Number(day.Tasks) > 0;
  st.day = day;
  st.holiday = holidayName_(date, x, c);
  const lv0 = leaveOn_(c.lv, x.UserID, date), lv = lv0 && !lv0.HalfDay ? lv0 : null;
  st.halfLeave = lv0 && lv0.HalfDay ? lv0.HalfDay + ' (' + lv0.LeaveType + ')' : '';   // half-day leave: still a working day
  st.halfLeaveId = lv0 && lv0.HalfDay ? lv0.LeaveID : '';
  st.leave = lv ? lv.LeaveType : '';
  st.leaveId = lv ? lv.LeaveID : '';
  if (date < c.starts[x.UserID] && !has) return st;
  if (has) {
    if (date > c.today) st.code = 'F';
    else st.code = { Approved: 'A', Reported: 'R', Returned: 'T' }[day.Status] ||
      (date < c.today ? (day.Status === 'PlanSubmitted' ? 'U' : 'S') : (PLAN_CODE_[day.Status] || 'P'));
    st.extra = !!(st.holiday || st.leave);       // worked on a holiday or a leave day
  } else if (lv) st.code = 'L';
  else if (st.holiday) st.code = 'H';
  else if (date > c.today) st.code = '-';
  else st.code = date < c.today ? 'N' : 'O';
  st.label = CODE_LABEL_[st.code] + (st.code === 'L' ? ' (' + st.leave + ')' : (st.code === 'H' ? ': ' + st.holiday : ''));
  if (has && day.PlanApprovedBy === NOAPPR_) { st.planNotApproved = true; st.label = st.code === 'V' ? 'Morning plan not approved: evening report pending' : st.code === 'S' ? 'Morning plan not approved: report not sent' : st.label + ' (without approval of the morning plan)'; }
  if (has && day.PlanApprovedBy === NOPLAN_) { st.noPlan = true; if (st.code === 'V' || st.code === 'S') st.label = st.code === 'V' ? 'No morning plan: evening report pending' : 'No morning plan: report not sent'; else st.label += ' (no morning plan)'; }
  if (st.halfLeave) st.label = (st.label ? st.label + ' · ' : '') + 'Half-day leave, ' + st.halfLeave.split(' (')[0].toLowerCase();
  return st;
}
function blankStats_() {
  return { days: 0, work: 0, counted: 0, reported: 0, approved: 0, waiting: 0, returned: 0, missed: 0, notUpdated: 0,
    leave: 0, holiday: 0, holidayWork: 0, leaveWork: 0, late: 0, tasks: 0, done: 0, partly: 0, notDone: 0, open: 0, planNotApproved: 0,
    target: 0, achDone: 0, achPartly: 0, unplanned: 0, unplannedDone: 0,
    planSub: 0, planOnTime: 0, repSub: 0, repOnTime: 0 };
}
/** On time: plan submitted by the plan time (PlanBy); completion report sent the same day
 *  (or, when the approver approved the plan late, on the day of that approval). */
function onTime_(day) {
  const o = { planSub: false, planOnTime: false, repSub: false, repOnTime: false };
  if (!day) return o;
  if (day.PlannedOn) { o.planSub = true; o.planOnTime = day.PlanLate !== 'Y'; }
  if (day.ReportedOn) {
    o.repSub = true;
    const rd = String(day.ReportedOn).slice(0, 10), ad = String(day.PlanApprovedOn || '').slice(0, 10);
    o.repOnTime = rd <= day.Date || (ad > day.Date && rd <= ad);
  }
  return o;
}
function addStat_(s, st, today) {
  if (st.code === '-' || st.code === 'F') return;
  s.days++;
  if (st.code === 'L') { s.leave++; return; }
  if (st.code === 'H') { s.holiday++; return; }
  const off = st.extra, done = st.code === 'A' || st.code === 'R' || st.code === 'T';
  if (off) {                       // worked on a holiday or a leave day: shown, but not counted as a working day
    if (st.holiday) { s.holiday++; s.holidayWork++; } else { s.leave++; s.leaveWork++; }
  } else s.work++;
  if (st.code === 'U') s.planNotApproved++;                 // the approver did not approve the plan: not the staff member's miss
  else if (!off && (st.date < today || done)) s.counted++;
  if (done) { s.reported++; if (st.code === 'A') s.approved++; if (st.code === 'R') s.waiting++; if (st.code === 'T') s.returned++; }
  if (st.code === 'N') s.missed++;
  if (st.code === 'S') s.notUpdated++;
  if (st.day && Number(st.day.Tasks) > 0) {
    s.tasks += Number(st.day.Tasks) || 0; s.done += Number(st.day.Done) || 0; s.partly += Number(st.day.Partly) || 0;
    s.notDone += Number(st.day.NotDone) || 0; s.open += Number(st.day.Open) || 0;
    if (st.day.PlanLate === 'Y') s.late++;
    const ot = onTime_(st.day);
    if (ot.planSub) { s.planSub++; if (ot.planOnTime) s.planOnTime++; }
    if (ot.repSub) { s.repSub++; if (ot.repOnTime) s.repOnTime++; }
    const t = dayTarget_(st.day);
    s.target += t.target; s.achDone += t.done; s.achPartly += t.partly; s.unplanned += t.unplanned; s.unplannedDone += t.unplannedDone;
  }
}
/** Target and achievement of one day (older rows without the new counts: all tasks count as planned). */
function dayTarget_(d) {
  if (!d) return { target: 0, done: 0, partly: 0, unplanned: 0, unplannedDone: 0 };
  if (d.PlannedTasks === '' || d.PlannedTasks === undefined)
    return { target: Number(d.Tasks) || 0, done: Number(d.Done) || 0, partly: Number(d.Partly) || 0, unplanned: 0, unplannedDone: 0 };
  return { target: Number(d.PlannedTasks) || 0, done: Number(d.PlannedDone) || 0, partly: Number(d.PlannedPartly) || 0,
    unplanned: Number(d.Unplanned) || 0, unplannedDone: Number(d.UnplannedDone) || 0 };
}
function mergeStats_(a, b) { Object.keys(a).forEach(function (k) { if (typeof a[k] === 'number' && typeof b[k] === 'number') a[k] += b[k]; }); return a; }
function finStats_(s) {
  const ok = s.counted - s.missed - s.notUpdated;
  s.compliance = s.counted ? Math.round(ok / s.counted * 1000) / 10 : null;          // working days with status updated
  s.approvalRate = s.reported ? Math.round(s.approved / s.reported * 1000) / 10 : null;
  s.donePct = s.tasks ? Math.round(s.done / s.tasks * 1000) / 10 : null;
  // achievement against the plan: Done counts 1, Partly done counts 1/2
  s.achieved = s.achDone + s.achPartly / 2;
  s.achievement = s.target ? Math.round(s.achieved / s.target * 1000) / 10 : null;
  s.unplannedPct = (s.target + s.unplanned) ? Math.round(s.unplanned / (s.target + s.unplanned) * 1000) / 10 : null;
  return s;
}
function dayBrief_(d) {
  if (!d) return null;
  return { id: d.DayID, date: d.Date, status: d.Status, dayType: d.DayType, tasks: Number(d.Tasks) || 0, done: Number(d.Done) || 0,
    partly: Number(d.Partly) || 0, notDone: Number(d.NotDone) || 0, open: Number(d.Open) || 0, plannedOn: d.PlannedOn, planLate: d.PlanLate === 'Y',
    reportedOn: d.ReportedOn, planApprovedBy: d.PlanApprovedBy, planApprovedOn: d.PlanApprovedOn, reviewedBy: d.ReviewedBy,
    reviewedOn: d.ReviewedOn, comment: d.Comment, planComment: d.PlanComment, sendAsked: d.SendAsked === 'Y' };
}
function stBrief_(st) { return { date: st.date, code: st.code, label: st.label, holiday: st.holiday, leave: st.leave, extra: st.extra, halfLeave: st.halfLeave || '', noPlan: !!st.noPlan, planNotApproved: !!st.planNotApproved }; }

// =================== DAILY TASKS ===================
function requireDiary_(u) { if (!ri_(u.Role).diary) throw new Error('Your post does not keep a daily diary.'); }
function dayId_(uid, date) { return uid + '-' + date.replace(/-/g, ''); }
function tasksOfDay_(dayId, date) {
  return readSince_(SH.TASKS, date).filter(function (t) { return t.DayID === dayId && t.Removed !== 'Y'; })
    .sort(function (a, b) { return a._row - b._row; });
}
function taskBrief_(t, day) {
  return { id: t.TaskID, title: t.Title, details: t.Details, place: t.Place, addedBy: t.AddedByName, bySupervisor: t.BySupervisor === 'Y',
    addedOn: t.AddedOn, status: t.WorkStatus, activity: t.Activity, outcome: t.Outcome, updatedOn: t.UpdatedOn, file: t.FileId ? t.FileName : '',
    planOK: planOK_(t), category: t.Category, sub: t.SubCategory, placeType: t.PlaceType, unplanned: isUnplanned_(t, day),
    timeFrom: t.TimeFrom, timeTo: t.TimeTo, time: timeText_(t), timeNeeded: timeNeeded_(t.Category),
    carried: !!t.CarriedFrom, since: t.FirstDate || '', carriedOn: !!t.CarriedTo };
}
/** A task is in the approved plan (older entries that already have a status count as approved). */
/** Work added after the plan was approved = work outside the plan. Older rows: judged by the time it was added. */
function isUnplanned_(t, day) {
  if (t.Unplanned === 'Y') return true;
  if (t.Unplanned === 'N') return false;
  return !!(day && day.PlanApprovedOn && t.AddedOn && t.AddedOn > day.PlanApprovedOn);
}
/** "10:00 AM to 1:00 PM" from the stored 24-hour times. */
function fmtTime_(hm) {
  if (!/^\d{2}:\d{2}$/.test(String(hm || ''))) return '';
  const h = Number(hm.slice(0, 2)), mm = hm.slice(3, 5);
  return ((h % 12) || 12) + ':' + mm + (h < 12 ? ' AM' : ' PM');
}
function timeText_(t) { return t.TimeFrom && t.TimeTo ? fmtTime_(t.TimeFrom) + ' to ' + fmtTime_(t.TimeTo) : ''; }
function planOK_(t) { return t.PlanOK === 'Y' || !!t.WorkStatus; }
function findDay_(dayId, date) {
  if (!isDate_(date)) throw new Error('Day not found.');
  const d = readSince_(SH.DAYS, date).find(function (x) { return x.DayID === dayId; });
  if (!d) throw new Error('Day not found.');
  return d;
}
function findTask_(taskId, date) {
  if (!isDate_(date)) throw new Error('Task not found.');
  const t = readSince_(SH.TASKS, date).find(function (x) { return x.TaskID === taskId && x.Removed !== 'Y'; });
  if (!t) throw new Error('Task not found.');
  return t;
}
/** The DayLog row of person x for a date; created if missing. */
function ensureDay_(x, date, st) {
  if (st.day) return st.day;
  const d = {
    DayID: dayId_(x.UserID, date), Date: date, UserID: x.UserID, UserName: x.Name, Role: x.Role, DistrictCode: x.DistrictCode || '',
    BlockCode: x.BlockCode || '', Org: ri_(x.Role).org, DayType: st.holiday ? 'Worked on holiday' : (st.leave ? 'Worked on leave day' : 'Working day'),
    Status: 'Planned', Tasks: 0, Done: 0, Partly: 0, NotDone: 0, Open: 0, PlannedOn: '', PlanLate: 'N', LastUpdated: now_()
  };
  d._row = append_(SH.DAYS, d);
  return d;
}
function newTask_(day, x, by, v, bySup, planOK, extra) {
  const t = { TaskID: uid_('W'), DayID: day.DayID, Date: day.Date, UserID: x.UserID, UserName: x.Name, Title: v.title, Details: v.details,
    Place: v.place, AddedBy: by.UserID, AddedByName: by.Name, AddedOn: now_(), BySupervisor: bySup ? 'Y' : 'N', WorkStatus: '',
    Activity: '', Outcome: '', UpdatedOn: '', FileId: '', FileName: '', Removed: '', PlanOK: planOK ? 'Y' : '', PlanOKBy: planOK ? by.Name : '',
    Category: v.category || '', SubCategory: v.sub || '', PlaceType: v.placeType || '',
    Unplanned: day.PlanApprovedBy && ['PlanApproved', 'Returned', 'Reported', 'Approved'].indexOf(day.Status) >= 0 ? 'Y' : 'N' };
  if (extra) Object.keys(extra).forEach(function (k) { t[k] = extra[k]; });
  append_(SH.TASKS, t);
  return t;
}
function taskInput_(d) {
  const v = { title: txt_(d.title, 200), details: txt_(d.details, 1500), place: txt_(d.place, 150),
    category: txt_(d.category, 80), sub: txt_(d.sub, 80), placeType: txt_(d.placeType, 60) };
  const tree = taskTypeTree_(true);
  if (tree.length) {
    const c = tree.find(function (x) { return x.category === v.category; });
    if (!c) throw new Error('Choose the type of task.');
    if (c.subs.length && v.sub && c.subs.indexOf(v.sub) < 0) throw new Error('Choose the sub-type from the list.');
    if (c.subs.length && !v.sub) throw new Error('Choose the sub-type of the task.');
  }
  const places = placeOptions_();
  if (places.length && v.placeType && places.indexOf(v.placeType) < 0) throw new Error('Choose the place from the list.');
  if (!v.title) v.title = v.sub || v.category;        // the description is optional when a type is chosen
  if (v.title.length < 3) throw new Error('Write the task (at least 3 characters).');
  if (/^other/i.test(v.category) && txt_(d.title, 200).length < 3) throw new Error('For "Other", write what the task is.');
  if (/^other/i.test(v.sub) && txt_(d.title, 200).length < 3) throw new Error('For the sub-type "Other", write what the task is.');
  if (/^other/i.test(v.placeType) && v.place.length < 2) throw new Error('For the place "Other", write the place.');
  if (isOfficePlace_(v.placeType)) v.place = '';        // office: no CLF / VO
  return v;
}

// =================== TASK TYPES AND PLACES (lists for the dropdowns, kept by the Admin) ===================
const DEFAULT_PLACES_ = 'SMMU, DMMU, BMMU, Field visit';
const DEFAULT_TYPES_ = [
  ['Meeting', ['Review meeting', 'SHG / VO meeting', 'CLF meeting', 'PG / PE meeting', 'Convergence meeting with line department', 'Gram Panchayat meeting', 'Bank meeting']],
  ['Field visit', ['SHG / VO visit', 'PG / PE visit', 'Farm / demonstration plot visit', 'Livestock unit visit', 'Beneficiary verification', 'Monitoring visit']],
  ['Training / capacity building', ['CRP / PRP training', 'PG member training', 'Farmer training', 'Livestock rearing training', 'Exposure visit', 'Training attended']],
  ['Farm livelihood activity', ['Crop demonstration', 'Seed / input distribution', 'Nursery', 'Natural / organic farming', 'Horticulture', 'Irrigation / water use']],
  ['Livestock activity', ['Vaccination camp', 'Deworming', 'Livestock insurance', 'Shed / housing', 'Fodder development', 'Animal distribution']],
  ['PG / enterprise support', ['PG formation', 'Business plan', 'Market linkage', 'Fund / loan release', 'Bank linkage', 'Records and books of account']],
  ['Report / documentation', ['Monthly progress report (MPR)', 'MIS / data entry', 'Proposal / DPR preparation', 'Case study / success story', 'Letter / correspondence']],
  ['Office work', ['Planning', 'Procurement', 'Accounts / bills', 'Staff coordination']],
  ['Other', []]
];
function taskTypeRows_() {
  let rows = read_(SH.TYPES);
  if (!rows.length) {                                          // first use: fill the starting list
    withLock_(function () {
      if (read_(SH.TYPES).length) return;
      let n = 0;
      DEFAULT_TYPES_.forEach(function (c, i) {
        append_(SH.TYPES, { Category: c[0], SubCategory: '', Order: String((i + 1) * 100), Active: 'Y' });
        c[1].forEach(function (sub, k) { append_(SH.TYPES, { Category: c[0], SubCategory: sub, Order: String((i + 1) * 100 + k + 1), Active: 'Y' }); n++; });
      });
    });
    rows = read_(SH.TYPES);
  }
  return rows;
}
/** [{category, subs:[...], active, order}] in display order. */
/** Rename a type of task or a sub-type. Tasks already written with the old name get the new name too. */
function renameTaskType_(u, d) {
  requireAdmin_(u);
  const cat = String(d.category || ''), sub = String(d.sub || ''), name = txt_(d.name, 80);
  if (name.length < 2) throw new Error('Write the new name.');
  return withLock_(function () {
    const rows = taskTypeRows_();
    const mine = rows.filter(function (r) { return r.Category === cat && (sub ? r.SubCategory === sub : true); });
    if (!mine.length) throw new Error('Not found. Refresh the page.');
    if (name === (sub || cat)) return { changed: 0 };
    const clash = sub
      ? rows.some(function (r) { return r.Category === cat && (r.SubCategory || '').toLowerCase() === name.toLowerCase() && r.SubCategory !== sub; })
      : rows.some(function (r) { return !r.SubCategory && r.Category.toLowerCase() === name.toLowerCase() && r.Category !== cat; });
    if (clash) throw new Error('"' + name + '" already exists' + (sub ? ' under "' + cat + '".' : '.'));
    mine.forEach(function (r) { patch_(SH.TYPES, r._row, sub ? { SubCategory: name } : { Category: name }); });
    const changed = renameInTasks_(cat, sub, name);
    audit_(u.UserID, 'TASK_TYPE_RENAMED', cat + (sub ? ' > ' + sub : '') + ' -> ' + name + ' (' + changed + ' tasks)');
    return { changed: changed };
  });
}
/** Changes the type / sub-type name on tasks already written (reads and writes only those two columns). */
function renameInTasks_(cat, sub, name) {
  const h = HEADERS[SH.TASKS], ci = h.indexOf('Category'), si = h.indexOf('SubCategory'), s = sheet_(SH.TASKS), n = s.getLastRow() - 1;
  if (n < 1) return 0;
  const lo = Math.min(ci, si), w = Math.abs(si - ci) + 1;
  const rg = s.getRange(2, lo + 1, n, w), v = rg.getValues();
  let changed = 0;
  v.forEach(function (row) {
    const c = String(row[ci - lo]), sc = String(row[si - lo]);
    if (c !== cat) return;
    if (sub) { if (sc === sub) { row[si - lo] = name; changed++; } }
    else { row[ci - lo] = name; changed++; }
  });
  if (changed) { rg.setNumberFormat('@').setValues(v); forget_(SH.TASKS); }
  return changed;
}
/** Delete a type (with all its sub-types) or one sub-type from the list. Tasks already written keep their names. */
function deleteTaskType_(u, d) {
  requireAdmin_(u);
  const cat = String(d.category || ''), sub = String(d.sub || '');
  return withLock_(function () {
    const rows = taskTypeRows_().filter(function (r) { return r.Category === cat && (sub ? r.SubCategory === sub : true); });
    if (!rows.length) throw new Error('Not found. Refresh the page.');
    if (!sub && taskTypeRows_().filter(function (r) { return !r.SubCategory; }).length <= 1) throw new Error('At least one type of task must remain.');
    deleteRows_(SH.TYPES, rows.map(function (r) { return r._row; }));
    audit_(u.UserID, 'TASK_TYPE_DELETED', cat + (sub ? ' > ' + sub : ' (with ' + (rows.length - 1) + ' sub-types)'));
    return true;
  });
}
function taskTypeTree_(activeOnly) {
  const cats = {}, out = [];
  taskTypeRows_().slice().sort(function (a, b) { return (Number(a.Order) || 9999) - (Number(b.Order) || 9999); }).forEach(function (r) {
    if (!r.Category) return;
    let c = cats[r.Category];
    if (!c) { c = cats[r.Category] = { category: r.Category, subs: [], inactiveSubs: [], active: true, order: Number(r.Order) || 9999 }; out.push(c); }
    if (!r.SubCategory) { if (r.Active === 'N') c.active = false; return; }
    if (r.Active === 'N') c.inactiveSubs.push(r.SubCategory); else c.subs.push(r.SubCategory);
  });
  return out.filter(function (c) { return !activeOnly || c.active; });
}
function placeOptions_() {
  const v = String(getSetting_('PlaceOptions', DEFAULT_PLACES_));
  const L = v.split(/[,;\n]/).map(function (x) { return x.trim(); }).filter(Boolean);
  if (L.length && !L.some(function (x) { return /^other/i.test(x); })) L.push('Other');    // always a choice to write any other place
  return L;
}
/** Office places (SMMU, DMMU, BMMU): no CLF / VO is asked. */
function isOfficePlace_(p) { return /^(SMMU|DMMU|BMMU)\b/i.test(String(p || '').trim()); }
function listTaskTypes_(u) { requireAdmin_(u); return { tree: taskTypeTree_(false), places: placeOptions_().join(', ') }; }
/** Admin adds a task type (sub empty) or a sub-type under a type. */
function saveTaskType_(u, d) {
  requireAdmin_(u);
  const cat = txt_(d.category, 80), sub = txt_(d.sub, 80);
  if (cat.length < 2) throw new Error('Write the type of task.');
  return withLock_(function () {
    const rows = taskTypeRows_();
    if (rows.some(function (r) { return r.Category.toLowerCase() === cat.toLowerCase() && (r.SubCategory || '').toLowerCase() === sub.toLowerCase(); }))
      throw new Error(sub ? '"' + sub + '" is already under "' + cat + '".' : 'The type "' + cat + '" already exists.');
    const catRow = rows.find(function (r) { return r.Category.toLowerCase() === cat.toLowerCase() && !r.SubCategory; });
    const name = catRow ? catRow.Category : cat;
    if (!catRow) {
      const cats = rows.filter(function (r) { return !r.SubCategory; });
      const other = cats.find(function (r) { return /^other$/i.test(r.Category); });
      let order = cats.reduce(function (m, r) { return Math.max(m, Number(r.Order) || 0); }, 0) + 100;
      if (other) {                                          // new types go just before "Other"
        order = Number(other.Order) || order;
        rows.filter(function (r) { return r.Category === other.Category; }).forEach(function (r) { patch_(SH.TYPES, r._row, { Order: String((Number(r.Order) || 0) + 100) }); });
      }
      append_(SH.TYPES, { Category: name, SubCategory: '', Order: String(order), Active: 'Y' });
    }
    if (sub) {
      const now = taskTypeRows_().filter(function (r) { return r.Category === name; });
      const top = now.reduce(function (m, r) { return Math.max(m, Number(r.Order) || 0); }, 0);
      append_(SH.TYPES, { Category: name, SubCategory: sub, Order: String(top + 1), Active: 'Y' });
    }
    audit_(u.UserID, 'TASK_TYPE_ADDED', name + (sub ? ' > ' + sub : ''));
    return true;
  });
}
/** Hide or show a type or sub-type (old entries keep their names). */
function setTaskTypeActive_(u, d) {
  requireAdmin_(u);
  const cat = String(d.category || ''), sub = String(d.sub || '');
  return withLock_(function () {
    const r = taskTypeRows_().find(function (x) { return x.Category === cat && (x.SubCategory || '') === sub; });
    if (!r) throw new Error('Not found.');
    patch_(SH.TYPES, r._row, { Active: d.active ? 'Y' : 'N' });
    audit_(u.UserID, 'TASK_TYPE_' + (d.active ? 'SHOWN' : 'HIDDEN'), cat + (sub ? ' > ' + sub : ''));
    return true;
  });
}
function savePlaces_(u, d) {
  requireAdmin_(u);
  const list = String(d.value || '').split(/[,;\n]/).map(function (x) { return x.trim(); }).filter(Boolean);
  if (!list.length) throw new Error('Write at least one place.');
  return withLock_(function () { setSetting_('PlaceOptions', list.join(', ')); audit_(u.UserID, 'PLACES', list.join(', ')); return true; });
}
/**
 * Counts the tasks of a day and moves its status.
 * auto: when every task has a status, a day in "Planned" goes to "Reported" (to the approver).
 */
/**
 * Pending completion reports: an earlier working day (last 7 days) whose plan was approved but whose
 * completion report was never sent. It must be sent before today's plan can be submitted.
 */
const PENDING_DAYS_ = 7;
/** Morning plan deadline: after PlanBy (11:00) the plan cannot be submitted. The day then runs without a plan:
 *  the work done is entered in the evening and all of it counts as work outside the plan. */
const NOPLAN_ = 'No morning plan';
const NOAPPR_ = 'Morning plan not approved';   // plan sent but not approved in time: evening report sent without plan approval
/** The completion report is sent only when the staff member clicks "Send" (setting AutoSendReport = Y restores the old automatic sending). */
function autoSend_() { return String(getSetting_('AutoSendReport', 'N')).toUpperCase() === 'Y'; }
/** Plan time as 'HH:mm'. A time typed straight into the Settings tab is stored by Sheets as a date-time
 *  (for example 30-12-1899 11:00), which must not be compared as text: read the cell as shown and save it back as text. */
function planBy_() {
  if (PLANBY_MEMO_) return PLANBY_MEMO_;
  let v = String(getSetting_('PlanBy', '11:00'));
  if (!/^\d{1,2}:\d{2}$/.test(v)) {
    try {
      const r = read_(SH.SETTINGS).find(function (o) { return o.Key === 'PlanBy'; });
      if (r) { const shown = sheet_(SH.SETTINGS).getRange(r._row, 2).getDisplayValue(); if (/\d{1,2}:\d{2}/.test(shown)) v = shown; }
    } catch (e) { }
    const m = String(v).match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?\s*$/) || String(v).match(/(\d{1,2}):(\d{2})/);
    let h = m ? +m[1] : 11; const mi = m ? m[2] : '00', ap = m && m[3] ? m[3].toUpperCase() : '';
    if (ap === 'PM' && h < 12) h += 12; if (ap === 'AM' && h === 12) h = 0;
    const fixed = (h < 10 ? '0' : '') + h + ':' + mi;
    try { setSetting_('PlanBy', fixed); } catch (e) { }
    v = fixed;
  } else if (v.length === 4) v = '0' + v;
  PLANBY_MEMO_ = v;
  return v;
}
function planTimeOver_() { return nowTime_() > planBy_(); }
function planByText_() { const p = planBy_().split(':'), h = +p[0]; return (h % 12 || 12) + ':' + p[1] + (h < 12 ? ' AM' : ' PM'); }
/** Switch today's day to "no morning plan": draft tasks become work outside the plan that can be completed. */
function startNoPlanDay_(u, today, st) {
  const day = ensureDay_(u, today, st);
  if (day.Status !== 'Planned' && day.Status) return day;
  patch_(SH.DAYS, day._row, { Status: 'PlanApproved', PlanApprovedBy: NOPLAN_, PlanApprovedOn: now_(), PlannedOn: '', PlanLate: '', LastUpdated: now_() });
  tasksOfDay_(day.DayID, today).forEach(function (t) { patch_(SH.TASKS, t._row, { PlanOK: 'Y', PlanOKBy: NOPLAN_, Unplanned: 'Y' }); });
  refreshDay_(day.DayID, today, false);                          // recount: everything is now outside the plan
  audit_(u.UserID, 'NO_PLAN_DAY', today);
  return findDay_(day.DayID, today);
}
function myDays_(userId, from, to) {
  return readSince_(SH.DAYS, from).filter(function (dy) { return dy.UserID === userId && dy.Date >= from && dy.Date <= to; })
    .sort(function (a, b) { return a.Date < b.Date ? -1 : 1; });
}
function pendingFrom_(today) {                       // the rule applies from the day it was installed (setting PendingRuleFrom)
  const f = String(getSetting_('PendingRuleFrom', '')).slice(0, 10), w = addDays_(today, -PENDING_DAYS_);
  return isDate_(f) && f > w ? f : w;
}
/**
 * Optional advance plan: once today's completion report is sent (or approved), the staff member may write and submit
 * the plan of the next working day (weekly off, holidays and full-day leave are skipped). '' when not open.
 */
function nextPlanDate_(u) {
  const today = today_(), c = ctx_(today, addDays_(today, 12)), st = stateOf_(u, today, c);
  if (!st.day || ['Reported', 'Approved'].indexOf(st.day.Status) < 0) return '';
  for (let i = 1; i <= 12; i++) {
    const dt = addDays_(today, i), s2 = stateOf_(u, dt, c);
    if (s2.day && Number(s2.day.Tasks) > 0) return dt;          // already has work (added ahead or planned): that day
    if (s2.holiday || s2.leave) continue;
    return dt;
  }
  return '';
}
function advDate_(u, d) {
  const dt = d && isDate_(String(d.date || '')) ? String(d.date) : '';
  if (!dt || dt <= today_()) return '';
  if (dt !== nextPlanDate_(u)) throw new Error('The plan of the next working day can be written only after today\'s completion report is sent.');
  return dt;
}
function pendingReports_(userId, today) {
  return myDays_(userId, pendingFrom_(today), addDays_(today, -1)).filter(function (dy) {
    return dy.Status === 'PlanApproved' && dy.PlanApprovedBy && Number(dy.Tasks) > 0;
  });
}
/** Earlier late (pending) reports not yet approved: the report of `date` waits until they are approved. */
function heldBy_(userId, date) {
  return myDays_(userId, pendingFrom_(date), addDays_(date, -1)).filter(function (dy) {
    if (!dy.PlanApprovedBy || !(Number(dy.Tasks) > 0)) return false;
    if (dy.Status === 'PlanApproved') return true;                                   // not sent at all
    const late = String(dy.ReportedOn || '').slice(0, 10) > dy.Date;                 // sent after its day
    return late && (dy.Status === 'Reported' || dy.Status === 'Returned');
  });
}
/** After an earlier pending report is approved, send any later report that was complete and waiting. */
function clearCarryCheck_(userId) { try { CacheService.getScriptCache().remove('CF_' + userId + '_' + today_()); } catch (e) { } }
function releaseHeld_(userId, fromDate) {
  myDays_(userId, fromDate, today_()).forEach(function (dy) {
    if (dy.Status === 'PlanApproved' && (dy.SendAsked === 'Y' || autoSend_()) && Number(dy.Tasks) > 0 && Number(dy.Open) === 0 && !heldBy_(userId, dy.Date).length) refreshDay_(dy.DayID, dy.Date, true);
  });
}
function refreshDay_(dayId, date, auto) {
  const day = findDay_(dayId, date), ts = tasksOfDay_(dayId, date);
  const n = { Tasks: ts.length, Done: 0, Partly: 0, NotDone: 0, Open: 0 };
  ts.forEach(function (t) {
    if (t.WorkStatus === 'Done') n.Done++; else if (t.WorkStatus === 'Partly done') n.Partly++;
    else if (t.WorkStatus === 'Not done') n.NotDone++; else n.Open++;
  });
  const waiting = ts.filter(function (t) { return !planOK_(t); }).length;    // tasks not yet in the approved plan
  // target = tasks in the plan; work added after the plan was submitted is counted separately
  n.PlannedTasks = 0; n.PlannedDone = 0; n.PlannedPartly = 0; n.Unplanned = 0; n.UnplannedDone = 0;
  ts.forEach(function (t) {
    if (isUnplanned_(t, day)) { n.Unplanned++; if (t.WorkStatus === 'Done' || t.WorkStatus === 'Partly done') n.UnplannedDone++; }
    else { n.PlannedTasks++; if (t.WorkStatus === 'Done') n.PlannedDone++; else if (t.WorkStatus === 'Partly done') n.PlannedPartly++; }
  });
  const ch = Object.assign({ LastUpdated: now_() }, n), cur = day.Status;
  let reported = false;
  if ((cur === 'PlanApproved' || cur === 'Reported') && waiting > 0) {
    ch.Status = 'PlanSubmitted';                                             // new work added after approval goes for approval
    const x = findUser_(day.UserID);
    if (x) approversOf_(x).forEach(function (id) { notify_(id, 'New work to approve: ' + day.UserName, 'New work was added to the plan of ' + day.UserName + ' for ' + date + '. Please approve it.'); });
  } else if (cur === 'Reported' && n.Open > 0) ch.Status = 'PlanApproved';
  else if (cur === 'PlanApproved' && auto && n.Tasks > 0 && n.Open === 0 && !heldBy_(day.UserID, date).length) {
    clearCarryCheck_(day.UserID);
    const x = findUser_(day.UserID), appr = x ? approversOf_(x) : [];
    ch.Status = 'Reported'; ch.ReportedOn = day.ReportedOn || now_(); reported = true;   // first submission counts for on time
    if (!appr.length) { ch.Status = 'Approved'; ch.ReviewedBy = 'No approval needed'; ch.ReviewerID = ''; ch.ReviewedOn = now_(); }
    else appr.forEach(function (id) { notify_(id, 'Completion report to approve: ' + day.UserName, day.UserName + ' updated the completion of ' + n.Tasks + ' task(s) for ' + date + '. Please review and approve.'); });
  }
  patch_(SH.DAYS, day._row, ch);
  return { status: ch.Status || cur, reported: reported, counts: n };
}
/** Puts every task of the day into the approved plan. */
/** Morning approval: every task approved with the plan is planned work (not "outside the plan"). */
function approvePlanTasks_(day, byName) {
  tasksOfDay_(day.DayID, day.Date).forEach(function (t) {
    const ch = {};
    if (t.PlanOK !== 'Y') { ch.PlanOK = 'Y'; ch.PlanOKBy = byName; }
    if (t.Unplanned !== 'N') ch.Unplanned = 'N';
    if (Object.keys(ch).length) patch_(SH.TASKS, t._row, ch);
  });
}

/** Today's diary of the logged-in person, with the last 14 days. */
/**
 * Work left "Not done" or "Partly done" in a submitted completion report is added to the next day's plan
 * automatically, again and again, until it is done. Runs when the staff member opens My day while today's plan is still a draft.
 */
function carryForward_(u, today, adv) {
  const ck = 'CF_' + u.UserID + '_' + today, cache = CacheService.getScriptCache();
  if (cache.get(ck)) return 0;                                                        // already checked today
  const st0 = stateOf_(u, today, ctx_(adv ? today_() : today, today));
  if (st0.day && ['Planned', 'PlanReturned'].indexOf(st0.day.Status) < 0) { cache.put(ck, '1', 21600); return 0; }   // today's plan already sent
  if (!adv && !st0.day && (st0.leave || st0.holiday || st0.code === '-')) return 0;       // not a working day: wait
  const from = addDays_(today, -45);
  // cheap check on the day log: any submitted day with Not done / Partly done work?
  const cand = {};
  readSince_(SH.DAYS, from).forEach(function (dy) {
    if (dy.UserID === u.UserID && dy.Date < today && (dy.Status === 'Reported' || dy.Status === 'Approved') && (Number(dy.NotDone) > 0 || Number(dy.Partly) > 0)) cand[dy.DayID] = 1;
  });
  if (!Object.keys(cand).length) { cache.put(ck, '1', 3600); return 0; }
  const pick = function (rows) {
    return rows.filter(function (t) {
      return cand[t.DayID] && t.UserID === u.UserID && t.Removed !== 'Y' && !t.CarriedTo && (t.WorkStatus === 'Not done' || t.WorkStatus === 'Partly done');
    });
  };
  if (!pick(readSince_(SH.TASKS, from)).length) { cache.put(ck, '1', 3600); return 0; }
  return withLock_(function () {
    const st = stateOf_(u, today, ctx_(adv ? today_() : today, today));
    if (st.day && ['Planned', 'PlanReturned'].indexOf(st.day.Status) < 0) return 0;
    forget_(SH.TASKS);
    const due = pick(readSince_(SH.TASKS, from));                                     // one fresh read inside the lock
    if (!due.length) return 0;
    const day = ensureDay_(u, today, st);
    due.forEach(function (o) {
      const by = o.BySupervisor === 'Y' ? { UserID: o.AddedBy, Name: o.AddedByName } : u;
      const nt = newTask_(day, u, by, { title: o.Title, details: o.Details, place: o.Place, category: o.Category, sub: o.SubCategory, placeType: o.PlaceType },
        o.BySupervisor === 'Y', false, { CarriedFrom: o.TaskID, FirstDate: o.FirstDate || o.Date });
      patch_(SH.TASKS, o._row, { CarriedTo: nt.TaskID });
    });
    refreshDay_(day.DayID, today, false);
    audit_(u.UserID, 'CARRIED_FORWARD', due.length + ' task(s)');
    cache.put(ck, '1', 3600);
    return due.length;
  });
}
/** A carried task whose earlier copy was corrected to Done is no longer needed. */
function dropCarried_(t) {
  const nx = readSince_(SH.TASKS, t.Date).find(function (x) { return x.TaskID === t.CarriedTo && x.Removed !== 'Y'; });
  if (!nx || nx.WorkStatus) return;
  const nd = findDay_(nx.DayID, nx.Date);
  if (nd && ['Reported', 'Approved'].indexOf(nd.Status) >= 0) return;
  patch_(SH.TASKS, nx._row, { Removed: 'Y' });
  patch_(SH.TASKS, t._row, { CarriedTo: '' });
  refreshDay_(nx.DayID, nx.Date, false);
}
function myDay_(u, d) {
  requireDiary_(u);
  let carried = 0;
  try { carried = carryForward_(u, today_()); } catch (e) { }
  const today = today_(), c = ctx_(addDays_(today, -13), addDays_(today, FUTURE_DAYS));
  const view = dayView_(u, u, today, c);
  const ms = blankStats_(), mc = ctx_(today.slice(0, 8) + '01', today);
  datesBetween_(today.slice(0, 8) + '01', today).forEach(function (dt) { addStat_(ms, stateOf_(u, dt, mc), today); });
  const td = dayTarget_(view.day ? c.days[u.UserID + '|' + today] : null);
  view.meters = { today: { target: td.target, achieved: td.done + td.partly / 2, unplanned: td.unplanned, unplannedDone: td.unplannedDone }, month: finStats_(ms) };
  view.recent = datesBetween_(addDays_(today, -13), today).reverse().map(function (dt) { return stBrief_(stateOf_(u, dt, c)); });
  view.ahead = datesBetween_(addDays_(today, 1), addDays_(today, FUTURE_DAYS)).map(function (dt) { return stateOf_(u, dt, c); })
    .filter(function (st) { return st.code === 'F'; }).map(stBrief_);
  const lm = leaveMap_()[u.UserID] || [];
  view.carriedNow = carried;
  view.pending = pendingReports_(u.UserID, today).map(function (dy) { return { date: dy.Date, tasks: Number(dy.Tasks) || 0, open: Number(dy.Open) || 0 }; });
  view.upcomingLeave = lm.filter(function (l) { return l.ToDate >= today; }).map(function (l) { return { id: l.LeaveID, from: l.FromDate, to: l.ToDate, type: l.LeaveType }; });
  const nd = nextPlanDate_(u);
  if (nd) {
    view.next = dayView_(u, u, nd, ctx_(today, nd));      // unfinished work is carried in when the first task is added
  }
  view.asg = asgOpenOf_(u);
  return view;
}
/** One person's day as seen by u. */
function getDay_(u, d) {
  const x = findUser_(String(d.userId || ''));
  if (!x || !canSeeUser_(u, x)) throw new Error('Not found.');
  const date = isDate_(d.date) ? d.date : today_();
  if (date > addDays_(today_(), FUTURE_DAYS)) throw new Error('Choose a date within the next ' + FUTURE_DAYS + ' days.');
  return dayView_(u, x, date, ctx_(date, date));
}
function dayView_(u, x, date, c) {
  const st = stateOf_(x, date, c), today = c.today, day = st.day, self = u.UserID === x.UserID, appr = isApprover_(u, x);
  const ts = day ? tasksOfDay_(day.DayID, date) : [];
  const status = day ? day.Status : '';
  const approved = status === 'Approved';
  const onLeaveOnly = !!st.leave && !(day && Number(day.Tasks) > 0);
  const draft = !day || status === 'Planned' || status === 'PlanReturned';
  const pendingDay = date < today && status === 'PlanApproved' && !!(day && day.PlanApprovedBy) && date >= addDays_(today, -PENDING_DAYS_);
  const updWindow = date === today || status === 'Returned' || pendingDay || (date < today && String(day && day.PlanApprovedOn || '').slice(0, 10) === today);
  const adv = self && date > today && draft && date === nextPlanDate_(x);    // optional advance plan of the next working day
  const can = {
    advance: adv,
    add: (self && date === today && draft && !planTimeOver_()) || adv,                     // morning plan (staff on leave or on a holiday can still write their work)
    // evening: work done outside the plan, today after plan approval, or on any returned day being corrected
    addDone: self && !!day && !!day.PlanApprovedBy && date <= today &&
      ((date === today && ['PlanApproved', 'Returned', 'Reported'].indexOf(status) >= 0) || status === 'Returned'),
    submitPlan: ((self && date === today && !planTimeOver_()) || adv) && !!day && ts.length > 0 && draft,
    reportNoAppr: self && date === today && !!day && !!day.PlannedOn && (status === 'PlanSubmitted' || status === 'PlanReturned') && planTimeOver_(),
    planTimeOver: date === today && planTimeOver_() && (!day || status === 'Planned'),
    noPlanDay: !!(day && day.PlanApprovedBy === NOPLAN_),
    noPlanWork: self && date === today && (!day || status === 'Planned') && planTimeOver_(),
    resubmit: self && !!day && status === 'Returned' && ts.length > 0,
    resubmitReady: ts.length > 0 && ts.every(function (t) { return t.WorkStatus; }),
    sendHeld: self && status === 'PlanApproved' && ts.length > 0 && ts.every(function (t) { return t.WorkStatus; }),
    cancelLeave: self && onLeaveOnly && date === today,
    approvePlan: appr && status === 'PlanSubmitted' && ts.length > 0,
    review: appr && status === 'Reported',
    addFor: isAbove_(u, x) && date >= today && date <= addDays_(today, FUTURE_DAYS) && !onLeaveOnly && !(status === 'Reported' || status === 'Approved')
  };
  const m = masters_();
  const tasks = ts.map(function (t) {
    const b = taskBrief_(t, day);
    b.canEdit = self && (date === today || adv) && draft && !t.WorkStatus && t.BySupervisor !== 'Y' && !t.CarriedFrom;
    // own extra task stuck "waiting for plan approval" on a returned day: can be removed (or completed)
    const stuck = self && status === 'Returned' && !planOK_(t) && t.BySupervisor !== 'Y';
    b.canRemove = b.canEdit || stuck || (date >= today && !self && canRemoveSeniorTask_(u, t));
    b.locked = t.BySupervisor === 'Y';
    b.canUpdate = self && !approved && status !== 'Reported' && (b.planOK || status === 'Returned') && updWindow && date <= today &&
      (!!(day && day.PlanApprovedBy) || status === 'Returned');      // the day's plan must have been approved first
    return b;
  });
  can.update = tasks.some(function (t) { return t.canUpdate; });
  return {
    date: date, today: today, weekday: WD_[weekday_(date)], user: userBrief_(x, m), self: self,
    state: stBrief_(st), day: dayBrief_(day), approvers: namesOf_(approversOf_(x)), planBy: planBy_(),
    tasks: tasks, can: can, leaveId: st.leaveId || '', isApprover: appr, noApprover: !approversOf_(x).length,
    held: self && status === 'PlanApproved' ? heldBy_(x.UserID, date).map(function (dy) { return { date: dy.Date, status: dy.Status }; }) : []
  };
}

function addTask_(u, d) {
  requireDiary_(u);
  const v = taskInput_(d), today0 = today_(), adv = advDate_(u, d), today = adv || today0;
  if (d.date && d.date !== today) throw new Error('Tasks can be written only for today. Back-dated entry is not allowed.');
  if (adv) { try { carryForward_(u, adv, true); } catch (e) { } }
  return withLock_(function () {
    const st = stateOf_(u, today, ctx_(today0, today));
    const cur = st.day ? st.day.Status : '';
    // the plan can be changed only until it is submitted (or when it is returned for changes)
    if (cur === 'Approved') throw new Error('Today\'s work is already approved.');
    if (cur === 'PlanSubmitted') throw new Error('Your plan is waiting for approval, so new tasks cannot be added now. After approval, add extra work in the evening under "Work done outside the plan".');
    if (cur && cur !== 'Planned' && cur !== 'PlanReturned') throw new Error('Your plan is already approved. Add extra work in the evening under "Work done outside the plan".');
    if (!adv && planTimeOver_()) throw new Error('PLAN_TIME_OVER|The morning plan can be written and submitted only up to ' + planByText_() + '. Enter the work you do today under "Work done outside the plan"; it will be counted as work outside the plan.');
    const day = ensureDay_(u, today, st);
    if (st.leave && day.DayType !== 'Worked on leave day' && !st.holiday) patch_(SH.DAYS, day._row, { DayType: 'Worked on leave day' });
    const t = newTask_(day, u, u, v, false, false);
    const r = refreshDay_(day.DayID, today, false);
    audit_(u.UserID, 'TASK_ADDED', t.TaskID);
    return { taskId: t.TaskID, dayStatus: r.status };
  });
}
/**
 * Evening: work done outside the approved plan. Entered already completed (status, what was done, outcome, time);
 * it is counted as unplanned work and goes for approval with the completion report.
 */
function addDoneWork_(u, d) {
  requireDiary_(u);
  const v = taskInput_(d), cp = completion_(d, ['Done', 'Partly done'], v.category), today = today_();
  const date = d.date && isDate_(String(d.date)) ? String(d.date) : today;
  if (date > today) throw new Error('Work can be added only for today.');
  return withLock_(function () {
    const st = stateOf_(u, date, ctx_(date, today));
    let day = st.day, cur = day ? day.Status : '';
    if (date !== today && cur !== 'Returned') throw new Error('Back-dated entry is not allowed. Work for an earlier day can be added only while that day is returned for correction.');
    if (date === today && (!day || cur === 'Planned') && planTimeOver_()) { day = startNoPlanDay_(u, today, st); cur = day.Status; }   // no morning plan: work outside the plan
    if (!day || ['PlanApproved', 'Returned', 'Reported'].indexOf(cur) < 0 || !day.PlanApprovedBy)
      throw new Error(cur === 'Approved' ? 'This day\'s work is already approved.' : 'Work outside the plan can be added after your plan for the day is approved.');
    const t = newTask_(day, u, u, v, false, true);
    const ch = { WorkStatus: cp.ws, Activity: cp.activity, Outcome: cp.outcome, UpdatedOn: now_(), TimeFrom: cp.tf, TimeTo: cp.tt, Unplanned: 'Y' };
    if (d.file && d.file.data) { const ev = saveEvidence_(t.TaskID, d.file); ch.FileId = ev.id; ch.FileName = ev.name; }
    const row = findTask_(t.TaskID, date);
    patch_(SH.TASKS, row._row, ch);
    const r = refreshDay_(day.DayID, date, cur === 'PlanApproved' && autoSend_());
    audit_(u.UserID, 'UNPLANNED_WORK_ADDED', t.TaskID);
    return { taskId: t.TaskID, dayStatus: r.status, reported: r.reported, open: r.counts.Open };
  });
}
/** Morning: send today's plan (own tasks and work added by seniors) for approval. */
function submitPlan_(u, d) {
  requireDiary_(u);
  const today0 = today_(), adv = advDate_(u, d), today = adv || today0;
  return withLock_(function () {
    const st = stateOf_(u, today, ctx_(today0, today)), day = st.day;
    if (!day || !(Number(day.Tasks) > 0)) throw new Error('Write at least one task first.');
    if (day.Status !== 'Planned' && day.Status !== 'PlanReturned') throw new Error((adv ? 'This' : 'Today\'s') + ' plan is already submitted.');
    if (!adv && planTimeOver_())
      throw new Error('PLAN_TIME_OVER|The morning plan can be submitted only up to ' + planByText_() + '. You can still enter the work you do today in the evening under "Work done outside the plan"; it will be counted as work outside the plan.');
    const pend = pendingReports_(u.UserID, today);
    if (pend.length) throw new Error('First send your pending completion report of ' + pend.map(function (x) { return fmtDmy_(x.Date); }).join(', ') + '. Then submit today\'s plan.');
    const late = !adv && nowTime_() > planBy_();
    const ch = { Status: 'PlanSubmitted', LastUpdated: now_() };
    if (!day.PlannedOn) { ch.PlannedOn = now_(); ch.PlanLate = late ? 'Y' : 'N'; }
    const appr = approversOf_(u);
    if (!appr.length) { ch.Status = 'PlanApproved'; ch.PlanApprovedBy = 'No approval needed'; ch.PlanApprovedOn = now_(); approvePlanTasks_(day, 'No approval needed'); }
    patch_(SH.DAYS, day._row, ch);
    appr.forEach(function (id) { notify_(id, 'Plan to approve: ' + u.Name, u.Name + ' submitted the plan for ' + today + (adv ? ' (next working day, sent in advance)' : '') + ' (' + day.Tasks + ' tasks). Please approve it.'); });
    audit_(u.UserID, adv ? 'PLAN_SUBMITTED_IN_ADVANCE' : 'PLAN_SUBMITTED', day.DayID);
    return { dayStatus: ch.Status };
  });
}
function ownOpenTask_(u, d) {
  const dt = isDate_(String(d.date || '')) && String(d.date) > today_() ? String(d.date) : today_();
  const t = findTask_(String(d.taskId || ''), dt);
  if (t.UserID !== u.UserID) throw new Error('Task not found.');
  if (t.Date !== today_() && !(t.Date > today_() && t.Date === nextPlanDate_(u))) throw new Error('Only today\'s tasks can be changed.');
  if (t.BySupervisor === 'Y') throw new Error('This work was added by ' + t.AddedByName + '. It cannot be changed or removed; update its status in the evening.');
  if (t.CarriedFrom) throw new Error('This work was not completed earlier, so it is carried forward until it is done. Only your approver or a senior can remove it.');
  if (t.WorkStatus) throw new Error('The status of this task is already updated.');
  const day = findDay_(t.DayID, t.Date);
  if (day.Status !== 'Planned' && day.Status !== 'PlanReturned') throw new Error('The plan is already submitted. Tasks can be changed only if the approver returns the plan.');
  return t;
}
function editTask_(u, d) {
  const v = taskInput_(d);
  return withLock_(function () {
    const t = ownOpenTask_(u, d);
    patch_(SH.TASKS, t._row, { Title: v.title, Details: v.details, Place: v.place, Category: v.category, SubCategory: v.sub, PlaceType: v.placeType });
    return true;
  });
}
/** Staff remove their own task (today, before status); an approver can remove a task added by a supervisor (today or later). */
function removeTask_(u, d) {
  return withLock_(function () {
    const date = isDate_(d.date) ? d.date : today_();
    let t = findTask_(String(d.taskId || ''), date);
    if (t.UserID === u.UserID) {
      const dy = findDay_(t.DayID, t.Date);
      if (!(dy.Status === 'Returned' && !planOK_(t) && t.BySupervisor !== 'Y')) t = ownOpenTask_(u, d);   // stuck extra task on a returned day may be removed
    }
    else {
      if ((t.BySupervisor !== 'Y' && !t.CarriedFrom) || !isAbove_(u, findUser_(t.UserID))) throw new Error('You cannot remove this task.');
      if (!canRemoveSeniorTask_(u, t)) throw new Error('Only ' + t.AddedByName + ' (who added this task) or a senior officer can remove it.');
      if (t.WorkStatus) throw new Error('The status of this task is already updated.');
      if (t.Date < today_()) throw new Error('Tasks of a past date cannot be removed.');
    }
    patch_(SH.TASKS, t._row, { Removed: 'Y' });
    refreshDay_(t.DayID, t.Date, autoSend_());
    audit_(u.UserID, 'TASK_REMOVED', t.TaskID);
    return true;
  });
}
/** Evening update of one task: status, what was done, outcome. Same day only (or a day returned for correction). */
/** Checks the completion fields: status, what was done, outcome, time. */
/** Time of work is required for meetings, field visits and training; optional for office and other work. */
const TIME_TYPES_RX_ = /meeting|field\s*visit|training/i;
function timeNeeded_(category) { return TIME_TYPES_RX_.test(String(category || '')); }
function completion_(d, allowed, category) {
  const ws = (allowed || WORK_STATUS).indexOf(d.status) >= 0 ? d.status : '';
  if (!ws) throw new Error(allowed ? 'Choose Done or Partly done.' : 'Choose Done, Partly done or Not done.');
  const activity = txt_(d.activity, 3000), outcome = txt_(d.outcome, 2000);
  if (activity.length < 5) throw new Error(ws === 'Not done' ? 'Write why the task was not done (at least 5 characters).' : 'Write what was done: the detail activity (at least 5 characters).');
  // the outcome is optional
  // time spent, for example 10:00 to 13:00 (needed for Done and Partly done)
  const tf = /^\d{2}:\d{2}$/.test(String(d.timeFrom || '')) ? d.timeFrom : '', tt = /^\d{2}:\d{2}$/.test(String(d.timeTo || '')) ? d.timeTo : '';
  if (ws !== 'Not done' && timeNeeded_(category) && (!tf || !tt)) throw new Error('Write the time of the work: from and to (for example 10:00 AM to 1:00 PM). Time is needed for meetings, field visits and training.');
  if ((tf || tt) && !(tf && tt)) throw new Error('Write both times: from and to.');
  if (tf && tt && tt <= tf) throw new Error('The end time must be after the start time.');
  return { ws: ws, activity: activity, outcome: outcome, tf: tf, tt: tt };
}
function updateTask_(u, d) {
  requireDiary_(u);
  const date = isDate_(d.date) ? d.date : today_();
  const pre = findTask_(String(d.taskId || ''), date);
  if (pre.UserID !== u.UserID) throw new Error('Task not found.');
  const cp = completion_(d, null, pre.Category), ws = cp.ws, activity = cp.activity, outcome = cp.outcome, tf = cp.tf, tt = cp.tt;
  const preDay = findDay_(pre.DayID, pre.Date);
  if (preDay.Status === 'Approved') throw new Error('This day is already approved.');
  if (preDay.Status === 'Reported') throw new Error('Your completion report is already with the approver.');
  if ((!planOK_(pre) || !preDay.PlanApprovedBy) && preDay.Status !== 'Returned') throw new Error('This task is not approved yet. The completion can be entered after your approver approves the plan.');
  const lateOK = String(preDay.PlanApprovedOn || '').slice(0, 10) === today_();      // plan approved late: completion allowed that day
  const pendingOK = preDay.Status === 'PlanApproved' && !!preDay.PlanApprovedBy && pre.Date >= addDays_(today_(), -PENDING_DAYS_);   // pending report of an earlier day
  if (pre.Date !== today_() && preDay.Status !== 'Returned' && !lateOK && !pendingOK) throw new Error('The completion can be entered only on the same day. Back-dated entry is not allowed.');
  if (pre.Date > today_()) throw new Error('This task is for a later date.');
  if (getSetting_('EvidenceRequired', 'N') === 'Y' && ws !== 'Not done' && !(d.file && d.file.data) && !pre.FileId) throw new Error('Attach a photo or document as evidence.');
  const ev = d.file && d.file.data ? saveEvidence_(pre.TaskID, d.file) : null;
  return withLock_(function () {
    const t = findTask_(pre.TaskID, pre.Date), day = findDay_(t.DayID, t.Date);
    if (day.Status === 'Approved') throw new Error('This day is already approved.');
    const ch = { WorkStatus: ws, Activity: activity, Outcome: outcome, UpdatedOn: now_(), TimeFrom: tf, TimeTo: tt };
    if (ev) { ch.FileId = ev.id; ch.FileName = ev.name; }
    if (t.PlanOK !== 'Y' && day.Status === 'Returned') { ch.PlanOK = 'Y'; ch.PlanOKBy = 'Entered on a returned day'; ch.Unplanned = 'Y'; }
    patch_(SH.TASKS, t._row, ch);
    if (ws === 'Done' && t.CarriedTo) dropCarried_(t);     // corrected to Done after it was carried forward: remove the copy
    const r = refreshDay_(t.DayID, t.Date, day.Status === 'PlanApproved' && autoSend_());
    audit_(u.UserID, 'TASK_STATUS', t.TaskID + ' ' + ws);
    return { dayStatus: r.status, reported: r.reported, open: r.counts.Open };
  });
}
/** After correcting a returned day, send it again for approval. */
/** After the plan time: start today's evening report without a morning plan (draft tasks become work outside the plan). */
/** Plan submitted (or returned) but not approved by the plan time, e.g. the approver is on leave:
 *  the staff member goes ahead with the evening report. The plan tasks stay as planned work. */
function reportNoApproval_(u) {
  requireDiary_(u);
  const today = today_();
  if (!planTimeOver_()) throw new Error('This can be used after ' + planByText_() + '. Until then your approver can still approve the plan.');
  return withLock_(function () {
    const st = stateOf_(u, today, ctx_(today, today)), day = st.day;
    if (!day || ['PlanSubmitted', 'PlanReturned'].indexOf(day.Status) < 0 || !day.PlannedOn) throw new Error('Today\'s plan is not waiting for approval.');
    patch_(SH.DAYS, day._row, { Status: 'PlanApproved', PlanApprovedBy: NOAPPR_, PlanApprovedOn: now_(), LastUpdated: now_() });
    tasksOfDay_(day.DayID, today).forEach(function (t) { if (t.PlanOK !== 'Y') patch_(SH.TASKS, t._row, { PlanOK: 'Y', PlanOKBy: NOAPPR_ }); });
    refreshDay_(day.DayID, today, false);
    approversOf_(u).forEach(function (id) { notify_(id, 'Report without plan approval: ' + u.Name, u.Name + '\'s plan for ' + today + ' was not approved by ' + planByText_() + '. The evening report will come to you without approval of the morning plan.'); });
    audit_(u.UserID, 'REPORT_WITHOUT_PLAN_APPROVAL', day.DayID);
    return { dayStatus: 'PlanApproved' };
  });
}
function noPlanDay_(u) {
  requireDiary_(u);
  const today = today_();
  if (!planTimeOver_()) throw new Error('Before ' + planByText_() + ' write and submit your morning plan.');
  return withLock_(function () {
    const st = stateOf_(u, today, ctx_(today, today));
    if (st.day && st.day.Status !== 'Planned') throw new Error('Today\'s plan was already submitted.');
    const day = startNoPlanDay_(u, today, st);
    return { dayStatus: day.Status };
  });
}
/** Send a completed report that was waiting for an earlier pending report to be approved. */
function sendReport_(u, d) {
  requireDiary_(u);
  const date = isDate_(d.date) ? d.date : today_();
  return withLock_(function () {
    const day = findDay_(String(d.dayId || ''), date);
    if (!day || day.UserID !== u.UserID) throw new Error('Day not found.');
    if (day.Status !== 'PlanApproved') throw new Error('This report is not waiting to be sent.');
    if (Number(day.Open) > 0) throw new Error('Enter the completion of every task first.');
    const h = heldBy_(u.UserID, date);
    if (h.length) {                       // waits for the earlier pending report; sent automatically once that one is approved
      patch_(SH.DAYS, day._row, { SendAsked: 'Y' });
      return { dayStatus: 'PlanApproved', held: h.map(function (x) { return fmtDmy_(x.Date); }) };
    }
    patch_(SH.DAYS, day._row, { SendAsked: 'Y' });
    const r = refreshDay_(day.DayID, date, true);
    audit_(u.UserID, 'REPORT_SENT', day.DayID);
    return { dayStatus: r.status };
  });
}
function resubmitDay_(u, d) {
  return withLock_(function () {
    const day = findDay_(String(d.dayId || ''), String(d.date || ''));
    if (day.UserID !== u.UserID) throw new Error('Not found.');
    if (day.Status !== 'Returned') throw new Error('This day is not returned for correction.');
    const ts = tasksOfDay_(day.DayID, day.Date);
    const open = ts.filter(function (t) { return !t.WorkStatus; });
    if (!ts.length) throw new Error('There is no task on this day.');
    if (open.length) throw new Error('Enter the completion of every task first. Still open: ' + open.map(function (t) { return '"' + t.Title + '"'; }).join(', ') + '.');
    patch_(SH.DAYS, day._row, { Status: 'PlanApproved' });
    const r = refreshDay_(day.DayID, day.Date, true);
    audit_(u.UserID, 'DAY_RESUBMITTED', day.DayID);
    return { dayStatus: r.status };
  });
}
function saveEvidence_(id, file) {
  const allowed = /^(image\/(jpeg|png|webp|gif|heic)|application\/pdf|application\/msword|application\/vnd\.ms-excel|application\/vnd\.ms-powerpoint|text\/csv|application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation))$/;
  if (!allowed.test(String(file.mime || ''))) throw new Error('Only photos, PDF, Word, Excel, PowerPoint or CSV files can be uploaded.');
  const bytes = Utilities.base64Decode(String(file.data || ''));
  if (bytes.length > MAX_FILE_MB * 1024 * 1024) throw new Error('File is larger than ' + MAX_FILE_MB + ' MB.');
  const safe = String(file.name || 'file').replace(/[^\w.\- ]/g, '_').slice(0, 80);
  let folderId = getSetting_('EvidenceFolderId', '');
  if (!folderId) { folderId = DriveApp.createFolder('Daily Work Diary files (do not share)').getId(); setSetting_('EvidenceFolderId', folderId); }
  const stamp = Utilities.formatDate(new Date(), TZ, 'yyyyMMdd_HHmm');
  const f = DriveApp.getFolderById(folderId).createFile(Utilities.newBlob(bytes, file.mime, id + '_' + stamp + '_' + safe));
  return { id: f.getId(), name: safe };
}
function getFile_(u, d) {
  const t = findTask_(String(d.taskId || ''), String(d.date || ''));
  if (!t.FileId || !canSeeUser_(u, findUser_(t.UserID))) throw new Error('File not found.');
  const blob = DriveApp.getFileById(t.FileId).getBlob();
  return { name: t.FileName || blob.getName(), mime: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) };
}

// =================== APPROVALS ===================
/** Days waiting for u's approval, and u's team today. */
function approvals_(u, d) {
  d = d || {};
  const today = today_(), from = addDays_(today, -REVIEW_LOOKBACK_DAYS), m = masters_();
  const team = approveesOf_(u).filter(function (x) { return !d.org || ri_(x.Role).org === d.org; }).sort(staffSort_(m));
  const ids = {}; team.forEach(function (x) { ids[x.UserID] = x; });
  const c = ctx_(from, addDays_(today, FUTURE_DAYS));
  const yday = addDays_(today, -1);
  const list = function (status) {
    return Object.keys(c.days).map(function (k) { return c.days[k]; })
      .filter(function (day) { return ids[day.UserID] && day.Status === status && Number(day.Tasks) > 0 && (status !== 'PlanSubmitted' || day.Date >= yday); })
      .sort(function (a, b) { return a.Date < b.Date ? -1 : (a.Date > b.Date ? 1 : (a.UserName < b.UserName ? -1 : 1)); })
      .map(function (day) { const x = ids[day.UserID]; return { user: userBrief_(x, m), day: dayBrief_(day) }; });
  };
  const todayTasks = {};
  readSince_(SH.TASKS, today).forEach(function (t) { if (t.Date === today && ids[t.UserID] && t.Removed !== 'Y') (todayTasks[t.UserID] = todayTasks[t.UserID] || []).push(taskBrief_(t, c.days[t.UserID + '|' + today])); });
  const now = team.map(function (x) {
    const st = stateOf_(x, today, c);
    return { user: userBrief_(x, m), state: stBrief_(st), day: dayBrief_(st.day), tasks: todayTasks[x.UserID] || [],
      canApprovePlan: !!st.day && st.day.Status === 'PlanSubmitted' };
  });
  return { today: today, plans: list('PlanSubmitted'), pending: list('Reported'), team: now, futureDays: FUTURE_DAYS };
}
function reviewDay_(u, d) {
  return withLock_(function () { return reviewOne_(u, String(d.dayId || ''), String(d.date || ''), d.decision, txt_(d.comment, 1000)); });
}
/** Approve several plans or completion reports at once. items: [{dayId, date}] */
function reviewMany_(u, d) {
  const decision = d.decision === 'ApprovePlan' ? 'ApprovePlan' : (d.decision === 'Approve' ? 'Approve' : '');
  if (!decision) throw new Error('Only approvals can be done together.');
  const items = (d.items || []).slice(0, 300);
  let n = 0; const failed = [];
  items.forEach(function (it) {
    try { withLock_(function () { reviewOne_(u, String(it.dayId || ''), String(it.date || ''), decision, ''); }); n++; }
    catch (e) { failed.push(String(e.message || e)); }
  });
  return { done: n, failed: failed };
}
function reviewOne_(u, dayId, date, decision, comment) {
  if (['Approve', 'Return', 'ApprovePlan', 'ReturnPlan'].indexOf(decision) < 0) throw new Error('Choose Approve or Return.');
  if ((decision === 'Return' || decision === 'ReturnPlan') && comment.length < 5) throw new Error('Write what must be changed (at least 5 characters).');
  const day = findDay_(dayId, date), x = findUser_(day.UserID);
  if (!isApprover_(u, x)) throw new Error('You do not approve the work of this person.');
  if (decision === 'ApprovePlan' || decision === 'ReturnPlan') {
    if (day.Status !== 'PlanSubmitted') throw new Error('There is no plan waiting for approval.');
    if (decision === 'ApprovePlan') {
      approvePlanTasks_(day, u.Name);
      patch_(SH.DAYS, day._row, { Status: 'PlanApproved', PlanApprovedBy: u.Name, PlanApprovedOn: now_(), PlanComment: comment, LastUpdated: now_() });
      refreshDay_(day.DayID, day.Date, false);                    // recount planned / outside-plan work
      notify_(x.UserID, 'Plan approved for ' + day.Date, u.Name + ' approved your plan for ' + day.Date + '. You can now enter the completion of each task.' + (comment ? '\nComment: ' + comment : ''));
    } else {
      patch_(SH.DAYS, day._row, { Status: 'PlanReturned', PlanComment: comment, LastUpdated: now_() });
      notify_(x.UserID, 'Plan returned: ' + day.Date, u.Name + ' returned your plan for ' + day.Date + ' for changes.\nComment: ' + comment);
    }
    audit_(u.UserID, decision === 'ApprovePlan' ? 'PLAN_APPROVED' : 'PLAN_RETURNED', day.DayID);
    return true;
  }
  if (day.Status !== 'Reported') throw new Error('This completion report is not waiting for approval.');
  if (decision === 'Approve') {
    patch_(SH.DAYS, day._row, { Status: 'Approved', ReviewedBy: u.Name, ReviewerID: u.UserID, ReviewedOn: now_(), Comment: comment, LastUpdated: now_() });
    releaseHeld_(x.UserID, addDays_(day.Date, 1));          // a later report that was waiting for this one is sent now
  } else {
    patch_(SH.DAYS, day._row, { Status: 'Returned', ReviewedBy: u.Name, ReviewerID: u.UserID, ReviewedOn: now_(), Comment: comment, LastUpdated: now_() });
    notify_(x.UserID, 'Completion returned: ' + day.Date, u.Name + ' returned your completion report of ' + day.Date + ' for correction.\nComment: ' + comment);
  }
  audit_(u.UserID, decision === 'Approve' ? 'DAY_APPROVED' : 'DAY_RETURNED', day.DayID);
  return true;
}
/** A supervisor adds a task to the day of a person they approve (today or up to 7 days ahead). */
function addTaskFor_(u, d) {
  const v = taskInput_(d), date = workDate_(d.date);
  return withLock_(function () { return { taskId: addOneFor_(u, String(d.userId || ''), v, date, !!d.approvePlan) }; });
}
/** The same work for several staff at once. Returns which were added and which were not (with the reason). */
function addTaskForMany_(u, d) {
  const v = taskInput_(d), date = workDate_(d.date);
  const ids = (d.userIds || []).map(String).filter(Boolean).slice(0, 300);
  if (!ids.length) throw new Error('Choose at least one person.');
  const added = [], notAdded = [];
  ids.forEach(function (id) {
    try { withLock_(function () { addOneFor_(u, id, v, date, !!d.approvePlan); }); added.push(id); }
    catch (e) { const x = findUser_(id); notAdded.push({ id: id, name: x ? x.Name : id, reason: String(e.message || e) }); }
  });
  return { added: added.length, notAdded: notAdded };
}
function workDate_(s) {
  const today = today_(), date = isDate_(s) ? s : today;
  if (date < today) throw new Error('Work cannot be added for a past date.');
  if (date > addDays_(today, FUTURE_DAYS)) throw new Error('Work can be added up to ' + FUTURE_DAYS + ' days ahead.');
  return date;
}
function addOneFor_(u, userId, v, date, approvePlan) {
  const x = findUser_(userId);
  if (!x || x.Status !== 'Active' || !isAbove_(u, x)) throw new Error('You can add work only for staff below you in the reporting line.');
  const st = stateOf_(x, date, ctx_(date, date));
  if (st.leave && !(st.day && Number(st.day.Tasks) > 0)) throw new Error(x.Name + ' is on leave on ' + date + '.');
  if (st.day && (st.day.Status === 'Reported' || st.day.Status === 'Approved'))
    throw new Error(x.Name + ' has already submitted the completion of ' + date + '. Work can be added only before that.');
  const day = ensureDay_(x, date, st);
  const afterApproval = !!day.PlanApprovedBy && ['PlanApproved', 'Returned'].indexOf(day.Status) >= 0;
  const direct = isApprover_(u, x) || !approversOf_(x).length || afterApproval;
  const t = newTask_(day, x, u, v, true, direct);            // already approved: added by the direct approver, or after the plan was approved
  refreshDay_(day.DayID, date, false);
  if (approvePlan && isApprover_(u, x) && day.Status === 'PlanSubmitted') reviewOne_(u, day.DayID, date, 'ApprovePlan', '');
  audit_(u.UserID, 'TASK_ADDED_FOR', t.TaskID + ' -> ' + x.UserID);
  notify_(x.UserID, 'New work for ' + date, u.Name + ' added work to your diary for ' + date + ':\n' + v.title);
  if (!isApprover_(u, x)) approversOf_(x).forEach(function (id) { notify_(id, 'Work added for ' + x.Name, u.Name + ' added work for ' + x.Name + ' on ' + date + ' (it needs your approval):\n' + v.title); });
  return t.TaskID;
}
/** Work u has added for others, from 7 days back to 7 days ahead. */
function assigned_(u) {
  const today = today_(), from = addDays_(today, -7), m = masters_();
  const days = {};
  readSince_(SH.DAYS, from).forEach(function (x) { if (x.Date >= from) days[x.DayID] = x; });
  return {
    today: today, futureDays: FUTURE_DAYS,
    rows: readSince_(SH.TASKS, from).filter(function (t) { return t.Date >= from && t.AddedBy === u.UserID && t.BySupervisor === 'Y' && t.Removed !== 'Y'; })
      .sort(function (a, b) { return a.Date < b.Date ? 1 : (a.Date > b.Date ? -1 : b._row - a._row); }).slice(0, 1000)
      .map(function (t) {
        const x = findUser_(t.UserID) || {}, day = days[t.DayID] || {};
        const b = taskBrief_(t, days[t.DayID]);
        b.date = t.Date; b.userId = t.UserID; b.name = t.UserName; b.post = x.UserID ? shortPost_(x) : ''; b.place = x.UserID ? placeOf_(x, m) : '';
        b.dayStatus = day.Status || '';
        b.canRemove = t.Date >= today && !t.WorkStatus;
        return b;
      })
  };
}

// =================== LEAVE ===================
function applyLeave_(u, d) {
  const admin = u.Role === 'ADMIN';
  const x = (admin && d.userId) ? findUser_(String(d.userId)) : u;
  if (!x || !ri_(x.Role).diary) throw new Error(admin ? 'Choose a staff member.' : 'Your post does not keep a daily diary.');
  const today = today_(), from = String(d.from || ''), to = String(d.to || d.from || '');
  if (!isDate_(from) || !isDate_(to)) throw new Error('Choose the leave dates.');
  if (to < from) throw new Error('The last day of leave cannot be before the first day.');
  if (!admin && from < today) throw new Error('Leave cannot be entered for a past date.');
  if (admin && from < addDays_(today, -MAX_RANGE_DAYS)) throw new Error('Leave can be corrected only for the last ' + MAX_RANGE_DAYS + ' days.');
  if (dayDiff_(from, to) > 90) throw new Error('Enter at most 90 days at a time.');
  const type = LEAVE_TYPES.indexOf(d.type) >= 0 ? d.type : '';
  if (!type) throw new Error('Choose the type of leave.');
  const half = ['First half', 'Second half'].indexOf(d.half) >= 0 ? d.half : '';
  if (half && to !== from) throw new Error('A half-day leave is for one date only.');
  return withLock_(function () {
    const mine = (leaveMap_()[x.UserID] || []);
    const clash = mine.find(function (l) { return l.FromDate <= to && l.ToDate >= from; });
    if (clash) throw new Error('Leave is already marked from ' + clash.FromDate + ' to ' + clash.ToDate + '.');
    // a half day is still a working day: the plan and the report are needed, so work on that day is fine
    const worked = half ? null : readSince_(SH.DAYS, from).find(function (day) { return day.UserID === x.UserID && day.Date >= from && day.Date <= to && Number(day.Tasks) > 0; });
    if (worked) {
      const by = readSince_(SH.TASKS, worked.Date).filter(function (t) { return t.DayID === worked.DayID && t.Removed !== 'Y' && t.BySupervisor === 'Y'; })
        .map(function (t) { return t.AddedByName; });
      throw new Error('There is work in the diary on ' + worked.Date + '. Leave cannot be marked on a day with work.' +
        (by.length ? ' It was added by ' + by.filter(function (n, i) { return by.indexOf(n) === i; }).join(', ') + ': ask them to remove it first.' : ''));
    }
    const id = uid_('L');
    append_(SH.LEAVES, { LeaveID: id, UserID: x.UserID, UserName: x.Name, FromDate: from, ToDate: to, LeaveType: type, Reason: txt_(d.reason, 500),
      EnteredBy: u.UserID, EnteredByName: u.Name, EnteredOn: now_(), Status: 'Active', HalfDay: half });
    audit_(u.UserID, 'LEAVE_ADDED', id + ' ' + x.UserID + ' ' + from + '..' + to + (half ? ' (' + half + ')' : ''));
    approversOf_(x).forEach(function (a) { notify_(a, 'Leave: ' + x.Name, x.Name + ' is on ' + type + (half ? ', half day (' + half.toLowerCase() + '), on ' + from : ' from ' + from + ' to ' + to) + '.'); });
    return { leaveId: id };
  });
}
function cancelLeave_(u, d) {
  return withLock_(function () {
    const l = read_(SH.LEAVES).find(function (x) { return x.LeaveID === d.leaveId && x.Status === 'Active'; });
    if (!l) throw new Error('Leave not found.');
    const admin = u.Role === 'ADMIN', today = today_();
    if (l.UserID !== u.UserID && !admin) throw new Error('Only the staff member or the Admin can cancel this leave.');
    if (!admin && l.ToDate < today) throw new Error('Past leave cannot be changed.');
    if (!admin && l.FromDate < today) {          // keep the days already passed, cancel from today
      patch_(SH.LEAVES, l._row, { ToDate: addDays_(today, -1), ChangedOn: now_() });
    } else patch_(SH.LEAVES, l._row, { Status: 'Cancelled', ChangedOn: now_() });
    audit_(u.UserID, 'LEAVE_CANCELLED', l.LeaveID);
    return true;
  });
}
function listLeaves_(u, d) {
  d = d || {};
  const today = today_(), from = isDate_(d.from) ? d.from : today.slice(0, 8) + '01', m = masters_();
  const see = {}; visibleStaff_(u, d).forEach(function (x) { see[x.UserID] = x; });
  const all = read_(SH.LEAVES).filter(function (l) { return l.Status === 'Active'; });
  const row = function (l) {
    const x = see[l.UserID] || findUser_(l.UserID) || {};
    return { id: l.LeaveID, user: l.UserName, post: x.UserID ? shortPost_(x) : '', place: x.UserID ? placeOf_(x, m) : '', from: l.FromDate, to: l.ToDate,
      days: l.HalfDay ? 0.5 : dayDiff_(l.FromDate, l.ToDate) + 1, type: l.LeaveType, half: l.HalfDay || '', reason: l.Reason, by: l.EnteredByName,
      canCancel: (l.UserID === u.UserID && l.ToDate >= today) || u.Role === 'ADMIN' };
  };
  return {
    mine: all.filter(function (l) { return l.UserID === u.UserID; }).sort(function (a, b) { return a.FromDate < b.FromDate ? 1 : -1; }).slice(0, 50).map(row),
    team: all.filter(function (l) { return l.UserID !== u.UserID && see[l.UserID] && l.ToDate >= from; })
      .sort(function (a, b) { return a.FromDate < b.FromDate ? -1 : 1; }).slice(0, 500).map(row),
    from: from, types: LEAVE_TYPES,
    // who is on leave today: me and the staff I can see
    today: today, onLeave: all.filter(function (l) { return l.FromDate <= today && l.ToDate >= today && (l.UserID === u.UserID || see[l.UserID]); })
      .map(function (l) { const r = row(l), x = see[l.UserID] || findUser_(l.UserID) || {};
        r.level = x.Role === 'CLM' ? 'CLM' : (x.Role ? ri_(x.Role).level : ''); r.org = x.Role ? ri_(x.Role).org : ''; r.district = x.DistrictCode || ''; r.mine = l.UserID === u.UserID;
        r.back = l.HalfDay ? '' : addDays_(l.ToDate, 1); return r; })
      .sort(function (a, b) { const o = { State: 0, District: 1, Block: 2, CLM: 3 }; return ((o[a.level] || 0) - (o[b.level] || 0)) || a.place.localeCompare(b.place) || a.user.localeCompare(b.user); })
  };
}

// =================== HOLIDAYS (Admin) ===================
function listHolidays_(u, d) {
  const y = /^\d{4}$/.test(String(d.year || '')) ? String(d.year) : today_().slice(0, 4), m = masters_();
  return { year: y, weeklyOff: String(getSetting_('WeeklyOff', DEFAULT_WEEKLY_OFF_)), canEdit: u.Role === 'ADMIN',
    rows: read_(SH.HOLIDAYS).filter(function (h) { return String(h.Date).slice(0, 4) === y; }).sort(function (a, b) { return a.Date < b.Date ? -1 : 1; })
      .map(function (h) { return { date: h.Date, weekday: isDate_(h.Date) ? WD_[weekday_(h.Date)] : '', name: h.Name, district: h.DistrictCode, districtName: h.DistrictCode ? (m.dName[h.DistrictCode] || h.DistrictCode) : 'All districts', by: h.AddedBy }; }) };
}
function saveHoliday_(u, d) {
  if (u.Role !== 'ADMIN') throw new Error('Only the Admin can mark holidays.');
  const date = String(d.date || ''), name = txt_(d.name, 120), dist = txt_(d.district, 20);
  if (!isDate_(date)) throw new Error('Choose the date.');
  if (name.length < 3) throw new Error('Write the name of the holiday.');
  if (dist && !read_(SH.DISTRICTS).some(function (x) { return x.DistrictCode === dist; })) throw new Error('District not found.');
  return withLock_(function () {
    const ex = read_(SH.HOLIDAYS).find(function (h) { return h.Date === date && (h.DistrictCode || '') === dist; });
    if (ex) patch_(SH.HOLIDAYS, ex._row, { Name: name, AddedBy: u.Name, AddedOn: now_() });
    else append_(SH.HOLIDAYS, { Date: date, Name: name, DistrictCode: dist, AddedBy: u.Name, AddedOn: now_() });
    audit_(u.UserID, 'HOLIDAY_SAVED', date + ' ' + name + (dist ? ' ' + dist : ''));
    return true;
  });
}
/** Weekly off: comma list of Sun..Sat or n-th weekday, e.g. "Sun, 2Sat, 4Sat". Empty = no weekly off. */
/**
 * Keeps the Role dropdown in the Users tab in step with the posts in this code.
 * Runs once after each code update (and from Setup). Invalid values only show a warning, they are never blocked.
 */
function roleValidation_(force) {
  const key = Object.keys(ROLE_INFO).join(',');
  const p = PropertiesService.getScriptProperties();
  if (!force && p.getProperty('ROLE_DV') === key) return;
  const us = sheet_(SH.USERS);
  us.getRange(2, 6, Math.max(us.getMaxRows() - 1, 1), 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(Object.keys(ROLE_INFO), true).setAllowInvalid(true).build());
  p.setProperty('ROLE_DV', key);
}
/** One-time changes to existing sheets after a code update. */
function migrate_() {
  try { roleValidation_(false); } catch (e) { }
  const p = PropertiesService.getScriptProperties();
  if (!p.getProperty('MIG_PENDING_FROM')) { try { if (!getSetting_('PendingRuleFrom', '')) setSetting_('PendingRuleFrom', today_()); p.setProperty('MIG_PENDING_FROM', '1'); } catch (e) { } }
  if (!p.getProperty('MIG_UNPLANNED_FIX')) { p.setProperty('MIG_UNPLANNED_FIX', '1'); try { fixUnplanned_(); } catch (e) { } }
  if (p.getProperty('MIG_WEEKLYOFF_SATSUN')) return;
  try {
    const cur = String(getSetting_('WeeklyOff', '')).replace(/\s/g, '');
    if (cur === '' || cur === 'Sun') setSetting_('WeeklyOff', DEFAULT_WEEKLY_OFF_);   // old default "Sun" becomes Saturday and Sunday
    p.setProperty('MIG_WEEKLYOFF_SATSUN', '1');
  } catch (e) { }
}
/** One-time correction: tasks added before the plan was approved were approved with the plan, so they are planned work. */
function fixUnplanned_() {
  return withLock_(function () {
    const t0 = today_(), from = addDays_(t0.slice(0, 8) + '01', -31);
    const days = {}; readSince_(SH.DAYS, from).forEach(function (d) { days[d.DayID] = d; });
    const touched = {};
    readSince_(SH.TASKS, from).forEach(function (t) {
      const d = days[t.DayID];
      if (t.Unplanned !== 'Y' || !d || !d.PlanApprovedOn || !t.AddedOn) return;
      if (t.AddedOn <= d.PlanApprovedOn && !(t.WorkStatus && t.UpdatedOn && t.UpdatedOn.slice(0, 16) === t.AddedOn.slice(0, 16))) {
        patch_(SH.TASKS, t._row, { Unplanned: 'N' }); touched[d.DayID] = d.Date;
      }
    });
    Object.keys(touched).forEach(function (id) { refreshDay_(id, touched[id], false); });
    return Object.keys(touched).length;
  });
}
function setWeeklyOff_(u, d) {
  if (u.Role !== 'ADMIN') throw new Error('Only the Admin can change the weekly off.');
  const parts = String(d.value || '').split(/[,;]/).map(function (x) { return x.trim(); }).filter(Boolean);
  const bad = parts.filter(function (x) { return !/^[1-5]?(Sun|Mon|Tue|Wed|Thu|Fri|Sat)$/i.test(x); });
  if (bad.length) throw new Error('Not understood: ' + bad.join(', ') + '. Use Sun, Sat, or for example 2Sat for the 2nd Saturday.');
  const v = parts.map(function (x) { const m = x.match(/^([1-5]?)(\w{3})$/); return m[1] + m[2].charAt(0).toUpperCase() + m[2].slice(1, 3).toLowerCase(); }).join(', ');
  return withLock_(function () { setSetting_('WeeklyOff', v || 'None'); audit_(u.UserID, 'WEEKLY_OFF', v || 'None'); return true; });
}
function deleteHoliday_(u, d) {
  if (u.Role !== 'ADMIN') throw new Error('Only the Admin can change holidays.');
  return withLock_(function () {
    const ex = read_(SH.HOLIDAYS).find(function (h) { return h.Date === d.date && (h.DistrictCode || '') === (d.district || ''); });
    if (!ex) throw new Error('Holiday not found.');
    deleteRows_(SH.HOLIDAYS, [ex._row]);
    audit_(u.UserID, 'HOLIDAY_DELETED', d.date);
    return true;
  });
}

// =================== DASHBOARD, CALENDAR, REGISTER ===================
function range_(d, maxDays) {
  const today = today_();
  let from = isDate_(d.from) ? d.from : today.slice(0, 8) + '01', to = isDate_(d.to) ? d.to : today;
  if (to < from) { const t = from; from = to; to = t; }
  if (dayDiff_(from, to) > maxDays - 1) from = addDays_(to, -(maxDays - 1));
  return { from: from, to: to };
}
function dashboard_(u, d) {
  d = d || {};
  const r = range_(d, MAX_RANGE_DAYS), today = today_(), m = masters_(), ri = ri_(u.Role);
  const staff = visibleStaff_(u, d);
  const day = isDate_(d.day) && d.day <= today ? d.day : today;           // the day whose position is shown
  const lo = [r.from, today, day].sort()[0], hi = [r.to, today, day].sort()[2];
  const c = ctx_(lo, hi);
  const dates = datesBetween_(r.from, r.to < today ? r.to : today);
  const tot = blankStats_(), snap = { staff: 0, A: 0, R: 0, T: 0, P: 0, O: 0, L: 0, H: 0, extra: 0 };
  const pos = { date: day, isToday: day === today, staff: 0, planned: 0, planSubmitted: 0, planApproved: 0, submitted: 0, approved: 0,
    draft: 0, waitPlan: 0, notApproved: 0, planOK: 0, partly: 0, waitDay: 0, returned: 0, noPlan: 0, leave: 0, holiday: 0,
    target: 0, achDone: 0, achPartly: 0, unplanned: 0, unplannedDone: 0, leaveWork: 0, holidayWork: 0 };
  const groups = {}, posts = {}, dayGroups = {}, levelGroups = {}, levelPeriod = {};
  const gap = { due: 0, missed: 0, late: 0, onTime: 0, staff: 0, people: [] };
  const spentWork = {};                                                      // working days of each person (for the work-type meters)          // working report not submitted on the day
  const groupBy = d.block ? '' : ((ri.level === 'State' && !d.district) ? 'district' : ((ri.level !== 'Block' || d.district) ? 'block' : ''));
  const rows = staff.map(function (x) {
    const s = blankStats_();
    dates.forEach(function (dt) { addStat_(s, stateOf_(x, dt, c), today); });
    const st = stateOf_(x, today, c);
    snap.staff++; if (snap[st.code] !== undefined) snap[st.code]++; if (st.extra) snap.extra++;
    mergeStats_(tot, s);
    // position on the chosen day: plan written? all work submitted?
    const ds = day === today ? st : stateOf_(x, day, c);
    const nT = ds.day ? Number(ds.day.Tasks) || 0 : 0, nOpen = ds.day ? Number(ds.day.Open) || 0 : 0;
    const dp = { code: ds.code, label: ds.label, tasks: nT, updated: nT - nOpen, cls: '', extra: ds.extra ? (ds.holiday ? 'holiday' : 'leave') : '' };
    if (ds.extra) { if (ds.holiday) pos.holidayWork++; else pos.leaveWork++; }
    if (nT > 0) {
      const tg = dayTarget_(ds.day);
      pos.target += tg.target; pos.achDone += tg.done; pos.achPartly += tg.partly; pos.unplanned += tg.unplanned; pos.unplannedDone += tg.unplannedDone;
      dp.target = tg.target; dp.achieved = tg.done + tg.partly / 2; dp.unplanned = tg.unplanned;
    }
    // morning: plan written -> submitted -> approved;  evening: completion submitted -> day approved
    const CLS = { P: 'draft', B: 'draft', S: 'draft', Q: 'waitPlan', U: 'notApproved', V: 'planOK', R: 'waitDay', T: 'returned', A: 'approved' };
    if (nT > 0 && CLS[ds.code]) {
      dp.cls = CLS[ds.code];
      if (ds.code === 'S' && ds.day && ds.day.Status === 'PlanApproved') dp.cls = 'planOK';      // past day: approved plan, completion missing
      if (dp.cls === 'planOK' && dp.updated > 0) dp.cls = 'partly';
      dp.noPlan = !!ds.noPlan;
      if (dp.noPlan && (dp.cls === 'planOK' || dp.cls === 'partly')) dp.cls = 'noPlan';         // no morning plan: counted as no plan until the evening report
      pos.planned++; pos[dp.cls]++;
      if (!dp.noPlan && ['waitPlan', 'notApproved', 'planOK', 'partly', 'waitDay', 'returned', 'approved'].indexOf(dp.cls) >= 0) pos.planSubmitted++;
      if (!dp.noPlan && ['planOK', 'partly', 'waitDay', 'returned', 'approved'].indexOf(dp.cls) >= 0) pos.planApproved++;
      if (['waitDay', 'returned', 'approved'].indexOf(dp.cls) >= 0) pos.submitted++;
    } else if (ds.code === 'L') { pos.leave++; dp.cls = 'leave'; }
    else if (ds.code === 'H') { pos.holiday++; dp.cls = 'holiday'; }
    else if (ds.code === 'O' || ds.code === 'N') { pos.noPlan++; dp.cls = 'noPlan'; }
    if (dp.cls) pos.staff++;
    const gk = groupBy === 'district' ? [x.DistrictCode || '_S', x.DistrictCode ? (m.dName[x.DistrictCode] || x.DistrictCode) : 'State level staff']
      : (groupBy === 'block' ? [x.BlockCode || '_D', x.BlockCode ? (m.bName[x.BlockCode] || x.BlockCode) : 'District level staff'] : null);
    if (dp.cls) {                                     // State / District / Block
      const lv = ri_(x.Role).level;
      const g = levelGroups[lv] || (levelGroups[lv] = { key: lv, label: lv + ' level', staff: 0, planSubmitted: 0, planApproved: 0, submitted: 0, approved: 0, noPlan: 0, draft: 0, leave: 0, holiday: 0, planOnTime: 0, repOnTime: 0 });
      g.staff++;
      if (!dp.noPlan && ['waitPlan', 'notApproved', 'planOK', 'partly', 'waitDay', 'returned', 'approved'].indexOf(dp.cls) >= 0) g.planSubmitted++;
      if (!dp.noPlan && ['planOK', 'partly', 'waitDay', 'returned', 'approved'].indexOf(dp.cls) >= 0) g.planApproved++;
      if (['waitDay', 'returned', 'approved'].indexOf(dp.cls) >= 0) g.submitted++;
      if (dp.cls === 'approved') g.approved++;
      if (['noPlan', 'draft', 'leave', 'holiday'].indexOf(dp.cls) >= 0) g[dp.cls]++;
      const ot = nT > 0 ? onTime_(ds.day) : {};
      if (ot.planSub && ot.planOnTime) g.planOnTime++;
      if (ot.repSub && ot.repOnTime) g.repOnTime++;
    }
    if (gk && dp.cls) {
      const g = dayGroups[gk[0]] || (dayGroups[gk[0]] = { key: gk[0], label: gk[1], staff: 0, planSubmitted: 0, planApproved: 0, submitted: 0, approved: 0, noPlan: 0, draft: 0, leave: 0, holiday: 0 });
      g.staff++;
      if (!dp.noPlan && ['waitPlan', 'notApproved', 'planOK', 'partly', 'waitDay', 'returned', 'approved'].indexOf(dp.cls) >= 0) g.planSubmitted++;
      if (!dp.noPlan && ['planOK', 'partly', 'waitDay', 'returned', 'approved'].indexOf(dp.cls) >= 0) g.planApproved++;
      if (['waitDay', 'returned', 'approved'].indexOf(dp.cls) >= 0) g.submitted++;
      if (dp.cls === 'approved') g.approved++;
      if (g[dp.cls] !== undefined && ['noPlan', 'draft', 'leave', 'holiday'].indexOf(dp.cls) >= 0) g[dp.cls]++;
    }
    const ok = function (map, key, label) { if (!map[key]) map[key] = { key: key, label: label, staff: 0, s: blankStats_() }; map[key].staff++; mergeStats_(map[key].s, s); };
    if (groupBy === 'district') ok(groups, x.DistrictCode || '_S', x.DistrictCode ? (m.dName[x.DistrictCode] || x.DistrictCode) : 'State level staff');
    if (groupBy === 'block') ok(groups, x.BlockCode || '_D', x.BlockCode ? (m.bName[x.BlockCode] || x.BlockCode) : 'District level staff');
    ok(posts, x.Role, roleLabel_(x.Role));
    ok(levelPeriod, ri_(x.Role).level, ri_(x.Role).level + ' level');
    const lp = levelPeriod[ri_(x.Role).level];
    if (!lp.ot) lp.ot = { allOnTime: 0, anyLate: 0, anyMissed: 0, noWork: 0 };
    const sot = staffOnTime_(x, dates, c, today, false);
    gap.due += sot.repDue; gap.missed += sot.repMissed; gap.late += sot.repLate; gap.onTime += sot.repOnTime;
    if (sot.repMissed + sot.repLate > 0) gap.staff++;
    spentWork[x.UserID] = sot.workDays;
    if (sot.repDue > 0 || sot.planDue > 0) gap.people.push({ id: x.UserID, name: x.Name, post: shortPost_(x), role: x.Role, level: ri_(x.Role).level,
      place: placeOf_(x, m), district: x.DistrictCode || '', block: x.BlockCode || '', due: sot.repDue, missed: sot.repMissed, late: sot.repLate, onTime: sot.repOnTime,
      pDue: sot.planDue, pMissed: sot.planMissed, pLate: sot.planLate, pOnTime: sot.planOnTime, work: sot.workDays });
    if (sot.allOnTime) lp.ot.allOnTime++; if (sot.anyLate) lp.ot.anyLate++; if (sot.anyMissed) lp.ot.anyMissed++; if (!sot.planDue && !sot.repDue) lp.ot.noWork++;
    return { user: userBrief_(x, m), today: stBrief_(st), dayPos: dp, approvers: namesOf_(approversOf_(x)).join(', '), s: finStats_(s) };
  });
  const fin = function (map) { return Object.keys(map).map(function (k) { finStats_(map[k].s); return map[k]; }); };
  const byCompliance = function (a, b) { return ((b.s.compliance === null ? -1 : b.s.compliance) - (a.s.compliance === null ? -1 : a.s.compliance)); };
  let mine = null;
  if (ri.diary) {
    const s = blankStats_();
    dates.forEach(function (dt) { addStat_(s, stateOf_(u, dt, c), today); });
    mine = finStats_(s);
  }
  const ap = approveesOf_(u).length ? approvals_(u, {}) : null, pend = ap ? ap.pending.length : 0, pendPlans = ap ? ap.plans.length : 0;
  return {
    from: r.from, to: r.to, today: today, days: dates.length, snapshot: snap, dayPos: pos,
    levelGroups: ['State', 'District', 'Block'].filter(function (k) { return levelGroups[k]; }).map(function (k) { return levelGroups[k]; }),
    reportGap: gap,
    spent: spentByStaff_(staff, spentWork, r.from, r.to < today ? r.to : today, m),
    workByType: workByType_(staff, r.from, r.to < today ? r.to : today),
    levelPeriod: ['State', 'District', 'Block'].filter(function (k) { return levelPeriod[k]; }).map(function (k) { finStats_(levelPeriod[k].s); return levelPeriod[k]; }),
    dayGroups: Object.keys(dayGroups).map(function (k) { return dayGroups[k]; }).sort(function (a, b) { return a.label < b.label ? -1 : 1; }), total: finStats_(tot), mine: mine, pendingForMe: pend, plansForMe: pendPlans,
    groupBy: groupBy, groups: fin(groups).sort(byCompliance),
    posts: fin(posts).sort(function (a, b) { return ROLE_ORDER_.indexOf(a.key) - ROLE_ORDER_.indexOf(b.key); }),
    staff: rows.sort(byCompliance)
  };
}
/**
 * On-time position of one staff member over some days.
 * A working day needs a plan (due by PlanBy) and, once the day is over, a completion report.
 * Leave days and holidays are not needed; work done on them is still shown.
 */
function staffOnTime_(x, dates, c, today, withRows) {
  const planBy = planBy_(), now = nowTime_();
  const o = { workDays: 0, planDue: 0, planSub: 0, planOnTime: 0, planLate: 0, planMissed: 0,
    repDue: 0, repSub: 0, repOnTime: 0, repLate: 0, repMissed: 0, leave: 0, holiday: 0, rows: withRows ? [] : null };
  const hm = function (v) { return v ? String(v).slice(11, 16) : ''; };
  dates.forEach(function (dt) {
    const st = stateOf_(x, dt, c);
    if (st.code === '-' || st.code === 'F') return;
    if (st.code === 'L') o.leave++; else if (st.code === 'H') o.holiday++;
    const need = ['L', 'H'].indexOf(st.code) < 0 && !st.extra;
    if (need) o.workDays++;
    const ot = onTime_(st.day && Number(st.day.Tasks) > 0 ? st.day : null);
    const pDue = need && (dt < today || now > planBy), rDue = need && dt < today && st.code !== 'U';
    if (pDue) o.planDue++;
    if (rDue) o.repDue++;
    if (ot.planSub) { o.planSub++; if (ot.planOnTime) o.planOnTime++; else o.planLate++; } else if (pDue) o.planMissed++;
    if (ot.repSub) { o.repSub++; if (ot.repOnTime) o.repOnTime++; else o.repLate++; } else if (rDue) o.repMissed++;
    if (withRows) {
      const dy = st.day || {}, rd = String(dy.ReportedOn || '').slice(0, 10);
      o.rows.push({ date: dt, code: st.code, label: st.label, extra: st.extra ? (st.holiday ? 'Worked on holiday' : 'Worked on leave day') : '',
        planAt: ot.planSub ? hm(dy.PlannedOn) : '', plan: ot.planSub ? (ot.planOnTime ? 'On time' : 'Late') : (pDue ? 'Not submitted' : ''),
        repAt: ot.repSub ? (rd !== dt ? fmtDmy_(rd) + ' ' : '') + hm(dy.ReportedOn) : '', rep: ot.repSub ? (ot.repOnTime ? 'On time' : 'Late') : (rDue ? 'Not submitted' : ''),
        tasks: Number(dy.Tasks) || 0, done: Number(dy.Done) || 0 });
    }
  });
  o.anyLate = o.planLate + o.repLate > 0;
  o.anyMissed = o.planMissed + o.repMissed > 0;
  o.allOnTime = (o.planDue + o.repDue) > 0 && !o.anyLate && !o.anyMissed;
  return o;
}
function fmtDmy_(iso) { return iso ? iso.slice(8, 10) + '-' + iso.slice(5, 7) + '-' + iso.slice(0, 4) : ''; }
/** On-time report for one person, or for all staff (optionally of one level) in the viewer's scope. */
/** Days spent on field visits, training and meetings in a week, month or year (completed work only). */
const SPENT_KINDS_ = [['field', 'Field visit', /field\s*visit/i], ['training', 'Training', /training/i], ['meeting', 'Meeting', /meeting/i]];
function timeSpent_(u, d) {
  d = d || {};
  const x = d.userId ? findUser_(String(d.userId)) : u;
  if (!x || !ri_(x.Role).diary || !(x.UserID === u.UserID || canSeeUser_(u, x))) throw new Error('Choose a staff member.');
  const today = today_(), per = ['week', 'month', 'year', 'lmonth'].indexOf(d.period) >= 0 ? d.period : 'month';
  let from = today.slice(0, 8) + '01', to = today;
  if (per === 'week') { const w = (new Date(today + 'T00:00:00Z').getUTCDay() + 6) % 7; from = addDays_(today, -w); }
  if (per === 'year') from = today.slice(0, 5) + '01-01';
  if (per === 'lmonth') { to = addDays_(today.slice(0, 8) + '01', -1); from = to.slice(0, 8) + '01'; }
  const st = startOf_(x); if (st && st > from) from = st <= to ? st : to;
  const c = ctx_(from, to);
  let work = 0;
  datesBetween_(from, to).forEach(function (dt) { const s = stateOf_(x, dt, c); if (['-', 'F', 'L', 'H'].indexOf(s.code) < 0 || s.extra) work++; });
  const k = {}; SPENT_KINDS_.forEach(function (sk) { k[sk[0]] = { key: sk[0], label: sk[1], days: {}, tasks: 0, mins: 0 }; });
  readSince_(SH.TASKS, from).forEach(function (t) {
    if (t.UserID !== x.UserID || t.Date < from || t.Date > to || t.Removed === 'Y') return;
    if (t.WorkStatus !== 'Done' && t.WorkStatus !== 'Partly done') return;
    SPENT_KINDS_.forEach(function (sk) {
      if (!sk[2].test(t.Category || '')) return;
      const g = k[sk[0]]; g.days[t.Date] = 1; g.tasks++;
      if (t.TimeFrom && t.TimeTo) { const a = t.TimeFrom.split(':'), b = t.TimeTo.split(':'); g.mins += Math.max(0, (+b[0] * 60 + +b[1]) - (+a[0] * 60 + +a[1])); }
    });
  });
  return { user: userBrief_(x, masters_()), period: per, from: from, to: to, workDays: work,
    kinds: SPENT_KINDS_.map(function (sk) { const g = k[sk[0]]; return { key: g.key, label: g.label, days: Object.keys(g.days).length, tasks: g.tasks, hours: Math.round(g.mins / 6) / 10 }; }) };
}
/**
 * Activity report: one staff member (or all staff in view), one indicator (type of task, optionally a sub-type),
 * day by day for a period. Shows completed work by default, or all tasks.
 */
function activityReport_(u, d) {
  d = d || {};
  const r = range_(d, 366), today = today_(), m = masters_();
  const to = r.to < today ? r.to : today, dates = r.from <= to ? datesBetween_(r.from, to) : [];
  let staff;
  if (d.userId) {
    const x = findUser_(String(d.userId));
    if (!x || !(x.UserID === u.UserID || canSeeUser_(u, x))) throw new Error('You cannot see this person.');
    staff = [x];
  } else staff = visibleStaff_(u, { org: d.org || '', level: d.level || '' });
  const ids = {}; staff.forEach(function (x) { ids[x.UserID] = x; });
  const cat = String(d.category || ''), sub = String(d.sub || ''), all = d.work === 'all';
  const rows = [];
  readSince_(SH.TASKS, r.from).forEach(function (t) {
    if (t.Date < r.from || t.Date > to || !ids[t.UserID] || t.Removed === 'Y') return;
    if (cat && t.Category !== cat) return;
    if (sub && t.SubCategory !== sub) return;
    if (!all && t.WorkStatus !== 'Done' && t.WorkStatus !== 'Partly done') return;
    rows.push(t);
  });
  rows.sort(function (a, b) { return a.Date !== b.Date ? (a.Date < b.Date ? -1 : 1) : (a.UserName < b.UserName ? -1 : a.UserName > b.UserName ? 1 : String(a.TimeFrom || '99') < String(b.TimeFrom || '99') ? -1 : 1); });
  const mins = function (t) { if (!t.TimeFrom || !t.TimeTo) return 0; const a = t.TimeFrom.split(':'), b = t.TimeTo.split(':'); return Math.max(0, (+b[0] * 60 + +b[1]) - (+a[0] * 60 + +a[1])); };
  const sum = { tasks: rows.length, done: 0, partly: 0, notDone: 0, open: 0, mins: 0, days: 0, unplanned: 0, carried: 0 };
  const byDay = {}, bySub = {}, byCat = {};
  rows.forEach(function (t) {
    if (t.WorkStatus === 'Done') sum.done++; else if (t.WorkStatus === 'Partly done') sum.partly++; else if (t.WorkStatus === 'Not done') sum.notDone++; else sum.open++;
    if (t.Unplanned === 'Y') sum.unplanned++;
    if (t.CarriedFrom) sum.carried++;
    sum.mins += mins(t);
    const g = byDay[t.Date] || (byDay[t.Date] = { tasks: 0, mins: 0, staff: {} }); g.tasks++; g.mins += mins(t); g.staff[t.UserID] = 1;
    const sk = (cat ? '' : (t.Category || '(no type)') + ' › ') + (t.SubCategory || '(no sub-type)');
    const sg = bySub[sk] || (bySub[sk] = { name: sk, tasks: 0, done: 0, partly: 0, mins: 0 }); sg.tasks++; sg.mins += mins(t);
    if (t.WorkStatus === 'Done') sg.done++; else if (t.WorkStatus === 'Partly done') sg.partly++;
    const cg = byCat[t.Category || '(no type)'] || (byCat[t.Category || '(no type)'] = 0); byCat[t.Category || '(no type)'] = cg + 1;
  });
  sum.days = Object.keys(byDay).length; sum.hours = Math.round(sum.mins / 6) / 10;
  // day-wise list (all dates), with the person's day status when one person is chosen
  const one = staff.length === 1 ? staff[0] : null, c = one ? ctx_(r.from, to) : null;
  let work = 0;
  const days = dates.map(function (dt) {
    const g = byDay[dt] || { tasks: 0, mins: 0, staff: {} };
    const o = { date: dt, tasks: g.tasks, hours: Math.round(g.mins / 6) / 10, staff: Object.keys(g.staff).length };
    if (one) { const st = stateOf_(one, dt, c); o.code = st.code; o.label = st.label; o.extra = !!st.extra; if (['-', 'F', 'L', 'H'].indexOf(st.code) < 0 || st.extra) work++; }
    return o;
  });
  const LIMIT = 3000;
  return { from: r.from, to: to, category: cat, sub: sub, work: all ? 'all' : 'completed', single: !!one, user: one ? userBrief_(one, m) : null,
    staffCount: staff.length, workDays: one ? work : null, sum: sum, days: days,
    bySub: Object.keys(bySub).map(function (k) { const x = bySub[k]; x.hours = Math.round(x.mins / 6) / 10; return x; }).sort(function (a, b) { return b.tasks - a.tasks; }),
    more: rows.length > LIMIT,
    rows: rows.slice(0, LIMIT).map(function (t) {
      return { date: t.Date, user: ids[t.UserID] ? ids[t.UserID].Name : t.UserName, post: ids[t.UserID] ? shortPost_(ids[t.UserID]) : '', category: t.Category, sub: t.SubCategory, title: t.Title,
        place: [t.PlaceType, t.Place].filter(String).join(', '), details: t.Details, status: t.WorkStatus || 'Not updated', time: timeText_(t), hours: Math.round(mins(t) / 6) / 10,
        activity: t.Activity, outcome: t.Outcome, unplanned: t.Unplanned === 'Y', carried: !!t.CarriedFrom, since: t.FirstDate || '' };
    }) };
}
/** The activity plans and completion reports of the staff in view for one day, task by task (dashboard indicators). */
function dayActivities_(u, d) {
  d = d || {};
  const today = today_(), date = isDate_(String(d.date || '')) ? String(d.date) : today, m = masters_();
  const staff = visibleStaff_(u, { org: d.org || '', district: d.district || '', block: d.block || '', role: d.role || '' });
  const ids = {}; staff.forEach(function (x) { ids[x.UserID] = x; });
  const days = {}; readSince_(SH.DAYS, date).forEach(function (dy) { if (dy.Date === date && ids[dy.UserID] && Number(dy.Tasks) > 0) days[dy.UserID] = dy; });
  const tasks = {}; readSince_(SH.TASKS, date).forEach(function (t) { if (t.Date === date && ids[t.UserID] && t.Removed !== 'Y') (tasks[t.UserID] = tasks[t.UserID] || []).push(t); });
  const c = ctx_(date, date);
  const people = staff.filter(function (x) { return days[x.UserID]; }).map(function (x) {
    const dy = days[x.UserID], st = stateOf_(x, date, c);
    return { user: userBrief_(x, m), level: ri_(x.Role).level, code: st.code, label: st.label, status: dy.Status,
      plannedOn: dy.PlannedOn || '', planApprovedBy: dy.PlanApprovedBy || '', planApprovedOn: dy.PlanApprovedOn || '',
      reportedOn: dy.ReportedOn || '', reviewedBy: dy.ReviewedBy || '', reviewedOn: dy.ReviewedOn || '', comment: dy.Comment || '',
      tasks: (tasks[x.UserID] || []).sort(function (a, b) { return String(a.AddedOn) < String(b.AddedOn) ? -1 : 1; }).map(function (t) {
        return { title: t.Title, details: t.Details, category: t.Category, sub: t.SubCategory, place: [t.PlaceType, t.Place].filter(String).join(', '),
          planOK: t.PlanOK === 'Y', status: t.WorkStatus || '', time: timeText_(t), activity: t.Activity, outcome: t.Outcome,
          unplanned: t.Unplanned === 'Y', carried: !!t.CarriedFrom, since: t.FirstDate || '', bySup: t.BySupervisor === 'Y', addedBy: t.AddedByName };
      }) };
  });
  return { date: date, staffCount: staff.length, people: people };
}
/**
 * Approved work of the staff the user can see, for a period: completion reports approved (default) or morning plans approved.
 * Filters: level (State / District / Block / CLM), organisation, only approved by me, search.
 */
function approvedWork_(u, d) {
  d = d || {};
  const r = range_(d, 186), m = masters_(), kind = d.kind === 'plan' ? 'plan' : 'report', lvT = String(d.level || '');
  const mine = d.mine === true || d.mine === 'Y', myNames = {};
  siblingsOf_(u).forEach(function (y) { myNames[y.Name] = true; });
  const staff = visibleStaff_(u, { org: d.org || '' }).filter(function (x) {
    return x.UserID !== u.UserID && (!lvT || (lvT === 'CLM' ? x.Role === 'CLM' : ri_(x.Role).level === lvT && x.Role !== 'CLM'));
  });
  const ids = {}; staff.forEach(function (x) { ids[x.UserID] = x; });
  const byWho = function (dy) { return kind === 'plan' ? dy.PlanApprovedBy : dy.ReviewedBy; };
  const days = readSince_(SH.DAYS, r.from).filter(function (dy) {
    if (dy.Date < r.from || dy.Date > r.to || !ids[dy.UserID] || !(Number(dy.Tasks) > 0)) return false;
    if (kind === 'report' ? dy.Status !== 'Approved' : !dy.PlanApprovedBy || dy.PlanApprovedBy === NOPLAN_ || dy.PlanApprovedBy === NOAPPR_) return false;
    return !mine || !!myNames[byWho(dy)];
  });
  const want = {}; days.forEach(function (dy) { want[dy.DayID] = true; });
  const tasks = {}; readSince_(SH.TASKS, r.from).forEach(function (t) {
    if (!want[t.DayID] || t.Removed === 'Y') return;
    if (kind === 'plan' && t.PlanOK !== 'Y') return;
    (tasks[t.DayID] = tasks[t.DayID] || []).push(t);
  });
  const q = String(d.q || '').toLowerCase().trim();
  const lvOf = function (x) { return x.Role === 'CLM' ? 'CLM' : ri_(x.Role).level; };
  const sum = { days: 0, tasks: 0, done: 0, partly: 0, notDone: 0, unplanned: 0, people: 0, byLevel: {}, byType: {} }, seen = {};
  let rows = days.map(function (dy) {
    const x = ids[dy.UserID], ub = userBrief_(x, m), ts = (tasks[dy.DayID] || []).sort(function (a, b) { return String(a.AddedOn) < String(b.AddedOn) ? -1 : 1; });
    return { user: ub, level: lvOf(x), date: dy.Date, dayId: dy.DayID, approvedBy: byWho(dy), approvedOn: kind === 'plan' ? dy.PlanApprovedOn : dy.ReviewedOn,
      noPlan: dy.PlanApprovedBy === NOPLAN_, planNotApproved: dy.PlanApprovedBy === NOAPPR_, comment: kind === 'plan' ? dy.PlanComment : dy.Comment,
      tasks: ts.map(function (t) {
        return { title: t.Title, category: t.Category, sub: t.SubCategory, place: [t.PlaceType, t.Place].filter(String).join(', '), details: t.Details,
          status: t.WorkStatus || '', activity: t.Activity, outcome: t.Outcome, time: timeText_(t), unplanned: isUnplanned_(t, dy), carried: !!t.CarriedFrom };
      }) };
  });
  if (q) rows = rows.filter(function (x) {
    return [x.user.name, x.user.post, x.user.place, x.approvedBy].concat(x.tasks.map(function (t) { return t.title + ' ' + t.category + ' ' + t.sub + ' ' + t.activity; })).join(' ').toLowerCase().indexOf(q) >= 0;
  });
  rows.sort(function (a, b) { return a.date !== b.date ? (a.date < b.date ? 1 : -1) : a.user.name.localeCompare(b.user.name); });
  rows.forEach(function (x) {
    sum.days++; if (!seen[x.user.id]) { seen[x.user.id] = 1; sum.people++; }
    const L = sum.byLevel[x.level] || (sum.byLevel[x.level] = { days: 0, tasks: 0, people: {} }); L.days++; L.people[x.user.id] = 1;
    x.tasks.forEach(function (t) {
      sum.tasks++; L.tasks++; if (t.unplanned) sum.unplanned++;
      if (t.status === 'Done') sum.done++; else if (t.status === 'Partly done') sum.partly++; else if (t.status === 'Not done') sum.notDone++;
      sum.byType[t.category || 'Other'] = (sum.byType[t.category || 'Other'] || 0) + 1;
    });
  });
  Object.keys(sum.byLevel).forEach(function (k) { sum.byLevel[k].people = Object.keys(sum.byLevel[k].people).length; });
  const total = rows.length, cap = 400;
  return { from: r.from, to: r.to, kind: kind, sum: sum, rows: rows.slice(0, cap), more: Math.max(0, total - cap),
    levels: ['State', 'District', 'Block', 'CLM'].filter(function (l) { return visibleStaff_(u, { org: d.org || '' }).some(function (x) { return x.UserID !== u.UserID && lvOf(x) === l; }); }) };
}
/**
 * Performance scorecard for one person, the staff working under the user, or a whole level:
 * working days, morning plan (on time / late / not submitted), evening report (on time / late / not submitted),
 * leave by type, days with field visits / meetings / training (approved, completed work), work outside the plan,
 * and target vs achievement of the planned work.
 */
const PERF_KINDS_ = [['field', 'Field visit', /field\s*visit/i], ['meeting', 'Meeting', /meeting/i], ['training', 'Training & workshop', /training|workshop/i]];
function perfSummary_(u, d) {
  d = d || {};
  const r = range_(d, 366), today = today_(), m = masters_();
  const to = r.to < today ? r.to : today, dates = r.from <= to ? datesBetween_(r.from, to) : [];
  const who = String(d.who || 'me'), filt = { org: d.org || '', district: d.district || '', block: d.block || '', role: d.role || '' };
  let staff, label;
  if (who === 'me') { requireDiary_(u); staff = [u]; label = 'My performance'; }
  else if (who === 'team') {
    const lvT = String(d.level || '');
    staff = visibleStaff_(u, filt).filter(function (x) { return x.UserID !== u.UserID && (!lvT || (lvT === 'CLM' ? x.Role === 'CLM' : ri_(x.Role).level === lvT && x.Role !== 'CLM')); });
    label = 'Staff working under me' + (lvT ? ': ' + { State: 'State level', District: 'District level', Block: 'Block level (without CLM)', CLM: 'CLM' }[lvT] : '');
  }
  else if (who.indexOf('L:') === 0) {
    const lv = who.slice(2);
    staff = visibleStaff_(u, filt).filter(function (x) { return lv === 'All' || (lv === 'CLM' ? x.Role === 'CLM' : ri_(x.Role).level === lv && x.Role !== 'CLM'); });
    label = { All: 'All users', State: 'State level users', District: 'District level users', Block: 'Block level users (without CLM)', CLM: 'CLM' }[lv] || lv;
  } else {
    const x = findUser_(who);
    if (!x || !(x.UserID === u.UserID || canSeeUser_(u, x))) throw new Error('You cannot see this person.');
    staff = [x]; label = x.Name;
  }
  staff = staff.filter(function (x) { return ri_(x.Role).diary; });
  const c = ctx_(r.from, to), ids = {};
  staff.forEach(function (x) { ids[x.UserID] = { act: {} }; PERF_KINDS_.forEach(function (k) { ids[x.UserID].act[k[0]] = { d: {}, t: 0, m: 0 }; }); });
  // days with field visits, meetings, training: approved (in the plan or approved later) and done / partly done
  readSince_(SH.TASKS, r.from).forEach(function (t) {
    const p = ids[t.UserID];
    if (!p || t.Date < r.from || t.Date > to || t.Removed === 'Y' || t.PlanOK !== 'Y') return;
    if (t.WorkStatus !== 'Done' && t.WorkStatus !== 'Partly done') return;
    PERF_KINDS_.forEach(function (k) {
      if (!k[2].test(t.Category || '')) return;
      const g = p.act[k[0]]; g.d[t.Date] = 1; g.t++;
      if (t.TimeFrom && t.TimeTo) { const a = t.TimeFrom.split(':'), b = t.TimeTo.split(':'); g.m += Math.max(0, (+b[0] * 60 + +b[1]) - (+a[0] * 60 + +a[1])); }
    });
  });
  const tot = blankStats_(), plan = { due: 0, onTime: 0, late: 0, missed: 0 }, rep = { due: 0, onTime: 0, late: 0, missed: 0 };
  const leave = {}, act = {}; PERF_KINDS_.forEach(function (k) { act[k[0]] = { key: k[0], label: k[1], days: 0, tasks: 0, hours: 0 }; });
  let halfDays = 0;
  const people = staff.map(function (x) {
    const s = blankStats_(), lv = {};
    dates.forEach(function (dt) {
      const st = stateOf_(x, dt, c);
      addStat_(s, st, today); addStat_(tot, st, today);
      if (st.code === 'L') lv[st.leave || 'Leave'] = (lv[st.leave || 'Leave'] || 0) + 1;
      else if (st.halfLeave && ['-', 'H'].indexOf(st.code) < 0) { const ty = (st.halfLeave.match(/\((.*)\)/) || [0, 'Leave'])[1]; lv[ty] = (lv[ty] || 0) + 0.5; halfDays++; }
    });
    finStats_(s);
    const o = staffOnTime_(x, dates, c, today, false);
    plan.due += o.planDue; plan.onTime += o.planOnTime; plan.late += o.planLate; plan.missed += o.planMissed;
    rep.due += o.repDue; rep.onTime += o.repOnTime; rep.late += o.repLate; rep.missed += o.repMissed;
    Object.keys(lv).forEach(function (k) { leave[k] = (leave[k] || 0) + lv[k]; });
    const pa = {};
    PERF_KINDS_.forEach(function (k) {
      const g = ids[x.UserID].act[k[0]], nd = Object.keys(g.d).length;
      act[k[0]].days += nd; act[k[0]].tasks += g.t; act[k[0]].hours += g.m / 60; pa[k[0]] = nd;
    });
    return { user: userBrief_(x, m), level: ri_(x.Role).level, role: x.Role, work: o.workDays,
      plan: [o.planOnTime, o.planLate, o.planMissed], rep: [o.repOnTime, o.repLate, o.repMissed],
      leave: Object.keys(lv).reduce(function (a, k) { return a + lv[k]; }, 0), act: pa, outside: s.unplannedPct, achievement: s.achievement };
  });
  finStats_(tot);
  PERF_KINDS_.forEach(function (k) { act[k[0]].hours = Math.round(act[k[0]].hours * 10) / 10; });
  const work = people.reduce(function (a, p) { return a + p.work; }, 0);
  return { from: r.from, to: to, who: who, label: label, staffCount: staff.length, single: staff.length === 1 && who !== 'team' && who.indexOf('L:') !== 0,
    work: work, plan: plan, rep: rep, leave: leave, halfDays: halfDays, act: PERF_KINDS_.map(function (k) { return act[k[0]]; }),
    target: tot.target, achieved: tot.achieved, achievement: tot.achievement, unplanned: tot.unplanned, unplannedDone: tot.unplannedDone, outsidePct: tot.unplannedPct,
    people: staff.length > 1 ? people : [] };
}
function onTimeReport_(u, d) {
  d = d || {};
  const r = range_(d, MAX_RANGE_DAYS), today = today_(), m = masters_();
  const to = r.to < today ? r.to : today, dates = r.from <= to ? datesBetween_(r.from, to) : [];
  let staff;
  if (d.userId) {
    const x = findUser_(String(d.userId));
    if (!x || !(x.UserID === u.UserID || canSeeUser_(u, x))) throw new Error('You cannot see this person.');
    if (!ri_(x.Role).diary) throw new Error('This post does not keep a daily diary.');
    staff = [x];
  } else {
    if (!visibleStaff_(u, {}).some(function (x) { return x.UserID !== u.UserID; })) throw new Error('Choose a staff member.');
    staff = visibleStaff_(u, { level: d.level || '', org: d.org || '', district: d.district || '', block: d.block || '', role: d.role || '' });
  }
  const c = ctx_(r.from, to);
  const people = staff.map(function (x) {
    const o = staffOnTime_(x, dates, c, today, !!d.userId);
    return { user: userBrief_(x, m), level: ri_(x.Role).level, ot: o };
  });
  const sum = { staff: people.length, allOnTime: 0, anyLate: 0, anyMissed: 0, noWork: 0 };
  ['workDays', 'planDue', 'planSub', 'planOnTime', 'planLate', 'planMissed', 'repDue', 'repSub', 'repOnTime', 'repLate', 'repMissed', 'leave', 'holiday'].forEach(function (k) {
    sum[k] = people.reduce(function (a, p) { return a + p.ot[k]; }, 0);
  });
  people.forEach(function (p) { if (p.ot.allOnTime) sum.allOnTime++; if (p.ot.anyLate) sum.anyLate++; if (p.ot.anyMissed) sum.anyMissed++; if (!p.ot.planDue && !p.ot.repDue) sum.noWork++; });
  return { from: r.from, to: to, days: dates.length, planBy: planBy_(), single: !!d.userId, sum: sum, people: people };
}
function calendar_(u, d) {
  d = d || {};
  const month = /^\d{4}-\d{2}$/.test(String(d.month || '')) ? d.month : today_().slice(0, 7);
  const from = month + '-01', to = monthEnd_(month), today = today_(), m = masters_();
  const staff = visibleStaff_(u, d), c = ctx_(from, to), dates = datesBetween_(from, to);
  const offs = c.offs;
  return {
    month: month, today: today, dates: dates, weekdays: dates.map(function (x) { return WD_[weekday_(x)]; }),
    stateHolidays: dates.map(function (x) {
      const h = (c.hol[x] || []).find(function (y) { return !y.DistrictCode; });
      return h ? h.Name : (isWeeklyOff_(x, offs) ? 'Weekly off' : '');
    }),
    rows: staff.map(function (x) {
      const s = blankStats_();
      const cells = dates.map(function (dt) {
        const st = stateOf_(x, dt, c); addStat_(s, st, today);
        return [st.code, st.extra ? 1 : 0, st.code === 'L' ? st.leave : (st.code === 'H' ? st.holiday : (st.extra ? (st.holiday || st.leave) : ''))];
      });
      return { user: userBrief_(x, m), cells: cells, s: finStats_(s) };
    })
  };
}
function register_(u, d) {
  d = d || {};
  const r = range_({ from: d.from || addDays_(today_(), -6), to: d.to }, MAX_REGISTER_DAYS), m = masters_(), today = today_();
  const ids = {};
  const who = String(d.user || d.userId || '');
  if (who) {                                                   // one person (Myself or one staff member)
    const x = findUser_(who);
    if (!x || !(x.UserID === u.UserID || canSeeUser_(u, x))) throw new Error('You cannot see this person.');
    ids[x.UserID] = x;
  } else visibleStaff_(u, d).forEach(function (x) { ids[x.UserID] = x; });
  const days = {};
  readSince_(SH.DAYS, r.from).forEach(function (x) { if (x.Date >= r.from && x.Date <= r.to) days[x.DayID] = x; });
  const st = String(d.status || '');
  const rows = readSince_(SH.TASKS, r.from).filter(function (t) {
    return t.Date >= r.from && t.Date <= r.to && ids[t.UserID] && t.Removed !== 'Y' &&
      (!st || (st === 'Not updated' ? !t.WorkStatus : t.WorkStatus === st));
  }).sort(function (a, b) { return a.Date < b.Date ? 1 : (a.Date > b.Date ? -1 : a._row - b._row); });
  const more = rows.length > 3000;
  const byType = byType_(rows);
  const out = rows.slice(0, 3000).map(function (t) {
    const x = ids[t.UserID], day = days[t.DayID] || {};
    return { date: t.Date, userId: t.UserID, name: x.Name, post: shortPost_(x), place: placeOf_(x, m), org: ri_(x.Role).org,
      task: taskBrief_(t, days[t.DayID]), dayStatus: day.Status || '', dayType: day.DayType || '', reviewedBy: day.ReviewedBy || '' };
  });
  // holidays and leave (days without tasks): shown as their own rows; not when filtering by task status
  let offRows = [];
  if (!st) {
    const c = ctx_(r.from, r.to < today ? r.to : r.to), staff = Object.keys(ids).map(function (k) { return ids[k]; }), single = staff.length === 1;
    const hol = {};
    datesBetween_(r.from, r.to).forEach(function (dt) {
      staff.forEach(function (x) {
        const s0 = stateOf_(x, dt, c);
        const hasTasks = s0.day && Number(s0.day.Tasks) > 0;
        if (s0.code === 'L' || (s0.leave && !hasTasks)) {
          offRows.push({ date: dt, userId: x.UserID, name: x.Name, post: shortPost_(x), place: placeOf_(x, m), off: 'leave', label: 'On leave' + (s0.leave ? ' (' + s0.leave + ')' : '') });
        } else if (s0.halfLeave) {
          offRows.push({ date: dt, userId: x.UserID, name: x.Name, post: shortPost_(x), place: placeOf_(x, m), off: 'half', label: 'Half-day leave: ' + s0.halfLeave });
        } else if (s0.holiday && !hasTasks && s0.code !== '-') {
          if (single) offRows.push({ date: dt, userId: x.UserID, name: x.Name, post: shortPost_(x), place: placeOf_(x, m), off: 'holiday', label: 'Holiday: ' + s0.holiday });
          else (hol[dt + '|' + s0.holiday] = hol[dt + '|' + s0.holiday] || { date: dt, name: s0.holiday, n: 0 }).n++;
        }
      });
    });
    Object.keys(hol).forEach(function (k) { const h = hol[k];
      offRows.push({ date: h.date, userId: '', name: h.n === staff.length ? 'All staff' : h.n + ' staff', post: '', place: '', off: 'holiday', label: 'Holiday: ' + h.name }); });
    offRows.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
  }
  return { from: r.from, to: r.to, total: rows.length, more: more, byType: byType, rows: out, offRows: offRows, single: Object.keys(ids).length === 1 };
}

/** Completed work (Done / Partly done) of the staff in view, by type and sub-type of task, for the pie chart. */
/** Per person: on how many working days each type of work was done (Done / Partly done), tasks and hours. */
function spentByStaff_(staff, work, from, to, m) {
  const ids = {}; staff.forEach(function (x) { ids[x.UserID] = { id: x.UserID, name: x.Name, post: shortPost_(x), role: x.Role, level: ri_(x.Role).level, place: placeOf_(x, m), work: work[x.UserID] || 0, k: {} }; });
  const types = {};
  readSince_(SH.TASKS, from).forEach(function (t) {
    const p = ids[t.UserID];
    if (!p || t.Date < from || t.Date > to || t.Removed === 'Y' || (t.WorkStatus !== 'Done' && t.WorkStatus !== 'Partly done')) return;
    const c = t.Category || 'Other (no type)'; types[c] = (types[c] || 0) + 1;
    const g = p.k[c] || (p.k[c] = { d: {}, t: 0, m: 0 });
    g.d[t.Date] = 1; g.t++;
    if (t.TimeFrom && t.TimeTo) { const a = t.TimeFrom.split(':'), b = t.TimeTo.split(':'); g.m += Math.max(0, (+b[0] * 60 + +b[1]) - (+a[0] * 60 + +a[1])); }
  });
  const order = Object.keys(types).sort(function (a, b) {
    const r = function (x) { return /field\s*visit/i.test(x) ? 0 : /meeting/i.test(x) ? 1 : /training/i.test(x) ? 2 : 3; };
    return r(a) - r(b) || types[b] - types[a];
  });
  return { types: order, people: Object.keys(ids).map(function (k) {
    const p = ids[k], o = {};
    Object.keys(p.k).forEach(function (c) { o[c] = [Object.keys(p.k[c].d).length, p.k[c].t, Math.round(p.k[c].m / 6) / 10]; });   // [days, tasks, hours]
    p.k = o; return p;
  }) };
}
function workByType_(staff, from, to) {
  const ids = {}; staff.forEach(function (x) { ids[x.UserID] = 1; });
  const m = {};
  readSince_(SH.TASKS, from).forEach(function (t) {
    if (t.Date < from || t.Date > to || !ids[t.UserID] || t.Removed === 'Y') return;
    if (t.WorkStatus !== 'Done' && t.WorkStatus !== 'Partly done') return;
    const k = t.Category || 'Other (no type)', sk = t.SubCategory || '(no sub-type)';
    const g = m[k] || (m[k] = { type: k, done: 0, partly: 0, unplanned: 0, subs: {} });
    if (t.WorkStatus === 'Done') g.done++; else g.partly++;
    if (t.Unplanned === 'Y') g.unplanned++;
    const sg = g.subs[sk] || (g.subs[sk] = { sub: sk, done: 0, partly: 0 });
    if (t.WorkStatus === 'Done') sg.done++; else sg.partly++;
  });
  return Object.keys(m).map(function (k) {
    const g = m[k]; g.subs = Object.keys(g.subs).map(function (x) { return g.subs[x]; }).sort(function (a, b) { return (b.done + b.partly) - (a.done + a.partly); });
    return g;
  }).sort(function (a, b) { return (b.done + b.partly) - (a.done + a.partly); });
}
function byType_(tasks) {
  const m = {}, order = [];
  tasks.forEach(function (t) {
    const k = t.Category || '(no type)';
    if (!m[k]) { m[k] = [k, 0, 0, 0, 0]; order.push(k); }
    m[k][1]++; if (t.WorkStatus === 'Done') m[k][2]++; else if (t.WorkStatus === 'Partly done') m[k][3]++; else if (t.WorkStatus === 'Not done') m[k][4]++;
  });
  return order.map(function (k) { return m[k]; });
}
/** Monthly work report of one person (own, or a staff member the user can see), as Excel or PDF. */
function monthReport_(u, d) {
  d = d || {};
  const x = d.userId ? findUser_(String(d.userId)) : u;
  if (!x || !ri_(x.Role).diary || !canSeeUser_(u, x)) throw new Error('Choose a staff member.');
  const today = today_(), month = /^\d{4}-\d{2}$/.test(String(d.month || '')) ? d.month : today.slice(0, 7);
  if (month > today.slice(0, 7)) throw new Error('Choose this month or an earlier month.');
  const from = month + '-01', end = monthEnd_(month), to = end < today ? end : today, m = masters_();
  const c = ctx_(from, end), s = blankStats_();
  const monthName = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][Number(month.slice(5, 7)) - 1] + ' ' + month.slice(0, 4);
  const dayRows = datesBetween_(from, to).map(function (dt) {
    const st = stateOf_(x, dt, c); addStat_(s, st, today);
    const day = st.day || {};
    return [dt, WD_[weekday_(dt)], (st.extra ? (st.holiday ? 'Worked on holiday (' + st.holiday + '): ' : 'Worked while on ' + st.leave + ': ') : '') + st.label,
      Number(day.Tasks) || 0, day.ReviewedBy || '', day.Comment || ''];
  });
  finStats_(s);
  const tasks = readSince_(SH.TASKS, from).filter(function (t) { return t.UserID === x.UserID && t.Date >= from && t.Date <= to && t.Removed !== 'Y'; })
    .sort(function (a, b) { return a.Date < b.Date ? -1 : (a.Date > b.Date ? 1 : (String(a.TimeFrom) < String(b.TimeFrom) ? -1 : (String(a.TimeFrom) > String(b.TimeFrom) ? 1 : a._row - b._row))); });
  // which work goes into the report: all tasks, completed (Done + Partly done), or Done only
  const only = d.only === 'completed' || d.only === 'done' ? d.only : '';
  const shown = tasks.filter(function (t) { return !only || t.WorkStatus === 'Done' || (only === 'completed' && t.WorkStatus === 'Partly done'); });
  const onlyText = only === 'done' ? ' (only work done)' : (only === 'completed' ? ' (only completed work: done and partly done)' : '');
  const summary = [
    ['Name', x.Name], ['Post', shortPost_(x)], ['Place', placeOf_(x, m)], ['Month', monthName + (to < end ? ' (up to ' + to + ')' : '')],
    ['Working days', s.work], ['Days work submitted (status of all tasks updated)', s.reported], ['Days approved', s.approved],
    ['Days waiting for approval', s.waiting], ['Days returned for correction', s.returned], ['Days with no task updated', s.missed],
    ['Days with plan but status not updated', s.notUpdated], ['Leave days', s.leave], ['Worked while on leave (days)', s.leaveWork], ['Holidays', s.holiday], ['Worked on a holiday (days)', s.holidayWork],
    ['Tasks', s.tasks], ['Tasks done', s.done], ['Tasks partly done', s.partly], ['Tasks not done', s.notDone],
    ['Status updated on time', s.compliance === null ? '-' : s.compliance + '%'],
    ['Target (tasks in the submitted plans)', s.target], ['Achieved (Done = 1, Partly done = 1/2)', s.achieved],
    ['Achievement against target', s.achievement === null ? '-' : s.achievement + '%'],
    ['Work done outside the plan (tasks added after the plan)', s.unplanned + ' tasks, ' + s.unplannedDone + ' done or partly done']
  ];
  audit_(u.UserID, 'MONTH_REPORT', x.UserID + ' ' + month);
  const base = ('Work_report_' + x.Name + '_' + month + (only ? '_' + only : '')).replace(/[^A-Za-z0-9]+/g, '_');
  const dmy = function (s2) { return s2.slice(8, 10) + '-' + s2.slice(5, 7) + '-' + s2.slice(0, 4); };
  const details = function (t) {
    const where = [t.PlaceType, t.Place].filter(Boolean).join(': ');
    return [t.Title, where, t.Details].filter(Boolean).join('. ') + (t.BySupervisor === 'Y' ? ' (given by ' + t.AddedByName + ')' : '');
  };
  return tablesToFile_('Working Report: ' + x.Name + ', ' + monthName + onlyText,
    shortPost_(x) + ', ' + placeOf_(x, m) + '. Prepared by ' + u.Name + ' on ' + now_() + '. ' + APP_NAME + '.',
    [{ name: 'Working Report', pre: [[], ['Name', x.Name], ['Designation', shortPost_(x)], ['Place of Posting', placeOf_(x, m)], [], ['Working Report', monthName + onlyText], []],
       headers: ['Date', 'Type of task', 'Sub-type', 'Task details', 'In plan', 'Status', 'Time', 'What was done', 'Outcome'],
       widths: [90, 150, 170, 280, 90, 95, 150, 300, 260],
       rows: shown.map(function (t) {
         return [dmy(t.Date), t.Category, t.SubCategory, details(t), isUnplanned_(t, c.days[x.UserID + '|' + t.Date]) ? 'Outside plan' : 'Planned',
           t.WorkStatus || 'Not updated', timeText_(t), t.Activity, t.Outcome];
       }) },
     { name: 'Summary', headers: ['Item', 'Value'], rows: summary, widths: [330, 220] },
     { name: 'By type of task', headers: ['Type of task', 'Tasks', 'Done', 'Partly done', 'Not done'], rows: byType_(tasks) },
     { name: 'Day-wise', headers: ['Date', 'Day', 'Day status', 'Tasks', 'Approved / returned by', 'Comment'], rows: dayRows }],
    d.format === 'pdf' ? 'pdf' : 'xlsx', base);
}

// =================== DOWNLOAD ANY TABLE (Excel or PDF) ===================
function safeCell_(v) { return typeof v === 'string' && /^[=+\-@]/.test(v) ? "'" + v : v; }
function escHtml_(s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
function exportTable_(u, d) {
  const headers = (d.headers || []).slice(0, 80).map(function (h) { return String(h === null || h === undefined ? '' : h).slice(0, 200); });
  if (!headers.length) throw new Error('This table has no columns to download.');
  const rows = (d.rows || []).slice(0, 15000).map(function (r) {
    const out = (r || []).slice(0, headers.length).map(function (x) { return (typeof x === 'number') ? x : String(x === null || x === undefined ? '' : x).slice(0, 2000); });
    while (out.length < headers.length) out.push('');
    return out;
  });
  const title = String(d.title || 'Table').slice(0, 150);
  const stamp = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const base = (title.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'Table') + '_' + stamp;
  audit_(u.UserID, 'EXPORT_TABLE', (d.format || 'xlsx') + ' ' + title + ' (' + rows.length + ' rows)');
  return tablesToFile_(title, (d.subtitle ? String(d.subtitle).slice(0, 300) + '. ' : '') + 'Prepared by ' + u.Name + ' on ' + now_() + '. ' + APP_NAME + '.',
    [{ name: 'Table', headers: headers, rows: rows }], d.format === 'pdf' ? 'pdf' : 'xlsx', base);
}
function tablesToFile_(title, sub, tables, format, baseName) {
  let blob, name;
  if (format === 'pdf') {
    let html = '<html><head><style>@page{size:A4 landscape;margin:12mm}body{font-family:Arial,sans-serif;font-size:9px;color:#222}' +
      'h1{font-size:16px;margin:0 0 4px}h2{font-size:12px;margin:16px 0 6px}p{margin:0 0 8px;color:#555}' +
      'table{border-collapse:collapse;width:100%;margin-bottom:8px}th,td{border:1px solid #bbb;padding:3px 5px;text-align:left;vertical-align:top}' +
      'th{background:#e3eee7}</style></head><body><h1>' + escHtml_(title) + '</h1><p>' + escHtml_(sub) + '</p>';
    tables.forEach(function (tb) {
      if (tb.pre) {
        html += '<table style="width:auto;margin-bottom:10px">' + tb.pre.filter(function (r) { return r.length; })
          .map(function (r) { return '<tr><th style="text-align:left">' + escHtml_(r[0]) + '</th><td>' + escHtml_(r[1]) + '</td></tr>'; }).join('') + '</table>';
      }
      if (!tb.rows.length) { if (tb.pre) html += '<p>No work in this report.</p>'; return; }
      if (tables.length > 1 && !tb.pre) html += '<h2>' + escHtml_(tb.name) + '</h2>';
      html += '<table><tr>' + tb.headers.map(function (h) { return '<th>' + escHtml_(h) + '</th>'; }).join('') + '</tr>';
      tb.rows.forEach(function (r) { html += '<tr>' + r.map(function (x) { return '<td>' + escHtml_(x) + '</td>'; }).join('') + '</tr>'; });
      html += '</table>';
    });
    html += '</body></html>';
    blob = Utilities.newBlob(html, MimeType.HTML, 'report.html').getAs(MimeType.PDF);
    name = baseName + '.pdf';
  } else {
    const tmp = SpreadsheetApp.create('DWD_export_' + Date.now());
    try {
      tables.forEach(function (tb, i) {
        const sh = i === 0 ? tmp.getSheets()[0].setName(tb.name) : tmp.insertSheet(tb.name);
        const n = tb.headers.length, pre = tb.pre || [];
        if (pre.length) {                       // heading block above the table (Name, Designation, ...)
          const block = pre.map(function (r) { const o = r.slice(0, n).map(safeCell_); while (o.length < n) o.push(''); return o; });
          sh.getRange(1, 1, block.length, n).setValues(block);
          pre.forEach(function (r, k) { if (r.length) sh.getRange(k + 1, 1).setFontWeight('bold'); });
        }
        const top = pre.length + 1;
        const data = [tb.headers].concat(tb.rows.map(function (r) { return r.map(safeCell_); }));
        sh.getRange(top, 1, data.length, n).setValues(data).setVerticalAlignment('top');
        sh.getRange(top, 1, 1, n).setFontWeight('bold').setBackground('#e3eee7');
        if (tb.widths) { tb.widths.forEach(function (w, k) { sh.setColumnWidth(k + 1, w); }); sh.getRange(top, 1, data.length, n).setWrap(true); }
        if (!pre.length) sh.setFrozenRows(1);
      });
      SpreadsheetApp.flush();
      const resp = UrlFetchApp.fetch('https://docs.google.com/spreadsheets/d/' + tmp.getId() + '/export?format=xlsx',
        { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } });
      blob = resp.getBlob();
    } finally {
      DriveApp.getFileById(tmp.getId()).setTrashed(true);
    }
    name = baseName + '.xlsx';
  }
  return { name: name, mime: format === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    data: Utilities.base64Encode(blob.getBytes()) };
}

// =================== USER ADMINISTRATION ===================
function requireAdmin_(u) { if (u.Role !== 'ADMIN') throw new Error('Only the Admin can do this.'); }
function validateUser_(d, users, selfId, selfRow) {
  const blocks = read_(SH.BLOCKS), dists = read_(SH.DISTRICTS);
  const v = {
    Name: String(d.Name || '').trim(), Mobile: cleanMobile_(d.Mobile), Email: String(d.Email || '').trim(),
    Designation: String(d.Designation || '').trim(), Role: String(d.Role || '').trim().toUpperCase(),
    DistrictCode: String(d.DistrictCode || '').trim(), BlockCode: String(d.BlockCode || '').trim(),
    ReportsTo: String(d.ReportsTo || '').split(/[,;\s]+/).filter(Boolean).join(',')
  };
  if (!v.Name) return { err: 'Name is required.' };
  if (!/^[6-9]\d{9}$/.test(v.Mobile)) return { err: 'Mobile must be a valid 10-digit number.' };
  if (!ROLE_INFO[v.Role]) return { err: 'Role "' + v.Role + '" is not valid.' };
  if (v.Email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.Email)) return { err: 'Email is not valid.' };
  const lvl = ROLE_INFO[v.Role].level;
  if (lvl === 'Block') {
    const b = blocks.find(function (x) { return x.BlockCode === v.BlockCode; });
    if (!b) return { err: 'A valid block code is needed for block staff.' };
    v.DistrictCode = b.DistrictCode;
  } else if (lvl === 'District') {
    if (!dists.some(function (x) { return x.DistrictCode === v.DistrictCode; })) return { err: 'A valid district code is needed for district staff.' };
    v.BlockCode = '';
  } else { v.DistrictCode = ''; v.BlockCode = ''; }
  if (ROLE_INFO[v.Role].org === 'TRESP') v.ReportsTo = '';        // TRESP team: always approved by the SMM
  if (v.ReportsTo) {
    const bad = v.ReportsTo.split(',').filter(function (id) { return id === selfId || !users.some(function (o) { return o.UserID === id; }); });
    if (bad.length) return { err: 'Reports to: user ' + bad.join(', ') + ' not found.' };
  }
  const same = users.filter(function (o) {
    const self = (selfId && o.UserID === selfId) || (selfRow && o._row === selfRow);
    return !self && (o.UserID || selfRow) && cleanMobile_(o.Mobile) === v.Mobile;
  });
  if (same.length) {
    const other = same[0];
    if (String(other.Name).trim().toLowerCase() !== v.Name.toLowerCase()) {
      return { err: 'Mobile ' + v.Mobile + ' is already used by ' + other.Name + '. To give the same person another role, enter the name exactly as "' + other.Name + '".' };
    }
    if (same.some(function (o) { return String(o.Role).toUpperCase() === v.Role && (o.DistrictCode || '') === v.DistrictCode && (o.BlockCode || '') === v.BlockCode; })) {
      return { err: v.Name + ' already has this role at this place.' };
    }
    if (!v.Designation) v.Designation = IN_CHARGE_[v.Role] || (ROLE_INFO[v.Role].label + ' (in-charge)');
  }
  if (!v.Designation) v.Designation = ROLE_INFO[v.Role].label;
  return { val: v };
}
function listUsers_(u) {
  requireAdmin_(u);
  const auth = {}, m = masters_();
  read_(SH.AUTH).forEach(function (a) { auth[a.UserID] = a; });
  return read_(SH.USERS).filter(function (x) { return x.UserID && x.Status !== 'Deleted'; }).map(function (x) {
    const a = auth[x.UserID] || {};
    return { UserID: x.UserID, Name: x.Name, Mobile: x.Mobile, Email: x.Email, Designation: x.Designation, Role: x.Role,
      RoleLabel: roleLabel_(x.Role), Org: ri_(x.Role).org, DistrictCode: x.DistrictCode, BlockCode: x.BlockCode, Status: x.Status, ReportsTo: x.ReportsTo,
      Place: placeOf_(x, m), Approvers: (x.Status === 'Active' && ri_(x.Role).diary) ? namesOf_(approversOf_(x)).join(', ') : '',
      LastLogin: a.LastLogin || '', MustChange: a.MustChange === 'Y', Locked: Number(a.LockedUntil || 0) > Date.now() };
  }).sort(staffSort_(m));
}
function saveUser_(u, d) {
  requireAdmin_(u);
  return withLock_(function () {
    const users = read_(SH.USERS);
    const existing = d.UserID ? users.find(function (x) { return x.UserID === d.UserID; }) : null;
    if (d.UserID && !existing) throw new Error('User not found.');
    const r = validateUser_(d, users, d.UserID || '', null);
    if (r.err) throw new Error(r.err);
    const v = r.val;
    if (existing) {
      if (existing.UserID === u.UserID && v.Role !== 'ADMIN') throw new Error('You cannot remove your own Admin role.');
      patch_(SH.USERS, existing._row, v);
      audit_(u.UserID, 'USER_UPDATED', existing.UserID);
      return { userId: existing.UserID };
    }
    const id = nextId_(users, 'UserID', 'U');
    v.UserID = id; v.Status = 'Active'; v.CreatedOn = now_();
    append_(SH.USERS, v);
    if (linkAuth_(id, v.Mobile)) { audit_(u.UserID, 'ROLE_ADDED', id); return { userId: id, tempPassword: '', linked: true }; }
    const pw = tempPassword_();
    setPassword_(id, pw, true);
    audit_(u.UserID, 'USER_CREATED', id);
    return { userId: id, tempPassword: pw };
  });
}
function resetPassword_(u, d) {
  requireAdmin_(u);
  return withLock_(function () {
    const x = findUser_(d.userId);
    if (!x) throw new Error('User not found.');
    const pw = tempPassword_();
    setPasswordAll_(x.UserID, pw, true);
    audit_(u.UserID, 'PASSWORD_RESET', x.UserID);
    return { tempPassword: pw };
  });
}
function setUserStatus_(u, d) {
  requireAdmin_(u);
  if (d.userId === u.UserID) throw new Error('You cannot disable your own account.');
  const status = d.status === 'Active' ? 'Active' : 'Inactive';
  return withLock_(function () {
    const x = findUser_(d.userId);
    if (!x) throw new Error('User not found.');
    patch_(SH.USERS, x._row, { Status: status });
    audit_(u.UserID, status === 'Active' ? 'USER_ENABLED' : 'USER_DISABLED', x.UserID);
    return true;
  });
}

/**
 * Admin deletes a user (one role). A user with no diary, leave or task records is removed from the sheet.
 * A user with records is marked "Deleted": the login is removed, the mobile number is freed for reuse,
 * the name disappears from every list, and the past records stay in the sheet.
 */
function deleteUser_(u, d) {
  requireAdmin_(u);
  const id = String(d.userId || '');
  if (id === u.UserID) throw new Error('You cannot delete your own account.');
  return withLock_(function () {
    const x = findUser_(id);
    if (!x || x.Status === 'Deleted') throw new Error('User not found.');
    if (x.Role === 'ADMIN' && read_(SH.USERS).filter(function (y) { return y.Role === 'ADMIN' && y.Status === 'Active'; }).length <= 1) throw new Error('The last Admin cannot be deleted.');
    const used = readSince_(SH.DAYS, '2000-01-01').some(function (dy) { return dy.UserID === id; }) ||
      readSince_(SH.TASKS, '2000-01-01').some(function (t) { return t.UserID === id || t.AddedBy === id; }) ||
      read_(SH.LEAVES).some(function (l) { return l.UserID === id; }) ||
      read_(SH.ASG).some(function (t) { return t.AssignedTo === id || t.CreatedBy === id; });
    // nobody keeps this person as a hand-set approver
    read_(SH.USERS).forEach(function (y) {
      const rt = String(y.ReportsTo || '').split(',').map(function (s2) { return s2.trim(); }).filter(Boolean);
      if (rt.indexOf(id) >= 0) patch_(SH.USERS, y._row, { ReportsTo: rt.filter(function (z) { return z !== id; }).join(',') });
    });
    const auth = read_(SH.AUTH).filter(function (a) { return a.UserID === id; }).map(function (a) { return a._row; });
    deleteRows_(SH.AUTH, auth);
    const nl = read_(SH.NEWLOGINS).filter(function (a) { return a.UserID === id; }).map(function (a) { return a._row; });
    deleteRows_(SH.NEWLOGINS, nl);
    const x2 = findUser_(id);
    if (used) patch_(SH.USERS, x2._row, { Status: 'Deleted', Mobile: '', Email: '', ReportsTo: '' });
    else deleteRows_(SH.USERS, [x2._row]);
    audit_(u.UserID, 'USER_DELETED', id + ' ' + x.Name + ' (' + x.Role + ', mobile ending ' + String(cleanMobile_(x.Mobile)).slice(-4) + ')' + (used ? ', records kept' : ''));
    try { CacheService.getScriptCache().remove('R_' + SH.USERS); } catch (e) { }
    return { removed: !used, kept: used };
  });
}

// =================== NOTIFICATIONS & DAILY JOB ===================
/** Link put in emails: Settings > AppUrl (the GitHub Pages link) if set, else the Apps Script web app link. */
function appUrl_() {
  const own = String(getSetting_('AppUrl', '')).trim();
  if (/^https:\/\//.test(own)) return own;
  try { return ScriptApp.getService().getUrl() || ''; } catch (e) { return ''; }
}
function notify_(userId, subject, body) {
  try {
    if (getSetting_('InstantEmail', 'N') !== 'Y') return;
    const x = findUser_(userId);
    if (!x || !x.Email || x.Status !== 'Active' || MailApp.getRemainingDailyQuota() < 10) return;
    MailApp.sendEmail({ to: x.Email, subject: '[' + APP_NAME + '] ' + subject, body: body + '\n\nOpen the diary: ' + appUrl_() });
  } catch (e) { }
}
/** Runs every morning (install from the menu): emails each approver the days waiting, and each staff member a missed day. */
function dailyJob() {
  if (getSetting_('DailyDigest', 'Y') !== 'Y') return;
  const today = today_(), yday = addDays_(today, -1), url = appUrl_();
  const c = ctx_(addDays_(today, -REVIEW_LOOKBACK_DAYS), today), users = activeUsers_();
  const waiting = {};
  Object.keys(c.days).forEach(function (k) {
    const day = c.days[k], x = users.find(function (y) { return y.UserID === day.UserID; });
    if (!x || (day.Status !== 'Reported' && !(day.Status === 'PlanSubmitted' && day.Date >= today))) return;
    approversOf_(x).forEach(function (a) { (waiting[a] = waiting[a] || []).push(day); });
  });
  users.forEach(function (x) {
    if (!x.Email || MailApp.getRemainingDailyQuota() < 2) return;
    const lines = [];
    if (ri_(x.Role).diary) {
      const st = stateOf_(x, yday, c);
      if (st.code === 'N') lines.push('No task was updated in your diary for ' + yday + '.');
      if (st.code === 'S') lines.push('The completion of your tasks for ' + yday + ' was not updated.');
      if (st.code === 'T') lines.push('Your work of ' + yday + ' was returned for correction.');
    }
    const w = waiting[x.UserID] || [];
    if (w.length) {
      lines.push('Waiting for your approval: ' + w.length);
      w.slice(0, 15).forEach(function (day) { lines.push('  - ' + day.UserName + ', ' + day.Date + ': ' + (day.Status === 'PlanSubmitted' ? 'plan' : 'completion report') + ' (' + day.Tasks + ' tasks)'); });
    }
    if (!lines.length) return;
    try { MailApp.sendEmail({ to: x.Email, subject: '[' + APP_NAME + '] ' + today, body: 'Dear ' + x.Name + ',\n\n' + lines.join('\n') + '\n\nOpen the diary: ' + url }); } catch (e) { }
  });
}

// =================== SETUP (run from the sheet menu) ===================
function onOpen() {
  SpreadsheetApp.getUi().createMenu('Daily Work Diary')
    .addItem('1. Set up sheets and Admin', 'setupSheets')
    .addItem('2. Copy users from Farm Livelihood Desk', 'importFromDesk')
    .addItem('3. Create logins for new users', 'createLoginsForNewUsers')
    .addItem('4. Turn on daily reminders (8 AM)', 'installDailyTrigger')
    .addSeparator()
    .addItem('Check setup', 'checkSetup')
    .addItem('Clear speed cache', 'clearCache')
    .addItem('Use THIS sheet (run once after making a copy)', 'useThisSheet')
    .addItem('Move old months to an archive file', 'archiveOld')
    .addSeparator()
    .addItem('Clear test data (keeps setup and users)', 'clearTestData')
    .addToUi();
}

function setupSheets() {
  const ui = SpreadsheetApp.getUi(), ss = SpreadsheetApp.getActiveSpreadsheet();
  PropertiesService.getScriptProperties().setProperty('SS_ID', ss.getId());
  ss.setSpreadsheetTimeZone(TZ);
  Object.keys(HEADERS).forEach(function (name) {
    let s = ss.getSheetByName(name);
    if (!s) s = ss.insertSheet(name);
    const h = HEADERS[name];
    if (s.getMaxColumns() < h.length) s.insertColumnsAfter(s.getMaxColumns(), h.length - s.getMaxColumns());
    s.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold').setBackground('#1e5b3a').setFontColor('#ffffff');
    s.setFrozenRows(1);
    s.getRange(2, 1, Math.max(s.getMaxRows() - 1, 1), h.length).setNumberFormat('@');
  });
  const def = ss.getSheetByName('Sheet1');
  if (def && def.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(def);
  const us = ss.getSheetByName(SH.USERS);
  roleValidation_(true);
  us.getRange(2, 9, us.getMaxRows() - 1, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(['Active', 'Inactive', 'Deleted'], true).build());

  const have = {};
  read_(SH.SETTINGS).forEach(function (o) { have[o.Key] = true; });
  const defaults = [['OrgName', 'Tripura Rural Livelihood Mission'], ['WeeklyOff', DEFAULT_WEEKLY_OFF_], ['PlanBy', '11:00'], ['StartDate', addDays_(today_(), 1)],
    ['InstantEmail', 'N'], ['DailyDigest', 'Y'], ['AppUrl', ''], ['EvidenceRequired', 'N'], ['EvidenceFolderId', ''], ['PlaceOptions', DEFAULT_PLACES_]];
  defaults.forEach(function (kv) { if (!have[kv[0]]) append_(SH.SETTINGS, { Key: kv[0], Value: kv[1] }); });
  if (!getSetting_('EvidenceFolderId', '')) {
    const folder = DriveApp.createFolder('Daily Work Diary Evidence (do not share)');
    setSetting_('EvidenceFolderId', folder.getId());
  }
  ss.getSheetByName(SH.AUTH).hideSheet();
  Object.keys(HEADERS).forEach(forget_);

  const users = read_(SH.USERS);
  if (!users.some(function (x) { return x.Role === 'ADMIN' && x.UserID; })) {
    const r0 = ui.alert('Create Admin account', 'If you will copy the users from Farm Livelihood Desk (menu 2), click NO now and run menu 2 first: the Admin is copied with them.\n\nCreate a new Admin account now?', ui.ButtonSet.YES_NO);
    if (r0 !== ui.Button.YES) { ui.alert('Sheets are ready. Now run menu 2 (Copy users from Farm Livelihood Desk).'); return; }
    const r1 = ui.prompt('Create Admin account', 'Admin full name:', ui.ButtonSet.OK_CANCEL);
    if (r1.getSelectedButton() !== ui.Button.OK) return;
    const r2 = ui.prompt('Create Admin account', 'Admin 10-digit mobile number (used to log in):', ui.ButtonSet.OK_CANCEL);
    if (r2.getSelectedButton() !== ui.Button.OK) return;
    const r = validateUser_({ Name: r1.getResponseText(), Mobile: r2.getResponseText(), Role: 'ADMIN' }, users, '', null);
    if (r.err) { ui.alert(r.err + ' Run Setup again.'); return; }
    const v = r.val;
    v.UserID = nextId_(users, 'UserID', 'U'); v.Status = 'Active'; v.CreatedOn = now_();
    append_(SH.USERS, v);
    const pw = tempPassword_();
    setPassword_(v.UserID, pw, true);
    append_(SH.NEWLOGINS, { UserID: v.UserID, Name: v.Name, Mobile: v.Mobile, TempPassword: pw, CreatedOn: now_() });
    ui.alert('Setup complete.\n\nAdmin login\nMobile: ' + v.Mobile + '\nTemporary password: ' + pw + '\n\nYou will be asked to change it at first login.');
  } else {
    ui.alert('Setup complete. Sheets checked and repaired.');
  }
}

/**
 * Menu 2: copies Districts, Blocks, Users and their passwords from the Farm Livelihood Desk sheet.
 * Staff then log in here with the same mobile number and password. Nothing is changed in the other sheet.
 */
function importFromDesk() {
  try { roleValidation_(false); } catch (e) { }
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('Copy users from Farm Livelihood Desk', 'Paste the link (or ID) of the Farm Livelihood Desk Google Sheet:', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const m = String(r.getResponseText()).match(/[-\w]{25,}/);
  if (!m) { ui.alert('That is not a Google Sheet link.'); return; }
  let src;
  try { src = SpreadsheetApp.openById(m[0]); } catch (e) { ui.alert('Could not open that sheet: ' + e.message + '\nThe account running this script must have access to it.'); return; }
  const rowsOf = function (name) {
    const s = src.getSheetByName(name);
    if (!s || s.getLastRow() < 2) return [];
    const v = s.getDataRange().getValues(), h = v[0].map(function (x) { return String(x).trim(); });
    return v.slice(1).map(function (r2) { const o = {}; h.forEach(function (k, j) { o[k] = norm_(r2[j]); }); return o; });
  };
  const out = withLock_(function () {
    const n = { districts: 0, blocks: 0, users: 0, skipped: 0, passwords: 0 };
    const dHave = {}; read_(SH.DISTRICTS).forEach(function (x) { dHave[x.DistrictCode] = true; });
    rowsOf('Districts').forEach(function (x) { if (x.DistrictCode && !dHave[x.DistrictCode]) { append_(SH.DISTRICTS, x); dHave[x.DistrictCode] = true; n.districts++; } });
    const bHave = {}; read_(SH.BLOCKS).forEach(function (x) { bHave[x.BlockCode] = true; });
    rowsOf('Blocks').forEach(function (x) { if (x.BlockCode && !bHave[x.BlockCode]) { append_(SH.BLOCKS, x); bHave[x.BlockCode] = true; n.blocks++; } });
    const srcAuth = {}; rowsOf('Auth').forEach(function (a) { if (a.UserID) srcAuth[a.UserID] = a; });
    rowsOf('Users').forEach(function (x) {
      if (!x.UserID || !ROLE_INFO[x.Role]) { n.skipped++; return; }
      const users = read_(SH.USERS), mob = cleanMobile_(x.Mobile);
      if (users.some(function (o) { return cleanMobile_(o.Mobile) === mob && o.Role === x.Role && (o.DistrictCode || '') === (x.DistrictCode || '') && (o.BlockCode || '') === (x.BlockCode || ''); })) { n.skipped++; return; }
      const id = users.some(function (o) { return o.UserID === x.UserID; }) ? nextId_(users, 'UserID', 'U') : x.UserID;
      append_(SH.USERS, { UserID: id, Name: x.Name, Mobile: mob, Email: x.Email, Designation: x.Designation, Role: x.Role, DistrictCode: x.DistrictCode,
        BlockCode: x.BlockCode, Status: x.Status || 'Active', CreatedOn: x.CreatedOn || now_(), ReportsTo: '' });
      n.users++;
      if (linkAuth_(id, mob)) { n.passwords++; return; }            // same person already here: same password as here
      const a = srcAuth[x.UserID];
      if (a && a.Hash) { append_(SH.AUTH, { UserID: id, Salt: a.Salt, Hash: a.Hash, MustChange: a.MustChange || 'N', FailedCount: 0, LockedUntil: '', LastLogin: '' }); n.passwords++; }
      else { const pw = tempPassword_(); setPassword_(id, pw, true); append_(SH.NEWLOGINS, { UserID: id, Name: x.Name, Mobile: mob, TempPassword: pw, CreatedOn: now_() }); }
    });
    return n;
  });
  Object.keys(HEADERS).forEach(forget_);
  ui.alert('Copied from Farm Livelihood Desk:\n\nDistricts: ' + out.districts + '\nBlocks: ' + out.blocks + '\nUsers: ' + out.users +
    ' (' + out.passwords + ' with their existing password)\nAlready here or not valid: ' + out.skipped +
    '\n\nStaff log in with the same mobile number and password as in Farm Livelihood Desk. A password changed later in one app does not change in the other.' +
    '\n\nNow add the CLMs and BASIX staff (Users screen in the app, or rows in the Users tab, then menu 3).');
}

/** Gives a login to every row in Users that has a Name and Mobile but no UserID yet. */
function createLoginsForNewUsers() {
  try { roleValidation_(false); } catch (e) { }
  const ui = SpreadsheetApp.getUi();
  const res = withLock_(function () {
    const users = read_(SH.USERS), created = [], errors = [];
    users.forEach(function (x) {
      if (x.UserID || (!x.Name && !x.Mobile)) return;
      const r = validateUser_(x, users.filter(function (o) { return o.UserID || o._row < x._row; }), '', x._row);
      if (r.err) { errors.push('Row ' + x._row + ' (' + (x.Name || 'no name') + '): ' + r.err); return; }
      const v = r.val;
      v.UserID = nextId_(users, 'UserID', 'U'); v.Status = 'Active'; v.CreatedOn = now_();
      patch_(SH.USERS, x._row, v);
      x.UserID = v.UserID; x.Mobile = v.Mobile;
      if (linkAuth_(v.UserID, v.Mobile)) {
        append_(SH.NEWLOGINS, { UserID: v.UserID, Name: v.Name, Mobile: v.Mobile, TempPassword: '(extra role: same password as existing login)', CreatedOn: now_() });
        created.push(v.UserID); return;
      }
      const pw = tempPassword_();
      setPassword_(v.UserID, pw, true);
      append_(SH.NEWLOGINS, { UserID: v.UserID, Name: v.Name, Mobile: v.Mobile, TempPassword: pw, CreatedOn: now_() });
      created.push(v.UserID);
    });
    return { created: created, errors: errors };
  });
  ui.alert(res.created.length + ' login(s) created. Temporary passwords are in the "NewLogins" tab.\nShare each one privately, then delete those rows.' +
    (res.errors.length ? '\n\nNot created:\n' + res.errors.slice(0, 15).join('\n') : ''));
}

function installDailyTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'dailyJob') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('dailyJob').timeBased().everyDays(1).atHour(8).inTimezone(TZ).create();
  SpreadsheetApp.getUi().alert('Email reminders will be sent every morning around 8 AM (to staff who have an email address).');
}

function checkSetup() {
  const out = [];
  const id = PropertiesService.getScriptProperties().getProperty('SS_ID');
  out.push('Sheet linked to web app: ' + (id ? 'Yes' : 'NO. Run menu 1 (Set up sheets and Admin).'));
  try {
    const act = SpreadsheetApp.getActiveSpreadsheet();
    if (id && act && id !== act.getId()) out.push('WARNING: the app is saving into ANOTHER spreadsheet, not this one. If this sheet is a copy, run menu "Use THIS sheet".');
  } catch (e) { }
  Object.keys(HEADERS).forEach(function (n) { try { sheet_(n); } catch (e) { out.push('Missing tab: ' + n); } });
  try {
    const users = read_(SH.USERS).filter(function (u) { return u.UserID; }), auth = read_(SH.AUTH);
    out.push('Users with login: ' + users.length);
    const count = {}; users.forEach(function (x) { if (x.Status === 'Active') count[x.Role] = (count[x.Role] || 0) + 1; });
    out.push('Active by post: ' + ROLE_ORDER_.filter(function (k) { return count[k]; }).map(function (k) { return k + ' ' + count[k]; }).join(', '));
    users.filter(function (u) { return u.Role === 'ADMIN'; }).forEach(function (a) {
      out.push('Admin: ' + a.Name + ', mobile ' + cleanMobile_(a.Mobile) + ', status ' + a.Status + ', password record ' + (auth.some(function (x) { return x.UserID === a.UserID && x.Hash; }) ? 'Yes' : 'NO'));
    });
    const noAppr = diaryUsers_().filter(function (x) { return x.Role !== 'SMM' && !approversOf_(x).length; });
    if (noAppr.length) out.push('Staff with no approver (their days are approved automatically): ' + noAppr.slice(0, 10).map(function (x) { return x.Name + ' (' + x.Role + ')'; }).join(', '));
    const unknown = users.filter(function (x) { return !ROLE_INFO[x.Role]; });
    if (unknown.length) out.push('Users with an unknown role: ' + unknown.length);
  } catch (e) { out.push('Could not read users: ' + e.message); }
  out.push('Weekly off: ' + getSetting_('WeeklyOff', DEFAULT_WEEKLY_OFF_) + '. Plan due by: ' + getSetting_('PlanBy', '11:00') + '. Diary start date: ' + getSetting_('StartDate', ''));
  const t = Date.now(); hash_('test', 'salt');
  out.push('Password check speed: ' + (Date.now() - t) + ' ms');
  try { out.push('DayLog rows: ' + Math.max(0, sheet_(SH.DAYS).getLastRow() - 1) + ', DailyTasks rows: ' + Math.max(0, sheet_(SH.TASKS).getLastRow() - 1)); } catch (e) { }
  out.push('Code version: ' + APP_VERSION);
  out.push('Web app link: ' + (appUrl_() || 'NOT DEPLOYED'));
  out.push('Server link for GitHub config.js: ' + ((function () { try { return ScriptApp.getService().getUrl(); } catch (e) { return ''; } })() || 'NOT DEPLOYED'));
  const msg = out.join('\n');
  Logger.log(msg);
  try { SpreadsheetApp.getUi().alert(msg); } catch (e) { }
  return msg;
}
/**
 * Menu: run once in a COPY of the sheet (File > Make a copy), before deploying the copy's web app.
 *  - makes the app save into THIS spreadsheet (a copy may still point to the original one);
 *  - rebuilds the month index of DayLog and DailyTasks for the rows in this sheet;
 *  - clears links that belong to the original (archive file, evidence folder), so the copy keeps its own.
 * Users, passwords, settings and diary data in this sheet are not changed. Safe to run again.
 */
function useThisSheet() {
  const ui = SpreadsheetApp.getUi(), ss = SpreadsheetApp.getActiveSpreadsheet();
  const p = PropertiesService.getScriptProperties(), old = p.getProperty('SS_ID');
  const ok = ui.alert('Use this sheet', 'From now on, this script (and its web app) will save all data into:\n\n"' + ss.getName() + '"\n\n' +
    (old && old !== ss.getId() ? 'Until now it was saving into ANOTHER spreadsheet (the original). That one will no longer be changed by this script.\n\n' : '') + 'Continue?', ui.ButtonSet.YES_NO);
  if (ok !== ui.Button.YES) return;
  p.setProperty('SS_ID', ss.getId());
  SS_OBJ_ = ss;
  const res = withLock_(function () {
    Object.keys(HEADERS).forEach(forget_);
    const n = rebuildIndex_();
    ['ArchiveFileId', 'EvidenceFolderId'].forEach(function (k) { if (getSetting_(k, '')) setSetting_(k, ''); });
    Object.keys(HEADERS).forEach(forget_);
    return n;
  });
  ui.alert('Done. This script now uses this spreadsheet.\n\n' + res.join('\n') +
    '\n\nNext: Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone), and put its /exec link in config.js on GitHub.' +
    '\nUploaded files of the copy will go to a new Drive folder.');
}
/** Rebuilds the "first row of each month" index of DayLog and DailyTasks from the Date column. */
function rebuildIndex_() {
  const p = PropertiesService.getScriptProperties(), all = p.getProperties(), out = [];
  Object.keys(all).forEach(function (k) { if (k.indexOf('RX_') === 0) p.deleteProperty(k); });
  [SH.DAYS, SH.TASKS].forEach(function (name) {
    const s = sheet_(name), last = s.getLastRow();
    if (last < 2) { out.push(name + ': empty'); return; }
    const col = HEADERS[name].indexOf('Date') + 1;
    const dates = s.getRange(2, col, last - 1, 1).getValues().map(function (r) { return String(norm_(r[0])).slice(0, 10); });
    let lo = '', hi = '';
    dates.forEach(function (d) { if (!isDate_(d)) return; const m = d.slice(0, 7); if (!lo || m < lo) lo = m; if (!hi || m > hi) hi = m; });
    if (!lo) { out.push(name + ': no dates'); return; }
    let months = 0;
    for (let m = lo; m <= hi; m = addDays_(monthEnd_(m), 1).slice(0, 7)) {
      const start = m + '-01';
      // a screen reads from the first row dated in or after the month, so no later row is ever missed
      const i = dates.findIndex(function (d) { return isDate_(d) && d >= start; });
      if (i >= 0) { p.setProperty('RX_' + name + '_' + m, String(i + 2)); months++; }
    }
    out.push(name + ': ' + (last - 1) + ' rows, ' + months + ' months indexed');
  });
  PROPS_MEMO_ = null;
  return out;
}
function clearCache() {
  Object.keys(SHARED_CACHE_).forEach(forget_);
  try { SpreadsheetApp.getUi().alert('Cache cleared. The app will read fresh data from the sheet.'); } catch (e) { }
}

/**
 * Menu: move old months of DayLog and DailyTasks to a separate archive spreadsheet (keeps the main sheet fast).
 * Dashboards then start from the first month kept.
 */
function archiveOld() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('Archive old months', 'How many recent months should stay in this sheet? (for example 12)', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const keep = Math.max(3, Math.round(Number(r.getResponseText()) || 12));
  const t = today_(), y = Number(t.slice(0, 4)), mo = Number(t.slice(5, 7)) - (keep - 1);
  const d0 = new Date(Date.UTC(y, mo - 1, 1)), keepFrom = d0.toISOString().slice(0, 7);
  const res = withLock_(function () {
    let arch = null;
    const aid = getSetting_('ArchiveFileId', '');
    if (aid) { try { arch = SpreadsheetApp.openById(aid); } catch (e) { arch = null; } }
    if (!arch) { arch = SpreadsheetApp.create(APP_NAME + ' - archive'); setSetting_('ArchiveFileId', arch.getId()); }
    const done = [];
    [SH.DAYS, SH.TASKS].forEach(function (name) {
      const all = PropertiesService.getScriptProperties().getProperties(), pre = 'RX_' + name + '_';
      const months = Object.keys(all).filter(function (k) { return k.indexOf(pre) === 0; }).map(function (k) { return k.slice(pre.length); }).sort();
      const firstKeep = months.find(function (x) { return x >= keepFrom; });
      const s = sheet_(name), last = s.getLastRow();
      const cut = firstKeep ? Number(all[pre + firstKeep]) : last + 1;     // rows 2 .. cut-1 go to the archive
      if (!(cut > 2)) return;
      const h = HEADERS[name], vals = s.getRange(2, 1, cut - 2, h.length).getValues();
      let as = arch.getSheetByName(name);
      if (!as) { as = arch.insertSheet(name); as.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold'); }
      as.getRange(as.getLastRow() + 1, 1, vals.length, h.length).setNumberFormat('@').setValues(vals);
      s.deleteRows(2, cut - 2);
      const p = PropertiesService.getScriptProperties();
      months.forEach(function (x) {
        if (x < keepFrom) p.deleteProperty(pre + x);
        else p.setProperty(pre + x, String(Number(all[pre + x]) - (cut - 2)));
      });
      done.push(name + ': ' + vals.length + ' rows');
      forget_(name);
    });
    PROPS_MEMO_ = null;
    setSetting_('ArchivedBefore', keepFrom + '-01');
    return { done: done, url: arch.getUrl() };
  });
  ui.alert(res.done.length ? 'Moved to the archive file:\n' + res.done.join('\n') + '\n\nArchive: ' + res.url + '\nDashboards now start from ' + keepFrom + '.' : 'Nothing older than ' + keepFrom + ' to move.');
}

/** Menu: clear test data. Makes a backup copy first. Keeps settings, districts, blocks, holidays, users and passwords. */
function clearTestData() {
  const ui = SpreadsheetApp.getUi(), ss = SpreadsheetApp.getActiveSpreadsheet();
  const tabs = [SH.DAYS, SH.TASKS, SH.LEAVES, SH.AUDIT, SH.NEWLOGINS];
  const r1 = ui.alert('Clear test data', 'This will EMPTY these tabs:\n\n' + tabs.join(', ') +
    '\n\nIt KEEPS: settings, districts, blocks, holidays, users and passwords.\n\nA backup copy of the whole sheet is made first.\n\nContinue?', ui.ButtonSet.YES_NO);
  if (r1 !== ui.Button.YES) return;
  const r2 = ui.prompt('Confirm', 'Type CLEAR (in capitals) to confirm:', ui.ButtonSet.OK_CANCEL);
  if (r2.getSelectedButton() !== ui.Button.OK || r2.getResponseText().trim() !== 'CLEAR') { ui.alert('Nothing was cleared.'); return; }
  const stamp = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH-mm');
  const backup = ss.copy(ss.getName() + ' - backup before clearing ' + stamp);
  const done = [];
  tabs.forEach(function (name) {
    const s = ss.getSheetByName(name);
    if (!s) return;
    const last = s.getLastRow();
    if (last > 1) { s.deleteRows(2, last - 1); done.push(name + ' (' + (last - 1) + ' rows)'); }
  });
  const p = PropertiesService.getScriptProperties(), all = p.getProperties();
  Object.keys(all).forEach(function (k) { if (k.indexOf('RX_') === 0) p.deleteProperty(k); });
  setSetting_('StartDate', today_());
  Object.keys(HEADERS).forEach(forget_);
  ui.alert('Test data cleared.\n\n' + (done.length ? done.join('\n') : 'The tabs were already empty.') +
    '\n\nThe diary now starts from today.\nBackup saved in your Google Drive as:\n"' + backup.getName() + '"');
}

/** Called by the "Test connection" link on the login page. Needs no login. */
function ping() {
  const r = { server: 'OK', time: now_() };
  try { r.sheet = ss_().getName(); } catch (e) { r.sheetError = String((e && e.message) || e); }
  try {
    const u = read_(SH.USERS).filter(function (x) { return x.UserID; });
    r.users = u.length;
    r.admin = u.some(function (x) { return x.Role === 'ADMIN'; });
  } catch (e) { r.usersError = String((e && e.message) || e); }
  try { const t = Date.now(); hash_('x', 'y'); r.hashMs = Date.now() - t; } catch (e) { r.hashError = String((e && e.message) || e); }
  try { const l = LockService.getScriptLock(); l.waitLock(10000); l.releaseLock(); r.lock = 'OK'; } catch (e) { r.lockError = String((e && e.message) || e); }
  return r;
}
function bumpVisits_() {
  try {
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(3000)) return;
    try {
      const p = PropertiesService.getScriptProperties();
      p.setProperty('VISITS', String(Number(p.getProperty('VISITS') || 0) + 1));
    } finally { lock.releaseLock(); }
  } catch (e) { }
}
function visitorInfo() {
  return { count: Number(PropertiesService.getScriptProperties().getProperty('VISITS') || 0), version: APP_VERSION };
}
