/* Sample fingertip videos for Camera Pulse with a known heart rate.
 * The look of the finger comes from a real recording (its frames averaged over 2 s, which cancels the
 * real pulse); its brightness is then changed frame by frame by a synthetic pulse wave.
 *   node tools/make-sample-videos.js <source.mp4> samples
 * Heart rates: rest 62, exercise 104, slow 48, movement 75 /min (the movement video has two moments of finger movement).
 */
const { spawn } = require("child_process"), fs = require("fs"), path = require("path");
const [src, outDir] = process.argv.slice(2);
const W = 360, H = 640, FPS = 30, DUR = 25, N = W * H * 3;

// deterministic random numbers
function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

function readBase() {
  return new Promise((resolve, reject) => {
    const ff = spawn("ffmpeg", ["-v", "error", "-ss", "4", "-t", "2", "-i", src, "-vf", `scale=${W}:${H}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    const sum = new Float64Array(N); let buf = Buffer.alloc(0), frames = 0;
    ff.stdout.on("data", d => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= N) { for (let i = 0; i < N; i++) sum[i] += buf[i]; buf = buf.subarray(N); frames++; }
    });
    ff.on("close", code => code ? reject(new Error("ffmpeg " + code)) : resolve(Float32Array.from(sum, v => v / frames)));
  });
}

// One pulse: a fast rise to the systolic peak and a smaller wave after the dicrotic notch (phase 0 to 1)
const pulse = ph => Math.exp(-((ph - 0.16) ** 2) / (2 * 0.055 ** 2)) + 0.38 * Math.exp(-((ph - 0.47) ** 2) / (2 * 0.09 ** 2));

function beats(bpm, seed, irregular) {
  const r = rng(seed), out = []; let t = r() * 0.5;
  while (t < DUR + 2) {
    out.push(t);
    let rr = 60 / bpm * (1 + 0.035 * Math.sin(2 * Math.PI * 0.25 * t) + 0.025 * (r() - 0.5) * 2);   // breathing and HRV
    if (irregular && r() < 0.12) rr *= 0.7 + 0.6 * r();
    t += rr;
  }
  return out;
}

async function make(base, v) {
  const b = beats(v.bpm, v.seed, v.irregular), r = rng(v.seed + 99);
  const noise = Array.from({ length: 6 }, () => Float32Array.from({ length: N }, () => (r() - 0.5) * 3.2));
  const file = path.join(outDir, v.file);
  const ff = spawn("ffmpeg", ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${W}x${H}`, "-r", String(FPS), "-i", "-",
                              "-c:v", "libx264", "-preset", "slow", "-crf", "16", "-pix_fmt", "yuv420p", "-movflags", "+faststart", file]);
  const done = new Promise((res, rej) => ff.on("close", c => c ? rej(new Error("ffmpeg " + c)) : res()));
  const frame = Buffer.alloc(N);
  let k = 0;
  for (let f = 0; f < DUR * FPS; f++) {
    const t = f / FPS;
    while (k + 1 < b.length && b[k + 1] <= t) k++;
    const ph = (t - b[k]) / (b[k + 1] - b[k]);
    let m = 1 - v.amp * pulse(ph) - 0.004 * Math.sin(2 * Math.PI * 0.25 * t);        // blood darkens the image; breathing
    for (const [a, e] of v.moves || []) if (t >= a && t < e) m *= 0.9 + 0.05 * Math.sin(2 * Math.PI * 3 * t);   // the finger moves
    const nz = noise[f % noise.length], shift = (f * 7919) % N;
    for (let i = 0; i < N; i++) {
      const x = base[i] * m + nz[(i + shift) % N];
      frame[i] = x < 0 ? 0 : x > 255 ? 255 : x;
    }
    if (!ff.stdin.write(frame)) await new Promise(res => ff.stdin.once("drain", res));
  }
  ff.stdin.end();
  await done;
  return fs.statSync(file).size;
}

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const base = await readBase();
  const videos = [
    { file: "sample-rest.mp4",     bpm: 62,  amp: 0.022, seed: 1 },
    { file: "sample-exercise.mp4", bpm: 104, amp: 0.020, seed: 2 },
    { file: "sample-slow.mp4",     bpm: 48,  amp: 0.024, seed: 3 },
    { file: "sample-movement.mp4", bpm: 75,  amp: 0.021, seed: 4, moves: [[9, 10.5], [17, 17.8]] },
  ];
  for (const v of videos) console.log(v.file, (await make(base, v) / 1e6).toFixed(2), "MB");
})();
