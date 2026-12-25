// Стук фигуры синтезируется в браузере, отдельный звуковой файл не нужен.

const STORAGE_KEY = 'webchess.sound';

let context: AudioContext | null = null;
let enabled = localStorage.getItem(STORAGE_KEY) !== 'off';

export function soundEnabled(): boolean {
  return enabled;
}

export function setSoundEnabled(value: boolean): void {
  enabled = value;
  localStorage.setItem(STORAGE_KEY, value ? 'on' : 'off');
}

/**
 * Браузер разрешает звук только после действия пользователя на странице,
 * поэтому звуковой контекст создаётся при первом нажатии.
 */
export function unlockSound(): void {
  if (context) {
    if (context.state === 'suspended') void context.resume();
    return;
  }
  try {
    context = new AudioContext();
  } catch {
    context = null;
  }
}

export function playMoveSound(): void {
  if (!enabled || !context || context.state !== 'running') return;
  const now = context.currentTime;
  const duration = 0.09;

  // Короткий шумовой щелчок через фильтр — похоже на стук дерева.
  const buffer = context.createBuffer(1, Math.ceil(context.sampleRate * duration), context.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) {
    data[i] = (Math.random() * 2 - 1) * (1 - i / data.length) ** 3;
  }
  const noise = context.createBufferSource();
  noise.buffer = buffer;
  const filter = context.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.value = 900;
  filter.Q.value = 1.2;

  const thump = context.createOscillator();
  thump.frequency.setValueAtTime(220, now);
  thump.frequency.exponentialRampToValueAtTime(90, now + duration);

  const gain = context.createGain();
  gain.gain.setValueAtTime(0.5, now);
  gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

  noise.connect(filter).connect(gain);
  thump.connect(gain);
  gain.connect(context.destination);
  noise.start(now);
  thump.start(now);
  noise.stop(now + duration);
  thump.stop(now + duration);
}
