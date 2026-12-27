// Promemoria ai clienti per Agenda Salone.
// Fase 0-1: invio MANUALE con WhatsApp (link wa.me, il parrucchiere preme invio).
// L'invio automatico NON esiste ancora: qui è solo preparata la configurazione.
//
// Uso da index.html:
//   import { initReminders, renderReminders, renderReminderSettings, reminderClientField } from './promemoria.js';
//   initReminders({ sb, $, esc, getCtx: () => ctx, isManager, openSheet, closeSheet, busy });

export const DEFAULTS = {
  channel: 'whatsapp',          // per ora solo whatsapp manuale
  leadDays: 1,                  // 1 = domani, 2 = dopodomani
  text: 'Buongiorno {nome}, le ricordiamo il suo appuntamento da {salone} {data} alle {ora} ({servizio}). Se non può venire ci avvisi, grazie!'
};
export const PLACEHOLDERS = ['nome', 'data', 'ora', 'servizio', 'salone', 'operatore'];

/* ---------- funzioni pure (provate in test-promemoria.mjs) ---------- */

// Numero in formato internazionale per wa.me (solo cifre, con prefisso paese), oppure null.
export function normalizePhone(raw) {
  if (!raw) return null;
  let s = String(raw).trim().replace(/[\s().\-\/]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (s.startsWith('+')) {
    const d = s.slice(1);
    return /^\d{8,15}$/.test(d) && d[0] !== '0' ? d : null;
  }
  if (!/^\d+$/.test(s)) return null;
  if (/^3\d{8,9}$/.test(s)) return '39' + s;          // cellulare italiano senza prefisso
  if (/^393\d{8,9}$/.test(s)) return s;                // 39 senza "+"
  return null;                                         // fisso o formato incerto: non si invia a caso
}

const GIORNI = ['domenica', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato'];
const MESI = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
export function prettyDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return `${GIORNI[dt.getDay()]} ${d} ${MESI[m - 1]}`;
}
export function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y, m - 1, d + n);
  return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
}

// Sostituisce {nome}, {data}... Un segnaposto sconosciuto resta com'è, così si nota.
export function fillTemplate(tpl, v) {
  return String(tpl).replace(/\{(\w+)\}/g, (all, k) => (k in v ? v[k] : all));
}
export function unknownPlaceholders(tpl) {
  return [...new Set([...String(tpl).matchAll(/\{(\w+)\}/g)].map(m => m[1]))].filter(k => !PLACEHOLDERS.includes(k));
}
export function buildMessage(tpl, a, salonName) {
  return fillTemplate(tpl, {
    nome: (a.clientName || '').split(' ')[0],
    data: prettyDate(a.date), ora: a.time, servizio: (a.services || []).join(', ') || 'appuntamento',
    salone: salonName, operatore: a.opName || ''
  });
}
export const waLink = (phoneDigits, text) => `https://wa.me/${phoneDigits}?text=${encodeURIComponent(text)}`;
export const smsLink = (phoneDigits, text) => `sms:+${phoneDigits}?&body=${encodeURIComponent(text)}`;
// Un SMS è 160 caratteri; con accenti o emoji scende a 70 per segmento.
export function smsSegments(text) {
  const uni = /[^\x00-\x7F€àèéìòù£¥ÄÖÑÜ§¿äöñüÅåÆæßÉØøΔΦΓΛΩΠΨΣΘΞ]/.test(text);
  const one = uni ? 70 : 160, multi = uni ? 67 : 153;
  return text.length <= one ? 1 : Math.ceil(text.length / multi);
}

/* ---------- stato e salvataggio ---------- */
let D = null;               // dipendenze passate da index.html
let cfg = { ...DEFAULTS };
let cfgSource = 'default';  // 'db' | 'locale' | 'default'
let flagsOk = null;         // true se la colonna clients.reminders_ok esiste
let flags = {};             // client_id -> boolean
const sentKey = () => 'agenda.sent.' + D.getCtx().salon.id;
const cfgKey = () => 'agenda.reminders.' + D.getCtx().salon.id;
const readSent = () => { try { return JSON.parse(localStorage.getItem(sentKey()) || '{}'); } catch { return {}; } };

export function initReminders(deps) { D = deps; }

