// Estatísticas de uso, salvas em data/stats.json.
// Anônimo: cada navegador tem um id aleatório (gerado no próprio navegador). Não guarda IP, nome nem nome de sala.
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'data');
const FILE = path.join(DIR, 'stats.json');
const KEEP_DAYS = 90;
const BROWSERS = ['Chrome', 'Edge', 'Firefox', 'Safari', 'Opera'];
const EVENTS = ['gate_view', 'gate_wa', 'gate_copy', 'gate_mail', 'gate_enter'];

// Dia no horário de Brasília (YYYY-MM-DD)
const today = (d = new Date()) => d.toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
const cleanRef = (r) => String(r || '').toLowerCase().replace(/[^\w-]/g, '').slice(0, 20) || 'direto';
const cleanVid = (v) => String(v || '').replace(/[^\w-]/g, '').slice(0, 40);
const cleanBrowser = (b) => (BROWSERS.includes(b) ? b : 'Outro');

let data = { firstSeen: {}, days: {} };
try {
  data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch {}
let dirty = false;

const emptyDay = () => ({ visits: 0, visitors: {}, joined: {}, streams: 0, peakPeople: 0, peakSharing: 0 });
function day(d = today()) {
  if (!data.days[d]) data.days[d] = emptyDay();
  return data.days[d];
}
// Marca o navegador "vid" num conjunto do dia (ex.: quem criou sala hoje)
function mark(field, vid) {
  vid = cleanVid(vid);
  if (!vid) return;
  (day()[field] ||= {})[vid] = 1;
  dirty = true;
}
function add(field, n = 1) {
  const d = day();
  d[field] = (d[field] || 0) + n;
  dirty = true;
}

// Primeira vez que o navegador aparece: guarda o dia, a origem (insta, google…) e se era celular
function firstTouch(vid, ref, mobile) {
  if (!data.firstSeen[vid]) data.firstSeen[vid] = { d: today(), ref: cleanRef(ref), ...(mobile ? { m: 1 } : {}) };
  return data.firstSeen[vid];
}

module.exports = {
  // Abriu a página (mesmo sem entrar numa sala)
  visit(vid, ref, extra = {}) {
    vid = cleanVid(vid);
    if (!vid) return;
    firstTouch(vid, ref, extra.mobile);
    const d = day();
    d.visits++;
    d.visitors[vid] = 1;
    if (extra.mobile) (d.mobile ||= {})[vid] = 1;
    if (extra.invited) (d.invited ||= {})[vid] = 1; // abriu o link de uma sala que alguém mandou
    (d.browsers ||= {})[vid] = cleanBrowser(extra.browser);
    dirty = true;
  },
  // Entrou numa sala
  join(vid, ref) {
    vid = cleanVid(vid);
    if (!vid) return;
    firstTouch(vid, ref);
    day().joined[vid] = 1;
    dirty = true;
  },
  // Começou a transmitir (tela), ligou a câmera ou o microfone
  stream(kind = 'screen', vid) {
    const d = day();
    if (kind === 'camera') d.cameras = (d.cameras || 0) + 1;
    else if (kind === 'mic') d.mics = (d.mics || 0) + 1;
    else {
      d.streams++;
      mark('streamers', vid);
    }
    dirty = true;
  },
  // Tempo de tela transmitida (soma de todo mundo)
  streamTime(ms) {
    if (ms > 0) add('streamMs', Math.round(ms));
  },
  // Salas
  roomCreated(vid) {
    add('roomsCreated');
    mark('creators', vid);
  },
  roomGuest(creatorVid) {
    add('roomsWithGuests'); // chegou uma segunda pessoa: a sala foi usada de verdade
    mark('hosts', creatorVid);
  },
  roomEnded(ms, maxPeople) {
    add('roomsEnded');
    add('roomMs', Math.round(ms));
    add('roomPeople', maxPeople);
  },
  passwordRoom() {
    add('passwordRooms');
  },
  // Cliques na tela do celular (conta uma vez por navegador por dia)
  event(name, vid) {
    if (!EVENTS.includes(name)) return;
    vid = cleanVid(vid);
    if (!vid) return;
    ((day().events ||= {})[name] ||= {})[vid] = 1;
    dirty = true;
  },
  // Picos de pessoas online e transmitindo ao mesmo tempo
  peak(people, sharing) {
    const d = day();
    if (people > d.peakPeople) (d.peakPeople = people), (dirty = true);
    if (sharing > d.peakSharing) (d.peakSharing = sharing), (dirty = true);
  },

  // Resumo para o painel
  summary(nDays = 14) {
    const size = (o) => Object.keys(o || {}).length;
    const days = [];
    const browsers = {};
    for (let i = nDays - 1; i >= 0; i--) {
      const key = today(new Date(Date.now() - i * 86400000));
      const d = data.days[key] || emptyDay();
      const vids = Object.keys(d.visitors);
      const isNew = (v) => data.firstSeen[v]?.d === key;
      for (const b of Object.values(d.browsers || {})) browsers[b] = (browsers[b] || 0) + 1;
      days.push({
        day: key,
        visits: d.visits,
        visitors: vids.length,
        newVisitors: vids.filter(isNew).length,
        returning: vids.filter((v) => !isNew(v)).length,
        mobile: size(d.mobile),
        invited: size(d.invited),
        joined: size(d.joined),
        streams: d.streams,
        streamers: size(d.streamers),
        streamMinutes: Math.round((d.streamMs || 0) / 60000),
        cameras: d.cameras || 0,
        mics: d.mics || 0,
        roomsCreated: d.roomsCreated || 0,
        roomsWithGuests: d.roomsWithGuests || 0,
        roomsEnded: d.roomsEnded || 0,
        roomMinutes: Math.round((d.roomMs || 0) / 60000),
        roomPeople: d.roomPeople || 0,
        passwordRooms: d.passwordRooms || 0,
        events: Object.fromEntries(EVENTS.map((e) => [e, size(d.events?.[e])])),
        peakPeople: d.peakPeople,
        peakSharing: d.peakSharing,
      });
    }

    // Funil por origem: chegaram → entraram → criaram sala → transmitiram → tiveram convidado → voltaram
    const refs = {};
    const activeDays = {}; // vid -> nº de dias em que apareceu
    const ever = { joined: {}, creators: {}, streamers: {}, hosts: {} };
    for (const d of Object.values(data.days)) {
      for (const v of Object.keys(d.visitors)) activeDays[v] = (activeDays[v] || 0) + 1;
      for (const k of Object.keys(ever)) for (const v of Object.keys(d[k] || {})) ever[k][v] = 1;
    }
    for (const [vid, f] of Object.entries(data.firstSeen)) {
      const r = (refs[f.ref] ||= { ref: f.ref, people: 0, mobile: 0, joined: 0, created: 0, streamed: 0, hosted: 0, returned: 0 });
      r.people++;
      if (f.m) r.mobile++;
      if (ever.joined[vid]) r.joined++;
      if (ever.creators[vid]) r.created++;
      if (ever.streamers[vid]) r.streamed++;
      if (ever.hosts[vid]) r.hosted++;
      if ((activeDays[vid] || 0) > 1) r.returned++;
    }
    return { days, refs: Object.values(refs).sort((a, b) => b.people - a.people), browsers };
  },

  save() {
    if (!dirty) return;
    // Apaga dias antigos para o arquivo não crescer para sempre
    const cutoff = today(new Date(Date.now() - KEEP_DAYS * 86400000));
    for (const k of Object.keys(data.days)) if (k < cutoff) delete data.days[k];
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(data));
    fs.renameSync(FILE + '.tmp', FILE);
    dirty = false;
  },
};
