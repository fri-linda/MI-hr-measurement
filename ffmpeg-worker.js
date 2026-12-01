/* Fallback decoder for Camera Pulse: decodes a video with ffmpeg compiled to WebAssembly
 * (vendor/ffmpeg, loaded only when needed), for videos the browser itself cannot decode
 * (typically HEVC/H.265 on a computer or in Firefox).
 *
 * In:  { file: File, seconds: number }
 * Out: { type: "progress", t } while decoding,
 *      { type: "done", w: 32, h: 24, t: Float64Array, rgb: Uint8Array } with the centre of every frame
 *      (32 x 24 pixels, RGB) and its time in the video, or { type: "error", message }.
 */
"use strict";
importScripts("vendor/ffmpeg/ffmpeg-core.js");
let core = null;

self.onmessage = async ({ data: { file, seconds } }) => {
  try {
    if (!core) {
      const coreURL = new URL("vendor/ffmpeg/ffmpeg-core.js", self.location).href;
      const wasmURL = coreURL.replace(/\.js$/, ".wasm");
      core = await createFFmpegCore({ mainScriptUrlOrBlob: `${coreURL}#${btoa(JSON.stringify({ wasmURL, workerURL: "" }))}` });
    }
    const times = [];
    core.setLogger(({ message }) => {
      const m = / n:\s*\d+ pts:\s*-?\d+ pts_time:(-?[\d.]+)/.exec(message);
      if (m) { times.push(+m[1]); if (times.length % 15 === 0) self.postMessage({ type: "progress", t: +m[1] }); }
    });
    try { core.FS.mkdir("/in"); } catch (e) { }
    core.FS.mount(core.FS.filesystems.WORKERFS, { files: [file] }, "/in");
    try {
      core.exec("-nostdin", "-hide_banner", "-loglevel", "info", "-i", "/in/" + file.name, "-t", String(seconds), "-an", "-sn", "-dn",
                "-vf", "crop=trunc(iw/4)*2:trunc(ih/4)*2,scale=32:24:flags=area,showinfo,format=rgb24",
                "-vsync", "passthrough", "-f", "rawvideo", "-y", "/out.raw");
    } finally { core.FS.unmount("/in"); }
    let rgb;
    try { rgb = core.FS.readFile("/out.raw"); core.FS.unlink("/out.raw"); } catch (e) { rgb = new Uint8Array(0); }
    core.reset();
    const n = Math.min(times.length, Math.floor(rgb.length / (32 * 24 * 3)));
    if (!n) throw new Error("ffmpeg could not decode the video");
    const t = Float64Array.from(times.slice(0, n));
    self.postMessage({ type: "done", w: 32, h: 24, t, rgb }, [t.buffer, rgb.buffer]);
  } catch (e) {
    self.postMessage({ type: "error", message: String(e && e.message || e) });
  }
};
