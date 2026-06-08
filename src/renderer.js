// ============================================================================
// renderer.js — ブートストラップ。各モジュールを DOM に結線し、トップバー /
// トランスポート / キーボードショートカットを Store に接続する。
// ============================================================================
import { Store } from './state.js';
import { initPreview, startPlayback, stopPlayback } from './preview.js';
import { initTimeline } from './timeline.js';
import { initProperties } from './properties.js';
import { runExport } from './export-client.js';

const $ = (s) => document.querySelector(s);

function fmt(sec) {
  sec = Math.max(0, sec || 0);
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.floor((sec - Math.floor(sec)) * 100);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(m)}:${p2(s)}.${p2(cs)}`;
}

function togglePlay() {
  if (Store.playing) stopPlayback();
  else startPlayback();
}

async function importVideo() {
  const file = await window.api.openVideo();
  if (!file) return;
  let meta;
  try {
    meta = await window.api.probe(file);
  } catch (e) {
    console.error(e);
    alert('この動画を読み込めませんでした:\n' + (e && e.message ? e.message : e));
    return;
  }
  Store.addVideoClip({ file, name: file.split('/').pop(), ...meta });
}

function onKey(e) {
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;

  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.code === 'KeyS' || (e.ctrlKey && e.code === 'KeyB')) { e.preventDefault(); Store.splitAtPlayhead(); }
  else if (e.code === 'Delete' || e.code === 'Backspace') { e.preventDefault(); Store.removeSelected(); }
  else if (e.ctrlKey && e.code === 'KeyZ' && !e.shiftKey) { e.preventDefault(); Store.undo(); }
  else if (e.ctrlKey && (e.code === 'KeyY' || (e.shiftKey && e.code === 'KeyZ'))) { e.preventDefault(); Store.redo(); }
  else if (e.code === 'Home') { e.preventDefault(); stopPlayback(); Store.setPlayhead(0); }
  else if (e.code === 'ArrowLeft')  { e.preventDefault(); Store.setPlayhead(Store.playhead - (e.shiftKey ? 1 : 1 / Store.project.fps)); }
  else if (e.code === 'ArrowRight') { e.preventDefault(); Store.setPlayhead(Store.playhead + (e.shiftKey ? 1 : 1 / Store.project.fps)); }
}

async function boot() {
  try {
    Store.fonts = await window.api.listFonts();
  } catch { /* keep defaults */ }
  if (!Array.isArray(Store.fonts) || !Store.fonts.length) Store.fonts = ['Noto Sans CJK JP', 'DejaVu Sans'];

  initPreview($('#preview-canvas'), $('#video-pool'));
  initTimeline($('#timeline-area'));
  initProperties($('#props'));

  $('#btn-import').onclick = importVideo;
  $('#btn-import-2').onclick = importVideo;
  $('#btn-export').onclick = () => runExport();
  $('#btn-undo').onclick = () => Store.undo();
  $('#btn-redo').onclick = () => Store.redo();
  $('#btn-play').onclick = togglePlay;
  $('#btn-skip-start').onclick = () => { stopPlayback(); Store.setPlayhead(0); };

  document.addEventListener('keydown', onKey);

  // 軽量: 再生/スクラブ中のタイムコード更新
  Store.onPlayhead(() => { $('#tc-current').textContent = fmt(Store.playhead); });

  // トップバー / トランスポートの再描画
  Store.subscribe(() => {
    $('#tc-current').textContent = fmt(Store.playhead);
    $('#tc-total').textContent = fmt(Store.project.duration);
    $('#btn-play').classList.toggle('is-playing', Store.playing);

    const hasMedia = Store.project.videoClips.length > 0;
    const empty = $('#stage-empty');
    if (empty) empty.hidden = hasMedia;

    const exportBtn = $('#btn-export');
    if (exportBtn) exportBtn.disabled = !hasMedia;
    $('#btn-undo').disabled = Store._history.length === 0;
    $('#btn-redo').disabled = Store._future.length === 0;
  });

  Store.emit();
  console.log('[kiri] ready');
}

window.addEventListener('error', (e) => console.error('[kiri] window error:', e.message));
window.addEventListener('unhandledrejection', (e) => console.error('[kiri] unhandled rejection:', e.reason));
window.addEventListener('DOMContentLoaded', boot);
