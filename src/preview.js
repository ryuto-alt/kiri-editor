// ============================================================================
// preview.js — Canvas 合成プレビュー + 再生クロック + 書き出し用フレーム描画。
//
// 描画は anim.js の純関数 (videoAlphaAt / srcTimeFor / textStateAt) を使う。
// これによりプレビューと書き出し (renderExportFrame) のピクセルが一致する。
//
// 音声はプレビューでは扱わない (全 <video> は muted)。書き出しの音声は
// export-client.js が Store.audioPlan() を main プロセスに渡して ffmpeg で合成する。
// ============================================================================

import { Store } from './state.js';
import { videoAlphaAt, srcTimeFor, textStateAt, clamp01 } from './anim.js';

let canvasEl = null;
let ctx = null;
let poolEl = null;

// file(絶対パス) -> <video> のキャッシュ。使用中ソースだけ保持する。
const videoMap = new Map();

let resizeObs = null;
let lastDrawT = 0;          // 直近に drawAt した t (seeked 再描画用)

// 再生ループ状態
let rafId = 0;
let playClockStart = 0;     // performance.now() (ms)
let playTStart = 0;         // 再生開始時の playhead (秒)
let activePlayFile = null;  // 現在 play() しているソース file

const SEEK_DRIFT = 0.25;    // 再生中、この秒数以上ズレたら currentTime を補正
const SEEK_TIMEOUT = 1500;  // seeked 待ちのタイムアウト保険 (ms)

// ---------------------------------------------------------------------------
// 公開 API
// ---------------------------------------------------------------------------

export function getCanvas() { return canvasEl; }

export function initPreview(canvas, pool) {
  canvasEl = canvas;
  poolEl = pool;
  ctx = canvasEl.getContext('2d', { alpha: false });

  applyResolution();
  syncPool();

  // CSS サイズを .stage に contain で合わせる
  fitCanvasToStage();
  if (typeof ResizeObserver !== 'undefined' && canvasEl.parentElement) {
    resizeObs = new ResizeObserver(() => fitCanvasToStage());
    resizeObs.observe(canvasEl.parentElement);
  }

  // 構造変化: 解像度反映 + pool 同期 + (非再生時) 現フレーム再描画
  Store.subscribe(() => {
    const changed = applyResolution();
    syncPool();
    if (changed) fitCanvasToStage();
    if (!Store.playing) drawAt(Store.playhead);
  });

  // プレイヘッド移動 (スクラブ): 非再生時のみ描画
  Store.onPlayhead((t) => {
    if (!Store.playing) drawAt(t);
  });

  drawAt(Store.playhead);
}

// 全ての使用中 <video> の loadeddata を待つ (書き出し前に呼ぶ)。
export function ensureReady() {
  syncPool();
  const waits = [];
  for (const el of videoMap.values()) {
    if (el.readyState >= 2 /* HAVE_CURRENT_DATA */) continue;
    waits.push(new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        el.removeEventListener('loadeddata', finish);
        el.removeEventListener('error', finish);
        resolve();
      };
      el.addEventListener('loadeddata', finish);
      el.addEventListener('error', finish);
      // 既に読み込み済みなら即解決
      if (el.readyState >= 2) finish();
      else { try { el.load(); } catch { /* noop */ } }
    }));
  }
  return Promise.all(waits);
}

// 書き出し用: t のフレームを確定ソースから厳密に描いて canvas を返す。
export async function renderExportFrame(t) {
  const clip = Store.videoClipAt(t);
  if (clip) {
    const el = getVideo(clip.file);
    if (el) {
      const src = srcTimeFor(clip, t);
      await seekExact(el, src);
    } else {
      // 動画要素が未準備 (通常 ensureReady() 後は起きない)。黒+字幕で続行。
      console.warn('[kiri] export: video element not ready for', clip.file);
    }
  }
  drawAt(t);
  return canvasEl;
}

// ---------------------------------------------------------------------------
// 再生
// ---------------------------------------------------------------------------

export function startPlayback() {
  const dur = Store.project.duration || 0;
  if (dur <= 0) return;
  if (Store.playing) return;

  // 終端なら頭出し
  if (Store.playhead >= dur - 1e-3) Store.setPlayhead(0);

  Store.playing = true;
  Store.emit();

  playTStart = Store.playhead;
  playClockStart = performance.now();
  activePlayFile = null;

  // アクティブ動画を再生開始
  syncActivePlayback(Store.playhead, true);

  cancelLoop();
  rafId = requestAnimationFrame(loop);
}

