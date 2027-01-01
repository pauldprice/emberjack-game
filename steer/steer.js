'use strict';
const SONGS_AT = '../songs/', ROOT = '../';
// =============================================================================
// THE MUSIC: plays .mod songs, with moods and cues hidden in them. The songs are music/*.mod; build.mjs adds them to the game as MODS.
// To update the player or a song, replace everything from here to the end of MODS with that file.
// =============================================================================
// Emberjack .mod player: 4, 6 or 8-track modules (M.K., 6CHN, 8CHN), no dependencies, no extra files.
//
//   const music = await createModMusic(audioContext, audioContext.destination);
//   music.play(modFromBase64(ROOFTOPS_MOD));   // loops, unless the song ends itself with F00
//   music.volume(0.5);  music.pause();  music.resume();  music.stop();
//   music.onmood = mood => { ... };            // the song asks for a mood: a name from MOODS
//
// Mood cues are the silent effect E8x in a pattern: E80 normal, E81 spooky, and so on down MOODS. The song calls
// onmood only when the mood changes; every play() starts at 'normal' and stop() returns to it.
//
// The mixer runs in an AudioWorklet loaded from a data: URL, so it needs no extra files and works from
// file:// (Chrome refuses a blob: URL there).
//
// Hidden sections: patterns after a song's loop point never play by themselves; the game jumps to them.
//   music.go('clear')                                          at once (on the next row, under 0.2 s)
//   music.go('final', { when: 'pattern' })                     when the pattern now playing ends
//   music.go('phase2', { when: 'bar' })                      at the next bar, on the beat
//   music.go('death', { then: lightsOutBytes, from: 'loop' })  and when that section ends, straight on into another song
// go() returns false if the song has no such section. A song names its sections in the names of empty samples,
// as @clear=16 (the position in the order list); music.has('clear') asks. A section that ends with F00 plays once.
// A bar is 16 rows, or what the song says with @bar=14. music.onsection(name) tells when a jump has landed.
//
// One-shot cues are the silent effect 8xx: music.oncue(1..255) fires every time one plays, and never for rows jumped over.
// ModCore.survey(bytes) reads a song's timings without playing it: { section: { seconds, loops, loopFrom, moods, cues } }.

const MOODS = ['normal', 'spooky', 'storm', 'dreamy', 'triumph', 'tense', 'warm', 'frantic']; // add more at the end, up to 16

