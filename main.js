// ============================================================================
// main.js — Electron メインプロセス。
//  - ウィンドウ生成
//  - ファイルダイアログ / ffprobe / フォント列挙
//  - 書き出し: レンダラが描いた PNG フレーム列を受け取り、音声を ffmpeg で
//    合成し、最終的に H.264 mp4 へエンコードする。
// ============================================================================
const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1460,
    height: 920,
    minWidth: 1120,
    minHeight: 720,
    backgroundColor: '#0e0f13',
    title: 'Kiri',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // ローカルの動画ファイルを <video> で file:// 読み込みするため
      webSecurity: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ---------------------------------------------------------------------------
// ffprobe
// ---------------------------------------------------------------------------
function ffprobe(file) {
  return new Promise((resolve, reject) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
      { maxBuffer: 1024 * 1024 * 16 },
      (err, stdout) => {
        if (err) return reject(err);
        try {
          const j = JSON.parse(stdout);
          const v = (j.streams || []).find((s) => s.codec_type === 'video');
          const a = (j.streams || []).find((s) => s.codec_type === 'audio');
          let fps = 30;
          if (v && v.r_frame_rate && v.r_frame_rate.includes('/')) {
            const [n, d] = v.r_frame_rate.split('/').map(Number);
            if (d) fps = n / d;
          }
          const duration =
            parseFloat((j.format && j.format.duration) || (v && v.duration) || 0) || 0;
          resolve({
            duration,
            width: v ? v.width : 0,
            height: v ? v.height : 0,
            hasAudio: !!a,
            fps,
          });
        } catch (e) {
          reject(e);
        }
      }
    );
  });
}

// ---------------------------------------------------------------------------
// フォント列挙 (fc-list)。CJK を優先して 18 件ほどに整える。
// ---------------------------------------------------------------------------
const PREFERRED_FONTS = [
  'Noto Sans CJK JP', 'Noto Serif CJK JP', 'Noto Sans Mono CJK JP',
  'Noto Sans', 'Noto Serif', 'Noto Sans Display',
  'DejaVu Sans', 'DejaVu Serif', 'DejaVu Sans Mono',
  'Liberation Sans', 'Liberation Serif',
  'Ubuntu', 'Ubuntu Condensed', 'Cantarell',
];
const DEFAULT_FONTS = ['Noto Sans CJK JP', 'DejaVu Sans', 'DejaVu Serif', 'DejaVu Sans Mono'];

function listFonts() {
  return new Promise((resolve) => {
    execFile('fc-list', [':', 'family'], { maxBuffer: 1024 * 1024 * 16 }, (err, stdout) => {
      if (err) return resolve(DEFAULT_FONTS);
      const present = new Set();
      stdout.split('\n').forEach((line) => {
        line.split(',').forEach((f) => {
          const t = f.trim();
          if (t) present.add(t);
        });
      });
      const out = PREFERRED_FONTS.filter((f) => present.has(f));
      for (const f of present) {
        if (out.length >= 18) break;
        if (/(CJK|Noto|Sans|Serif|Mono|Gothic|Mincho)/i.test(f) && !out.includes(f)) out.push(f);
      }
      resolve(out.length ? out : [...present].slice(0, 18));
    });
  });
}

// ---------------------------------------------------------------------------
// IPC: ダイアログ / probe / fonts
// ---------------------------------------------------------------------------
ipcMain.handle('open-video', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '動画を読み込む',
    properties: ['openFile'],
    filters: [{ name: '動画', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'mpg', 'mpeg'] }],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths[0];
});

ipcMain.handle('probe', (_e, file) => ffprobe(file));
ipcMain.handle('list-fonts', () => listFonts());

ipcMain.handle('save-dialog', async (_e, defaultName) => {
  const r = await dialog.showSaveDialog(win, {
    title: '書き出し先を選択',
    defaultPath: defaultName || 'kiri-export.mp4',
    filters: [{ name: 'MP4 動画', extensions: ['mp4'] }],
  });
  if (r.canceled || !r.filePath) return null;
  return r.filePath;
});

// ---------------------------------------------------------------------------
// 書き出し
// ---------------------------------------------------------------------------
const jobs = new Map(); // jobId -> { tmpDir, proc, canceled }

ipcMain.handle('export-begin', async (_e, jobId, opts) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-'));
  jobs.set(jobId, { tmpDir, proc: null, canceled: false, ...opts });
  return { tmpDir };
});

ipcMain.handle('export-frame', async (_e, jobId, index, buf) => {
  const job = jobs.get(jobId);
  if (!job) throw new Error('export job が見つかりません');
  const name = `frame_${String(index).padStart(6, '0')}.png`;
  fs.writeFileSync(path.join(job.tmpDir, name), Buffer.from(buf));
  return true;
});

