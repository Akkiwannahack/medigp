// MediGP app logic: shared by the website and the Android app.
import { initializeApp } from 'firebase/app';
import { initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, signInWithEmailAndPassword, signOut, onAuthStateChanged } from 'firebase/auth';
import { initializeFirestore, persistentLocalCache, persistentSingleTabManager, doc, onSnapshot, setDoc, updateDoc, deleteField, FieldPath } from 'firebase/firestore';
import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { TextToSpeech } from '@capacitor-community/text-to-speech';
import { firebaseConfig } from './firebase-config.js';
import { L } from './strings.js';

const NATIVE = Capacitor.isNativePlatform();
const SLOT_IDS = ['m', 'a', 'n'];
const PEOPLE = ['aaji', 'aajoba'];
const DEF_SLOTS = { m: '08:00', a: '13:00', n: '20:00' };
const OLD_KEY = 'medigp-v1';      // data saved by the first (offline-only) version
const PREF_KEY = 'medigp-prefs';  // per-device settings: language, open tab, alarms already rung
const CACHE_KEY = 'medigp-cache'; // last synced copy, so the screen shows instantly

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const fmt12 = t => { let [h, m] = t.split(':').map(Number); const ap = h < 12 ? 'AM' : 'PM'; h = h % 12 || 12; return `${h}:${pad(m)} ${ap}`; };
const uid = () => Math.random().toString(36).slice(2, 9);
const load = k => { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } };
const store = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };

/* ---------- state ---------- */
function sampleData() {
  const inDays = n => { const d = new Date(); d.setDate(d.getDate() + n); return dayKey(d); };
  return {
    boxTime: '21:30', taken: {}, people: {
      aaji: { slots: { ...DEF_SLOTS }, doc: { date: inDays(12), note: 'Dr. Kulkarni' }, meds: [
        { id: uid(), name: 'BP tablet', desc: 'BP साठी', dose: '1 गोळी', slots: ['m'], food: 'after' },
        { id: uid(), name: 'Calcium', desc: 'हाडांसाठी', dose: '1 गोळी', slots: ['a'], food: 'after' }] },
      aajoba: { slots: { ...DEF_SLOTS }, doc: { date: inDays(5), note: 'Dr. Joshi' }, meds: [
        { id: uid(), name: 'Heart tablet', desc: 'हृदयासाठी', dose: '1 गोळी', slots: ['m'], food: 'after' }] }
    }
  };
}
// Bring any older saved shape up to date.
function normalise(d) {
  d = d || {};
  d.people = d.people || {};
  for (const pk of PEOPLE) {
    const p = d.people[pk] = d.people[pk] || { meds: [] };
    p.slots = { ...DEF_SLOTS, ...(p.slots || {}) };
    p.meds = p.meds || [];
    const OLD = { '08:00': 'm', '13:00': 'a', '20:00': 'n' };
    for (const m of p.meds) if (!m.slots) { m.slots = [...new Set((m.times || []).map(t => OLD[t] || 'm'))]; delete m.times; }
  }
  d.boxTime = d.boxTime || '21:30';
  d.taken = d.taken || {};
  return d;
}

const old = load(OLD_KEY);
const prefs = Object.assign({ lang: old?.lang || 'mr', person: old?.person || 'aaji', fired: {} }, load(PREF_KEY) || {});
let D = normalise(load(CACHE_KEY) || (old?.people ? { people: old.people, boxTime: old.boxTime, taken: old.taken } : null) || sampleData());
const savePrefs = () => store(PREF_KEY, prefs);

const T = (k, v = {}) => (L[prefs.lang][k] ?? L.en[k] ?? k).replace(/\{(\w+)\}/g, (_, x) => v[x] ?? '');
const who = pk => T(pk);

/* ---------- Firebase sync ---------- */
const configured = firebaseConfig && firebaseConfig.apiKey && !firebaseConfig.apiKey.startsWith('PASTE');
let fbAuth = null, fs = null, ref = null, unsub = null, syncState = configured ? 'offline' : 'local';

if (configured) {
  const app = initializeApp(firebaseConfig);
  fbAuth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
  try { fs = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentSingleTabManager() }) }); }
  catch (e) { fs = initializeFirestore(app, {}); }
}

