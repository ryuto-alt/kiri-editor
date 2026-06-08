// ============================================================================
// anim.js — フェード/アニメーションの「時刻 t → 見た目」純関数。
// プレビュー (preview.js) と書き出し (同じ canvas を再利用) の両方がこれを使う
// ので、プレビューと書き出し結果が常に一致する。dx/dy は canvas 幅/高さに対する
// 正規化オフセット。preview 側で px に変換する。
// ============================================================================

export const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const easeOutCubic = (p) => 1 - Math.pow(1 - p, 3);
const easeOutBack  = (p) => {
  const c1 = 1.70158, c3 = c1 + 1;
  return 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2);
};

// 動画クリップの t における不透明度 (フェードイン/アウト)。範囲外は 0。
export function videoAlphaAt(clip, t) {
  const len = clip.out - clip.in;
  const s = clip.start, e = clip.start + len;
  if (t < s - 1e-6 || t > e + 1e-6) return 0;
  let a = 1;
  if (clip.fadeIn  > 0) a = Math.min(a, (t - s) / clip.fadeIn);
  if (clip.fadeOut > 0) a = Math.min(a, (e - t) / clip.fadeOut);
  return clamp01(a);
}

// t における、このクリップのソース動画の再生位置 (秒)。
export function srcTimeFor(clip, t) {
  return clip.in + (t - clip.start);
}

// テキストクリップの t における状態。
//   visible : 表示するか
//   alpha   : 不透明度 (フェード込み)
//   dx, dy  : 位置オフセット (canvas 幅/高さに対する比率)
//   scale   : 拡大率
//   reveal  : 0..1 (タイプライターで表示する文字割合)
export function textStateAt(clip, t) {
  const s = clip.start, e = clip.start + clip.duration;
  if (t < s - 1e-6 || t > e + 1e-6) {
    return { visible: false, alpha: 0, dx: 0, dy: 0, scale: 1, reveal: 1 };
  }
  const local = t - s, dur = clip.duration;

  let alpha = 1;
  if (clip.fadeIn  > 0) alpha = Math.min(alpha, local / clip.fadeIn);
  if (clip.fadeOut > 0) alpha = Math.min(alpha, (e - t) / clip.fadeOut);
  alpha = clamp01(alpha);

  const intro = Math.min(0.6, dur * 0.5);
  const p  = intro > 0 ? clamp01(local / intro) : 1;
  const eo = easeOutCubic(p);

  let dx = 0, dy = 0, scale = 1, reveal = 1;
  switch (clip.animation) {
    case 'slide-up':   dy = (1 - eo) * 0.14; break;          // 下から上へ
    case 'slide-left': dx = (1 - eo) * 0.20; break;          // 右から左へ
    case 'zoom':       scale = 0.72 + 0.28 * eo; break;
    case 'pop':        scale = p < 1 ? easeOutBack(p) : 1; break;
    case 'typewriter': reveal = clamp01(local / Math.max(1e-4, dur * 0.6)); break;
    case 'fade':
    case 'none':
    default: break;                                          // alpha が担当
  }
  return { visible: true, alpha, dx, dy, scale, reveal };
}
