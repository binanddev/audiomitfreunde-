import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const maxTrackBytes = 200 * 1024 ** 2;
const maxTracks = 10;
const maxStorageBytes = 2 * 1024 ** 3;
const maxUploads = 4;
const maxRooms = 20;
const maxMembers = 12;
const roomLifetime = 30 * 60 * 1000;
const minimumCommandLead = 220;
const rooms = new Map();
let storedBytes = 0;
let activeUploads = 0;
const storage = await mkdtemp(join(tmpdir(), 'audio-mit-freunde-'));
const demoFile = new URL('./demo.mp3', import.meta.url);
const demoBytes = (await stat(demoFile)).size;
const assets = new Map(await Promise.all([
  ['/','index.html','text/html; charset=utf-8'],
  ['/style.css','style.css','text/css; charset=utf-8'],
  ['/app.js','app.js','text/javascript; charset=utf-8'],
  ['/lobby-sound.js','lobby-sound.js','text/javascript; charset=utf-8'],
].map(async ([route, name, type]) => [
  route, { type, body: await readFile(new URL('./public/' + name, import.meta.url)) },
])));

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function positionAt(playback, time, duration) {
  const elapsed = playback.playing ? Math.max(0, time - playback.at) / 1000 : 0;
  return Math.min(duration, playback.position + elapsed);
}

function snapshot(room) {
  if (room.next && performance.now() >= room.next.at) {
    room.playback = room.next;
    room.next = null;
  }
  return { track: room.track, tracks: [...room.tracks.values()], playback: room.playback, next: room.next };
}

function sendEvent(response, event, body) {
  // Close stalled listeners instead of accumulating an unbounded response queue.
  if (response.writableLength > 32_768) {
    response.destroy();
    return;
  }
  response.write('event: ' + event + '\ndata: ' + JSON.stringify(body) + '\n\n');
}

function broadcast(room, event, body) {
  for (const member of room.members.values()) sendEvent(member.response, event, body);
}

function presence(room) {
  broadcast(room, 'presence', [...room.members.values()].map(member => member.nickname));
}

function connect(room, response, url) {
  const preferred = url.searchParams.get('nickname')?.trim();
  if (!preferred || [...preferred].length > 30 || /[\p{Cc}\p{Cf}]/u.test(preferred)) {
    fail(400, 'Nhập biệt danh từ 1 đến 30 ký tự.');
  }
  const id = randomBytes(16).toString('hex');
  if (room.members.size >= maxMembers) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    sendEvent(response, 'full', {});
    response.end();
    return;
  }
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });
  response.write('retry: 1500\n\n');
  const names = new Set([...room.members.values()].map(member => member.nickname));
  let nickname = preferred;
  for (let suffix = 2; names.has(nickname); suffix += 1) nickname = preferred + ' (' + suffix + ')';
  room.members.set(id, { response, nickname });
  sendEvent(response, 'joined', { id, nickname, state: snapshot(room) });
  presence(room);
  response.on('close', () => {
    room.members.delete(id);
    if (!room.members.size) room.emptySince = performance.now();
    presence(room);
  });
}

function selectTrack(room, track) {
  room.track = track ?? null;
  room.next = null;
  room.playback = track ? { playing: false, position: 0, at: performance.now() } : null;
}

async function removeFile(track) {
  await rm(join(storage, track.id), { force: true });
  storedBytes -= track.bytes;
}

function command(room, url) {
  snapshot(room);
  const action = url.searchParams.get('action');
  const track = room.track;
  const now = performance.now();
  if (room.next) {
    fail(409, 'Đang áp dụng thao tác. Hãy thử lại.');
  }
  const requestedTrack = room.tracks.get(url.searchParams.get('track'));
  if (action === 'select' || action === 'remove') {
    if (!requestedTrack) fail(404, 'Bài nhạc đã được gỡ.');
    if (action === 'select' && requestedTrack !== track) selectTrack(room, requestedTrack);
    if (action === 'remove') {
      room.tracks.delete(requestedTrack.id);
      if (requestedTrack === track) selectTrack(room, room.tracks.values().next().value);
      removeFile(requestedTrack).catch(console.error);
    }
    return snapshot(room);
  }
  if (!track || track !== requestedTrack) fail(409, 'Bài nhạc vừa thay đổi.');
  let lead = minimumCommandLead;
  for (const member of room.members.values()) {
    if (now - member.measuredAt < 45_000) lead = Math.max(lead, 110 + member.rtt / 2);
  }
  const at = now + lead;
  const position = positionAt(room.playback, at, track.duration);
  const playing = room.playback.playing && position < track.duration;
  if (action === 'play') {
    room.next = { playing: true, position: position >= track.duration ? 0 : position, at };
  } else if (action === 'pause') {
    room.next = { playing: false, position, at };
  } else if (action === 'seek') {
    const seek = url.searchParams.get('position');
    if (!seek || !Number.isFinite(Number(seek))) fail(400, 'Vị trí phát không hợp lệ.');
    room.next = { playing, position: Math.max(0, Math.min(Number(seek), track.duration)), at };
  } else {
    fail(400, 'Thao tác không hợp lệ.');
  }
  return snapshot(room);
}

