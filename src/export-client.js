// ============================================================================
// export-client.js — 書き出しドライバ + 進捗オーバーレイ (#export-overlay)。
//
// 流れ:
//   1. 動画クリップ0なら何もしない
//   2. 再生停止 → 保存先ダイアログ (無ければ中断)
//   3. 偶数化した解像度 / fps / 総フレーム数を確定
//   4. main へ export-begin
//   5. オーバーレイ表示 (タイトル/バー/ステータス/キャンセル)
//   6. main からの encode 進捗を 65→100% に割り当て
//   7. ensureReady → 各フレームを canvas で描画 → PNG → main へ送る (0→65%)
//   8. export-finish → 成功/キャンセル/エラーを表示
//
// レンダラ側の重い描画ループは数フレームごとに requestAnimationFrame で
// yield して、UI 更新とキャンセルボタンを効かせる。
// ============================================================================
import { Store, uid } from './state.js';
import { renderExportFrame, ensureReady, stopPlayback } from './preview.js';

// フレーム描画段に割り当てる進捗の上限 (encode 段が 65→100% を担当)
const RENDER_SHARE = 0.65;
// 何フレームごとに UI へ yield するか
const YIELD_EVERY = 3;

let running = false;

const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

// ---------------------------------------------------------------------------
// オーバーレイ DOM (毎回作り直してリスナのリークを防ぐ)
// ---------------------------------------------------------------------------
function svgCheck() {
  return (
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor"' +
    ' stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M5 13l4 4 10-10"/></svg>'
  );
}

function buildCard(overlay) {
  overlay.innerHTML = `
    <div class="export-card" role="dialog" aria-modal="true" aria-label="書き出し">
      <div class="export-head">
        <span class="export-check" data-check hidden>${svgCheck()}</span>
        <span class="export-title" data-title>書き出し中</span>
      </div>
      <div class="export-bar" data-bar>
        <div class="export-bar-fill" data-fill></div>
      </div>
      <div class="export-status" data-status>準備中…</div>
      <div class="export-path" data-path hidden></div>
      <div class="export-actions" data-actions>
        <button class="btn btn-danger" data-cancel>キャンセル</button>
      </div>
    </div>`;

  return {
    bar: overlay.querySelector('[data-bar]'),
    fill: overlay.querySelector('[data-fill]'),
    title: overlay.querySelector('[data-title]'),
    status: overlay.querySelector('[data-status]'),
    path: overlay.querySelector('[data-path]'),
    check: overlay.querySelector('[data-check]'),
    actions: overlay.querySelector('[data-actions]'),
    cancelBtn: overlay.querySelector('[data-cancel]'),
  };
}