async function loadConfig() {
  const c = D.getCtx();
  cfg = { ...DEFAULTS }; cfgSource = 'default';
  try {
    const { data, error } = await D.sb.from('reminder_settings').select('config').eq('salon_id', c.salon.id).maybeSingle();
    if (!error && data) { cfg = { ...DEFAULTS, ...(data.config || {}) }; cfgSource = 'db'; return; }
    if (!error) { cfgSource = 'db'; }     // tabella presente, nessuna riga ancora
  } catch { /* tabella assente: si usa il telefono */ }
  if (cfgSource !== 'db') {
    try { const l = JSON.parse(localStorage.getItem(cfgKey()) || 'null'); if (l) { cfg = { ...DEFAULTS, ...l }; cfgSource = 'locale'; } } catch {}
  }
}
async function saveConfig() {
  const c = D.getCtx();
  if (cfgSource === 'db') {
    const { error } = await D.sb.from('reminder_settings').upsert({ salon_id: c.salon.id, config: cfg });
    if (!error) return 'db';
  }
  localStorage.setItem(cfgKey(), JSON.stringify(cfg));
  cfgSource = 'locale';
  return 'locale';
}
async function loadFlags() {
  const c = D.getCtx();
  flags = {};
  const { data, error } = await D.sb.from('clients').select('id, reminders_ok').eq('salon_id', c.salon.id);
  flagsOk = !error;
  if (!error) (data || []).forEach(r => flags[r.id] = r.reminders_ok !== false);
}

/* ---------- vista "Promemoria" ---------- */
let rDay = null;
export async function renderReminders() {
  const c = D.getCtx(), { $, esc } = D;
  await loadConfig(); await loadFlags();
  const today = new Date();
  const todayIso = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
  if (!rDay) rDay = addDays(todayIso, cfg.leadDays);
  $('main').innerHTML = `<div class="row" style="margin-bottom:10px">
      <input type="date" id="rPick" value="${rDay}" style="width:auto">
      <button id="rTom">Domani</button></div>
    <p class="muted" id="rInfo"></p><div id="rList"><p class="muted">Carico…</p></div>`;
  $('rPick').onchange = e => { rDay = e.target.value || rDay; renderReminders(); };
  $('rTom').onclick = () => { rDay = addDays(todayIso, 1); renderReminders(); };
  const base = 'id, date, starts_at, services, operator_id, client_id, clients(name, phone)';
  const q = cols => D.sb.from('appointments').select(cols).eq('salon_id', c.salon.id).eq('date', rDay).order('starts_at');
  let { data, error } = await q(base + ', status');
  if (error && /status/i.test(error.message || '')) ({ data, error } = await q(base));   // script SQL 01 non ancora eseguito
  if (error) { $('rList').innerHTML = `<p class="muted">Errore: ${esc(error.message)}</p>`; return; }
  data = (data || []).filter(a => a.status !== 'annullato' && a.status !== 'no_show');
  const ops = Object.fromEntries(c.operators.map(o => [o.id, o.name]));
  const seen = new Set(D.visibleOps().map(o => o.id));
  const sent = readSent();
  const rows = (data || []).filter(a => D.isManager() || ops[a.operator_id] !== undefined).map(a => ({
    id: a.id, date: a.date, time: a.starts_at.slice(0, 5), services: a.services || [],
    clientId: a.client_id, clientName: a.clients?.name || '', phone: a.clients?.phone || '', opName: ops[a.operator_id] || ''
  }));
  $('rInfo').textContent = `${prettyDate(rDay)}: ${rows.length} appuntament${rows.length === 1 ? 'o' : 'i'}. L'invio è manuale: si apre WhatsApp con il testo pronto e premi tu «Invia».`;
  $('rList').innerHTML = rows.map(a => {
    const num = normalizePhone(a.phone);
    const okFlag = flagsOk ? flags[a.clientId] !== false : true;
    const done = sent[a.id + '|' + a.date];
    let action;
    if (!okFlag) action = '<span class="muted">Il cliente non vuole promemoria</span>';
    else if (!num) action = `<span class="muted">${a.phone ? 'Numero non valido: ' + esc(a.phone) : 'Manca il telefono'}</span>`;
    else action = `<button class="primary" data-wa="${a.id}">${done ? 'Invia di nuovo' : 'Invia su WhatsApp'}</button>`;
    return `<div class="card"><b>${a.time}</b> · ${esc(a.clientName)} <span class="muted">${esc(a.opName)}</span>
      <div class="muted">${esc(a.services.join(', '))}</div>
      <div class="row" style="margin-top:6px">${action}${done ? `<span class="muted">✓ aperto alle ${esc(done)}</span>` : ''}</div></div>`;
  }).join('') || '<p class="muted">Nessun appuntamento per questo giorno.</p>';
  $('rList').onclick = e => {
    const id = e.target.dataset.wa; if (!id) return;
    const a = rows.find(r => r.id === id); const num = normalizePhone(a.phone);
    const text = buildMessage(cfg.text, a, c.salon.name);
    window.open(waLink(num, text), '_blank', 'noopener');
    const s = readSent(); const t = new Date();
    s[a.id + '|' + a.date] = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
    localStorage.setItem(sentKey(), JSON.stringify(s));
    renderReminders();
  };
}

