let sfxEnabledState = true;

export function setArcaneAudioEnabled(enabled: boolean): void {
  sfxEnabledState = enabled;
}

let sharedAudioContext: AudioContext | null = null;
let sharedMasterGain: GainNode | null = null;

// Hard upper bound on output gain (<= 0.08) for soft, tactile arcane chimes.
const MASTER_GAIN = 0.075;

function getAudioNodes(): { ctx: AudioContext; master: GainNode } | null {
  try {
    if (typeof window === 'undefined') return null;

    if (!sharedAudioContext) {
      const AudioCtx =
        window.AudioContext ||
        (
          window as unknown as {
            webkitAudioContext?: typeof AudioContext;
          }
        ).webkitAudioContext;
      if (!AudioCtx) return null;
      sharedAudioContext = new AudioCtx();
      sharedMasterGain = sharedAudioContext.createGain();
      sharedMasterGain.gain.setValueAtTime(
        MASTER_GAIN,
        sharedAudioContext.currentTime
      );
      sharedMasterGain.connect(sharedAudioContext.destination);
    }

    if (sharedAudioContext.state === 'closed' || !sharedMasterGain) {
      return null;
    }

    return { ctx: sharedAudioContext, master: sharedMasterGain };
  } catch {
    return null;
  }
}

function isSfxEnabled(): boolean {
  return sfxEnabledState;
}

function withAudio(
  render: (ctx: AudioContext, master: GainNode, now: number) => void
): void {
  if (!isSfxEnabled()) return;

  try {
    const nodes = getAudioNodes();
    if (!nodes) return;
    const { ctx, master } = nodes;

    const execute = () => {
      try {
        if (ctx.state !== 'running') return;
        render(ctx, master, ctx.currentTime + 0.005);
      } catch {
        // Ignore audio scheduling errors in restricted WebViews.
      }
    };

    if (ctx.state === 'suspended') {
      ctx
        .resume()
        .then(execute)
        .catch(() => {
          // AudioContext remains locked until user gesture; fail silently.
        });
      return;
    }

    execute();
  } catch {
    // Defensive no-op for headless or audio-restricted environments.
  }
}

interface VoiceOptions {
  freq: number;
  endFreq?: number;
  startTime: number;
  attack: number;
  decay: number;
  /** Normalized voice amplitude (0..1) scaled by MASTER_GAIN (0.075). */
  level: number;
  type?: OscillatorType;
  filterFreq?: number;
  filterEndFreq?: number;
}

function scheduleVoice(
  ctx: AudioContext,
  destination: AudioNode,
  opts: VoiceOptions
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  let filter: BiquadFilterNode | null = null;

  osc.type = opts.type ?? 'sine';
  osc.frequency.setValueAtTime(opts.freq, opts.startTime);
  if (opts.endFreq !== undefined && opts.endFreq !== opts.freq) {
    osc.frequency.exponentialRampToValueAtTime(
      Math.max(20, opts.endFreq),
      opts.startTime + opts.attack + opts.decay
    );
  }

  const clampedLevel = Math.min(1, Math.max(0.001, opts.level));
  const attackEnd = opts.startTime + Math.max(0.004, opts.attack);
  const releaseEnd = attackEnd + Math.max(0.03, opts.decay);

  gain.gain.setValueAtTime(0.0001, opts.startTime);
  gain.gain.linearRampToValueAtTime(clampedLevel, attackEnd);
  gain.gain.exponentialRampToValueAtTime(0.0001, releaseEnd);

  if (opts.filterFreq !== undefined) {
    filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.Q.setValueAtTime(0.85, opts.startTime);
    filter.frequency.setValueAtTime(opts.filterFreq, opts.startTime);
    if (opts.filterEndFreq !== undefined) {
      filter.frequency.exponentialRampToValueAtTime(
        Math.max(60, opts.filterEndFreq),
        releaseEnd
      );
    }
    osc.connect(filter);
    filter.connect(gain);
  } else {
    osc.connect(gain);
  }

  gain.connect(destination);

  osc.onended = () => {
    try {
      osc.disconnect();
      if (filter) filter.disconnect();
      gain.disconnect();
    } catch {
      // Ignore cleanup errors.
    }
  };

  osc.start(opts.startTime);
  osc.stop(releaseEnd + 0.02);
}

/**
 * Ascending glassy arpeggio (C5 -> E5 -> G5 -> B5) for Auto-Cast / Summon Deps / Tarot draw.
 */
