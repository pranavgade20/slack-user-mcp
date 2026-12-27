import {randomUUID} from 'node:crypto';
import {z} from 'zod/v4';
import {maxFileBytes, maxUploadBytes, SlackError} from './slack-session.mjs';

const fileId = z.string().regex(/^F[A-Z0-9]{2,30}$/);
export const fileIds = z.array(fileId).min(1).max(10).refine(ids => new Set(ids).size === ids.length,
  'Each file ID must appear only once.');
const inlineImageBytes = 4 * 1024 * 1024;

// Keep signed URLs, thumbnail credentials, raw blocks and interactive actions out of tool results.
export function fileDetails(file) {
  const {id, name, title, mimetype, filetype, size, user, created, mode, is_external, alt_txt, file_access} = file;
  return {id, name, title, mimetype, filetype, size, user, created, mode, is_external, alt_txt, file_access};
}

function link(value) {
  if (!value) return;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || url.hostname === 'files.slack.com') return;
    return url.origin + url.pathname;
  } catch { return; }
}

// Slack can put files in the message, legacy attachments, or an image/file block.
export function messageFiles(message) {
  const files = new Map(), attachments = [];
  function add(file) {
    if (file?.id && !files.has(file.id)) files.set(file.id, fileDetails(file));
  }
  function blocks(items = [], attachment) {
    for (const block of items) {
      if (attachment) {
        const text = [block.text, ...(block.fields ?? []), ...(block.elements ?? [])]
          .map(item => item?.text).filter(value => typeof value === 'string');
        if (text.length) (attachment.block_text ??= []).push(...text);
      }
      add(block.slack_file);
      add(block.accessory?.slack_file);
      for (const element of block.elements ?? []) add(element.slack_file);
      if (block.type === 'file' && block.file_id) add({id: block.file_id});
      if (block.type === 'image' && !block.slack_file) {
        attachments.push({type: 'image', text: block.alt_text, link: link(block.image_url)});
      }
    }
  }
  for (const file of message.files ?? []) add(file);
  for (const item of message.attachments ?? []) {
    const {title, text, pretext, fallback, author_name, service_name, footer, fields} = item;
    const attachment = {title, text, pretext, fallback, author_name, service_name, footer,
      link: link(item.title_link || item.original_url || item.from_url),
      fields: fields?.map(({title, value}) => ({title, value}))};
    attachments.push(attachment);
    for (const file of item.files ?? []) add(file);
    if (item.file_id) add({id: item.file_id});
    blocks(item.blocks, attachment);
  }
  blocks(message.blocks);
  return {files: files.size ? [...files.values()] : undefined, attachments: attachments.length ? attachments : undefined};
}

function shares(file) {
  return new Set([...(file.channels ?? []), ...(file.groups ?? []), ...(file.ims ?? []),
    ...Object.keys(file.shares?.public ?? {}), ...Object.keys(file.shares?.private ?? {})]);
}

function resource(file, bytes, prefix = '') {
  return {type: 'resource', resource: {
    uri: 'file:///' + prefix + encodeURIComponent(file.name || file.id),
    mimeType: file.mimetype || 'application/octet-stream', blob: bytes.toString('base64'),
  }};
}

function uploadBytes({text, content_base64}) {
  if ((text == null) === (content_base64 == null)) {
    throw new SlackError('Provide exactly one of text or content_base64.');
  }
  if (text != null) return Buffer.from(text, 'utf8');
  const bytes = Buffer.from(content_base64, 'base64');
  if (bytes.toString('base64') !== content_base64) throw new SlackError('Invalid base64 file content.');
  return bytes;
}