async function upload(room, request, response, url) {
  if (room.uploading) fail(409, 'Một người đang tải bài nhạc lên.');
  if (room.tracks.size >= maxTracks) fail(409, 'Phòng đã đủ 10 bài. Gỡ một bài để tải thêm.');
  const length = Number(url.searchParams.get('bytes'));
  if (!Number.isSafeInteger(length) || length < 4 || length > maxTrackBytes) {
    fail(413, 'MP3 phải có dung lượng tối đa 200 MB.');
  }
  if (request.headers['content-length'] && Number(request.headers['content-length']) !== length) {
    fail(400, 'Dung lượng tệp không khớp.');
  }
  if (activeUploads >= maxUploads || storedBytes + length > maxStorageBytes) {
    fail(503, 'Máy chủ đang bận hoặc thiếu chỗ chứa MP3.');
  }
  const name = url.searchParams.get('name')?.trim().replace(/[\u0000-\u001f\u007f]/g, '');
  const duration = Number(url.searchParams.get('duration'));
  if (request.headers['content-type'] !== 'audio/mpeg' || !name ||
      name.length > 180 || !/\.mp3$/i.test(name) || duration <= 0 ||
      !Number.isFinite(duration)) {
    fail(400, 'Chọn một tệp MP3 hợp lệ.');
  }

  const id = randomBytes(12).toString('hex');
  const file = join(storage, id);
  let bytes = 0;
  let header = Buffer.alloc(0);
  let committed = false;
  const limit = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > length) {
        callback(Object.assign(new Error('Dung lượng tệp không khớp.'), { status: 413 }));
        return;
      }
      if (header.length < 3) header = Buffer.concat([header, chunk.subarray(0, 3 - header.length)]);
      callback(null, chunk);
    },
  });

  room.uploading = true;
  activeUploads += 1;
  storedBytes += length;
  try {
    // The request stays outside the pipeline so a validation error can return JSON.
    const writing = pipeline(limit, createWriteStream(file, { flags: 'wx' }));
    const abort = () => limit.destroy();
    request.once('aborted', abort);
    request.once('error', abort);
    request.pipe(limit);
    try {
      await writing;
    } finally {
      request.unpipe(limit);
      request.removeListener('aborted', abort);
      request.removeListener('error', abort);
    }
    const hasId3 = header.toString('ascii') === 'ID3';
    const hasFrame = header[0] === 255 && (header[1] & 224) === 224;
    if (request.aborted) return;
    if (bytes !== length) fail(400, 'Tệp MP3 chưa tải lên đầy đủ.');
    if (!hasId3 && !hasFrame) fail(415, 'Tệp này không có định dạng MP3.');
    const track = { id, name, duration, bytes };
    room.tracks.set(id, track);
    if (!room.track) selectTrack(room, track);
    committed = true;
    broadcast(room, 'state', snapshot(room));
    json(response, 201, { id });
  } finally {
    room.uploading = false;
    activeUploads -= 1;
    if (!committed) await removeFile({ id, bytes: length });
  }
}

function serveAudio(request, response, file, bytes, cacheControl) {
  const headers = {
    'Content-Type': 'audio/mpeg',
    'Content-Length': bytes,
    'Cache-Control': cacheControl,
    'Accept-Ranges': 'bytes',
  };
  let start = 0;
  let end = bytes - 1;
  const range = request.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match?.[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    } else if (match?.[2]) {
      start = Math.max(0, bytes - Number(match[2]));
    } else {
      start = bytes;
    }
    if (start > end) {
      response.setHeader('Content-Range', 'bytes */' + bytes);
      fail(416, 'Vùng dữ liệu nằm ngoài tệp MP3.');
    }
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + bytes;
    headers['Content-Length'] = end - start + 1;
  }
  response.writeHead(range ? 206 : 200, headers);
  if (request.method === 'HEAD') return response.end();
  return pipeline(createReadStream(file, { start, end }), response);
}

