// ============================================================================
// timeline.js — Kiri のタイムライン (Filmora風カット編集 UX)
// 本アプリの主役。#timeline-area の中に全要素を生成し、Store を購読して
// クリップ/ルーラー/プレイヘッドを描画する。ドラッグ系はすべて Pointer Events。
//   - 連続編集: beginInteraction() → updateClip(type,id,patch,false) → up で解放
//   - スクラブ: stopPlayback() → Store.setPlayhead(秒)
//   - プレイヘッド移動: onPlayhead で left だけ更新 (全再描画しない)
// ============================================================================
import { Store } from './state.js';
import { stopPlayback } from './preview.js';

const GUTTER_W = 48;     // 左固定ガター幅 (.tl-gutter)
const RULER_H = 26;      // ルーラー高さ (ガター上部の空白もこの高さ)
const SNAP_PX = 8;       // スナップ吸着しきい値 (px)
const MIN_VIDEO = 0.1;   // 動画クリップ最小長 (秒)
const MIN_TEXT = 0.2;    // テキストクリップ最小長 (秒)
const MAX_FADE = 2;      // フェード上限 (秒)
const TAIL_PAD = 6;      // コンテンツ右端の余白 (秒)

const SVG_NS = 'http://www.w3.org/2000/svg';

// ---- helpers ---------------------------------------------------------------
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function fmtTC(sec) {
  sec = Math.max(0, sec || 0);
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(m)}:${p2(s)}`;
}

function svg(paths, w = 14, h = 14) {
  const el = document.createElementNS(SVG_NS, 'svg');
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('width', String(w));
  el.setAttribute('height', String(h));
  el.setAttribute('fill', 'none');
  el.setAttribute('stroke', 'currentColor');
  el.setAttribute('stroke-width', '2');
  el.setAttribute('stroke-linecap', 'round');
  el.setAttribute('stroke-linejoin', 'round');
  el.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    el.appendChild(p);
  }
  return el;
}

const ICON_SCISSOR = ['M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M20 4 8.12 15.88', 'M14.47 14.48 20 20', 'M8.12 8.12 12 12'];
const ICON_TRASH  = ['M3 6h18', 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2', 'M19 6v14a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6', 'M10 11v6', 'M14 11v6'];
const ICON_TEXT   = ['M4 7V5h16v2', 'M9 19h6', 'M12 5v14'];
const ICON_FILM   = ['M4 4h16v16H4z', 'M8 4v16', 'M16 4v16', 'M4 9h4', 'M16 9h4', 'M4 15h4', 'M16 15h4'];

// ルーラー目盛間隔: ズーム (pxPerSec) に応じ最小ラベル間隔 ~64px を満たす段を選ぶ
function rulerStep(pxPerSec) {
  const steps = [0.5, 1, 2, 5, 10, 30, 60];
  const minPx = 64;
  for (const s of steps) if (s * pxPerSec >= minPx) return s;
  return steps[steps.length - 1];
}

// ============================================================================
export function initTimeline(rootEl) {
  if (!rootEl) return;
  rootEl.classList.add('tl-root');
  rootEl.innerHTML = '';

  // ---- structure ----------------------------------------------------------
  const toolbar = el('div', 'tl-toolbar');

  const leftGroup = el('div', 'tl-tool-group');
  const btnAddText = toolBtn('btn-add-text', '＋ テキスト', ICON_TEXT);
  const btnSplit = toolBtn('btn-split', '分割', ICON_SCISSOR);
  const btnDelete = toolBtn('btn-delete', '削除', ICON_TRASH);
  leftGroup.append(btnAddText, btnSplit, btnDelete);

  const rightGroup = el('div', 'tl-tool-group');

  // snap toggle (.switch 構造)
  const snapLabel = el('label', 'tl-snap switch');
  const chkSnap = document.createElement('input');
  chkSnap.type = 'checkbox';
  chkSnap.id = 'chk-snap';
  chkSnap.checked = !!Store.snap;
  const snapTrack = el('span', 'track');
  const snapText = el('span', 'tl-snap-text');
  snapText.textContent = '吸着';
  snapLabel.append(chkSnap, snapTrack, snapText);

  // zoom group
  const zoomGroup = el('div', 'tl-zoom');
  const zoomOut = miniBtn('zoom-out', '−', '縮小');
  const zoomRange = document.createElement('input');
  zoomRange.type = 'range';
  zoomRange.id = 'zoom';
  zoomRange.min = '24';
  zoomRange.max = '260';
  zoomRange.step = '1';
  zoomRange.value = String(clamp(Store.pxPerSec, 24, 260));
  zoomRange.setAttribute('aria-label', 'タイムライン拡大率');
  const zoomIn = miniBtn('zoom-in', '＋', '拡大');
  zoomGroup.append(zoomOut, zoomRange, zoomIn);

  rightGroup.append(snapLabel, zoomGroup);
  toolbar.append(leftGroup, rightGroup);

  // body
  const body = el('div', 'tl-body');

  // 左固定ガター
  const gutter = el('div', 'tl-gutter');
  const gutterTop = el('div', 'tl-gutter-top');
  gutterTop.style.height = RULER_H + 'px';
  const headVideo = el('div', 'tl-track-head');
  headVideo.textContent = 'V1';
  const headText = el('div', 'tl-track-head');
  headText.textContent = 'T1';
  gutter.append(gutterTop, headVideo, headText);

  // スクロールするコンテンツ
  const scroll = el('div', 'tl-scroll');
  scroll.id = 'tl-scroll';
  const content = el('div', 'tl-content');

  const ruler = el('div', 'tl-ruler');
  ruler.id = 'tl-ruler';

  const tracks = el('div', 'tl-tracks');
  const trackVideo = el('div', 'tl-track');
  trackVideo.dataset.track = 'video';
  const laneVideo = el('div', 'tl-lane');
  laneVideo.id = 'lane-video';
  trackVideo.appendChild(laneVideo);

  const trackText = el('div', 'tl-track');
  trackText.dataset.track = 'text';
  const laneText = el('div', 'tl-lane');
  laneText.id = 'lane-text';
  trackText.appendChild(laneText);

  tracks.append(trackVideo, trackText);

  const playhead = el('div', 'tl-playhead');
  playhead.id = 'tl-playhead';
  const playheadHead = el('div', 'tl-playhead-head');
  const playheadLine = el('div', 'tl-playhead-line');
  playhead.append(playheadHead, playheadLine);

  content.append(ruler, tracks, playhead);
  scroll.appendChild(content);
  body.append(gutter, scroll);

  rootEl.append(toolbar, body);

  // ---- geometry -----------------------------------------------------------
  function pps() { return Store.pxPerSec || 90; }

  function contentWidthSec() {
    const dur = Store.project.duration || 0;
    // 可視領域より広く + 末尾余白を確保 (空き領域でもスクラブできる)
    const visSec = (scroll.clientWidth || 600) / pps();
    return Math.max(dur + TAIL_PAD, visSec, 1);
  }

  function pxToSec(clientX) {
    const rect = content.getBoundingClientRect();
    return Math.max(0, (clientX - rect.left) / pps());
  }

  // 端候補 (スナップ用): 0 / プレイヘッド / 他クリップの両端
  function snapTargets(excludeId) {
    const t = [0, Store.playhead];
    for (const c of Store.project.videoClips) {
      if (c.id === excludeId) continue;
      t.push(c.start, Store.videoEnd(c));
    }
    for (const c of Store.project.textClips) {
      if (c.id === excludeId) continue;
      t.push(c.start, Store.textEnd(c));
    }
    return t;
  }

  function applySnap(sec, excludeId) {
    if (!Store.snap) return sec;
    const thr = SNAP_PX / pps();
    let best = sec, bestD = thr;
    for (const target of snapTargets(excludeId)) {
      const d = Math.abs(sec - target);
      if (d < bestD) { bestD = d; best = target; }
    }
    return best;
  }

  // ---- ruler --------------------------------------------------------------
  function renderRuler() {
    ruler.innerHTML = '';
    const step = rulerStep(pps());
    const totalSec = contentWidthSec();
    const widthPx = totalSec * pps();
    content.style.width = widthPx + 'px';
    ruler.style.width = widthPx + 'px';

    for (let s = 0; s <= totalSec + 1e-6; s += step) {
      const x = s * pps();
      const tick = el('div', 'tl-tick');
      tick.style.left = x + 'px';
      const lab = el('span', 'tl-tick-label mono');
      lab.textContent = fmtTC(s);
      tick.appendChild(lab);
      ruler.appendChild(tick);
      // 中間の細目盛 (半分)
      const half = s + step / 2;
      if (half < totalSec) {
        const sub = el('div', 'tl-tick tl-tick-sub');
        sub.style.left = (half * pps()) + 'px';
        ruler.appendChild(sub);
      }
    }
  }

  // ---- clips --------------------------------------------------------------
  function renderClips() {
    laneVideo.innerHTML = '';
    laneText.innerHTML = '';
    const p = pps();

    for (const c of Store.project.videoClips) {
      const len = Store.videoLen(c);
      if (len <= 0) continue;
      const node = buildClip('video', c, c.start * p, len * p, c.name || (c.file || '').split('/').pop() || '動画');
      laneVideo.appendChild(node);
    }
    for (const c of Store.project.textClips) {
      if (c.duration <= 0) continue;
      const label = (c.text || '').split('\n')[0] || 'テキスト';
      const node = buildClip('text', c, c.start * p, c.duration * p, label);
      laneText.appendChild(node);
    }
  }

  function buildClip(type, c, leftPx, widthPx, labelText) {
    const p = pps();
    const node = el('div', `tl-clip tl-clip-${type}`);
    node.style.left = leftPx + 'px';
    node.style.width = Math.max(2, widthPx) + 'px';
    node.dataset.id = c.id;
    node.dataset.type = type;
    if (Store.selection.id === c.id && Store.selection.type === type) node.classList.add('is-selected');

    // 内容: アイコン + ラベル
    const inner = el('div', 'tl-clip-inner');
    if (type === 'video') {
      const ic = svg(ICON_FILM, 13, 13);
      ic.classList.add('tl-clip-icon');
      inner.appendChild(ic);
    }
    const label = el('div', 'tl-clip-label');
    label.textContent = labelText;
    inner.appendChild(label);
    node.appendChild(inner);

    // フェード可視化 (三角)
    const len = type === 'video' ? Store.videoLen(c) : c.duration;
    const fIn = el('div', 'tl-fade tl-fade-in');
    fIn.style.width = clamp((c.fadeIn || 0) * p, 0, widthPx) + 'px';
    const fOut = el('div', 'tl-fade tl-fade-out');
    fOut.style.width = clamp((c.fadeOut || 0) * p, 0, widthPx) + 'px';
    node.append(fIn, fOut);

    // フェードハンドル (掴み代)
    const fInH = el('div', 'tl-fade-handle tl-fade-handle-in');
    fInH.title = 'フェードイン';
    const fOutH = el('div', 'tl-fade-handle tl-fade-handle-out');
    fOutH.title = 'フェードアウト';
    node.append(fInH, fOutH);

    // トリムハンドル
    const trimL = el('div', 'tl-trim tl-trim-left');
    const trimR = el('div', 'tl-trim tl-trim-right');
    node.append(trimL, trimR);

    // --- 結線 ---
    node.addEventListener('pointerdown', (e) => onClipBodyDown(e, type, c.id, node));
    trimL.addEventListener('pointerdown', (e) => onTrimDown(e, type, c.id, 'left', node));
    trimR.addEventListener('pointerdown', (e) => onTrimDown(e, type, c.id, 'right', node));
    fInH.addEventListener('pointerdown', (e) => onFadeDown(e, type, c.id, 'in', node));
    fOutH.addEventListener('pointerdown', (e) => onFadeDown(e, type, c.id, 'out', node));

    return node;
  }

  // 現在のクリップ参照を取得 (ライブ参照)
  function getClip(type, id) {
    const arr = type === 'video' ? Store.project.videoClips : Store.project.textClips;
    return arr.find((x) => x.id === id) || null;
  }

  // ---- drag: clip body (move) --------------------------------------------
  function onClipBodyDown(e, type, id, node) {
    if (e.button !== 0) return;
    e.stopPropagation();
    const c = getClip(type, id);
    if (!c) return;

    Store.select(type, id);

    const p = pps();
    const startX = e.clientX;
    const origStart = c.start;
    const len = type === 'video' ? Store.videoLen(c) : c.duration;
    let began = false;
    let moved = false;

    const move = (ev) => {
      const dx = ev.clientX - startX;
      if (!moved && Math.abs(dx) < 3) return;
      if (!moved) { moved = true; node.classList.add('is-dragging'); }
      if (!began) { Store.beginInteraction(); began = true; }
      let ns = origStart + dx / p;
      ns = Math.max(0, ns);
      // 端 (start と end) の両方でスナップを試す
      const snappedStart = applySnap(ns, id);
      const snappedEnd = applySnap(ns + len, id) - len;
      if (Store.snap) {
        const dS = Math.abs(snappedStart - ns), dE = Math.abs(snappedEnd - ns);
        ns = dS <= dE ? snappedStart : snappedEnd;
      }
      ns = Math.max(0, ns);
      Store.updateClip(type, id, { start: ns }, false);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      node.classList.remove('is-dragging');
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  // ---- drag: trim ---------------------------------------------------------
  function onTrimDown(e, type, id, side, node) {
    if (e.button !== 0) return;
    e.stopPropagation();
    const c = getClip(type, id);
    if (!c) return;
    Store.select(type, id);

    const p = pps();
    const startX = e.clientX;
    let began = false;

    // 操作前のスナップショット値
    const o = { start: c.start, in: c.in, out: c.out, duration: c.duration };

    const move = (ev) => {
      if (!began) { Store.beginInteraction(); began = true; node.classList.add('is-trimming'); }
      const dSec = (ev.clientX - startX) / p;

      if (type === 'video') {
        if (side === 'left') {
          // ヘッドトリム: start と in を同じ delta で動かし、右端 (start + out - in) を固定。
          // 制約を delta の範囲に一本化し、二重クランプによる不整合を避ける。
          let delta = dSec;
          if (Store.snap) {
            const snapped = applySnap(o.start + delta, id);
            delta = snapped - o.start;
          }
          const lo = Math.max(-o.in, -o.start);   // in>=0 かつ start>=0
          const hi = o.out - MIN_VIDEO - o.in;     // 長さ>=MIN_VIDEO
          delta = clamp(delta, lo, Math.max(lo, hi));
          Store.updateClip(type, id, { in: o.in + delta, start: o.start + delta }, false);
        } else {
          // out を動かす。out<=srcDuration, 最小長維持
          let newOut = o.out + dSec;
          const srcDur = c.srcDuration || o.out;
          if (Store.snap) {
            const endSec = o.start + (newOut - o.in);
            const sn = applySnap(endSec, id);
            newOut += (sn - endSec);
          }
          newOut = clamp(newOut, o.in + MIN_VIDEO, srcDur);
          Store.updateClip(type, id, { out: newOut }, false);
        }
      } else {
        // text
        if (side === 'left') {
          // start を動かし duration を逆に増減。start>=0, duration>=MIN_TEXT
          let newStart = o.start + dSec;
          if (Store.snap) newStart = applySnap(newStart, id);
          const maxStart = o.start + o.duration - MIN_TEXT;
          newStart = clamp(newStart, 0, maxStart);
          const newDur = o.duration - (newStart - o.start);
          Store.updateClip(type, id, { start: newStart, duration: Math.max(MIN_TEXT, newDur) }, false);
        } else {
          // duration を動かす (>=MIN_TEXT)
          let newDur = o.duration + dSec;
          if (Store.snap) {
            const endSec = o.start + newDur;
            const sn = applySnap(endSec, id);
            newDur += (sn - endSec);
          }
          newDur = Math.max(MIN_TEXT, newDur);
          Store.updateClip(type, id, { duration: newDur }, false);
        }
      }
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      node.classList.remove('is-trimming');
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  // ---- drag: fade ---------------------------------------------------------
  function onFadeDown(e, type, id, which, node) {
    if (e.button !== 0) return;
    e.stopPropagation();
    const c = getClip(type, id);
    if (!c) return;
    Store.select(type, id);

    const p = pps();
    const len = type === 'video' ? Store.videoLen(c) : c.duration;
    const maxFade = Math.min(MAX_FADE, len / 2);
    const rect = node.getBoundingClientRect();
    let began = false;

    const move = (ev) => {
      if (!began) { Store.beginInteraction(); began = true; node.classList.add('is-fading'); }
      let val;
      if (which === 'in') {
        val = (ev.clientX - rect.left) / p;
      } else {
        val = (rect.right - ev.clientX) / p;
      }
      val = clamp(val, 0, maxFade);
      Store.updateClip(type, id, which === 'in' ? { fadeIn: val } : { fadeOut: val }, false);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      node.classList.remove('is-fading');
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  // ---- scrub (ruler / empty lane / playhead head) -------------------------
  function beginScrub(e) {
    if (e.button !== 0) return;
    stopPlayback();
    const set = (clientX) => Store.setPlayhead(applyScrubSnap(pxToSec(clientX)));
    set(e.clientX);
    const move = (ev) => set(ev.clientX);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('tl-scrubbing');
    };
    document.body.classList.add('tl-scrubbing');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  // スクラブ時はクリップ端 / 0 へ軽く吸着 (プレイヘッド自身は除外)
  function applyScrubSnap(sec) {
    if (!Store.snap) return sec;
    const thr = SNAP_PX / pps();
    let best = sec, bestD = thr;
    const targets = [0];
    for (const c of Store.project.videoClips) targets.push(c.start, Store.videoEnd(c));
    for (const c of Store.project.textClips) targets.push(c.start, Store.textEnd(c));
    for (const target of targets) {
      const d = Math.abs(sec - target);
      if (d < bestD) { bestD = d; best = target; }
    }
    return best;
  }

  ruler.addEventListener('pointerdown', beginScrub);
  // 空きレーンクリックでスクラブ (クリップ上は stopPropagation 済み)
  laneVideo.addEventListener('pointerdown', (e) => { if (e.target === laneVideo) beginScrub(e); });
  laneText.addEventListener('pointerdown', (e) => { if (e.target === laneText) beginScrub(e); });
  playheadHead.addEventListener('pointerdown', (e) => { e.stopPropagation(); beginScrub(e); });

  // ---- playhead position --------------------------------------------------
  function positionPlayhead() {
    const x = (Store.playhead || 0) * pps();
    playhead.style.transform = `translateX(${x}px)`;
    keepPlayheadVisible(x);
  }

  function keepPlayheadVisible(x) {
    const viewLeft = scroll.scrollLeft;
    const viewRight = viewLeft + scroll.clientWidth - GUTTER_W;
    const margin = 40;
    if (x < viewLeft + margin) {
      scroll.scrollLeft = Math.max(0, x - margin);
    } else if (x > viewRight - margin) {
      scroll.scrollLeft = x - scroll.clientWidth + GUTTER_W + margin;
    }
  }

  // ---- toolbar wiring -----------------------------------------------------
  btnAddText.addEventListener('click', () => Store.addTextClip());
  btnSplit.addEventListener('click', () => Store.splitAtPlayhead());
  btnDelete.addEventListener('click', () => Store.removeSelected());

  chkSnap.addEventListener('change', () => { Store.snap = chkSnap.checked; });

  function setZoom(v) {
    const nv = clamp(Math.round(v), 24, 260);
    Store.pxPerSec = nv;
    zoomRange.value = String(nv);
    renderAll();
  }
  zoomRange.addEventListener('input', () => setZoom(Number(zoomRange.value)));
  zoomOut.addEventListener('click', () => setZoom(Store.pxPerSec - 16));
  zoomIn.addEventListener('click', () => setZoom(Store.pxPerSec + 16));

  // Ctrl+wheel でズーム / 通常ホイールは横スクロール (縦ホイールを横へ)
  scroll.addEventListener('wheel', (e) => {
    if (e.ctrlKey) {
      e.preventDefault();
      setZoom(Store.pxPerSec + (e.deltaY < 0 ? 12 : -12));
    } else if (e.deltaX === 0 && e.shiftKey) {
      scroll.scrollLeft += e.deltaY;
    }
  }, { passive: false });

  // ---- render -------------------------------------------------------------
  function renderAll() {
    chkSnap.checked = !!Store.snap;
    if (zoomRange.value !== String(Store.pxPerSec)) zoomRange.value = String(clamp(Store.pxPerSec, 24, 260));
    renderRuler();
    renderClips();
    positionPlayhead();
    btnSplit.disabled = !canSplit();
    btnDelete.disabled = !Store.selection.id;
  }

  function canSplit() {
    const t = Store.playhead;
    const EPS = 0.03;
    const sel = Store.selectedClip;
    if (sel) {
      const cs = sel.start;
      const ce = Store.selection.type === 'video' ? Store.videoEnd(sel) : Store.textEnd(sel);
      return t > cs + EPS && t < ce - EPS;
    }
    return !!Store.videoClipAt(t);
  }

  // 購読: 構造変化で全再描画
  Store.subscribe(renderAll);
  // 軽量: プレイヘッドのみ
  Store.onPlayhead(() => {
    positionPlayhead();
    btnSplit.disabled = !canSplit();
  });

  // 横幅再計算 (パネルサイズ変化)。参照を rootEl に保持し、再初期化時は前回を破棄。
  if (typeof ResizeObserver !== 'undefined') {
    if (rootEl._resizeObs) { try { rootEl._resizeObs.disconnect(); } catch { /* noop */ } }
    const ro = new ResizeObserver(() => { renderRuler(); positionPlayhead(); });
    rootEl._resizeObs = ro;
    ro.observe(scroll);
  }

  renderAll();
}

// ---- tiny DOM helpers ------------------------------------------------------
function el(tag, cls) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  return n;
}

function toolBtn(id, label, iconPaths) {
  const b = el('button', 'tl-btn');
  b.id = id;
  b.type = 'button';
  if (iconPaths) b.appendChild(svg(iconPaths, 15, 15));
  const span = document.createElement('span');
  span.textContent = label;
  b.appendChild(span);
  return b;
}

function miniBtn(id, glyph, title) {
  const b = el('button', 'tl-btn-mini');
  b.id = id;
  b.type = 'button';
  b.textContent = glyph;
  b.title = title;
  b.setAttribute('aria-label', title);
  return b;
}
