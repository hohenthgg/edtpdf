/* Leitura e filtragem do conteúdo das páginas originais para a exportação vetorial.
 *
 * Cada página editada é refeita a partir de pedaços da página original. Para o
 * texto continuar sendo texto (e aparecer uma vez só), o conteúdo original é
 * separado em duas versões:
 *   - "graphics": tudo, menos os comandos que mostram texto;
 *   - "text": só o texto, e só os trechos que caem na área pedida.
 * Assim o desenho pode ser recortado à vontade sem duplicar nem esconder texto
 * por baixo de outra coisa.
 */
(function () {
  'use strict';

  const WHITE = new Set([0, 9, 10, 12, 13, 32]);
  const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]);
  const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)$/;
  const encoder = new TextEncoder();

  /* ── Leitura do content stream ─────────────────────────────── */

  function parseContent(bytes) {
    const ops = [];
    let i = 0;
    let args = [];
    let start = -1;
    const n = bytes.length;

    const skipWhite = () => {
      while (i < n) {
        const c = bytes[i];
        if (WHITE.has(c)) i++;
        else if (c === 37) { while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++; }
        else break;
      }
    };

    const readRegular = () => {
      const from = i;
      while (i < n && !WHITE.has(bytes[i]) && !DELIM.has(bytes[i])) i++;
      return String.fromCharCode(...bytes.subarray(from, i));
    };

    const readName = () => {
      i++; // '/'
      const raw = readRegular();
      return raw.replace(/#([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    };

    const readLiteral = () => {
      i++; // '('
      const out = [];
      let depth = 1;
      while (i < n) {
        const c = bytes[i++];
        if (c === 92) { // barra invertida
          const e = bytes[i++];
          if (e === 110) out.push(10);
          else if (e === 114) out.push(13);
          else if (e === 116) out.push(9);
          else if (e === 98) out.push(8);
          else if (e === 102) out.push(12);
          else if (e === 13) { if (bytes[i] === 10) i++; }
          else if (e === 10) { /* continuação de linha */ }
          else if (e >= 48 && e <= 55) {
            let value = e - 48;
            for (let k = 0; k < 2 && bytes[i] >= 48 && bytes[i] <= 55; k++) value = value * 8 + (bytes[i++] - 48);
            out.push(value & 255);
          } else out.push(e);
        } else if (c === 40) { depth++; out.push(c); }
        else if (c === 41) { depth--; if (!depth) break; out.push(c); }
        else out.push(c);
      }
      return { t: 'str', bytes: out };
    };

    const readHex = () => {
      i++; // '<'
      let digits = '';
      while (i < n && bytes[i] !== 62) {
        const c = bytes[i++];
        if (!WHITE.has(c)) digits += String.fromCharCode(c);
      }
      i++; // '>'
      if (digits.length % 2) digits += '0';
      const out = [];
      for (let k = 0; k < digits.length; k += 2) out.push(parseInt(digits.slice(k, k + 2), 16) || 0);
      return { t: 'str', bytes: out };
    };

    const readObject = () => {
      skipWhite();
      if (i >= n) return null;
      const c = bytes[i];
      if (c === 47) return { t: 'name', v: readName() };
      if (c === 40) return readLiteral();
      if (c === 60 && bytes[i + 1] === 60) {
        i += 2;
        const entries = [];
        for (;;) {
          skipWhite();
          if (i >= n) break;
          if (bytes[i] === 62 && bytes[i + 1] === 62) { i += 2; break; }
          const item = readObject();
          if (!item) break;
          entries.push(item);
        }
        return { t: 'dict', entries };
      }
      if (c === 60) return readHex();
      if (c === 91) {
        i++;
        const items = [];
        for (;;) {
          skipWhite();
          if (i >= n) break;
          if (bytes[i] === 93) { i++; break; }
          const item = readObject();
          if (!item) break;
          items.push(item);
        }
        return { t: 'arr', items };
      }
      if (c === 93 || c === 41 || c === 62 || c === 123 || c === 125) { i++; return { t: 'junk' }; }
      const word = readRegular();
      if (NUMBER.test(word)) return { t: 'num', v: parseFloat(word) };
      if (word === 'true' || word === 'false') return { t: 'bool', v: word === 'true' };
      if (word === 'null') return { t: 'null' };
      return { t: 'op', v: word };
    };

    while (i < n) {
      skipWhite();
      if (i >= n) break;
      const at = i;
      const token = readObject();
      if (!token) break;
      if (token.t !== 'op') {
        if (start < 0) start = at;
        args.push(token);
        continue;
      }
      const op = token.v;
      if (start < 0) start = at;
      if (op === 'BI') {
        // Imagem embutida: o dicionário vai até ID, os dados binários até EI.
        for (;;) {
          skipWhite();
          if (i >= n) break;
          const save = i;
          const item = readObject();
          if (!item) break;
          if (item.t === 'op' && item.v === 'ID') { i = Math.min(n, i + 1); break; }
          if (item.t === 'op') { i = save; break; }
        }
        while (i < n) {
          if (bytes[i] === 69 && bytes[i + 1] === 73 && WHITE.has(bytes[i - 1]) && (i + 2 >= n || WHITE.has(bytes[i + 2]) || DELIM.has(bytes[i + 2]))) { i += 2; break; }
          i++;
        }
      }
      ops.push({ op, args, start, end: i });
      args = [];
      start = -1;
    }
    return ops;
  }

  /* ── Matrizes (convenção do PDF: ponto × matriz) ───────────── */

  function mul(m1, m2) {
    return [
      m1[0] * m2[0] + m1[1] * m2[2],
      m1[0] * m2[1] + m1[1] * m2[3],
      m1[2] * m2[0] + m1[3] * m2[2],
      m1[2] * m2[1] + m1[3] * m2[3],
      m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
      m1[4] * m2[1] + m1[5] * m2[3] + m2[5]
    ];
  }

  function apply(m, x, y) {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  }

  function invert(m) {
    const det = m[0] * m[3] - m[1] * m[2];
    if (!det) return [1, 0, 0, 1, 0, 0];
    return [
      m[3] / det, -m[1] / det, -m[2] / det, m[0] / det,
      (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det
    ];
  }

  function fmt(value) {
    if (!Number.isFinite(value)) return '0';
    const text = value.toFixed(5).replace(/\.?0+$/, '');
    return text === '-0' ? '0' : text;
  }

  /* ── Larguras das fontes (para manter as posições ao tirar um trecho) ── */

  const fontInfoCache = new WeakMap();

  function num(obj, fallback = 0) {
    return obj && typeof obj.asNumber === 'function' ? obj.asNumber() : fallback;
  }

  function fontInfo(PDFLib, fontDict) {
    if (!fontDict) return { twoByte: false, width: () => 500, scale: 0.001 };
    if (fontInfoCache.has(fontDict)) return fontInfoCache.get(fontDict);
    const { PDFName, PDFArray, PDFDict } = PDFLib;
    const subtype = fontDict.lookup(PDFName.of('Subtype'))?.toString() || '';
    let info;
    if (subtype === '/Type0') {
      const descendants = fontDict.lookup(PDFName.of('DescendantFonts'), PDFArray);
      const desc = descendants?.lookup(0, PDFDict);
      const dw = num(desc?.lookup(PDFName.of('DW')), 1000);
      const map = new Map();
      const w = desc?.lookup(PDFName.of('W'));
      if (w instanceof PDFArray) {
        for (let k = 0; k < w.size();) {
          const first = num(w.lookup(k));
          const next = w.lookup(k + 1);
          if (next instanceof PDFArray) {
            for (let j = 0; j < next.size(); j++) map.set(first + j, num(next.lookup(j)));
            k += 2;
          } else {
            const last = num(next);
            const value = num(w.lookup(k + 2));
            for (let code = first; code <= last && code - first < 65536; code++) map.set(code, value);
            k += 3;
          }
        }
      }
      info = { twoByte: true, scale: 0.001, width: code => (map.has(code) ? map.get(code) : dw) };
    } else {
      const first = num(fontDict.lookup(PDFName.of('FirstChar')), 0);
      const widthsObj = fontDict.lookup(PDFName.of('Widths'));
      const widths = widthsObj instanceof PDFArray ? Array.from({ length: widthsObj.size() }, (_, k) => num(widthsObj.lookup(k))) : null;
      const descriptor = fontDict.lookup(PDFName.of('FontDescriptor'));
      const missing = num(descriptor instanceof PDFDict ? descriptor.lookup(PDFName.of('MissingWidth')) : null, widths ? 0 : 500);
      let scale = 0.001;
      if (subtype === '/Type3') {
        const matrix = fontDict.lookup(PDFName.of('FontMatrix'));
        scale = matrix instanceof PDFArray ? num(matrix.lookup(0), 0.001) : 0.001;
      }
      info = {
        twoByte: false,
        scale,
        width: code => {
          const value = widths ? widths[code - first] : undefined;
          return value == null ? missing : value;
        }
      };
    }
    fontInfoCache.set(fontDict, info);
    return info;
  }

  // Deslocamento horizontal (em unidades do espaço de texto) de um trecho.
  function advanceOf(info, bytes, ts) {
    let total = 0;
    const step = info.twoByte ? 2 : 1;
    for (let k = 0; k + step - 1 < bytes.length; k += step) {
      const code = info.twoByte ? (bytes[k] << 8) | bytes[k + 1] : bytes[k];
      const w0 = info.width(code) * info.scale;
      const wordSpace = !info.twoByte && code === 32 ? ts.tw : 0;
      total += (w0 * ts.fs + ts.tc + wordSpace) * ts.th;
    }
    return total;
  }

  /* ── Filtro ─────────────────────────────────────────────────── */

  const PATH_BUILD = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're']);
  const PATH_PAINT = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'n']);
  const SHOW = new Set(['Tj', 'TJ', "'", '"']);

  function decodeStream(PDFLib, stream) {
    if (!stream) return new Uint8Array(0);
    if (stream instanceof PDFLib.PDFRawStream) return PDFLib.decodePDFRawStream(stream).decode();
    if (typeof stream.getUnencodedContents === 'function') return stream.getUnencodedContents();
    if (typeof stream.getContents === 'function') return stream.getContents();
    return new Uint8Array(0);
  }

  function concatBytes(chunks) {
    const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const out = new Uint8Array(size);
    let at = 0;
    chunks.forEach(chunk => { out.set(chunk, at); at += chunk.length; });
    return out;
  }

  /**
   * mode 'graphics': tira os comandos que mostram texto.
   * mode 'text': deixa só o texto (e os recortes) cujo ponto de ancoragem passa em keep(x, y),
   *   com x, y no espaço do usuário da página.
   */
  function filterContent(env, bytes, resources, mode, keep, ctm, depth = 0) {
    const { PDFLib, context } = env;
    const { PDFName, PDFDict } = PDFLib;
    const ops = parseContent(bytes);
    const chunks = [];
    const push = text => chunks.push(encoder.encode(text));
    const raw = op => { chunks.push(bytes.subarray(op.start, op.end)); chunks.push(encoder.encode('\n')); };
    const fonts = resources?.lookup(PDFName.of('Font'));
    const xobjects = resources?.lookup(PDFName.of('XObject'));
    const extra = new Map();
    let kept = 0;
    let hadText = 0;

    let gs = { ctm: ctm.slice(), tc: 0, tw: 0, th: 1, tl: 0, fs: 0, rise: 0, font: null };
    const stack = [];
    let tm = [1, 0, 0, 1, 0, 0];
    let tlm = [1, 0, 0, 1, 0, 0];
    let pathBuffer = [];
    let clipping = false;

    const fontDictOf = name => (fonts instanceof PDFDict ? fonts.lookup(PDFName.of(name)) : null);
    const moveText = (tx, ty) => { tlm = mul([1, 0, 0, 1, tx, ty], tlm); tm = tlm.slice(); };
    const anchor = () => {
      const local = apply(tm, 0, gs.rise + 0.3 * gs.fs);
      return apply(gs.ctm, local[0], local[1]);
    };
    const advance = tx => { tm = mul([1, 0, 0, 1, tx, 0], tm); };
    const showAdvance = items => {
      const info = fontInfo(PDFLib, gs.font);
      let total = 0;
      items.forEach(item => {
        if (item.t === 'str') total += advanceOf(info, item.bytes, gs);
        else if (item.t === 'num') total += (-item.v / 1000) * gs.fs * gs.th;
      });
      return total;
    };
    // Trecho retirado: o cursor de texto anda o mesmo tanto, sem desenhar nada.
    const skipText = total => {
      const unit = gs.fs * gs.th;
      if (unit && Math.abs(total) > 1e-6) push(`[${fmt(-total * 1000 / unit)}] TJ\n`);
    };

    for (const op of ops) {
      const name = op.op;
      const args = op.args;
      switch (name) {
        case 'q':
          stack.push({ ...gs, ctm: gs.ctm.slice() });
          raw(op);
          continue;
        case 'Q':
          if (stack.length) gs = stack.pop();
          raw(op);
          continue;
        case 'cm':
          if (args.length >= 6) gs.ctm = mul(args.slice(0, 6).map(a => a.v || 0), gs.ctm);
          raw(op);
          continue;
        case 'BT':
          tm = [1, 0, 0, 1, 0, 0];
          tlm = [1, 0, 0, 1, 0, 0];
          raw(op);
          continue;
        case 'Tf':
          gs.font = fontDictOf(args[0]?.v);
          gs.fs = args[1]?.v || 0;
          raw(op);
          continue;
        case 'Tc': gs.tc = args[0]?.v || 0; raw(op); continue;
        case 'Tw': gs.tw = args[0]?.v || 0; raw(op); continue;
        case 'Tz': gs.th = (args[0]?.v ?? 100) / 100; raw(op); continue;
        case 'TL': gs.tl = args[0]?.v || 0; raw(op); continue;
        case 'Ts': gs.rise = args[0]?.v || 0; raw(op); continue;
        case 'Td': moveText(args[0]?.v || 0, args[1]?.v || 0); raw(op); continue;
        case 'TD': gs.tl = -(args[1]?.v || 0); moveText(args[0]?.v || 0, args[1]?.v || 0); raw(op); continue;
        case 'Tm':
          tlm = args.slice(0, 6).map(a => a.v || 0);
          tm = tlm.slice();
          raw(op);
          continue;
        case 'T*': moveText(0, -gs.tl); raw(op); continue;
        default: break;
      }

      if (SHOW.has(name)) {
        hadText++;
        let items;
        let prefix = '';
        if (name === "'") {
          moveText(0, -gs.tl);
          prefix = 'T*\n';
          items = [args[0]];
        } else if (name === '"') {
          gs.tw = args[0]?.v || 0;
          gs.tc = args[1]?.v || 0;
          moveText(0, -gs.tl);
          prefix = `${fmt(gs.tw)} Tw ${fmt(gs.tc)} Tc T*\n`;
          items = [args[2]];
        } else if (name === 'TJ') {
          items = args[0]?.items || [];
        } else {
          items = [args[0]];
        }
        items = items.filter(Boolean);
        const total = showAdvance(items);
        const [ax, ay] = anchor();
        if (mode === 'text' && keep(ax, ay)) {
          kept++;
          raw(op);
        } else {
          if (prefix) push(prefix);
          if (mode === 'text') skipText(total);
        }
        advance(total);
        continue;
      }

      if (mode === 'graphics') {
        if (name === 'Do') {
          const replaced = deriveForm(args[0]?.v);
          if (replaced === null) raw(op);
          else if (replaced) push(`/${replaced} Do\n`);
          continue;
        }
        raw(op);
        continue;
      }

      // Modo texto: tira tudo o que pinta, mantém estado e recortes.
      if (PATH_BUILD.has(name)) { pathBuffer.push(op); continue; }
      if (name === 'W' || name === 'W*') { pathBuffer.push(op); clipping = true; continue; }
      if (PATH_PAINT.has(name)) {
        if (clipping) {
          pathBuffer.forEach(raw);
          push('n\n');
        }
        pathBuffer = [];
        clipping = false;
        continue;
      }
      if (name === 'sh' || name === 'BI' || name === 'EI' || name === 'ID') continue;
      if (name === 'Do') {
        const replaced = deriveForm(args[0]?.v);
        if (replaced) push(`/${replaced} Do\n`);
        continue;
      }
      raw(op);
    }

    // Form XObjects: versão derivada (sem texto, ou só com o texto da área).
    function deriveForm(xname) {
      if (!xname || !(xobjects instanceof PDFDict)) return mode === 'graphics' ? null : '';
      const stream = xobjects.lookup(PDFName.of(xname));
      const dict = stream?.dict;
      if (!dict || dict.lookup(PDFName.of('Subtype'))?.toString() !== '/Form' || depth > 8) return mode === 'graphics' ? null : '';
      const matrixObj = dict.lookup(PDFName.of('Matrix'));
      const matrix = matrixObj && typeof matrixObj.size === 'function' && matrixObj.size() === 6
        ? Array.from({ length: 6 }, (_, k) => num(matrixObj.lookup(k))) : [1, 0, 0, 1, 0, 0];
      const formResources = dict.lookup(PDFName.of('Resources')) || resources;
      const content = decodeStream(PDFLib, stream);
      const result = filterContent(env, content, formResources instanceof PDFDict ? formResources : resources, mode, keep, mul(matrix, gs.ctm), depth + 1);
      if (mode === 'graphics' && !result.hadText) return null;
      if (mode === 'text' && !result.kept) return '';
      hadText += result.hadText;
      kept += result.kept;
      const entries = {};
      dict.entries().forEach(([key, value]) => {
        const k = key.decodeText ? key.decodeText() : key.toString().slice(1);
        if (!['Length', 'Filter', 'DecodeParms', 'Resources'].includes(k)) entries[k] = value;
      });
      entries.Resources = result.resources || formResources;
      const ref = context.register(context.flateStream(result.bytes, entries));
      const alias = `VX${++env.counter}`;
      extra.set(alias, ref);
      return alias;
    }

    let outResources = resources;
    if (extra.size) {
      outResources = PDFDict.withContext(context);
      if (resources instanceof PDFDict) resources.entries().forEach(([key, value]) => outResources.set(key, value));
      const xdict = PDFDict.withContext(context);
      if (xobjects instanceof PDFDict) xobjects.entries().forEach(([key, value]) => xdict.set(key, value));
      extra.forEach((ref, alias) => xdict.set(PDFName.of(alias), ref));
      outResources.set(PDFName.of('XObject'), xdict);
    }
    return { bytes: concatBytes(chunks), kept, hadText, resources: outResources };
  }

  // Conteúdo completo de uma página (pode estar dividido em vários streams).
  function pageContent(PDFLib, pageNode) {
    const { PDFArray, PDFName } = PDFLib;
    const contents = pageNode.lookup(PDFName.of('Contents'));
    if (!contents) return new Uint8Array(0);
    if (contents instanceof PDFArray) {
      const parts = [];
      for (let k = 0; k < contents.size(); k++) {
        parts.push(decodeStream(PDFLib, contents.lookup(k)));
        parts.push(encoder.encode('\n'));
      }
      return concatBytes(parts);
    }
    return decodeStream(PDFLib, contents);
  }

  window.PdfVector = { parseContent, filterContent, pageContent, decodeStream, mul, apply, invert, fmt };
})();