export function stopPlayback() {
  if (!Store.playing && !rafId) {
    // 念のため止めておく
    pauseAll();
    return;
  }
  cancelLoop();
  pauseAll();
  activePlayFile = null;
  if (Store.playing) {
    Store.playing = false;
    Store.emit();
  }
}

function loop() {
  if (!Store.playing) { rafId = 0; return; }

  const dur = Store.project.duration || 0;
  const elapsed = (performance.now() - playClockStart) / 1000;
  let t = playTStart + elapsed;

  if (t >= dur) {
    Store.setPlayhead(dur);
    drawAt(dur);
    stopPlayback();
    return;
  }

  Store.setPlayhead(t);          // 軽量通知 (タイムコード/タイムライン)
  syncActivePlayback(t, false);  // アクティブクリップ切替の面倒を見る
  drawAt(t);

  rafId = requestAnimationFrame(loop);
}

// 再生中: t のアクティブクリップに応じて play/pause を切り替え、必要なら補正シーク。
function syncActivePlayback(t, force) {
  const clip = Store.videoClipAt(t);
  const file = clip ? clip.file : null;

  if (file !== activePlayFile) {
    // 旧 active を停止
    if (activePlayFile) {
      const prev = videoMap.get(activePlayFile);
      if (prev) { try { prev.pause(); } catch { /* noop */ } }
    }
    activePlayFile = file;
    if (clip) {
      const el = getVideo(file);
      if (el) {
        const src = srcTimeFor(clip, t);
        try { el.currentTime = src; } catch { /* noop */ }
        const p = el.play();
        if (p && p.catch) p.catch(() => { /* autoplay policy 等は無視 (muted) */ });
      }
    }
    return;
  }

  if (clip) {
    const el = getVideo(file);
    if (!el) return;
    if (el.paused) {
      const p = el.play();
      if (p && p.catch) p.catch(() => {});
    }
    // ドリフト補正: クロック上の理想 src と実 currentTime が乖離したら合わせる
    const wantSrc = srcTimeFor(clip, t);
    if (force || Math.abs(el.currentTime - wantSrc) > SEEK_DRIFT) {
      try { el.currentTime = wantSrc; } catch { /* noop */ }
    }
  }
}

// ---------------------------------------------------------------------------
// 描画
// ---------------------------------------------------------------------------

function drawAt(t) {
  if (!ctx || !canvasEl) return;
  const W = canvasEl.width, H = canvasEl.height;
  if (!W || !H) return;

  // 背景: off-black に近い深い色 (純黒は使わない方針だが合成ベースは黒帯でよい
  // ため、レターボックス部は黒。フレーム全体クリアはステージ背景に合わせる)。
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, W, H);
  ctx.restore();

  // --- 動画レイヤ ---
  const clip = Store.videoClipAt(t);
  if (clip) {
    const el = getVideo(clip.file);
    if (el && el.readyState >= 2 && el.videoWidth > 0) {
      // 非再生時はここでフレームを要求 (スクラブ反映)
      if (!Store.playing) {
        const src = srcTimeFor(clip, t);
        if (Math.abs(el.currentTime - src) > 1e-3) {
          try { el.currentTime = src; } catch { /* noop */ }
        }
      }
      const alpha = videoAlphaAt(clip, t);
      if (alpha > 0) {
        ctx.save();
        ctx.globalAlpha = alpha;
        drawContain(el, el.videoWidth, el.videoHeight, W, H);
        ctx.restore();
      }
    }
  }

  // --- テキストレイヤ ---
  const texts = Store.project.textClips;
  for (let i = 0; i < texts.length; i++) {
    const tc = texts[i];
    const st = textStateAt(tc, t);
    if (st.visible) drawText(tc, st, W, H);
  }

  lastDrawT = t;
}

// アスペクト維持で全体に contain 配置 (レターボックス)。
function drawContain(src, sw, sh, W, H) {
  if (!sw || !sh) return;
  const scale = Math.min(W / sw, H / sh);
  const dw = sw * scale, dh = sh * scale;
  const dx = (W - dw) / 2, dy = (H - dh) / 2;
  ctx.drawImage(src, 0, 0, sw, sh, dx, dy, dw, dh);
}

