'use strict';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const state = {
  user: null,
  socket: null,
  profiles: [],
  cardIndex: 0,
  matches: [],
  activeMatchId: null,
  random: { roomId: null, partner: null, endsAt: 0, searchStart: 0, sparkSent: false, friendCall: false, audioOnly: false },
  rtc: { pc: null, stream: null, remoteStream: null, active: false },
  timers: { search: null, connection: null, typing: null },
};

/* ------------------------------- utils -------------------------------- */

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  let data = {};
  try { data = await res.json(); } catch { /* resposta vazia */ }
  if (res.status === 401 && state.user && !url.startsWith('/api/login')) {
    state.socket?.disconnect();
    endCallLocal();
    openAuth('login');
    $('#login-error').textContent = 'Sua sessão terminou. Entre novamente para continuar.';
  }
  if (!res.ok) throw new Error(data.error || 'Algo deu errado. Tente novamente.');
  return data;
}

function toast(message, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = message;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateY(10px)'; }, 4200);
  setTimeout(() => el.remove(), 4700);
}

function avatarHTML(user, cls = '') {
  const initial = esc((user?.name || '?').charAt(0).toUpperCase());
  const img = user?.photo && /^(data:image\/|https?:\/\/)/.test(user.photo)
    ? `<img src="${esc(user.photo)}" alt="" onerror="this.remove()" />` : '';
  return `<div class="avatar-grad ${cls}">${img}${img ? '' : initial}</div>`;
}

function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

/* ------------------------------- auth --------------------------------- */

function openAuth(tab = 'login') {
  $('#auth-modal').classList.remove('hidden');
  switchAuthTab(tab);
}
function closeAuth() { $('#auth-modal').classList.add('hidden'); }
function switchAuthTab(tab) {
  $$('.auth-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $('#login-form').classList.toggle('hidden', tab !== 'login');
  $('#register-form').classList.toggle('hidden', tab !== 'register');
}

$$('[data-auth]').forEach((b) => b.addEventListener('click', () => openAuth(b.dataset.auth)));
$$('[data-close-auth]').forEach((b) => b.addEventListener('click', closeAuth));
$$('.auth-tab').forEach((b) => b.addEventListener('click', () => switchAuthTab(b.dataset.tab)));

$('#google-btn').addEventListener('click', () => { window.location.href = '/auth/google'; });

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#login-error'); err.textContent = '';
  const f = new FormData(e.target);
  try {
    const { user } = await api('/api/login', { method: 'POST', body: JSON.stringify({ email: f.get('email'), password: f.get('password') }) });
    if (state.user) { location.reload(); return; }
    enterApp(user);
    closeAuth();
  } catch (ex) { err.textContent = ex.message; }
});

$('#register-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#register-error'); err.textContent = '';
  const f = new FormData(e.target);
  try {
    const { user } = await api('/api/register', { method: 'POST', body: JSON.stringify({
      name: f.get('name'), email: f.get('email'), password: f.get('password'),
      age: f.get('age'), city: f.get('city'), gender: f.get('gender'), lookingFor: f.get('lookingFor'),
    }) });
    enterApp(user);
    closeAuth();
    toast('Bem-vindo(a) ao Blind Date! 💜');
  } catch (ex) { err.textContent = ex.message; }
});

$('#logout-btn').addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST' }); } catch (err) { toast(err.message); return; }
  state.socket?.disconnect();
  location.reload();
});

async function refreshStats() {
  try {
    const s = await api('/api/stats');
    $('#stat-users').textContent = s.users;
    $('#stat-online').textContent = s.online;
    $('#stat-matches').textContent = s.matches;
  } catch { /* landing offline */ }
}

/* ------------------------------ app flow ------------------------------ */

function enterApp(user) {
  state.user = user;
  $('#landing').classList.add('hidden');
  $('#app').classList.remove('hidden');
  updateAvatar();
  fillProfileForm();
  switchView('discover');
  loadDiscover();
  loadMatches();
  connectSocket();
}

function updateAvatar() {
  $('#topbar-avatar').innerHTML = state.user.photo && /^(data:image\/|https?:\/\/)/.test(state.user.photo)
    ? `<img src="${esc(state.user.photo)}" alt="" onerror="this.remove()" />`
    : esc(state.user.name.charAt(0).toUpperCase());
}

function switchView(view) {
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + view));
  $$('.nav-item[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === (view === 'people' ? 'discover' : view)));
  if (view === 'people') loadPeople();
  if (view === 'friends') loadFriends();
  if (view === 'matches') { loadMatches(); }
  if (view === 'profile') { fillProfileForm(); }
}

$$('.nav-item[data-view], [data-view]').forEach((b) => b.addEventListener('click', () => {
  switchView(b.dataset.view);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}));
$('#topbar-avatar').addEventListener('click', () => switchView('profile'));

/* --------------------------- busca de pessoas ------------------------- */
let peopleQuery = '';
let peopleRequest = 0;

function personRow(person, actions, status = '') {
  const meta = [person.age + ' anos', person.city, status].filter(Boolean).join(' · ');
  return `<div class="person-row">${avatarHTML(person)}
    <div class="person-info"><b>${esc(person.name)}</b><small class="person-meta">${esc(meta)}</small></div>
    ${actions}</div>`;
}

function contactLabel(contact) {
  return contact.kind === 'friend' ? 'Amizade' : 'Pretendente';
}

function contactActions(contact) {
  return `<button class="btn btn-outline btn-sm" data-chat="${contact.contactId}">💬 Mensagem</button>
    <button class="btn btn-spark btn-sm" data-call="${contact.id}">🎥 Ligar</button>
    <button class="btn btn-outline btn-sm" data-profile="${contact.contactId}">👤 Perfil</button>`;
}

