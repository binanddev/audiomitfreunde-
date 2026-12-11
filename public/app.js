import { showLobbySound } from './lobby-sound.js';

const ui = Object.fromEntries([
  'lobby', 'room', 'connection', 'create', 'join', 'code', 'nickname', 'leave', 'share',
  'room-code', 'presence', 'title', 'track-status', 'upload-status', 'upload', 'file',
  'seek', 'elapsed', 'duration', 'play', 'enable', 'volume', 'playlist', 'track-count',
  'members', 'audio', 'notice',
].map(id => [id, document.getElementById(id)]));

const maxBytes = 200 * 1024 ** 2;
const maxTracks = 10;
const audio = ui.audio;
let session;
let navigation = 0;
audio.volume = Number(ui.volume.value);

try {
  ui.nickname.value = localStorage.getItem('nickname') || '';
} catch {
  // The room still works if browser storage is unavailable.
}

function notice(message = '') {
  ui.notice.textContent = message;
  ui.notice.hidden = !message;
}

function uploadStatus(message = '') {
  ui['upload-status'].textContent = message;
  ui['upload-status'].hidden = !message;
}

async function request(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || 'Không kết nối được với máy chủ.');
  }
  return response.json();
}

function roomUrl(room, endpoint = '') {
  return '/api/rooms/' + room.code + endpoint;
}

function timeLabel(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
}

function roomTime(room) {
  return performance.now() + (room.offset ?? 0);
}

function positionAt(playback, now, duration) {
  return Math.min(duration, playback.position +
    (playback.playing ? Math.max(0, now - playback.at) / 1000 : 0));
}

function activeState(room, now) {
  const next = room.state?.next;
  return next && next.at <= now ? next : room.state?.playback;
}

function setAudioTime(position) {
  audio.currentTime = Math.min(audio.duration, position);
}

function playAudio(room) {
  if (room.playingRequest) return;
  const source = audio.src;
  const playing = audio.play();
  room.playingRequest = playing;
  playing.catch(error => {
    if (session !== room || source !== audio.src || error.name === 'AbortError') return;
    room.enabled = false;
    updateControls();
  }).finally(() => {
    if (room.playingRequest === playing) room.playingRequest = null;
  });
}

function reconcile(room) {
  if (!room.member || !room.enabled || room.priming || room.offset === undefined ||
      audio.readyState < HTMLMediaElement.HAVE_METADATA) return;
  const now = roomTime(room);
  const playback = activeState(room, now);
  if (!playback) return;
  const duration = room.state.track.duration;
  const target = positionAt(playback, now, duration);
  const delta = target - audio.currentTime;
  const changed = room.appliedAt !== playback.at;
  room.appliedAt = playback.at;
  if (!playback.playing || target >= duration) {
    audio.pause();
    audio.playbackRate = 1;
    if (!audio.seeking && Math.abs(delta) > 0.12) setAudioTime(target);
    return;
  }

  if (audio.paused) {
    if (Math.abs(delta) > 0.045) setAudioTime(target);
    audio.playbackRate = 1;
    playAudio(room);
    return;
  }
  if (audio.seeking) return;
  const buffered = audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
  if ((buffered && Math.abs(delta) > 0.25) || (changed && Math.abs(delta) > 0.1)) {
    audio.playbackRate = 1;
    setAudioTime(target);
  } else if (buffered) {
    audio.playbackRate = Math.abs(delta) < 0.025 ? 1 : 1 + Math.max(-0.06, Math.min(0.06, delta / 2));
  }
}

function schedulePlayback(room) {
  clearTimeout(room.transition);
  const next = room.state?.next;
  if (next && room.offset !== undefined && next.at > roomTime(room)) {
    room.transition = setTimeout(() => {
      if (session === room) schedulePlayback(room);
    }, Math.ceil(next.at - roomTime(room)));
  }
  reconcile(room);
  updateControls();
}