function drawText(clip, st, W, H) {
  const fs = Math.max(1, clip.fontSize || 1);
  const lineH = fs * 1.25;
  const align = clip.align === 'left' || clip.align === 'right' ? clip.align : 'center';

  ctx.save();
  ctx.globalAlpha *= clamp01(st.alpha);

  // 中心アンカー (正規化座標 → px)。アニメの dx/dy も加味。
  const cx = (clamp01(clip.x) + st.dx) * W;
  const cy = (clamp01(clip.y) + st.dy) * H;

  // scale は中心基準
  ctx.translate(cx, cy);
  if (st.scale && st.scale !== 1) ctx.scale(st.scale, st.scale);
  ctx.translate(-cx, -cy);

  ctx.font = (clip.bold ? '700 ' : '400 ') + fs + 'px "' + (clip.fontFamily || 'sans-serif') + '"';
  ctx.textBaseline = 'middle';
  ctx.textAlign = align;

  // 本文を行へ分解。タイプライターは Array.from で reveal 割合まで。
  const full = clip.text == null ? '' : String(clip.text);
  let shown = full;
  if (st.reveal < 1) {
    const chars = Array.from(full);
    const n = Math.max(0, Math.floor(chars.length * clamp01(st.reveal)));
    shown = chars.slice(0, n).join('');
  }
  const lines = shown.split('\n');
  const nLines = Math.max(1, lines.length);

  // 縦は中心に対して全行を中央寄せ
  const blockH = nLines * lineH;
  const firstY = cy - blockH / 2 + lineH / 2;

  // x アンカー (align に応じて左/中央/右)
  let ax = cx;
  if (align === 'left')  ax = cx;       // textAlign='left' なので開始点が左端
  if (align === 'right') ax = cx;       // textAlign='right' なので開始点が右端

  // 各行の幅 (背景描画に使用)
  const widths = lines.map((ln) => ctx.measureText(ln).width);
  const maxW = widths.reduce((m, w) => Math.max(m, w), 0);
  const padX = fs * 0.5;
  const padY = fs * 0.35;

  // --- 背景 ---
  if (clip.bg === 'band') {
    // 画面下部の半透明黒帯 (全幅)。テキストブロックの縦範囲に高さを合わせる。
    const bandTop = firstY - lineH / 2 - padY;
    const bandH = blockH + padY * 2;
    ctx.save();
    ctx.globalAlpha *= 0.55;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, bandTop, W, bandH);
    ctx.restore();
  } else if (clip.bg === 'box') {
    // テキスト全体を囲う角丸の半透明黒。
    let left;
    if (align === 'center') left = cx - maxW / 2;
    else if (align === 'right') left = cx - maxW;
    else left = cx;
    const boxX = left - padX;
    const boxY = firstY - lineH / 2 - padY;
    const boxW = maxW + padX * 2;
    const boxH = blockH + padY * 2;
    ctx.save();
    ctx.globalAlpha *= 0.5;
    ctx.fillStyle = '#000000';
    roundRect(boxX, boxY, boxW, boxH, Math.min(9, fs * 0.18));
    ctx.fill();
    ctx.restore();
  }

  // --- 本文 (可読性: 暗い細ストローク + わずかな shadow → 塗り) ---
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  ctx.lineWidth = Math.max(1, fs * 0.12);
  ctx.strokeStyle = 'rgba(0,0,0,0.85)';
  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = Math.max(1, fs * 0.06);
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = Math.max(1, fs * 0.03);
  ctx.fillStyle = clip.color || '#ffffff';

  for (let i = 0; i < lines.length; i++) {
    const y = firstY + i * lineH;
    const line = lines[i];
    if (!line) continue;
    ctx.strokeText(line, ax, y);
    // shadow はストロークで一度乗るので塗りでは抑える
    ctx.shadowColor = 'transparent';
    ctx.fillText(line, ax, y);
    // 次行に向けて shadow を戻さない (二重影回避)。塗りのみで十分。
  }

  ctx.restore();
}