function peopleSection(title, rows, empty) {
  return `<section class="people-section"><h2>${title}</h2>${rows.join('') || `<p>${empty}</p>`}</section>`;
}

async function loadPeople() {
  const request = ++peopleRequest;
  try {
    const { contacts, results } = await api('/api/contacts?q=' + encodeURIComponent(peopleQuery));
    if (request !== peopleRequest) return;
    const byPerson = new Map(contacts.map(c => [c.id, c]));
    const sections = [];
    if (peopleQuery) {
      const rows = results.map(person => {
        const existing = byPerson.get(person.id);
        if (existing) {
          const status = existing.accepted ? 'Confirmado' : existing.sender === state.user.id ? 'Convite enviado' : 'Convite recebido';
          return personRow(person, '', `${contactLabel(existing)} · ${status}`);
        }
        return personRow(person, `<button class="btn btn-outline btn-sm" data-person="${person.id}" data-kind="friend">Adicionar como amigo</button>
          <button class="btn btn-spark btn-sm" data-person="${person.id}" data-kind="suitor">Adicionar como pretendente</button>`);
      });
      sections.push(peopleSection('Resultados da busca', rows, 'Nenhum perfil encontrado. Tente outra parte do nome.'));
      if (results.length === 25) sections.push('<p>Mostrando até 25 perfis. Refine o nome para encontrar mais pessoas.</p>');
    }
    const incoming = [], outgoing = [], friends = [], suitors = [];
    for (const c of contacts) {
      const label = contactLabel(c);
      if (c.accepted) (c.kind === 'friend' ? friends : suitors).push(personRow(c, contactActions(c), label));
      else if (c.sender === state.user.id) outgoing.push(personRow(c, '', label + ' · Aguardando resposta'));
      else incoming.push(personRow(c, `<button class="btn btn-primary btn-sm" data-invite="${c.contactId}" data-response="accept">Aceitar</button>
        <button class="btn btn-outline btn-sm" data-invite="${c.contactId}" data-response="decline">Recusar</button>`, label));
    }
    sections.push(peopleSection('Convites recebidos', incoming, 'Você não tem convites pendentes.'));
    if (outgoing.length) sections.push(peopleSection('Convites enviados', outgoing));
    sections.push(peopleSection('Amigos adicionados', friends, 'Nenhum amigo ainda. Envie um convite e aguarde a aceitação.'));
    sections.push(peopleSection('Pretendentes conectados', suitors, 'Nenhum pretendente confirmado ainda.'));
    $('#people-directory').innerHTML = sections.join('');
    $('#people-error').textContent = '';
  } catch (err) {
    if (request === peopleRequest) $('#people-error').textContent = err.message;
  }
}

async function loadFriends() {
  try {
    const { contacts } = await api('/api/contacts');
    const friends = contacts.filter(c => c.accepted && c.kind === 'friend');
    $('#friends-directory').innerHTML = peopleSection('Sua lista de amigos',
      friends.map(c => personRow(c, contactActions(c), 'Amizade · Confirmado')),
      'Você ainda não tem amigos adicionados. Use a busca por nome para enviar um convite.');
  } catch (err) { toast(err.message); }
}

function showProfile(user, openChat) {
  const dialog = $('#profile-modal');
  $('#profile-modal-avatar').innerHTML = avatarHTML(user, 'g4');
  $('#profile-modal-name').textContent = user.name;
  $('#profile-modal-meta').textContent = [user.age ? `${user.age} anos` : 'Idade não informada', user.city].filter(Boolean).join(' · ');
  $('#profile-modal-bio').textContent = user.bio || '';
  $('#profile-modal-interests').textContent = user.interests?.join(', ') || 'Ainda não informou seus interesses.';
  $('#profile-chat-btn').onclick = async () => {
    dialog.close();
    try { await openChat(); } catch (err) { toast(err.message); }
  };
  dialog.showModal();
}

async function openContactChat(contactId) {
  const { matchId } = await api(`/api/contacts/${contactId}/chat`, { method: 'POST' });
  await loadMatches();
  switchView('matches');
  await openMatch(matchId);
  toast('Conversa aberta.');
}

async function handleContactAction(e) {
  const button = e.target.closest('button');
  if (!button || button.disabled) return;
  const { chat, call, profile } = button.dataset;
  if (!chat && !call && !profile) return;
  button.disabled = true;
  try {
    if (profile) {
      const { user } = await api(`/api/contacts/${profile}/profile`);
      showProfile(user, () => openContactChat(profile));
    }
    if (chat) await openContactChat(chat);
    if (call) {
      state.socket?.emit('friend:call', { userId: Number(call) });
      toast('Chamando...');
    }
  } catch (err) { toast(err.message); }
  finally { button.disabled = false; }
}
$('#friends-directory').addEventListener('click', handleContactAction);
$('#people-directory').addEventListener('click', handleContactAction);

$('#profile-modal-close').addEventListener('click', () => $('#profile-modal').close());
$('#people-search').addEventListener('submit', e => {
  e.preventDefault();
  peopleQuery = e.target.elements.q.value.trim();
  loadPeople();
});

$('#people-directory').addEventListener('click', async e => {
  const button = e.target.closest('button');
  if (!button || button.disabled) return;
  const { person, kind, invite, response } = button.dataset;
  if (!person && !invite) return;
  button.disabled = true;
  try {
    const url = person ? '/api/contacts' : `/api/contacts/${invite}/respond`;
    const body = person ? { userId: Number(person), kind } : { action: response };
    await api(url, { method: 'POST', body: JSON.stringify(body) });
    toast(person ? 'Convite enviado.' : response === 'accept' ? 'Contato adicionado.' : 'Convite recusado.');
  } catch (err) { toast(err.message); }
  finally { button.disabled = false; await loadPeople(); }
});