// ---------------------------------------------------------------------------
// メイン
// ---------------------------------------------------------------------------
export async function runExport() {
  if (running) return;

  // 1) 動画クリップ0なら何もしない
  if (!Store.project.videoClips.length) return;

  // 2) 再生停止 → 保存先
  stopPlayback();
  const out = await window.api.saveDialog('kiri-export.mp4');
  if (!out) return;

  running = true;

  // 3) 出力パラメータ (幅高さは偶数化、x264 の yuv420p 要件)
  const fps = Math.max(1, Math.round(Store.project.fps || 30));
  const evenly = (n) => {
    n = Math.max(2, Math.round(n || 0));
    return n % 2 ? n - 1 : n;
  };
  const W = evenly(Store.project.width);
  const H = evenly(Store.project.height);
  const duration = Math.max(0, Store.project.duration || 0);
  const total = Math.max(1, Math.ceil(duration * fps));

  // 5) オーバーレイ表示
  const overlay = document.getElementById('export-overlay');
  const ui = buildCard(overlay);
  overlay.hidden = false;

  let canceled = false;
  let unsubProgress = null;

  const setProgress = (frac) => {
    const pct = Math.max(0, Math.min(100, frac * 100));
    ui.fill.style.width = pct.toFixed(1) + '%';
  };
  const setStatus = (text) => { ui.status.textContent = text; };

  // キャンセル: 次の反復でループを抜ける / encode 中なら main へ通知
  ui.cancelBtn.addEventListener('click', () => {
    if (canceled) return;
    canceled = true;
    ui.cancelBtn.disabled = true;
    setStatus('キャンセル中…');
  });

  const jobId = uid('job');

  // 後始末: 進捗リスナを必ず外す
  const cleanup = () => {
    if (unsubProgress) { try { unsubProgress(); } catch {} unsubProgress = null; }
    running = false;
  };

  // 成功/失敗の最終表示 (キャンセルボタン → 閉じるボタンへ)
  const finishUI = (kind, message, savedPath) => {
    ui.actions.innerHTML = '';
    const closeBtn = document.createElement('button');
    closeBtn.className = 'btn';
    closeBtn.textContent = '閉じる';
    closeBtn.addEventListener('click', () => { overlay.hidden = true; });
    ui.actions.appendChild(closeBtn);

    if (kind === 'ok') {
      ui.title.textContent = '書き出し完了';
      ui.check.hidden = false;
      ui.bar.classList.remove('is-error');
      ui.status.classList.remove('is-error');
      setProgress(1);
      setStatus('保存しました');
      if (savedPath) { ui.path.hidden = false; ui.path.textContent = savedPath; }
      closeBtn.classList.add('btn-accent');
    } else if (kind === 'canceled') {
      ui.title.textContent = '書き出し';
      ui.check.hidden = true;
      ui.bar.classList.remove('is-error');
      ui.status.classList.remove('is-error');
      setStatus('キャンセルしました');
    } else {
      ui.title.textContent = '書き出しに失敗しました';
      ui.check.hidden = true;
      ui.bar.classList.add('is-error');
      ui.status.classList.add('is-error');
      setStatus(message || 'エラーが発生しました');
    }
  };

  try {
    // 4) main 側へ job 開始
    await window.api.exportBegin(jobId, { width: W, height: H, fps, total });

    // 6) encode 進捗 (65→100%)。audio/done/encode の各段を反映。
    unsubProgress = window.api.onExportProgress((d) => {
      if (!d || d.jobId !== jobId) return;
      if (d.stage === 'audio') {
        setStatus(d.msg || '音声を合成中…');
      } else if (d.stage === 'encode') {
        const enc = duration > 0 ? Math.max(0, Math.min(1, (d.seconds || 0) / duration)) : 1;
        setProgress(RENDER_SHARE + enc * (1 - RENDER_SHARE));
        setStatus(`エンコード中  ${Math.round(enc * 100)}%`);
      } else if (d.stage === 'done') {
        setProgress(1);
        setStatus(d.msg || '完了');
      }
    });

    // 7) プレビューの動画 <video> をシーク可能状態にする
    setStatus('準備中…');
    await ensureReady();

    // 8) フレーム描画ループ (0→65%)
    for (let i = 0; i < total; i++) {
      if (canceled) {
        try { await window.api.exportCancel(jobId); } catch {}
        break;
      }

      const t = i / fps;
      const canvas = await renderExportFrame(t);

      // toBlob がまれにコールバックを発火しない事故に備え、タイムアウト保険つき。
      const blob = await Promise.race([
        new Promise((res) => canvas.toBlob((b) => res(b), 'image/png')),
        new Promise((res) => setTimeout(() => res(null), 4000)),
      ]);
      if (!blob) throw new Error('フレームの生成に失敗しました (toBlob timeout)');
      const buf = await blob.arrayBuffer();
      await window.api.exportFrame(jobId, i, buf);

      // フレーム描画段の進捗
      const frac = ((i + 1) / total) * RENDER_SHARE;
      setProgress(frac);
      setStatus(`フレーム描画中  ${i + 1} / ${total}`);

      // 数フレームごとに UI へ yield (進捗反映・キャンセル受付)
      if ((i % YIELD_EVERY) === 0) await nextFrame();
    }

    // 9) 最終合成 (音声 + エンコード)
    if (canceled) {
      // すでに exportCancel 済み。finish を呼んでクリーンに後始末させる。
      await window.api.exportFinish(jobId, {
        outputPath: out, fps, audioPlan: Store.audioPlan(), width: W, height: H,
      }).catch(() => {});
      finishUI('canceled');
    } else {
      setStatus('最終処理中…');
      const res = await window.api.exportFinish(jobId, {
        outputPath: out, fps, audioPlan: Store.audioPlan(), width: W, height: H,
      });

      // 10) 結果表示
      if (res && res.ok) {
        finishUI('ok', null, res.outputPath || out);
      } else if (res && res.canceled) {
        finishUI('canceled');
      } else {
        finishUI('error', (res && res.error) || '不明なエラー');
      }
    }
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (canceled || msg === 'canceled') finishUI('canceled');
    else finishUI('error', msg);
  } finally {
    cleanup();
  }
}