ipcMain.handle('export-cancel', async (_e, jobId) => {
  const job = jobs.get(jobId);
  if (!job) return false;
  job.canceled = true;
  if (job.proc) { try { job.proc.kill('SIGKILL'); } catch {} }
  return true;
});

ipcMain.handle('export-finish', async (_e, jobId, plan) => {
  const job = jobs.get(jobId);
  if (!job) throw new Error('export job が見つかりません');
  const { tmpDir } = job;
  const { outputPath, fps, audioPlan, width, height } = plan;
  const send = (d) => { if (win && !win.isDestroyed()) win.webContents.send('export-progress', { jobId, ...d }); };

  try {
    if (job.canceled) throw new Error('canceled');

    // 1) 音声トラック (ある場合のみ)
    let audioFile = null;
    const withAudio = (audioPlan || []).filter((c) => c.hasAudio);
    if (withAudio.length) {
      send({ stage: 'audio', msg: '音声を合成中…' });
      audioFile = path.join(tmpDir, 'audio.m4a');
      await buildAudio(job, withAudio, audioFile);
    }

    // 2) PNG 連番 + 音声 → mp4
    send({ stage: 'encode', msg: 'エンコード中…', seconds: 0 });
    await encodeFinal(job, tmpDir, fps, audioFile, outputPath, width, height, send);

    send({ stage: 'done', msg: '完了' });
    return { ok: true, outputPath };
  } catch (err) {
    const msg = String((err && err.message) || err);
    return { ok: false, error: msg, canceled: msg === 'canceled' || job.canceled };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    jobs.delete(jobId);
  }
});

function runFFmpeg(job, args, onLine) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', args);
    job.proc = p;
    let err = '';
    p.stderr.on('data', (d) => {
      const s = d.toString();
      err += s;
      if (err.length > 8000) err = err.slice(-8000);
      if (onLine) s.split('\n').forEach((l) => onLine(l));
    });
    p.on('close', (code) => {
      job.proc = null;
      if (job.canceled) return reject(new Error('canceled'));
      code === 0 ? resolve() : reject(new Error('ffmpeg 終了コード ' + code + '\n' + err.slice(-1600)));
    });
    p.on('error', (e) => { job.proc = null; reject(e); });
  });
}

// 各音声クリップを trim → afade → adelay で配置し、amix で 1 本に。
function buildAudio(job, clips, outFile) {
  const args = ['-y'];
  clips.forEach((c) => args.push('-i', c.file));
  const parts = [];
  const labels = [];
  clips.forEach((c, i) => {
    const len = Math.max(0, c.out - c.in);
    let f = `[${i}:a]atrim=start=${c.in}:end=${c.out},asetpts=PTS-STARTPTS`;
    if (c.fadeIn > 0)  f += `,afade=t=in:st=0:d=${c.fadeIn}`;
    if (c.fadeOut > 0) f += `,afade=t=out:st=${Math.max(0, len - c.fadeOut)}:d=${c.fadeOut}`;
    const delayMs = Math.round(c.start * 1000);
    // all=1: チャンネル数に関係なく全チャンネルへ同じ遅延 (mono/stereo/5.1 すべて可)
    if (delayMs > 0) f += `,adelay=${delayMs}:all=1`;
    f += `[a${i}]`;
    parts.push(f);
    labels.push(`[a${i}]`);
  });
  let fc = parts.join(';');
  let finalLabel;
  if (clips.length > 1) {
    finalLabel = '[aout]';
    fc += `;${labels.join('')}amix=inputs=${clips.length}:normalize=0:dropout_transition=0${finalLabel}`;
  } else {
    finalLabel = labels[0];
  }
  args.push('-filter_complex', fc, '-map', finalLabel, '-c:a', 'aac', '-b:a', '192k', outFile);
  return runFFmpeg(job, args);
}

function encodeFinal(job, tmpDir, fps, audioFile, outputPath, w, h, send) {
  const args = ['-y', '-framerate', String(fps), '-i', path.join(tmpDir, 'frame_%06d.png')];
  if (audioFile) args.push('-i', audioFile);
  args.push(
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2'
  );
  if (audioFile) args.push('-c:a', 'aac', '-b:a', '192k', '-shortest');
  args.push('-movflags', '+faststart', outputPath);

  return runFFmpeg(job, args, (line) => {
    const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
    if (m) {
      const sec = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
      send({ stage: 'encode', seconds: sec });
    }
  });
}