/* ------------------------------ discover ------------------------------ */

async function loadDiscover() {
  try {
    const { profiles } = await api('/api/discover');
    state.profiles = profiles;
    state.cardIndex = 0;
    renderCards();
  } catch (ex) { toast(ex.message); }
}

function renderCards() {
  const stack = $('#card-stack');
  const empty = $('#discover-empty');
  const actions = $('#discover-actions');
  stack.innerHTML = '';
  const remaining = state.profiles.slice(state.cardIndex);
  if (!remaining.length) {
    empty.classList.remove('hidden');
    actions.classList.add('hidden');
    return;
  }
  empty.classList.add('hidden');
  actions.classList.remove('hidden');

  const makeCard = (p, isTop) => {
    const el = document.createElement('div');
    el.className = 'profile-card';
    if (!isTop) { el.style.transform = 'scale(.95) translateY(12px)'; el.style.opacity = '.55'; el.style.zIndex = '1'; }
    else { el.style.zIndex = '3'; }
    const photo = p.photo && /^(data:image\/|https?:\/\/)/.test(p.photo)
      ? `<img src="${esc(p.photo)}" alt="Foto de ${esc(p.name)}" onerror="this.remove()" />` : '';
    el.innerHTML = `
      <div class="profile-photo-big">${photo}${photo ? '' : esc(p.name.charAt(0).toUpperCase())}
        <span class="profile-tag">${p.online ? '● online agora' : '✦ pessoa nova'}</span>
        <span class="swipe-stamp like">CURTI</span><span class="swipe-stamp pass">PASSAR</span>
      </div>
      <div class="profile-body">
        <h2>${esc(p.name)} <span class="age">${Number(p.age) || ''}</span></h2>
        <div class="city">📍 ${esc(p.city || 'Algum lugar por aqui')}</div>
        <div class="bio">${esc(p.bio || 'Ainda não escreveu nada — pergunte algo!')}</div>
        <div class="chips">${(p.interests || []).map((i) => `<span class="chip">${esc(i)}</span>`).join('')}</div>
      </div>`;
    if (isTop) attachDrag(el, p.id);
    return el;
  };

  if (remaining[1]) stack.appendChild(makeCard(remaining[1], false));
  stack.appendChild(makeCard(remaining[0], true));
}

function attachDrag(el, userId) {
  let startX = 0, dx = 0, dragging = false;
  const stampLike = el.querySelector('.swipe-stamp.like');
  const stampPass = el.querySelector('.swipe-stamp.pass');
  el.addEventListener('pointerdown', (e) => {
    dragging = true; startX = e.clientX; el.setPointerCapture(e.pointerId); el.classList.add('dragging');
  });
  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    dx = e.clientX - startX;
    el.style.transform = `translateX(${dx}px) rotate(${dx / 22}deg)`;
    stampLike.style.opacity = Math.max(0, Math.min(1, dx / 100));
    stampPass.style.opacity = Math.max(0, Math.min(1, -dx / 100));
  });
  const finish = () => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('dragging');
    if (Math.abs(dx) > 100) {
      animateOut(el, dx > 0 ? 'like' : 'pass', userId);
    } else {
      el.style.transform = '';
      stampLike.style.opacity = 0; stampPass.style.opacity = 0;
    }
    dx = 0;
  };
  el.addEventListener('pointerup', finish);
  el.addEventListener('pointercancel', finish);
}

function animateOut(el, direction, userId) {
  if (el.dataset.saving) return;
  el.dataset.saving = 'true';
  const stamp = el.querySelector('.swipe-stamp.' + (direction === 'super' ? 'like' : direction));
  if (stamp) stamp.style.opacity = '1';
  el.style.transform = direction === 'pass' ? 'translateX(-700px) rotate(-25deg)'
    : direction === 'super' ? 'translateY(-700px) rotate(5deg)'
    : 'translateX(700px) rotate(25deg)';
  el.style.opacity = '0';
  doSwipe(userId, direction).then((saved) => {
    if (saved) state.cardIndex++;
    if (saved && state.cardIndex === state.profiles.length) loadDiscover();
    else renderCards();
  });
}

async function doSwipe(userId, direction) {
  try {
    const { matched, matchId } = await api('/api/swipe', { method: 'POST', body: JSON.stringify({ userId, direction }) });
    if (matched) {
      await loadMatches();
      showMatchModal(matchId);
    }
    if (direction === 'super') toast('Super like enviado! ✨');
    return true;
  } catch (ex) { toast(ex.message); }
}

$('#btn-pass').addEventListener('click', () => {
  const p = state.profiles[state.cardIndex];
  const el = $('#card-stack .profile-card:last-child');
  if (p && el) animateOut(el, 'pass', p.id);
});
$('#btn-like').addEventListener('click', () => {
  const p = state.profiles[state.cardIndex];
  const el = $('#card-stack .profile-card:last-child');
  if (p && el) animateOut(el, 'like', p.id);
});
$('#btn-super').addEventListener('click', () => {
  const p = state.profiles[state.cardIndex];
  const el = $('#card-stack .profile-card:last-child');
  if (p && el) animateOut(el, 'super', p.id);
});
document.addEventListener('keydown', (e) => {
  if ($('#app').classList.contains('hidden') || !$('#view-discover').classList.contains('active')) return;
  if (document.activeElement?.tagName === 'INPUT' || document.activeElement?.tagName === 'TEXTAREA') return;
  const map = { ArrowLeft: 'pass', ArrowRight: 'like', ArrowUp: 'super' };
  if (map[e.key]) {
    const p = state.profiles[state.cardIndex];
    const el = $('#card-stack .profile-card:last-child');
    if (p && el) animateOut(el, map[e.key], p.id);
  }
});