async function route(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy',
    "default-src 'self'; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  const url = new URL(request.url, 'http://localhost');
  const method = request.method;
  if ((method === 'GET' || method === 'HEAD') && url.pathname === '/demo.mp3') {
    return serveAudio(request, response, demoFile, demoBytes, 'public, max-age=1800');
  }
  if ((method === 'GET' || method === 'HEAD') && assets.has(url.pathname)) {
    const { type, body } = assets.get(url.pathname);
    response.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length });
    response.end(method === 'HEAD' ? undefined : body);
    return;
  }
  if (method === 'GET' && url.pathname === '/health') return json(response, 200, { ok: true });
  if (method === 'POST' && request.headers['sec-fetch-site'] === 'cross-site') {
    fail(403, 'Yêu cầu này phải được gửi từ trang nghe nhạc.');
  }
  if (method === 'POST' && url.pathname === '/api/rooms') {
    if (rooms.size >= maxRooms) fail(503, 'Máy chủ đang đủ phòng. Hãy thử lại sau.');
    const code = randomBytes(6).toString('hex').toUpperCase();
    rooms.set(code, {
      emptySince: performance.now(), members: new Map(), uploading: false,
      tracks: new Map(), track: null, playback: null, next: null,
    });
    return json(response, 201, { code });
  }

  const match = /^\/api\/rooms\/([A-F0-9]{12})(?:\/(events|track|command|clock))?$/.exec(url.pathname);
  if (!match) fail(404, 'Không tìm thấy trang.');
  const [, code, resource] = match;
  const room = rooms.get(code);
  if (!room) fail(404, 'Phòng không tồn tại hoặc đã hết hạn.');
  if (method === 'GET' && !resource) return json(response, 200, { code });
  if (method === 'GET' && resource === 'events') return connect(room, response, url);
  if ((method === 'GET' || method === 'HEAD') && resource === 'track') {
    const track = room.tracks.get(url.searchParams.get('id'));
    if (!track) fail(404, 'Không tìm thấy bài nhạc.');
    return serveAudio(request, response, join(storage, track.id), track.bytes, 'private, max-age=1800, immutable');
  }
  if (method === 'POST' && resource) {
    const member = room.members.get(request.headers['x-room-member']);
    if (!member) fail(403, 'Kết nối lại vào phòng để tiếp tục.');
    if (resource === 'clock') {
      const rtt = Number(url.searchParams.get('rtt'));
      if (Number.isFinite(rtt) && rtt > 0) {
        member.rtt = Math.min(1200, rtt);
        member.measuredAt = performance.now();
      }
      return json(response, 200, { now: performance.now() });
    }
    if (resource === 'track') return upload(room, request, response, url);
    if (resource === 'command') {
      broadcast(room, 'state', command(room, url));
      return json(response, 200, { ok: true });
    }
  }
  fail(404, 'Không tìm thấy dữ liệu.');
}

const server = createServer({ requestTimeout: 30 * 60_000 }, (request, response) => {
  route(request, response).catch(error => {
    if (response.headersSent || response.destroyed) {
      response.destroy();
      return;
    }
    request.resume();
    if (!error.status) console.error(error);
    json(response, error.status || 500, { error: error.status ? error.message : 'Có lỗi trên máy chủ.' });
  });
});

const housekeeping = setInterval(() => {
  const now = performance.now();
  for (const [code, room] of rooms) {
    if (!room.members.size && !room.uploading && now - room.emptySince > roomLifetime) {
      rooms.delete(code);
      for (const track of room.tracks.values()) removeFile(track).catch(console.error);
    } else {
      for (const { response } of room.members.values()) {
        if (response.writableLength > 32_768) response.destroy();
        else response.write(': heartbeat\n\n');
      }
    }
  }
}, 15_000);
housekeeping.unref();

server.listen(Number(process.env.PORT || 3000), '0.0.0.0', () => {
  console.log('Audio mit Freunde listening on port ' + server.address().port);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, async () => {
    clearInterval(housekeeping);
    server.close();
    server.closeAllConnections();
    await rm(storage, { recursive: true, force: true });
    process.exit(0);
  });
}