class ModCore {
  constructor(bytes, rate, { separation = 0.5 } = {}) {
    const d = (this.d = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    const tag = String.fromCharCode(...d.subarray(1080, 1084));
    const count = (this.count = ['M.K.', 'M!K!', '4CHN', 'FLT4'].includes(tag) ? 4 : +(/^([68])CHN$/.exec(tag)?.[1] ?? 0));
    if (!count) throw new Error('Not a 4, 6 or 8-track .mod: ' + tag);
    this.rate = rate;
    this.length = d[950];
    this.orders = d.subarray(952, 1080);
    let at = 1084 + (Math.max(...this.orders) + 1) * 256 * count;
    this.marks = {};
    this.bar = 16;
    this.cues = [];
    for (let i = 0; i < 31; i++)
      for (const [, name, order] of String.fromCharCode(...d.subarray(20 + i * 30, 42 + i * 30)).matchAll(/@([a-z]+\d*)=(\d+)/g))
        if (name === 'bar') this.bar = +order || 16;
        else this.marks[name] = +order;
    this.samples = [null];
    for (let i = 0; i < 31; i++) {
      const h = 20 + i * 30,
        w = o => ((d[h + o] << 8) | d[h + o + 1]) * 2;
      const length = Math.min(w(22), Math.max(0, d.length - at)),
        start = w(26),
        loop = w(28);
      const data = new Float32Array(length);
      for (let k = 0; k < length; k++) data[k] = ((d[at + k] << 24) >> 24) / 128;
      at += length;
      const looped = loop > 2 && start < length;
      this.samples.push({
        data,
        volume: Math.min(64, d[h + 25]),
        fine: d[h + 24] & 15,
        start: looped ? start : 0,
        end: looped ? Math.min(length, start + loop) : length,
        looped,
      });
    }
    // Amiga voices sit left, right, right, left, and the next four the same.
    const near = 0.5 + separation / 2,
      far = 0.5 - separation / 2;
    this.voices = Array.from({ length: count }, (_, k) => k % 4).map(i => ({
      left: i === 0 || i === 3 ? near : far,
      right: i === 0 || i === 3 ? far : near,
      sample: null,
      next: null,
      pos: 0,
      on: false,
      period: 0,
      out: 0,
      target: 0,
      fine: 0,
      volume: 0,
      loud: 0,
      note: 0,
      fx: 0,
      x: 0,
      y: 0,
      p: 0,
      porta: 0,
      vibS: 0,
      vibD: 0,
      vibP: 0,
      vibW: 0,
      treS: 0,
      treD: 0,
      treP: 0,
      treW: 0,
      offset: 0,
      gliss: false,
      loopRow: 0,
      loopCount: 0,
    }));
    this.restart();
  }

  restart() {
    this.order = 0;
    this.row = 0;
    this.tick = 0;
    this.speed = 6;
    this.tempo = 125;
    this.left = 0;
    this.delay = 0;
    this.repeating = false;
    this.loopTo = null;
    this.want = null;
    this.jump = null;
    this.loops = 0;
    this.ended = false;
    this.mood = 0;
    this.cues.length = 0;
    this.entered = null;
    for (const v of this.voices)
      Object.assign(v, { sample: null, next: null, on: false, period: 0, out: 0, volume: 0, loud: 0, loopRow: 0, loopCount: 0 });
  }

  static tuned(period, fine) {
    return fine ? Math.round(period * 2 ** (-(fine > 7 ? fine - 16 : fine) / 96)) : period;
  }
  static note(index, fine) {
    return ModCore.tuned(ModCore.PERIODS[Math.max(0, Math.min(35, index))], fine);
  }
  static index(period) {
    let best = 0;
    for (let i = 1; i < 36; i++) if (Math.abs(ModCore.PERIODS[i] - period) < Math.abs(ModCore.PERIODS[best] - period)) best = i;
    return best;
  }
  static wave(type, phase) {
    phase &= 63;
    if ((type & 3) === 1) return phase < 32 ? -phase * 8 : 511 - phase * 8;
    if ((type & 3) >= 2) return phase < 32 ? 255 : -255;
    return Math.trunc(Math.sin((phase * Math.PI) / 32) * 255);
  }

  trigger(v) {
    if (v.next) {
      v.sample = v.next;
      v.next = null;
    }
    v.period = v.out = ModCore.tuned(v.note, v.fine);
    v.pos = v.fx === 9 ? v.offset : 0;
    v.on = !!v.sample && v.sample.data.length > 0 && v.pos < v.sample.end;
    if (!(v.vibW & 4)) v.vibP = 0;
    if (!(v.treW & 4)) v.treP = 0;
  }

  readRow() {
    const base = 1084 + (this.orders[this.order] * 64 + this.row) * 4 * this.count,
      d = this.d;
    this.voices.forEach((v, i) => {
      const o = base + i * 4,
        number = (d[o] & 0xf0) | (d[o + 2] >> 4),
        period = ((d[o] & 15) << 8) | d[o + 1];
      v.fx = d[o + 2] & 15;
      v.p = d[o + 3];
      v.x = v.p >> 4;
      v.y = v.p & 15;
      const { fx, x, y, p } = v;
      if (number && number < 32) {
        const s = this.samples[number];
        v.next = s;
        v.volume = s.volume;
        v.fine = s.fine;
      }
      if (fx === 14 && x === 5) v.fine = y;
      if (fx === 9 && p) v.offset = p << 8;
      if (fx === 3 && p) v.porta = p;
      if (fx === 4) {
        if (x) v.vibS = x;
        if (y) v.vibD = y;
      }
      if (fx === 7) {
        if (x) v.treS = x;
        if (y) v.treD = y;
      }
      if (period) {
        v.note = period;
        if (fx === 3 || fx === 5) {
          v.target = ModCore.tuned(period, v.fine);
          if (!v.period) this.trigger(v);
        } else if (!(fx === 14 && x === 13 && y)) this.trigger(v);
      }
      v.out = v.period;
      if (fx === 11) this.jump = { order: p, row: 0 };
      else if (fx === 8) {
        if (p) this.cues.push(p);
      } else if (fx === 12) v.volume = Math.min(64, p);
      else if (fx === 13) this.jump = { order: this.jump ? this.jump.order : this.order + 1, row: Math.min(63, x * 10 + y) };
      else if (fx === 15) {
        if (p > 31) this.tempo = p;
        else if (p) this.speed = p;
        else this.ended = true;
      } else if (fx === 14) {
        if (x === 1) v.out = v.period = Math.max(113, v.period - y);
        else if (x === 2) v.out = v.period = Math.min(856, v.period + y);
        else if (x === 3) v.gliss = !!y;
        else if (x === 4) v.vibW = y;
        else if (x === 7) v.treW = y;
        else if (x === 6) {
          if (!y) v.loopRow = this.row;
          else if (v.loopCount === 0) {
            v.loopCount = y;
            this.loopTo = v.loopRow;
          } else if (--v.loopCount) this.loopTo = v.loopRow;
        } else if (x === 8) this.mood = y;
        else if (x === 10) v.volume = Math.min(64, v.volume + y);
        else if (x === 11) v.volume = Math.max(0, v.volume - y);
        else if (x === 12 && !y) v.volume = 0;
        else if (x === 14 && !this.delay) this.delay = y + 1;
      }
      v.loud = v.volume;
    });
  }

  effects(v) {
    const { fx, x, y, p } = v,
      t = this.tick;
    v.out = v.period;
    v.loud = v.volume;
    if (fx === 0 && p) {
      const step = [0, x, y][t % 3];
      if (step) v.out = ModCore.note(ModCore.index(v.period * 2 ** ((v.fine > 7 ? v.fine - 16 : v.fine) / 96)) + step, v.fine);
    } else if (fx === 1) v.out = v.period = Math.max(113, v.period - p);
    else if (fx === 2) v.out = v.period = Math.min(856, v.period + p);
    if ((fx === 3 || fx === 5) && v.target && v.period) {
      v.period = v.period < v.target ? Math.min(v.target, v.period + v.porta) : Math.max(v.target, v.period - v.porta);
      v.out = v.gliss ? ModCore.note(ModCore.index(v.period), v.fine) : v.period;
    }
    if (fx === 4 || fx === 6) {
      v.out = v.period + Math.trunc((ModCore.wave(v.vibW, v.vibP) * v.vibD) / 128);
      v.vibP += v.vibS;
    }
    if (fx === 7) {
      v.loud = Math.max(0, Math.min(64, v.volume + Math.trunc((ModCore.wave(v.treW, v.treP) * v.treD) / 64)));
      v.treP += v.treS;
    }
    if (fx === 5 || fx === 6 || fx === 10) v.loud = v.volume = Math.max(0, Math.min(64, v.volume + (x || -y)));
    if (fx === 14) {
      if (x === 9 && y && t % y === 0) {
        v.pos = 0;
        v.on = !!v.sample;
      }
      if (x === 12 && t === y) v.loud = v.volume = 0;
      if (x === 13 && t === y && v.note) {
        this.trigger(v);
        v.loud = v.volume;
      }
    }
  }

  go(name, when = 'row') {
    if (this.marks[name] === undefined) return false;
    this.want = { order: this.marks[name], when, name };
    if (this.ended) {
      this.ended = false;
      this.tick = 0;
      this.left = 0;
      this.want.when = 'row';
    }
    return true;
  }

  advance() {
    if (
      this.want &&
      this.tick === 0 &&
      !this.repeating &&
      (this.want.when === 'row' || (this.want.when === 'bar' ? this.row % this.bar === 0 : this.row === 0))
    ) {
      if (this.want.when === 'row')
        for (const v of this.voices) {
          v.on = false;
          v.period = v.volume = v.loud = 0;
          v.next = null;
        }
      this.entered = this.want.name;
      this.order = this.want.order;
      this.row = 0;
      this.want = this.jump = null;
      for (const v of this.voices) v.loopRow = v.loopCount = 0;
    }
    if (this.tick === 0 && !this.repeating) {
      this.loopTo = null;
      this.readRow();
    } else for (const v of this.voices) this.effects(v);
    this.left += (this.rate * 2.5) / this.tempo;
    if (++this.tick < this.speed) return;
    this.tick = 0;
    if (this.delay && --this.delay) {
      this.repeating = true;
      return;
    }
    this.repeating = false;
    this.delay = 0;
    if (this.loopTo != null) {
      this.row = this.loopTo;
      return;
    }
    if (this.jump) {
      if (this.jump.order <= this.order) this.loops++;
      this.order = this.jump.order;
      this.row = this.jump.row;
      this.jump = null;
    } else if (++this.row === 64) {
      this.row = 0;
      this.order++;
    } else return;
    for (const v of this.voices) v.loopRow = v.loopCount = 0;
    if (this.order >= this.length) {
      this.order = 0;
      this.loops++;
    }
  }

  // Moves on by n samples without making sound: quick enough to jump anywhere in a song.
  skip(n) {
    while (n > 0) {
      while (this.left < 1 && !this.ended) this.advance();
      if (this.ended) return;
      const k = Math.min(n, Math.floor(this.left));
      for (const v of this.voices) {
        if (!v.on || !v.out) continue;
        v.pos += (3546895 / v.out / this.rate) * k;
        if (v.pos < v.sample.end) continue;
        const over = v.pos - v.sample.end;
        if (v.next && v.next !== v.sample) {
          v.sample = v.next;
          v.next = null;
        }
        if (v.sample.looped) v.pos = v.sample.start + (over % (v.sample.end - v.sample.start));
        else v.on = false;
      }
      n -= k;
      this.left -= k;
    }
    this.cues.length = 0;
  }

  // When everything happens in each section, in seconds from its start, without making a sound.
  static survey(bytes) {
    const out = {};
    for (const name of Object.keys(new ModCore(bytes, 1).marks)) {
      const core = new ModCore(bytes, 1),
        seen = new Map(),
        s = (out[name] = { seconds: 0, loops: false, loopFrom: 0, moods: [], cues: [] });
      core.go(name);
      for (let t = 0, mood = -1, at = 0; t < 600; t += core.left - at) {
        const fresh = core.tick === 0 && !core.repeating && !core.want,
          key = core.order * 64 + core.row;
        if (fresh && core.loopTo == null && !core.voices.some(v => v.loopCount)) {
          if (seen.has(key)) {
            s.loops = true;
            s.loopFrom = seen.get(key);
            s.seconds = t;
            break;
          }
          seen.set(key, t);
        }
        at = core.left;
        core.advance();
        if (core.mood !== mood) s.moods.push({ name: MOODS[(mood = core.mood)], at: t });
        for (const cue of core.cues.splice(0)) s.cues.push({ cue, at: t });
        if (core.ended) {
          s.seconds = t;
          break;
        }
      }
    }
    return out;
  }

  // Fills two Float32Arrays from sample `from` to `to`.
  render(L, R, from = 0, to = L.length) {
    L.fill(0, from, to);
    R.fill(0, from, to);
    while (from < to) {
      while (this.left < 1 && !this.ended) this.advance();
      if (this.ended) return; // F00: a song that plays once
      const n = Math.min(to - from, Math.floor(this.left));
      for (const v of this.voices) {
        if (!v.on || !v.out) continue;
        const step = 3546895 / v.out / this.rate,
          gain = (v.loud / 64) * 0.5;
        const gl = gain * v.left,
          gr = gain * v.right;
        let s = v.sample,
          pos = v.pos;
        for (let i = from; i < from + n; i++) {
          const k = pos | 0,
            a = s.data[k];
          const b = k + 1 < s.end ? s.data[k + 1] : s.looped ? s.data[s.start] : 0;
          const y = ModCore.LINEAR ? a + (b - a) * (pos - k) : a;
          L[i] += y * gl;
          R[i] += y * gr;
          pos += step;
          if (pos >= s.end) {
            if (v.next && v.next !== s) {
              v.sample = s = v.next;
              v.next = null;
              pos = s.start;
              if (!s.looped) {
                v.on = false;
                break;
              }
            } else if (s.looped) {
              const len = s.end - s.start;
              pos = s.start + ((pos - s.start) % len);
            } else {
              v.on = false;
              break;
            }
          }
        }
        v.pos = pos;
      }
      from += n;
      this.left -= n;
    }
  }
}
ModCore.LINEAR = true;
ModCore.PERIODS = [
  856, 808, 762, 720, 678, 640, 604, 570, 538, 508, 480, 453, 428, 404, 381, 360, 339, 320, 302, 285, 269, 254, 240, 226, 214, 202, 190,
  180, 170, 160, 151, 143, 135, 127, 120, 113,
];

function modFromBase64(text) {
  return Uint8Array.from(atob(text), c => c.charCodeAt(0));
}

async function createModMusic(context, destination = context.destination) {
  const source = `const ModCore = ${ModCore.toString()};
ModCore.LINEAR = ${ModCore.LINEAR}; ModCore.PERIODS = ${JSON.stringify(ModCore.PERIODS)};
registerProcessor('mod-music', class extends AudioWorkletProcessor {
  constructor() { super(); this.port.onmessage = ({ data: m }) => {
    if (m.play) { this.core = new ModCore(m.play, sampleRate, m.options); this.going = true; this.id = m.id; this.mood = 0; this.then = null; }
    if (m.section && this.core?.go(m.section, m.when)) this.then = m.then ? { bytes: m.then, from: m.from } : null;
    if (m.seek !== undefined && this.core) { this.core.restart(); this.core.skip(Math.round(m.seek * sampleRate)); }
    if (m.watch !== undefined) this.watch = m.watch;
    if (m.go !== undefined) this.going = m.go;
    if (m.speed) this.speed = m.speed;
    if (m.stop) this.core = null;
  }; }
  process(_, [out]) { if (this.core) {
    if (this.going) this.core.rate = sampleRate / (this.speed || 1);
    if (this.going) this.core.render(out[0], out[1]);
    if (this.core.ended && this.then) {
      const { bytes, from } = this.then; this.then = null; this.core = new ModCore(bytes, sampleRate);
      if (from) this.core.go(from);
    }
    if (this.watch && (this.blocks = (this.blocks | 0) + 1) % 8 === 0) { const { order, row, tick, speed, ended } = this.core; this.port.postMessage({ id: this.id, at: { order, row: row + tick / speed, ended } }); }
    if (this.core.entered) { this.port.postMessage({ id: this.id, section: this.core.entered }); this.core.entered = null; }
    if (this.core.cues.length) this.port.postMessage({ id: this.id, cues: this.core.cues.splice(0) });
    if (this.core.mood !== this.mood) this.port.postMessage({ id: this.id, mood: this.mood = this.core.mood });
  } return true; }
});`;
  await context.audioWorklet.addModule('data:text/javascript;charset=utf-8,' + encodeURIComponent(source));
  const node = new AudioWorkletNode(context, 'mod-music', { numberOfInputs: 0, outputChannelCount: [2] });
  const gain = context.createGain();
  node.connect(gain).connect(destination);
  let id = 0,
    mood = 0,
    marks = {};
  const feel = next => {
    const name = MOODS[next];
    if (!name || next === mood) return;
    mood = next;
    try {
      music.onmood?.(name);
    } catch (error) {
      console.error('onmood', error);
    } // a broken effect never stops the music
  };
  const tell = (hook, value) => {
    try {
      music[hook]?.(value);
    } catch (error) {
      console.error(hook, error);
    }
  };
  node.port.onmessage = ({ data: m }) => {
    if (m.id !== id) return;
    if (m.at) music.onposition?.(m.at);
    else if (m.section) tell('onsection', m.section);
    else if (m.cues) m.cues.forEach(cue => tell('oncue', cue));
    else feel(m.mood);
  }; // ignores a song already replaced
  const music = {
    gain,
    onmood: null,
    oncue: null,
    onsection: null,
    onposition: null, // after watch(true): ({ order, row, ended }), about 40 times a second
    get mood() {
      return MOODS[mood];
    },
    play(bytes, options) {
      marks = new ModCore(bytes, context.sampleRate).marks;
      node.port.postMessage({ play: bytes, options, id: ++id });
      feel(0);
    }, // throws here if it isn't a .mod
    has(section) {
      return marks[section] !== undefined;
    },
    go(section, { when = 'row', then = null, from = null } = {}) {
      if (!music.has(section)) return false;
      node.port.postMessage({ section, when, then, from });
      return true;
    },
    stop() {
      id++;
      marks = {};
      node.port.postMessage({ stop: true });
      feel(0);
    },
    pause() {
      node.port.postMessage({ go: false });
    },
    resume() {
      node.port.postMessage({ go: true });
    },
    seek(seconds) {
      node.port.postMessage({ seek: seconds });
    },
    speed(value) {
      node.port.postMessage({ speed: value });
    }, // 1 is as written; at 0.5 it plays half as fast and an octave down
    watch(on) {
      node.port.postMessage({ watch: on });
    },
    volume(value, seconds = 0.05) {
      gain.gain.setTargetAtTime(value, context.currentTime, seconds / 3);
    },
  };
  return music;
}
// The game's own .mod player (src/music/player.js, joined on above this file by site/build.mjs), taught two more things:
// to follow a programme of sections by itself, the way the game does it when you play, and to report what every track is doing.
//
// A programme is a list of section names. null is the song from its top. Each section plays until it would loop or end, then the next begins.
class SongRun extends ModCore {
  constructor(bytes, rate, programme = [null], again = false) {
    super(bytes, rate);
    this.programme = programme;
    this.again = again; // keep looping the song from its top, as the game does until the last lamp
    this.samples.forEach((s, i) => s && (s.n = i));
    this.homes = this.voices.map(v => [v.left, v.right]);
    this.restart();
  }
  restart() {
    super.restart();
    this.at = 0;
    this.free = false; // true after a jump out of the programme
    const first = this.programme?.[0];
    if (first) this.order = this.marks[first];
  }
  silence(quiet) {
    this.voices.forEach((v, i) => ([v.left, v.right] = quiet?.[i] ? [0, 0] : this.homes[i]));
  }
  leap(name, when) {
    const at = this.programme.indexOf(name);
    this.free = at < 0;
    if (at >= 0) this.at = at;
    return this.go(name, when);
  }
  advance() {
    const loops = this.loops;
    super.advance();
    if (this.free || !this.programme || (this.loops === loops && !this.ended)) return;
    if (this.again && this.programme[this.at] === null && !this.ended) return;
    this.ended = this.at + 1 >= this.programme.length;
    if (this.ended) return;
    this.order = this.marks[this.programme[++this.at]];
    this.row = this.tick = this.delay = 0;
    this.repeating = false;
    this.jump = this.want = null;
    this.fresh();
  }
  fresh() {
    for (const v of this.voices) v.loopRow = v.loopCount = 0;
  }
}

// Goes through a programme without a sound, and writes down when everything happens, in seconds.
function survey(bytes, programme) {
  const run = new SongRun(bytes, 1, programme);
  const rows = [],
    orders = [],
    moods = [],
    cues = [],
    notes = [],
    open = run.voices.map(() => null),
    ticks = [];
  let t = 0,
    mood = -1;
  const close = (k, at) => {
    if (open[k]) open[k].end = Math.min(at, open[k].end);
    open[k] = null;
  };
  while (t < 900) {
    const fresh = run.tick === 0 && !run.repeating,
      { order, row, left } = run;
    if (fresh) {
      if (orders.at(-1)?.order !== order) orders.push({ at: t, order });
      (rows[order] ??= [])[row] ??= t;
      if (row % (run.bar === 12 ? 12 : run.bar === 14 ? 14 : 16) === 0) ticks.push(t);
    }
    run.advance();
    if (fresh)
      run.voices.forEach((v, k) => {
        const cell = readCell(run, order, row, k);
        if (cell.period && cell.fx !== 3 && cell.fx !== 5 && v.sample) {
          close(k, t);
          const s = v.sample,
            natural = s.looped ? 60 : (s.end * v.period) / 3546895;
          notes.push((open[k] = { at: t, end: t + natural, k, n: s.n, pitch: ModCore.index(v.note) }));
        } else if (cell.fx === 12 && !cell.p) close(k, t);
      });
    if (run.mood !== mood) moods.push({ at: t, mood: MOODS[(mood = run.mood)] });
    for (const cue of run.cues.splice(0)) cues.push({ at: t, cue });
    t += run.left - left;
    if (run.ended) break;
  }
  open.forEach((_, k) => close(k, t));
  return { rows, orders, moods, cues, notes, ticks, length: t, marks: run.marks, bar: run.bar };
}

// One cell of a pattern: what it says, before anything plays it.
function readCell(core, order, row, track) {
  const o = 1084 + (core.orders[order] * 64 + row) * 4 * core.count + track * 4,
    d = core.d;
  return { period: ((d[o] & 15) << 8) | d[o + 1], sample: (d[o] & 0xf0) | (d[o + 2] >> 4), fx: d[o + 2] & 15, p: d[o + 3] };
}
const NOTE_NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
const noteName = period => {
  const i = ModCore.index(period);
  return NOTE_NAMES[i % 12] + (1 + Math.floor(i / 12));
};
const sampleNames = bytes => {
  const names = [''];
  for (let i = 0; i < 31; i++) names.push(String.fromCharCode(...bytes.subarray(20 + i * 30, 42 + i * 30)).replace(/\0.*$/, '').trim());
  return names;
};

const files = new Map();
const songFile = name => {
  if (!files.has(name))
    files.set(
      name,
      fetch(`${SONGS_AT}${name}.mod`).then(async r => {
        if (!r.ok) throw new Error('the song did not load');
        return new Uint8Array(await r.arrayBuffer());
      }),
    );
  files.get(name).catch(() => files.delete(name));
  return files.get(name);
};

// The sound: a SongRun in an audio worklet. onframe gets what is being heard now, in step with the speakers.
async function createPlayer() {
  const context = new AudioContext({ latencyHint: 'playback' });
  const worklet = `${ModCore.toString()}
ModCore.LINEAR = true; ModCore.PERIODS = ${JSON.stringify(ModCore.PERIODS)};
${SongRun.toString()}
registerProcessor('song-run', class extends AudioWorkletProcessor {
  constructor() { super(); this.port.onmessage = ({ data: m }) => {
    if (m.play) { this.run = new SongRun(m.play, sampleRate, m.programme, m.again); this.id = m.id; this.then = null; this.going = true; this.told = false; this.run.silence(this.quiet); if (m.seek) this.run.skip(Math.round(m.seek * sampleRate)); }
    if (m.seek !== undefined && !m.play && this.run) { this.run.restart(); this.run.skip(Math.round(m.seek * sampleRate)); this.told = false; this.then = null; }
    if (m.jump && this.run) { if (this.run.leap(m.jump, m.when)) { this.then = m.then ?? null; this.told = false; } }
    if (m.quiet) { this.quiet = m.quiet; this.run?.silence(m.quiet); }
    if (m.again !== undefined && this.run) this.run.again = m.again;
    if (m.going !== undefined) this.going = m.going;
    if (m.stop) this.run = null;
  }; }
  process(_, [out]) {
    const run = this.run;
    if (!run || !this.going) return true;
    run.render(out[0], out[1]);
    if (run.ended && this.then) { const { bytes, programme } = this.then; this.then = null; this.run = new SongRun(bytes, sampleRate, programme); this.run.silence(this.quiet); this.port.postMessage({ id: this.id, t: currentTime, handover: true }); return true; }
    if (run.ended && !this.told) { this.told = true; this.port.postMessage({ id: this.id, t: currentTime, ended: true }); }
    if (run.ended) return true;
    this.blocks = (this.blocks | 0) + 1;
    const entered = run.entered; run.entered = null;
    if (this.blocks % 5 === 0 || run.cues.length || entered)
      this.port.postMessage({ id: this.id, t: currentTime, order: run.order, row: run.row, part: run.tick / run.speed, mood: run.mood, bpm: run.tempo, speed: run.speed, free: run.free, entered, cues: run.cues.splice(0),
        v: run.voices.map(v => v.on && v.sample ? [v.sample.n, v.pos, v.out, v.loud] : null) });
    return true;
  }
});`;
  await context.audioWorklet.addModule('data:text/javascript;charset=utf-8,' + encodeURIComponent(worklet));
  const node = new AudioWorkletNode(context, 'song-run', { numberOfInputs: 0, outputChannelCount: [2] }),
    gain = context.createGain();
  node.connect(gain).connect(context.destination);
  let id = 0,
    queue = [];
  const player = {
    context,
    gain,
    onframe: null,
    play(bytes, programme, { from = 0, again = false } = {}) {
      queue = [];
      node.port.postMessage({ play: bytes, programme, again, seek: from, id: ++id });
    },
    seek: seconds => {
      queue = [];
      node.port.postMessage({ seek: seconds });
    },
    jump: (name, when = 'row', then = null) => node.port.postMessage({ jump: name, when, then }),
    quiet: list => node.port.postMessage({ quiet: list }),
    again: on => node.port.postMessage({ again: on }),
    pause: () => node.port.postMessage({ going: false }),
    resume: () => node.port.postMessage({ going: true }),
    stop: () => {
      id++;
      queue = [];
      node.port.postMessage({ stop: true });
    },
    volume: v => gain.gain.setTargetAtTime(v, context.currentTime, 0.02),
    // Hands over what has reached the speakers by now. Call it once a frame.
    pump() {
      const heard = context.currentTime - (context.outputLatency || context.baseLatency || 0);
      while (queue.length && queue[0].t <= heard) player.onframe?.(queue.shift());
    },
  };
  node.port.onmessage = ({ data }) => {
    if (data.id !== id) return;
    queue.push(data);
    if (document.hidden) while (queue.length) player.onframe?.(queue.shift()); // no frames are drawn in a hidden tab, but the next song must still start
  };
  return player;
}
// Everything there is to hear, and what each part is called. `file` is a song in music/; `parts` names positions in its order list.
// A fight plays the sections the game goes through when you play it well: the friend arrives, three rounds, and the rescue.
// The arrival runs straight on into the first round, so 'phase1' isn't in the list; the game only goes back to it to play that round again.
const FIGHT = ['intro', 'phase2', 'phase3', 'saved'],
  ROOF = [null, 'clear'];
const TRACKS = [
  {
    id: 'first-light', place: 0, title: 'First Light', file: 'rooftops', programme: ROOF, feel: 'A minor · 125 bpm',
    about: 'The first song written for the game. The chorus slows down, the moon grows an ugly face, and the tune races off again.',
    parts: { 0: 'Main tune', 1: 'With a fill', 2: 'Pre-chorus', 3: 'Spooky chorus', 4: 'Chorus, second half', 5: 'Tune returns', 8: 'All lamps lit' },
  },
  {
    id: 'pip-quick', place: 0, title: 'Pip Quick', boss: true, file: 'rooftops', programme: FIGHT, feel: 'A courier, always running late',
    about: 'A post horn calls three notes, B C D, and has lost the last one. The tempo climbs every round. Save Pip and the missing note comes back.',
    parts: { 10: 'Pip arrives', 11: 'Round 1', 15: 'Round 2', 20: 'Round 3', 24: 'Saved' },
  },
  {
    id: 'lantern-market', place: 1, title: 'Lantern Market', file: 'lantern-market', programme: ROOF, feel: 'D · haggling',
    about: 'Two people haggle over a lantern: the clarinet makes an offer, the plucked strings answer. By the end the whole street has joined in.',
    parts: { 0: 'Opening up', 1: 'The haggle', 2: 'Closer to a deal', 3: 'The argument', 5: 'Lanterns lit', 7: 'Something at the lanterns', 8: 'The whole street', 10: 'All lamps lit' },
  },
  {
    id: 'mother-moth', place: 1, title: 'Old Mother Moth', boss: true, file: 'lantern-market', programme: FIGHT, feel: 'Wings over the market',
    about: 'The same offer and answer, with the lanterns out. Listen for the flute and the soft beat of wings just before she swoops.',
    parts: { 12: 'Lanterns go out', 13: 'Round 1', 16: 'Round 2', 20: 'Round 3', 24: 'Saved' },
  },
  {
    id: 'coal-cellars', place: 2, title: 'Coal Cellars', file: 'coal-cellars', programme: ROOF, feel: 'D minor · 132 bpm',
    about: 'Tuba, clank and a tiptoeing clarinet. Its tunes won a blind test: they were picked by ear, before anybody said who had written which.',
    parts: { 0: 'Down the chute', 2: 'The furnace', 4: 'Drips and dust', 6: 'Tiptoe', 8: 'Somebody digging', 10: 'Down again', 12: 'Runaway carts', 16: 'All lamps lit' },
  },
  {
    id: 'clinker', place: 2, title: 'Clinker', boss: true, file: 'coal-cellars', programme: FIGHT, feel: '112, then 138, then 147 bpm',
    about: 'A mole in a runaway coal scuttle. In round three the tune climbs a key at a time, quite out of control. In the warm bits an old mole hums it slowly.',
    parts: { 18: 'Something gives', 19: 'Round 1: digging', 22: 'A rest', 23: 'Round 2: there and back', 27: 'A rest', 28: 'Round 3: out of control', 32: 'A rest', 33: 'Saved' },
  },
  {
    id: 'ferry-road', place: 3, title: 'Ferry Road', file: 'ferry-road', programme: ROOF, feel: 'G mixolydian · 6/8',
    about: 'A sea shanty for accordion and tin whistle. It goes into fog, a squall, and out the other side.',
    parts: { 0: 'Harbour bell', 1: 'Shanty', 3: 'Stamping chorus', 5: 'Fog', 7: 'Squall', 10: 'Hold on!', 11: 'Clouds break', 14: 'Back to work', 15: 'All lamps lit' },
  },
  {
    id: 'old-lull', place: 3, title: 'Old Lull', boss: true, file: 'ferry-road', programme: FIGHT, feel: 'The shanty, slow, in G minor',
    about: 'The eel who used to sing the ferries home. The shanty again, slow and sunk to the sea bed. A high call means a leap, a low one a sweep.',
    parts: { 17: 'Something below', 18: 'Round 1', 22: 'Round 2', 26: 'Round 3', 30: 'Saved' },
  },
  {
    id: 'steam-alley', place: 4, title: 'Steam Alley', file: 'steam-alley', programme: ROOF, feel: 'D dorian · made of machinery',
    about: 'Clanks, chuffs and hissing steam are the drum kit. The engine starts up, the pressure climbs, the pipes burst, and it all has to be started again.',
    parts: { 0: 'Start-up', 1: 'Engine tune', 2: 'Tune again', 3: 'Pressure', 4: 'Pipes burst', 6: 'Furnace glow', 7: 'Restart', 8: 'All lamps lit' },
  },
  {
    id: 'boilermaster', place: 4, title: 'The Boilermaster', boss: true, file: 'steam-alley', programme: FIGHT, feel: 'With apologies to J. S. Bach',
    about: 'Bach’s Toccata and Fugue in D minor, for organ and electric guitar. Round one is all pressure, round two is the fugue, round three is both at once.',
    parts: { 10: 'Bach at the door', 11: 'Round 1: pressure', 15: 'Round 2: the fugue', 20: 'Round 3: both at once', 25: 'Saved' },
  },
  {
    id: 'slipline', place: 5, title: 'Slipline', file: 'slipline', programme: ROOF, feel: 'E phrygian · 7/8',
    about: 'Tightrope music. There are seven beats where you expect eight, so the ground is never quite where your foot is. The long glide is in four, and feels like flying.',
    parts: { 0: 'First step', 1: 'Tightrope', 3: 'Tightrope, higher', 4: 'Wires creak', 6: 'Planks crack', 9: 'The long glide', 11: 'Back on the wire', 12: 'All lamps lit' },
  },
  {
    id: 'crane-king', place: 5, title: 'The Crane King', boss: true, file: 'slipline', programme: FIGHT, feel: 'A waltz that keeps turning into surf rock',
    about: 'Every crate that lands knocks the music from a lonely waltz in three into surf guitar in seven, and back. In round three the two tunes swap clothes.',
    parts: { 14: 'A dance remembered', 15: 'Round 1: waltz, then surf', 19: 'Round 2: every crate flips it', 29: 'Round 3: swapped clothes', 37: 'Saved' },
  },
  {
    id: 'clockworks', place: 6, title: 'Clockworks', file: 'clockworks', programme: ROOF, feel: 'A minor · 118 bpm',
    about: 'Wheels within wheels. Harp and marimba double the bass for a reason: Jack learns to slow time here, the song slows down with it, and the tune still has to carry.',
    parts: { 0: 'The great wheels', 4: 'The chorus', 6: 'The pendulum', 8: 'Two hands', 10: 'Overwound', 12: 'The great wheels, bigger', 14: 'The chorus, bigger', 18: 'All lamps lit' },
  },
  {
    id: 'tick-and-tock', place: 6, title: 'Tick and Tock', boss: true, file: 'clockworks', programme: FIGHT, feel: 'One always early, one always late',
    about: 'Twins who fell out over the time. Tick rattles the tune off on marimba; Tock says the same thing at half the speed on clarinet. When they are saved they play it together, in time at last.',
    parts: { 20: 'Two clocks', 21: 'Round 1: taking turns', 25: 'A rest', 26: 'Round 2: a bar each', 30: 'A rest', 31: 'Round 3: overwound', 34: 'Midnight', 35: 'The chorus', 36: 'A rest', 37: 'Saved: in time at last' },
  },
  {
    id: 'drying-yards', place: 7, title: 'Drying Yards', file: 'drying-yards', programme: ROOF, feel: 'F major · swing',
    about: 'Washing lines in a swinging breeze. It drops to moonlight and a slow waltz, a squall blows through, and the sheets come back twice the size.',
    parts: { 0: 'Gusts', 4: 'The swirl', 8: 'Moonlight on the lines', 11: 'Squall', 13: 'Gusts again', 14: 'The big swirl', 16: 'All together', 20: 'All lamps lit' },
  },
  {
    id: 'madame-billow', place: 7, title: 'Madame Billow', boss: true, file: 'drying-yards', programme: FIGHT, feel: 'A waltz: 112, 150, 168 bpm',
    about: 'The harbour’s laundress is a flying squirrel in a bonnet, and her waltz spins faster every round.',
    parts: { 22: 'A still line', 23: 'Round 1: the waltz', 27: 'A rest', 28: 'Round 2: squall and swirl', 33: 'A rest', 34: 'Round 3: spinning', 38: 'The great blow', 39: 'Full tilt', 40: 'A rest', 41: 'Saved' },
  },
  {
    id: 'drowned-ship', place: 8, title: 'Drowned Ship', file: 'drowned-ship', programme: ROOF, feel: 'F♯ minor and A major',
    about: 'A rolling sea song, a ghost crew and a fiddle tune. It began as a sketch called “Pumpkins and Crows”, made for no game at all.',
    parts: { 0: 'The swell', 2: 'The rolling sea song', 4: 'The ghost crew', 6: 'The fiddle tune', 8: 'The deep', 10: 'Echoes', 11: 'Taking on water', 13: 'The whole crew', 17: 'All lamps lit' },
  },
  {
    id: 'captain-hollow', place: 8, title: 'Captain Hollow', boss: true, file: 'captain-hollow', programme: FIGHT, feel: 'The fiddle tune, gone dark',
    about: 'The ghost crew’s fiddle tune, turned from major to minor and thrown into a storm. A chain is hauled up, and then the hook lands. It turns major again only when he is nearly free.',
    parts: { 0: 'Something on deck', 1: 'Round 1: the fiddle tune, gone dark', 5: 'A rest', 6: 'Round 2: storm', 10: 'A rest', 11: 'Round 3: everything at once', 14: 'The great wave', 15: 'Sword drawn', 16: 'A rest', 17: 'Saved' },
  },
  {
    id: 'thunderhead', place: 9, title: 'Thunderhead', file: 'thunderhead', programme: ROOF, feel: 'A phrygian · storm and pipe organ',
    about: 'There is no thunder in it, on purpose. In the game that sound means real lightning is on its way, and a song must never cry wolf.',
    parts: { 0: 'Far-off drums', 1: 'Under the cloud', 3: 'The air charges', 4: 'The storm breaks', 6: 'The eye', 8: 'The second wall', 10: 'Rolling away', 11: 'All lamps lit' },
  },
  {
    id: 'organist', place: 9, title: 'The Organist', boss: true, file: 'thunderhead', programme: FIGHT, feel: 'A mad genius at two keyboards',
    about: 'The warning is part of the joke. The band stops dead, one hand hammers a single note faster and faster, and the big chord lands at exactly the wrong moment.',
    parts: { 13: 'Trying the keys', 14: 'Round 1: wrong moments', 18: 'Round 2: stop, listen', 23: 'Round 3: both hands', 28: 'Saved' },
  },
  {
    id: 'shadow-theatre', place: 10, title: 'Shadow Theatre', file: 'shadow-theatre', programme: ROOF, feel: 'A minor · tango · 124 bpm',
    about: 'A tango built on two melodies Paul played on guitar. In “Somebody is following” a low voice plays the tune four bars late, and goes on alone when the guitar has stopped.',
    parts: { 0: 'The curtain', 2: 'The second melody', 4: 'The mirror', 6: 'Somebody is following', 9: 'The chase', 11: 'Full house', 15: 'All lamps lit' },
  },
  {
    id: 'understudy', place: 10, title: 'The Understudy', boss: true, file: 'shadow-theatre', programme: FIGHT, feel: 'An echo, 2.6 seconds behind',
    about: 'In the game Jack’s shadow repeats his steps 2.6 seconds late. In the music a tuba repeats the guitar, note for note, by the same 2.6 seconds.',
    parts: { 17: 'Footsteps', 18: 'Round 1: one shadow', 22: 'A rest', 23: 'Round 2: two shadows', 27: 'A rest', 28: 'Round 3: closing in', 31: 'Blackout', 32: 'Together', 33: 'A rest', 34: 'Saved' },
  },
  {
    id: 'great-lamp', place: 11, title: 'The Great Lamp', file: 'great-lamp', programme: [null, 'clear', 'ending'], feel: 'A minor, turning to C major',
    about: 'The top of the harbour. The tunes of the earliest roofs come back, each on its own instrument, and then all at once.',
    parts: { 0: 'The dark lamp', 1: 'First Light', 2: 'Steam Alley', 3: 'Ferry Road', 4: 'The lamp looks back', 6: 'Slipline', 7: 'Thunderhead', 8: 'All at once', 9: 'One small flame', 11: 'Everybody', 14: 'The flame gutters', 15: 'All lamps lit', 17: 'Epilogue' },
  },
  {
    id: 'snuffer', place: 11, title: 'The Snuffer', boss: true, file: 'snuffer', programme: FIGHT, feel: 'Four and a half minutes, start to finish',
    about: 'He climbs the same few steps of a tune and always gives up. In round two he borrows every other friend’s music. In round three there is one candle, and then the friends arrive.',
    parts: { 0: 'The voice on the stairs', 2: 'Round 1: the long shadow', 8: 'Round 2: borrowed songs', 14: 'All at once', 16: 'A rest', 17: 'Five more borrowed', 22: 'All at once', 24: 'A rest', 25: 'Round 3: one candle', 26: 'Friends arrive', 32: 'Everybody', 36: 'Saved' },
  },
  {
    id: 'lobby', title: 'Lobby', file: 'lobby', programme: [null], art: 'roof-0', feel: 'Boat song for piano and strings', about: 'The title screen: a barcarolle for piano, strings and drums, on four tracks.',
    parts: { 0: 'Intro', 1: 'Theme', 3: 'Theme grows', 5: 'Full orchestra', 9: 'Quiet middle', 11: 'Theme returns', 13: 'Ease down' },
  },
  {
    id: 'map', title: 'The Lantern Chart', file: 'map', programme: [null], art: 'map', feel: 'Music box, and eleven friends',
    about: 'The map’s song. It starts as a music box all alone. Every friend you save adds an instrument of their own. This is how it sounds when everybody is home.',
    parts: { 0: 'Verse', 2: 'Chorus', 4: 'Verse', 6: 'Middle', 8: 'Last chorus' },
  },
  {
    id: 'the-climb', title: 'The Climb', file: 'the-climb', programme: [null], art: 'stair', feel: 'From a tune by Paul',
    about: 'The end of the game, climbed in time with the song. It is the same tune the Snuffer could never finish.',
    parts: { 0: 'Piano', 1: 'The melody', 2: 'The harp joins', 3: 'Two voices', 4: 'Turning inward', 5: 'Everyone in', 6: 'Nearly there', 7: 'Weeping', 9: 'The last step' },
  },
  {
    id: 'strange-duet', title: 'Strange Duet', file: 'strange-duet', programme: [null], art: 'friend-11', feel: 'A song by Paul · the credits',
    about: 'Sung by a voice made from scratch, note by note, inside a file smaller than one phone photo. It picks up the note The Climb ends on.',
    parts: { 0: 'The held note', 1: 'Bass and tambourine', 2: 'Verse', 4: 'Building', 6: 'Low chorus', 8: 'Verse, two voices', 10: 'Building', 12: 'High chorus', 14: 'The aria', 16: 'Both choruses', 20: 'Last chord' },
  },
  { id: 'roof-clear', title: 'Roof Clear', file: 'roof-clear', programme: [null], art: 'roof-1', feel: 'A fanfare', about: 'A few seconds of fanfare, for a roof without a victory of its own.', parts: { 0: 'Fanfare' } },
  {
    id: 'lights-out', title: 'Lights Out', file: 'lights-out', programme: [null], art: 'roof-11', feel: 'For when it goes wrong',
    about: 'The last lamp goes out. Every roof has its own fall, and all of them land in this slow music box, which waits as long as you do.',
    parts: { 0: 'The fall', 1: 'Music box', 2: 'Ghost and heartbeat', 3: 'Lament' },
  },
];
for (const t of TRACKS) t.art ??= (t.boss ? 'friend-' : 'roof-') + t.place;

const MOOD_LOOK = {
  normal: { colour: '#7dcfff', sky: '#1a2145', says: 'The harbour on an ordinary night.' },
  spooky: { colour: '#bb9af7', sky: '#2b1a4d', says: 'Fog comes in, bats fly up and the moon grows a face.' },
  storm: { colour: '#8d9be8', sky: '#17265c', says: 'Rain, and the sky goes heavy.' },
  dreamy: { colour: '#f7a8d8', sky: '#40234a', says: 'The colours soften and everything floats.' },
  triumph: { colour: '#ffd75e', sky: '#3d331b', says: 'Warm windows, everywhere.' },
  tense: { colour: '#ff9e64', sky: '#3b2519', says: 'Watch out: something is about to happen.' },
  warm: { colour: '#f0b850', sky: '#3b2d17', says: 'In a fight, the friend is tired: this is your chance.' },
  frantic: { colour: '#f7768e', sky: '#42192c', says: 'Flat out. Everything comes quicker.' },
};
// What a one-shot trigger makes the game do. A number means the same in every song.
const CUE_LOOK = cue =>
  ({
    1: ['Flash', 'light', 'A flash of light'],
    2: ['Thump', 'light', 'A thump, and the picture shakes'],
    3: ['Flicker', 'light', 'The lamps flicker'],
    4: ['Lamps flare', 'light', 'The lamps flare up, one after another'],
    16: ['Get ready', 'ready', 'The friend winds up. This is your warning'],
    17: ['Attack', 'attack', 'The attack lands, on the beat'],
    18: ['Big attack', 'big', 'The big one lands'],
    20: ['Get ready: low', 'ready', 'A low attack is coming: jump'],
    21: ['Low attack', 'attack', 'The low attack lands, on the beat'],
    32: ['A friend arrives', 'good', 'A saved friend comes to help'],
    33: ['The missing note', 'good', 'The lost note comes back, and the lantern lights'],
  })[cue] ??
  (cue >= 40 && cue <= 48 ? ['A step', 'good', 'Jack climbs, in time with the song'] : cue >= 51 && cue <= 61 ? ['Borrowed trick', 'ready', 'The Snuffer borrows a friend’s trick'] : ['Trigger ' + cue, 'light', 'Something in the scenery answers']);
// A little stage that does what a fight in the game does: it acts on nothing but the silent signals in Pip Quick's song.
const $ = id => document.getElementById(id),
  canvas = $('stage'),
  still = matchMedia('(prefers-reduced-motion: reduce)').matches;
const pip = { x: 0.7, from: 0.7, to: 0.7, dash: 1, hop: 0, how: 'wait', glow: 0, sky: [26, 33, 69], bell: 0 };
let player = null,
  bytes = null,
  map = null,
  going = false,
  mood = 'normal',
  at = 0,
  nextHit = null,
  said = ['Press play', 'Pip waits for the music.'];

const words = {
  normal: 'Normal: Pip hops about, on the beat.',
  tense: 'Tense: a dash is coming.',
  frantic: 'Frantic: dashes, close together.',
  warm: 'Warm: Pip is out of breath. Now’s your chance!',
  triumph: 'Triumph: every window lights up.',
};
async function begin() {
  if (going) {
    player.stop();
    going = false;
    return label();
  }
  try {
    player ??= await createPlayer();
    await player.context.resume();
    bytes ??= await songFile('rooftops');
  } catch {
    said = ['Couldn’t play it', 'The song didn’t load. Try again.'];
    return;
  }
  map ??= survey(bytes, ['phase1', 'phase2', 'phase3', 'saved']);
  player.onframe = heard;
  player.volume(0.7);
  player.play(bytes, ['phase1', 'phase2', 'phase3', 'saved']);
  Object.assign(pip, { x: 0.7, from: 0.7, to: 0.7, dash: 1, how: 'wait', glow: 0 });
  $('tape').replaceChildren();
  going = true;
  label();
}
const label = () => ($('begin').textContent = going ? 'Stop' : 'Play the fight');
function heard(f) {
  if (f.ended) {
    going = false;
    said = ['Saved', 'That was the whole fight, told by one song.'];
    return label();
  }
  const t = map.rows[f.order]?.[f.row];
  if (t !== undefined) at = t + (f.part * f.speed * 2.5) / f.bpm;
  pip.hop = Math.abs(Math.sin(((f.row % 4) + f.part) * Math.PI * 0.25));
  if (MOODS[f.mood] !== mood) {
    mood = MOODS[f.mood];
    tape('E8' + f.mood.toString(16).toUpperCase(), 'mood: ' + mood, MOOD_LOOK[mood].colour);
    said = [mood, words[mood] ?? MOOD_LOOK[mood].says];
    if (mood === 'warm') pip.how = 'tired';
    else if (pip.how === 'tired') pip.how = 'wait';
  }
  for (const cue of f.cues) {
    const [name] = CUE_LOOK(cue);
    tape('8' + cue.toString(16).toUpperCase().padStart(2, '0'), name.toLowerCase(), cue === 17 ? '#ff8f9e' : cue === 33 ? '#7fd3d0' : '#ffc24d');
    if (cue === 16) {
      pip.how = 'ready';
      nextHit = map.cues.find(c => c.cue === 17 && c.at > at - 0.02);
      pip.readyAt = at;
      said = ['Get ready', 'Pip winds up. The ring closes on the very beat the dash will land.'];
    }
    if (cue === 17) {
      Object.assign(pip, { how: 'dash', from: pip.x, to: pip.x > 0.5 ? 0.2 : 0.8, dash: 0 });
      said = ['Dash!', 'Not a moment early, and not a moment late.'];
    }
    if (cue === 33) {
      pip.glow = 1;
      pip.how = 'saved';
      said = ['The missing note', 'It comes back, and Pip’s lantern lights.'];
    }
  }
}
function tape(code, text, colour) {
  const li = document.createElement('li');
  li.innerHTML = `<code></code> <span></span>`;
  li.firstChild.textContent = code;
  li.firstChild.style.color = colour;
  li.lastChild.textContent = text;
  $('tape').prepend(li);
  while ($('tape').children.length > 7) $('tape').lastChild.remove();
}
let before = 0;
function draw(now) {
  requestAnimationFrame(draw);
  const dt = Math.min(0.05, (now - before) / 1000);
  before = now;
  player?.pump();
  const r = Math.min(2, devicePixelRatio || 1),
    w = canvas.clientWidth,
    h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * r) || canvas.height !== Math.round(h * r)) Object.assign(canvas, { width: Math.round(w * r), height: Math.round(h * r) });
  const g = canvas.getContext('2d');
  g.setTransform(r, 0, 0, r, 0, 0);
  const sky = MOOD_LOOK[going ? mood : 'normal'].sky.match(/\w\w/g).map(x => parseInt(x, 16));
  pip.sky = pip.sky.map((c, i) => c + (sky[i] - c) * Math.min(1, dt * 3));
  g.fillStyle = `rgb(${pip.sky})`;
  g.fillRect(0, 0, w, h);
  const ground = h * 0.78,
    u = h / 100;
  // the harbour behind
  g.fillStyle = '#0f142b66';
  for (let i = 0; i < 13; i++) {
    const x = (i / 13) * w,
      tall = (18 + ((i * 37) % 23)) * u;
    g.fillRect(x, ground - tall, w / 14, tall);
    g.fillStyle = mood === 'triumph' || (mood === 'warm' && going) ? '#ffc24daa' : '#ffc24d33';
    for (let k = 0; k < 3; k++) g.fillRect(x + w / 60, ground - tall + (5 + k * 7) * u, 2.4 * u, 3.2 * u);
    g.fillStyle = '#0f142b66';
  }
  g.fillStyle = '#39427a';
  g.fillRect(0, ground, w, h - ground);
  g.fillStyle = '#2b336299';
  for (let y = 0; y < 3; y++) for (let x = -1; x < w / (12 * u); x++) g.fillRect((x + (y % 2) / 2) * 12 * u, ground + (2 + y * 6) * u, 11 * u, 5 * u);
  // Pip
  if (pip.dash < 1) {
    pip.dash = Math.min(1, pip.dash + dt * 4.5);
    pip.x = pip.from + (pip.to - pip.from) * (1 - (1 - pip.dash) ** 2);
    if (pip.dash === 1 && pip.how === 'dash') pip.how = 'wait';
  }
  const x = pip.x * w,
    ready = pip.how === 'ready',
    tired = pip.how === 'tired',
    squash = ready ? 0.78 : tired ? 0.86 + Math.sin(now / 160) * 0.03 : 1,
    up = going && !still && pip.how !== 'ready' && !tired ? pip.hop * 5 * u : 0,
    y = ground - up,
    face = pip.x > 0.5 ? -1 : 1;
  if (pip.dash < 1) {
    g.fillStyle = '#9ece6a55';
    for (let k = 1; k < 5; k++) g.fillRect(x - (pip.to - pip.from > 0 ? 1 : -1) * k * 7 * u, y - 20 * u, 5 * u, 16 * u);
  }
  g.save();
  g.translate(x, y);
  g.scale(face, squash);
  g.fillStyle = '#4c8a58'; // coat
  g.beginPath();
  g.moveTo(-6 * u, 0), g.lineTo(6 * u, 0), g.lineTo(3.5 * u, -15 * u), g.lineTo(-3.5 * u, -15 * u);
  g.fill();
  g.fillStyle = '#a8896c'; // head and ears
  g.beginPath();
  g.arc(0, -19 * u, 5 * u, 0, 7);
  g.fill();
  g.beginPath(), g.ellipse(-2.4 * u, -28 * u, 1.5 * u, 6 * u, tired ? -0.7 : -0.12, 0, 7), g.fill();
  g.beginPath(), g.ellipse(1.6 * u, -28 * u, 1.5 * u, 6 * u, tired ? 0.9 : 0.12, 0, 7), g.fill();
  g.fillStyle = '#fff';
  g.fillRect(1 * u, -20.5 * u, 2 * u, tired ? 0.7 * u : 2 * u);
  g.fillStyle = '#c0503f'; // scarf
  g.fillRect(-4 * u, -14.8 * u, 8 * u, 2.2 * u);
  g.restore();
  // the lantern
  const lx = x + face * 9 * u,
    ly = y - 9 * u;
  if (pip.glow || (tired && going)) {
    const glow = g.createRadialGradient(lx, ly, 0, lx, ly, 26 * u);
    glow.addColorStop(0, pip.glow ? '#ffc24dcc' : '#ffc24d55');
    glow.addColorStop(1, '#ffc24d00');
    g.fillStyle = glow;
    g.fillRect(lx - 26 * u, ly - 26 * u, 52 * u, 52 * u);
  }
  g.fillStyle = pip.glow ? '#ffc24d' : '#59628f';
  g.fillRect(lx - 2.4 * u, ly - 3 * u, 4.8 * u, 6.4 * u);
  g.fillStyle = '#20264a';
  g.fillRect(lx - 3 * u, ly - 4.2 * u, 6 * u, 1.4 * u);
  // the warning ring closes on the beat of the attack
  if (ready && nextHit) {
    const left = Math.max(0, Math.min(1, (nextHit.at - at) / Math.max(0.1, nextHit.at - pip.readyAt)));
    g.strokeStyle = '#ffc24d';
    g.lineWidth = 1.2 * u;
    g.beginPath();
    g.arc(x, y - 14 * u, (17 + left * 26) * u, 0, 7);
    g.stroke();
  }
  g.textAlign = 'center';
  g.fillStyle = '#fff';
  g.font = `700 ${Math.max(17, 7 * u)}px 'Jack Mono', monospace`;
  g.fillText(said[0][0].toUpperCase() + said[0].slice(1), w / 2, 13 * u);
  g.font = `${Math.max(13, 4.1 * u)}px system-ui, sans-serif`;
  g.fillText(said[1], w / 2, 21 * u);
}
$('begin').onclick = begin;
label();
requestAnimationFrame(draw);