async function resetDiscover() {
  try {
    await api('/api/reset-discover', { method: 'POST' });
    loadDiscover();
    toast('Pronto! Os perfis voltaram. ↺');
  } catch (ex) { toast(ex.message); }
}
$('#reset-discover').addEventListener('click', resetDiscover);
$('#empty-reset').addEventListener('click', resetDiscover);

/* ---------------------------- match modal ----------------------------- */

let matchModalId = null;
async function showMatchModal(matchId) {
  matchModalId = matchId;
  const m = state.matches.find((x) => x.id === matchId);
  if (m) {
    $('#match-modal-text').textContent = m.origin === 'random'
      ? 'A conexão aleatória deu certo! Vocês se encontraram de novo.'
      : 'Vocês curtiram um ao outro. Que tal dizer oi?';
    $('#match-avatars').innerHTML = avatarHTML(state.user, '') + avatarHTML(m.partner, '');
  }
  $('#match-modal').classList.remove('hidden');
}
$$('[data-close-match]').forEach((b) => b.addEventListener('click', () => $('#match-modal').classList.add('hidden')));
$('#match-chat-btn').addEventListener('click', () => {
  $('#match-modal').classList.add('hidden');
  switchView('matches');
  if (matchModalId) openMatch(matchModalId);
});

/* ------------------------------ matches ------------------------------- */

async function loadMatches() {
  try {
    const { matches } = await api('/api/matches');
    state.matches = matches;
    renderMatchList();
    const unread = matches.reduce((n, m) => n + (m.unread || 0), 0);
    $('#nav-unread').textContent = unread;
    $('#nav-unread').classList.toggle('hidden', !unread);
    if (state.activeMatchId && !$('#chat-active').classList.contains('hidden')) {
      const found = matches.find((m) => m.id === state.activeMatchId);
      if (found) renderChatHeader(found);
    }
  } catch (ex) { toast(ex.message); }
}

function renderMatchList() {
  const list = $('#match-list');
  if (!state.matches.length) {
    list.innerHTML = `<div class="chat-empty" style="padding:30px 16px"><div class="empty-icon">💞</div><h3>Nenhum match ainda</h3><p>Curtir perfis ou usar a Conexão Aleatória.</p></div>`;
    return;
  }
  list.innerHTML = state.matches.map((m) => `
    <div class="match-row">
      <button class="match-profile" data-match-profile="${m.id}" aria-label="Ver perfil de ${esc(m.partner.name)}">
        ${avatarHTML(m.partner)}<small>Ver perfil</small>
      </button>
      <button class="match-item ${m.id === state.activeMatchId ? 'active' : ''}" data-match="${m.id}">
        <div style="min-width:0"><b>${esc(m.partner.name)} ${m.partner.age || ''}</b>
        <small>${esc(m.lastMessage)}</small></div>
        ${m.unread ? `<span class="match-unread">${m.unread}</span>` : ''}
      </button>
    </div>`).join('');
  $$('.match-item').forEach((b) => b.addEventListener('click', () => openMatch(Number(b.dataset.match))));
}

function showMatchProfile(id) {
  const match = state.matches.find(m => m.id === id);
  if (match) showProfile(match.partner, () => openMatch(match.id));
}

$('#match-list').addEventListener('click', e => {
  const button = e.target.closest('[data-match-profile]');
  if (button) showMatchProfile(Number(button.dataset.matchProfile));
});

async function openMatch(id) {
  state.activeMatchId = id;
  renderMatchList();
  $('#chat-empty').classList.add('hidden');
  $('#chat-active').classList.remove('hidden');
  const m = state.matches.find((x) => x.id === id);
  if (m) renderChatHeader(m);
  state.socket?.emit('join-match', id);
  try {
    const { messages } = await api(`/api/matches/${id}/messages`);
    const box = $('#messages');
    box.innerHTML = messages.map((msg) => bubbleHTML(msg.text, msg.mine, msg)).join('');
    box.scrollTop = box.scrollHeight;
    loadMatches();
  } catch (ex) { toast(ex.message); }
}

function renderChatHeader(m) {
  $('#chat-name').textContent = `${m.partner.name} ${m.partner.age || ''}`;
  $('#chat-status').textContent = m.partner.online ? '● online agora' : 'offline';
  $('#chat-avatar').innerHTML = avatarHTML(m.partner, '');
  $('#chat-audio-call').dataset.user = m.partner.id;
  $('#chat-video-call').dataset.user = m.partner.id;
}

function bubbleHTML(text, mine, msg = {}) {
  const side = mine ? 'mine' : 'them';
  if (msg.kind === 'image' && msg.fileData) {
    return `<div class="bubble ${side} image"><img src="${esc(msg.fileData)}" alt="${esc(msg.fileName || 'imagem enviada')}" /></div>`;
  }
  if (msg.kind === 'file' && msg.fileData) {
    return `<div class="bubble ${side} file"><a href="${esc(msg.fileData)}" download="${esc(msg.fileName || 'arquivo')}">📎 ${esc(msg.fileName || 'arquivo')}</a></div>`;
  }
  return `<div class="bubble ${side}">${esc(text)}</div>`;
}

const EMOJIS = ['😀','😂','🥰','😍','😎','🤔','😭','😡','👍','👎','👏','🙏','💜','❤️','✨','🔥','💯','🎉','🍕','☕','🌙','⚡','💞','🚀'];
$('#emoji-picker').innerHTML = EMOJIS.map((e) => `<button type="button" data-emoji="${e}">${e}</button>`).join('');
$('#chat-emoji').addEventListener('click', () => $('#emoji-picker').classList.toggle('hidden'));
$('#emoji-picker').addEventListener('click', (e) => {
  const emoji = e.target.closest('button')?.dataset.emoji;
  if (!emoji) return;
  const input = $('#chat-input');
  input.value += emoji;
  input.focus();
  $('#emoji-picker').classList.add('hidden');
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('#emoji-picker') && !e.target.closest('#chat-emoji')) $('#emoji-picker').classList.add('hidden');
});

