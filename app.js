(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  const A4_WIDTH_PX = 210 * 96 / 25.4;
  const A4_HEIGHT_PX = 297 * 96 / 25.4;
  const PDF_CSS_SCALE = 96 / 72;
  // Celulares têm pouca memória: o canvas de cada página fica menor (e as
  // páginas longe da tela são liberadas, ver releaseFarPage).
  const COARSE_POINTER = Boolean(window.matchMedia?.('(pointer: coarse)').matches);
  const LOW_MEMORY = (COARSE_POINTER && Math.min(screen.width || 0, screen.height || 0) < 900) || (navigator.deviceMemory > 0 && navigator.deviceMemory <= 2);
  const MAX_CANVAS_PIXELS = (LOW_MEMORY ? 4 : 16) * 1024 * 1024;
  // Distância (px da tela) em que as páginas são desenhadas antes de aparecer,
  // e a partir da qual devolvem a memória.
  const RENDER_MARGIN = LOW_MEMORY ? 800 : 1300;
  const RELEASE_MARGIN = LOW_MEMORY ? 1800 : 7000;
  const ZOOM_MIN = 0.25;
  const ZOOM_MAX = 2.2;
  // Mesma largura do @media de celular no styles.css.
  const compactQuery = window.matchMedia?.('(max-width: 820px)') || { matches: false };
  const DB_NAME = 'natural-pdf-studio';
  const DB_STORE = 'sessions';
  const DB_KEY = 'current';

  const marginPresets = {
    normal: { top: mm(25.4), right: mm(25.4), bottom: mm(25.4), left: mm(25.4) },
    abnt: { top: mm(30), right: mm(20), bottom: mm(20), left: mm(30) },
    compact: { top: mm(15), right: mm(15), bottom: mm(15), left: mm(15) },
    wide: { top: mm(32), right: mm(32), bottom: mm(32), left: mm(32) }
  };

  const dom = {
    app: $('#app'),
    workspace: $('#workspace'),
    pagesHost: $('#pagesHost'),
    pageList: $('#pageList'),
    pageCountLabel: $('#pageCountLabel'),
    documentSubtitle: $('#documentSubtitle'),
    emptyState: $('#emptyState'),
    restoreSessionBox: $('#restoreSessionBox'),
    progressOverlay: $('#progressOverlay'),
    progressTitle: $('#progressTitle'),
    progressText: $('#progressText'),
    progressBar: $('#progressBar'),
    toast: $('#toast'),
    pdfFileInput: $('#pdfFileInput'),
    projectFileInput: $('#projectFileInput'),
    imageFileInput: $('#imageFileInput'),
    newDocumentDialog: $('#newDocumentDialog'),
    confirmDialog: $('#confirmDialog'),
    confirmTitle: $('#confirmTitle'),
    confirmMessage: $('#confirmMessage'),
    confirmOkBtn: $('#confirmOkBtn'),
    pageFloatToolbar: $('#pageFloatToolbar'),
    formatBar: $('#formatBar'),
    documentTitle: $('#documentTitle')
  };

  let state = createEmptyState();
  let pdfDocument = null;
  let pdfBuffer = null;
  let pageRenderObserver = null;
  let currentPageObserver = null;
  let selectedElementId = null;
  let activeFlowEditor = null;
  let savedRange = null;
  let saveTimer = null;
  let toastTimer = null;
  const historyStack = [];
  const HISTORY_LIMIT = 40;
  const HISTORY_MAX_SNAPSHOT = 20 * 1024 * 1024;
  let imageInsertTargetPageId = null;
  let pointerOperation = null;
  let isExporting = false;
  const renderPromises = new Map();
  let exportPixelRatio = 1;
  let pdfRerenderTimer = null;
  const textModels = new WeakMap(); // pdfDocument → Map(página original → linhas e parágrafos detectados)
  const sourceCanvases = new WeakMap(); // .paper → desenho original do PDF.js, antes do reflow
  const pendingReflow = new Set(); // elementos ainda sendo medidos na conversão
  const continuationWarned = new Set();
  let reflowObserver = null;
  let farPageObserver = null;
  let lastTouchTap = null; // último toque na página: âncora do zoom de leitura
  let lastTouchTime = 0;
  let multiTouch = false; // gesto com dois dedos em andamento: não é um toque no texto
  let pinchScale = 1; // escala extra da prévia da pinça (só durante o gesto)

  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
  }

  function mm(value) {
    return value * 96 / 25.4;
  }

  function createEmptyState() {
    return {
      version: 1,
      title: '',
      sourceType: null,
      fileName: '',
      mode: 'edit',
      zoom: 1,
      zoomFit: false,
      currentPageId: null,
      nextZ: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      pages: []
    };
  }

  function uid(prefix = 'id') {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function deepClone(value) {
    return window.structuredClone ? structuredClone(value) : JSON.parse(JSON.stringify(value));
  }

  function cleanFileName(value, fallback = 'documento') {
    return String(value || fallback)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || fallback;
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function sanitizeUserHtml(html) {
    const template = document.createElement('template');
    template.innerHTML = html || '';
    template.content.querySelectorAll('script, iframe, object, embed, link, meta, base').forEach(node => node.remove());
    template.content.querySelectorAll('*').forEach(node => {
      [...node.attributes].forEach(attr => {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim().toLowerCase();
        if (name.startsWith('on') || value.startsWith('javascript:')) node.removeAttribute(attr.name);
      });
    });
    return template.innerHTML;
  }

  function showToast(message, duration = 2200) {
    clearTimeout(toastTimer);
    dom.toast.textContent = message;
    dom.toast.classList.add('show');
    toastTimer = setTimeout(() => dom.toast.classList.remove('show'), duration);
  }

  function setProgress(title, text = '', percent = 0) {
    dom.progressTitle.textContent = title;
    dom.progressText.textContent = text;
    dom.progressBar.style.width = `${clamp(percent, 0, 100)}%`;
    dom.progressOverlay.classList.remove('hidden');
  }

  function updateProgress(text, percent) {
    dom.progressText.textContent = text;
    dom.progressBar.style.width = `${clamp(percent, 0, 100)}%`;
  }

  function hideProgress() {
    dom.progressOverlay.classList.add('hidden');
    dom.progressBar.style.width = '0%';
  }

  function downloadBlob(blob, filename) {
    const anchor = document.createElement('a');
    const url = URL.createObjectURL(blob);
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function readFileAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('Falha ao ler arquivo.'));
      reader.readAsDataURL(file);
    });
  }

  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  function base64ToArrayBuffer(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  }

  function getPage(pageId = state.currentPageId) {
    return state.pages.find(page => page.id === pageId) || null;
  }

  function getCurrentPageIndex() {
    return Math.max(0, state.pages.findIndex(page => page.id === state.currentPageId));
  }

  function getElement(elementId = selectedElementId) {
    for (const page of state.pages) {
      const element = page.elements?.find(item => item.id === elementId);
      if (element) return { page, element };
    }
    return null;
  }

  function createBlankPage(options = {}) {
    return {
      id: uid('page'),
      type: 'blank',
      width: A4_WIDTH_PX,
      height: A4_HEIGHT_PX,
      marginPreset: options.marginPreset || 'normal',
      lineHeight: Number(options.lineHeight || 1.5),
      html: options.html || '',
      elements: options.elements || [],
      thumb: null
    };
  }

  function serializeState() {
    const output = deepClone(state);
    output.pages.forEach(page => delete page.thumb);
    output.updatedAt = new Date().toISOString();
    return output;
  }

  function pushHistory() {
    try {
      const snapshot = JSON.stringify(serializeState());
      if (snapshot.length > HISTORY_MAX_SNAPSHOT) return;
      historyStack.push(snapshot);
      if (historyStack.length > HISTORY_LIMIT) historyStack.shift();
    } catch (error) {
      console.warn('Não foi possível registrar o histórico.', error);
    }
  }

  function undoLastAction() {
    if (!historyStack.length) {
      showToast('Nada para desfazer.');
      return;
    }
    try {
      const restored = JSON.parse(historyStack.pop());
      restored.pages.forEach(page => {
        page.elements ||= [];
        page.thumb = null;
      });
      state = restored;
      renderDocument({ scrollToCurrent: false });
      scheduleSessionSave();
      showToast('Ação desfeita.');
    } catch (error) {
      console.error(error);
    }
  }

  async function askConfirm(title, message, okLabel = 'Continuar') {
    dom.confirmTitle.textContent = title;
    dom.confirmMessage.textContent = message;
    dom.confirmOkBtn.textContent = okLabel;
    dom.confirmDialog.showModal();
    return new Promise(resolve => {
      const handler = () => {
        dom.confirmDialog.removeEventListener('close', handler);
        resolve(dom.confirmDialog.returnValue === 'default');
      };
      dom.confirmDialog.addEventListener('close', handler);
    });
  }

  async function confirmDocumentReplacement() {
    if (!state.pages.length) return true;
    return askConfirm(
      'Substituir documento atual?',
      'O editor trabalha com um documento por vez. Salve o projeto atual antes de continuar, caso queira preservá-lo.',
      'Substituir'
    );
  }

  function applyAppDocumentState() {
    const hasDocument = state.pages.length > 0;
    dom.app.classList.toggle('no-document', !hasDocument);
    dom.app.classList.toggle('has-document', hasDocument);
    document.body.classList.toggle('has-document', hasDocument);
    if (!hasDocument) setPagesDrawer(false);
    dom.documentTitle.textContent = hasDocument ? (state.title || state.fileName || 'Documento') : 'Natural PDF Studio';
    dom.documentSubtitle.textContent = hasDocument ? `${state.pages.length} página${state.pages.length === 1 ? '' : 's'} · clique no texto para editar` : 'editor de PDF no navegador';
    dom.pageCountLabel.textContent = String(state.pages.length);
    setMode('edit', false);
  }

  // Não há mais modos: o texto da página é selecionável e um clique o edita.
  function setMode(mode, save = true) {
    state.mode = 'edit';
    document.body.classList.add('edit-mode');
    document.body.classList.remove('read-mode');
    $$('.flow-editor').forEach(editor => { editor.contentEditable = 'true'; });
    $$('.editor-element[data-type="text"] .element-body').forEach(editor => { editor.contentEditable = 'true'; });
    if (save) scheduleSessionSave();
  }


  // mode: 'fit' (ajustado à largura da tela, refeito ao girar o aparelho),
  // 'manual' (escolhido pela pessoa) ou nada (mantém o que estava).
  function setZoom(value, mode) {
    state.zoom = clamp(Number(value) || 1, ZOOM_MIN, ZOOM_MAX);
    if (mode) state.zoomFit = mode === 'fit';
    $('#zoomLabel').textContent = `${Math.round(state.zoom * 100)}%`;
    dom.pagesHost.style.setProperty('--zoom', String(state.zoom));
    $$('.page-shell').forEach(shell => {
      const page = getPage(shell.dataset.pageId);
      if (!page) return;
      shell.style.width = `${page.width * state.zoom}px`;
      shell.style.height = `${page.height * state.zoom}px`;
      const paper = $('.paper', shell);
      paper.style.transform = `scale(${state.zoom})`;
    });
    schedulePdfRerender();
    scheduleSessionSave();
  }

  // Zoom em que a página mais larga ocupa a largura da área de trabalho.
  function fitWidthZoom(pages = state.pages) {
    const widest = Math.max(1, ...pages.map(page => Number(page.width) || 0));
    const style = getComputedStyle(dom.pagesHost);
    const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const available = Math.max(120, (dom.workspace.clientWidth || window.innerWidth) - padding);
    // No celular não amplia além de 100% só para encher a tela.
    return clamp(available / widest, ZOOM_MIN, compactQuery.matches ? 1 : 1.5);
  }

  // Ao abrir um documento no celular, a página cabe inteira na largura da tela.
  function adaptZoomToScreen(target) {
    if (!compactQuery.matches || !target?.pages?.length) return;
    const fit = fitWidthZoom(target.pages);
    if (target.zoomFit || (Number(target.zoom) || 1) > fit + 0.001) {
      target.zoom = fit;
      target.zoomFit = true;
    }
  }

  // Ponto do documento sob (x, y), guardado como fração da página: depois de
  // mudar o zoom, a rolagem é ajustada para ele continuar no mesmo lugar da tela.
  function zoomAnchorAt(x, y) {
    let best = null;
    let bestDistance = Infinity;
    for (const shell of $$('.page-shell', dom.pagesHost)) {
      const rect = shell.getBoundingClientRect();
      const distance = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
      if (distance < bestDistance) {
        best = { shell, rect };
        bestDistance = distance;
        if (!distance) break;
      }
    }
    if (!best || !best.rect.width || !best.rect.height) return null;
    return { pageId: best.shell.dataset.pageId, fx: (x - best.rect.left) / best.rect.width, fy: (y - best.rect.top) / best.rect.height };
  }

  // Pixels da tela por pixel da página, contando a prévia da pinça em andamento.
  // Toda medida feita com getBoundingClientRect passa por aqui.
  function viewScale() {
    return (state.zoom || 1) * pinchScale;
  }

  function restoreZoomAnchor(anchor, x, y) {
    const shell = anchor && $(`#shell-${CSS.escape(anchor.pageId)}`);
    if (!shell) return;
    const rect = shell.getBoundingClientRect();
    dom.workspace.scrollLeft += rect.left + anchor.fx * rect.width - x;
    dom.workspace.scrollTop += rect.top + anchor.fy * rect.height - y;
  }

  // Zoom mantendo parado o ponto (x, y) da tela (por padrão, o centro da área de trabalho).
  function zoomAround(value, mode, x, y) {
    const view = dom.workspace.getBoundingClientRect();
    const px = x ?? view.left + view.width / 2;
    const py = y ?? view.top + view.height / 2;
    const anchor = zoomAnchorAt(px, py);
    setZoom(value, mode);
    restoreZoomAnchor(anchor, px, py);
  }

  function renderDocument(options = {}) {
    disconnectObservers();
    flowTouched.clear();
    flowViews.clear();
    hideFormatBar();
    dom.pagesHost.innerHTML = '';
    dom.pageList.innerHTML = '';
    selectedElementId = null;
    activeFlowEditor = null;

    state.pages.forEach((page, index) => {
      const shell = createPageShell(page, index);
      dom.pagesHost.append(shell);
      dom.pageList.append(createPageThumb(page, index));
    });

    applyAppDocumentState();
    setZoom(state.zoom || 1);
    setupObservers();
    updatePageSelectionUI();
    updateSelectionInspector();

    if (state.currentPageId && options.scrollToCurrent !== false) {
      requestAnimationFrame(() => scrollToPage(state.currentPageId, false));
    }
    if (pdfDocument && state.pages.some(page => pageHasReflow(page) || page.type === 'continuation')) scheduleFlowLayout();
  }

  // Projetos e sessões salvos pela versão anterior: blocos de um parágrafo só.
  function normalizeLoadedState(loaded) {
    loaded.mode = 'edit';
    loaded.pages.forEach(page => {
      page.elements ||= [];
      page.thumb = null;
      page.elements.forEach(element => {
        const flow = element.reflow;
        if (!flow || flow.paras) return;
        flow.paras = [{ box: flow.box, lines: flow.lines || 1 }];
        flow.embedded = !(flow.x0 <= 0.5 && flow.x1 >= page.width - 0.5);
        delete flow.pushed;
        delete flow.margin;
      });
      if (page.type === 'pdf' && page.originalHeightPt) page.height = page.originalHeightPt * PDF_CSS_SCALE;
    });
    adaptZoomToScreen(loaded);
    return loaded;
  }

  function createPageShell(page, index) {
    const shell = document.createElement('section');
    shell.className = 'page-shell';
    shell.id = `shell-${page.id}`;
    shell.dataset.pageId = page.id;
    shell.style.width = `${page.width * state.zoom}px`;
    shell.style.height = `${page.height * state.zoom}px`;

    const paper = document.createElement('article');
    paper.className = 'paper';
    paper.id = `paper-${page.id}`;
    paper.dataset.pageId = page.id;
    paper.style.width = `${page.width}px`;
    paper.style.height = `${page.height}px`;
    paper.style.transform = `scale(${state.zoom})`;

    if (page.type === 'pdf' || page.type === 'continuation') {
      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-canvas';
      canvas.setAttribute('aria-label', `Página ${index + 1} do PDF`);
      const textLayer = document.createElement('div');
      textLayer.className = 'text-layer';
      const overlay = document.createElement('div');
      overlay.className = 'overlay-layer';
      paper.append(canvas, textLayer, overlay);
      paper.dataset.rendered = '0';
    } else {
      const base = document.createElement('div');
      base.className = 'blank-page-base';
      const guide = document.createElement('div');
      guide.className = 'margin-guide';
      const editor = document.createElement('div');
      editor.className = 'flow-editor';
      editor.contentEditable = state.mode === 'edit' ? 'true' : 'false';
      editor.spellcheck = true;
      editor.innerHTML = sanitizeUserHtml(page.html || '');
      applyBlankPageLayout(page, editor, guide);
      editor.addEventListener('focus', () => {
        activeFlowEditor = editor;
        setCurrentPage(page.id, false);
        clearSelection();
      });
      editor.addEventListener('click', () => {
        activeFlowEditor = editor;
        setCurrentPage(page.id, false);
      });
      editor.addEventListener('input', () => {
        page.html = sanitizeUserHtml(editor.innerHTML);
        checkBlankPageOverflow(page, editor, paper);
        scheduleSessionSave();
      });
      editor.addEventListener('paste', event => handlePlainPaste(event, editor));

      const overlay = document.createElement('div');
      overlay.className = 'overlay-layer';
      paper.append(base, guide, editor, overlay);
      requestAnimationFrame(() => checkBlankPageOverflow(page, editor, paper));
    }

    const overlay = $('.overlay-layer', paper);
    (page.elements || []).forEach(element => overlay.append(renderElement(page, element)));

    paper.addEventListener('pointerdown', event => {
      if (event.target === paper || event.target.classList.contains('overlay-layer') || event.target.classList.contains('pdf-canvas') || event.target.classList.contains('text-layer') || event.target.classList.contains('blank-page-base')) {
        const deselect = () => {
          setCurrentPage(page.id, false);
          clearSelection();
        };
        // No toque, só um toque de verdade tira a seleção: rolar a página, não.
        if (event.pointerType === 'touch') onTouchTap(event, deselect);
        else deselect();
      }
    });

    const pageTag = document.createElement('div');
    pageTag.className = 'page-number-tag';
    pageTag.textContent = `Página ${index + 1}`;

    shell.append(paper, pageTag);
    return shell;
  }

  function applyBlankPageLayout(page, editor, guide) {
    const margins = marginPresets[page.marginPreset] || marginPresets.normal;
    editor.style.left = `${margins.left}px`;
    editor.style.top = `${margins.top}px`;
    editor.style.width = `${page.width - margins.left - margins.right}px`;
    editor.style.height = `${page.height - margins.top - margins.bottom}px`;
    editor.style.lineHeight = String(page.lineHeight || 1.5);

    if (guide) {
      guide.style.left = `${margins.left}px`;
      guide.style.top = `${margins.top}px`;
      guide.style.width = `${page.width - margins.left - margins.right}px`;
      guide.style.height = `${page.height - margins.top - margins.bottom}px`;
    }
  }

  function checkBlankPageOverflow(page, editor, paper) {
    const overflowing = editor.scrollHeight > editor.clientHeight + 2;
    paper.classList.toggle('overflow-warning', overflowing);
  }

  function handlePlainPaste(event, editor) {
    const html = event.clipboardData?.getData('text/html');
    if (!html) return;
    event.preventDefault();
    editor.focus();
    document.execCommand('insertHTML', false, sanitizeUserHtml(html));
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function createPageThumb(page, index) {
    const button = document.createElement('button');
    button.className = 'page-thumb';
    button.dataset.pageId = page.id;
    button.type = 'button';

    const preview = document.createElement('span');
    preview.className = `thumb-preview ${page.type === 'blank' ? 'blank' : ''}`;
    if (page.thumb) {
      const image = new Image();
      image.src = page.thumb;
      image.alt = '';
      preview.append(image);
    }

    const meta = document.createElement('span');
    meta.className = 'thumb-meta';
    meta.innerHTML = `<strong>Página ${index + 1}</strong><small>${escapeHtml(pageLabel(page))}</small>`;
    button.append(preview, meta);
    button.addEventListener('click', () => {
      scrollToPage(page.id);
      setPagesDrawer(false);
    });
    return button;
  }

  function setupObservers() {
    pageRenderObserver = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        if (!entry.isIntersecting || isExporting) return;
        const pageId = entry.target.dataset.pageId;
        const page = getPage(pageId);
        if (page?.type === 'pdf') ensurePdfPageRendered(pageId).catch(error => console.error(error));
        if (page?.type === 'continuation') ensurePdfPageRendered(page.parentId).catch(error => console.error(error));
      });
    }, { root: dom.workspace, rootMargin: `${RENDER_MARGIN}px 0px`, threshold: 0.01 });

    currentPageObserver = new IntersectionObserver(entries => {
      const visible = entries
        .filter(entry => entry.isIntersecting)
        .sort((a, b) => b.intersectionRatio - a.intersectionRatio);
      if (visible[0]) setCurrentPage(visible[0].target.dataset.pageId, false);
    }, { root: dom.workspace, rootMargin: '-34% 0px -50% 0px', threshold: [0.01, 0.2, 0.5, 0.8] });

    // Páginas muito longe da tela devolvem a memória do canvas (são desenhadas
    // de novo quando voltarem a aparecer). No celular isso evita a aba fechar.
    farPageObserver = new IntersectionObserver(entries => {
      entries.forEach(entry => { if (!entry.isIntersecting) releaseFarPage(entry.target.dataset.pageId); });
    }, { root: dom.workspace, rootMargin: `${RELEASE_MARGIN}px 0px` });

    $$('.page-shell').forEach(shell => {
      pageRenderObserver.observe(shell);
      currentPageObserver.observe(shell);
      farPageObserver.observe(shell);
    });
  }

  // Só páginas sem nenhuma edição: as editadas guardam a composição do reflow.
  function releaseFarPage(pageId) {
    const page = getPage(pageId);
    if (!page || page.type !== 'pdf' || isExporting || renderPromises.has(pageId) || pageId === state.currentPageId) return;
    if (flowTouched.has(pageId) || pageHasReflow(page) || continuationOf(page)) return;
    releasePdfPageRender(pageId);
  }

  function disconnectObservers() {
    pageRenderObserver?.disconnect();
    currentPageObserver?.disconnect();
    farPageObserver?.disconnect();
    pageRenderObserver = null;
    currentPageObserver = null;
    farPageObserver = null;
    reflowObserver?.disconnect();
  }

  // Pixels do canvas por pixel CSS da página. A página é ampliada com
  // transform: scale(zoom), então o canvas precisa acompanhar o zoom e a
  // densidade da tela para não ser esticado (e ficar borrado).
  function pdfPixelRatio(pageState) {
    const dpr = window.devicePixelRatio || 1;
    const wanted = isExporting ? Math.max(dpr, exportPixelRatio) : dpr * (state.zoom || 1);
    const area = Math.max(1, pageState.width * pageState.height);
    return Math.max(1, Math.min(wanted, Math.sqrt(MAX_CANVAS_PIXELS / area)));
  }

  function needsPdfRender(pageState, paper) {
    if (paper.dataset.rendered !== '1') return true;
    const current = Number(paper.dataset.pixelRatio) || 0;
    const target = pdfPixelRatio(pageState);
    return Math.abs(current - target) > target * 0.05;
  }

  async function ensurePdfPageRendered(pageId) {
    const pageState = getPage(pageId);
    const paper = $(`#paper-${CSS.escape(pageId)}`);
    if (!pageState || pageState.type !== 'pdf' || !paper) return;
    if (renderPromises.has(pageId)) {
      await renderPromises.get(pageId);
      return ensurePdfPageRendered(pageId);
    }
    if (!needsPdfRender(pageState, paper)) return;
    if (!pdfDocument) throw new Error('Documento PDF não carregado.');

    const promise = (async () => {
      paper.dataset.rendering = '1';
      try {
        const firstRender = paper.dataset.rendered !== '1';
        const sourcePage = await pdfDocument.getPage(pageState.sourcePageNumber);
        const viewport = sourcePage.getViewport({ scale: PDF_CSS_SCALE });
        const outputScale = pdfPixelRatio(pageState);
        const oldCanvas = $('.pdf-canvas', paper);
        // Desenha fora da tela e só troca no fim, para a página não piscar em branco ao mudar o zoom.
        const canvas = document.createElement('canvas');
        canvas.className = 'pdf-canvas';
        canvas.setAttribute('aria-label', oldCanvas?.getAttribute('aria-label') || '');
        canvas.width = Math.floor(viewport.width * outputScale);
        canvas.height = Math.floor(viewport.height * outputScale);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        const context = canvas.getContext('2d', { alpha: false });
        const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null;

        await sourcePage.render({ canvasContext: context, viewport, transform, background: 'rgb(255,255,255)' }).promise;
        // O modelo de texto vem antes da composição: o corte para a continuação e o rodapé dependem dele.
        const textContent = firstRender || !getTextModel(pageState) ? await sourcePage.getTextContent() : null;
        if (textContent && !getTextModel(pageState)) {
          if (!textModels.has(pdfDocument)) textModels.set(pdfDocument, new Map());
          textModels.get(pdfDocument).set(pageState.sourcePageNumber, buildTextModel(viewport, textContent, sourcePage));
        }
        // O desenho do PDF.js fica guardado como fonte; páginas com edições (ou
        // afetadas por elas) mostram a composição feita pela paginação.
        sourceCanvases.set(paper, canvas);
        paper.dataset.pixelRatio = String(outputScale);
        if (firstRender) renderTextLayer(pageState, paper, viewport, textContent);
        paper.dataset.rendered = '1';
        if (flowTouched.has(pageId) || pageHasReflow(pageState) || continuationOf(pageState)) {
          if (oldCanvas && !oldCanvas.width) presentPdfCanvas(paper, canvas, oldCanvas, canvas.getAttribute('aria-label'));
          scheduleFlowLayout();
        } else {
          presentPdfCanvas(paper, canvas, oldCanvas, canvas.getAttribute('aria-label'));
          if (firstRender) createThumbnailFromCanvas(pageState, canvas);
        }
      } finally {
        delete paper.dataset.rendering;
        renderPromises.delete(pageId);
      }
    })();

    renderPromises.set(pageId, promise);
    return promise;
  }

  function schedulePdfRerender() {
    clearTimeout(pdfRerenderTimer);
    pdfRerenderTimer = setTimeout(() => rerenderNearbyPdfPages().catch(console.error), 180);
  }

  // Páginas longe da área visível são redesenhadas pelo observer quando voltarem a aparecer.
  async function rerenderNearbyPdfPages() {
    if (isExporting || !pdfDocument) return;
    const view = dom.workspace.getBoundingClientRect();
    const nearby = $$('.page-shell').filter(shell => {
      const rect = shell.getBoundingClientRect();
      return rect.bottom > view.top - RENDER_MARGIN && rect.top < view.bottom + RENDER_MARGIN;
    });
    for (const shell of nearby) {
      if (isExporting) return;
      const pageId = shell.dataset.pageId;
      if (getPage(pageId)?.type !== 'pdf') continue;
      await ensurePdfPageRendered(pageId).catch(console.error);
    }
  }

  function renderTextLayer(pageState, paper, viewport, textContent) {
    const layer = $('.text-layer', paper);
    layer.innerHTML = '';
    const styles = textContent.styles || {};

    textContent.items.forEach((item, itemIndex) => {
      if (!item.str) return;
      const span = document.createElement('span');
      const tx = window.pdfjsLib.Util.transform(viewport.transform, item.transform);
      const style = styles[item.fontName] || {};
      let angle = Math.atan2(tx[1], tx[0]);
      if (style.vertical) angle += Math.PI / 2;
      const fontHeight = Math.hypot(tx[2], tx[3]);
      let fontAscent = fontHeight;
      if (style.ascent) fontAscent = style.ascent * fontHeight;
      else if (style.descent) fontAscent = (1 + style.descent) * fontHeight;

      span.textContent = item.str;
      span.dataset.itemIndex = String(itemIndex);
      span.style.left = `${tx[4]}px`;
      span.style.top = `${tx[5] - fontAscent}px`;
      span.style.fontSize = `${fontHeight}px`;
      span.style.fontFamily = style.fontFamily || 'sans-serif';
      layer.append(span);

      const targetWidth = item.width * viewport.scale;
      const measuredWidth = (span.getBoundingClientRect().width / viewScale()) || 1;
      const scaleX = targetWidth > 0 ? targetWidth / measuredWidth : 1;
      span.style.transform = `rotate(${angle}rad) scaleX(${scaleX})`;
      span.dataset.fontSize = String(fontHeight);
      span.dataset.angle = String(angle);
      span.dataset.rawText = item.str;
      span.dataset.baseLeft = String(tx[4]);
      span.dataset.baseTop = String(tx[5] - fontAscent);
      span.dataset.baseline = String(tx[5]);

      if (isTextItemConverted(pageState, itemIndex)) span.classList.add('converted');
    });
    paper._spans = [...layer.children];
  }


  /* ── Edição do texto do PDF ──────────────────────────────────
   * Um clique no texto transforma o bloco inteiro (os parágrafos seguidos da
   * mesma coluna) numa caixa editável com a mesma aparência, e o texto original
   * some da imagem. element.y e element.reflow ficam nas coordenadas da página
   * original; a posição na tela vem da paginação (layoutFlow), que leva o que
   * passa do fim da folha para a página seguinte e puxa linhas de volta quando
   * sobra espaço, mantendo cabeçalho e rodapé de cada página no lugar.
   */

  function isTextItemConverted(page, index) {
    return (page.elements || []).some(element =>
      String(element.sourceTextItem) === String(index) || element.reflow?.items?.includes(index));
  }

  function pageHasReflow(page) {
    return (page.elements || []).some(element => element.reflow) || Boolean(page.covers?.length);
  }

  function getTextModel(page) {
    return textModels.get(pdfDocument)?.get(page.sourcePageNumber) || null;
  }

  function pageBaseHeight(page) {
    return page.originalHeightPt ? page.originalHeightPt * PDF_CSS_SCALE : page.height;
  }

  const KNOWN_FONT_STACKS = [
    [/^notoserifdisplay/, '"Noto Serif Display", "Noto Serif"', 'serif'],
    [/^notoserif/, '"Noto Serif"', 'serif'],
    [/^notosans/, '"Noto Sans"', 'sans-serif'],
    [/^inter/, 'Inter', 'sans-serif'],
    [/^dejavusansmono/, '"DejaVu Sans Mono", "Courier New"', 'monospace'],
    [/^dejavusans/, '"DejaVu Sans"', 'sans-serif'],
    [/^dejavuserif/, '"DejaVu Serif"', 'serif'],
    [/^(arial|helvetica|liberationsans|arimo|nimbussans)/, 'Arial, Helvetica, "Liberation Sans", Arimo', 'sans-serif'],
    [/^(timesnewroman|times|liberationserif|tinos|nimbusroman)/, '"Times New Roman", Times, "Liberation Serif", Tinos', 'serif'],
    [/^(couriernew|courier|liberationmono|cousine|nimbusmono)/, '"Courier New", Courier, "Liberation Mono", Cousine', 'monospace'],
    [/^calibri/, 'Calibri, Carlito', 'sans-serif'],
    [/^cambria/, 'Cambria, Caladea', 'serif'],
    [/^georgia/, 'Georgia', 'serif'],
    [/^verdana/, 'Verdana', 'sans-serif'],
    [/^(segoeui|segoe)/, '"Segoe UI"', 'sans-serif']
  ];

  function fontWeightFromName(name) {
    if (/thin|hairline/i.test(name)) return 100;
    if (/extra-?light|ultra-?light/i.test(name)) return 200;
    if (/light/i.test(name)) return 300;
    if (/medium/i.test(name)) return 500;
    if (/semi-?bold|demi/i.test(name)) return 600;
    if (/extra-?bold|ultra-?bold/i.test(name)) return 800;
    if (/black|heavy/i.test(name)) return 900;
    if (/bold/i.test(name)) return 700;
    return 400;
  }

  function describePdfFont(sourcePage, fontName, style) {
    let name = '';
    try { name = sourcePage?.commonObjs.get(fontName)?.name || ''; } catch (error) { name = ''; }
    const clean = name.replace(/^[A-Z]{6}\+/, '');
    const weight = fontWeightFromName(clean);
    const italic = /italic|oblique|kursiv/i.test(clean);
    const baseName = clean.split(/[-,]/)[0].replace(/(PS)?MT$/, '').replace(/[^A-Za-z0-9]/g, '');
    const lower = baseName.toLowerCase();
    const known = KNOWN_FONT_STACKS.find(([pattern]) => pattern.test(lower));
    let generic = /mono|courier|consol/i.test(clean) ? 'monospace'
      : /sans/i.test(clean) ? 'sans-serif'
      : /serif|times|roman|georgia|garamond|cambria|book|minion|palatino|baskerville|caslon|bodoni/i.test(clean) ? 'serif'
      : (style.fontFamily === 'serif' || style.fontFamily === 'monospace' ? style.fontFamily : 'sans-serif');
    let stack;
    if (known) {
      stack = known[1];
      generic = known[2];
    } else if (baseName) {
      const spaced = baseName.replace(/([a-z])([A-Z])/g, '$1 $2');
      stack = spaced === baseName ? `"${baseName}"` : `"${spaced}", "${baseName}"`;
    } else {
      stack = generic === 'serif' ? 'Georgia, "Times New Roman"' : generic === 'monospace' ? '"Courier New"' : 'Arial';
    }
    const css = `${stack}, ${generic}`;
    return { css, weight, bold: weight >= 600, italic, key: `${css}|${weight}|${italic}` };
  }

  // Agrupa os trechos do PDF.js em linhas (mesma linha de base) e as linhas em
  // segmentos separados por vãos largos (colunas, células de tabela).
  function buildTextModel(viewport, textContent, sourcePage) {
    const styles = textContent.styles || {};
    const fonts = new Map();
    const items = [];
    textContent.items.forEach((item, index) => {
      if (!item.str) return;
      const tx = window.pdfjsLib.Util.transform(viewport.transform, item.transform);
      const fs = Math.hypot(tx[2], tx[3]);
      if (!fs || Math.abs(tx[1]) > 0.01 * fs || Math.abs(tx[2]) > 0.01 * fs) return;
      const style = styles[item.fontName] || {};
      if (!fonts.has(item.fontName)) fonts.set(item.fontName, describePdfFont(sourcePage, item.fontName, style));
      const ascent = clamp(style.ascent ? style.ascent : style.descent ? 1 + style.descent : 0.8, 0.6, 1.1) * fs;
      const descent = clamp(style.descent ? -style.descent : 0.2, 0.1, 0.4) * fs;
      items.push({
        index, str: item.str, blank: !item.str.trim(), fs, font: fonts.get(item.fontName),
        x: tx[4], right: tx[4] + item.width * viewport.scale, baseline: tx[5], top: tx[5] - ascent, bottom: tx[5] + descent
      });
    });

    const rows = [];
    const findRow = item => {
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        if (row.baseline < item.baseline - 3 * item.fs) break;
        if (Math.abs(row.baseline - item.baseline) <= 0.45 * Math.max(row.fs, item.fs)) return row;
      }
      return null;
    };
    items.filter(item => !item.blank).sort((a, b) => a.baseline - b.baseline || a.x - b.x).forEach(item => {
      const row = findRow(item);
      if (row) {
        row.items.push(item);
        if (item.fs > row.fs) { row.fs = item.fs; row.baseline = item.baseline; }
      } else {
        rows.push({ baseline: item.baseline, fs: item.fs, items: [item] });
        rows.sort((a, b) => a.baseline - b.baseline);
      }
    });
    items.filter(item => item.blank).forEach(item => findRow(item)?.items.push(item));

    const segments = [];
    rows.forEach(row => {
      row.items.sort((a, b) => a.x - b.x);
      let current = null;
      row.items.forEach(item => {
        // Vãos medidos só entre trechos visíveis: há PDFs com "espaços" largos atravessando células.
        if (current && !item.blank && item.x - current.reach > 0.9 * Math.max(row.fs, item.fs)) current = null;
        if (!current) {
          current = { items: [], reach: -Infinity };
          segments.push(current);
        }
        current.items.push(item);
        if (!item.blank) current.reach = Math.max(current.reach, item.right);
      });
    });

    const segOfItem = new Map();
    const result = [];
    segments.forEach(segment => {
      const solid = segment.items.filter(item => !item.blank);
      if (!solid.length) return;
      const main = solid.reduce((best, item) => (item.str.length * item.fs > best.str.length * best.fs ? item : best), solid[0]);
      const sizes = new Map();
      solid.forEach(item => {
        const key = Math.round(item.fs * 10) / 10;
        sizes.set(key, (sizes.get(key) || 0) + item.str.length);
      });
      const fs = [...sizes.entries()].sort((a, b) => b[1] - a[1])[0][0];
      const seg = {
        id: result.length,
        items: segment.items,
        fs,
        baseline: main.baseline,
        left: Math.min(...solid.map(item => item.x)),
        right: Math.max(...solid.map(item => item.right)),
        top: Math.min(...solid.map(item => item.top)),
        bottom: Math.max(...solid.map(item => item.bottom)),
        text: segment.items.map(item => item.str).join('')
      };
      segment.items.forEach(item => segOfItem.set(item.index, seg));
      result.push(seg);
    });
    return {
      segments: result,
      segOfItem,
      minLeft: result.length ? Math.min(...result.map(seg => seg.left)) : 72
    };
  }

  // Texto com letras espaçadas ("P A R T E"): fica como imagem, não vira bloco editável.
  function isLetterSpaced(seg) {
    const tokens = seg.text.trim().split(/ +/);
    return tokens.length >= 4 && tokens.filter(token => token.length === 1).length >= tokens.length * 0.6;
  }

  const measureContext = document.createElement('canvas').getContext('2d');
  function textWidth(text, fs, font) {
    measureContext.font = `${font.italic ? 'italic ' : ''}${font.weight || 400} ${fs}px ${font.css}`;
    return measureContext.measureText(text).width;
  }

  // Escala entre a largura medida no navegador e a do PDF para um trecho.
  function itemScale(item) {
    const measured = textWidth(item.str, item.fs, item.font);
    return measured > 0 ? (item.right - item.x) / measured : 1;
  }

  // Largura da primeira palavra de uma linha (as palavras podem vir partidas em vários trechos).
  function segmentFirstWordWidth(seg) {
    let width = 0;
    let prev = null;
    for (const item of seg.items) {
      if (item.blank) {
        if (prev) break;
        continue;
      }
      if (prev && item.x - prev.right > 0.15 * item.fs) break;
      const text = prev ? item.str : item.str.trimStart();
      const cut = text.search(/\s/);
      if (cut >= 0) {
        width += textWidth(text.slice(0, cut), item.fs, item.font) * itemScale(item);
        break;
      }
      width += item.right - item.x;
      prev = item;
    }
    return width;
  }

  function segmentSpaceWidth(seg) {
    const item = seg.items.find(part => !part.blank);
    return item ? textWidth(' ', item.fs, item.font) * itemScale(item) : seg.fs * 0.28;
  }

  function sameTextSize(a, b) {
    return Math.abs(a - b) <= Math.max(0.6, 0.08 * Math.max(a, b));
  }

  function estimateColumnRight(model, bodyLeft, fs, lines) {
    const linesRight = Math.max(...lines.map(line => line.right));
    let right = linesRight;
    // Linhas que começam no mesmo x (a coluna ou a célula) indicam até onde o texto vai.
    model.segments.forEach(seg => {
      if (Math.abs(seg.left - bodyLeft) <= 0.6 * fs) right = Math.max(right, seg.right);
    });
    // Linha isolada (título, item de lista): usa o texto vizinho que passa por baixo/cima dela.
    if (right === linesRight && lines.length === 1) {
      const line = lines[0];
      model.segments.forEach(seg => {
        if (seg !== line && Math.abs(seg.baseline - line.baseline) <= 10 * fs && seg.left <= bodyLeft + 1 && seg.right > right) right = seg.right;
      });
    }
    // Não invade o que estiver à direita nas mesmas linhas (outra coluna ou célula).
    lines.forEach(line => model.segments.forEach(seg => {
      if (seg !== line && Math.abs(seg.baseline - line.baseline) <= 0.5 * fs && seg.left >= line.right - 0.5) {
        right = Math.min(right, seg.left - 0.4 * fs);
      }
    }));
    return Math.max(right, linesRight);
  }

  // A linha de baixo continua o parágrafo se a sua primeira palavra não teria
  // cabido no fim da linha de cima, ou se a linha de cima termina no meio da frase.
  function linesContinue(upper, lower, colRight) {
    const fs = upper.fs;
    const upperText = upper.text.trimEnd();
    if (/[-‐]$/.test(upperText)) return true;
    const remaining = colRight - upper.right;
    if (segmentFirstWordWidth(lower) + segmentSpaceWidth(upper) > remaining - 0.05 * fs) return true;
    return /[,a-zà-ÿ]$/.test(upperText);
  }

  function neighborLine(model, cur, direction, bodyLeft, colRight) {
    const fs = cur.fs;
    let best = null;
    model.segments.forEach(seg => {
      const dy = (seg.baseline - cur.baseline) * direction;
      if (seg === cur || dy < 0.5 * fs || dy > 2.2 * fs || !sameTextSize(seg.fs, fs)) return;
      if (seg.right <= bodyLeft - 4 * fs || seg.left >= colRight) return;
      if (!best) { best = seg; return; }
      const bestDy = (best.baseline - cur.baseline) * direction;
      if (dy < bestDy - 0.3 * fs || (Math.abs(dy - bestDy) <= 0.3 * fs && Math.abs(seg.left - bodyLeft) < Math.abs(best.left - bodyLeft))) best = seg;
    });
    return best;
  }

  function detectParagraph(model, startSeg) {
    const fs = startSeg.fs;
    const lines = [startSeg];
    let bodyLeft = startSeg.left;
    let pitch = null;
    let firstLineFound = false;

    let cur = startSeg;
    while (lines.length < 400) {
      const colRight = estimateColumnRight(model, bodyLeft, fs, lines);
      const next = neighborLine(model, cur, 1, bodyLeft, colRight);
      if (!next) break;
      const dy = next.baseline - cur.baseline;
      if (dy < 0.9 * fs || dy > 2 * fs || (pitch && Math.abs(dy - pitch) > 0.2 * pitch)) break;
      let aligned = Math.abs(next.left - bodyLeft) <= 0.6 * fs;
      let newBodyLeft = bodyLeft;
      // A linha clicada pode ser a primeira, com recuo ou marcador (as demais começam noutro x).
      if (!aligned && lines.length === 1 && Math.abs(next.left - cur.left) <= 4 * fs) {
        aligned = true;
        newBodyLeft = next.left;
      }
      if (!aligned || !linesContinue(cur, next, estimateColumnRight(model, newBodyLeft, fs, [...lines, next]))) break;
      if (newBodyLeft !== bodyLeft) firstLineFound = true;
      bodyLeft = newBodyLeft;
      pitch ||= dy;
      lines.push(next);
      cur = next;
    }

    cur = lines[0];
    while (!firstLineFound && lines.length < 400) {
      const colRight = estimateColumnRight(model, bodyLeft, fs, lines);
      const prev = neighborLine(model, cur, -1, bodyLeft, colRight);
      if (!prev) break;
      const dy = cur.baseline - prev.baseline;
      if (dy < 0.9 * fs || dy > 2 * fs || (pitch && Math.abs(dy - pitch) > 0.2 * pitch)) break;
      const aligned = Math.abs(prev.left - bodyLeft) <= 0.6 * fs;
      const isFirstLine = !aligned && Math.abs(prev.left - bodyLeft) <= 4 * fs;
      if (!(aligned || isFirstLine) || !linesContinue(prev, cur, colRight)) break;
      pitch ||= dy;
      lines.unshift(prev);
      cur = prev;
      if (isFirstLine) break;
    }

    const colRight = estimateColumnRight(model, bodyLeft, fs, lines);
    return {
      lines,
      fs,
      bodyLeft,
      firstLeft: lines[0].left,
      colRight,
      pitch: pitch || typicalLinePitch(model, startSeg),
      left: Math.min(...lines.map(line => line.left)),
      right: Math.max(...lines.map(line => line.right)),
      top: Math.min(...lines.map(line => line.top)),
      bottom: Math.max(...lines.map(line => line.bottom))
    };
  }

  function typicalLinePitch(model, seg) {
    let best = Infinity;
    model.segments.forEach(other => {
      const dy = Math.abs(other.baseline - seg.baseline);
      if (other !== seg && sameTextSize(other.fs, seg.fs) && Math.abs(other.left - seg.left) <= 0.6 * seg.fs && dy >= 0.9 * seg.fs && dy <= 2 * seg.fs) best = Math.min(best, dy);
    });
    return Number.isFinite(best) ? best : seg.fs * pageLineRatio(model);
  }

  // Espaçamento típico da página (entrelinha ÷ tamanho da fonte), para linhas isoladas.
  function pageLineRatio(model) {
    if (model.lineRatio) return model.lineRatio;
    const ratios = [];
    model.segments.forEach(seg => model.segments.forEach(other => {
      const dy = other.baseline - seg.baseline;
      if (sameTextSize(other.fs, seg.fs) && Math.abs(other.left - seg.left) <= 0.6 * seg.fs && dy >= 0.9 * seg.fs && dy <= 2 * seg.fs) ratios.push(dy / seg.fs);
    }));
    ratios.sort((a, b) => a - b);
    model.lineRatio = ratios.length ? clamp(ratios[Math.floor(ratios.length / 2)], 1, 2) : 1.2;
    return model.lineRatio;
  }

  // Vão em branco entre linhas do mesmo parágrafo e entre parágrafos.
  function pageGaps(model) {
    if (model.gaps) return model.gaps;
    const line = [];
    const para = [];
    const sorted = [...model.segments].sort((a, b) => a.baseline - b.baseline);
    sorted.forEach((seg, i) => {
      const next = sorted.slice(i + 1).find(other => Math.abs(other.left - seg.left) <= 0.6 * seg.fs && sameTextSize(other.fs, seg.fs) && other.baseline > seg.baseline + 0.5 * seg.fs);
      if (!next) return;
      const dy = next.baseline - seg.baseline;
      const gap = next.top - seg.bottom;
      if (gap < 0 || dy > 3 * seg.fs) return;
      (dy <= 1.6 * seg.fs ? line : para).push(gap);
    });
    const median = list => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];
    const lineGap = line.length ? median(line) : 4;
    const paraGap = para.length ? median(para) : lineGap * 2;
    model.gaps = { line: clamp(lineGap, 1, 40), para: clamp(paraGap, lineGap, 80) };
    return model.gaps;
  }

  // Linha de título: fonte maior que o corpo do texto, ou toda em negrito e curta.
  function isHeadingLine(seg, model) {
    if (!model.bodyFs) {
      const sizes = new Map();
      model.segments.forEach(item => {
        const key = Math.round(item.fs * 10) / 10;
        sizes.set(key, (sizes.get(key) || 0) + item.items.reduce((sum, part) => sum + part.str.length, 0));
      });
      model.bodyFs = [...sizes.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] || seg.fs;
    }
    const solid = seg.items.filter(item => !item.blank);
    const allBold = solid.length > 0 && solid.every(item => item.font.bold);
    const text = seg.text.trim();
    return seg.fs >= model.bodyFs * 1.08 || isLetterSpaced(seg) || (allBold && text.length <= 80 && !/[.;:,]$/.test(text));
  }

  function dominantFont(para) {
    const weights = new Map();
    para.lines.forEach(line => line.items.forEach(item => {
      if (item.blank) return;
      const entry = weights.get(item.font.key) || { font: item.font, chars: 0 };
      entry.chars += item.str.length;
      weights.set(item.font.key, entry);
    }));
    return [...weights.values()].sort((a, b) => b.chars - a.chars)[0]?.font || { css: 'Arial, sans-serif', weight: 400, bold: false, italic: false, key: 'default' };
  }

  // HTML e texto de um parágrafo, com a posição de cada trecho do PDF no texto
  // (para levar uma seleção feita na página para dentro da caixa editável).
  function paragraphContent(para, baseFont) {
    const runs = [];
    let text = '';
    const offsets = new Map();
    const emit = (value, font) => {
      if (!value) return;
      text += value;
      const last = runs[runs.length - 1];
      if (last && last.font.key === font.key) last.text += value;
      else runs.push({ font, text: value });
    };
    para.lines.forEach((line, lineIndex) => {
      const items = line.items;
      const first = items.findIndex(item => !item.blank);
      let last = -1;
      items.forEach((item, i) => { if (!item.blank) last = i; });
      if (first < 0) return;
      let font = items[first].font;
      if (lineIndex > 0 && text && !/[-‐]$/.test(text)) emit(' ', runs[runs.length - 1]?.font || font);
      let prev = null;
      for (let i = first; i <= last; i++) {
        const item = items[i];
        let value = item.str;
        let trim = 0;
        if (i === first) {
          trim = value.length - value.trimStart().length;
          value = value.trimStart();
        }
        if (i === last) value = value.trimEnd();
        if (prev && !prev.blank && !item.blank && item.x - prev.right > 0.15 * item.fs && !/\s$/.test(prev.str) && !/^\s/.test(value)) emit(' ', font);
        if (!item.blank) font = item.font;
        offsets.set(item.index, { start: text.length, trim, length: value.length });
        emit(value, font);
        prev = item;
      }
    });
    const wrap = run => {
      let html = escapeHtml(run.text);
      if (run.font.css !== baseFont.css) html = `<span style="font-family:${run.font.css.replace(/"/g, "'")}">${html}</span>`;
      if (run.font.italic !== baseFont.italic) html = run.font.italic ? `<i>${html}</i>` : `<span style="font-style:normal">${html}</span>`;
      if (run.font.weight !== baseFont.weight) html = `<span style="font-weight:${run.font.weight}">${html}</span>`;
      return html;
    };
    return { html: runs.map(wrap).join(''), text, offsets };
  }

  function toHex(r, g, b) {
    return `#${[r, g, b].map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
  }

  // Cor de fundo = cor mais frequente na área do parágrafo; cor do texto = pixels mais distantes dela.
  function sampleParagraphColors(source, ratio, box) {
    try {
      const sx = clamp(Math.floor(box.x * ratio), 0, source.width - 1);
      const sy = clamp(Math.floor(box.y * ratio), 0, source.height - 1);
      const sw = clamp(Math.ceil(box.w * ratio), 1, source.width - sx);
      const sh = clamp(Math.ceil(box.h * ratio), 1, source.height - sy);
      const data = source.getContext('2d').getImageData(sx, sy, sw, sh).data;
      const bins = new Map();
      for (let i = 0; i < data.length; i += 4) {
        const key = (data[i] >> 4) << 8 | (data[i + 1] >> 4) << 4 | (data[i + 2] >> 4);
        const bin = bins.get(key) || [0, 0, 0, 0];
        bin[0]++; bin[1] += data[i]; bin[2] += data[i + 1]; bin[3] += data[i + 2];
        bins.set(key, bin);
      }
      const top = [...bins.values()].sort((a, b) => b[0] - a[0])[0];
      const bg = [top[1] / top[0], top[2] / top[0], top[3] / top[0]];
      const distance = i => Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
      let max = 0;
      for (let i = 0; i < data.length; i += 4) max = Math.max(max, distance(i));
      let text = '#111111';
      if (max > 90) {
        const sum = [0, 0, 0, 0];
        for (let i = 0; i < data.length; i += 4) {
          if (distance(i) >= max * 0.8) { sum[0]++; sum[1] += data[i]; sum[2] += data[i + 1]; sum[3] += data[i + 2]; }
        }
        text = toHex(sum[1] / sum[0], sum[2] / sum[0], sum[3] / sum[0]);
      }
      return { bg: toHex(...bg), text };
    } catch (error) {
      return { bg: '#ffffff', text: '#111111' };
    }
  }

  // Mapa de "tinta" da página original (o fundo é a cor mais frequente), em px CSS.
  function pageScan(page, source) {
    if (source._scan) return source._scan;
    const ratio = source.width / page.width;
    const W = Math.ceil(page.width);
    const H = Math.ceil(pageBaseHeight(page));
    const BW = 4;
    const cols = Math.ceil(W / BW);
    const ink = new Uint8Array(cols * H);
    let bg = [255, 255, 255];
    try {
      const data = source.getContext('2d').getImageData(0, 0, source.width, source.height).data;
      const bins = new Map();
      for (let y = 0; y < source.height; y += 9) {
        for (let x = 0; x < source.width; x += 9) {
          const i = (y * source.width + x) * 4;
          const key = (data[i] >> 3) << 10 | (data[i + 1] >> 3) << 5 | (data[i + 2] >> 3);
          const bin = bins.get(key) || [0, 0, 0, 0];
          bin[0]++; bin[1] += data[i]; bin[2] += data[i + 1]; bin[3] += data[i + 2];
          bins.set(key, bin);
        }
      }
      const top = [...bins.values()].sort((a, b) => b[0] - a[0])[0];
      if (top) bg = [top[1] / top[0], top[2] / top[0], top[3] / top[0]];
      for (let sy = 0; sy < source.height; sy++) {
        const y = Math.min(H - 1, Math.floor(sy / ratio));
        const row = sy * source.width;
        for (let sx = 0; sx < source.width; sx++) {
          const i = (row + sx) * 4;
          if (Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]) > 48) {
            ink[y * cols + Math.min(cols - 1, Math.floor(sx / ratio / BW))] = 1;
          }
        }
      }
    } catch (error) {
      ink.fill(0);
    }
    const rowInk = (y, x0 = 0, x1 = W) => {
      y = Math.round(y);
      if (y < 0 || y >= H) return false;
      const c0 = clamp(Math.floor(x0 / BW), 0, cols - 1);
      const c1 = clamp(Math.floor((x1 - 0.01) / BW), 0, cols - 1);
      for (let c = c0; c <= c1; c++) if (ink[y * cols + c]) return true;
      return false;
    };
    source._scan = { ratio, W, H, BW, cols, ink, bg, bgHex: toHex(...bg), rowInk };
    return source._scan;
  }

  // Cabeçalho e rodapé (texto dentro das margens) ficam fixos na página; o
  // limite é até onde o corpo pode ir antes de passar para a página seguinte.
  function pageGeometry(page, source) {
    if (source._geo) return source._geo;
    const scan = pageScan(page, source);
    const model = getTextModel(page);
    const base = pageBaseHeight(page);
    const margin = clamp(model?.minLeft ?? 72, 30, 110);
    const segments = model?.segments || [];
    const footer = segments.filter(seg => seg.top >= base - margin);
    const header = segments.filter(seg => seg.bottom <= margin * 0.9);
    const body = segments.filter(seg => !footer.includes(seg) && !header.includes(seg));
    const footerTop = footer.length ? Math.min(...footer.map(seg => seg.top)) - 3 : base;
    const headerBottom = header.length ? Math.max(...header.map(seg => seg.bottom)) + 3 : 0;
    let contentTop = body.length ? Math.min(...body.map(seg => seg.top)) : margin;
    for (let y = Math.ceil(headerBottom) + 1; y < contentTop; y++) {
      if (scan.rowInk(y)) { contentTop = y; break; }
    }
    let lastContent = contentTop;
    for (let y = Math.floor(footerTop) - 1; y > headerBottom; y--) {
      if (scan.rowInk(y)) { lastContent = y + 1; break; }
    }
    const limit = Math.min(Math.max(base - margin, lastContent), footerTop - 6);
    const gaps = model ? pageGaps(model) : { line: 4, para: 10 };
    source._geo = {
      base, margin, headerBottom, footerTop, contentTop, lastContent, limit, gaps,
      fixed: new Set([...footer, ...header]), footer, body
    };
    return source._geo;
  }

  // Bloco editável: parágrafos seguidos da mesma coluna, sem nada entre eles.
  // Um parágrafo com outro conteúdo ao lado (célula de tabela, coluna) fica sozinho.
  function detectBlock(model, startSeg, scan, geo) {
    const first = detectParagraph(model, startSeg);
    const standalone = para => {
      // Tolerância de uma fração da letra: serifas e o serrilhado passam um pouco da coluna.
      for (let y = Math.floor(para.top); y <= Math.ceil(para.bottom); y++) {
        if (scan.rowInk(y, 0, para.left - 0.6 * para.fs) || scan.rowInk(y, para.colRight + 0.9 * para.fs, scan.W)) return false;
      }
      return true;
    };
    if (!standalone(first)) return { paras: [first], embedded: true };
    const paras = [first];
    const used = new Set(first.lines);
    const fits = para => !para.lines.some(line => used.has(line) || geo.fixed.has(line) || isLetterSpaced(line))
      && Math.abs(para.left - first.left) <= 6 * first.fs
      && Math.min(para.colRight, first.colRight) - Math.max(para.left, first.left) >= 0.5 * Math.min(para.colRight - para.left, first.colRight - first.left)
      && standalone(para);
    const blankBetween = (upper, lower) => {
      const x0 = Math.min(upper.left, lower.left) - 2;
      const x1 = Math.max(upper.colRight, lower.colRight) + 2;
      for (let y = Math.ceil(upper.bottom) + 1; y < Math.floor(lower.top); y++) if (scan.rowInk(y, x0, x1)) return false;
      return true;
    };
    for (const direction of [1, -1]) {
      let edge = direction > 0 ? paras[paras.length - 1] : paras[0];
      while (paras.length < 80) {
        let best = null;
        model.segments.forEach(seg => {
          if (used.has(seg)) return;
          const gap = direction > 0 ? seg.top - edge.bottom : edge.top - seg.bottom;
          if (gap < -1 || gap > 3.5 * edge.fs) return;
          if (seg.right <= edge.left || seg.left >= edge.colRight) return;
          if (!best || gap < (direction > 0 ? best.top - edge.bottom : edge.top - best.bottom)) best = seg;
        });
        if (!best) break;
        const para = detectParagraph(model, best);
        const [upper, lower] = direction > 0 ? [edge, para] : [para, edge];
        if (!fits(para) || !blankBetween(upper, lower)) break;
        para.lines.forEach(line => used.add(line));
        if (direction > 0) paras.push(para);
        else paras.unshift(para);
        edge = para;
      }
    }
    return { paras, embedded: false };
  }

  function mergeTextBlocks(segments) {
    const blocks = [];
    [...segments].sort((a, b) => a.top - b.top).forEach(seg => {
      const block = blocks.find(item => seg.left < item.right && item.left < seg.right && seg.top - item.bottom <= 0.9 * Math.max(seg.fs, item.fs));
      if (block) {
        block.left = Math.min(block.left, seg.left);
        block.right = Math.max(block.right, seg.right);
        block.bottom = Math.max(block.bottom, seg.bottom);
        block.fs = Math.max(block.fs, seg.fs);
      } else {
        blocks.push({ left: seg.left, right: seg.right, top: seg.top, bottom: seg.bottom, fs: seg.fs });
      }
    });
    return blocks;
  }

  // Parágrafo com conteúdo ao lado (célula, coluna): escolhe onde cortar a página
  // para empurrar o que está abaixo dele quando ele cresce. Corte de largura total
  // numa faixa sem texto e sem bordas horizontais; senão, só a coluna desce.
  function computeReflowCut(model, para, source, ratio, page) {
    const own = new Set(para.lines);
    const fs = para.fs;
    const colLeft = para.left;
    const colRight = para.colRight;
    const baseHeight = pageBaseHeight(page);
    const others = model.segments.filter(seg => !own.has(seg));
    const inColumn = seg => seg.right > colLeft + 0.5 && seg.left < colRight - 0.5;
    const columnLines = others.filter(inColumn);
    const below = columnLines.filter(seg => seg.top >= para.bottom - 0.5);
    const nextOwnTop = below.length ? Math.min(...below.map(seg => seg.top)) : baseHeight - 1;
    const foreignBlocks = mergeTextBlocks(others.filter(seg => !inColumn(seg)));
    const yStart = Math.min(para.bottom, nextOwnTop);
    const yEnd = Math.max(yStart, Math.min(nextOwnTop, baseHeight - 1));
    let band = null;
    let bandTop = 0;
    try {
      bandTop = clamp(Math.floor((yStart - 2) * ratio), 0, source.height - 1);
      const bandBottom = clamp(Math.ceil((yEnd + 2) * ratio), bandTop + 1, source.height);
      band = source.getContext('2d').getImageData(0, bandTop, source.width, bandBottom - bandTop);
    } catch (error) {
      band = null;
    }
    const homogeneous = (y, x0, x1) => rowsMatch(band, Math.round(y * ratio) - bandTop, x0 * ratio, x1 * ratio);
    const outside = (y, boxes) => !boxes.some(box => y > box.top - 0.5 && y < box.bottom + 0.5);
    for (let y = yStart + 0.5; y <= yEnd; y += 0.5) {
      if (outside(y, others) && outside(y, foreignBlocks) && homogeneous(y, 0, page.width)) {
        return { cut: y, x0: 0, x1: page.width, free: Math.max(0, y - para.bottom - 1) };
      }
    }
    // Tabela: a linha da tabela inteira cresce (corte de largura total numa faixa
    // sem texto, logo acima da borda), mesmo que isso afaste linhas de outra coluna.
    // Empurrar só a coluna desalinharia tudo o que vem abaixo dela na página.
    for (let y = yStart + 0.5; y <= yEnd; y += 0.5) {
      if (outside(y, others) && homogeneous(y, 0, page.width)) {
        return { cut: y, x0: 0, x1: page.width, free: Math.max(0, y - para.bottom - 1) };
      }
    }
    const x0 = Math.max(0, colLeft - 0.6 * fs);
    const x1 = Math.min(page.width, colRight + 0.6 * fs);
    for (let y = yStart + 0.5; y <= yEnd; y += 0.5) {
      if (outside(y, columnLines) && homogeneous(y, x0, x1)) return { cut: y, x0, x1, free: 0 };
    }
    return { cut: yEnd, x0, x1, free: 0 };
  }

  // As linhas de pixels logo acima e logo abaixo de `row` são praticamente iguais?
  function rowsMatch(band, row, x0, x1) {
    if (!band) return true;
    if (row < 1 || row + 1 >= band.height) return true;
    const start = clamp(Math.floor(x0), 0, band.width);
    const end = clamp(Math.ceil(x1), start, band.width);
    let differing = 0;
    for (let x = start; x < end; x++) {
      const a = ((row - 1) * band.width + x) * 4;
      const b = ((row + 1) * band.width + x) * 4;
      const diff = Math.abs(band.data[a] - band.data[b]) + Math.abs(band.data[a + 1] - band.data[b + 1]) + Math.abs(band.data[a + 2] - band.data[b + 2]);
      if (diff > 60) differing++;
    }
    return differing <= Math.max(2, (end - start) * 0.003);
  }

  // Deslocamentos dentro de uma página causados pelos blocos editados, em ordem de
  // corte. Bloco que cresce empurra o que vem abaixo; bloco que encolhe puxa.
  function buildReflowOps(page) {
    const ops = [];
    (page.elements || [])
      .filter(element => element.reflow)
      .sort((a, b) => a.reflow.cut - b.reflow.cut)
      .forEach(element => {
        const flow = element.reflow;
        const height = element.h || flow.baseH;
        if (flow.embedded) {
          const push = Math.max(0, height - flow.baseH - (flow.free || 0));
          if (push < 0.25) return;
          const same = ops.find(op => op.push > 0 && Math.abs(op.cut - flow.cut) < 1 && op.x0 < flow.x1 && flow.x0 < op.x1);
          if (same) {
            same.push = Math.max(same.push, push);
            same.x0 = Math.min(same.x0, flow.x0);
            same.x1 = Math.max(same.x1, flow.x1);
          } else {
            ops.push({ cut: flow.cut, x0: flow.x0, x1: flow.x1, push });
          }
        } else {
          const push = height - flow.baseH;
          if (Math.abs(push) >= 0.25) ops.push({ cut: flow.cut, x0: 0, x1: page.width, push });
        }
      });
    return ops;
  }

  // Quanto um ponto da página original (x, y) se deslocou dentro da própria página.
  function reflowOffsetAt(ops, x, y) {
    return ops.reduce((sum, op) => (op.cut <= y && x >= op.x0 && x <= op.x1 ? sum + op.push : sum), 0);
  }

  function flowBodyHeight(element) {
    const body = $(`.editor-element[data-element-id="${CSS.escape(element.id)}"] > .element-body`);
    return body?.offsetHeight || element.h;
  }

  // Início de cada linha do texto editado, relativo ao topo do corpo da caixa.
  function flowLineTops(element, cache) {
    if (cache?.has(element.id)) return cache.get(element.id);
    const body = $(`.editor-element[data-element-id="${CSS.escape(element.id)}"] > .element-body`);
    const tops = [0];
    if (body) {
      const zoom = viewScale();
      const origin = body.getBoundingClientRect().top;
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      let node;
      while ((node = walker.nextNode())) {
        range.selectNodeContents(node);
        [...range.getClientRects()].forEach(rect => {
          const top = (rect.top - origin) / zoom;
          if (!tops.some(value => Math.abs(value - top) < 2)) tops.push(top);
        });
      }
      [...body.children].forEach(child => {
        const top = (child.getBoundingClientRect().top - origin) / zoom;
        if (!tops.some(value => Math.abs(value - top) < 2)) tops.push(top);
      });
    }
    tops.sort((a, b) => a - b);
    cache?.set(element.id, tops);
    return tops;
  }

  /* ── Paginação ─────────────────────────────────────────────── */

  const flowTouched = new Set(); // páginas mostradas pela paginação na última passada
  const softBoundaryCache = new Map();
  let flowRunning = null;
  let flowAgain = false;

  function scheduleFlowLayout() {
    if (!pdfDocument) return Promise.resolve();
    if (flowRunning) {
      flowAgain = true;
      return flowRunning;
    }
    flowRunning = (async () => {
      do {
        flowAgain = false;
        await new Promise(resolve => requestAnimationFrame(resolve));
        await layoutFlow();
      } while (flowAgain);
    })().catch(error => console.error(error)).finally(() => { flowRunning = null; });
    return flowRunning;
  }

  async function runFlowLayoutNow() {
    if (flowRunning) await flowRunning;
    await layoutFlow();
  }

  async function ownLayoutFor(page) {
    await ensurePdfPageRendered(page.id);
    const paper = $(`#paper-${CSS.escape(page.id)}`);
    return paper && sourceCanvases.get(paper) ? ownLayout(page, paper) : null;
  }

  // A página com as suas edições, antes da paginação: o corpo (sem cabeçalho e
  // rodapé), com os blocos editados e o que eles empurraram ou puxaram.
  function ownLayout(page, paper) {
    const source = sourceCanvases.get(paper);
    const scan = pageScan(page, source);
    const geo = pageGeometry(page, source);
    const model = getTextModel(page);
    const ratio = scan.ratio;
    const W = source.width;
    const flows = (page.elements || []).filter(element => element.reflow);
    const ops = buildReflowOps(page);
    const covers = page.covers || [];
    const boxes = [...flows.flatMap(element => (element.reflow.paras || [element.reflow]).map(para => para.box)), ...covers.map(cover => cover.box)];
    const covered = (x, y) => covers.some(cover => x >= cover.box.x && x <= cover.box.x + cover.box.w && y >= cover.box.y && y <= cover.box.y + cover.box.h);
    const insideBox = (y, x0, x1) => boxes.some(box => y >= box.y - 1 && y <= box.y + box.h + 1 && x0 >= box.x - 2 && x1 <= box.x + box.w + 2);
    let lastRaster = geo.contentTop;
    for (let y = Math.floor(geo.footerTop) - 1; y > geo.headerBottom; y--) {
      let found = false;
      for (let c = 0; c < scan.cols && !found; c++) {
        if (scan.ink[y * scan.cols + c] && !insideBox(y, c * scan.BW, (c + 1) * scan.BW)) found = true;
      }
      if (found) { lastRaster = y + 1; break; }
    }
    const shift = ops.length ? Math.max(...[page.width / 2, ...ops.map(op => (op.x0 + op.x1) / 2)].map(x => reflowOffsetAt(ops, x, lastRaster))) : 0;

    const items = [];
    (page.elements || []).forEach(element => {
      const y = element.y + reflowOffsetAt(ops, element.x + 1, element.y);
      if (element.reflow) items.push({ kind: 'view', element, page, hiddenTop: 0, y, h: flowBodyHeight(element) });
      else items.push({ kind: 'el', element, page, y, h: element.h });
    });
    const fixedSpans = [];
    (paper._spans || []).forEach(span => {
      const top = Number(span.dataset.baseTop);
      if (top < geo.headerBottom || top >= geo.footerTop) {
        fixedSpans.push(span);
        return;
      }
      if (covered(Number(span.dataset.baseLeft) + 1, Number(span.dataset.baseline) - 1)) return;
      const y = top + reflowOffsetAt(ops, Number(span.dataset.baseLeft), Number(span.dataset.baseline));
      items.push({ kind: 'span', span, page, y, h: Number(span.dataset.fontSize) || 10 });
    });
    const converted = new Set(flows.flatMap(element => element.reflow.items));
    const lines = (model?.segments || [])
      .filter(seg => !geo.fixed.has(seg) && !seg.items.some(item => converted.has(item.index)) && !covered(seg.left + 1, seg.baseline - 1))
      .map(seg => {
        const offset = reflowOffsetAt(ops, seg.left, seg.baseline);
        return { top: seg.top + offset, bottom: seg.bottom + offset, seg };
      });
    // Caixas e imagens soltas só contam se o texto as empurrou: uma figura solta
    // que já ia até perto do rodapé não cria página de continuação.
    const bottom = Math.max(geo.contentTop, lastRaster + shift, ...items
      .filter(item => item.kind === 'view' || (item.kind === 'el' && item.y > item.element.y + 0.5))
      .map(item => item.y + item.h));

    const height = Math.max(geo.base, bottom + 8);
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = Math.ceil(height * ratio);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = scan.bgHex;
    ctx.fillRect(0, 0, W, canvas.height);
    ctx.drawImage(source, 0, 0);
    // O texto original dos blocos editados sai da imagem (a caixa editável o substitui).
    flows.forEach(element => (element.reflow.paras || [element.reflow]).forEach(para => {
      ctx.fillStyle = element.reflow.bg || scan.bgHex;
      ctx.fillRect(Math.floor((para.box.x - 1) * ratio), Math.floor(para.box.y * ratio), Math.ceil((para.box.w + 2) * ratio), Math.ceil(para.box.h * ratio));
    }));
    // Figuras que viraram imagem móvel saem do lugar original.
    covers.forEach(cover => {
      ctx.fillStyle = cover.bg || scan.bgHex;
      ctx.fillRect(Math.floor(cover.box.x * ratio), Math.floor(cover.box.y * ratio), Math.ceil(cover.box.w * ratio), Math.ceil(cover.box.h * ratio));
    });
    // Cabeçalho e rodapé não andam: cada página desenha os seus no lugar original.
    ctx.fillStyle = scan.bgHex;
    ctx.fillRect(0, 0, W, Math.ceil(geo.headerBottom * ratio));
    ctx.fillRect(0, Math.floor(geo.footerTop * ratio), W, Math.ceil((geo.base - geo.footerTop) * ratio) + 2);
    applyOpsToCanvas(canvas, ops, ratio, scan.bgHex);
    // A mesma composição em forma de lista (para a exportação vetorial).
    let paint = [
      paintFill(0, 0, page.width, height, scan.bgHex),
      { k: 'src', n: page.sourcePageNumber, sx: 0, sy: 0, sw: page.width, sh: geo.base, x: 0, y: 0, w: page.width, h: geo.base }
    ];
    flows.forEach(element => (element.reflow.paras || [element.reflow]).forEach(para => {
      paint.push(paintFill(para.box.x - 1, para.box.y, para.box.w + 2, para.box.h, element.reflow.bg || scan.bgHex));
    }));
    covers.forEach(cover => paint.push(paintFill(cover.box.x, cover.box.y, cover.box.w, cover.box.h, cover.bg || scan.bgHex)));
    paint.push(paintFill(0, 0, page.width, geo.headerBottom, scan.bgHex));
    paint.push(paintFill(0, geo.footerTop, page.width, geo.base - geo.footerTop + 2 / ratio, scan.bgHex));
    paint = paintOps(paint, ops, height, scan.bgHex);
    // O corpo começa no primeiro conteúdo: um bloco que começa um pouco acima da
    // margem detectada não pode ser cortado (viraria duas vistas do mesmo texto).
    const top = Math.min(geo.contentTop, ...items.filter(item => item.kind !== 'span' && item.y >= geo.headerBottom - 1).map(item => item.y));
    return { page, paper, source, scan, geo, model, ratio, ops, canvas, paint, top, bottom, origBottom: geo.lastContent, items, lines, fixedSpans };
  }

  function applyOpsToCanvas(canvas, ops, ratio, bgHex) {
    const ctx = canvas.getContext('2d');
    const strip = document.createElement('canvas');
    const total = canvas.height;
    ops.forEach((op, index) => {
      const before = reflowOffsetAt(ops.slice(0, index), (op.x0 + op.x1) / 2, op.cut);
      const sy = Math.round((op.cut + before) * ratio);
      const sx = clamp(Math.floor(op.x0 * ratio), 0, canvas.width);
      const sw = clamp(Math.ceil(op.x1 * ratio), sx, canvas.width) - sx;
      const dy = Math.round(op.push * ratio);
      if (sw <= 0 || !dy || sy >= total) return;
      if (dy > 0) {
        const h = total - sy - dy;
        if (h > 0) {
          strip.width = sw;
          strip.height = h;
          strip.getContext('2d').drawImage(canvas, sx, sy, sw, h, 0, 0, sw, h);
          ctx.drawImage(strip, sx, sy + dy);
        }
        // O vão aberto repete a linha de pixels do corte: bordas verticais e fundos de célula continuam.
        strip.width = sw;
        strip.height = 1;
        strip.getContext('2d').drawImage(canvas, sx, sy, sw, 1, 0, 0, sw, 1);
        ctx.drawImage(strip, 0, 0, sw, 1, sx, sy, sw, dy);
      } else {
        const h = total - sy;
        strip.width = sw;
        strip.height = h;
        strip.getContext('2d').drawImage(canvas, sx, sy, sw, h, 0, 0, sw, h);
        ctx.drawImage(strip, sx, sy + dy);
        ctx.fillStyle = bgHex;
        ctx.fillRect(sx, total + dy, sw, -dy);
      }
    });
  }

  /* Lista de pintura: a mesma composição das telas, descrita como pedaços da
   * página original (k: 'src', recortados e deslocados) e áreas de cor
   * (k: 'fill'), em coordenadas da página (px CSS). A exportação vetorial a usa
   * para refazer a página com o conteúdo original em vez de uma imagem. */
  function paintFill(x, y, w, h, color) {
    return { k: 'fill', x, y, w, h, color };
  }

  function paintClipEntry(entry, x0, y0, x1, y1) {
    const nx0 = Math.max(entry.x, x0);
    const ny0 = Math.max(entry.y, y0);
    const nx1 = Math.min(entry.x + entry.w, x1);
    const ny1 = Math.min(entry.y + entry.h, y1);
    if (nx1 - nx0 < 0.01 || ny1 - ny0 < 0.01) return null;
    const piece = { ...entry, x: nx0, y: ny0, w: nx1 - nx0, h: ny1 - ny0 };
    if (entry.k === 'src') {
      const fx = entry.sw / entry.w;
      const fy = entry.sh / entry.h;
      piece.sx = entry.sx + (nx0 - entry.x) * fx;
      piece.sy = entry.sy + (ny0 - entry.y) * fy;
      piece.sw = piece.w * fx;
      piece.sh = piece.h * fy;
    }
    return piece;
  }

  function paintClip(list, x0, y0, x1, y1) {
    return list.map(entry => paintClipEntry(entry, x0, y0, x1, y1)).filter(Boolean);
  }

  function paintMove(list, dx, dy) {
    return list.map(entry => ({ ...entry, x: entry.x + dx, y: entry.y + dy }));
  }

  // O mesmo que applyOpsToCanvas: empurra (ou puxa) a coluna abaixo do corte.
  function paintOps(list, ops, total, bgHex) {
    let current = list;
    ops.forEach((op, index) => {
      const before = reflowOffsetAt(ops.slice(0, index), (op.x0 + op.x1) / 2, op.cut);
      const y0 = op.cut + before;
      const d = op.push;
      if (!d || op.x1 <= op.x0 || y0 >= total) return;
      const next = [];
      current.forEach(entry => {
        [
          paintClipEntry(entry, -Infinity, -Infinity, op.x0, Infinity),
          paintClipEntry(entry, op.x1, -Infinity, Infinity, Infinity),
          paintClipEntry(entry, op.x0, -Infinity, op.x1, y0 + Math.min(0, d))
        ].forEach(piece => piece && next.push(piece));
        const below = paintClipEntry(entry, op.x0, y0, op.x1, Infinity);
        if (below) next.push({ ...below, y: below.y + d });
      });
      if (d > 0) {
        // O vão repete a faixa do corte (bordas verticais e fundos continuam).
        current.forEach(entry => {
          const band = paintClipEntry(entry, op.x0, y0, op.x1, y0 + 0.5);
          if (band) next.push({ ...band, h: d, band: true });
        });
      } else {
        next.push(paintFill(op.x0, total + d, op.x1 - op.x0, -d, bgHex));
      }
      current = paintClip(next, -Infinity, 0, Infinity, total);
    });
    return current;
  }

  // A página seguinte continua o texto (e pode receber ou ceder linhas), a não
  // ser que abra uma seção nova: um título grande no começo do corpo.
  async function isSoftBoundary(page, next) {
    const key = `${page.sourcePageNumber}|${next.sourcePageNumber}`;
    if (softBoundaryCache.has(key)) return softBoundaryCache.get(key);
    await ensurePdfPageRendered(next.id);
    const paper = $(`#paper-${CSS.escape(next.id)}`);
    const source = paper && sourceCanvases.get(paper);
    const model = getTextModel(next);
    let soft = false;
    if (source && model) {
      const geo = pageGeometry(next, source);
      isHeadingLine(geo.body[0] || { items: [], text: '', fs: 0 }, model);
      const opening = geo.body.filter(seg => seg.top < geo.contentTop + 160);
      soft = geo.body.length > 0 && !opening.some(seg => seg.fs >= model.bodyFs * 1.5);
    }
    softBoundaryCache.set(key, soft);
    return soft;
  }

  function nextPdfNeighbor(index) {
    const page = state.pages[index];
    let i = index + 1;
    while (state.pages[i]?.type === 'continuation' && state.pages[i].parentId === page.id) i++;
    return state.pages[i]?.type === 'pdf' ? state.pages[i] : null;
  }

  function gapAfterText(text, geo) {
    return /[.!?:"”»)]\s*$/.test(text || '') ? geo.gaps.para : geo.gaps.line;
  }

  // Monta o corpo da página: o que veio da anterior, o próprio conteúdo (sem o
  // que foi cedido) e o que foi puxado da seguinte, numa tela alta ("stream").
  function composeStream(own, plan, bottom) {
    const ratio = own.ratio;
    const W = own.canvas.width;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = Math.ceil(Math.max(own.geo.base, bottom + 8) * ratio);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = own.scan.bgHex;
    ctx.fillRect(0, 0, W, canvas.height);
    const stream = { own, ratio, canvas, items: [], lines: [], bottom: own.top, lastText: '' };
    stream.paint = [paintFill(0, 0, own.page.width, canvas.height / ratio, own.scan.bgHex)];
    const place = (src, srcRatio, sy, h, dy, srcPaint) => {
      if (h <= 0) return;
      ctx.drawImage(src, 0, Math.round(sy * srcRatio), src.width, Math.max(1, Math.round(h * srcRatio)), 0, Math.round(dy * ratio), W, Math.max(1, Math.round(h * ratio)));
      stream.paint.push(...paintMove(paintClip(srcPaint || [], -Infinity, sy, Infinity, sy + h), 0, dy - sy));
    };
    if (plan.incoming) {
      const { slab, y } = plan.incoming;
      place(slab.canvas, slab.ratio, slab.sy, slab.h, y, slab.paint);
      slab.items.forEach(item => stream.items.push({ ...item, y: item.y + y }));
      slab.lines.forEach(line => stream.lines.push({ ...line, top: line.top + y, bottom: line.bottom + y }));
      stream.bottom = y + slab.h;
      stream.lastText = slab.lastText;
    }
    const start = plan.ownStart;
    const shift = plan.ownShift;
    if (own.bottom > start) {
      place(own.canvas, ratio, start, own.bottom - start, start + shift, own.paint);
      own.items.forEach(item => {
        const piece = clipItem(item, start, Infinity);
        if (piece) stream.items.push({ ...piece, y: piece.y + shift });
      });
      own.lines.forEach(line => {
        if (line.top >= start - 0.5) stream.lines.push({ ...line, top: line.top + shift, bottom: line.bottom + shift });
      });
      stream.bottom = own.bottom + shift;
      const lastLine = own.lines.filter(line => line.top >= start - 0.5).sort((a, b) => b.bottom - a.bottom)[0];
      stream.lastText = lastLine ? lastLine.seg.text : stream.lastText;
    }
    if (plan.borrowed) {
      const { own: next, cut, y } = plan.borrowed;
      const delta = y - next.top;
      place(next.canvas, next.ratio, next.top, cut - next.top, y, next.paint);
      next.items.forEach(item => {
        const piece = clipItem(item, -Infinity, cut);
        if (piece) stream.items.push({ ...piece, y: piece.y + delta });
      });
      next.lines.forEach(line => {
        if (line.bottom <= cut + 0.5) stream.lines.push({ ...line, top: line.top + delta, bottom: line.bottom + delta });
      });
      stream.bottom = y + (cut - next.top);
    }
    return stream;
  }

  // Parte de um item entre a e b (vistas do texto editado podem ser partidas).
  function clipItem(item, a, b) {
    const top = item.y;
    const bottom = item.y + item.h;
    if (item.kind !== 'view') {
      const anchor = item.kind === 'span' ? item.y + item.h * 0.5 : item.y;
      return anchor >= a - 0.5 && anchor < b ? item : null;
    }
    // Cortes de menos de 2px são arredondamento: o pedaço fica inteiro.
    const from = Math.max(top, a) - top < 2 ? top : Math.max(top, a);
    const to = bottom - Math.min(bottom, b) < 2 ? bottom : Math.min(bottom, b);
    if (to - from < 2) return null;
    return { ...item, y: from, h: to - from, hiddenTop: item.hiddenTop + (from - top) };
  }

  // Onde terminar a página: sem partir linhas de texto, caixas ou imagens, e
  // entre duas linhas do texto editado. Um título não fica sozinho no fim.
  function streamSplit(stream, limit, top, lineCache) {
    let band = null;
    let bandTop = 0;
    const ratio = stream.ratio;
    try {
      bandTop = clamp(Math.floor((top) * ratio), 0, stream.canvas.height - 1);
      const bandBottom = clamp(Math.ceil((limit + 2) * ratio), bandTop + 1, stream.canvas.height);
      band = stream.canvas.getContext('2d').getImageData(0, bandTop, stream.canvas.width, bandBottom - bandTop);
    } catch (error) {
      band = null;
    }
    let split = limit;
    for (let i = 0; i < 12; i++) {
      const before = split;
      stream.items.forEach(item => {
        if (item.kind === 'span' || item.y >= split || item.y + item.h <= split + 0.5) return;
        if (item.kind === 'view') {
          const tops = flowLineTops(item.element, lineCache);
          let best = item.y;
          tops.forEach(t => {
            const position = item.y + (t - item.hiddenTop);
            if (t > item.hiddenTop + 0.5 && position <= split && position > best) best = position;
          });
          split = best;
        } else if (item.y > top + 1) {
          split = item.y - 0.5;
        }
      });
      stream.lines.forEach(line => {
        if (line.top < split && line.bottom > split) split = line.top - 0.5;
      });
      // Imagens e bordas: sobe até uma linha de pixels sem nada sendo cortado (no máximo 160px).
      const inView = stream.items.some(item => item.kind === 'view' && item.y < split && item.y + item.h > split);
      if (!inView) {
        let probe = split;
        const floor = Math.max(top + 2, split - 160);
        while (probe > floor && !rowsMatch(band, Math.round(probe * ratio) - bandTop, 0, stream.canvas.width)) probe -= 1;
        if (probe > floor) split = probe;
      }
      if (Math.abs(split - before) < 0.01) break;
    }
    const above = stream.lines.filter(line => line.bottom <= split).sort((a, b) => b.bottom - a.bottom);
    const last = above[0];
    if (last && stream.lines.some(line => line.top >= split) && isHeadingLine(last.seg, stream.own.model || { segments: [] }) && (!above[1] || last.top - above[1].bottom > 0.6 * last.seg.fs)) {
      split = last.top - 0.5;
    }
    if (split <= top + 2) split = limit;
    return split;
  }

  // O que passa do corte vai para a página seguinte.
  function takeCarry(stream, split) {
    const items = [];
    const kept = [];
    stream.items.forEach(item => {
      const head = clipItem(item, -Infinity, split);
      const tail = clipItem(item, split, Infinity);
      if (head) kept.push(head);
      if (tail) items.push({ ...tail, y: tail.y - split });
    });
    stream.items = kept;
    const lines = stream.lines.filter(line => line.top >= split - 0.5).map(line => ({ ...line, top: line.top - split, bottom: line.bottom - split }));
    stream.lines = stream.lines.filter(line => line.top < split - 0.5);
    const lastLine = lines.sort((a, b) => b.bottom - a.bottom)[0];
    const carry = {
      canvas: stream.canvas, ratio: stream.ratio, paint: stream.paint, sy: split, h: Math.max(0, stream.bottom - split),
      items, lines, lastText: lastLine ? lastLine.seg.text : stream.lastText
    };
    stream.bottom = split;
    return carry.h > 0.5 ? carry : null;
  }

  // Quanto da página seguinte cabe no espaço que sobrou (cortando entre linhas).
  function borrowPlan(next, room, lineCache) {
    if (room < 4) return null;
    const limit = next.top + room;
    const probe = { own: next, ratio: next.ratio, canvas: next.canvas, items: next.items, lines: next.lines, bottom: next.bottom };
    const cut = streamSplit(probe, Math.min(limit, next.bottom), next.top, lineCache);
    if (cut <= next.top + 2 || cut > limit + 0.5) return null;
    if (!next.lines.some(line => line.bottom <= cut + 0.5) && !next.items.some(item => item.kind === 'view' && item.y < cut)) return null;
    const after = [
      ...next.lines.filter(line => line.top >= cut - 0.5).map(line => line.top),
      ...next.items.filter(item => item.kind !== 'span' && item.y >= cut - 0.5).map(item => item.y)
    ];
    const resume = after.length ? Math.min(...after) : cut;
    return { cut, resume: Math.max(cut, Math.min(resume, cut + next.geo.gaps.para + 2)) };
  }

  async function layoutFlow() {
    if (!pdfDocument) return;
    const lineCache = new Map();
    const displays = new Map();
    const continuations = new Map();
    let carry = null;
    let lent = null;
    for (let index = 0; index < state.pages.length; index++) {
      const page = state.pages[index];
      if (page.type !== 'pdf') {
        if (page.type !== 'continuation') { carry = null; lent = null; }
        continue;
      }
      const incoming = carry;
      carry = null;
      const lentHere = lent && lent.pageId === page.id ? lent : null;
      lent = null;
      if (!pageHasReflow(page) && !incoming && !lentHere) continue;
      const own = await ownLayoutFor(page);
      if (!own) continue;
      const plan = { incoming: null, ownStart: lentHere ? lentHere.resume : own.top, ownShift: 0, borrowed: null };
      let y = own.top;
      if (incoming) {
        plan.incoming = { slab: incoming, y };
        y += incoming.h + gapAfterText(incoming.lastText, own.geo);
      }
      plan.ownShift = y - plan.ownStart;
      let bottom = own.bottom > plan.ownStart ? own.bottom + plan.ownShift : y;
      const next = nextPdfNeighbor(index);
      let stream;
      // Página cujo desenho original já encosta no rodapé (capa com arcos, por
      // exemplo) só transborda se o conteúdo crescer além do que já ocupava.
      if (bottom > Math.max(own.geo.limit, own.origBottom) + 0.5) {
        stream = composeStream(own, plan, bottom);
        const split = streamSplit(stream, own.geo.limit, own.top, lineCache);
        const overflow = takeCarry(stream, split);
        if (overflow) {
          if (next && await isSoftBoundary(page, next)) carry = overflow;
          else continuations.set(page.id, { own, carry: overflow });
        }
        displays.set(page.id, { own, stream, split });
      } else {
        const room = own.origBottom - bottom;
        if (next && room > 4 && await isSoftBoundary(page, next)) {
          const nextOwn = await ownLayoutFor(next);
          const gap = gapAfterText([...own.lines].sort((a, b) => b.bottom - a.bottom)[0]?.seg.text, own.geo);
          const take = nextOwn && borrowPlan(nextOwn, room - gap, lineCache);
          if (take) {
            plan.borrowed = { own: nextOwn, cut: take.cut, y: bottom + gap };
            bottom += gap + (take.cut - nextOwn.top);
            lent = { pageId: next.id, resume: take.resume };
          }
        }
        stream = composeStream(own, plan, bottom);
        displays.set(page.id, { own, stream, split: null });
      }
    }
    applyFlowDisplays(displays, continuations);
  }

  function applyFlowDisplays(displays, continuations) {
    const previously = new Set(flowTouched);
    flowTouched.clear();
    const views = new Map();
    displays.forEach((display, pageId) => {
      const page = getPage(pageId);
      const paper = $(`#paper-${CSS.escape(pageId)}`);
      if (!page || !paper) return;
      flowTouched.add(pageId);
      showStreamOnPage(page, paper, display.own, display.stream, display.split, views);
    });
    // Continuações: só existem quando o excesso vem antes de uma seção nova (ou no fim).
    state.pages.filter(page => page.type === 'continuation').forEach(cont => {
      if (!continuations.has(cont.parentId) && !cont.elements?.length) removeContinuationPage(cont);
    });
    continuations.forEach(({ own, carry }, parentId) => {
      const parent = getPage(parentId);
      const cont = continuationOf(parent) || addContinuationPage(parent);
      const cPaper = $(`#paper-${CSS.escape(cont.id)}`);
      if (!cPaper) return;
      const plan = { incoming: { slab: carry, y: own.top }, ownStart: Infinity, ownShift: 0, borrowed: null };
      const bottom = own.top + carry.h;
      const stream = composeStream(own, plan, bottom);
      const height = Math.max(own.geo.base, bottom + (own.geo.base - own.geo.limit));
      setPdfPageHeight(cont, cPaper, height);
      flowTouched.add(cont.id);
      showStreamOnPage(cont, cPaper, own, stream, null, views, true);
    });
    // Páginas que deixaram de ser afetadas voltam ao original.
    previously.forEach(pageId => {
      if (flowTouched.has(pageId)) return;
      const page = getPage(pageId);
      const paper = $(`#paper-${CSS.escape(pageId)}`);
      if (page?.type === 'pdf' && paper) restoreOriginalPage(page, paper, views);
    });
    // Rede de segurança: a caixa principal de um bloco que não foi mostrado nesta
    // passada não pode ficar parada no lugar antigo, por cima de outro texto.
    flowTouched.forEach(pageId => {
      (getPage(pageId)?.elements || []).forEach(element => {
        if (!element.reflow) return;
        const node = $(`.editor-element[data-element-id="${CSS.escape(element.id)}"]`);
        if (!node || views.get(element.id)?.some(view => view.node === node)) return;
        node._clip = 0;
        applyElementGeometry(node, element);
      });
    });
    // Vistas de texto que não existem mais.
    $$('.tail-view').forEach(tail => {
      if (!views.get(tail.dataset.tailOf)?.some(view => view.node === tail)) tail.remove();
    });
    flowViews.clear();
    views.forEach((list, id) => flowViews.set(id, list.sort((a, b) => a.hiddenTop - b.hiddenTop)));
    refreshPageLabels();
  }

  const flowViews = new Map(); // id do bloco → vistas na tela, em ordem do texto

  function showStreamOnPage(page, paper, own, stream, split, views, isContinuation = false) {
    const ratio = own.ratio;
    const height = page.height;
    const out = document.createElement('canvas');
    out.width = own.canvas.width;
    out.height = Math.ceil(height * ratio);
    const ctx = out.getContext('2d', { alpha: false });
    ctx.fillStyle = own.scan.bgHex;
    ctx.fillRect(0, 0, out.width, out.height);
    const header = Math.ceil(own.geo.headerBottom * ratio);
    if (header > 0) ctx.drawImage(own.source, 0, 0, own.source.width, header, 0, 0, out.width, header);
    const footerY = Math.floor(own.geo.footerTop * ratio);
    const footerH = Math.ceil(own.geo.base * ratio) - footerY;
    const footerAt = Math.floor((height - (own.geo.base - own.geo.footerTop)) * ratio);
    if (footerH > 0 && own.geo.footerTop < own.geo.base) {
      ctx.drawImage(own.source, 0, footerY, own.source.width, footerH, 0, footerAt, out.width, footerH);
      // Na continuação, o número da página de origem some do rodapé.
      if (isContinuation) {
        ctx.fillStyle = own.scan.bgHex;
        own.geo.footer.filter(seg => /^\s*\d+\s*$/.test(seg.text)).forEach(seg => {
          ctx.fillRect(Math.floor((seg.left - 2) * ratio), Math.floor((seg.top - own.geo.footerTop - 2) * ratio) + footerAt, Math.ceil((seg.right - seg.left + 4) * ratio), Math.ceil((seg.bottom - seg.top + 4) * ratio));
        });
      }
    }
    const end = Math.min(split ?? stream.bottom, own.geo.footerTop + (height - own.geo.base));
    const from = Math.floor(own.top * ratio);
    const to = Math.ceil(Math.max(own.top, end) * ratio);
    if (to > from) ctx.drawImage(stream.canvas, 0, from, stream.canvas.width, to - from, 0, from, out.width, to - from);
    const n = own.page.sourcePageNumber;
    const paint = [paintFill(0, 0, page.width, height, own.scan.bgHex)];
    if (own.geo.headerBottom > 0) paint.push({ k: 'src', n, sx: 0, sy: 0, sw: page.width, sh: own.geo.headerBottom, x: 0, y: 0, w: page.width, h: own.geo.headerBottom });
    if (footerH > 0 && own.geo.footerTop < own.geo.base) {
      const fh = own.geo.base - own.geo.footerTop;
      const fy = height - fh;
      paint.push({ k: 'src', n, sx: 0, sy: own.geo.footerTop, sw: page.width, sh: fh, x: 0, y: fy, w: page.width, h: fh });
      if (isContinuation) own.geo.footer.filter(seg => /^\s*\d+\s*$/.test(seg.text)).forEach(seg => {
        paint.push(paintFill(seg.left - 2, seg.top - own.geo.footerTop - 2 + fy, seg.right - seg.left + 4, seg.bottom - seg.top + 4, own.scan.bgHex));
      });
    }
    paint.push(...paintClip(stream.paint || [], -Infinity, own.top, Infinity, Math.max(own.top, end)));
    paper._paint = { list: paint, bg: own.scan.bgHex };

    presentPdfCanvas(paper, out, $('.pdf-canvas', paper), $('.pdf-canvas', paper)?.getAttribute('aria-label'));
    createThumbnailFromCanvas(page, out);

    // Camada de texto: os trechos fixos da própria página e os que caíram nela.
    const layer = $('.text-layer', paper);
    const nodes = isContinuation ? [] : [...own.fixedSpans];
    nodes.forEach(span => { span.style.top = `${span.dataset.baseTop}px`; });
    stream.items.forEach(item => {
      if (item.kind !== 'span') return;
      let node = item.span;
      if (item.page !== page || isContinuation) {
        node = item.span.cloneNode(true);
        node.dataset.srcPage = item.page.id;
      }
      node.style.top = `${item.y}px`;
      nodes.push(node);
    });
    layer.replaceChildren(...nodes);

    // Caixas e textos editados.
    const overlay = $('.overlay-layer', paper);
    stream.items.forEach(item => {
      if (item.kind === 'span') return;
      const element = item.element;
      if (item.kind === 'el' || item.hiddenTop < 0.5) {
        const node = $(`.editor-element[data-element-id="${CSS.escape(element.id)}"]`);
        if (!node) return;
        moveNodePreservingFocus(node, overlay);
        node._offsetY = item.y - element.y;
        node._clip = item.kind === 'view' && item.h < flowBodyHeight(element) - 0.5 ? item.h : null;
        applyElementGeometry(node, element);
        if (item.kind === 'view') addView(views, element.id, 0, node);
        return;
      }
      const tail = tailViewNode(item.page, element, overlay, item.hiddenTop);
      tail.style.left = `${element.x}px`;
      tail.style.top = `${item.y}px`;
      tail.style.width = `${element.w}px`;
      tail.style.height = `${item.h}px`;
      tail.style.zIndex = String(element.z ?? 1);
      tail.firstChild.style.top = `${-item.hiddenTop}px`;
      addView(views, element.id, item.hiddenTop, tail);
    });
    // Elementos próprios da página (continuação também pode ter os seus).
    if (isContinuation) (page.elements || []).forEach(element => {
      const node = $(`.editor-element[data-element-id="${CSS.escape(element.id)}"]`);
      if (node) { node._offsetY = 0; node._clip = null; applyElementGeometry(node, element); }
    });
  }

  function addView(views, id, hiddenTop, node) {
    if (!views.has(id)) views.set(id, []);
    views.get(id).push({ hiddenTop, node });
  }

  function restoreOriginalPage(page, paper, views) {
    paper._paint = null;
    const source = sourceCanvases.get(paper);
    if (source) presentPdfCanvas(paper, source, $('.pdf-canvas', paper));
    if (source) createThumbnailFromCanvas(page, source);
    const spans = paper._spans || [];
    spans.forEach(span => { span.style.top = `${span.dataset.baseTop}px`; });
    $('.text-layer', paper)?.replaceChildren(...spans);
    const overlay = $('.overlay-layer', paper);
    (page.elements || []).forEach(element => {
      const node = $(`.editor-element[data-element-id="${CSS.escape(element.id)}"]`);
      if (!node) return;
      moveNodePreservingFocus(node, overlay);
      node._offsetY = 0;
      node._clip = null;
      applyElementGeometry(node, element);
      if (element.reflow) addView(views, element.id, 0, node);
    });
  }

  // Vista de um pedaço do texto editado que caiu em outra página.
  function tailViewNode(page, element, overlay, hiddenTop) {
    const key = `${element.id}:${Math.round(hiddenTop)}`;
    let tail = $$('.tail-view', overlay).find(node => node.dataset.viewKey === key);
    if (!tail) {
      tail = $$('.tail-view').find(node => node.dataset.viewKey === key);
      if (tail) moveNodePreservingFocus(tail, overlay);
    }
    if (!tail) {
      tail = document.createElement('div');
      tail.className = 'editor-element flow tail-view';
      tail.dataset.tailOf = element.id;
      tail.dataset.pageId = page.id;
      tail.dataset.type = 'text';
      tail.dataset.viewKey = key;
      const body = document.createElement('div');
      body.className = 'element-body';
      body.contentEditable = 'true';
      body.spellcheck = true;
      body.innerHTML = sanitizeUserHtml(element.html || '');
      body.addEventListener('focus', () => {
        activeFlowEditor = body;
        selectElement(page.id, element.id, false);
        showFormatBar(body);
      });
      body.addEventListener('input', () => {
        element.html = sanitizeUserHtml(body.innerHTML);
        syncTailViews(element, body);
        scheduleSessionSave();
        scheduleCaretHandoff();
      });
      body.addEventListener('paste', event => handlePlainPaste(event, body));
      tail.append(body);
      overlay.append(tail);
    }
    const body = tail.firstChild;
    if (document.activeElement !== body && body.innerHTML !== sanitizeUserHtml(element.html || '')) body.innerHTML = sanitizeUserHtml(element.html || '');
    applyTextElementStyle(body, element);
    return tail;
  }

  // Mantém todas as vistas do mesmo bloco com o mesmo conteúdo.
  function syncTailViews(element, except = null) {
    const html = sanitizeUserHtml(element.html || '');
    const main = $(`.editor-element[data-element-id="${CSS.escape(element.id)}"] > .element-body`);
    [main, ...$$(`.tail-view[data-tail-of="${CSS.escape(element.id)}"] > .element-body`)].forEach(body => {
      if (!body || body === except || body === document.activeElement) return;
      if (body.innerHTML !== html) body.innerHTML = html;
      if (body !== main) applyTextElementStyle(body, element);
    });
  }

  function setPdfPageHeight(page, paper, height) {
    if (Math.abs(page.height - height) < 0.5) return;
    page.height = height;
    paper.style.height = `${height}px`;
    const shell = paper.closest('.page-shell');
    if (shell) shell.style.height = `${height * state.zoom}px`;
    scheduleSessionSave();
  }

  function presentPdfCanvas(paper, visible, current, ariaLabel) {
    visible.className = 'pdf-canvas';
    if (ariaLabel) visible.setAttribute('aria-label', ariaLabel);
    const page = getPage(paper.dataset.pageId);
    if (page) {
      visible.style.width = `${page.width}px`;
      visible.style.height = `${page.height}px`;
    }
    if (current === visible) return;
    if (current) {
      current.replaceWith(visible);
      if (current !== sourceCanvases.get(paper)) {
        current.width = 1;
        current.height = 1;
      }
    } else {
      paper.prepend(visible);
    }
  }

  /* ── Página de continuação ───────────────────────────────────
   * Só aparece quando o texto passa do fim de uma página e a seguinte começa
   * uma seção nova (ou o documento acaba): o excesso não invade a outra seção.
   */

  function continuationOf(page) {
    return state.pages.find(item => item.type === 'continuation' && item.parentId === page?.id) || null;
  }

  function addContinuationPage(parent) {
    const cont = {
      id: uid('page'), type: 'continuation', parentId: parent.id,
      width: parent.width, height: pageBaseHeight(parent), elements: [], thumb: null
    };
    const index = state.pages.indexOf(parent) + 1;
    state.pages.splice(index, 0, cont);
    const shell = createPageShell(cont, index);
    $(`#shell-${CSS.escape(parent.id)}`)?.after(shell);
    $(`.page-thumb[data-page-id="${CSS.escape(parent.id)}"]`)?.after(createPageThumb(cont, index));
    pageRenderObserver?.observe(shell);
    currentPageObserver?.observe(shell);
    if (!continuationWarned.has(parent.id)) {
      continuationWarned.add(parent.id);
      showToast(`O texto passou do fim da página ${index} e a próxima começa outra seção: entrou uma página nova entre elas.`, 4200);
    }
    scheduleSessionSave();
    return cont;
  }

  function removeContinuationPage(cont) {
    state.pages = state.pages.filter(item => item !== cont);
    $(`#shell-${CSS.escape(cont.id)}`)?.remove();
    $(`.page-thumb[data-page-id="${CSS.escape(cont.id)}"]`)?.remove();
    if (state.currentPageId === cont.id) setCurrentPage(cont.parentId, false);
    scheduleSessionSave();
  }

  function pageLabel(page) {
    if (page.type === 'continuation') return `Continuação da página ${state.pages.findIndex(item => item.id === page.parentId) + 1}`;
    return page.type === 'pdf' ? `PDF • original ${page.sourcePageNumber}` : 'Página A4 editável';
  }

  function refreshPageLabels() {
    state.pages.forEach((page, index) => {
      const tag = $(`#shell-${CSS.escape(page.id)} .page-number-tag`);
      if (tag) tag.textContent = `Página ${index + 1}`;
      const meta = $(`.page-thumb[data-page-id="${CSS.escape(page.id)}"] .thumb-meta`);
      if (meta) meta.innerHTML = `<strong>Página ${index + 1}</strong><small>${escapeHtml(pageLabel(page))}</small>`;
    });
    dom.pageCountLabel.textContent = String(state.pages.length);
  }

  function moveNodePreservingFocus(node, target) {
    if (!target || node.parentElement === target) return;
    const active = document.activeElement;
    const hadFocus = node.contains(active);
    const selection = window.getSelection();
    const range = hadFocus && selection.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
    target.append(node);
    if (hadFocus) {
      active.focus({ preventScroll: true });
      if (range) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
  }

  /* ── Cursor entre as vistas de um bloco dividido entre páginas ── */

  function scheduleCaretHandoff() {
    requestAnimationFrame(() => requestAnimationFrame(handOffCaret));
  }

  function caretRect(range) {
    const rects = range.getClientRects();
    if (rects.length) return rects[rects.length - 1];
    const probe = document.createElement('span');
    probe.textContent = '​';
    const clone = range.cloneRange();
    clone.insertNode(probe);
    const rect = probe.getBoundingClientRect();
    probe.remove();
    return rect;
  }

  function nodePath(root, node) {
    const path = [];
    while (node && node !== root) {
      path.unshift([...node.parentNode.childNodes].indexOf(node));
      node = node.parentNode;
    }
    return node === root ? path : null;
  }

  function nodeAtPath(root, path) {
    let node = root;
    for (const index of path) {
      node = node?.childNodes[index];
      if (!node) return null;
    }
    return node;
  }

  function handOffCaret() {
    const selection = window.getSelection();
    if (!selection.rangeCount || !selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const container = range.startContainer.nodeType === Node.TEXT_NODE ? range.startContainer.parentElement : range.startContainer;
    const body = container?.closest?.('.editor-element.flow > .element-body');
    if (!body) return;
    const node = body.parentElement;
    const id = node.dataset.tailOf || node.dataset.elementId;
    const list = flowViews.get(id);
    if (!list || list.length < 2) return;
    const index = list.findIndex(view => view.node === node);
    if (index < 0) return;
    const rect = caretRect(range);
    const box = node.getBoundingClientRect();
    let target = null;
    if (rect.top >= box.bottom - 1 && list[index + 1]) target = list[index + 1].node.firstChild;
    else if (rect.bottom <= box.top + 1 && list[index - 1]) target = list[index - 1].node.firstChild;
    if (!target) return;
    const path = nodePath(body, range.startContainer);
    const twin = path && nodeAtPath(target, path);
    if (!twin) return;
    target.focus({ preventScroll: true });
    const next = document.createRange();
    next.setStart(twin, Math.min(range.startOffset, twin.nodeType === Node.TEXT_NODE ? twin.length : twin.childNodes.length));
    next.collapse(true);
    selection.removeAllRanges();
    selection.addRange(next);
    target.parentElement.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  /* ── Conversão do texto em bloco editável ───────────────────── */

  function updateReflowElement(page, element, node) {
    if (!element.reflow || pendingReflow.has(element.id) || !node.isConnected) return;
    const height = $('.element-body', node)?.offsetHeight ?? node.offsetHeight;
    if (Math.abs(height - (element.h || 0)) < 0.25) return;
    element.h = height;
    scheduleFlowLayout();
    scheduleSessionSave();
  }

  function observeReflowNode(node) {
    reflowObserver ||= new ResizeObserver(entries => entries.forEach(entry => {
      const target = entry.target.parentElement;
      const page = getPage(target?.dataset.pageId);
      const element = page?.elements?.find(item => item.id === target.dataset.elementId);
      if (element?.reflow) updateReflowElement(page, element, target);
    }));
    reflowObserver.observe($('.element-body', node));
  }

  async function loadFontsFor(fonts) {
    if (!document.fonts?.load) return;
    const loads = [...new Set(fonts)].map(spec => document.fonts.load(spec).catch(() => null));
    await Promise.race([Promise.all(loads), new Promise(resolve => setTimeout(resolve, 2500))]);
  }

  // Ajusta o espaçamento entre letras de um parágrafo para a fonte quebrar as
  // linhas como no original (mesmo número de linhas).
  function calibrateParagraph(div, targetLines) {
    const fs = parseFloat(div.style.fontSize) || 12;
    const linePx = fs * (parseFloat(div.style.lineHeight) || 1.2);
    const lineCount = () => Math.round(div.offsetHeight / linePx);
    const apply = value => {
      div.style.letterSpacing = Math.abs(value) < 0.004 * fs ? '' : `${Math.round(value * 1000) / 1000}px`;
      return lineCount();
    };
    const initial = apply(0);
    if (initial === targetLines) return;
    let low = initial > targetLines ? -0.08 * fs : 0;
    let high = initial > targetLines ? 0 : 0.06 * fs;
    for (let i = 0; i < 8; i++) {
      const mid = (low + high) / 2;
      const count = apply(mid);
      if (count === targetLines) return;
      if (count > targetLines) high = mid;
      else low = mid;
    }
    apply(initial > targetLines ? low : 0);
  }

  function elementForItem(page, index) {
    return (page.elements || []).find(element => element.reflow?.items?.includes(index)) || null;
  }

  // Transforma o bloco do segmento numa caixa editável. Devolve o elemento e o
  // mapa trecho do PDF → posição no texto da caixa.
  async function convertBlock(page, startSeg, options = {}) {
    const existing = elementForItem(page, startSeg.items[0].index);
    if (existing) return { element: existing, offsets: existing._offsets || new Map() };
    await ensurePdfPageRendered(page.id);
    const paper = $(`#paper-${CSS.escape(page.id)}`);
    const source = paper && sourceCanvases.get(paper);
    const model = getTextModel(page);
    if (!source || !model) return null;
    const scan = pageScan(page, source);
    const geo = pageGeometry(page, source);
    if (geo.fixed.has(startSeg)) return null;
    const block = detectBlock(model, startSeg, scan, geo);
    const paras = block.paras;
    const items = paras.flatMap(para => para.lines.flatMap(line => line.items));
    if (items.some(item => isTextItemConverted(page, item.index))) return null;
    if (block.embedded) paras[0].colRight = Math.max(paras[0].right, cellRight(paras[0], scan, model));

    const ratio = scan.ratio;
    const left = Math.min(...paras.map(para => para.left));
    const right = Math.max(...paras.map(para => para.colRight));
    const offsets = new Map();
    const fontSpecs = [];
    let textLength = 0;
    const parts = paras.map(para => {
      const font = dominantFont(para);
      const fs = Math.round(para.fs * 100) / 100;
      const box = inkBox(para, scan, model);
      const colors = sampleParagraphColors(source, ratio, box);
      const content = paragraphContent(para, font);
      content.offsets.forEach((value, index) => offsets.set(index, { ...value, start: value.start + textLength }));
      textLength += content.text.length;
      const justify = para.lines.length >= 2 && para.lines.slice(0, -1).every(line => para.colRight - line.right <= 0.6 * para.fs);
      const lineHeight = Math.round((para.pitch / para.fs) * 1000) / 1000;
      const indent = para.firstLeft - para.bodyLeft;
      const pad = Math.max(0, para.bodyLeft - left);
      ['normal 400', 'normal 700', 'italic 400', `normal ${font.weight}`, `${font.italic ? 'italic' : 'normal'} ${font.weight}`]
        .forEach(variant => fontSpecs.push(`${variant} ${Math.round(fs)}px ${font.css}`));
      const style = `font-family:${font.css.replace(/"/g, "'")};font-size:${fs}px;font-weight:${font.weight};font-style:${font.italic ? 'italic' : 'normal'};color:${colors.text};line-height:${lineHeight};text-align:${justify ? 'justify' : 'left'}${indent ? `;text-indent:${Math.round(indent * 100) / 100}px` : ''}${pad ? `;padding-left:${Math.round(pad * 100) / 100}px` : ''}`;
      return { para, font, fs, box, colors, content, style, lineHeight };
    });
    const first = parts[0];
    const cut = block.embedded
      ? computeReflowCut(model, paras[0], source, ratio, page)
      : { cut: Math.max(...paras.map(para => para.bottom)) + 1, x0: 0, x1: page.width, free: 0 };

    if (options.history !== false) pushHistory();
    const element = createTextElement(page, {
      x: left,
      y: first.para.top,
      w: right - left + 1,
      h: Math.max(...paras.map(para => para.bottom)) - first.para.top,
      html: parts.map(part => `<div style="${part.style}">${part.content.html}</div>`).join(''),
      fontSize: first.fs,
      fontFamily: first.font.css,
      fontWeight: String(first.font.weight),
      fontStyle: first.font.italic ? 'italic' : 'normal',
      color: first.colors.text,
      background: 'transparent',
      lineHeight: first.lineHeight,
      textAlign: 'left'
    });
    element.reflow = {
      items: items.map(item => item.index),
      paras: parts.map(part => ({ box: part.box, lines: part.para.lines.length })),
      box: { x: left, y: Math.min(...paras.map(p => p.top)), w: right - left, h: Math.max(...paras.map(p => p.bottom)) - Math.min(...paras.map(p => p.top)) },
      embedded: block.embedded,
      cut: cut.cut,
      x0: cut.x0,
      x1: cut.x1,
      free: cut.free,
      bg: parts[0].colors.bg,
      baseH: 0
    };

    pendingReflow.add(element.id);
    page.elements.push(element);
    const node = renderElement(page, element);
    node.style.visibility = 'hidden';
    $('.overlay-layer', paper).append(node);
    const body = $('.element-body', node);
    try {
      await loadFontsFor(fontSpecs);
      const divs = [...body.children];
      divs.forEach((div, i) => calibrateParagraph(div, paras[i].lines.length));
      // Alinha a primeira linha de base de cada parágrafo com a do original.
      const baselineOf = div => {
        const marker = document.createElement('span');
        marker.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
        div.prepend(marker);
        const offset = marker.offsetTop;
        marker.remove();
        return offset;
      };
      element.y = paras[0].lines[0].baseline - baselineOf(divs[0]);
      divs.forEach((div, i) => {
        if (!i) return;
        const target = paras[i].lines[0].baseline - element.y;
        const delta = target - baselineOf(div);
        div.style.marginTop = `${Math.round(Math.max(0, delta) * 100) / 100}px`;
      });
      element.html = sanitizeUserHtml(body.innerHTML);
      applyElementGeometry(node, element);
      element.h = body.offsetHeight;
      element.reflow.baseH = element.h;
    } finally {
      pendingReflow.delete(element.id);
      node.style.visibility = '';
    }
    element._offsets = offsets;
    const indexSet = new Set(element.reflow.items.map(String));
    $$('.text-layer span').forEach(span => {
      if ((span.dataset.srcPage || span.closest('.paper')?.dataset.pageId) === page.id && indexSet.has(span.dataset.itemIndex)) span.classList.add('converted');
    });
    (paper._spans || []).forEach(span => { if (indexSet.has(span.dataset.itemIndex)) span.classList.add('converted'); });
    await scheduleFlowLayout();
    scheduleSessionSave();
    return { element, offsets };
  }

  // Célula de tabela: a largura vem das bordas verticais dos dois lados (o
  // recuo da esquerda vale também para a direita).
  function cellRight(para, scan, model) {
    const top = Math.floor(para.top) - 2;
    const bottom = Math.ceil(para.bottom) + 2;
    const own = new Set(para.lines);
    const obstacle = Math.min(scan.W, ...model.segments
      .filter(seg => !own.has(seg) && seg.left >= para.right - 0.5 && seg.bottom > para.top && seg.top < para.bottom)
      .map(seg => seg.left));
    const isBorder = c => {
      let rows = 0;
      let hits = 0;
      for (let y = top; y <= bottom; y++) {
        rows++;
        if (scan.ink[y * scan.cols + c]) hits++;
      }
      return rows > 0 && hits >= rows * 0.95;
    };
    const firstRight = Math.floor(para.right / scan.BW) + 1;
    let rightBorder = null;
    for (let c = firstRight; c < scan.cols && c * scan.BW < obstacle; c++) {
      if (isBorder(c)) { rightBorder = c * scan.BW; break; }
    }
    if (rightBorder == null) return para.colRight;
    let leftBorder = null;
    for (let c = Math.floor(para.left / scan.BW) - 1; c >= 0 && para.left - c * scan.BW < 6 * para.fs; c--) {
      if (isBorder(c)) { leftBorder = (c + 1) * scan.BW; break; }
    }
    const padding = leftBorder != null ? clamp(para.left - leftBorder, 2, 3 * para.fs) : 0.6 * para.fs;
    return Math.max(para.colRight, rightBorder - padding);
  }

  // Área do parágrafo pela tinta real: inclui acentos acima e descendentes abaixo
  // da altura estimada pela fonte, sem entrar nas linhas vizinhas.
  function inkBox(para, scan, model) {
    const own = new Set(para.lines);
    const x0 = para.left - 1;
    const x1 = para.right + 1;
    const others = model.segments.filter(seg => !own.has(seg) && seg.right > x0 && seg.left < x1);
    const taken = y => others.some(seg => y >= seg.top - 0.5 && y <= seg.bottom + 0.5);
    let top = para.top;
    let bottom = para.bottom;
    const reach = 0.45 * para.fs;
    while (top > para.top - reach && scan.rowInk(top - 1, x0, x1) && !taken(top - 1)) top -= 1;
    while (bottom < para.bottom + reach && scan.rowInk(bottom + 1, x0, x1) && !taken(bottom + 1)) bottom += 1;
    return { x: para.left, y: top, w: para.right - para.left, h: bottom - top };
  }

  function mainBody(element) {
    return $(`.editor-element[data-element-id="${CSS.escape(element.id)}"] > .element-body`);
  }

  // Posição no texto da caixa → nó de texto e deslocamento.
  function textPosition(root, offset) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    let last = null;
    while ((node = walker.nextNode())) {
      if (offset <= node.length) return { node, offset };
      offset -= node.length;
      last = node;
    }
    return last ? { node: last, offset: last.length } : { node: root, offset: root.childNodes.length };
  }

  // Clique num texto do PDF: vira editável com o cursor onde se clicou.
  async function editTextAtPoint(span, event) {
    const paper = span.closest('.paper');
    const page = getPage(span.dataset.srcPage || paper?.dataset.pageId);
    if (!page || page.type !== 'pdf') return;
    const model = getTextModel(page);
    const seg = model?.segOfItem.get(Number(span.dataset.itemIndex));
    if (!seg) return;
    const { clientX, clientY } = event;
    hideHoverBox();
    const result = await convertBlock(page, seg);
    if (!result) {
      showToast('Este trecho faz parte do cabeçalho, do rodapé ou de um desenho e não pode ser editado como texto.', 3200);
      return;
    }
    const range = document.caretRangeFromPoint?.(clientX, clientY);
    const body = range?.startContainer?.parentElement?.closest?.('.editor-element.flow > .element-body') || mainBody(result.element);
    if (!body) return;
    body.focus({ preventScroll: true });
    if (range && body.contains(range.startContainer)) {
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
    selectElement(page.id, result.element.id, false);
    showFormatBar(body);
  }

  // Ponta de uma seleção feita no texto da página: trecho do PDF e posição nele.
  function selectionEndpoint(container, offset, atEnd) {
    let node = container;
    if (node.nodeType !== Node.TEXT_NODE) {
      const child = node.childNodes[atEnd ? offset - 1 : offset];
      const span = (child?.nodeType === Node.TEXT_NODE ? child.parentElement : child)?.closest?.('.text-layer span');
      if (span) return { span, offset: atEnd ? span.textContent.length : 0 };
      const own = node.closest?.('.text-layer span');
      return own ? { span: own, offset: atEnd ? own.textContent.length : 0 } : null;
    }
    const span = node.parentElement?.closest('.text-layer span');
    return span ? { span, offset } : null;
  }

  // Seleção no texto da página + tecla: converte os blocos envolvidos e aplica
  // a edição (apagar, digitar por cima, Enter) dentro deles.
  async function editPageSelection(range, insert) {
    const spans = $$('.text-layer span', dom.pagesHost).filter(span => !span.classList.contains('converted') && range.intersectsNode(span));
    if (!spans.length) return false;
    const start = selectionEndpoint(range.startContainer, range.startOffset, false) || { span: spans[0], offset: 0 };
    const end = selectionEndpoint(range.endContainer, range.endOffset, true) || { span: spans[spans.length - 1], offset: spans[spans.length - 1].textContent.length };
    const spanPage = span => getPage(span.dataset.srcPage || span.closest('.paper')?.dataset.pageId);
    // Blocos na ordem em que aparecem.
    const blocks = [];
    for (const span of spans) {
      const page = spanPage(span);
      const seg = page?.type === 'pdf' ? getTextModel(page)?.segOfItem.get(Number(span.dataset.itemIndex)) : null;
      if (!seg) continue;
      if (blocks.some(block => block.page === page && block.items?.has(Number(span.dataset.itemIndex)))) continue;
      const existing = elementForItem(page, Number(span.dataset.itemIndex));
      if (existing) continue;
      const paper = $(`#paper-${CSS.escape(page.id)}`);
      const source = sourceCanvases.get(paper);
      if (!source) continue;
      const geo = pageGeometry(page, source);
      if (geo.fixed.has(seg)) continue;
      const detected = detectBlock(getTextModel(page), seg, pageScan(page, source), geo);
      blocks.push({ page, seg, items: new Set(detected.paras.flatMap(para => para.lines.flatMap(line => line.items.map(item => item.index)))) });
      if (blocks.length > 20) {
        showToast('Selecione um trecho menor (até cerca de 20 blocos de texto por vez).', 3200);
        return true;
      }
    }
    if (!blocks.length) return false;
    pushHistory();
    const converted = [];
    for (const block of blocks) {
      const result = await convertBlock(block.page, block.seg, { history: false });
      if (result) converted.push({ ...block, ...result });
    }
    if (!converted.length) return true;
    const position = (block, endpoint, fallback) => {
      if (!endpoint || spanPage(endpoint.span) !== block.page) return fallback;
      const info = block.offsets.get(Number(endpoint.span.dataset.itemIndex));
      if (!info || !block.items.has(Number(endpoint.span.dataset.itemIndex))) return fallback;
      return info.start + clamp(endpoint.offset - info.trim, 0, info.length);
    };
    let caret = null;
    for (let i = converted.length - 1; i >= 0; i--) {
      const block = converted[i];
      const body = mainBody(block.element);
      if (!body) continue;
      const length = body.textContent.length;
      const from = position(block, start, 0);
      const to = position(block, end, length);
      body.focus({ preventScroll: true });
      const a = textPosition(body, Math.min(from, to));
      const b = textPosition(body, Math.max(from, to));
      const selection = window.getSelection();
      const target = document.createRange();
      target.setStart(a.node, a.offset);
      target.setEnd(b.node, b.offset);
      selection.removeAllRanges();
      selection.addRange(target);
      if (!target.collapsed) document.execCommand('delete', false);
      if (i === 0) caret = body;
    }
    if (caret && insert) {
      if (insert === '\n') document.execCommand('insertParagraph', false);
      else document.execCommand('insertText', false, insert);
    }
    converted.forEach(block => {
      const body = mainBody(block.element);
      if (body) {
        block.element.html = sanitizeUserHtml(body.innerHTML);
        syncTailViews(block.element, body);
      }
    });
    if (caret) {
      selectElement(converted[0].page.id, converted[0].element.id, false);
      showFormatBar(caret);
    }
    scheduleSessionSave();
    return true;
  }

  // Contorno do bloco sob o mouse, como nos editores de PDF.
  let hoverKey = '';
  function showHoverBox(span) {
    const paper = span.closest('.paper');
    const page = getPage(span.dataset.srcPage || paper?.dataset.pageId);
    const model = page?.type === 'pdf' ? getTextModel(page) : null;
    const seg = model?.segOfItem.get(Number(span.dataset.itemIndex));
    const source = page && sourceCanvases.get($(`#paper-${CSS.escape(page.id)}`));
    if (!seg || !source || span.classList.contains('converted')) return hideHoverBox();
    const geo = pageGeometry(page, source);
    if (geo.fixed.has(seg)) return hideHoverBox();
    const key = `${page.id}:${seg.id}:${paper.id}`;
    if (key === hoverKey) return;
    hoverKey = key;
    model.blockCache ||= new Map();
    if (!model.blockCache.has(seg.id)) {
      const block = detectBlock(model, seg, pageScan(page, source), geo);
      model.blockCache.set(seg.id, new Set(block.paras.flatMap(para => para.lines.flatMap(line => line.items.map(item => String(item.index))))));
    }
    const indexes = model.blockCache.get(seg.id);
    const rects = $$('.text-layer span', paper)
      .filter(node => indexes.has(node.dataset.itemIndex) && (node.dataset.srcPage || paper.dataset.pageId) === page.id)
      .map(node => node.getBoundingClientRect())
      .filter(rect => rect.width > 0);
    if (!rects.length) return hideHoverBox();
    const zoom = viewScale();
    const origin = paper.getBoundingClientRect();
    const box = {
      left: (Math.min(...rects.map(r => r.left)) - origin.left) / zoom - 4,
      top: (Math.min(...rects.map(r => r.top)) - origin.top) / zoom - 3,
      right: (Math.max(...rects.map(r => r.right)) - origin.left) / zoom + 4,
      bottom: (Math.max(...rects.map(r => r.bottom)) - origin.top) / zoom + 3
    };
    let hover = $('.hover-box', paper);
    if (!hover) {
      hideHoverBox();
      hover = document.createElement('div');
      hover.className = 'hover-box';
      $('.overlay-layer', paper).append(hover);
    }
    Object.assign(hover.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.right - box.left}px`, height: `${box.bottom - box.top}px` });
  }

  function hideHoverBox() {
    hoverKey = '';
    $$('.hover-box').forEach(node => node.remove());
  }

  /* ── Figuras do PDF (imagens e desenhos) que viram imagens móveis ── */

  const figureCache = new Map(); // número da página original → Promise<[{x, y, w, h}]>

  function detectFigures(n) {
    if (!pdfDocument) return Promise.resolve([]);
    if (!figureCache.has(n)) figureCache.set(n, findFigures(n).catch(error => { console.warn(error); return []; }));
    return figureCache.get(n);
  }

  async function findFigures(n) {
    const OPS = window.pdfjsLib.OPS;
    const sourcePage = await pdfDocument.getPage(n);
    const viewport = sourcePage.getViewport({ scale: PDF_CSS_SCALE });
    const V = viewport.transform;
    const list = await sourcePage.getOperatorList();
    const W = viewport.width;
    const H = viewport.height;
    const items = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    let pending = null;
    let clipBox = null; // recorte atual (imagens costumam ser maiores que a área visível)
    const intersect = (a, b) => ({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });
    const clipped = item => {
      if (!clipBox) return item;
      const box = intersect(item, clipBox);
      return { ...item, ...box, x1: Math.max(box.x0, box.x1), y1: Math.max(box.y0, box.y1) };
    };
    const boxOf = (x0, y0, x1, y1) => {
      const M = PdfVector.mul(ctm, V);
      const points = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => PdfVector.apply(M, x, y));
      const xs = points.map(point => point[0]);
      const ys = points.map(point => point[1]);
      return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
    };
    const curves = new Set([OPS.curveTo, OPS.curveTo2, OPS.curveTo3]);
    const paints = new Set([OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
    const images = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject, OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObjectRepeat, OPS.paintSolidColorImageMask]);
    for (let i = 0; i < list.fnArray.length; i++) {
      const fn = list.fnArray[i];
      const args = list.argsArray[i];
      if (fn === OPS.save) stack.push({ ctm, clipBox });
      else if (fn === OPS.restore) { const saved = stack.pop(); if (saved) ({ ctm, clipBox } = saved); }
      else if (fn === OPS.transform) ctm = PdfVector.mul(args, ctm);
      else if (fn === OPS.paintFormXObjectBegin) {
        stack.push({ ctm, clipBox });
        if (Array.isArray(args?.[0]) || ArrayBuffer.isView(args?.[0])) ctm = PdfVector.mul([...args[0]], ctm);
      } else if (fn === OPS.paintFormXObjectEnd) { const saved = stack.pop(); if (saved) ({ ctm, clipBox } = saved); }
      else if (fn === OPS.constructPath) {
        // Caixa do caminho a partir das coordenadas (x, y) de cada comando.
        const pathOps = args?.[0] || [];
        const coords = args?.[1] || [];
        let k = 0;
        let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
        const add = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
        let curve = false;
        for (const op of pathOps) {
          if (op === OPS.rectangle) { add(coords[k], coords[k + 1]); add(coords[k] + coords[k + 2], coords[k + 1] + coords[k + 3]); k += 4; }
          else if (op === OPS.moveTo || op === OPS.lineTo) { add(coords[k], coords[k + 1]); k += 2; }
          else if (op === OPS.curveTo) { add(coords[k], coords[k + 1]); add(coords[k + 2], coords[k + 3]); add(coords[k + 4], coords[k + 5]); k += 6; curve = true; }
          else if (op === OPS.curveTo2 || op === OPS.curveTo3) { add(coords[k], coords[k + 1]); add(coords[k + 2], coords[k + 3]); k += 4; curve = true; }
        }
        pending = Number.isFinite(x0) ? { ...boxOf(x0, y0, x1, y1), curve } : null;
      } else if (paints.has(fn)) {
        if (pending) items.push(clipped(pending));
        pending = null;
      } else if (fn === OPS.clip || fn === OPS.eoClip) {
        if (pending) clipBox = clipBox ? intersect(clipBox, pending) : { ...pending };
      } else if (fn === OPS.endPath) pending = null;
      else if (images.has(fn)) items.push(clipped({ ...boxOf(0, 0, 1, 1), image: true }));
    }
    const usable = items.filter(item => {
      const w = item.x1 - item.x0;
      const h = item.y1 - item.y0;
      if (w * h > W * H * 0.4) return false;
      if ((w < 2 && h > H * 0.5) || (h < 2 && w > W * 0.6)) return false;
      return item.x1 > 0 && item.y1 > 0 && item.x0 < W && item.y0 < H;
    });
    // Agrupa o que se encosta (um desenho é feito de muitos traços).
    const parent = usable.map((_, index) => index);
    const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    const gap = 4;
    for (let i = 0; i < usable.length; i++) {
      for (let j = i + 1; j < usable.length; j++) {
        const a = usable[i];
        const b = usable[j];
        if (a.x0 - gap <= b.x1 && b.x0 - gap <= a.x1 && a.y0 - gap <= b.y1 && b.y0 - gap <= a.y1) parent[find(i)] = find(j);
      }
    }
    const groups = new Map();
    usable.forEach((item, index) => {
      const root = find(index);
      const group = groups.get(root) || { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, curves: 0, images: 0 };
      group.x0 = Math.min(group.x0, item.x0);
      group.y0 = Math.min(group.y0, item.y0);
      group.x1 = Math.max(group.x1, item.x1);
      group.y1 = Math.max(group.y1, item.y1);
      if (item.curve) group.curves++;
      if (item.image) group.images++;
      groups.set(root, group);
    });
    const page = state.pages.find(candidate => candidate.type === 'pdf' && candidate.sourcePageNumber === n);
    const segments = (page && getTextModel(page)?.segments) || [];
    const figures = [];
    groups.forEach(group => {
      const x0 = Math.max(0, group.x0);
      const y0 = Math.max(0, group.y0);
      const x1 = Math.min(W, group.x1);
      const y1 = Math.min(H, group.y1);
      const w = x1 - x0;
      const h = y1 - y0;
      if (w < 40 || h < 40 || w * h > W * H * 0.5) return;
      if (!group.images && group.curves < 2) return;
      // Quadros cheios de texto (tabelas, caixas de destaque) continuam sendo texto.
      const textArea = segments.reduce((sum, seg) => {
        const ix = Math.min(x1, seg.right) - Math.max(x0, seg.left);
        const iy = Math.min(y1, seg.bottom) - Math.max(y0, seg.top);
        return ix > 0 && iy > 0 ? sum + ix * iy : sum;
      }, 0);
      if (textArea > w * h * 0.3) return;
      // Uma folga para levar junto bordas e contornos desenhados em cima do limite.
      const pad = 3;
      const fx = Math.max(0, x0 - pad);
      const fy = Math.max(0, y0 - pad);
      figures.push({ x: fx, y: fy, w: Math.min(W, x1 + pad) - fx, h: Math.min(H, y1 + pad) - fy });
    });
    return figures;
  }

  // Ponto na tela → ponto na página original (a paginação pode ter movido as coisas).
  function displayToSource(page, paper, x, y) {
    const list = paper._paint?.list;
    if (list) {
      for (let i = list.length - 1; i >= 0; i--) {
        const e = list[i];
        if (x < e.x || x > e.x + e.w || y < e.y || y > e.y + e.h) continue;
        if (e.k !== 'src' || e.band) return null;
        return { n: e.n, x: e.sx + (x - e.x) * e.sw / e.w, y: e.sy + (y - e.y) * e.sh / e.h };
      }
      return null;
    }
    return page?.type === 'pdf' ? { n: page.sourcePageNumber, x, y } : null;
  }

  async function figureAtPoint(paper, event) {
    const page = getPage(paper.dataset.pageId);
    if (!page || !pdfDocument) return null;
    const zoom = viewScale();
    const origin = paper.getBoundingClientRect();
    const point = displayToSource(page, paper, (event.clientX - origin.left) / zoom, (event.clientY - origin.top) / zoom);
    if (!point) return null;
    const owner = state.pages.find(candidate => candidate.type === 'pdf' && candidate.sourcePageNumber === point.n);
    if (!owner) return null;
    const figures = await detectFigures(point.n);
    const covers = owner.covers || [];
    const figure = figures.find(box => point.x >= box.x && point.x <= box.x + box.w && point.y >= box.y && point.y <= box.y + box.h
      && !covers.some(cover => Math.abs(cover.box.x - box.x) < 1 && Math.abs(cover.box.y - box.y) < 1));
    return figure ? { owner, n: point.n, box: figure, paper, page } : null;
  }

  // Desenha só o recorte da figura, em alta resolução.
  async function renderFigureImage(n, box, bgHex) {
    const sourcePage = await pdfDocument.getPage(n);
    const k = clamp(2400 / Math.max(box.w, box.h), 1, 3);
    const viewport = sourcePage.getViewport({ scale: PDF_CSS_SCALE * k });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(box.w * k));
    canvas.height = Math.max(1, Math.round(box.h * k));
    const ctx = canvas.getContext('2d');
    await sourcePage.render({ canvasContext: ctx, viewport, transform: [1, 0, 0, 1, -box.x * k, -box.y * k], annotationMode: window.pdfjsLib.AnnotationMode?.DISABLE }).promise;
    // O fundo da página fica transparente: a figura pode passar por cima de outras coisas.
    const [R, G, B] = parseCssColor(bgHex || '#ffffff');
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const px = data.data;
    for (let i = 0; i < px.length; i += 4) {
      const d = Math.abs(px[i] - R) + Math.abs(px[i + 1] - G) + Math.abs(px[i + 2] - B);
      if (d < 30) px[i + 3] = d < 10 ? 0 : Math.round(px[i + 3] * (d - 10) / 20);
    }
    ctx.putImageData(data, 0, 0);
    return canvas.toDataURL('image/png');
  }

  async function convertFigure(hit) {
    const { owner, n, box } = hit;
    await ensurePdfPageRendered(owner.id);
    const ownerPaper = $(`#paper-${CSS.escape(owner.id)}`);
    const source = ownerPaper && sourceCanvases.get(ownerPaper);
    const bg = source ? pageScan(owner, source).bgHex : '#ffffff';
    const src = await renderFigureImage(n, box, bg);
    pushHistory();
    const element = {
      id: uid('image'), type: 'image', x: box.x, y: box.y, w: box.w, h: box.h,
      z: state.nextZ++, opacity: 1, rotation: 0, src, alt: 'Figura do PDF',
      pdfSource: { n, box: { ...box } }
    };
    owner.elements ||= [];
    owner.elements.push(element);
    owner.covers ||= [];
    owner.covers.push({ id: element.id, box: { ...box }, bg });
    $('.overlay-layer', ownerPaper)?.append(renderElement(owner, element));
    hideHoverBox();
    await runFlowLayoutNow();
    selectElement(owner.id, element.id);
    scheduleSessionSave();
    showToast('A figura agora pode ser movida, girada e redimensionada.', 2600);
  }

  async function showFigureHover(paper, event) {
    const hit = await figureAtPoint(paper, event);
    if (!hit) return hideHoverBox();
    const key = `figure:${hit.n}:${Math.round(hit.box.x)}:${Math.round(hit.box.y)}:${paper.id}`;
    if (key === hoverKey) return;
    // Mostra onde a figura está na tela.
    const list = paper._paint?.list;
    let rect = hit.box;
    if (list) {
      const e = [...list].reverse().find(entry => entry.k === 'src' && !entry.band && entry.n === hit.n
        && hit.box.x + hit.box.w / 2 >= entry.sx && hit.box.x + hit.box.w / 2 <= entry.sx + entry.sw
        && hit.box.y + 1 >= entry.sy - hit.box.h && hit.box.y <= entry.sy + entry.sh);
      if (e) rect = { x: e.x + (hit.box.x - e.sx) * e.w / e.sw, y: e.y + (hit.box.y - e.sy) * e.h / e.sh, w: hit.box.w * e.w / e.sw, h: hit.box.h * e.h / e.sh };
    }
    hideHoverBox();
    hoverKey = key;
    const hover = document.createElement('div');
    hover.className = 'hover-box figure';
    Object.assign(hover.style, { left: `${rect.x - 3}px`, top: `${rect.y - 3}px`, width: `${rect.w + 6}px`, height: `${rect.h + 6}px` });
    $('.overlay-layer', paper)?.append(hover);
  }

  function createThumbnailFromCanvas(page, sourceCanvas) {
    try {
      const width = 92;
      const height = Math.max(40, Math.round(width * page.height / page.width));
      const thumbCanvas = document.createElement('canvas');
      thumbCanvas.width = width;
      thumbCanvas.height = height;
      thumbCanvas.getContext('2d').drawImage(sourceCanvas, 0, 0, width, height);
      page.thumb = thumbCanvas.toDataURL('image/jpeg', 0.72);
      const preview = $(`.page-thumb[data-page-id="${CSS.escape(page.id)}"] .thumb-preview`);
      if (preview) {
        preview.classList.remove('blank');
        preview.innerHTML = '';
        const image = new Image();
        image.src = page.thumb;
        image.alt = '';
        preview.append(image);
      }
    } catch (error) {
      console.warn('Não foi possível criar miniatura.', error);
    }
  }

  function setCurrentPage(pageId, scroll = false) {
    if (!getPage(pageId)) return;
    state.currentPageId = pageId;
    $$('.paper.current-page').forEach(node => node.classList.remove('current-page'));
    $(`#paper-${CSS.escape(pageId)}`)?.classList.add('current-page');
    $$('.page-thumb').forEach(node => node.classList.toggle('active', node.dataset.pageId === pageId));
    updatePageSettingsUI();
    updatePagesToggle();
    if (scroll) scrollToPage(pageId);
  }

  // Celular: botão "Páginas" da barra de baixo mostra "3/58" e abre a gaveta.
  function updatePagesToggle() {
    const label = $('#pagesToggleLabel');
    if (!label) return;
    const index = getCurrentPageIndex();
    label.textContent = state.pages.length > 1 && index >= 0 ? `${index + 1}/${state.pages.length}` : 'Páginas';
  }

  function setPagesDrawer(open) {
    const isOpen = Boolean(open) && state.pages.length > 0 && compactQuery.matches;
    dom.app.classList.toggle('pages-open', isOpen);
    $('#pagesToggleBtn')?.setAttribute('aria-expanded', String(isOpen));
    if (isOpen) $('.page-thumb.active')?.scrollIntoView({ block: 'center' });
  }

  function updatePageSelectionUI() {
    if (!state.currentPageId && state.pages[0]) state.currentPageId = state.pages[0].id;
    if (state.currentPageId) setCurrentPage(state.currentPageId, false);
  }

  function scrollToPage(pageId, smooth = true) {
    const shell = $(`#shell-${CSS.escape(pageId)}`);
    if (!shell) return;
    setCurrentPage(pageId, false);
    shell.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
  }

  function updatePageSettingsUI() {
    const page = getPage();
    const index = getCurrentPageIndex();
    const isContinuation = page?.type === 'continuation';
    $('#movePageUpBtn').disabled = index <= 0 || isContinuation;
    $('#movePageDownBtn').disabled = index >= state.pages.length - 1 || isContinuation;
    $('#deletePageBtn').disabled = !state.pages.length || isContinuation;
    $('#duplicatePageBtn').disabled = !state.pages.length || isContinuation;
  }


  function renderElement(page, element) {
    const node = document.createElement('div');
    node.className = 'editor-element';
    node.dataset.elementId = element.id;
    node.dataset.pageId = page.id;
    node.dataset.type = element.type;
    applyElementGeometry(node, element);

    let body;
    if (element.type === 'text') {
      body = document.createElement('div');
      body.className = 'element-body';
      body.contentEditable = state.mode === 'edit' ? 'true' : 'false';
      body.spellcheck = true;
      body.innerHTML = sanitizeUserHtml(element.html || '');
      applyTextElementStyle(body, element);
      body.addEventListener('focus', () => {
        activeFlowEditor = body;
        selectElement(page.id, element.id, false);
      });
      body.addEventListener('input', () => {
        element.html = sanitizeUserHtml(body.innerHTML);
        if (element.reflow) {
          syncTailViews(element);
          scheduleCaretHandoff();
        }
        scheduleSessionSave();
      });
      body.addEventListener('paste', event => handlePlainPaste(event, body));
    } else if (element.type === 'image') {
      body = new Image();
      body.className = 'element-body';
      body.src = element.src;
      body.alt = element.alt || '';
    } else {
      body = document.createElement('div');
      body.className = 'element-body';
      body.style.background = element.fill || (element.type === 'highlight' ? '#ffe45c' : '#ffffff');
      body.style.border = element.border || 'none';
      body.style.borderRadius = `${element.radius || 0}px`;
    }

    const dragHandle = document.createElement('span');
    dragHandle.className = 'drag-handle';
    dragHandle.textContent = '⋮';
    dragHandle.title = 'Arrastar';
    const resizeHandle = document.createElement('span');
    resizeHandle.className = 'resize-handle';
    resizeHandle.title = 'Redimensionar';
    const rotateHandle = document.createElement('span');
    rotateHandle.className = 'rotate-handle';
    rotateHandle.title = 'Girar (Shift: de 15 em 15°)';
    rotateHandle.textContent = '↻';
    node.append(body, dragHandle, resizeHandle, rotateHandle);

    const press = (event, drag, viaHandle) => {
      if (state.mode !== 'edit' || event._elementPress) return;
      event._elementPress = true;
      const wasSelected = selectedElementId === element.id && node.classList.contains('selected');
      // No toque, um elemento ainda não selecionado só se seleciona com um toque
      // (dedo sai sem arrastar): passar o dedo por cima dele rola a página.
      // Já selecionado, ele se arrasta.
      if (event.pointerType === 'touch' && !wasSelected && !viaHandle) {
        onTouchTap(event, () => selectElement(page.id, element.id, element.type !== 'text'));
        return;
      }
      selectElement(page.id, element.id, element.type !== 'text');
      if (drag) startElementDrag(event, page, element, node);
    };
    node.addEventListener('pointerdown', event => {
      const viaHandle = event.target === dragHandle;
      press(event, viaHandle || (element.type !== 'text' && event.target === node), viaHandle);
    });
    body.addEventListener('pointerdown', event => press(event, element.type !== 'text', false));
    resizeHandle.addEventListener('pointerdown', event => startElementResize(event, page, element, node));
    rotateHandle.addEventListener('pointerdown', event => startElementRotate(event, page, element, node));
    if (element.reflow) {
      node.classList.add('flow');
      observeReflowNode(node);
    }
    return node;
  }

  function applyElementGeometry(node, element) {
    // _offsetY: elemento mostrado na página de continuação; _clip: parágrafo dividido no fim da folha.
    node.style.left = `${element.x}px`;
    node.style.top = `${element.y + (node._offsetY || 0)}px`;
    node.style.width = `${element.w}px`;
    node.style.height = element.reflow ? (node._clip != null ? `${node._clip}px` : 'auto') : `${element.h}px`;
    // O recorte também como overflow: o exportador em imagem ignora clip-path.
    if (element.reflow) node.style.overflow = node._clip != null ? 'hidden' : '';
    if (element.reflow && node.firstChild) node.firstChild.style.clipPath = node._clip != null ? `inset(0 0 calc(100% - ${node._clip}px) 0)` : '';
    node.style.opacity = String(element.opacity ?? 1);
    node.style.zIndex = String(element.z ?? 1);
    node.style.transform = element.rotation ? `rotate(${element.rotation}deg)` : '';
  }

  function applyTextElementStyle(body, element) {
    const style = element.style || {};
    body.style.fontFamily = style.fontFamily || 'Arial, sans-serif';
    body.style.fontSize = `${style.fontSize || 12}px`;
    body.style.fontWeight = style.fontWeight || '400';
    body.style.fontStyle = style.fontStyle || 'normal';
    body.style.textDecoration = style.textDecoration || 'none';
    body.style.textAlign = style.textAlign || 'left';
    body.style.color = style.color || '#111111';
    body.style.background = style.background ?? 'transparent';
    body.style.lineHeight = String(style.lineHeight || 1.2);
    body.style.letterSpacing = style.letterSpacing ? `${style.letterSpacing}px` : '';
    body.style.textIndent = style.textIndent ? `${style.textIndent}px` : '';
    body.style.paddingLeft = style.paddingLeft ? `${style.paddingLeft}px` : '';
  }

  function createTextElement(page, overrides = {}) {
    const width = overrides.w || Math.min(260, page.width - 80);
    const height = overrides.h || 62;
    return {
      id: uid('text'),
      type: 'text',
      x: overrides.x ?? Math.max(30, (page.width - width) / 2),
      y: overrides.y ?? 90,
      w: width,
      h: height,
      z: state.nextZ++,
      opacity: overrides.opacity ?? 1,
      rotation: overrides.rotation || 0,
      html: overrides.html ?? 'Novo texto',
      style: {
        fontFamily: overrides.fontFamily || $('#fontFamily').value || 'Arial, sans-serif',
        fontSize: overrides.fontSize || Number($('#fontSize').value || 12),
        fontWeight: overrides.fontWeight || '400',
        fontStyle: overrides.fontStyle || 'normal',
        textDecoration: overrides.textDecoration || 'none',
        textAlign: overrides.textAlign || 'left',
        color: overrides.color || $('#textColor').value || '#111111',
        background: overrides.background ?? 'transparent',
        lineHeight: overrides.lineHeight || 1.2
      }
    };
  }

  function addElementToCurrentPage(element) {
    const page = getPage();
    if (!page) return;
    pushHistory();
    page.elements ||= [];
    page.elements.push(element);
    const overlay = $(`#paper-${CSS.escape(page.id)} .overlay-layer`);
    overlay?.append(renderElement(page, element));
    selectElement(page.id, element.id);
    scheduleSessionSave();
  }

  function addTextElement(pageId = state.currentPageId) {
    const page = getPage(pageId);
    if (!page) return;
    setCurrentPage(page.id, false);
    const element = createTextElement(page, { y: findVisibleInsertionY(page) });
    element.x = findVisibleInsertionX(page, element.w, element.x);
    addElementToCurrentPage(element);
    requestAnimationFrame(() => {
      const body = $(`.editor-element[data-element-id="${CSS.escape(element.id)}"] .element-body`);
      body?.focus();
      selectAllContent(body);
    });
  }

  function addWhiteoutElement() {
    const page = getPage();
    if (!page) return;
    addElementToCurrentPage({
      id: uid('cover'), type: 'rect', x: findVisibleInsertionX(page, 240, 80), y: findVisibleInsertionY(page), w: 240, h: 38,
      z: state.nextZ++, opacity: 1, rotation: 0, fill: '#ffffff', border: 'none', radius: 0
    });
  }

  function addHighlightElement() {
    const page = getPage();
    if (!page) return;
    addElementToCurrentPage({
      id: uid('highlight'), type: 'highlight', x: findVisibleInsertionX(page, 250, 80), y: findVisibleInsertionY(page), w: 250, h: 28,
      z: state.nextZ++, opacity: .38, rotation: 0, fill: '#ffe45c', border: 'none', radius: 2
    });
  }

  function findVisibleInsertionY(page) {
    const shell = $(`#shell-${CSS.escape(page.id)}`);
    if (!shell) return 90;
    const shellRect = shell.getBoundingClientRect();
    const workspaceRect = dom.workspace.getBoundingClientRect();
    const visibleTop = clamp((workspaceRect.top - shellRect.top) / viewScale() + 70, 40, page.height - 130);
    return visibleTop;
  }

  // Com zoom alto (celular), a página não cabe de lado: o elemento novo nasce
  // na parte visível. Com a página inteira à vista, fica onde sempre ficou.
  function findVisibleInsertionX(page, width, preferred) {
    const shell = $(`#shell-${CSS.escape(page.id)}`);
    if (!shell) return preferred;
    const shellRect = shell.getBoundingClientRect();
    const view = dom.workspace.getBoundingClientRect();
    const zoom = viewScale();
    const left = (Math.max(view.left, shellRect.left) - shellRect.left) / zoom;
    const right = (Math.min(view.right, shellRect.right) - shellRect.left) / zoom;
    if (right - left >= page.width - 1 || right <= left) return preferred;
    if (preferred >= left + 8 && preferred + width <= right - 8) return preferred;
    return clamp((left + right) / 2 - width / 2, 0, Math.max(0, page.width - width));
  }

  async function addImageFromFile(file, pageId = imageInsertTargetPageId || state.currentPageId) {
    if (!file) return;
    const page = getPage(pageId);
    if (!page) return;
    const dataUrl = await readFileAsDataURL(file);
    const dimensions = await getImageDimensions(dataUrl);
    const maxW = Math.min(360, page.width - 80);
    const maxH = 260;
    const ratio = Math.min(maxW / dimensions.width, maxH / dimensions.height, 1);
    const w = Math.max(40, dimensions.width * ratio);
    const h = Math.max(40, dimensions.height * ratio);
    setCurrentPage(page.id, false);
    addElementToCurrentPage({
      id: uid('image'), type: 'image', x: findVisibleInsertionX(page, w, Math.max(30, (page.width - w) / 2)), y: findVisibleInsertionY(page),
      w, h, z: state.nextZ++, opacity: 1, rotation: 0, src: dataUrl, alt: file.name || 'Imagem'
    });
  }

  function getImageDimensions(src) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
      image.onerror = () => reject(new Error('Imagem inválida.'));
      image.src = src;
    });
  }

  function selectAllContent(node) {
    if (!node) return;
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function selectElement(pageId, elementId, showToolbar = true) {
    selectedElementId = elementId;
    setCurrentPage(pageId, false);
    $$('.editor-element.selected').forEach(node => node.classList.remove('selected'));
    const node = $(`.editor-element[data-element-id="${CSS.escape(elementId)}"]`);
    node?.classList.add('selected');
    updateSelectionInspector();
    const element = getElement(elementId)?.element;
    if (element?.type === 'text') {
      dom.pageFloatToolbar.classList.add('hidden');
      if (showToolbar) showFormatBar($('.element-body', node));
    } else {
      hideFormatBar();
      if (showToolbar) positionFloatToolbar(node);
    }
  }


  function clearSelection() {
    selectedElementId = null;
    $$('.editor-element.selected').forEach(node => node.classList.remove('selected'));
    dom.pageFloatToolbar.classList.add('hidden');
    hideFormatBar();
  }


  function positionFloatToolbar(node) {
    if (!node) {
      dom.pageFloatToolbar.classList.add('hidden');
      return;
    }
    dom.pageFloatToolbar.classList.remove('hidden');
    const rect = node.getBoundingClientRect();
    const width = dom.pageFloatToolbar.offsetWidth || 220;
    const left = clamp(rect.left + rect.width / 2 - width / 2, 10, window.innerWidth - width - 10);
    const toolbarHeight = dom.pageFloatToolbar.offsetHeight || 42;
    const bottomBar = $('.toolbar-insert');
    const limit = (bottomBar && getComputedStyle(bottomBar).position === 'fixed' ? bottomBar.getBoundingClientRect().top : window.innerHeight) - toolbarHeight - 8;
    const topLimit = dom.workspace.getBoundingClientRect().top + 8;
    // Acima da alça de girar (maior no toque); se não couber, logo abaixo.
    const handle = $('.rotate-handle', node);
    const handleRect = handle && getComputedStyle(handle).display !== 'none' ? handle.getBoundingClientRect() : null;
    const highest = Math.min(rect.top, handleRect?.top ?? rect.top);
    const lowest = Math.max(rect.bottom, handleRect?.bottom ?? rect.bottom);
    const above = highest - toolbarHeight - 10;
    const top = above >= topLimit ? above : clamp(lowest + 14, topLimit, limit);
    dom.pageFloatToolbar.style.left = `${left}px`;
    dom.pageFloatToolbar.style.top = `${top}px`;
  }

  // Barra de formatação: aparece junto do texto que está sendo editado.
  function showFormatBar(body) {
    if (!body) return;
    const holder = body.closest('.editor-element');
    const id = holder?.dataset.elementId || holder?.dataset.tailOf;
    const element = id ? getElement(id)?.element : null;
    const action = $('#formatActionBtn');
    action.classList.toggle('hidden', !element);
    if (element) {
      action.textContent = element.reflow ? 'Restaurar original' : 'Excluir caixa';
      action.title = element.reflow ? 'Desfaz as edições deste bloco e volta ao texto original do PDF' : 'Remove esta caixa de texto';
    }
    dom.formatBar.classList.remove('hidden');
    dom.formatBar._target = body;
    document.body.classList.add('editing-text');
    setPagesDrawer(false);
    positionFormatBar();
    syncFormatBarFromSelection();
  }

  function hideFormatBar() {
    dom.formatBar.classList.add('hidden');
    dom.formatBar._target = null;
    document.body.classList.remove('editing-text');
  }

  // Fica centralizada logo abaixo da barra superior: nunca cobre o texto editado.
  function positionFormatBar() {
    const body = dom.formatBar._target;
    if (!body || !body.isConnected || dom.formatBar.classList.contains('hidden')) return;
    const area = dom.workspace.getBoundingClientRect();
    const width = dom.formatBar.offsetWidth || 460;
    dom.formatBar.style.left = `${Math.max(area.left + 10, area.left + (area.width - width) / 2)}px`;
    dom.formatBar.style.top = `${area.top + 10}px`;
  }


  // Mostra na barra a fonte, o tamanho e a cor do ponto onde está o cursor.
  function syncFormatBarFromSelection() {
    if (dom.formatBar.classList.contains('hidden')) return;
    const selection = window.getSelection();
    if (!selection.rangeCount) return;
    let node = selection.getRangeAt(0).startContainer;
    if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
    if (!node?.closest?.('.element-body, .flow-editor')) return;
    const style = getComputedStyle(node);
    const family = style.fontFamily.split(',')[0].replace(/["']/g, '').trim();
    $('#fontFamily').value = [...$('#fontFamily').options].some(option => option.value === family) ? family : '';
    $('#fontSize').value = String(Math.round(parseFloat(style.fontSize) * 2) / 2);
    $('#textColor').value = toHexColor(style.color);
  }


  function updateSelectionInspector() {
    const element = getElement()?.element;
    if (element && element.type !== 'text') $('#fillColor').value = toHexColor(element.fill || '#ffffff');
  }


  function findSelectValue(select, value) {
    return [...select.options].find(option => option.value === value)?.value || '';
  }

  function toHexColor(value) {
    if (!value || value === 'transparent') return '#ffffff';
    if (/^#[0-9a-f]{6}$/i.test(value)) return value;
    const match = value.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
    if (!match) return '#ffffff';
    return `#${[match[1], match[2], match[3]].map(number => Number(number).toString(16).padStart(2, '0')).join('')}`;
  }

  function startElementDrag(event, page, element, node) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    node.setPointerCapture?.(event.pointerId);
    pushHistory();
    pointerOperation = {
      type: 'drag', pointerId: event.pointerId, node, page, element,
      startX: event.clientX, startY: event.clientY, x: element.x, y: element.y
    };
    listenPointerOperation();
  }

  // Ação de um toque com o dedo: só vale se o dedo sair quase no mesmo lugar e o
  // navegador não tiver assumido o gesto para rolar (pointercancel).
  function onTouchTap(event, action) {
    const { pointerId, clientX, clientY } = event;
    const done = end => {
      if (end.pointerId !== pointerId) return;
      window.removeEventListener('pointerup', done, true);
      window.removeEventListener('pointercancel', done, true);
      if (end.type === 'pointerup' && !multiTouch && Math.hypot(end.clientX - clientX, end.clientY - clientY) < 12) action(end);
    };
    window.addEventListener('pointerup', done, true);
    window.addEventListener('pointercancel', done, true);
  }

  function listenPointerOperation() {
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerOperationEnd);
    window.addEventListener('pointercancel', onPointerOperationEnd);
  }

  function onPointerOperationEnd(event) {
    if (pointerOperation && event.pointerId !== pointerOperation.pointerId) return;
    endPointerOperation();
  }

  function startElementResize(event, page, element, node) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    node.setPointerCapture?.(event.pointerId);
    pushHistory();
    pointerOperation = {
      type: 'resize', pointerId: event.pointerId, node, page, element,
      startX: event.clientX, startY: event.clientY, w: element.w, h: element.h
    };
    listenPointerOperation();
  }

  function startElementRotate(event, page, element, node) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    node.setPointerCapture?.(event.pointerId);
    pushHistory();
    const rect = node.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    pointerOperation = {
      type: 'rotate', pointerId: event.pointerId, node, page, element, cx, cy,
      startAngle: Math.atan2(event.clientY - cy, event.clientX - cx), rotation: Number(element.rotation) || 0
    };
    listenPointerOperation();
  }

  function normalizeAngle(value) {
    const angle = ((value % 360) + 360) % 360;
    return angle > 180 ? angle - 360 : angle;
  }

  function rotateSelectedElement(step = 90) {
    const result = getElement();
    if (!result || result.element.reflow) return;
    pushHistory();
    const { element } = result;
    element.rotation = normalizeAngle(Math.round(((Number(element.rotation) || 0) + step) / step) * step);
    const node = $(`.editor-element[data-element-id="${CSS.escape(element.id)}"]`);
    if (node) {
      applyElementGeometry(node, element);
      positionFloatToolbar(node);
    }
    scheduleSessionSave();
  }

  function onPointerMove(event) {
    if (!pointerOperation || event.pointerId !== pointerOperation.pointerId) return;
    const op = pointerOperation;
    if (op.type === 'rotate') {
      const angle = Math.atan2(event.clientY - op.cy, event.clientX - op.cx);
      let rotation = op.rotation + (angle - op.startAngle) * 180 / Math.PI;
      rotation = event.shiftKey ? Math.round(rotation / 15) * 15 : Math.round(rotation * 2) / 2;
      // Encosta no reto quando passa perto.
      const nearest = Math.round(rotation / 90) * 90;
      if (!event.shiftKey && Math.abs(rotation - nearest) < 2) rotation = nearest;
      op.element.rotation = normalizeAngle(rotation);
      applyElementGeometry(op.node, op.element);
      return;
    }
    const zoom = state.zoom || 1;
    const dx = (event.clientX - op.startX) / zoom;
    const dy = (event.clientY - op.startY) / zoom;
    // Elementos mostrados na continuação têm y além da altura da página de origem.
    const onContinuation = Boolean(op.node._offsetY);
    if (op.type === 'drag') {
      op.element.x = clamp(op.x + dx, 0, op.page.width - op.element.w);
      op.element.y = clamp(op.y + dy, 0, onContinuation ? Infinity : op.page.height - op.element.h);
    } else {
      op.element.w = clamp(op.w + dx, 12, op.page.width - op.element.x);
      if (!op.element.reflow) op.element.h = clamp(op.h + dy, 12, onContinuation ? Infinity : op.page.height - op.element.y);
    }
    applyElementGeometry(op.node, op.element);
    updateSelectionInspector();
    positionFloatToolbar(op.node);
  }

  function endPointerOperation() {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerOperationEnd);
    window.removeEventListener('pointercancel', onPointerOperationEnd);
    if (!pointerOperation) return;
    const node = pointerOperation.node;
    if (pdfDocument) scheduleFlowLayout();
    pointerOperation = null;
    if (node?.isConnected && node.classList.contains('selected') && node.dataset.type !== 'text') positionFloatToolbar(node);
    scheduleSessionSave();
  }

  function deleteSelectedElement() {
    const result = getElement();
    if (!result) return;
    pushHistory();
    const { page, element } = result;
    const node = $(`.editor-element[data-element-id="${CSS.escape(element.id)}"]`);
    if (node && element.reflow) reflowObserver?.unobserve($('.element-body', node));
    page.elements = page.elements.filter(item => item.id !== element.id);
    // O texto original volta para a página (e a paginação o recoloca no lugar).
    const restored = new Set((element.reflow ? element.reflow.items : element.sourceTextItem != null ? [element.sourceTextItem] : []).map(String));
    const paper = $(`#paper-${CSS.escape(page.id)}`);
    [...(paper?._spans || []), ...$$('.text-layer span')].forEach(span => {
      if ((span.dataset.srcPage || span.closest('.paper')?.dataset.pageId || page.id) === page.id && restored.has(span.dataset.itemIndex)) span.classList.remove('converted');
    });
    node?.remove();
    $$(`.tail-view[data-tail-of="${CSS.escape(element.id)}"]`).forEach(tail => tail.remove());
    if (element.reflow) scheduleFlowLayout();
    clearSelection();
    scheduleSessionSave();
  }


  function duplicateSelectedElement() {
    const result = getElement();
    if (!result) return;
    pushHistory();
    const { page, element } = result;
    const clone = deepClone(element);
    clone.id = uid(element.type);
    // A cópia é uma caixa de texto comum: não cobre nem empurra o texto original.
    delete clone.reflow;
    delete clone.sourceTextItem;
    clone.x = clamp(clone.x + 14, 0, page.width - clone.w);
    clone.y = clamp(clone.y + 14, 0, page.height - clone.h);
    clone.z = state.nextZ++;
    page.elements.push(clone);
    const overlay = $(`#paper-${CSS.escape(page.id)} .overlay-layer`);
    overlay?.append(renderElement(page, clone));
    selectElement(page.id, clone.id);
    scheduleSessionSave();
  }

  function applyFormatting(command, value) {
    const result = getElement();
    // Caixa de texto inserida: o estilo vale para a caixa inteira. Blocos do PDF e
    // páginas A4 são texto rico: o estilo vale para a seleção (ou a palavra/parágrafo).
    if (result?.element.type === 'text' && !result.element.reflow) {
      const { element } = result;
      const style = element.style ||= {};
      if (command === 'fontFamily') style.fontFamily = value;
      if (command === 'fontSize') style.fontSize = Number(value);
      if (command === 'color') style.color = value;
      if (command === 'background') style.background = value;
      if (command === 'bold') style.fontWeight = style.fontWeight === '700' ? '400' : '700';
      if (command === 'italic') style.fontStyle = style.fontStyle === 'italic' ? 'normal' : 'italic';
      if (command === 'underline') style.textDecoration = style.textDecoration === 'underline' ? 'none' : 'underline';
      if (command === 'align') {
        const sequence = ['left', 'center', 'right', 'justify'];
        style.textAlign = sequence[(sequence.indexOf(style.textAlign || 'left') + 1) % sequence.length];
      }
      const body = $(`.editor-element[data-element-id="${CSS.escape(element.id)}"] .element-body`);
      if (body) applyTextElementStyle(body, element);
      syncTailViews(element);
      scheduleSessionSave();
      updateSelectionInspector();
      return;
    }

    if (!activeFlowEditor || !activeFlowEditor.isConnected) return;
    restoreSavedRange();
    activeFlowEditor.focus();
    if (command === 'bold' || command === 'italic' || command === 'underline') document.execCommand(command, false);
    else if (command === 'align') cycleFlowAlignment();
    else if (command === 'fontFamily') { if (value) document.execCommand('fontName', false, value.split(',')[0].replace(/["']/g, '')); }
    else if (command === 'color') document.execCommand('foreColor', false, value);
    else if (command === 'background') document.execCommand('hiliteColor', false, value);
    else if (command === 'fontSize') applyExactFontSize(Number(value));
    syncActiveEditorToState();
  }

  function cycleFlowAlignment() {
    const node = getSelectionContainer();
    const current = node ? getComputedStyle(node).textAlign : 'left';
    const sequence = ['left', 'center', 'right', 'justify'];
    const next = sequence[(sequence.indexOf(current) + 1) % sequence.length];
    const command = { left: 'justifyLeft', center: 'justifyCenter', right: 'justifyRight', justify: 'justifyFull' }[next];
    document.execCommand(command, false);
  }

  function applyExactFontSize(size) {
    if (!Number.isFinite(size)) return;
    document.execCommand('fontSize', false, '7');
    activeFlowEditor.querySelectorAll('font[size="7"]').forEach(font => {
      const span = document.createElement('span');
      span.style.fontSize = `${size}px`;
      span.innerHTML = font.innerHTML;
      font.replaceWith(span);
    });
  }

  function getSelectionContainer() {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return null;
    let node = selection.getRangeAt(0).commonAncestorContainer;
    if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
    return node;
  }

  function saveSelectionRange() {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    const container = range.commonAncestorContainer.nodeType === Node.TEXT_NODE ? range.commonAncestorContainer.parentElement : range.commonAncestorContainer;
    if (container?.closest?.('.flow-editor, .editor-element[data-type="text"] .element-body')) savedRange = range.cloneRange();
  }

  function restoreSavedRange() {
    if (!savedRange) return;
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(savedRange);
  }

  function syncActiveEditorToState() {
    if (!activeFlowEditor) return;
    const paper = activeFlowEditor.closest('.paper');
    const page = getPage(paper?.dataset.pageId);
    if (!page) return;
    if (activeFlowEditor.classList.contains('flow-editor')) page.html = sanitizeUserHtml(activeFlowEditor.innerHTML);
    else {
      const holder = activeFlowEditor.closest('.editor-element');
      const id = holder?.dataset.elementId || holder?.dataset.tailOf;
      const owner = getPage(holder?.dataset.pageId) || page;
      const element = owner.elements.find(item => item.id === id);
      if (element) {
        element.html = sanitizeUserHtml(activeFlowEditor.innerHTML);
        const main = $(`.editor-element[data-element-id="${CSS.escape(element.id)}"] .element-body`);
        if (main && main !== activeFlowEditor) main.innerHTML = element.html;
        if (element.reflow) syncTailViews(element);
      }
    }
    scheduleSessionSave();
  }

  function applyFillColor(value) {
    const result = getElement();
    if (!result) {
      applyFormatting('background', value);
      return;
    }
    const { element } = result;
    if (element.type === 'text') applyFormatting('background', value);
    else {
      element.fill = value;
      const body = $(`.editor-element[data-element-id="${CSS.escape(element.id)}"] .element-body`);
      if (body) body.style.background = value;
      scheduleSessionSave();
    }
  }

  async function openPdfFile(file) {
    if (!file) return;
    if (!window.pdfjsLib) {
      showToast('O mecanismo PDF.js não foi carregado.');
      return;
    }
    if (!(await confirmDocumentReplacement())) {
      dom.pdfFileInput.value = '';
      return;
    }

    setProgress('Abrindo PDF', 'Lendo o arquivo…', 3);
    try {
      const buffer = await file.arrayBuffer();
      pdfBuffer = buffer.slice(0);
      const loadingTask = window.pdfjsLib.getDocument({
        data: new Uint8Array(buffer.slice(0)),
        cMapUrl: 'vendor/cmaps/',
        cMapPacked: true,
        standardFontDataUrl: 'vendor/standard_fonts/'
      });
      pdfDocument = await loadingTask.promise;
      softBoundaryCache.clear();
      figureCache.clear();

      const newState = createEmptyState();
      newState.title = file.name.replace(/\.pdf$/i, '') || 'Documento PDF';
      newState.fileName = file.name;
      newState.sourceType = 'pdf';
      newState.mode = 'edit';
      newState.pages = [];

      for (let i = 1; i <= pdfDocument.numPages; i++) {
        updateProgress(`Preparando página ${i} de ${pdfDocument.numPages}`, 5 + (i / pdfDocument.numPages) * 45);
        const sourcePage = await pdfDocument.getPage(i);
        const viewport = sourcePage.getViewport({ scale: PDF_CSS_SCALE });
        newState.pages.push({
          id: uid('page'), type: 'pdf', sourcePageNumber: i,
          width: viewport.width, height: viewport.height,
          originalWidthPt: viewport.width / PDF_CSS_SCALE,
          originalHeightPt: viewport.height / PDF_CSS_SCALE,
          elements: [], thumb: null
        });
      }
      newState.currentPageId = newState.pages[0]?.id || null;
      adaptZoomToScreen(newState);
      state = newState;
      updateProgress('Montando o editor…', 60);
      renderDocument({ scrollToCurrent: false });
      await ensurePdfPageRendered(state.currentPageId);
      updateProgress('Documento pronto', 100);
      await saveSessionNow();
      hideProgress();
      showToast(`${pdfDocument.numPages} página(s) carregada(s).`);
    } catch (error) {
      console.error(error);
      hideProgress();
      showToast('Não foi possível abrir esse PDF.', 3500);
    } finally {
      dom.pdfFileInput.value = '';
    }
  }

  async function showNewDocumentDialog() {
    if (await confirmDocumentReplacement()) dom.newDocumentDialog.showModal();
  }

  async function createNewDocumentFromDialog() {
    const title = $('#newDocumentTitle').value.trim() || 'Documento sem título';
    const pageCount = clamp(Number($('#newDocumentPages').value || 1), 1, 100);
    const marginPreset = $('#newDocumentMargins').value;
    const lineHeight = Number($('#newDocumentLineHeight').value || 1.5);

    pdfDocument = null;
    pdfBuffer = null;
    state = createEmptyState();
    state.title = title;
    state.fileName = `${cleanFileName(title)}.pdf`;
    state.sourceType = 'blank';
    state.mode = 'edit';
    state.pages = Array.from({ length: pageCount }, () => createBlankPage({ marginPreset, lineHeight }));
    state.currentPageId = state.pages[0].id;
    adaptZoomToScreen(state);
    dom.newDocumentDialog.close();
    renderDocument({ scrollToCurrent: false });
    await saveSessionNow();
    requestAnimationFrame(() => $(`#paper-${CSS.escape(state.currentPageId)} .flow-editor`)?.focus());
    showToast('Documento A4 criado.');
  }

  // Uma página e a sua continuação andam juntas nas operações de página.
  function pageBlocks() {
    const blocks = [];
    state.pages.forEach(page => {
      if (page.type === 'continuation' && blocks.length && blocks[blocks.length - 1][0].id === page.parentId) blocks[blocks.length - 1].push(page);
      else blocks.push([page]);
    });
    return blocks;
  }

  function blockEndIndex(page) {
    const block = pageBlocks().find(item => item.includes(page));
    return block ? state.pages.indexOf(block[block.length - 1]) : state.pages.indexOf(page);
  }

  function refuseContinuation(page) {
    if (page?.type !== 'continuation') return false;
    const parentIndex = state.pages.findIndex(item => item.id === page.parentId) + 1;
    showToast(`Esta página é a continuação da página ${parentIndex} e se ajusta sozinha ao texto.`, 3200);
    return true;
  }

  function addBlankPage(afterCurrent = true) {
    pushHistory();
    const page = createBlankPage({
      marginPreset: getPage()?.marginPreset || 'normal',
      lineHeight: getPage()?.lineHeight || 1.5
    });
    const index = afterCurrent && state.currentPageId ? blockEndIndex(getPage()) + 1 : state.pages.length;
    state.pages.splice(index, 0, page);
    state.currentPageId = page.id;
    renderDocument();
    scheduleSessionSave();
  }

  function duplicateCurrentPage() {
    const current = getPage();
    if (!current || refuseContinuation(current)) return;
    pushHistory();
    const clone = deepClone(current);
    clone.id = uid('page');
    clone.thumb = null;
    clone.elements = (clone.elements || []).map(element => ({ ...element, id: uid(element.type), z: state.nextZ++ }));
    state.pages.splice(blockEndIndex(current) + 1, 0, clone);
    state.currentPageId = clone.id;
    renderDocument();
    scheduleSessionSave();
  }

  async function deleteCurrentPage() {
    const current = getPage();
    if (!current || refuseContinuation(current)) return;
    if (!(await askConfirm('Excluir página?', 'Esta ação remove a página e todas as edições aplicadas nela.', 'Excluir'))) return;
    pushHistory();
    const index = getCurrentPageIndex();
    state.pages = state.pages.filter(page => page !== current && page.parentId !== current.id);
    if (!state.pages.length) {
      state.pages.push(createBlankPage());
      state.sourceType = 'blank';
      pdfDocument = null;
      pdfBuffer = null;
    }
    state.currentPageId = state.pages[Math.min(index, state.pages.length - 1)].id;
    renderDocument();
    scheduleSessionSave();
  }

  function moveCurrentPage(direction) {
    const current = getPage();
    if (!current || refuseContinuation(current)) return;
    const blocks = pageBlocks();
    const index = blocks.findIndex(block => block[0] === current);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= blocks.length) return;
    pushHistory();
    [blocks[index], blocks[target]] = [blocks[target], blocks[index]];
    state.pages = blocks.flat();
    renderDocument();
    scheduleSessionSave();
  }

  async function ensureAllPdfPagesRendered() {
    const pdfPages = state.pages.filter(page => page.type === 'pdf');
    for (let i = 0; i < pdfPages.length; i++) {
      updateProgress(`Renderizando página ${i + 1} de ${pdfPages.length}`, 5 + (i / Math.max(1, pdfPages.length)) * 45);
      await ensurePdfPageRendered(pdfPages[i].id);
      await nextFrame();
    }
  }

  function releasePdfPageRender(pageId) {
    const paper = $(`#paper-${CSS.escape(pageId)}`);
    if (!paper || paper.dataset.rendered !== '1') return;
    const canvas = $('.pdf-canvas', paper);
    const textLayer = $('.text-layer', paper);
    if (canvas) {
      canvas.width = 1;
      canvas.height = 1;
      canvas.removeAttribute('width');
      canvas.removeAttribute('height');
    }
    if (textLayer) textLayer.innerHTML = '';
    sourceCanvases.delete(paper);
    paper.dataset.rendered = '0';
  }

  function nextFrame() {
    return new Promise(resolve => requestAnimationFrame(() => resolve()));
  }

  /* ── Exportação vetorial ───────────────────────────────────────
   * O PDF sai com texto de verdade: páginas que não mudaram são copiadas do
   * original; as editadas são refeitas com pedaços do conteúdo original
   * (vetores, imagens e texto, cada trecho uma vez só) e o texto editado é
   * escrito com fontes embutidas, palavra por palavra, onde aparece na tela. */

  const PDF_FONT_FILES = {
    'noto serif': { normal: { 400: 'noto-serif-%-400-normal', 700: 'noto-serif-%-700-normal' }, italic: { 400: 'noto-serif-%-400-italic', 700: 'noto-serif-%-700-italic' } },
    'noto serif display': { normal: { 400: 'noto-serif-display-%-400-normal', 600: 'noto-serif-display-%-600-normal' }, italic: { 400: 'noto-serif-display-%-400-italic' } },
    inter: { normal: { 400: 'inter-%-400-normal', 500: 'inter-%-500-normal', 600: 'inter-%-600-normal', 700: 'inter-%-700-normal' }, italic: { 400: 'inter-%-400-italic' } },
    'dejavu sans': { normal: { 400: 'DejaVuSans', 700: 'DejaVuSans-Bold' }, italic: { 400: 'DejaVuSans-Oblique', 700: 'DejaVuSans-BoldOblique' } },
    'dejavu serif': { normal: { 400: 'DejaVuSerif', 700: 'DejaVuSerif-Bold' }, italic: { 400: 'DejaVuSerif-Italic', 700: 'DejaVuSerif-BoldItalic' } }
  };
  const PDF_STANDARD_FAMILIES = [
    [/^(arial|helvetica|liberation sans|verdana|tahoma|segoe ui|roboto|sans-serif|system-ui|ui-sans-serif)$/, ['Helvetica', 'HelveticaBold', 'HelveticaOblique', 'HelveticaBoldOblique']],
    [/^(times new roman|times|georgia|liberation serif|serif|cambria|garamond)$/, ['TimesRoman', 'TimesRomanBold', 'TimesRomanItalic', 'TimesRomanBoldItalic']],
    [/^(courier new|courier|monospace|consolas|liberation mono|ui-monospace)$/, ['Courier', 'CourierBold', 'CourierOblique', 'CourierBoldOblique']]
  ];

  // Peso mais próximo, como o navegador escolhe (CSS Fonts, "font-weight matching").
  function nearestWeight(available, wanted) {
    const list = available.map(Number).sort((a, b) => a - b);
    if (list.includes(wanted)) return wanted;
    const lighter = list.filter(w => w < wanted).reverse();
    const heavier = list.filter(w => w > wanted);
    if (wanted >= 400 && wanted <= 500) {
      const up = heavier.filter(w => w <= 500);
      return up[0] ?? lighter[0] ?? heavier[0];
    }
    return wanted > 500 ? heavier[0] ?? lighter[0] : lighter[0] ?? heavier[0];
  }

  function createPdfWriter(out) {
    const PL = window.PDFLib;
    const fontCache = new Map();
    const imageCache = new Map();

    async function loadFont(key) {
      if (fontCache.has(key)) return fontCache.get(key);
      const promise = (async () => {
        if (key.startsWith('std:')) return out.embedFont(PL.StandardFonts[key.slice(4)]);
        const response = await fetch(`vendor/fonts-ttf/${key}.ttf`);
        if (!response.ok) throw new Error(`Fonte ${key} indisponível`);
        return out.embedFont(await response.arrayBuffer(), { subset: true });
      })();
      fontCache.set(key, promise);
      return promise;
    }

    function hasGlyph(font, key, ch) {
      if (key.startsWith('std:')) {
        try { font.encodeText(ch); return true; } catch (error) { return false; }
      }
      const fk = font.embedder?.font;
      return fk ? fk.hasGlyphForCodePoint(ch.codePointAt(0)) : true;
    }

    // Arquivo de fonte para um caractere: a família pedida (latin ou latin-ext) ou a reserva DejaVu.
    async function fontFor(style, ch) {
      const weight = Number(style.weight) || 400;
      const italic = /italic|oblique/.test(style.style);
      const keys = [];
      for (const raw of style.families) {
        const family = raw.toLowerCase();
        const files = PDF_FONT_FILES[family];
        if (files) {
          const set = italic && files.italic ? files.italic : files.normal;
          const file = set[nearestWeight(Object.keys(set), weight)];
          if (file.includes('%')) keys.push(file.replace('%', 'latin'), file.replace('%', 'latin-ext'));
          else keys.push(file);
          break;
        }
        const standard = PDF_STANDARD_FAMILIES.find(([pattern]) => pattern.test(family));
        if (standard) {
          keys.push(`std:${standard[1][(weight >= 600 ? 1 : 0) + (italic ? 2 : 0)]}`);
          break;
        }
      }
      const fallback = weight >= 600 ? (italic ? 'DejaVuSans-BoldOblique' : 'DejaVuSans-Bold') : (italic ? 'DejaVuSans-Oblique' : 'DejaVuSans');
      keys.push(fallback, 'DejaVuSans', 'DejaVuSerif');
      for (const key of keys) {
        try {
          const font = await loadFont(key);
          if (hasGlyph(font, key, ch)) return { key, font };
        } catch (error) {
          console.warn(error);
        }
      }
      return null;
    }

    async function embedImage(src) {
      if (imageCache.has(src)) return imageCache.get(src);
      const promise = (async () => {
        let bytes;
        let kind = '';
        if (/^data:image\/png/i.test(src)) kind = 'png';
        else if (/^data:image\/jpe?g/i.test(src)) kind = 'jpg';
        if (kind) {
          bytes = await (await fetch(src)).arrayBuffer();
        } else {
          const image = await loadImageElement(src);
          const canvas = document.createElement('canvas');
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          canvas.getContext('2d').drawImage(image, 0, 0);
          bytes = await (await fetch(canvas.toDataURL('image/png'))).arrayBuffer();
          kind = 'png';
        }
        return kind === 'png' ? out.embedPng(bytes) : out.embedJpg(bytes);
      })();
      imageCache.set(src, promise);
      return promise;
    }

    return { fontFor, embedImage };
  }

  function loadImageElement(src) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Imagem inválida.'));
      image.src = src;
    });
  }

  // Operadores escritos à mão (texto da página em px CSS, com y para baixo).
  class PdfOps {
    constructor(page) {
      this.page = page;
      this.parts = [];
      this.names = new Map();
    }
    raw(text) { this.parts.push(text); }
    cm(m) { this.parts.push(`${m.map(PdfVector.fmt).join(' ')} cm`); }
    rgb(color, stroke = false) {
      const [r, g, b] = parseCssColor(color);
      this.parts.push(`${PdfVector.fmt(r / 255)} ${PdfVector.fmt(g / 255)} ${PdfVector.fmt(b / 255)} ${stroke ? 'RG' : 'rg'}`);
    }
    rect(x, y, w, h, op) { this.parts.push(`${PdfVector.fmt(x)} ${PdfVector.fmt(y)} ${PdfVector.fmt(w)} ${PdfVector.fmt(h)} re ${op}`); }
    xobject(ref) {
      const key = `x:${ref.toString()}`;
      if (!this.names.has(key)) this.names.set(key, this.page.node.newXObject('X', ref).asString());
      return this.names.get(key);
    }
    font(font) {
      const key = `f:${font.ref.toString()}`;
      if (!this.names.has(key)) this.names.set(key, this.page.node.newFontDictionary(font.name, font.ref).asString());
      return this.names.get(key);
    }
    alpha(context, value) {
      const key = `a:${value}`;
      if (!this.names.has(key)) {
        const dict = context.obj({ Type: 'ExtGState', ca: value, CA: value });
        this.names.set(key, this.page.node.newExtGState('GS', context.register(dict)).asString());
      }
      this.parts.push(`${this.names.get(key)} gs`);
    }
    flush(context) {
      if (!this.parts.length) return;
      const stream = context.flateStream(new TextEncoder().encode(this.parts.join('\n') + '\n'));
      this.page.node.addContentStream(context.register(stream));
      this.parts = [];
    }
  }

  function parseCssColor(value) {
    const match = String(value || '').match(/rgba?\(([^)]+)\)/i);
    if (match) {
      const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return [parts[0] || 0, parts[1] || 0, parts[2] || 0, parts.length > 3 ? parts[3] : 1];
    }
    const hex = String(value || '').match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      const h = hex[1].length === 3 ? hex[1].split('').map(c => c + c).join('') : hex[1];
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
    }
    return [0, 0, 0, 1];
  }

  // Onde fica a linha de base dentro da caixa de um caractere, para cada fonte/tamanho.
  const baselineCache = new Map();
  function baselineRatio(cs) {
    const key = `${cs.fontFamily}|${cs.fontWeight}|${cs.fontStyle}|${cs.fontSize}`;
    if (baselineCache.has(key)) return baselineCache.get(key);
    const probe = document.createElement('div');
    probe.style.cssText = `position:absolute;left:-9999px;top:0;white-space:nowrap;line-height:normal;font-family:${cs.fontFamily};font-weight:${cs.fontWeight};font-style:${cs.fontStyle};font-size:${cs.fontSize}`;
    const text = document.createElement('span');
    text.textContent = 'Hg';
    const mark = document.createElement('span');
    mark.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
    probe.append(text, mark);
    document.body.append(probe);
    const range = document.createRange();
    range.selectNodeContents(text.firstChild);
    const box = range.getBoundingClientRect();
    const base = mark.getBoundingClientRect().bottom;
    probe.remove();
    const ratio = box.height ? clamp((base - box.top) / box.height, 0.5, 0.95) : 0.8;
    baselineCache.set(key, ratio);
    return ratio;
  }

  function textStyleOf(element, root) {
    const cs = getComputedStyle(element);
    let underline = false;
    let strike = false;
    for (let node = element; node && node !== root.parentElement; node = node.parentElement) {
      const line = getComputedStyle(node).textDecorationLine || '';
      if (line.includes('underline')) underline = true;
      if (line.includes('line-through')) strike = true;
    }
    return {
      cs,
      families: cs.fontFamily.split(',').map(name => name.trim().replace(/^["']|["']$/g, '')),
      weight: cs.fontWeight,
      style: cs.fontStyle,
      size: parseFloat(cs.fontSize) || 12,
      color: cs.color,
      spacing: parseFloat(cs.letterSpacing) || 0,
      underline,
      strike,
      key: `${cs.fontFamily}|${cs.fontWeight}|${cs.fontStyle}|${cs.fontSize}|${cs.color}|${cs.letterSpacing}|${underline}|${strike}`
    };
  }

  // Palavras visíveis de um bloco de texto, com posição na página (px CSS).
  function collectWords(root, origin, clip) {
    const zoom = state.zoom || 1;
    const glyphs = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const styles = new Map();
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || !node.data) continue;
      if (!styles.has(parent)) {
        const visible = parent.getClientRects().length > 0 && getComputedStyle(parent).visibility !== 'hidden';
        styles.set(parent, visible ? textStyleOf(parent, root) : null);
      }
      const style = styles.get(parent);
      if (!style) continue;
      const text = node.data;
      let offset = 0;
      for (const ch of text) {
        const length = ch.length;
        range.setStart(node, offset);
        range.setEnd(node, offset + length);
        offset += length;
        const rects = [...range.getClientRects()].filter(rect => rect.width > 0 || rect.height > 0);
        if (!rects.length) {
          if (/\s/.test(ch)) glyphs.push({ space: true });
          continue;
        }
        const rect = rects[rects.length - 1];
        const x = (rect.left - origin.left) / zoom;
        const y = (rect.top - origin.top) / zoom;
        const w = rect.width / zoom;
        const h = rect.height / zoom;
        const cy = y + h / 2;
        if (clip && (cy < clip.y0 || cy > clip.y1)) { glyphs.push({ space: true }); continue; }
        glyphs.push({ ch: /\s/.test(ch) ? ' ' : ch, x, y, w, h, style });
      }
    }
    const words = [];
    let word = null;
    glyphs.forEach(glyph => {
      if (glyph.space && !glyph.ch) { word = null; return; }
      const sameLine = word && Math.abs(glyph.y - word.y) < Math.max(2, word.h * 0.4);
      const contiguous = word && glyph.x >= word.right - 0.75 && glyph.x - word.right < word.style.size * 0.6;
      if (!word || !sameLine || !contiguous || glyph.style.key !== word.style.key) {
        if (glyph.ch === ' ') { word = null; return; }
        word = { text: '', x: glyph.x, y: glyph.y, h: glyph.h, right: glyph.x, style: glyph.style };
        words.push(word);
      }
      word.text += glyph.ch;
      word.right = glyph.x + glyph.w;
      word.h = Math.max(word.h, glyph.h);
      if (glyph.ch === ' ') word = null;
    });
    return words;
  }

  async function drawWords(ops, writer, words) {
    for (const word of words) {
      const style = word.style;
      const [r, g, b, a] = parseCssColor(style.color);
      if (a === 0) continue;
      const baseline = word.y + baselineRatio(style.cs) * word.h;
      // Divide a palavra quando um caractere precisa de outra fonte (símbolos, alfabetos).
      const pieces = [];
      for (const ch of word.text) {
        const choice = await writer.fontFor(style, ch);
        if (!choice) continue;
        const last = pieces[pieces.length - 1];
        if (last && last.choice.key === choice.key) last.text += ch;
        else pieces.push({ choice, text: ch });
      }
      let x = word.x;
      ops.rgb(`rgb(${r},${g},${b})`);
      pieces.forEach(piece => {
        const font = piece.choice.font;
        const name = ops.font(font);
        const encoded = font.encodeText(piece.text).toString();
        ops.raw(`BT ${name} ${PdfVector.fmt(style.size)} Tf ${PdfVector.fmt(style.spacing)} Tc 1 0 0 -1 ${PdfVector.fmt(x)} ${PdfVector.fmt(baseline)} Tm ${encoded} Tj ET`);
        x += font.widthOfTextAtSize(piece.text, style.size) + style.spacing * [...piece.text].length;
      });
      if (style.underline || style.strike) {
        const visible = word.text.replace(/\s+$/, '');
        const end = Math.min(word.right, word.x + (x - word.x) - (word.text.length - visible.length) * style.size * 0.25);
        const thickness = Math.max(0.6, style.size * 0.06);
        ops.rgb(`rgb(${r},${g},${b})`);
        if (style.underline) ops.rect(word.x, baseline + style.size * 0.1, Math.max(0, end - word.x), thickness, 'f');
        if (style.strike) ops.rect(word.x, baseline - style.size * 0.3, Math.max(0, end - word.x), thickness, 'f');
      }
    }
  }

  // Originais: conteúdo de cada página de origem, preparado uma vez por exportação.
  function createSourceForms(out, copiedPages) {
    const PL = window.PDFLib;
    const env = { PDFLib: PL, context: out.context, counter: 0 };
    const cache = new Map();
    const viewports = new Map();

    async function viewportOf(n) {
      if (!viewports.has(n)) {
        const pdfPage = await pdfDocument.getPage(n);
        viewports.set(n, pdfPage.getViewport({ scale: PDF_CSS_SCALE }).transform.slice());
      }
      return viewports.get(n);
    }

    async function get(n) {
      if (cache.has(n)) return cache.get(n);
      const page = copiedPages.get(n);
      if (!page) return null;
      const node = page.node;
      const content = PdfVector.pageContent(PL, node);
      const resources = node.Resources();
      const box = node.MediaBox().asRectangle();
      const bbox = [box.x, box.y, box.x + box.width, box.y + box.height];
      const graphics = PdfVector.filterContent(env, content, resources, 'graphics', null, [1, 0, 0, 1, 0, 0]);
      const gRef = out.context.register(out.context.flateStream(graphics.bytes, { Type: 'XObject', Subtype: 'Form', BBox: bbox, Resources: graphics.resources || resources }));
      const V = await viewportOf(n);
      const entry = {
        n, V, gRef,
        textForm(keep) {
          const text = PdfVector.filterContent(env, content, resources, 'text', keep, [1, 0, 0, 1, 0, 0]);
          if (!text.kept) return null;
          return out.context.register(out.context.flateStream(text.bytes, { Type: 'XObject', Subtype: 'Form', BBox: bbox, Resources: text.resources || resources }));
        }
      };
      cache.set(n, entry);
      return entry;
    }

    return { get, viewportOf };
  }

  // Leva um retângulo da página de origem (px CSS) para outro na página de destino.
  function regionMatrix(V, e) {
    const fx = e.w / e.sw;
    const fy = e.h / e.sh;
    return PdfVector.mul(V, [fx, 0, 0, fy, e.x - e.sx * fx, e.y - e.sy * fy]);
  }

  async function drawPaintList(ops, sources, paint, pageW, pageH) {
    const list = paint.list;
    const fmt = PdfVector.fmt;
    for (const e of list) {
      if (e.w <= 0 || e.h <= 0) continue;
      if (e.k === 'fill') {
        ops.rgb(e.color);
        ops.rect(e.x, e.y, e.w, e.h, 'f');
        continue;
      }
      const source = await sources.get(e.n);
      if (!source || e.sw <= 0 || e.sh <= 0) continue;
      ops.raw('q');
      ops.rect(e.x, e.y, e.w, e.h, 'W n');
      ops.cm(regionMatrix(source.V, e));
      ops.raw(`${ops.xobject(source.gRef)} Do`);
      ops.raw('Q');
    }
    // Texto original: cada trecho entra uma vez, no pedaço que o mostra por cima.
    const covered = (index, x, y) => {
      for (let j = index + 1; j < list.length; j++) {
        const o = list[j];
        if (x >= o.x && x <= o.x + o.w && y >= o.y && y <= o.y + o.h) return true;
      }
      return false;
    };
    const groups = new Map();
    list.forEach((e, index) => {
      if (e.k !== 'src' || e.band || e.sw <= 0 || e.sh <= 0) return;
      const fx = e.w / e.sw;
      const fy = e.h / e.sh;
      if (Math.abs(fx - 1) > 0.2 || Math.abs(fy - 1) > 0.2) return;
      const key = [e.n, fmt(fx), fmt(fy), fmt(e.x - e.sx * fx), fmt(e.y - e.sy * fy)].join('|');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ e, index, fx, fy });
    });
    for (const members of groups.values()) {
      const first = members[0].e;
      const source = await sources.get(first.n);
      if (!source) continue;
      const V = source.V;
      const ref = source.textForm((ux, uy) => {
        const sx = V[0] * ux + V[2] * uy + V[4];
        const sy = V[1] * ux + V[3] * uy + V[5];
        return members.some(({ e, index, fx, fy }) => {
          if (sx < e.sx || sx > e.sx + e.sw || sy < e.sy || sy > e.sy + e.sh) return false;
          const dx = e.x + (sx - e.sx) * fx;
          const dy = e.y + (sy - e.sy) * fy;
          if (dx < 0 || dx > pageW || dy < 0 || dy > pageH) return false;
          return !covered(index, dx, dy);
        });
      });
      if (!ref) continue;
      ops.raw('q');
      ops.cm(regionMatrix(V, first));
      ops.raw(`${ops.xobject(ref)} Do`);
      ops.raw('Q');
    }
  }

  function rotationMatrix(element, cx, cy) {
    const angle = (Number(element.rotation) || 0) * Math.PI / 180;
    if (!angle) return null;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    return PdfVector.mul(PdfVector.mul([1, 0, 0, 1, -cx, -cy], [cos, sin, -sin, cos, 0, 0]), [1, 0, 0, 1, cx, cy]);
  }

  async function drawOverlayNode(ops, out, writer, sources, paper, node) {
    const zoom = state.zoom || 1;
    const isTail = node.classList.contains('tail-view');
    const id = isTail ? node.dataset.tailOf : node.dataset.elementId;
    const element = getElement(id)?.element;
    if (!element) return;
    const context = out.context;
    const savedTransform = node.style.transform;
    if (savedTransform) node.style.transform = 'none';
    try {
      const origin = paper.getBoundingClientRect();
      const box = node.getBoundingClientRect();
      const x = (box.left - origin.left) / zoom;
      const y = (box.top - origin.top) / zoom;
      const w = box.width / zoom;
      const h = box.height / zoom;
      ops.raw('q');
      const rotation = rotationMatrix(element, x + w / 2, y + h / 2);
      if (rotation) ops.cm(rotation);
      const opacity = Number(element.opacity ?? 1);
      if (opacity < 0.999) ops.alpha(context, clamp(opacity, 0, 1));

      if (element.type === 'image') {
        const image = $('.element-body', node);
        const natW = image?.naturalWidth || element.w;
        const natH = image?.naturalHeight || element.h;
        const scale = Math.min(w / natW, h / natH);
        const dw = natW * scale;
        const dh = natH * scale;
        const dx = x + (w - dw) / 2;
        const dy = y + (h - dh) / 2;
        if (element.src) {
          const embedded = await writer.embedImage(element.src);
          ops.raw('q');
          ops.cm([dw, 0, 0, -dh, dx, dy + dh]);
          ops.raw(`${ops.xobject(embedded.ref)} Do`);
          ops.raw('Q');
        }
        // Figura tirada do PDF: os rótulos continuam como texto (invisível, sobre a imagem).
        const source = element.pdfSource ? await sources.get(element.pdfSource.n) : null;
        if (source) {
          const box = element.pdfSource.box;
          const V = source.V;
          const ref = source.textForm((ux, uy) => {
            const sx = V[0] * ux + V[2] * uy + V[4];
            const sy = V[1] * ux + V[3] * uy + V[5];
            return sx >= box.x && sx <= box.x + box.w && sy >= box.y && sy <= box.y + box.h;
          });
          if (ref) {
            ops.raw('q 3 Tr');
            ops.rect(dx, dy, dw, dh, 'W n');
            ops.cm(regionMatrix(V, { sx: box.x, sy: box.y, sw: box.w, sh: box.h, x: dx, y: dy, w: dw, h: dh }));
            ops.raw(`${ops.xobject(ref)} Do`);
            ops.raw('Q');
          }
        }
      } else if (element.type === 'text') {
        const body = isTail ? node.firstElementChild : $('.element-body', node);
        if (body) {
          let clip = null;
          if (isTail || (element.reflow && node._clip != null)) clip = { y0: y, y1: y + h };
          const bg = parseCssColor(getComputedStyle(body).backgroundColor);
          if (bg[3] > 0) {
            ops.rgb(`rgb(${bg[0]},${bg[1]},${bg[2]})`);
            const bodyBox = body.getBoundingClientRect();
            const top = clip ? y : (bodyBox.top - origin.top) / zoom;
            const bottom = clip ? y + h : (bodyBox.bottom - origin.top) / zoom;
            ops.rect((bodyBox.left - origin.left) / zoom, top, bodyBox.width / zoom, bottom - top, 'f');
          }
          await drawWords(ops, writer, collectWords(body, origin, clip));
        }
      } else {
        const body = $('.element-body', node);
        const fill = parseCssColor(body ? getComputedStyle(body).backgroundColor : element.fill);
        if (fill[3] > 0) {
          if (fill[3] < 1 && opacity >= 0.999) ops.alpha(context, fill[3]);
          ops.rgb(`rgb(${fill[0]},${fill[1]},${fill[2]})`);
          ops.rect(x, y, w, h, 'f');
        }
      }
      ops.raw('Q');
    } finally {
      if (savedTransform) node.style.transform = savedTransform;
    }
  }

  async function exportVectorPdf() {
    const PL = window.PDFLib;
    const out = await PL.PDFDocument.create();
    out.registerFontkit(window.fontkit);
    out.setTitle(state.title || 'Documento');
    out.setCreator('Natural PDF Studio');
    out.setProducer('Natural PDF Studio');

    updateProgress('Ajustando as páginas editadas…', 4);
    await runFlowLayoutNow();
    const pages = [...state.pages];

    // Páginas originais usadas: copiadas de uma vez (fontes e imagens compartilhadas uma vez só).
    const copiedPages = new Map();
    if (pdfBuffer && pdfDocument) {
      const needed = new Set();
      pages.forEach(page => {
        const paper = $(`#paper-${CSS.escape(page.id)}`);
        if (page.type === 'pdf' && !paper?._paint) needed.add(page.sourcePageNumber);
        paper?._paint?.list.forEach(e => { if (e.k === 'src') needed.add(e.n); });
        (page.elements || []).forEach(element => { if (element.pdfSource) needed.add(element.pdfSource.n); });
      });
      const numbers = [...needed].filter(n => n >= 1 && n <= pdfDocument.numPages).sort((a, b) => a - b);
      if (numbers.length) {
        updateProgress('Lendo o PDF original…', 8);
        const source = await PL.PDFDocument.load(pdfBuffer.slice(0), { ignoreEncryption: true, updateMetadata: false });
        const copies = await out.copyPages(source, numbers.map(n => n - 1));
        numbers.forEach((n, index) => copiedPages.set(n, copies[index]));
      }
    }
    const sources = createSourceForms(out, copiedPages);
    const writer = createPdfWriter(out);
    const usedAsIs = new Set();

    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      const paper = $(`#paper-${CSS.escape(page.id)}`);
      if (!paper) continue;
      updateProgress(`Página ${i + 1} de ${pages.length}`, 10 + ((i + 1) / pages.length) * 86);
      const widthPt = page.width * 0.75;
      const heightPt = page.height * 0.75;
      let target;
      let toPage;
      const n = page.sourcePageNumber;
      if (page.type === 'pdf' && !paper._paint && copiedPages.has(n) && !usedAsIs.has(n)) {
        target = copiedPages.get(n);
        out.addPage(target);
        usedAsIs.add(n);
        const ctx = out.context;
        target.node.wrapContentStreams(ctx.register(ctx.stream('q\n')), ctx.register(ctx.stream('\nQ\n')));
        toPage = PdfVector.invert(await sources.viewportOf(n));
      } else {
        target = out.addPage([widthPt, heightPt]);
        toPage = [0.75, 0, 0, -0.75, 0, heightPt];
      }
      const ops = new PdfOps(target);
      ops.raw('q');
      ops.cm(toPage);
      if (paper._paint) {
        await drawPaintList(ops, sources, paper._paint, page.width, page.height);
      } else if (page.type === 'pdf' && !usedAsIs.has(n)) {
        // Sem o PDF original (projeto antigo): usa a imagem da tela.
        const canvas = $('.pdf-canvas', paper);
        if (canvas?.width) {
          const image = await out.embedJpg(await (await fetch(canvas.toDataURL('image/jpeg', 0.9))).arrayBuffer());
          ops.raw('q');
          ops.cm([page.width, 0, 0, -page.height, 0, page.height]);
          ops.raw(`${ops.xobject(image.ref)} Do`);
          ops.raw('Q');
        }
      }
      // Documento em branco: o texto corrido da página.
      const flowEditor = $('.flow-editor', paper);
      if (flowEditor) await drawWords(ops, writer, collectWords(flowEditor, paper.getBoundingClientRect(), null));
      // Caixas, imagens e textos editados, na ordem em que aparecem uns sobre os outros.
      const overlay = $('.overlay-layer', paper);
      const nodes = overlay ? [...overlay.children].filter(node => node.classList.contains('editor-element')) : [];
      for (const item of nodes.map((node, index) => ({ node, index, z: Number(node.style.zIndex) || 0 })).sort((a, b) => a.z - b.z || a.index - b.index)) {
        await drawOverlayNode(ops, out, writer, sources, paper, item.node);
      }
      ops.raw('Q');
      ops.flush(out.context);
      if (i % 4 === 3) await nextFrame();
    }

    // Páginas originais que só serviram de fonte não ficam no arquivo.
    copiedPages.forEach((page, n) => {
      if (usedAsIs.has(n)) return;
      const contents = page.node.get(PL.PDFName.of('Contents'));
      const refs = contents instanceof PL.PDFArray ? contents.asArray() : [contents];
      refs.forEach(ref => { if (ref instanceof PL.PDFRef) out.context.delete(ref); });
      out.context.delete(page.ref);
    });

    updateProgress('Finalizando arquivo…', 98);
    const bytes = await out.save({ useObjectStreams: true });
    return new Blob([bytes], { type: 'application/pdf' });
  }

  async function exportPdf() {
    if (!state.pages.length) return;
    if (window.PDFLib && window.fontkit && window.PdfVector) {
      setProgress('Gerando PDF', 'Preparando páginas…', 2);
      const previousZoom = state.zoom;
      const previousPage = state.currentPageId;
      let blob = null;
      try {
        isExporting = true;
        clearSelection();
        document.body.classList.add('export-mode');
        setZoom(1);
        await nextFrame();
        blob = await exportVectorPdf();
      } catch (error) {
        console.error(error);
      } finally {
        isExporting = false;
        document.body.classList.remove('export-mode');
        setZoom(previousZoom);
        state.currentPageId = previousPage;
        hideProgress();
      }
      if (blob) {
        downloadBlob(blob, `${cleanFileName(state.title)}.pdf`);
        showToast('PDF gerado com texto selecionável.');
        return;
      }
      showToast('Não deu para gerar o PDF com texto. Gerando como imagem…', 3000);
    }
    return exportRasterPdf();
  }

  // Alternativa: cada página vira uma imagem (só se a exportação com texto falhar).
  async function exportRasterPdf() {
    if (!state.pages.length) return;
    if (!window.html2canvas || !window.jspdf?.jsPDF) {
      showToast('Exportador direto indisponível. Abrindo a impressão do navegador.');
      window.print();
      return;
    }

    setProgress('Gerando PDF', 'Preparando páginas…', 2);
    const previousZoom = state.zoom;
    const previousPage = state.currentPageId;
    try {
      isExporting = true;
      clearSelection();
      document.body.classList.add('export-mode');
      setZoom(1);
      await nextFrame();

      const count = state.pages.length;
      const renderScale = count <= 20 ? 1.75 : count <= 60 ? 1.35 : 1;
      exportPixelRatio = renderScale;
      const jpegQuality = count <= 30 ? .92 : .86;
      const { jsPDF } = window.jspdf;
      let output = null;
      // Páginas afetadas pela edição são recompostas na resolução da exportação.
      updateProgress('Ajustando as páginas editadas…', 4);
      await runFlowLayoutNow();
      const pages = [...state.pages];

      for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        const paper = $(`#paper-${CSS.escape(page.id)}`);
        if (!paper) continue;
        const wasRendered = page.type !== 'pdf' || paper?.dataset.rendered === '1';
        const ratioBefore = paper?.dataset.pixelRatio;
        if (page.type === 'pdf' && !flowTouched.has(page.id)) await ensurePdfPageRendered(page.id);
        updateProgress(`Convertendo página ${i + 1} de ${pages.length}`, 8 + ((i + 1) / pages.length) * 88);
        const canvas = await window.html2canvas(paper, {
          scale: renderScale,
          backgroundColor: '#ffffff',
          logging: false,
          useCORS: true,
          allowTaint: true,
          imageTimeout: 0,
          removeContainer: true
        });
        const widthPt = page.width * 72 / 96;
        const heightPt = page.height * 72 / 96;
        const orientation = widthPt > heightPt ? 'landscape' : 'portrait';
        if (!output) output = new jsPDF({ unit: 'pt', format: [widthPt, heightPt], orientation, compress: true, putOnlyUsedFonts: true });
        else output.addPage([widthPt, heightPt], orientation);
        output.addImage(canvas.toDataURL('image/jpeg', jpegQuality), 'JPEG', 0, 0, widthPt, heightPt, undefined, 'FAST');
        canvas.width = 1;
        canvas.height = 1;
        // Páginas redesenhadas em alta resolução só para a exportação são liberadas; as próximas da tela voltam a ser desenhadas depois.
        const ratioChanged = paper?.dataset.pixelRatio !== ratioBefore;
        if (page.type === 'pdf' && (!wasRendered || ratioChanged) && page.id !== previousPage && !flowTouched.has(page.id)) releasePdfPageRender(page.id);
        await nextFrame();
      }

      updateProgress('Finalizando arquivo…', 99);
      output.save(`${cleanFileName(state.title)}.pdf`);
      showToast('PDF gerado.');
    } catch (error) {
      console.error(error);
      showToast('Falha ao gerar o PDF. Use a impressão do navegador como alternativa.', 4000);
    } finally {
      isExporting = false;
      exportPixelRatio = 1;
      document.body.classList.remove('export-mode');
      setZoom(previousZoom);
      state.currentPageId = previousPage;
      if (getPage(previousPage)?.type === 'pdf') ensurePdfPageRendered(previousPage).catch(console.error);
      hideProgress();
    }
  }

  async function exportHtml() {
    if (!state.pages.length) return;
    setProgress('Gerando HTML', 'Preparando conteúdo…', 3);
    try {
      isExporting = true;
      const pagesMarkup = [];
      await runFlowLayoutNow();
      const pages = [...state.pages];
      const count = pages.length;

      for (let i = 0; i < count; i++) {
        const page = pages[i];
        const paper = $(`#paper-${CSS.escape(page.id)}`);
        if (!paper) continue;
        const wasRendered = page.type !== 'pdf' || paper?.dataset.rendered === '1';
        if (page.type === 'pdf' && !flowTouched.has(page.id)) await ensurePdfPageRendered(page.id);
        updateProgress(`Empacotando página ${i + 1} de ${count}`, 10 + ((i + 1) / count) * 82);
        pagesMarkup.push(buildSnapshotPageHtml(page, i));
        if (page.type === 'pdf' && !wasRendered && page.id !== state.currentPageId && !flowTouched.has(page.id)) releasePdfPageRender(page.id);
        await nextFrame();
      }

      const title = escapeHtml(state.title || 'Documento');
      const html = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>${await snapshotFontCss()}${snapshotCss()}</style>
</head>
<body>
<button class="print-button" onclick="window.print()">Imprimir / salvar PDF</button>
<main class="document">${pagesMarkup.join('')}</main>
</body>
</html>`;
      downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), `${cleanFileName(state.title)}.html`);
      showToast('Versão HTML exportada.');
    } catch (error) {
      console.error(error);
      showToast('Não foi possível gerar o HTML.', 3500);
    } finally {
      isExporting = false;
      if (getPage()?.type === 'pdf') ensurePdfPageRendered(state.currentPageId).catch(console.error);
      hideProgress();
    }
  }

  function buildSnapshotPageHtml(page, index) {
    let base = '';
    if (page.type === 'pdf' || page.type === 'continuation') {
      const paper = $(`#paper-${CSS.escape(page.id)}`);
      const canvas = $('.pdf-canvas', paper);
      const image = canvas.toDataURL('image/jpeg', .93);
      const textLayer = $('.text-layer', paper)?.cloneNode(true);
      textLayer?.querySelectorAll('.converted, .moved').forEach(node => node.remove());
      if (textLayer) textLayer.removeAttribute('class');
      base = `<img class="page-background" src="${image}" alt="Página ${index + 1}"><div class="searchable-text">${textLayer?.innerHTML || ''}</div>`;
    } else {
      const margins = marginPresets[page.marginPreset] || marginPresets.normal;
      const style = `left:${margins.left}px;top:${margins.top}px;width:${page.width - margins.left - margins.right}px;height:${page.height - margins.top - margins.bottom}px;line-height:${page.lineHeight || 1.5}`;
      base = `<div class="flow-content" style="${style}">${sanitizeUserHtml(page.html || '')}</div>`;
    }
    const elements = page.type === 'blank' ? (page.elements || []).map(element => elementToSnapshotHtml(element)).join('') : overlaySnapshotHtml(page);
    return `<section class="page" style="width:${page.width}px;height:${page.height}px">${base}<div class="overlays">${elements}</div></section>`;
  }

  // Páginas do PDF: os elementos são lidos da tela, já distribuídos entre a página e a continuação.
  function overlaySnapshotHtml(page) {
    const paper = $(`#paper-${CSS.escape(page.id)}`);
    if (!paper) return '';
    const clipped = (element, x, y, h, inner) => `<div class="snapshot-element" style="left:${x}px;top:${y}px;width:${element.w}px;height:${h}px;overflow:hidden;z-index:${element.z || 1}">${inner}</div>`;
    return $$('.overlay-layer > .editor-element', paper).map(node => {
      const tailOf = node.dataset.tailOf;
      const element = getPage(node.dataset.pageId)?.elements.find(item => item.id === (tailOf || node.dataset.elementId));
      if (!element) return '';
      const top = parseFloat(node.style.top);
      if (tailOf) return clipped(element, element.x, top, parseFloat(node.style.height), elementToSnapshotHtml(element, { x: 0, y: parseFloat(node.firstChild.style.top || 0) }));
      if (node._clip != null) return clipped(element, element.x, top, node._clip, elementToSnapshotHtml(element, { x: 0, y: 0 }));
      return elementToSnapshotHtml(element, { y: top });
    }).join('');
  }

  function elementToSnapshotHtml(element, at = {}) {
    const common = `left:${at.x ?? element.x}px;top:${at.y ?? element.y}px;width:${element.w}px;height:${element.h}px;opacity:${element.opacity ?? 1};z-index:${element.z || 1};${element.rotation ? `transform:rotate(${element.rotation}deg);` : ''}`;
    if (element.type === 'text') {
      const style = element.style || {};
      const bodyStyle = `font-family:${(style.fontFamily || 'Arial, sans-serif').replace(/"/g, "'")};font-size:${style.fontSize || 12}px;font-weight:${style.fontWeight || 400};font-style:${style.fontStyle || 'normal'};text-decoration:${style.textDecoration || 'none'};text-align:${style.textAlign || 'left'};color:${style.color || '#111'};background:${style.background || 'transparent'};line-height:${style.lineHeight || 1.2}`
        + (style.letterSpacing ? `;letter-spacing:${style.letterSpacing}px` : '')
        + (style.textIndent ? `;text-indent:${style.textIndent}px` : '')
        + (element.reflow ? `;padding-left:${style.paddingLeft || 0}px` : '');
      const className = element.reflow ? 'snapshot-element snapshot-text snapshot-flow' : 'snapshot-element snapshot-text';
      return `<div class="${className}" style="${common};${bodyStyle}">${sanitizeUserHtml(element.html || '')}</div>`;
    }
    if (element.type === 'image') {
      return `<img class="snapshot-element snapshot-image" style="${common}" src="${element.src}" alt="${escapeHtml(element.alt || '')}">`;
    }
    return `<div class="snapshot-element" style="${common};background:${element.fill || '#fff'};border:${element.border || 'none'};border-radius:${element.radius || 0}px"></div>`;
  }

  const BUNDLED_FONTS = [
    ['DejaVu Sans', 400, 'normal', 'DejaVuSans'], ['DejaVu Sans', 700, 'normal', 'DejaVuSans-Bold'],
    ['DejaVu Sans', 400, 'italic', 'DejaVuSans-Oblique'], ['DejaVu Sans', 700, 'italic', 'DejaVuSans-BoldOblique'],
    ['DejaVu Serif', 400, 'normal', 'DejaVuSerif'], ['DejaVu Serif', 700, 'normal', 'DejaVuSerif-Bold'],
    ['DejaVu Serif', 400, 'italic', 'DejaVuSerif-Italic'], ['DejaVu Serif', 700, 'italic', 'DejaVuSerif-BoldItalic'],
    ['Noto Serif', 400, 'normal', 'noto-serif-latin-400-normal'], ['Noto Serif', 700, 'normal', 'noto-serif-latin-700-normal'],
    ['Noto Serif', 400, 'italic', 'noto-serif-latin-400-italic'], ['Noto Serif', 700, 'italic', 'noto-serif-latin-700-italic'],
    ['Noto Serif Display', 400, 'normal', 'noto-serif-display-latin-400-normal'], ['Noto Serif Display', 600, 'normal', 'noto-serif-display-latin-600-normal'],
    ['Noto Serif Display', 400, 'italic', 'noto-serif-display-latin-400-italic'],
    ['Inter', 400, 'normal', 'inter-latin-400-normal'], ['Inter', 500, 'normal', 'inter-latin-500-normal'],
    ['Inter', 600, 'normal', 'inter-latin-600-normal'], ['Inter', 700, 'normal', 'inter-latin-700-normal'],
    ['Inter', 400, 'italic', 'inter-latin-400-italic']
  ];

  // O HTML exportado é um arquivo único: embute as fontes incluídas que os textos usam.
  async function snapshotFontCss() {
    const used = JSON.stringify(state.pages.map(page => (page.elements || []).filter(element => element.type === 'text')));
    // Nomes de fonte aparecem com aspas simples, duplas, escapadas ou &quot;: normaliza antes de procurar.
    const names = used.replace(/&quot;|\\"|'/g, '"');
    const faces = await Promise.all(BUNDLED_FONTS.filter(([family]) => names.includes(`"${family}"`)).map(async ([family, weight, style, file]) => {
      try {
        const response = await fetch(`vendor/fonts/${file}.woff2`);
        if (!response.ok) return '';
        const base64 = arrayBufferToBase64(await response.arrayBuffer());
        return `@font-face{font-family:"${family}";src:url(data:font/woff2;base64,${base64}) format("woff2");font-weight:${weight};font-style:${style}}`;
      } catch (error) {
        return '';
      }
    }));
    return faces.join('');
  }

  function snapshotCss() {
    return `
*{box-sizing:border-box}html,body{margin:0;background:#4a4d53;font-family:Arial,sans-serif}.print-button{position:fixed;z-index:9999;right:18px;top:18px;padding:10px 14px;border:0;border-radius:8px;background:#1f56d8;color:#fff;font:600 14px Arial;cursor:pointer;box-shadow:0 5px 18px #0005}.document{display:flex;flex-direction:column;align-items:center;gap:24px;padding:30px}.page{position:relative;flex:none;overflow:hidden;background:#fff;box-shadow:0 9px 30px #0006}.page-background{position:absolute;inset:0;width:100%;height:100%;object-fit:fill}.searchable-text{position:absolute;inset:0;overflow:hidden;line-height:1}.searchable-text span{position:absolute;transform-origin:0 0;white-space:pre;color:transparent;user-select:text}.flow-content{position:absolute;overflow:hidden;font:16px Arial,sans-serif;color:#111}.flow-content p{margin:0 0 .72em}.flow-content h1{margin:0 0 .6em;font-size:2em;line-height:1.15}.flow-content h2{margin:0 0 .6em;font-size:1.5em;line-height:1.2}.flow-content h3{margin:0 0 .6em;font-size:1.2em;line-height:1.25}.overlays{position:absolute;inset:0;overflow:hidden}.snapshot-element{position:absolute;transform-origin:center}.snapshot-text{padding:2px 3px;overflow:hidden;white-space:pre-wrap;word-break:break-word}.snapshot-text.snapshot-flow{padding-top:0;padding-right:0;padding-bottom:0;overflow:visible;white-space:normal;word-break:normal;overflow-wrap:break-word}.snapshot-image{object-fit:contain}@media print{@page{margin:0}html,body{background:#fff}.print-button{display:none}.document{display:block;padding:0}.page{box-shadow:none;break-after:page;page-break-after:always;margin:0}}
`;
  }

  async function saveProjectFile() {
    if (!state.pages.length) return;
    setProgress('Salvando projeto', 'Preparando dados…', 20);
    try {
      const project = {
        app: 'Natural PDF Studio',
        projectVersion: 1,
        exportedAt: new Date().toISOString(),
        state: serializeState(),
        pdfBase64: pdfBuffer ? arrayBufferToBase64(pdfBuffer) : null
      };
      updateProgress('Criando arquivo…', 85);
      const json = JSON.stringify(project);
      downloadBlob(new Blob([json], { type: 'application/json' }), `${cleanFileName(state.title)}.natural-pdf.json`);
      showToast('Projeto salvo.');
    } catch (error) {
      console.error(error);
      showToast('Não foi possível salvar o projeto.');
    } finally {
      hideProgress();
    }
  }

  async function openProjectFile(file) {
    if (!file) return;
    if (!(await confirmDocumentReplacement())) {
      dom.projectFileInput.value = '';
      return;
    }
    setProgress('Abrindo projeto', 'Lendo arquivo…', 10);
    try {
      const project = JSON.parse(await file.text());
      if (!project?.state?.pages || project.projectVersion !== 1) throw new Error('Projeto inválido.');
      state = normalizeLoadedState(project.state);
      pdfBuffer = project.pdfBase64 ? base64ToArrayBuffer(project.pdfBase64) : null;
      if (pdfBuffer) {
        updateProgress('Reabrindo PDF original…', 45);
        pdfDocument = await window.pdfjsLib.getDocument({
          data: new Uint8Array(pdfBuffer.slice(0)),
          cMapUrl: 'vendor/cmaps/', cMapPacked: true,
          standardFontDataUrl: 'vendor/standard_fonts/'
        }).promise;
        softBoundaryCache.clear();
        figureCache.clear();
      } else pdfDocument = null;
      updateProgress('Montando editor…', 75);
      renderDocument({ scrollToCurrent: false });
      if (getPage()?.type === 'pdf') await ensurePdfPageRendered(state.currentPageId);
      await saveSessionNow();
      showToast('Projeto aberto.');
    } catch (error) {
      console.error(error);
      showToast('Arquivo de projeto inválido ou corrompido.', 3500);
    } finally {
      hideProgress();
      dom.projectFileInput.value = '';
    }
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(DB_STORE)) request.result.createObjectStore(DB_STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function saveSessionNow() {
    if (!state.pages.length) return;
    state.updatedAt = new Date().toISOString();
    try {
      const db = await openDatabase();
      const transaction = db.transaction(DB_STORE, 'readwrite');
      const store = transaction.objectStore(DB_STORE);
      store.put({
        state: serializeState(),
        pdfBlob: pdfBuffer ? new Blob([pdfBuffer], { type: 'application/pdf' }) : null
      }, DB_KEY);
      await transactionDone(transaction);
      db.close();
    } catch (error) {
      console.warn('Falha no salvamento automático.', error);
    }
  }

  function scheduleSessionSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveSessionNow, 900);
  }

  function transactionDone(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async function getSavedSession() {
    try {
      const db = await openDatabase();
      const transaction = db.transaction(DB_STORE, 'readonly');
      const request = transaction.objectStore(DB_STORE).get(DB_KEY);
      const result = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return result;
    } catch (error) {
      console.warn(error);
      return null;
    }
  }

  async function restoreSavedSession() {
    setProgress('Restaurando sessão', 'Lendo dados locais…', 15);
    try {
      const saved = await getSavedSession();
      if (!saved?.state?.pages?.length) throw new Error('Nenhuma sessão válida.');
      state = normalizeLoadedState(saved.state);
      pdfBuffer = saved.pdfBlob ? await saved.pdfBlob.arrayBuffer() : null;
      if (pdfBuffer) {
        updateProgress('Reabrindo PDF…', 45);
        pdfDocument = await window.pdfjsLib.getDocument({
          data: new Uint8Array(pdfBuffer.slice(0)),
          cMapUrl: 'vendor/cmaps/', cMapPacked: true,
          standardFontDataUrl: 'vendor/standard_fonts/'
        }).promise;
        softBoundaryCache.clear();
        figureCache.clear();
      } else pdfDocument = null;
      renderDocument({ scrollToCurrent: false });
      if (getPage()?.type === 'pdf') await ensurePdfPageRendered(state.currentPageId);
      showToast('Sessão restaurada.');
    } catch (error) {
      console.error(error);
      showToast('Não foi possível restaurar a sessão.');
    } finally {
      hideProgress();
    }
  }

  async function clearSavedSession() {
    try {
      const db = await openDatabase();
      const transaction = db.transaction(DB_STORE, 'readwrite');
      transaction.objectStore(DB_STORE).delete(DB_KEY);
      await transactionDone(transaction);
      db.close();
    } catch (error) {
      console.warn(error);
    }
    dom.restoreSessionBox.classList.add('hidden');
  }

  async function checkForSavedSession() {
    const saved = await getSavedSession();
    dom.restoreSessionBox.classList.toggle('hidden', !saved?.state?.pages?.length);
  }

  // Seleção feita no texto da página (fora das caixas editáveis).
  function pageTextSelection() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    const container = range.commonAncestorContainer.nodeType === Node.TEXT_NODE ? range.commonAncestorContainer.parentElement : range.commonAncestorContainer;
    if (!dom.pagesHost.contains(container) || container.closest?.('[contenteditable="true"]')) return null;
    return range;
  }

  let selectionEditBusy = false;
  let selectionEditQueue = '';
  async function runSelectionEdit(range, insert) {
    selectionEditBusy = true;
    selectionEditQueue = '';
    try {
      const handled = await editPageSelection(range.cloneRange(), insert);
      if (handled && selectionEditQueue) document.execCommand('insertText', false, selectionEditQueue);
    } catch (error) {
      console.error(error);
      showToast('Não foi possível editar esse trecho.');
    } finally {
      selectionEditBusy = false;
      selectionEditQueue = '';
    }
  }

  /* ── Celular: zoom com dois dedos, zoom de leitura e teclado ─────── */

  // Começar a editar com o dedo um texto que aparece minúsculo na tela
  // aproxima a página até a letra ficar legível (uns 15px na tela).
  function ensureReadableZoom(body) {
    if (!compactQuery.matches || !body?.isConnected || performance.now() - lastTouchTime > 6000) return;
    const selection = window.getSelection();
    let probe = selection?.rangeCount ? selection.getRangeAt(0).startContainer : null;
    if (probe?.nodeType === Node.TEXT_NODE) probe = probe.parentElement;
    if (!probe || !body.contains(probe)) probe = body;
    const size = parseFloat(getComputedStyle(probe).fontSize) || 12;
    if (size * state.zoom >= 11) return;
    const target = clamp(15 / size, state.zoom, 1.6);
    if (target < state.zoom + 0.02) return;
    const view = dom.workspace.getBoundingClientRect();
    const rect = body.getBoundingClientRect();
    const near = point => point.x > rect.left - 24 && point.x < rect.right + 24 && point.y > rect.top - 24 && point.y < rect.bottom + 24;
    const tap = lastTouchTap && performance.now() - lastTouchTap.time < 6000 && near(lastTouchTap) ? lastTouchTap : null;
    // Âncora: onde o dedo tocou; sem isso (caixa nova), o começo do texto.
    const x = tap ? tap.x : clamp(rect.left + 6, view.left + 8, view.right - 8);
    const y = tap ? tap.y : clamp(rect.top + 6, view.top + 8, view.bottom - 8);
    lastTouchTap = null;
    zoomAround(target, 'manual', x, y);
    requestAnimationFrame(keepCaretVisible);
  }

  // Mantém o cursor visível quando o teclado abre ou o zoom muda.
  function keepCaretVisible() {
    const active = document.activeElement;
    if (!active?.isContentEditable || !dom.workspace.contains(active)) return;
    const selection = window.getSelection();
    if (!selection?.rangeCount || !active.contains(selection.getRangeAt(0).startContainer)) return;
    const range = selection.getRangeAt(0);
    const rect = range.getClientRects()[0] || range.getBoundingClientRect();
    if (!rect || (!rect.top && !rect.bottom && !rect.left)) return;
    const view = dom.workspace.getBoundingClientRect();
    const viewport = window.visualViewport;
    const screenBottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
    const bar = dom.formatBar.classList.contains('hidden') ? 0 : dom.formatBar.getBoundingClientRect().top;
    const bottom = Math.min(view.bottom, screenBottom, bar || Infinity) - 16;
    const top = view.top + 16;
    if (rect.bottom > bottom) dom.workspace.scrollTop += rect.bottom - bottom + 24;
    else if (rect.top < top) dom.workspace.scrollTop -= top - rect.top + 24;
    if (rect.right > view.right - 12) dom.workspace.scrollLeft += rect.right - view.right + 48;
    else if (rect.left < view.left + 12) dom.workspace.scrollLeft -= view.left - rect.left + 48;
  }

  // Pinça com dois dedos: durante o gesto só a imagem é escalada (rápido);
  // no fim o zoom é aplicado de verdade e o ponto entre os dedos fica no lugar.
  function setupPinchZoom() {
    const host = dom.pagesHost;
    let pinch = null;
    let frame = 0;
    const center = touches => ({ x: (touches[0].clientX + touches[1].clientX) / 2, y: (touches[0].clientY + touches[1].clientY) / 2 });
    const spread = touches => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
    const paint = () => {
      frame = 0;
      if (!pinch) return;
      const scale = pinch.scale;
      pinchScale = scale;
      const tx = pinch.mid.x - pinch.start.x + pinch.local.x * (1 - scale);
      const ty = pinch.mid.y - pinch.start.y + pinch.local.y * (1 - scale);
      host.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    };
    dom.workspace.addEventListener('touchstart', event => {
      if (event.touches.length >= 2) multiTouch = true;
      if (event.touches.length !== 2 || pinch || !state.pages.length || isExporting) return;
      if (pointerOperation) endPointerOperation();
      hideHoverBox();
      const start = center(event.touches);
      const rect = host.getBoundingClientRect();
      pinch = {
        start, mid: start, scale: 1, zoom: state.zoom, distance: Math.max(8, spread(event.touches)),
        local: { x: start.x - rect.left, y: start.y - rect.top },
        anchor: zoomAnchorAt(start.x, start.y)
      };
      host.style.transformOrigin = '0 0';
      host.style.willChange = 'transform';
    }, { passive: true });
    dom.workspace.addEventListener('touchmove', event => {
      if (!pinch || event.touches.length < 2) return;
      if (event.cancelable) event.preventDefault();
      const zoom = clamp(pinch.zoom * spread(event.touches) / pinch.distance, ZOOM_MIN, ZOOM_MAX);
      pinch.scale = zoom / pinch.zoom;
      pinch.mid = center(event.touches);
      if (!frame) frame = requestAnimationFrame(paint);
    }, { passive: false });
    const finish = event => {
      if (!event.touches.length) multiTouch = false;
      if (!pinch || event.touches.length >= 2) return;
      const done = pinch;
      pinch = null;
      cancelAnimationFrame(frame);
      frame = 0;
      host.style.transform = '';
      host.style.transformOrigin = '';
      host.style.willChange = '';
      pinchScale = 1;
      if (Math.abs(done.scale - 1) < 0.01) return;
      setZoom(done.zoom * done.scale, 'manual');
      restoreZoomAnchor(done.anchor, done.mid.x, done.mid.y);
    };
    dom.workspace.addEventListener('touchend', finish);
    dom.workspace.addEventListener('touchcancel', finish);
    window.addEventListener('pointerup', event => {
      if (event.pointerType === 'touch') lastTouchTime = performance.now();
    }, true);
  }

  // Teclado do celular: a barra de formatação fica logo acima dele, mesmo nos
  // navegadores em que o teclado cobre a página em vez de encolhê-la.
  function setupKeyboardInset() {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => {
      const covered = viewport.scale > 1.01 ? 0 : Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
      document.documentElement.style.setProperty('--kb', `${Math.round(covered)}px`);
    };
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    update();
  }

  function closeMenus(except) {
    $$('.menu, .help-popover').forEach(menu => { if (menu !== except) menu.classList.add('hidden'); });
  }

  function toggleMenu(menu) {
    const open = menu.classList.contains('hidden');
    closeMenus();
    menu.classList.toggle('hidden', !open);
  }

  function bindEvents() {
    const openPdf = () => { closeMenus(); dom.pdfFileInput.click(); };
    $('#openPdfBtn').addEventListener('click', openPdf);
    $('#emptyOpenPdfBtn').addEventListener('click', openPdf);
    dom.pdfFileInput.addEventListener('change', event => openPdfFile(event.target.files?.[0]));

    const newDocument = () => { closeMenus(); showNewDocumentDialog(); };
    $('#newDocumentBtn').addEventListener('click', newDocument);
    $('#emptyNewDocumentBtn').addEventListener('click', newDocument);
    $('#newDocumentForm').addEventListener('submit', event => {
      if (event.submitter?.value === 'cancel') return;
      event.preventDefault();
      createNewDocumentFromDialog();
    });

    $('#openProjectBtn').addEventListener('click', () => { closeMenus(); dom.projectFileInput.click(); });
    dom.projectFileInput.addEventListener('change', event => openProjectFile(event.target.files?.[0]));
    $('#saveProjectBtn').addEventListener('click', () => { closeMenus(); saveProjectFile(); });
    $('#exportPdfBtn').addEventListener('click', () => { closeMenus(); exportPdf(); });
    $('#exportHtmlBtn').addEventListener('click', () => { closeMenus(); exportHtml(); });

    $('#openMenuBtn').addEventListener('click', event => { event.stopPropagation(); toggleMenu($('#openMenu')); });
    $('#downloadMenuBtn').addEventListener('click', event => { event.stopPropagation(); toggleMenu($('#downloadMenu')); });
    $('#helpBtn').addEventListener('click', event => { event.stopPropagation(); toggleMenu($('#helpPopover')); });
    document.addEventListener('click', event => {
      if (!event.target.closest?.('.menu, .help-popover, .menu-wrap, #helpBtn')) closeMenus();
    });

    $('#undoBtn').addEventListener('click', undoLastAction);
    $('#zoomOutBtn').addEventListener('click', () => zoomAround(state.zoom - .1, 'manual'));
    $('#zoomInBtn').addEventListener('click', () => zoomAround(state.zoom + .1, 'manual'));
    $('#zoomLabel').addEventListener('click', () => zoomAround(fitWidthZoom(), 'fit'));
    $('#pagesToggleBtn').addEventListener('click', () => setPagesDrawer(!dom.app.classList.contains('pages-open')));
    $('#drawerBackdrop').addEventListener('click', () => setPagesDrawer(false));

    $('#addPageBtn').addEventListener('click', () => addBlankPage(true));
    $('#duplicatePageBtn').addEventListener('click', duplicateCurrentPage);
    $('#deletePageBtn').addEventListener('click', deleteCurrentPage);
    $('#movePageUpBtn').addEventListener('click', () => moveCurrentPage(-1));
    $('#movePageDownBtn').addEventListener('click', () => moveCurrentPage(1));

    $('#addTextBtn').addEventListener('click', () => addTextElement());
    $('#addWhiteoutBtn').addEventListener('click', addWhiteoutElement);
    $('#addHighlightBtn').addEventListener('click', addHighlightElement);
    $('#addImageBtn').addEventListener('click', () => {
      imageInsertTargetPageId = state.currentPageId;
      dom.imageFileInput.click();
    });
    dom.imageFileInput.addEventListener('change', async event => {
      try { await addImageFromFile(event.target.files?.[0]); }
      catch (error) { console.error(error); showToast('Não foi possível inserir a imagem.'); }
      event.target.value = '';
      imageInsertTargetPageId = null;
    });

    // Barra de formatação (não tira o foco do texto ao clicar nos botões).
    dom.formatBar.addEventListener('mousedown', event => {
      if (event.target.closest('button, .color-btn')) event.preventDefault();
    });
    $('#fontFamily').addEventListener('change', event => applyFormatting('fontFamily', event.target.value));
    $('#fontSize').addEventListener('change', event => applyFormatting('fontSize', event.target.value));
    $('#boldBtn').addEventListener('click', () => applyFormatting('bold'));
    $('#italicBtn').addEventListener('click', () => applyFormatting('italic'));
    $('#underlineBtn').addEventListener('click', () => applyFormatting('underline'));
    $('#alignBtn').addEventListener('click', () => applyFormatting('align'));
    $('#textColor').addEventListener('input', event => applyFormatting('color', event.target.value));
    $('#formatDoneBtn').addEventListener('click', () => {
      document.activeElement?.blur?.();
      window.getSelection()?.removeAllRanges();
      clearSelection();
    });
    $('#formatActionBtn').addEventListener('click', () => {
      const element = getElement()?.element;
      if (!element) return;
      deleteSelectedElement();
      showToast(element.reflow ? 'O bloco voltou ao texto original do PDF.' : 'Caixa de texto removida.');
    });

    $('#fillColor').addEventListener('input', event => applyFillColor(event.target.value));
    $('#floatDuplicate').addEventListener('click', duplicateSelectedElement);
    $('#floatRotate').addEventListener('click', () => rotateSelectedElement(90));
    $('#floatDelete').addEventListener('click', deleteSelectedElement);

    $('#restoreSessionBtn').addEventListener('click', restoreSavedSession);
    $('#discardSessionBtn').addEventListener('click', clearSavedSession);

    // Clique no texto da página: vira editável com o cursor ali. Arrastar seleciona.
    dom.pagesHost.addEventListener('pointerup', event => {
      if (event.pointerType === 'touch') {
        if (multiTouch) return;
        lastTouchTap = { x: event.clientX, y: event.clientY, time: performance.now() };
      }
      if (event.button !== 0 || pointerOperation) return;
      const span = event.target.closest?.('.text-layer span');
      const dragged = window.getSelection();
      if (!span && state.mode === 'edit' && !event.target.closest?.('.editor-element') && (!dragged || dragged.isCollapsed || !dragged.toString().trim())) {
        const paper = event.target.closest?.('.paper');
        if (paper) {
          figureAtPoint(paper, event)
            .then(hit => hit && convertFigure(hit))
            .catch(error => { console.error(error); showToast('Não foi possível soltar essa figura.'); });
        }
        return;
      }
      if (!span || span.classList.contains('converted')) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.toString().trim()) return;
      editTextAtPoint(span, event).catch(error => {
        console.error(error);
        showToast('Não foi possível editar esse texto.');
      });
    });
    let hoverFrame = 0;
    dom.pagesHost.addEventListener('pointerover', event => {
      cancelAnimationFrame(hoverFrame);
      // No toque não existe "passar por cima": o contorno ficaria preso na tela.
      if (event.pointerType === 'touch') return;
      const span = event.target.closest?.('.text-layer span');
      const paper = !span && !event.buttons && !event.target.closest?.('.editor-element') ? event.target.closest?.('.paper') : null;
      hoverFrame = requestAnimationFrame(() => {
        if (span && !event.buttons) showHoverBox(span);
        else if (paper && state.mode === 'edit') showFigureHover(paper, event).catch(() => hideHoverBox());
        else hideHoverBox();
      });
    });
    // Sobre o fundo da página o pointerover não se repete: acompanha o movimento.
    let figureFrame = 0;
    dom.pagesHost.addEventListener('pointermove', event => {
      if (event.pointerType === 'touch' || event.buttons || event.target.closest?.('.text-layer span, .editor-element')) return;
      const paper = event.target.closest?.('.paper');
      if (!paper || state.mode !== 'edit') return;
      cancelAnimationFrame(figureFrame);
      figureFrame = requestAnimationFrame(() => showFigureHover(paper, event).catch(() => hideHoverBox()));
    });
    dom.pagesHost.addEventListener('pointerleave', hideHoverBox);

    document.addEventListener('selectionchange', () => {
      saveSelectionRange();
      requestAnimationFrame(() => {
        handOffCaret();
        positionFormatBar();
        syncFormatBarFromSelection();
      });
    });
    document.addEventListener('focusin', event => {
      const body = event.target.closest?.('.element-body, .flow-editor');
      if (body && body.isContentEditable && body.classList.contains('element-body')) showFormatBar(body);
      else if (body?.classList.contains('flow-editor')) showFormatBar(body);
      if (body?.isContentEditable) ensureReadableZoom(body);
    });
    document.addEventListener('focusout', event => {
      const next = event.relatedTarget;
      if (next && (dom.formatBar.contains(next) || next.closest?.('.element-body, .flow-editor'))) return;
      setTimeout(() => {
        const active = document.activeElement;
        if (!active?.closest?.('.element-body, .flow-editor, #formatBar')) hideFormatBar();
      }, 0);
    });

    document.addEventListener('paste', event => {
      const range = pageTextSelection();
      if (!range) return;
      const text = event.clipboardData?.getData('text/plain');
      if (!text) return;
      event.preventDefault();
      runSelectionEdit(range, text.replace(/\r\n?/g, '\n'));
    });

    document.addEventListener('keydown', event => {
      const modifier = event.ctrlKey || event.metaKey;
      const inEditableField = Boolean(event.target.closest?.('[contenteditable="true"], input, textarea, select'));
      // Texto selecionado na página + tecla: apaga ou substitui dentro do bloco.
      if (!inEditableField && !modifier && !event.altKey) {
        const typed = event.key.length === 1;
        const editing = typed || event.key === 'Backspace' || event.key === 'Delete' || event.key === 'Enter';
        if (selectionEditBusy && editing) {
          event.preventDefault();
          if (typed) selectionEditQueue += event.key;
          return;
        }
        const range = editing ? pageTextSelection() : null;
        if (range) {
          event.preventDefault();
          runSelectionEdit(range, typed ? event.key : event.key === 'Enter' ? '\n' : '');
          return;
        }
      }
      if (modifier && event.key.toLowerCase() === 's') {
        event.preventDefault();
        saveSessionNow();
        showToast('Salvo neste navegador.');
      }
      if (modifier && event.key.toLowerCase() === 'z' && !inEditableField) {
        event.preventDefault();
        undoLastAction();
      }
      if (modifier && (event.key === '=' || event.key === '+')) {
        event.preventDefault();
        zoomAround(state.zoom + .1, 'manual');
      }
      if (modifier && event.key === '-') {
        event.preventDefault();
        zoomAround(state.zoom - .1, 'manual');
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedElementId && !inEditableField) {
        event.preventDefault();
        deleteSelectedElement();
      }
      if (event.key === 'Escape') {
        closeMenus();
        if (document.activeElement?.closest?.('[contenteditable="true"], input, textarea')) document.activeElement.blur();
        clearSelection();
      }
    });

    dom.workspace.addEventListener('wheel', event => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoomAround(state.zoom + (event.deltaY < 0 ? .1 : -.1), 'manual', event.clientX, event.clientY);
    }, { passive: false });
    setupPinchZoom();
    setupKeyboardInset();

    // O zoom do navegador e a troca de monitor mudam o devicePixelRatio; girar
    // o celular muda a largura (o zoom "ajustado à largura" acompanha).
    let refitTimer = 0;
    window.addEventListener('resize', () => {
      schedulePdfRerender();
      clearTimeout(refitTimer);
      refitTimer = setTimeout(() => {
        if (!compactQuery.matches) setPagesDrawer(false);
        if (state.zoomFit && state.pages.length && !isExporting) {
          const fit = fitWidthZoom();
          if (Math.abs(fit - state.zoom) > 0.005) zoomAround(fit, 'fit');
        }
        keepCaretVisible();
      }, 140);
    });

    let dragDepth = 0;
    window.addEventListener('dragenter', event => {
      if (!event.dataTransfer?.types?.includes('Files')) return;
      dragDepth++;
      dom.app.classList.add('dropping');
    });
    window.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) dom.app.classList.remove('dropping');
    });
    window.addEventListener('dragover', event => event.preventDefault());
    window.addEventListener('drop', async event => {
      event.preventDefault();
      dragDepth = 0;
      dom.app.classList.remove('dropping');
      const file = event.dataTransfer?.files?.[0];
      if (!file) return;
      const name = file.name || '';
      try {
        if (file.type === 'application/pdf' || /\.pdf$/i.test(name)) await openPdfFile(file);
        else if (/\.json$/i.test(name)) await openProjectFile(file);
        else if (file.type.startsWith('image/')) {
          if (!state.pages.length) showToast('Abra ou crie um documento antes de inserir imagens.');
          else await addImageFromFile(file, state.currentPageId);
        } else showToast('Arquivo não suportado. Solte um PDF, uma imagem ou um projeto .json.');
      } catch (error) {
        console.error(error);
        showToast('Não foi possível abrir o arquivo solto.');
      }
    });

    const reposition = () => {
      const node = selectedElementId ? $(`.editor-element[data-element-id="${CSS.escape(selectedElementId)}"]`) : null;
      if (node && !dom.pageFloatToolbar.classList.contains('hidden')) positionFloatToolbar(node);
      positionFormatBar();
    };
    dom.workspace.addEventListener('scroll', reposition, { passive: true });
    window.addEventListener('resize', reposition);
  }


  async function init() {
    bindEvents();
    applyAppDocumentState();
    await checkForSavedSession();
  }

  init();
})();