function setSync(s) { syncState = s; renderSync(); }
function renderSync() {
  const el = $('sync'); if (!el) return;
  el.textContent = T({ local: 'syncLocal', offline: 'syncOff', ok: 'syncOk', saving: 'syncSaving' }[syncState]);
}

function startSync(user) {
  ref = doc(fs, 'families', user.uid);
  let first = true;
  unsub = onSnapshot(ref, { includeMetadataChanges: true }, snap => {
    if (!snap.exists()) {
      if (!snap.metadata.fromCache) setDoc(ref, D).catch(() => {}); // first login: upload what is on this phone
      return;
    }
    D = normalise(snap.data());
    store(CACHE_KEY, D);
    setSync(snap.metadata.hasPendingWrites ? 'saving' : snap.metadata.fromCache ? 'offline' : 'ok');
    render(); scheduleNative();
    if (first) { first = false; pruneOld(); }
  }, () => setSync('offline'));
}

// Save the medicines / times / doctor visit. The whole list is tiny, so it is saved as one document.
function saveData() {
  store(CACHE_KEY, D);
  render(); scheduleNative();
  if (ref) { setSync('saving'); setDoc(ref, { people: D.people, boxTime: D.boxTime }, { merge: true }).catch(() => setSync('offline')); }
}
// Taken ticks are saved one field at a time so two phones ticking at once don't overwrite each other.
function saveTaken(day, id, val) {
  D.taken[day] = D.taken[day] || {};
  if (val) D.taken[day][id] = val; else delete D.taken[day][id];
  store(CACHE_KEY, D); render();
  if (ref) updateDoc(ref, new FieldPath('taken', day, id), val || deleteField()).catch(() => {});
}
function pruneOld() {
  const now = new Date();
  for (const d of Object.keys(D.taken)) if ((now - new Date(d)) > 8 * 864e5) {
    delete D.taken[d];
    if (ref) updateDoc(ref, new FieldPath('taken', d), deleteField()).catch(() => {});
  }
  for (const d of Object.keys(prefs.fired)) if ((now - new Date(d)) > 3 * 864e5) delete prefs.fired[d];
  savePrefs();
}

/* ---------- speech ---------- */
let voices = [];
function webVoice() {
  try { voices = speechSynthesis.getVoices(); } catch (e) {}
  if (prefs.lang === 'mr') {
    const mr = voices.find(x => /^mr/i.test(x.lang)); if (mr) return { v: mr, lang: 'mr-IN', st: 'ok' };
    const hi = voices.find(x => /^hi/i.test(x.lang)); if (hi) return { v: hi, lang: 'hi-IN', st: 'alt' };
    return { v: null, lang: 'mr-IN', st: 'none' };
  }
  const en = voices.find(x => /en-IN/i.test(x.lang)) || voices.find(x => /^en/i.test(x.lang));
  return { v: en || null, lang: 'en-IN', st: en ? 'ok' : 'none' };
}
let nativeLang = null;
async function pickNativeLang() {
  const want = prefs.lang === 'mr' ? ['mr-IN', 'hi-IN'] : ['en-IN', 'en-US'];
  for (const l of want) { try { if ((await TextToSpeech.isLanguageSupported({ lang: l })).supported) return nativeLang = l; } catch (e) {} }
  return nativeLang = want[0];
}
async function speak(text) {
  if (NATIVE) {
    try { await TextToSpeech.stop(); } catch (e) {}
    try { await TextToSpeech.speak({ text, lang: nativeLang || await pickNativeLang(), rate: 0.85, queueStrategy: 0 }); } catch (e) {}
    return;
  }
  try { speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(text), p = webVoice(); u.lang = p.lang; if (p.v) u.voice = p.v; u.rate = .85; speechSynthesis.speak(u); } catch (e) {}
}
function stopSpeech() { if (NATIVE) TextToSpeech.stop().catch(() => {}); else try { speechSynthesis.cancel(); } catch (e) {} }
async function voiceNote() {
  if (NATIVE) {
    const l = await pickNativeLang();
    $('voiceTxt').textContent = prefs.lang === 'mr' && l !== 'mr-IN' ? T('voiceAlt') : '';
    return;
  }
  const p = webVoice();
  $('voiceTxt').textContent = p.st === 'ok' ? T('voiceOk', { v: p.v.name }) : p.st === 'alt' ? T('voiceAlt') : T('voiceNone');
}
let actx;
function chime() {
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    [0, .35, .7].forEach((t, i) => {
      const o = actx.createOscillator(), g = actx.createGain(); o.frequency.value = [784, 988, 1175][i];
      g.gain.setValueAtTime(.0001, actx.currentTime + t); g.gain.exponentialRampToValueAtTime(.4, actx.currentTime + t + .02);
      g.gain.exponentialRampToValueAtTime(.0001, actx.currentTime + t + .6); o.connect(g).connect(actx.destination); o.start(actx.currentTime + t); o.stop(actx.currentTime + t + .65);
    });
  } catch (e) {}
}