$('#chat-file').addEventListener('click', () => $('#chat-file-input').click());
$('#chat-file-input').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 1_500_000) { toast('Escolha um arquivo de até 1,5 MB.'); return; }
  const reader = new FileReader();
  reader.onload = () => sendChat('', { data: reader.result, name: file.name, type: file.type });
  reader.onerror = () => toast('Não foi possível ler o arquivo.');
  reader.readAsDataURL(file);
});

$('#chat-audio-call').addEventListener('click', (e) => startDirectCall(e.currentTarget.dataset.user, true));
$('#chat-video-call').addEventListener('click', (e) => startDirectCall(e.currentTarget.dataset.user, false));
$('#chat-profile').addEventListener('click', () => showMatchProfile(state.activeMatchId));
function startDirectCall(userId, audioOnly) {
  if (!userId || !state.socket?.connected) { toast('Aguarde a conexão com o servidor.'); return; }
  state.socket.emit('friend:call', { userId: Number(userId), audioOnly });
  toast(audioOnly ? 'Chamando por áudio...' : 'Chamando por vídeo...');
}

$('#chat-send').addEventListener('click', () => sendChat());
$('#chat-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); sendChat(); }
  else {
    state.socket?.emit('typing', { matchId: state.activeMatchId, isTyping: true });
    clearTimeout(state.timers.typing);
    state.timers.typing = setTimeout(() => state.socket?.emit('typing', { matchId: state.activeMatchId, isTyping: false }), 1200);
  }
});
function sendChat(overrideText, file) {
  const input = $('#chat-input');
  const text = (overrideText === undefined ? input.value : overrideText).trim();
  if ((!text && !file) || !state.activeMatchId) return;
  if (!state.socket?.connected) { toast('Reconectando ao chat...'); return; }
  state.socket.emit('chat-message', { matchId: state.activeMatchId, text, file: file || null });
  state.socket.emit('typing', { matchId: state.activeMatchId, isTyping: false });
  input.value = '';
}

/* ------------------------- conexão aleatória -------------------------- */

function showRandomPanel(which) {
  ['idle', 'searching', 'connected'].forEach((k) => $('#random-' + k).classList.toggle('hidden', k !== which));
}

function startRandom() {
  if (!state.socket?.connected) { toast('Aguarde a conexão com o servidor.'); return; }
  const min = clampInt($('#filter-min').value, 18, 99, 18);
  const max = clampInt($('#filter-max').value, 18, 99, 99);
  const filters = {
    gender: $('#filter-gender').value,
    minAge: Math.min(min, max),
    maxAge: Math.max(min, max),
    anonymous: $('#filter-anonymous').checked,
  };
  state.random.sparkSent = false;
  state.socket?.emit('random:queue', filters);
  showRandomPanel('searching');
  state.random.searchStart = Date.now();
  clearInterval(state.timers.search);
  state.timers.search = setInterval(() => {
    const elapsed = Math.floor((Date.now() - state.random.searchStart) / 1000);
    $('#search-timer').textContent = clock(elapsed);
    $('#search-status').textContent = elapsed < 8
      ? 'Conectando você a uma pessoa aleatória online...'
      : 'Ainda procurando. Convide alguém para entrar na fila e aumentar as chances.';
  }, 500);
}

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

function onRandomQueued() {
  showRandomPanel('searching');
  state.random.roomId = null;
  state.random.sparkSent = false;
  $('#random-chat').innerHTML = '';
  clearInterval(state.timers.search);
  state.random.searchStart = Date.now();
  state.timers.search = setInterval(() => {
    const elapsed = Math.floor((Date.now() - state.random.searchStart) / 1000);
    $('#search-timer').textContent = clock(elapsed);
    $('#search-status').textContent = elapsed < 8
      ? 'Conectando você a uma pessoa aleatória online...'
      : 'Ainda procurando. Convide alguém para entrar na fila e aumentar as chances.';
  }, 500);
}

function onRandomFound(data) {
  clearInterval(state.timers.search);
  state.random.roomId = data.roomId;
  state.random.partner = data.partner;
  state.random.endsAt = Date.now() + data.duration * 1000;
  state.random.sparkSent = false;
  state.random.friendCall = !!data.friendCall;
  state.random.audioOnly = !!data.audioOnly;
  const p = data.partner;
  $('#random-partner-avatar').textContent = (p.anonymous ? '?' : (p.name || '?').charAt(0)).toUpperCase();
  $('#random-partner-name').textContent = p.anonymous ? p.alias : p.name;
  $('#random-partner-meta').textContent = p.anonymous
    ? `anônimo${p.age ? ' · ' + p.age + ' anos' : ''}${p.city ? ' · ' + p.city : ''}`
    : `${p.age || ''} anos${p.city ? ' · ' + p.city : ''}`;
  $('#random-spark').disabled = false;
  $('#random-chat').innerHTML = `<div class="bubble system">⚡ Conexão estabelecida! Vocês têm 8 minutos. Seja gentil.</div>`;
  $('#random-typing').classList.add('hidden');
  $('#video-stage').classList.toggle('audio-only', !!state.random.audioOnly);
  $('#audio-partner').textContent = (state.random.partner?.name || state.random.partner?.alias || '?').charAt(0).toUpperCase();
  $('#audio-partner').classList.toggle('hidden', !state.random.audioOnly);
  showRandomPanel('connected');
  clearInterval(state.timers.connection);
  state.timers.connection = setInterval(() => {
    const left = Math.ceil((state.random.endsAt - Date.now()) / 1000);
    $('#connection-timer').textContent = clock(left);
  }, 500);
  toast('⚡ Ligação conectada!');
  if (state.random.friendCall && data.initiator) startCall();
}