function updateControls() {
  const room = session;
  if (!room) return;
  const track = room.state?.track;
  const now = roomTime(room);
  const active = activeState(room, now);
  const position = track && active ? positionAt(active, now, track.duration) : 0;
  const playing = Boolean(active?.playing && position < track.duration);
  const pending = room.state?.next?.at > now || room.sending;
  const loaded = Boolean(track && audio.readyState >= HTMLMediaElement.HAVE_METADATA && !audio.error);
  const ready = Boolean(room.member && loaded && room.offset !== undefined && room.enabled);
  const count = room.state?.tracks.length ?? 0;
  ui.connection.textContent = room.member ? 'Đã kết nối' : 'Đang kết nối lại…';
  ui.connection.dataset.connected = String(Boolean(room.member));
  ui.enable.hidden = Boolean(room.enabled);
  ui.enable.disabled = !track || Boolean(audio.error) || !room.member || Boolean(room.priming);
  ui.upload.disabled = !room.member || room.uploading || count >= maxTracks;
  ui.upload.textContent = room.uploading ? 'Đang tải lên…' : 'Tải MP3';
  ui.play.disabled = !ready || pending;
  ui.play.textContent = playing ? 'Tạm dừng' : 'Phát';
  ui.seek.disabled = !ready || pending;
  if (!room.scrubbing) ui.seek.value = String(position);
  ui.elapsed.textContent = timeLabel(room.scrubbing ? Number(ui.seek.value) : position);
  ui.duration.textContent = timeLabel(track?.duration ?? 0);
  ui.seek.setAttribute('aria-valuetext', ui.elapsed.textContent + ' / ' + ui.duration.textContent);
}

async function syncClock(room, attempts = 1) {
  if (room.syncing) return;
  room.syncing = true;
  try {
    for (let index = 0; index < attempts && session === room && room.member; index += 1) {
      const sent = performance.now();
      const { now } = await request(roomUrl(room, '/clock?rtt=' + (room.rtt ?? 0)), {
        method: 'POST', headers: { 'X-Room-Member': room.member }, signal: AbortSignal.timeout(3500),
      });
      const received = performance.now();
      if (session !== room) return;
      room.samples.push({ rtt: received - sent, offset: now - (received + sent) / 2, received });
      room.samples = room.samples.filter(sample => received - sample.received < 80_000);
      const best = room.samples.reduce((left, right) => left.rtt <= right.rtt ? left : right);
      room.offset = best.offset;
      room.rtt = best.rtt;
      schedulePlayback(room);
    }
  } catch {
    // The next sample retries a failed clock request.
  } finally {
    room.syncing = false;
  }
}

function renderPlaylist(room) {
  const { track, tracks } = room.state;
  const identity = (track?.id ?? '') + ':' + tracks.map(item => item.id).join(',');
  if (room.playlistIdentity === identity) return;
  room.playlistIdentity = identity;
  ui['track-count'].textContent = tracks.length + '/' + maxTracks;
  ui.playlist.replaceChildren(...tracks.map(item => {
    const row = document.createElement('li');
    const select = document.createElement('button');
    const caption = document.createElement('small');
    select.type = 'button';
    select.className = 'secondary track-select';
    select.setAttribute('aria-current', String(item.id === track?.id));
    caption.textContent = timeLabel(item.duration);
    select.append(item.name, caption);
    select.addEventListener('click', () => control('select', item.id));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'text-button';
    remove.textContent = 'Gỡ';
    remove.setAttribute('aria-label', 'Gỡ ' + item.name);
    remove.addEventListener('click', () => control('remove', item.id));
    row.append(select, remove);
    return row;
  }));
}

function renderMembers(room, members) {
  ui.presence.textContent = members.length + ' người trong phòng';
  ui.members.replaceChildren(...members.map(nickname => {
    const item = document.createElement('li');
    item.textContent = nickname;
    if (nickname === room.nickname) {
      const self = document.createElement('span');
      self.className = 'member-self';
      self.textContent = ' (bạn)';
      item.append(self);
    }
    return item;
  }));
}