/* ---------- doses ---------- */
const P = () => D.people[prefs.person];
const foodTxt = f => f === 'any' ? '' : T(f);
function dosesFor(pk) {
  const p = D.people[pk];
  return SLOT_IDS.map(sid => ({ sid, t: p.slots[sid], meds: p.meds.filter(m => m.slots.includes(sid)) })).filter(s => s.meds.length).sort((a, b) => a.t < b.t ? -1 : 1);
}
const tkey = (pk, mid, sid) => `${pk}|${mid}|${sid}`;
const isTaken = (pk, mid, sid) => !!(D.taken[dayKey(new Date())] || {})[tkey(pk, mid, sid)];

/* ---------- Android alarms (ring even when the phone is locked) ---------- */
const NID = { aaji: { m: 11, a: 12, n: 13 }, aajoba: { m: 21, a: 22, n: 23 }, box: 30 };
let schedTimer = null, nativeReady = false;
function scheduleNative() {
  if (!NATIVE || !nativeReady) return;
  clearTimeout(schedTimer);
  schedTimer = setTimeout(async () => {
    try {
      const pending = await LocalNotifications.getPending();
      if (pending.notifications.length) await LocalNotifications.cancel({ notifications: pending.notifications.map(n => ({ id: n.id })) });
      const list = [];
      for (const pk of PEOPLE) for (const s of dosesFor(pk)) {
        const [h, m] = s.t.split(':').map(Number);
        list.push({
          id: NID[pk][s.sid], channelId: 'medigp-alarm',
          title: T('alarmT', { who: who(pk) }),
          body: s.meds.map(x => `${x.name}: ${x.dose}`).join(', '),
          largeBody: s.meds.map(x => `${x.name}: ${x.dose}`).join('\n'),
          schedule: { on: { hour: h, minute: m }, allowWhileIdle: true },
          extra: { type: 'dose', pk, sid: s.sid }
        });
      }
      const [bh, bm] = D.boxTime.split(':').map(Number);
      list.push({ id: NID.box, channelId: 'medigp-alarm', title: T('boxAlarm'), body: T('boxFor'), schedule: { on: { hour: bh, minute: bm }, allowWhileIdle: true }, extra: { type: 'box' } });
      await LocalNotifications.schedule({ notifications: list });
    } catch (e) { console.warn('schedule failed', e); }
  }, 400);
}
async function setupNative() {
  if (!NATIVE) return;
  try {
    await LocalNotifications.createChannel({ id: 'medigp-alarm', name: 'Medicine alarms', description: 'Medicine and pill box reminders', importance: 5, visibility: 1, vibration: true });
    let p = await LocalNotifications.checkPermissions();
    if (p.display !== 'granted') p = await LocalNotifications.requestPermissions();
    nativeReady = p.display === 'granted';
    await checkExact();
    LocalNotifications.addListener('localNotificationActionPerformed', a => {
      const x = a.notification.extra || {};
      if (x.type === 'dose') { const meds = dosesFor(x.pk).find(s => s.sid === x.sid)?.meds || []; prefs.person = x.pk; savePrefs(); render(); if (meds.length) doseAlarm(x.pk, x.sid, meds, 'dose'); }
      else if (x.type === 'box') startBox();
    });
    LocalNotifications.addListener('localNotificationReceived', n => {
      // App is open when the alarm time comes: show the big screen and speak too.
      const x = n.extra || {}, k = dayKey(new Date());
      prefs.fired[k] = prefs.fired[k] || {};
      if (x.type === 'dose' && !prefs.fired[k][x.pk + x.sid]) { prefs.fired[k][x.pk + x.sid] = 1; savePrefs(); fire({ type: 'dose', pk: x.pk, sid: x.sid, meds: dosesFor(x.pk).find(s => s.sid === x.sid)?.meds || [] }); }
      if (x.type === 'box' && !prefs.fired[k].box) { prefs.fired[k].box = 1; savePrefs(); fire({ type: 'box' }); }
    });
  } catch (e) { console.warn(e); }
  renderAlarmStatus();
  scheduleNative();
}
let exactOk = true;
async function checkExact() {
  try { exactOk = (await LocalNotifications.checkExactNotificationSetting()).exact_alarm === 'granted'; } catch (e) { exactOk = true; }
}
function renderAlarmStatus() {
  if (!NATIVE) return;
  $('notifTxt').textContent = !nativeReady ? T('nativeNoPerm') : exactOk ? T('nativeOk') : T('nativeExact');
  $('notif').textContent = !nativeReady ? T('allowNotif') : exactOk ? T('allowNotif') : T('fixExact');
  $('notif').style.display = nativeReady && exactOk ? 'none' : '';
}