function onRandomEnded(reason) {
  clearInterval(state.timers.connection);
  clearInterval(state.timers.search);
  endCallLocal();
  state.random.roomId = null;
  state.random.friendCall = false;
  state.random.audioOnly = false;
  showRandomPanel('idle');
  const msg = {
    skip: 'Você pulou para a próxima conexão.',
    timeout: 'O tempo da conexão acabou.',
    stop: 'Conexão encerrada.',
    disconnect: 'A outra pessoa saiu da conexão.',
    requeue: 'Buscando uma nova conexão...',
  }[reason] || 'Conexão encerrada.';
  toast(msg);
  if (reason === 'requeue') onRandomQueued();
}

function sendRandomMessage() {
  const input = $('#random-input');
  const text = input.value.trim();
  if (!text || !state.random.roomId) return;
  state.socket?.emit('random:message', { text });
  state.socket?.emit('random:typing', false);
  appendRandom(text, true);
  input.value = '';
}

function appendRandom(text, mine) {
  const box = $('#random-chat');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.insertAdjacentHTML('beforeend', bubbleHTML(text, mine));
  if (atBottom) box.scrollTop = box.scrollHeight;
}

$('#random-start').addEventListener('click', startRandom);
$('#random-cancel').addEventListener('click', () => {
  clearInterval(state.timers.search);
  state.socket?.emit('random:stop');
  showRandomPanel('idle');
  toast('Busca cancelada.');
});
$('#random-send').addEventListener('click', sendRandomMessage);
$('#random-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); sendRandomMessage(); }
  else {
    state.socket?.emit('random:typing', true);
    clearTimeout(state.timers.typing);
    state.timers.typing = setTimeout(() => state.socket?.emit('random:typing', false), 1200);
  }
});
$('#random-skip').addEventListener('click', () => {
  clearInterval(state.timers.connection);
  endCallLocal();
  state.socket?.emit('random:skip');
});
$('#random-leave').addEventListener('click', () => {
  clearInterval(state.timers.connection);
  state.socket?.emit('random:stop');
  showRandomPanel('idle');
});
$('#random-spark').addEventListener('click', () => {
  state.socket?.emit('random:spark');
  state.random.sparkSent = true;
  $('#random-spark').disabled = true;
  appendRandom('💜 Você pediu um match. Se a outra pessoa também quiser, vocês viram match!', false);
  $('#random-chat').lastElementChild.className = 'bubble system';
});
$('#random-call').addEventListener('click', startCall);
$('#call-end').addEventListener('click', () => {
  state.socket?.emit('rtc:signal', { type: 'end' });
  endCallLocal();
});

/* ----------------------------- WebRTC --------------------------------- */

const rtcConfig = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

let pendingIce = [];
let mediaGeneration = 0;

function setCallFullscreen(on) {
  document.body.classList.toggle('call-fullscreen', on);
  $('#call-expand').classList.toggle('hidden', on);
  $('#call-minimize').classList.toggle('hidden', !on);
}

$('#call-expand').addEventListener('click', () => setCallFullscreen(true));
$('#call-minimize').addEventListener('click', () => setCallFullscreen(false));
$('#remote-video').addEventListener('click', () => {
  if (state.rtc.active && !document.body.classList.contains('call-fullscreen')) setCallFullscreen(true);
});

function forceH264(sdp) {
  const lines = sdp.split(/\r\n|\n/);
  const index = lines.findIndex((line) => line.startsWith('m=video '));
  if (index < 0) return sdp;
  const parts = lines[index].split(' ');
  const codecs = new Map();
  for (const line of lines) {
    const map = line.match(/^a=rtpmap:(\d+)\s+([^\s/]+)/i);
    if (map) codecs.set(map[1], map[2].toLowerCase());
  }
  const h264 = parts.slice(3).filter((pt) => codecs.get(pt) === 'h264');
  if (!h264.length) return sdp;
  lines[index] = [...parts.slice(0, 3), ...h264].join(' ');
  const filtered = lines.filter((line, i) => {
    if (i === index) return true;
    if (line.startsWith('a=ssrc-group:FID')) return false;
    const map = line.match(/^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)\s/i);
    return !map || h264.includes(map[1]);
  });
  return filtered.join('\r\n');
}

function playRemoteAudio() {
  const audio = $('#remote-audio');
  const button = $('#audio-unlock');
  audio.muted = false;
  audio.volume = 1;
  const play = audio.play();
  if (play && typeof play.then === 'function') {
    play.then(() => { button.textContent = '🔊 Áudio ativo'; button.classList.add('active'); })
      .catch(() => { button.textContent = '🔊 Toque para ouvir'; button.classList.remove('active'); });
  }
}

function createPeer() {
  const pc = new RTCPeerConnection(rtcConfig);
  state.rtc.pc = pc;
  state.rtc.remoteStream = new MediaStream();
  state.rtc.active = true;
  $('#remote-video').srcObject = state.rtc.remoteStream;
  $('#remote-audio').srcObject = null;
  pc.ontrack = event => {
    const remote = state.rtc.remoteStream || new MediaStream();
    state.rtc.remoteStream = remote;
    if (!remote.getTracks().includes(event.track)) remote.addTrack(event.track);
    event.track.enabled = true;
    const video = $('#remote-video');
    if (video.srcObject !== remote) video.srcObject = remote;
    video.play().catch(() => {});
    const audio = $('#remote-audio');
    const audioOnly = new MediaStream(remote.getAudioTracks());
    if (audio.srcObject !== audioOnly) audio.srcObject = audioOnly;
    playRemoteAudio();
  };
  pc.onicecandidate = event => {
    if (event.candidate) state.socket.emit('rtc:signal', { type: 'ice', candidate: event.candidate });
  };
  $('#video-stage').classList.remove('hidden');
  return pc;
}

