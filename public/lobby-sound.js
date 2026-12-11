const audio = document.getElementById('lobby-audio');
const toggle = document.getElementById('lobby-sound');
const bars = [...toggle.querySelectorAll('.wave i')];
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let visible = false;
let pausedByUser = false;
let hasAudio = false;
let context;
let analyser;
let spectrum;
let frame = 0;
let lastDraw = 0;

audio.volume = 0.24;

function draw(now) {
  if (now - lastDraw >= 32) {
    lastDraw = now;
    analyser.getByteFrequencyData(spectrum);
    const binWidth = context.sampleRate / analyser.fftSize;
    bars.forEach((bar, index) => {
      const from = Math.max(1, Math.floor(85 * 1.78 ** index / binWidth));
      const to = Math.max(from + 1, Math.floor(85 * 1.78 ** (index + 1) / binWidth));
      let peak = 0;
      for (let bin = from; bin < to; bin += 1) peak = Math.max(peak, spectrum[bin]);
      bar.style.transform = 'scaleY(' + (0.18 + 0.82 * peak / 255).toFixed(2) + ')';
    });
  }
  frame = requestAnimationFrame(draw);
}

function update() {
  const playing = visible && hasAudio;
  toggle.dataset.playing = String(playing);
  toggle.setAttribute('aria-label', playing ? 'Tạm dừng nhạc nền' : 'Bật nhạc nền');
  const animate = playing && analyser && context.state === 'running' && !document.hidden && !reducedMotion.matches;
  if (animate && !frame) frame = requestAnimationFrame(draw);
  if (!animate) {
    cancelAnimationFrame(frame);
    frame = 0;
    for (const bar of bars) bar.style.removeProperty('transform');
  }
}

function startAnalyser(gesture) {
  if (!window.AudioContext) return;
  if (!context) {
    context = new AudioContext();
    context.addEventListener('statechange', update);
  }
  function connect() {
    if (!visible || analyser || context.state !== 'running') return;
    const source = context.createMediaElementSource(audio);
    analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    spectrum = new Uint8Array(analyser.frequencyBinCount);
    source.connect(analyser);
    analyser.connect(context.destination);
    update();
  }
  if (context.state === 'running') connect();
  else if (gesture || analyser) context.resume().then(connect).catch(() => {});
}

function play(gesture = false) {
  if (!visible || pausedByUser) return;
  if (gesture) startAnalyser(true);
  audio.play().then(() => {
    if (visible && !pausedByUser) startAnalyser(false);
  }).catch(() => update());
}

export function showLobbySound(show) {
  visible = show;
  if (show) {
    play(Boolean(navigator.userActivation?.isActive));
  } else {
    audio.pause();
    hasAudio = false;
    if (context?.state === 'running') context.suspend().catch(() => {});
  }
  update();
}

function unlock(event) {
  if (event.target instanceof Element && toggle.contains(event.target)) return;
  if (visible && !pausedByUser && (!hasAudio || !analyser)) play(true);
}

window.addEventListener('pointerup', unlock);
window.addEventListener('keydown', unlock);
toggle.addEventListener('click', () => {
  pausedByUser = !audio.paused;
  if (pausedByUser) audio.pause();
  else play(true);
});
audio.addEventListener('playing', () => {
  hasAudio = true;
  update();
});
for (const name of ['pause', 'waiting', 'error']) {
  audio.addEventListener(name, () => {
    hasAudio = false;
    update();
  });
}
document.addEventListener('visibilitychange', update);
reducedMotion.addEventListener('change', update);