/* ---------- render ---------- */
function render() {
  const now = new Date(), nowHM = hm(now), loc = prefs.lang === 'mr' ? 'mr-IN' : 'en-IN';
  document.documentElement.lang = prefs.lang; document.body.className = prefs.person;
  for (const el of document.querySelectorAll('[data-t]')) el.textContent = T(el.dataset.t);
  $('lang').textContent = T('langBtn'); $('t-aaji').textContent = who('aaji'); $('t-aajoba').textContent = who('aajoba');
  $('f-dose').placeholder = T('dosePh');
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', b.dataset.p === prefs.person);
  $('clock').textContent = fmt12(nowHM);
  const ds = dosesFor(prefs.person);

  const pending = ds.flatMap(s => s.meds.filter(m => !isTaken(prefs.person, m.id, s.sid)).map(m => ({ ...m, t: s.t })));
  const missed = pending.filter(m => m.t <= nowHM);
  const up = ds.find(s => s.t > nowHM);
  $('next').innerHTML = missed.length ? `<div class="big">${esc(T('dueNow', { who: who(prefs.person), n: missed.length }))}</div><p>${missed.map(m => esc(m.name)).join(', ')}. ${esc(T('dueHint'))}</p>`
    : up ? `<div class="big">${esc(T('nextUp', { slot: T(up.sid), t: fmt12(up.t) }))}</div><p>${up.meds.map(m => `${esc(m.name)} (${esc(m.dose)})`).join(', ')}</p>`
    : `<div class="big">${esc(T('allDone'))}</div><p>${esc(T('allDoneP', { who: who(prefs.person) }))}</p>`;

  $('today').innerHTML = ds.length ? ds.map(s => `<div class="slot"><h3>${esc(T(s.sid))} <span style="font-size:17px">${fmt12(s.t)}</span></h3>${
    s.meds.map(m => {
      const tk = isTaken(prefs.person, m.id, s.sid), ms = !tk && s.t <= nowHM;
      return `<div class="dose${ms ? ' missed' : ''}"><div><b>${esc(m.name)}</b><small>${esc(m.dose)}${foodTxt(m.food) ? ', ' + esc(foodTxt(m.food)) : ''}</small> ${ms ? `<span class="tag">${esc(T('due'))}</span>` : ''}</div>
      <button class="take${tk ? ' done' : ''}" data-take="${esc(m.id)}|${s.sid}">${esc(T(tk ? 'taken' : 'take'))}</button></div>`;
    }).join('')}</div>`).join('') : `<p>${esc(T('noMeds'))}</p>`;

  $('meds').innerHTML = P().meds.map(m => `<div class="med"><div><b>${esc(m.name)}</b>${m.desc ? `<p>${esc(m.desc)}</p>` : ''}<p><b style="font-size:18px;color:var(--ink)">${esc(m.dose)}</b> · ${m.slots.map(s => esc(T(s))).join(', ')}${foodTxt(m.food) ? ' · ' + esc(foodTxt(m.food)) : ''}</p></div>
    <button class="ghost" data-edit="${esc(m.id)}">${esc(T('edit'))}</button></div>`).join('') || `<p>${esc(T('noMeds'))}</p>`;

  const d = P().doc;
  if (d && d.date) {
    const [y, mo, da] = d.date.split('-').map(Number), target = new Date(y, mo - 1, da), today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const n = Math.round((target - today) / 864e5), when = target.toLocaleDateString(loc, { weekday: 'long', day: 'numeric', month: 'long' });
    $('doc').innerHTML = `<div class="row" style="justify-content:space-between"><div><div class="count">${esc(n > 1 ? T('days', { n }) : n === 1 ? T('day1') : n === 0 ? T('todayV') : T('passed'))}</div>
      <p style="margin:4px 0 0">${esc(n >= 0 ? T('until', { d: when }) : T('last', { d: when }))}</p><p style="margin:0;color:var(--soft)">${esc(d.note)}</p></div>
      <button class="ghost" id="docEdit">${esc(T('change'))}</button></div>`;
  } else $('doc').innerHTML = `<div class="row"><p style="margin:0">${esc(T('noVisit'))}</p><button class="primary" id="docEdit">${esc(T('setDate'))}</button></div>`;
  $('boxDesc').textContent = T('boxDesc', { t: fmt12(D.boxTime) });
  $('account').textContent = fbAuth?.currentUser ? T('signedInAs', { e: fbAuth.currentUser.email }) : T('notSynced');
  $('signout').style.display = fbAuth?.currentUser ? '' : 'none';
  renderSync(); renderAlarmStatus();
}