async function addLocalMedia(pc, audioOnly = false) {
  const generation = mediaGeneration;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: true,
    video: audioOnly ? false : true,
  });
  if (generation !== mediaGeneration) {
    stream.getTracks().forEach(track => track.stop());
    return false;
  }
  state.rtc.stream = stream;
  $('#local-video').srcObject = stream;
  stream.getTracks().forEach(track => {
    track.enabled = true;
    pc.addTrack(track, stream);
  });
  $('#video-stage').classList.toggle('audio-only', !!audioOnly);
  $('#audio-partner').textContent = (state.random.partner?.name || state.random.partner?.alias || '?').charAt(0).toUpperCase();
  $('#audio-partner').classList.toggle('hidden', !audioOnly);
  setCallFullscreen(true);
  return true;
}

async function startCall() {
  if (state.rtc.active || !state.random.roomId) return;
  try {
    const pc = createPeer();
    if (!await addLocalMedia(pc, !!state.random.audioOnly)) return;
    const offer = await pc.createOffer();
    offer.sdp = forceH264(offer.sdp);
    await pc.setLocalDescription(offer);
    state.socket.emit('rtc:signal', { type: 'offer', sdp: pc.localDescription });
    toast('Convite de vídeo enviado.');
  } catch (err) { endCallLocal(); toast('Não foi possível iniciar a chamada: ' + err.message); }
}

async function onRtcSignal(data) {
  if (!state.random.roomId || data.roomId !== state.random.roomId) return;
  if (data.type === 'end') { endCallLocal(); toast('Chamada encerrada.'); return; }
  let pc = state.rtc.pc;
  try {
    if (data.type === 'ice') {
      if (pc?.remoteDescription) await pc.addIceCandidate(data.candidate);
      else pendingIce.push(data.candidate);
      return;
    }
    if (data.type === 'offer') {
      if (state.rtc.active || (!state.random.friendCall && !confirm('Aceitar a chamada com câmera e microfone?'))) {
        state.socket.emit('rtc:signal', { type: 'end' });
        endCallLocal();
        return;
      }
      pc = createPeer();
      await pc.setRemoteDescription(data.sdp);
      for (const candidate of pendingIce.splice(0)) await pc.addIceCandidate(candidate);
      if (!await addLocalMedia(pc)) return;
      const answer = await pc.createAnswer();
      answer.sdp = forceH264(answer.sdp);
      await pc.setLocalDescription(answer);
      state.socket.emit('rtc:signal', { type: 'answer', sdp: pc.localDescription });
      return;
    }
    if (!pc) return;
    await pc.setRemoteDescription(data.sdp);
    for (const candidate of pendingIce.splice(0)) await pc.addIceCandidate(candidate);
  } catch (err) {
    endCallLocal();
    state.socket.emit('rtc:signal', { type: 'end' });
    toast('Não foi possível conectar o vídeo: ' + err.message);
  }
}

function endCallLocal() {
  mediaGeneration++;
  pendingIce = [];
  try { state.rtc.pc?.close(); } catch { /* ignore */ }
  state.rtc.stream?.getTracks().forEach((t) => t.stop());
  state.rtc.pc = null; state.rtc.stream = null; state.rtc.remoteStream = null; state.rtc.active = false;
  $('#remote-video').srcObject = null;
  $('#remote-audio').srcObject = null;
  $('#remote-audio').pause();
  $('#local-video').srcObject = null;
  $('#video-stage').classList.remove('audio-only');
  $('#audio-partner').classList.add('hidden');
  $('#audio-unlock').textContent = '🔊 Áudio';
  $('#audio-unlock').classList.remove('active');
  setCallFullscreen(false);
  $('#video-stage').classList.add('hidden');
}

$('#audio-unlock').addEventListener('click', playRemoteAudio);

/* ------------------------------- socket ------------------------------- */

