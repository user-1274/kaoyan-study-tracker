'use strict';
/* 提示音模块：纯 Web Audio 合成，无需外部音频文件，离线可用、可调节音量与音色 */

window.App = window.App || {};

(function () {
  let ctx = null;
  let failed = false;

  function getCtx() {
    if (failed) return null;
    try {
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) { failed = true; return null; }
        ctx = new AC();
      }
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    } catch (e) {
      failed = true;
      return null;
    }
  }

  function tone(freq, startOffset, duration, peak, wave = 'sine') {
    const ac = getCtx();
    if (!ac) return;
    const t0 = ac.currentTime + startOffset;
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = wave;
    osc.frequency.setValueAtTime(freq, t0);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.001, peak), t0 + 0.018);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start(t0);
    osc.stop(t0 + duration + 0.05);
  }

  function playPreset(type = 'chime', volume = 0.7) {
    const v = Math.max(0, Math.min(1, Number(volume))) * 0.32;
    if (v <= 0) return;
    try {
      getCtx();
      switch (type) {
        case 'bell':
          // 深沉钟声（含泛音）
          [0, 0.95].forEach((off) => {
            tone(523.25, off, 1.9, v, 'sine');
            tone(1046.5, off, 1.1, v * 0.35, 'sine');
            tone(1568, off, 0.7, v * 0.15, 'sine');
          });
          break;
        case 'piano':
          // 柔和钢琴感分解和弦
          tone(523.25, 0, 0.8, v * 0.8, 'triangle');
          tone(659.25, 0.14, 0.8, v * 0.8, 'triangle');
          tone(783.99, 0.28, 1.2, v, 'triangle');
          break;
        case 'beep':
          tone(880, 0, 0.18, v, 'square');
          tone(880, 0.26, 0.22, v, 'square');
          break;
        case 'chime':
        default:
          tone(880, 0, 0.75, v, 'sine');
          tone(1108.73, 0.13, 0.85, v * 0.95, 'sine');
          tone(1318.51, 0.26, 1.1, v, 'sine');
          break;
      }
    } catch (err) {
      console.warn('播放提示音失败：', err);
    }
  }

  function playForReminder(soundType, volume, kind) {
    playPreset(soundType, volume);
    if (kind === 'finish') {
      // 完成提示：温和地再重复一组，明显但不刺耳
      setTimeout(() => playPreset(soundType, volume * 0.85), 1500);
    }
  }

  window.App.sound = { playPreset, playForReminder };
})();