function roundRect(x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

// ---------------------------------------------------------------------------
// 解像度 / レイアウト
// ---------------------------------------------------------------------------

// canvas の描画バッファをプロジェクト解像度に。変更があれば true。
function applyResolution() {
  if (!canvasEl) return false;
  const w = Math.max(2, Store.project.width | 0);
  const h = Math.max(2, Store.project.height | 0);
  if (canvasEl.width !== w || canvasEl.height !== h) {
    canvasEl.width = w;
    canvasEl.height = h;
    return true;
  }
  return false;
}

// .stage 内に contain でフィット (アスペクト維持、CSS px サイズのみ調整)。
function fitCanvasToStage() {
  if (!canvasEl) return;
  const stage = canvasEl.parentElement;
  if (!stage) return;
  const cw = stage.clientWidth, ch = stage.clientHeight;
  if (!cw || !ch) return;
  const aw = canvasEl.width, ah = canvasEl.height;
  if (!aw || !ah) return;
  const scale = Math.min(cw / aw, ch / ah);
  const dw = Math.floor(aw * scale);
  const dh = Math.floor(ah * scale);
  canvasEl.style.width = dw + 'px';
  canvasEl.style.height = dh + 'px';
}

// ---------------------------------------------------------------------------
// video プール
// ---------------------------------------------------------------------------

// 現在クリップが参照するファイル集合に <video> を同期。
function syncPool() {
  if (!poolEl) return;
  const needed = new Set();
  for (const c of Store.project.videoClips) needed.add(c.file);

  // 不要な要素を削除 (リスナーも確実に外す)
  for (const [file, el] of videoMap) {
    if (!needed.has(file)) {
      try { el.pause(); } catch { /* noop */ }
      if (el._onSeeked)    el.removeEventListener('seeked', el._onSeeked);
      if (el._onLoadeddata) el.removeEventListener('loadeddata', el._onLoadeddata);
      try { el.removeAttribute('src'); el.load(); } catch { /* noop */ }
      if (el.parentNode) el.parentNode.removeChild(el);
      videoMap.delete(file);
    }
  }

  // 不足分を生成
  for (const file of needed) {
    if (videoMap.has(file)) continue;
    const el = document.createElement('video');
    el.muted = true;
    el.defaultMuted = true;
    el.preload = 'auto';
    el.playsInline = true;
    el.setAttribute('playsinline', '');
    el.crossOrigin = 'anonymous';
    el.src = window.api.fileUrl(file);
    // seeked / loadeddata: 直近 t を再描画 (スクラブ精度確保)。
    // 参照を要素に保持し、削除時に removeEventListener できるようにする。
    el._onSeeked = () => { if (!Store.playing) drawAt(lastDrawT); };
    el._onLoadeddata = () => { if (!Store.playing) drawAt(lastDrawT); };
    el.addEventListener('seeked', el._onSeeked);
    el.addEventListener('loadeddata', el._onLoadeddata);
    poolEl.appendChild(el);
    videoMap.set(file, el);
  }
}

function getVideo(file) {
  if (!file) return null;
  let el = videoMap.get(file);
  if (!el) { syncPool(); el = videoMap.get(file); }
  return el || null;
}

function pauseAll() {
  for (const el of videoMap.values()) {
    try { el.pause(); } catch { /* noop */ }
  }
}

function cancelLoop() {
  if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
}

// 厳密シーク: currentTime を src にして 'seeked' を待つ (タイムアウト保険つき)。
function seekExact(el, src) {
  return new Promise((resolve) => {
    if (!el) { resolve(); return; }
    const want = Math.max(0, src || 0);

    const ready = el.readyState >= 1; // HAVE_METADATA
    if (!ready) {
      // メタデータ未ロードなら一度待つ
      const onMeta = () => {
        el.removeEventListener('loadedmetadata', onMeta);
        doSeek();
      };
      el.addEventListener('loadedmetadata', onMeta);
      try { el.load(); } catch { /* noop */ }
      return;
    }
    doSeek();

    function doSeek() {
      // 既に十分近ければ即解決 (シーク発火しないケース対策)
      if (Math.abs(el.currentTime - want) <= 1e-3) { resolve(); return; }

      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        el.removeEventListener('seeked', finish);
        resolve();
      };
      const timer = setTimeout(finish, SEEK_TIMEOUT);
      el.addEventListener('seeked', finish);
      try { el.currentTime = want; }
      catch { finish(); }
    }
  });
}