export function playSummonChime(): void {
  withAudio((ctx, master, now) => {
    const notes = [523.25, 659.25, 783.99, 987.77]; // C5, E5, G5, B5

    notes.forEach((freq, idx) => {
      const start = now + idx * 0.062;
      scheduleVoice(ctx, master, {
        freq,
        startTime: start,
        attack: 0.014,
        decay: 0.3,
        level: 0.42,
        type: 'sine',
        filterFreq: 3200,
      });
      // Delicate upper-octave glass shimmer
      scheduleVoice(ctx, master, {
        freq: freq * 2,
        startTime: start + 0.004,
        attack: 0.018,
        decay: 0.2,
        level: 0.12,
        type: 'triangle',
        filterFreq: 3600,
      });
    });
  });
}

/**
 * Warm deep resonant fifth chord when launching an ACP Cast or ACP Duel.
 */
export function playCastPulse(): void {
  withAudio((ctx, master, now) => {
    // C3 + G3 resonant fifth + gentle C4 overtone
    scheduleVoice(ctx, master, {
      freq: 130.81,
      startTime: now,
      attack: 0.028,
      decay: 0.44,
      level: 0.52,
      type: 'triangle',
      filterFreq: 760,
      filterEndFreq: 260,
    });
    scheduleVoice(ctx, master, {
      freq: 196.0,
      startTime: now + 0.012,
      attack: 0.032,
      decay: 0.42,
      level: 0.34,
      type: 'sine',
      filterFreq: 920,
      filterEndFreq: 340,
    });
    scheduleVoice(ctx, master, {
      freq: 261.63,
      startTime: now + 0.022,
      attack: 0.036,
      decay: 0.34,
      level: 0.14,
      type: 'sine',
      filterFreq: 1400,
      filterEndFreq: 480,
    });
  });
}

/**
 * Crisp crystalline anvil/bell chime whose pitch rises subtly per review combo streak (1..8).
 */
export function playApplyCombo(streak: number): void {
  withAudio((ctx, master, now) => {
    const clampedStreak = Number.isFinite(streak)
      ? Math.min(8, Math.max(1, Math.round(streak)))
      : 1;
    // Major scale ascent from E5 across streaks 1..8
    const semitoneSteps = [0, 2, 4, 5, 7, 9, 11, 12];
    const semitones = semitoneSteps[clampedStreak - 1] ?? 0;
    const rootFreq = 659.25 * Math.pow(2, semitones / 12);

    scheduleVoice(ctx, master, {
      freq: rootFreq,
      startTime: now,
      attack: 0.006,
      decay: 0.24,
      level: 0.54,
      type: 'sine',
    });
    scheduleVoice(ctx, master, {
      freq: rootFreq * 2,
      startTime: now,
      attack: 0.005,
      decay: 0.14,
      level: 0.24,
      type: 'triangle',
      filterFreq: 4600,
      filterEndFreq: 1800,
    });
    if (clampedStreak >= 3) {
      scheduleVoice(ctx, master, {
        freq: rootFreq * 1.498,
        startTime: now + 0.045,
        attack: 0.008,
        decay: 0.2,
        level: 0.22,
        type: 'sine',
      });
    }
  });
}

/**
 * Low minor-second arcane warning thud when inspecting a CURSED entropy file.
 */
export function playCurseAlert(): void {
  withAudio((ctx, master, now) => {
    // E2 + F2 dark minor-second interval with subtle downward pitch bend
    scheduleVoice(ctx, master, {
      freq: 82.41,
      endFreq: 75.0,
      startTime: now,
      attack: 0.018,
      decay: 0.3,
      level: 0.56,
      type: 'triangle',
      filterFreq: 260,
      filterEndFreq: 110,
    });
    scheduleVoice(ctx, master, {
      freq: 87.31,
      endFreq: 80.5,
      startTime: now + 0.008,
      attack: 0.022,
      decay: 0.28,
      level: 0.42,
      type: 'sine',
      filterFreq: 240,
      filterEndFreq: 105,
    });
  });
}

/**
 * Bright major-9th celebration chord when Arena finishes a consensus duel.
 */
export function playDuelVictory(): void {
  withAudio((ctx, master, now) => {
    // Cmaj9 voicing: C5, E5, G5, B5, D6
    const voicing = [523.25, 659.25, 783.99, 987.77, 1174.66];

    voicing.forEach((freq, idx) => {
      const start = now + idx * 0.036;
      const isTopVoice = idx === voicing.length - 1;
      scheduleVoice(ctx, master, {
        freq,
        startTime: start,
        attack: 0.018,
        decay: isTopVoice ? 0.56 : 0.46,
        level: isTopVoice ? 0.28 : 0.18,
        type: idx % 2 === 0 ? 'sine' : 'triangle',
        filterFreq: 3600,
        filterEndFreq: 1600,
      });
    });
  });
}