/* ---------- sezione "Promemoria" nelle Impostazioni (solo gestione) ---------- */
export async function renderReminderSettings(container) {
  const { esc } = D, c = D.getCtx();
  await loadConfig();
  const sample = { clientName: 'Maria Rossi', date: addDays(new Date().toISOString().slice(0, 10), cfg.leadDays), time: '15:00', services: ['Taglio donna'], opName: 'Giulia' };
  container.innerHTML = `<h3>Promemoria ai clienti</h3><div class="card">
    <label>Modalità</label>
    <label class="chk"><input type="radio" name="rMode" checked disabled> Manuale: dalla scheda «Promemoria» apri WhatsApp col testo pronto</label>
    <label class="chk"><input type="radio" name="rMode" disabled> Automatico <span class="muted">(non ancora disponibile: nessun messaggio parte da solo)</span></label>
    <label>Canale</label>
    <select id="rCh"><option value="whatsapp">WhatsApp</option><option disabled>SMS (in arrivo)</option><option disabled>Email (in arrivo)</option></select>
    <label>Anticipo proposto nell'elenco</label>
    <select id="rLead"><option value="1" ${cfg.leadDays === 1 ? 'selected' : ''}>Il giorno prima (domani)</option><option value="2" ${cfg.leadDays === 2 ? 'selected' : ''}>Due giorni prima</option></select>
    <label>Testo del messaggio</label>
    <textarea id="rText" rows="4">${esc(cfg.text)}</textarea>
    <div class="muted">Segnaposto: ${PLACEHOLDERS.map(p => '{' + p + '}').join(' ')}. Solo informazioni sull'appuntamento, niente offerte.</div>
    <label>Anteprima</label><div class="card" id="rPrev" style="margin:0"></div>
    <div class="muted" id="rCnt"></div>
    <div class="row" style="justify-content:space-between;margin-top:10px"><span class="muted" id="rWhere"></span>
      <div class="row"><button id="rReset">Testo predefinito</button><button class="primary" id="rSave">Salva</button></div></div></div>`;
  const prev = () => {
    const t = document.getElementById('rText').value;
    const msg = buildMessage(t, sample, c.salon.name);
    document.getElementById('rPrev').textContent = msg;
    const bad = unknownPlaceholders(t);
    document.getElementById('rCnt').textContent = `${msg.length} caratteri` + (bad.length ? ` · segnaposto sconosciuto: ${bad.map(b => '{' + b + '}').join(' ')}` : '');
  };
  document.getElementById('rText').oninput = prev; prev();
  document.getElementById('rWhere').textContent = cfgSource === 'db' ? 'Salvato nel salone' : 'Salvato solo su questo telefono (script SQL non ancora eseguito)';
  document.getElementById('rReset').onclick = () => { document.getElementById('rText').value = DEFAULTS.text; prev(); };
  document.getElementById('rSave').onclick = async () => {
    const bad = unknownPlaceholders(document.getElementById('rText').value);
    if (bad.length && !confirm('Segnaposto sconosciuto: ' + bad.join(', ') + '. Salvare lo stesso?')) return;
    cfg = { ...cfg, channel: document.getElementById('rCh').value, leadDays: Number(document.getElementById('rLead').value), text: document.getElementById('rText').value.trim() || DEFAULTS.text };
    rDay = null;
    const where = await saveConfig();
    document.getElementById('rWhere').textContent = where === 'db' ? 'Salvato nel salone' : 'Salvato solo su questo telefono (script SQL non ancora eseguito)';
    alert('Impostazioni salvate');
  };
}

/* ---------- consenso sulla scheda cliente ---------- */
// Restituisce l'HTML dell'interruttore (vuoto se la colonna non esiste ancora)
// e la funzione che salva il valore dopo il salvataggio del cliente.
export async function reminderClientField(clientId) {
  await loadFlags();
  if (!flagsOk) return { html: '', save: async () => {} };
  const on = clientId ? flags[clientId] !== false : true;
  return {
    html: `<label class="chk"><input type="checkbox" id="ccRem" ${on ? 'checked' : ''}> Accetta promemoria dell'appuntamento</label>`,
    save: async id => { const el = document.getElementById('ccRem'); if (el) await D.sb.from('clients').update({ reminders_ok: el.checked, reminders_ok_at: new Date().toISOString() }).eq('id', id); }
  };
}