function applyState(room, state) {
  const changed = state.track?.id !== room.state?.track?.id || !room.state;
  room.state = state;
  if (changed) {
    audio.pause();
    audio.muted = false;
    audio.playbackRate = 1;
    room.appliedAt = undefined;
    room.priming = false;
    room.scrubbing = false;
    ui.seek.max = String(state.track?.duration ?? 1);
    ui.title.textContent = state.track?.name || 'Chưa có bài nhạc';
    ui['track-status'].textContent = state.track ? 'Đang chuẩn bị MP3…' : 'Tải MP3 lên để bắt đầu.';
    if (state.track) {
      audio.preload = state.track.bytes > 16 * 1024 ** 2 ? 'metadata' : 'auto';
      audio.src = roomUrl(room, '/track?id=' + state.track.id);
    } else {
      audio.removeAttribute('src');
    }
    audio.load();
  }
  renderPlaylist(room);
  schedulePlayback(room);
}

function closeRoom() {
  if (!session) return;
  clearTimeout(session.transition);
  session.events?.close();
  session.upload?.abort();
  session = null;
  audio.pause();
  audio.muted = false;
  audio.removeAttribute('src');
  audio.load();
}

function getNickname() {
  const nickname = ui.nickname.value.trim();
  if (!nickname || [...nickname].length > 30 || /[\p{Cc}\p{Cf}]/u.test(nickname)) {
    notice('Nhập biệt danh từ 1 đến 30 ký tự.');
    ui.nickname.focus();
    return null;
  }
  try {
    localStorage.setItem('nickname', nickname);
  } catch {
    // A nickname can still be used for this session.
  }
  return nickname;
}

async function enter(value, nickname) {
  const code = value.trim().toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(code)) {
    notice('Mã phòng gồm 12 ký tự, lấy từ liên kết mời.');
    return;
  }
  const attempt = ++navigation;
  const room = { code, samples: [] };
  try {
    await request(roomUrl(room));
  } catch (error) {
    if (attempt === navigation) notice(error.message);
    return;
  }
  if (attempt !== navigation) return;
  closeRoom();
  session = room;
  if (new URLSearchParams(location.search).get('room') !== code) {
    history.pushState(null, '', '/?room=' + code);
  }
  notice();
  uploadStatus();
  showLobbySound(false);
  ui.lobby.hidden = true;
  ui.room.hidden = ui.connection.hidden = false;
  ui['room-code'].textContent = code;
  ui.presence.textContent = 'Đang kết nối';
  ui.title.textContent = 'Chưa có bài nhạc';
  ui['track-status'].textContent = 'Tải MP3 lên để bắt đầu.';
  ui.playlist.replaceChildren();
  ui.members.replaceChildren();
  ui['track-count'].textContent = '0/' + maxTracks;
  ui.seek.max = '1';

  const events = new EventSource(roomUrl(room, '/events?' + new URLSearchParams({ nickname })));
  room.events = events;
  events.addEventListener('joined', ({ data }) => {
    if (session !== room) return;
    const joined = JSON.parse(data);
    room.member = joined.id;
    room.nickname = joined.nickname;
    applyState(room, joined.state);
    syncClock(room, 5);
  });
  events.addEventListener('presence', ({ data }) => {
    if (session === room) renderMembers(room, JSON.parse(data));
  });
  events.addEventListener('state', ({ data }) => {
    if (session === room) applyState(room, JSON.parse(data));
  });
  events.addEventListener('full', () => lobby('Phòng đã đủ 12 người.'));
  events.onerror = () => {
    if (session !== room) return;
    room.member = null;
    audio.pause();
    clearTimeout(room.transition);
    if (events.readyState === EventSource.CLOSED) {
      lobby('Phòng đã đóng hoặc đã hết hạn.');
      return;
    }
    ui.presence.textContent = 'Đang kết nối lại';
    ui.members.replaceChildren();
    updateControls();
  };
  updateControls();
}

function lobby(message = '', retainLink = false) {
  navigation += 1;
  closeRoom();
  if (!retainLink && location.search) history.replaceState(null, '', '/');
  ui.lobby.hidden = false;
  ui.room.hidden = ui.connection.hidden = true;
  showLobbySound(true);
  notice(message);
}

