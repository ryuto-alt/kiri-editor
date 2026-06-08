// ============================================================================
// state.js — Kiri の単一状態ストア (pub/sub + undo/redo)
// すべての UI モジュールはこの Store を購読し、Store のメソッドだけを通じて
// プロジェクトを変更する。直接 project を書き換えたら必ず Store.emit() を呼ぶこと。
// ============================================================================

let _seq = 0;
export function uid(prefix = 'id') {
  _seq += 1;
  return `${prefix}_${_seq}_${Math.floor(performance.now())}`;
}

// アニメーションの選択肢 (properties.js のドロップダウンと共有)
export const ANIMATIONS = [
  { value: 'none',       label: 'なし' },
  { value: 'fade',       label: 'フェード' },
  { value: 'slide-up',   label: 'スライドアップ' },
  { value: 'slide-left', label: 'スライドイン (右→左)' },
  { value: 'zoom',       label: 'ズームイン' },
  { value: 'pop',        label: 'ポップ' },
  { value: 'typewriter', label: 'タイプライター' },
];

export const TEXT_BG = [
  { value: 'none', label: 'なし' },
  { value: 'band', label: '帯 (下部バー)' },
  { value: 'box',  label: 'ボックス' },
];

export const Store = {
  project: {
    fps: 30,
    width: 1280,
    height: 720,
    duration: 0,            // 秒。recalcDuration() で算出
    videoClips: [],         // VideoClip[]
    textClips: [],          // TextClip[]
  },

  selection: { type: null, id: null },  // type: 'video' | 'text' | null
  playhead: 0,                          // 秒
  playing: false,
  pxPerSec: 90,                         // タイムライン拡大率
  snap: true,
  fonts: ['Noto Sans CJK JP', 'DejaVu Sans'],   // boot 時に fc-list で上書き

  _subs: new Set(),
  _phSubs: new Set(),
  _history: [],
  _future: [],

  // ---- subscription ------------------------------------------------------
  // subscribe(): 構造変化 (クリップ追加/削除/編集/選択) で全再描画。
  // onPlayhead(): プレイヘッド移動だけの軽量更新 (再生中の毎フレーム用)。
  subscribe(fn) { this._subs.add(fn); return () => this._subs.delete(fn); },
  emit() { for (const fn of this._subs) { try { fn(); } catch (e) { console.error(e); } } },
  onPlayhead(fn) { this._phSubs.add(fn); return () => this._phSubs.delete(fn); },
  notifyPlayhead() { for (const fn of this._phSubs) { try { fn(this.playhead); } catch (e) { console.error(e); } } },

  // ドラッグ/スライダー操作の開始時に呼ぶ。操作前の状態を1回だけ履歴へ積む。
  // 以降の更新は updateClip(..., false) で履歴を積まずに行う → Undo は操作前へ戻る。
  beginInteraction() {
    this._history.push(this._snapshot());
    if (this._history.length > 120) this._history.shift();
    this._future.length = 0;
  },

  // ---- derived helpers ---------------------------------------------------
  videoLen(c) { return c.out - c.in; },
  videoEnd(c) { return c.start + (c.out - c.in); },
  textEnd(c)  { return c.start + c.duration; },

  get selectedClip() {
    const { type, id } = this.selection;
    if (!id) return null;
    const arr = type === 'video' ? this.project.videoClips : this.project.textClips;
    return arr.find((c) => c.id === id) || null;
  },

  videoClipAt(t) {
    return this.project.videoClips.find((c) => t >= c.start && t < this.videoEnd(c)) || null;
  },

  recalcDuration() {
    let d = 0;
    for (const c of this.project.videoClips) d = Math.max(d, this.videoEnd(c));
    for (const c of this.project.textClips)  d = Math.max(d, this.textEnd(c));
    this.project.duration = d;
    if (this.playhead > d) this.playhead = d;
    return d;
  },

  // ---- history -----------------------------------------------------------
  _snapshot() {
    return JSON.parse(JSON.stringify({ project: this.project, selection: this.selection }));
  },
  _restore(s) { this.project = s.project; this.selection = s.selection; },

  mutate(fn, history = true) {
    if (history) {
      this._history.push(this._snapshot());
      if (this._history.length > 120) this._history.shift();
      this._future.length = 0;
    }
    fn();
    this.recalcDuration();
    this.emit();
  },
  undo() {
    if (!this._history.length) return;
    this._future.push(this._snapshot());
    this._restore(this._history.pop());
    this.recalcDuration();
    this.emit();
  },
  redo() {
    if (!this._future.length) return;
    this._history.push(this._snapshot());
    this._restore(this._future.pop());
    this.recalcDuration();
    this.emit();
  },

  // ---- mutations ---------------------------------------------------------
  // meta: { file, name, duration, width, height, hasAudio, fps }
  addVideoClip(meta) {
    this.mutate(() => {
      const start = this.project.videoClips.reduce((m, c) => Math.max(m, this.videoEnd(c)), 0);
      const clip = {
        id: uid('v'),
        file: meta.file,
        name: meta.name || meta.file.split('/').pop(),
        srcDuration: meta.duration || 0,
        in: 0,
        out: meta.duration || 0,
        start,
        fadeIn: 0,
        fadeOut: 0,
        hasAudio: !!meta.hasAudio,
      };
      this.project.videoClips.push(clip);
      if (this.project.videoClips.length === 1 && meta.width) {
        this.project.width = meta.width % 2 ? meta.width - 1 : meta.width;
        this.project.height = meta.height % 2 ? meta.height - 1 : meta.height;
        if (meta.fps && meta.fps > 0) this.project.fps = Math.min(60, Math.round(meta.fps));
      }
      this.selection = { type: 'video', id: clip.id };
    });
  },

  addTextClip() {
    this.mutate(() => {
      const t = this.playhead;
      const clip = {
        id: uid('t'),
        text: '字幕テキスト',
        start: t,
        duration: 3,
        fontFamily: this.fonts.includes('Noto Sans CJK JP') ? 'Noto Sans CJK JP' : this.fonts[0],
        fontSize: Math.round(this.project.height * 0.072),
        color: '#ffffff',
        bold: true,
        x: 0.5,
        y: 0.86,
        align: 'center',
        fadeIn: 0.3,
        fadeOut: 0.3,
        animation: 'fade',
        bg: 'band',
      };
      this.project.textClips.push(clip);
      this.selection = { type: 'text', id: clip.id };
    });
  },

  updateClip(type, id, patch, history = true) {
    this.mutate(() => {
      const arr = type === 'video' ? this.project.videoClips : this.project.textClips;
      const c = arr.find((x) => x.id === id);
      if (c) Object.assign(c, patch);
    }, history);
  },

  removeSelected() {
    const { type, id } = this.selection;
    if (!id) return;
    this.mutate(() => {
      const key = type === 'video' ? 'videoClips' : 'textClips';
      this.project[key] = this.project[key].filter((c) => c.id !== id);
      this.selection = { type: null, id: null };
    });
  },

  select(type, id) {
    this.selection = id ? { type, id } : { type: null, id: null };
    this.emit();   // 選択変更は履歴に積まない
  },

  setPlayhead(t) {
    const d = this.project.duration || 0;
    this.playhead = Math.max(0, d ? Math.min(t, d) : Math.max(0, t));
    this.notifyPlayhead();   // 軽量: 全再描画はしない
  },

  // プレイヘッド位置でクリップを分割 (Filmora の はさみ)。
  // 選択中クリップを優先、無ければプレイヘッド上の動画クリップを分割。
  splitAtPlayhead() {
    const t = this.playhead;
    const EPS = 0.03;
    let target = this.selectedClip ? this.selection : null;
    if (!target) {
      const vc = this.videoClipAt(t);
      if (vc) target = { type: 'video', id: vc.id };
    }
    if (!target) return;

    this.mutate(() => {
      if (target.type === 'video') {
        const c = this.project.videoClips.find((x) => x.id === target.id);
        if (!c) return;
        const cs = c.start, ce = this.videoEnd(c);
        if (t <= cs + EPS || t >= ce - EPS) return;
        const cutSrc = c.in + (t - cs);
        const right = { ...c, id: uid('v'), in: cutSrc, start: t, fadeIn: 0 };
        c.out = cutSrc; c.fadeOut = 0;
        this.project.videoClips.push(right);
        this.selection = { type: 'video', id: right.id };
      } else {
        const c = this.project.textClips.find((x) => x.id === target.id);
        if (!c) return;
        const cs = c.start, ce = this.textEnd(c);
        if (t <= cs + EPS || t >= ce - EPS) return;
        const right = { ...c, id: uid('t'), start: t, duration: ce - t, fadeIn: 0 };
        c.duration = t - cs; c.fadeOut = 0;
        this.project.textClips.push(right);
        this.selection = { type: 'text', id: right.id };
      }
    });
  },

  // 書き出し用プラン (export-client.js → main.js)
  audioPlan() {
    return this.project.videoClips
      .filter((c) => c.hasAudio)
      .map((c) => ({
        file: c.file, in: c.in, out: c.out, start: c.start,
        fadeIn: c.fadeIn, fadeOut: c.fadeOut, hasAudio: true,
      }));
  },
};