/* ---------- events ---------- */
$('lang').onclick = () => { prefs.lang = prefs.lang === 'mr' ? 'en' : 'mr'; nativeLang = null; savePrefs(); render(); voiceNote(); scheduleNative(); };
document.querySelector('.tabs').onclick = e => { const p = e.target.dataset.p; if (p) { prefs.person = p; savePrefs(); render(); window.scrollTo(0, 0); } };
document.addEventListener('click', e => {
  const tk = e.target.closest('[data-take]');
  if (tk) { const k = dayKey(new Date()), id = `${prefs.person}|${tk.dataset.take}`; saveTaken(k, id, (D.taken[k] || {})[id] ? null : Date.now()); }
  const ed = e.target.closest('[data-edit]'); if (ed) openMed(ed.dataset.edit);
  if (e.target.id === 'docEdit') { const d = P().doc || {}; $('d-date').value = d.date || ''; $('d-note').value = d.note || ''; $('docDlg').showModal(); }
});

let editing = null;
function openMed(id) {
  editing = id; const m = P().meds.find(x => x.id === id) || { name: '', desc: '', dose: '', slots: ['m'], food: 'after' };
  $('medDlgTitle').textContent = id ? T('editMed') : T('addFor', { who: who(prefs.person) });
  $('f-name').value = m.name; $('f-desc').value = m.desc; $('f-dose').value = m.dose; $('f-food').value = m.food;
  $('f-times').innerHTML = SLOT_IDS.map(s => `<label><input type="checkbox" value="${s}" ${m.slots.includes(s) ? 'checked' : ''}> ${esc(T(s))} (${fmt12(P().slots[s])})</label>`).join('');
  $('f-del').style.visibility = id ? 'visible' : 'hidden'; $('f-del').textContent = T('del'); delete $('f-del').dataset.sure;
  $('medDlg').showModal();
}
$('add').onclick = () => openMed(null);
$('f-cancel').onclick = () => $('medDlg').close();
$('f-del').onclick = () => {
  if ($('f-del').dataset.sure) { P().meds = P().meds.filter(m => m.id !== editing); saveData(); $('medDlg').close(); }
  else { $('f-del').dataset.sure = 1; $('f-del').textContent = T('delSure'); setTimeout(() => { delete $('f-del').dataset.sure; $('f-del').textContent = T('del'); }, 3000); }
};
$('medForm').onsubmit = e => {
  e.preventDefault();
  const slots = [...$('f-times').querySelectorAll('input:checked')].map(i => i.value);
  if (!slots.length) { $('f-times').style.outline = '3px solid var(--miss)'; return; }
  $('f-times').style.outline = '';
  const m = { id: editing || uid(), name: $('f-name').value.trim(), desc: $('f-desc').value.trim(), dose: $('f-dose').value.trim(), slots, food: $('f-food').value };
  const M = P().meds, i = M.findIndex(x => x.id === editing); if (i >= 0) M[i] = m; else M.push(m);
  saveData(); $('medDlg').close();
};
$('d-cancel').onclick = () => $('docDlg').close();
$('docForm').onsubmit = e => { e.preventDefault(); P().doc = { date: $('d-date').value, note: $('d-note').value.trim() }; saveData(); $('docDlg').close(); };
$('boxEdit').onclick = () => { $('b-time').value = D.boxTime; $('timeDlg').showModal(); };
$('b-cancel').onclick = () => $('timeDlg').close();
$('timeForm').onsubmit = e => { e.preventDefault(); D.boxTime = $('b-time').value; saveData(); $('timeDlg').close(); };
$('timesEdit').onclick = () => {
  $('slotTitle').textContent = T('slotTitle', { who: who(prefs.person) });
  $('slotInputs').innerHTML = SLOT_IDS.map(s => `<label for="s-${s}">${esc(T(s))}</label><input type="time" id="s-${s}" value="${P().slots[s]}" required>`).join('');
  $('slotDlg').showModal();
};
$('s-cancel').onclick = () => $('slotDlg').close();
$('slotForm').onsubmit = e => { e.preventDefault(); for (const s of SLOT_IDS) P().slots[s] = $('s-' + s).value; saveData(); $('slotDlg').close(); };