async function control(action, track = session?.state?.track?.id, position) {
  const room = session;
  if (!room?.member || !track || room.sending) return;
  const params = new URLSearchParams({ action, track });
  if (position !== undefined) params.set('position', String(position));
  room.sending = true;
  updateControls();
  notice();
  try {
    await request(roomUrl(room, '/command?' + params), {
      method: 'POST', headers: { 'X-Room-Member': room.member }, signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    if (room === session) notice(error.message);
  } finally {
    room.sending = false;
    updateControls();
  }
}

function readDuration(file) {
  return new Promise((resolve, reject) => {
    const preview = new Audio();
    const url = URL.createObjectURL(file);
    const finish = (error, duration) => {
      clearTimeout(timer);
      preview.onloadedmetadata = preview.onerror = null;
      preview.removeAttribute('src');
      preview.load();
      URL.revokeObjectURL(url);
      if (error) reject(error);
      else resolve(duration);
    };
    const unreadable = () => new Error('Không đọc được tệp MP3.');
    const timer = setTimeout(() => finish(unreadable()), 15_000);
    preview.preload = 'metadata';
    preview.onloadedmetadata = () => {
      const { duration } = preview;
      finish(Number.isFinite(duration) && duration > 0 ? null : unreadable(), duration);
    };
    preview.onerror = () => finish(unreadable());
    preview.src = url;
    preview.load();
  });
}

function uploadFile(room, file, duration, index, count) {
  const params = new URLSearchParams({
    name: file.name, duration: String(duration), bytes: String(file.size),
  });
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    room.upload = xhr;
    xhr.open('POST', roomUrl(room, '/track?' + params));
    xhr.responseType = 'json';
    xhr.setRequestHeader('Content-Type', 'audio/mpeg');
    xhr.setRequestHeader('X-Room-Member', room.member);
    xhr.upload.onprogress = event => {
      if (session === room && event.lengthComputable) {
        uploadStatus('Đang tải ' + index + '/' + count + ' · ' + file.name +
          ' · ' + Math.floor(event.loaded / event.total * 100) + '%');
      }
    };
    xhr.onload = () => {
      if (xhr.status === 201) resolve();
      else reject(new Error(xhr.response?.error || 'Tải lên thất bại (' + xhr.status + ').'));
    };
    xhr.onerror = () => reject(new Error('Mất kết nối khi tải lên.'));
    xhr.onabort = () => reject(new Error('Đã hủy tải lên.'));
    xhr.send(file);
  });
}

