'use strict';

/**
 * PDF 导出服务：使用 Electron 原生 webContents.printToPDF（无需第三方库，中文渲染与分页稳定）
 * BrowserWindowClass 由主进程注入（单元测试可注入 mock 对象测试 HTML 生成与路径写入逻辑）
 */

const fs = require('fs');
const path = require('path');

/**
 * @param {object} note 视频笔记对象（含 note_markdown / segments）
 * @param {string} outPdfPath 目标 .pdf 绝对路径
 * @param {object} deps { BrowserWindowClass, includeTranscript, buildHtmlImpl }
 */
async function exportNoteToPdf(note, outPdfPath, { BrowserWindowClass, includeTranscript = false, buildHtmlImpl } = {}) {
  if (!outPdfPath) throw new Error('未指定 PDF 保存路径');
  fs.mkdirSync(path.dirname(outPdfPath), { recursive: true });

  const html = typeof buildHtmlImpl === 'function'
    ? buildHtmlImpl(note, { includeTranscript })
    : require('./video-notes-service').buildNoteExportHtml(note, { includeTranscript });

  if (!BrowserWindowClass) throw new Error('缺少 BrowserWindowClass（需在 Electron 环境中导出 PDF）');

  const tmpHtml = path.join(path.dirname(outPdfPath), `.pdf-src-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.html`);
  fs.writeFileSync(tmpHtml, html, 'utf8');

  let win = null;
  try {
    win = new BrowserWindowClass({
      show: false,
      width: 960,
      height: 1280,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    await win.loadFile(tmpHtml);
    // 等待字体与排版稳定
    await new Promise((r) => setTimeout(r, 350));
    const pdfBuf = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { marginType: 'custom', top: 0.55, bottom: 0.55, left: 0.6, right: 0.6 },
    });
    if (!pdfBuf || pdfBuf.length < 100 || pdfBuf.slice(0, 5).toString() !== '%PDF-') {
      throw new Error('PDF 引擎生成的文件无效（文件头非 PDF）');
    }
    fs.writeFileSync(outPdfPath, pdfBuf);
    return { ok: true, path: outPdfPath, bytes: pdfBuf.length };
  } finally {
    if (win) {
      try { win.destroy(); } catch (_) {}
    }
    try { if (fs.existsSync(tmpHtml)) fs.unlinkSync(tmpHtml); } catch (_) {}
  }
}

module.exports = { exportNoteToPdf };