/* ---------- pill box read-out ---------- */
let steps = [], si = 0;
function buildSteps() { steps = []; for (const pk of PEOPLE) for (const s of dosesFor(pk)) for (const m of s.meds) steps.push({ pk, sid: s.sid, m }); }
const stepSay = s => T('sStep', { who: who(s.pk), slot: T(s.sid), name: s.m.name, dose: s.m.dose });
function showStep() {
  if (si >= steps.length) { $('boxWho').textContent = T('boxDone'); $('boxWho').style.color = ''; $('boxSlot').textContent = ''; $('boxStep').textContent = T('boxDoneP'); $('boxProg').textContent = ''; $('boxNext').style.display = 'none'; speak(T('sDone')); return; }
  const s = steps[si]; $('boxNext').style.display = '';
  $('boxWho').textContent = who(s.pk); $('boxWho').style.color = `var(--${s.pk})`;
  $('boxSlot').textContent = T('boxBox', { slot: T(s.sid) }); $('boxStep').textContent = `${s.m.name}: ${s.m.dose}`;
  $('boxProg').textContent = T('of', { i: si + 1, n: steps.length }); speak(stepSay(s));
}
function startBox() { buildSteps(); si = 0; if (!$('boxDlg').open) $('boxDlg').showModal(); showStep(); }
$('boxStart').onclick = startBox;
$('boxNext').onclick = () => { si++; showStep(); };
$('boxAgain').onclick = () => speak(si < steps.length ? stepSay(steps[si]) : T('sDone'));
$('boxClose').onclick = () => { stopSpeech(); $('boxDlg').close(); };