function connectSocket() {
  if (state.socket?.connected) return;
  state.socket = io({ transports: ['websocket', 'polling'] });
  const s = state.socket;

  s.on('connect', () => {
    if (state.activeMatchId) s.emit('join-match', state.activeMatchId);
    if ($('#view-people').classList.contains('active')) loadPeople();
  });
  s.on('contacts-changed', () => {
    if ($('#view-people').classList.contains('active')) loadPeople();
    if ($('#view-friends').classList.contains('active')) loadFriends();
    else if (!$('#view-people').classList.contains('active')) toast('Novidade nos seus contatos. Veja a busca de pessoas ou seus amigos.');
  });
  s.on('disconnect', () => {
    clearInterval(state.timers.search);
    clearInterval(state.timers.connection);
    state.random.roomId = null;
    endCallLocal();
    showRandomPanel('idle');
  });
  s.on('online-count', (n) => {
    $('#online-count').textContent = n;
    $('#stat-online').textContent = n;
  });
  s.on('new-match', async () => { await loadMatches(); });
  s.on('push-match', ({ text, from }) => { toast(`💬 ${from}: ${text.slice(0, 60)}`); loadMatches(); });
  s.on('chat-message', ({ matchId, message }) => {
    const mine = message.senderId === state.user.id;
    if (matchId === state.activeMatchId && !$('#chat-active').classList.contains('hidden')) {
      const box = $('#messages');
      const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
      box.insertAdjacentHTML('beforeend', bubbleHTML(message.text, mine, message));
      if (atBottom) box.scrollTop = box.scrollHeight;
    } else if (!mine) {
      toast(`💬 Nova mensagem de ${state.matches.find((m) => m.id === matchId)?.partner.name || 'alguém'}`);
    }
    loadMatches();
  });
  s.on('typing', ({ matchId, isTyping, name }) => {
    if (matchId !== state.activeMatchId) return;
    $('#chat-typing').textContent = `${name} está digitando...`;
    $('#chat-typing').classList.toggle('hidden', !isTyping);
  });

  s.on('random:queued', onRandomQueued);
  s.on('friend:calling', () => toast('Chamando seu amigo...'));
  s.on('friend:incoming', ({ callId, from, audioOnly }) => {
    const accepted = confirm(audioOnly ? `${from} quer ligar com você por áudio. Aceitar?` : `${from} quer fazer uma chamada de vídeo com você. Aceitar?`);
    s.emit('friend:call-answer', { callId, accept: accepted });
  });
  s.on('friend:call-declined', () => toast('A pessoa não aceitou a chamada.'));
  s.on('friend:call-error', (message) => toast(message));
  s.on('random:found', (data) => {
    if (!$('#view-random').classList.contains('active')) switchView('random');
    onRandomFound(data);
  });
  s.on('random:tick', (left) => { $('#connection-timer').textContent = clock(left); });
  s.on('random:ended', ({ reason }) => onRandomEnded(reason));
  s.on('random:stopped', () => { clearInterval(state.timers.search); showRandomPanel('idle'); });
  s.on('random:message', ({ text }) => { appendRandom(text, false); $('#random-typing').classList.add('hidden'); });
  s.on('random:typing', (isTyping) => $('#random-typing').classList.toggle('hidden', !isTyping));
  s.on('random:spark', () => {
    appendRandom('💜 A outra pessoa quer um match com você! Clique em "Dar match".', false);
    $('#random-chat').lastElementChild.className = 'bubble system';
  });
  s.on('random:matched', async ({ matchId }) => {
    clearInterval(state.timers.connection);
    clearInterval(state.timers.search);
    endCallLocal();
    state.random.roomId = null;
    showRandomPanel('idle');
    await loadMatches();
    showMatchModal(matchId);
  });
  s.on('rtc:signal', onRtcSignal);
}

/* ------------------------------- profile ------------------------------ */

function fillProfileForm() {
  if (!state.user) return;
  const f = $('#profile-form');
  pendingPhoto = state.user.photo || '';
  const set = (name, value) => { const el = f.elements.namedItem(name); if (el) el.value = value; };
  set('name', state.user.name || '');
  set('age', state.user.age || 25);
  set('city', state.user.city || '');
  set('gender', state.user.gender || 'prefiro_nao_dizer');
  set('bio', state.user.bio || '');
  set('interests', (state.user.interests || []).join(', '));
  $('#photo-url').value = state.user.photo && !state.user.photo.startsWith('data:') ? state.user.photo : '';
  $('#profile-name-preview').textContent = state.user.name;
  $('#profile-meta-preview').textContent = `${state.user.age} anos${state.user.city ? ' · ' + state.user.city : ''}`;
  const box = $('#profile-photo-preview');
  box.innerHTML = state.user.photo && /^(data:image\/|https?:\/\/)/.test(state.user.photo)
    ? `<img src="${esc(state.user.photo)}" alt="Sua foto" onerror="this.remove()" />`
    : esc(state.user.name.charAt(0).toUpperCase());
}

let pendingPhoto = '';
$('#photo-upload-btn').addEventListener('click', () => $('#photo-file').click());
$('#photo-file').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  if (!file.type.startsWith('image/')) { toast('Escolha uma imagem.'); return; }
  if (file.size > 8 * 1024 * 1024) { toast('Imagem muito grande (máx. 8 MB).'); return; }
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 500 / Math.max(img.width, img.height));
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
      pendingPhoto = dataUrl;
      $('#photo-url').value = '';
      $('#profile-photo-preview').innerHTML = `<img src="${dataUrl}" alt="Sua foto" />`;
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
});
$('#photo-url').addEventListener('input', (e) => {
  const url = e.target.value.trim();
  pendingPhoto = url;
  if (/^https?:\/\//.test(url)) $('#profile-photo-preview').innerHTML = `<img src="${esc(url)}" alt="Sua foto" onerror="this.remove()" />`;
});

$('#profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#profile-error'); err.textContent = '';
  const f = e.target;
  const val = (name) => f.elements.namedItem(name)?.value || '';
  try {
    const { user } = await api('/api/profile', { method: 'PUT', body: JSON.stringify({
      name: val('name'), age: val('age'), city: val('city'), gender: val('gender'),
      bio: val('bio'), interests: val('interests').split(',').map((s) => s.trim()).filter(Boolean),
      photo: pendingPhoto,
    }) });
    state.user = user;
    updateAvatar();
    fillProfileForm();
    toast('Perfil atualizado! ✨');
  } catch (ex) { err.textContent = ex.message; }
});

/* -------------------------------- init -------------------------------- */

(async function init() {
  $('#canonical').href = location.origin + '/';
  $('#og-url').content = location.origin + '/';
  refreshStats();
  const params = new URLSearchParams(location.search);
  const authError = params.get('auth_error');
  const googleNew = params.get('google_new');

  try {
    const { user } = await api('/api/me');
    if (user) {
      enterApp(user);
      if (googleNew) {
        switchView('profile');
        toast('Conta criada com Google! Complete seu perfil. 💜');
      }
    } else if (authError) {
      openAuth('login');
      $('#login-error').textContent = authError;
    }
  } catch { /* sem sessão */ }

  if (authError || googleNew) history.replaceState(null, '', '/');
})();

window.addEventListener('beforeunload', () => state.socket?.disconnect());