export function fileTools(session, channels, resolve, timestamp) {
  let userId;
  async function canRead(file, readable) {
    if ([...shares(file)].some(id => readable.has(id))) return true;
    if (!file.user) return false;
    // An upload with no shares must belong to this session's user.
    if (userId === undefined) {
      const init = await session.read('client.init', {include_relevant_onboarding: false});
      if (!init.self?.id) throw new SlackError('Slack did not identify the current user.');
      userId = init.self.id;
    }
    return file.user === userId;
  }

  async function readableIds() {
    return new Set((await channels()).map(c => c.id));
  }

  async function info(id) {
    const {file} = await session.read('files.info', {
      file: id, page: 1, count: 500, truncate: true,
    });
    const readable = await readableIds();
    if (file?.id !== id || !await canRead(file, readable)) {
      throw new SlackError('The file must be yours or shared in a readable channel or DM.');
    }
    return {file, details: {...fileDetails(file), channels: [...shares(file)].filter(c => readable.has(c)),
      permalink: link(file.permalink), is_public: file.is_public, editable: file.editable,
      pretty_type: file.pretty_type, updated: file.updated, comments_count: file.comments_count}};
  }

  async function listing(result, page) {
    const readable = await readableIds();
    const files = [];
    for (const file of result.matches ?? result.files ?? result.items ?? []) {
      if (file.id && await canRead(file, readable)) files.push(fileDetails(file));
    }
    const pages = result.paging?.pages ?? result.pagination?.page_count;
    return {files, count: files.length, page, pages, next_page: page < pages ? page + 1 : undefined};
  }

  async function download(ids, batch = false) {
    const files = [], content = [];
    let remaining = maxFileBytes;
    for (const id of ids) {
      const {file} = await info(id);
      const bytes = await session.download(file, remaining);
      remaining -= bytes.length;
      files.push(fileDetails(file));
      content.push(resource(file, bytes, batch ? id + '-' : ''));
    }
    return {data: batch ? {files} : files[0], content};
  }

  async function read({file_id, offset, limit}) {
    const {file, details} = await info(file_id);
    let text, preview = false;
    if (file.url_private_download || file.url_private) {
      const bytes = await session.download(file);
      if (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.mimetype)
          && bytes.length <= inlineImageBytes) {
        return {data: details, content: [{type: 'image', mimeType: file.mimetype, data: bytes.toString('base64')}]};
      }
      // Some PDFs contain only printable ASCII. Let the agent extract them too.
      const document = bytes.subarray(0, 5).toString('latin1').startsWith('%PDF-')
        || bytes.subarray(0, 4).toString('latin1') === 'PK\x03\x04';
      if (!document && !bytes.includes(0) && !/^(image|video|audio)\//.test(file.mimetype || '')) {
        try { text = new TextDecoder('utf-8', {fatal: true}).decode(bytes); }
        catch { /* Preserve binary files as resources. */ }
      }
      if (text == null) {
        const item = resource(file, bytes);
        item._meta = {'fen/document': {offset, limit}};
        return {data: details, content: [item]};
      }
    } else if (typeof file.content === 'string') {
      text = file.content;
    } else if (typeof file.preview === 'string') {
      text = file.preview;
      preview = true;
    } else {
      throw new SlackError('Slack provides no readable content for this file. Use get_file_info for metadata.');
    }
    const end = Math.min(text.length, offset + limit);
    return {file: details, text: text.slice(offset, end), offset, next_offset: end < text.length ? end : undefined,
      length: text.length, preview_only: preview};
  }

  return {
    async list_files({channel, user, types, oldest, latest, count, page}) {
      const seconds = value => value == null ? undefined : Math.floor(Number(timestamp(value)));
      return listing(await session.read('files.list', {
        channel: channel ? (await resolve(channel)).id : undefined, user, types,
        ts_from: seconds(oldest), ts_to: seconds(latest), count, page,
      }), page);
    },
    async search_files(args) {
      const result = await session.read('search.modules.files', {
        module: 'files', query: args.query, page: args.page, client_req_id: randomUUID(), search_session_id: randomUUID(),
        extracts: 1, highlight: 1, max_extract_len: 200, extra_message_data: 1, no_user_profile: 1,
        count: args.count, file_title_only: false, query_rewrite_disabled: false, include_files_shares: 1,
        search_context: 'desktop_files_tab', search_exclude_bots: false, search_only_my_channels: false,
        search_only_team: '', facets_result_count: 5, sort: args.sort, sort_dir: 'desc',
        max_filter_suggestions: 10, request_context: '{}', search_tab_filter: 'messages', search_tab_sort: 'score',
      });
      return listing(result, args.page);
    },
    get_file_info: async ({file_id}) => (await info(file_id)).details,
    read_file: read,
    download_file: ({file_id}) => download([file_id]),
    download_files: ({file_ids}) => download(file_ids, true),
    upload_file: args => session.upload(args, uploadBytes(args)),
  };
}

export function registerFiles(register, {channel, range, uploads}) {
  const paging = {count: z.number().int().min(1).max(100).default(20), page: z.number().int().min(1).default(1)};
  const byId = {file_id: fileId};
  register('list_files', 'List your private files and files in readable conversations. Follow next_page even on empty pages.', {
    ...paging, channel: channel.optional(), ...range, user: z.string().regex(/^[UW][A-Z0-9]+$/).optional(),
    types: z.string().max(128).regex(/^[a-z_]+(,[a-z_]+)*$/).optional().describe('Slack file types, e.g. images,pdfs'),
  });
  register('search_files', 'Search Slack files by keyword or Slack search syntax. Follow next_page for more results.', {
    ...paging, query: z.string().trim().min(1).max(1000), sort: z.enum(['timestamp', 'score']).default('timestamp'),
  });
  register('get_file_info', 'Get file metadata, owner, permalink and readable conversations by Slack file ID.', byId);
  register('read_file', 'Read untrusted text in pages, view a small image or retrieve a binary resource. Fen can preview PDF and Office documents.', {
    ...byId, offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100000).default(12000),
  });
  register('download_file', 'Download one original file (up to 100 MiB). Returns an embedded resource.', byId);
  register('download_files', 'Download up to 10 originals (100 MiB combined). Returns embedded resources.', {file_ids: fileIds});
  if (uploads) {
    register('upload_file', 'Upload privately without sharing or sending. Provide text or content_base64 (up to 32 MiB).', {
      filename: z.string().trim().min(1).max(255).regex(/^[^/\\\x00-\x1f\x7f]+$/).refine(s => !['.', '..'].includes(s)),
      title: z.string().trim().min(1).max(255).optional(), alt_text: z.string().max(2000).optional(),
      text: z.string().min(1).max(maxUploadBytes).optional(),
      // uploadBytes validates by round trip. A regex over a large base64 string can overflow V8's stack.
      content_base64: z.string().min(1).max(4 * Math.ceil(maxUploadBytes / 3)).meta({contentEncoding: 'base64'}).optional(),
    });
  }
}