/* ---------- in-app alarm screen ---------- */
let alarmCtx = null, swReg = null;
function ring(title, list, speech, ctx) {
  alarmCtx = ctx; $('alarmTitle').textContent = title;
  $('alarmList').innerHTML = list.map(x => `<li>${esc(x)}</li>`).join('');
  $('alarmOk').textContent = T(ctx.type === 'box' ? 'startBox' : 'ok');
  $('alarm').classList.add('on'); chime();
  try { navigator.vibrate && navigator.vibrate([400, 200, 400, 200, 400]); } catch (e) {}
  setTimeout(() => speak(speech), 1200);
  if (!NATIVE) try {
    if ('Notification' in window && Notification.permission === 'granted') {
      const o = { body: list.join(', '), icon: 'icon-192.png', vibrate: [400, 200, 400, 200, 400], tag: 'medigp', renotify: true, requireInteraction: true };
      if (swReg) swReg.showNotification(title, o); else new Notification(title, o);
    }
  } catch (e) {}
}
$('alarmOk').onclick = () => {
  $('alarm').classList.remove('on');
  if (alarmCtx.type === 'dose') { const k = dayKey(new Date()); for (const m of alarmCtx.meds) saveTaken(k, tkey(alarmCtx.pk, m.id, alarmCtx.sid), Date.now()); prefs.person = alarmCtx.pk; savePrefs(); render(); }
  else if (alarmCtx.type === 'box') startBox();
};
$('alarmLater').onclick = () => {
  $('alarm').classList.remove('on'); const c = alarmCtx;
  if (NATIVE && nativeReady) LocalNotifications.schedule({ notifications: [{ id: 90 + Math.floor(Math.random() * 9), channelId: 'medigp-alarm', title: $('alarmTitle').textContent, body: [...$('alarmList').children].map(li => li.textContent).join(', '), schedule: { at: new Date(Date.now() + 6e5), allowWhileIdle: true }, extra: c.type === 'dose' ? { type: 'dose', pk: c.pk, sid: c.sid } : { type: c.type } }] }).catch(() => {});
  else setTimeout(() => fire(c), 10 * 60 * 1000);
};
function doseAlarm(pk, sid, meds, type) {
  ring(T('alarmT', { who: who(pk) }), meds.map(m => `${m.name}: ${m.dose}`), T('sDose', { who: who(pk), slot: T(sid), list: meds.map(m => m.name + ', ' + m.dose).join('. ') }), { type, pk, sid, meds });
}
function fire(c) {
  if (c.type === 'dose') { const meds = c.meds.filter(m => !isTaken(c.pk, m.id, c.sid)); if (meds.length) doseAlarm(c.pk, c.sid, meds, 'dose'); }
  else if (c.type === 'box') ring(T('boxAlarm'), [T('boxFor')], T('sBox'), c);
}
// While the page is open, check every 20 seconds whether an alarm is due.
function tick() {
  const now = new Date(), t = hm(now), k = dayKey(now); prefs.fired[k] = prefs.fired[k] || {};
  for (const pk of PEOPLE) for (const s of dosesFor(pk)) if (s.t === t && !prefs.fired[k][pk + s.sid]) { prefs.fired[k][pk + s.sid] = 1; savePrefs(); fire({ type: 'dose', pk, sid: s.sid, meds: s.meds }); }
  if (D.boxTime === t && !prefs.fired[k].box) { prefs.fired[k].box = 1; savePrefs(); fire({ type: 'box' }); }
  render();
}
$('notif').onclick = async () => {
  if (NATIVE) {
    if (!nativeReady) { const p = await LocalNotifications.requestPermissions(); nativeReady = p.display === 'granted'; scheduleNative(); }
    else if (!exactOk) { await LocalNotifications.changeExactNotificationSetting().catch(() => {}); await checkExact(); scheduleNative(); }
    renderAlarmStatus(); return;
  }
  try { const r = await Notification.requestPermission(); $('notifTxt').textContent = T(r === 'granted' ? 'notifOn' : 'notifNo'); }
  catch (e) { $('notifTxt').textContent = T('notifNA'); }
};
$('test').onclick = () => { const s = dosesFor(prefs.person)[0]; if (s) doseAlarm(prefs.person, s.sid, s.meds, 'test'); };

/* ---------- sign in ---------- */
$('loginForm').onsubmit = async e => {
  e.preventDefault(); $('loginErr').textContent = ''; $('loginBtn').disabled = true;
  try { await signInWithEmailAndPassword(fbAuth, $('l-email').value.trim(), $('l-pass').value); $('l-pass').value = ''; }
  catch (err) { $('loginErr').textContent = T(/network/i.test(err.code || '') ? 'loginNet' : 'loginBad'); }
  $('loginBtn').disabled = false;
};
$('signout').onclick = async () => { if (unsub) unsub(); unsub = null; ref = null; await signOut(fbAuth).catch(() => {}); };

function showLogin(on) { $('login').hidden = !on; $('appMain').hidden = on; }

/* ---------- start ---------- */
try { if (!NATIVE && 'serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').then(r => { swReg = r; }).catch(() => {}); } catch (e) {}
try { speechSynthesis.onvoiceschanged = voiceNote; } catch (e) {}
if (NATIVE) document.documentElement.classList.add('native');
render(); voiceNote();
if (configured) {
  onAuthStateChanged(fbAuth, user => {
    if (user) { showLogin(false); setSync('offline'); startSync(user); }
    else { showLogin(true); setSync('local'); }
    render();
  });
} else showLogin(false);
setupNative();
setInterval(tick, 20000); tick();
document.addEventListener('visibilitychange', () => { if (!document.hidden) { checkExact().then(renderAlarmStatus); tick(); } });