ui.create.addEventListener('click', async () => {
  const nickname = getNickname();
  if (!nickname) return;
  const attempt = ++navigation;
  ui.create.disabled = true;
  notice();
  try {
    const { code } = await request('/api/rooms', { method: 'POST' });
    if (attempt === navigation) await enter(code, nickname);
  } catch (error) {
    if (attempt === navigation) notice(error.message);
  } finally {
    ui.create.disabled = false;
  }
});
ui.join.addEventListener('submit', event => {
  event.preventDefault();
  const nickname = getNickname();
  if (nickname) enter(ui.code.value, nickname);
});
ui.leave.addEventListener('click', () => {
  ui.code.value = '';
  lobby();
});
ui.share.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    notice('Đã sao chép liên kết mời.');
  } catch {
    notice('Liên kết mời · ' + location.href);
  }
});
ui.enable.addEventListener('click', async () => {
  const room = session;
  if (!room?.member || !room.state?.track || room.priming) return;
  const source = audio.src;
  const now = roomTime(room);
  const playback = activeState(room, now);
  const target = positionAt(playback, now, room.state.track.duration);
  const playing = playback.playing && target < room.state.track.duration;
  room.priming = true;
  audio.muted = true;
  if (audio.readyState >= HTMLMediaElement.HAVE_METADATA && Math.abs(target - audio.currentTime) > 0.045) {
    setAudioTime(target);
  }
  try {
    await audio.play();
    if (session === room && source === audio.src) {
      room.enabled = true;
      const localNow = roomTime(room);
      const current = activeState(room, localNow);
      const currentPosition = positionAt(current, localNow, room.state.track.duration);
      if (!playing || !current.playing || currentPosition >= room.state.track.duration) audio.pause();
      if (Math.abs(currentPosition - audio.currentTime) > 0.045) setAudioTime(currentPosition);
    }
  } catch (error) {
    if (session === room && error.name !== 'AbortError') notice('Trình duyệt chưa bật được âm thanh.');
  } finally {
    if (session === room && source === audio.src) {
      audio.muted = false;
      room.priming = false;
      schedulePlayback(room);
    }
  }
});
ui.volume.addEventListener('input', () => { audio.volume = Number(ui.volume.value); });
ui.play.addEventListener('click', () => {
  const now = roomTime(session);
  const state = activeState(session, now);
  const duration = session.state.track.duration;
  control(state.playing && positionAt(state, now, duration) < duration ? 'pause' : 'play');
});
ui.seek.addEventListener('input', () => {
  session.scrubbing = true;
  updateControls();
});
ui.seek.addEventListener('change', () => {
  const position = Number(ui.seek.value);
  session.scrubbing = false;
  control('seek', session.state.track.id, position);
});
ui.seek.addEventListener('blur', () => {
  if (session) session.scrubbing = false;
});
ui.upload.addEventListener('click', () => ui.file.click());
ui.file.addEventListener('change', async () => {
  const files = [...ui.file.files];
  ui.file.value = '';
  const room = session;
  if (!files.length || !room?.member || room.uploading) return;
  const available = maxTracks - room.state.tracks.length;
  if (files.length > available) {
    notice('Phòng còn ' + available + ' chỗ. Hãy chọn tối đa ' + available + ' tệp.');
    return;
  }
  room.uploading = true;
  updateControls();
  notice();
  const errors = [];
  let uploaded = 0;
  try {
    for (const [index, file] of files.entries()) {
      if (session !== room || !room.member) break;
      try {
        if (!/\.mp3$/i.test(file.name) || file.size < 4 || file.size > maxBytes) {
          throw new Error('Chọn MP3 dung lượng tối đa 200 MB.');
        }
        uploadStatus('Đang chuẩn bị ' + (index + 1) + '/' + files.length + ' · ' + file.name);
        const duration = await readDuration(file);
        if (session !== room || !room.member) break;
        await uploadFile(room, file, duration, index + 1, files.length);
        uploaded += 1;
      } catch (error) {
        errors.push(file.name + ' · ' + error.message);
      }
    }
    if (session === room) {
      uploadStatus('Đã tải ' + uploaded + '/' + files.length + ' tệp.');
      if (errors.length) notice(errors.join(' | '));
    }
  } finally {
    room.uploading = false;
    room.upload = null;
    updateControls();
  }
});

audio.addEventListener('loadedmetadata', updateControls);
audio.addEventListener('canplay', () => {
  if (!session?.state?.track) return;
  ui['track-status'].textContent = 'MP3 đã sẵn sàng';
  schedulePlayback(session);
});
audio.addEventListener('waiting', () => {
  if (session?.state?.track) ui['track-status'].textContent = 'Đang đệm MP3…';
});
audio.addEventListener('playing', () => {
  if (session?.state?.track) ui['track-status'].textContent = 'Đang phát';
});
audio.addEventListener('pause', () => {
  if (session?.state?.track && !audio.error) ui['track-status'].textContent = 'MP3 đã sẵn sàng';
});
audio.addEventListener('error', () => {
  if (!session?.state?.track) return;
  ui['track-status'].textContent = 'Không mở được MP3. Hãy chọn bài khác hoặc tải lại trang.';
  updateControls();
});

setInterval(updateControls, 200);
setInterval(() => { if (session) reconcile(session); }, 550);
setInterval(() => { if (session?.member) syncClock(session); }, 20_000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && session?.member) syncClock(session, 3);
});
function readLocation() {
  const code = new URLSearchParams(location.search).get('room');
  ui.code.value = code || '';
  lobby('', Boolean(code));
}
window.addEventListener('popstate', readLocation);
readLocation();
