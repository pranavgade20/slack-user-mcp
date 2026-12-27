function textElement(text, style = {}) {
  return {type: 'text', text, ...(Object.keys(style).length ? {style} : {})};
}

function findMarker(text, marker, start) {
  for (let i = start; i <= text.length - marker.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (!text.startsWith(marker, i)) continue;
    if ((marker === '_' || marker === '__') && /[A-Za-z0-9]/.test(text[i + marker.length] || '')) continue;
    if (marker.length === 1) {
      let run = 1;
      while (text[i + run] === marker) run++;
      if (run === 2) { i++; continue; }
      if (run >= 3) return i + run - 1;
      if (text[i - 1] === marker) continue;
    } else if (marker.length === 2 && text[i + 2] === marker[0]) {
      return i + 1;
    }
    return i;
  }
  return -1;
}

function slackToken(token) {
  if (/^@[A-Z][A-Z0-9]{1,31}$/.test(token)) return {type: 'user', user_id: token.slice(1)};
  if (/^#[A-Z][A-Z0-9]{1,31}$/.test(token)) return {type: 'channel', channel_id: token.slice(1)};
  if (/^!(?:here|channel|everyone)$/.test(token)) return {type: 'broadcast', range: token.slice(1)};
  const [url, label] = token.split('|');
  if (/^https?:\/\/\S+$/.test(url)) return {type: 'link', url, ...(label ? {text: label} : {})};
}

function inline(text, style = {}) {
  const elements = [];
  let buffer = '', i = 0;
  const flush = () => {
    if (buffer) elements.push(textElement(buffer, style));
    buffer = '';
  };
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length && /[\\`*_[\]<>~]/.test(text[i + 1])) {
      buffer += text[i + 1]; i += 2; continue;
    }
    if (text[i] === '`') {
      const end = findMarker(text, '`', i + 1);
      if (end > i + 1) {
        flush();
        elements.push(textElement(text.slice(i + 1, end), {...style, code: true}));
        i = end + 1; continue;
      }
    }
    let matched = false;
    for (const [marker, styles] of [
      ['***', {bold: true, italic: true}], ['___', {bold: true, italic: true}],
      ['**', {bold: true}], ['__', {bold: true}], ['~~', {strike: true}],
      ['*', {italic: true}], ['_', {italic: true}],
    ]) {
      if (!text.startsWith(marker, i)) continue;
      if ((marker === '_' || marker === '__') && /[A-Za-z0-9]/.test(text[i - 1] || '')) continue;
      const end = findMarker(text, marker, i + marker.length);
      if (end <= i + marker.length) continue;
      flush();
      elements.push(...inline(text.slice(i + marker.length, end), {...style, ...styles}));
      i = end + marker.length;
      matched = true;
      break;
    }
    if (matched) continue;
    if (text[i] === '[') {
      const match = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)(?:\s+["'][^"']*["'])?\)/.exec(text.slice(i));
      if (match) {
        flush();
        elements.push({type: 'link', url: match[2], text: match[1]});
        i += match[0].length;
        continue;
      }
    }
    if (text[i] === '<') {
      const end = text.indexOf('>', i + 1);
      if (end > i + 1) {
        const element = slackToken(text.slice(i + 1, end));
        if (element) {
          flush(); elements.push(element); i = end + 1; continue;
        }
      }
    }
    const url = /^https?:\/\/[^\s<>]+/.exec(text.slice(i));
    if (url && (i === 0 || /[\s(]/.test(text[i - 1]))) {
      let value = url[0], suffix = '';
      while (/[.,!?;:)]$/.test(value)) { suffix = value.at(-1) + suffix; value = value.slice(0, -1); }
      if (value) {
        flush(); elements.push({type: 'link', url: value});
        buffer = suffix; i += url[0].length; continue;
      }
    }
    buffer += text[i++];
  }
  flush();
  return elements;
}

export function richTextBlocks(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let paragraph = [], quote = [], list, code;
  const flushParagraph = () => {
    if (paragraph.length) blocks.push({type: 'rich_text_section', elements: inline(paragraph.join('\n'))});
    paragraph = [];
  };
  const flushQuote = () => {
    if (quote.length) blocks.push({type: 'rich_text_quote', elements: inline(quote.join('\n'))});
    quote = [];
  };
  const flushList = () => {
    if (list) blocks.push({...list});
    list = undefined;
  };
  const flushText = () => { flushParagraph(); flushQuote(); flushList(); };
  for (const line of lines) {
    const fence = /^\s*```/.exec(line);
    if (fence) {
      if (code) {
        blocks.push({type: 'rich_text_preformatted', border: 0, elements: [textElement(code.join('\n'))]});
        code = undefined;
      } else {
        flushText(); code = [];
      }
      continue;
    }
    if (code) { code.push(line); continue; }
    if (!line.trim()) { flushText(); continue; }
    const heading = /^\s*(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flushText();
      blocks.push({type: 'rich_text_header', level: heading[1].length, elements: inline(heading[2])});
      continue;
    }
    const bullet = /^\s*[-+*]\s+(.+)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (bullet || ordered) {
      flushParagraph(); flushQuote();
      const style = bullet ? 'bullet' : 'ordered';
      if (list?.style !== style) {
        flushList();
        list = {type: 'rich_text_list', style, indent: 0, border: 0, elements: []};
      }
      list.elements.push({type: 'rich_text_section', elements: inline((bullet || ordered)[1])});
      continue;
    }
    const quoted = /^\s*>\s?(.*)$/.exec(line);
    if (quoted) {
      flushParagraph(); flushList(); quote.push(quoted[1]); continue;
    }
    flushQuote(); flushList(); paragraph.push(line);
  }
  if (code) blocks.push({type: 'rich_text_preformatted', border: 0, elements: [textElement(code.join('\n'))]});
  flushText();
  return [{type: 'rich_text', elements: blocks}];
}
