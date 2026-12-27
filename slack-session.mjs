import {randomBytes, randomUUID} from 'node:crypto';
import {lstatSync, readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {richTextBlocks} from './slack-rich-text.mjs';

// The gateway enforces the same list independently.
const reads = new Set(JSON.parse(readFileSync(new URL('./slack-reads.json', import.meta.url), 'utf8')));
const userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:161.0) Gecko/20100101 Firefox/161.0';
// Build metadata from the captured Firefox client; request and session IDs are generated locally.
const browserBuildTimestamp = '1798076254';
const requestReasons = new Map([
  ['client.init', 'fetch-client-init-data'],
  ['client.channels', 'deferred-data'],
  ['client.dms', 'dms-tab-populate'],
  ['conversations.history', 'message-pane/requestHistory'],
  ['conversations.replies', 'request-newer'],
  ['search.modules.people', 'fetch-current-browser'],
  ['search.modules.messages', 'search-new-query'],
  ['search.modules.files', 'search-new-query'],
  ['files.info', 'files-store.ConditionalFetchManager.fetch'],
  ['files.list', 'paperclip-recents'],
  ['drafts.create', 'MessageInput:updateDraft'],
  ['drafts.update', 'MessageInput:updateDraft'],
  ['drafts.list', 'client-v2-boot-team'],
  ['files.getUploadURL', 'upload-queue'],
  ['files.completeUpload', 'upload-queue'],
]);
const modeLessMethods = new Set(['client.init', 'client.channels']);
const priorityMethods = new Set(['conversations.replies', 'search.modules.people', 'files.list']);
export const maxFileBytes = 100 * 1024 * 1024;
export const maxUploadBytes = 32 * 1024 * 1024;

// Only deliberate, non-sensitive errors may be returned to an MCP caller.
export class SlackError extends Error {}

// Keep Slack's reason for rejecting a session, without echoing the response body.
const sessionErrors = new Map([
  ['invalid_auth', 'Check whether Slack allows access from this host. Refresh the saved session and restart the server.'],
  ['not_authed', 'Slack did not receive authentication.'],
  ['token_expired', 'Refresh the saved session and restart the server.'],
  ['token_revoked', 'Replace the revoked session and restart the server.'],
  ['account_inactive', 'Check the account and workspace status in Slack.'],
]);

function checkSession(method, data) {
  if (data?.ok === false && sessionErrors.has(data.error)) {
    throw new SlackError(`Slack ${method} failed (${data.error}). ${sessionErrors.get(data.error)}`);
  }
}

function checked(method, data) {
  checkSession(method, data);
  if (data?.ok !== true) {
    const code = typeof data?.error === 'string' && /^[a-z_]{1,50}$/.test(data.error) ? data.error : 'unknown_error';
    throw new SlackError(`Slack ${method} failed (${code}).`);
  }
  return data;
}

function validSubdomain(value) {
  if (typeof value !== 'string') return false;
  const labels = value.split('.');
  return labels.length <= 2 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function validRoute(value) {
  return typeof value === 'string' && /^[A-Z][A-Z0-9]{1,31}(?::[A-Z][A-Z0-9]{1,31})?$/.test(value);
}

function multipart(fields) {
  const boundary = '----geckoformboundary' + randomUUID().replaceAll('-', '');
  let body = '';
  for (const [key, value] of Object.entries(fields)) {
    body += `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`;
  }
  return {body: body + `--${boundary}--\r\n`, contentType: `multipart/form-data; boundary=${boundary}`};
}

export function loadSessions(directory) {
  const sessions = new Map();
  for (const name of readdirSync(directory).sort()) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) continue;
    const path = join(directory, name);
    try {
      const file = lstatSync(path);
      if (!file.isFile() || (file.mode & 0o077)) throw new Error();
      const {subdomain, token, cookie, route, version_ts} = JSON.parse(readFileSync(path, 'utf8'));
      if (!validSubdomain(subdomain)
          || typeof token !== 'string' || token === 'xoxc-placeholder' || !/^xoxc-[A-Za-z0-9_-]+$/.test(token)
          || typeof cookie !== 'string' || cookie === 'xoxd-placeholder'
          || !/^xoxd-(?:[A-Za-z0-9+/=_-]|%[0-9a-fA-F]{2})+$/.test(cookie)
          || (route !== undefined && !validRoute(route))
          || (version_ts !== undefined && (typeof version_ts !== 'string' || !/^\d{10,11}$/.test(version_ts)))) {
        throw new Error();
      }
      sessions.set(name, new SlackSession(subdomain, token, cookie, route, version_ts));
    } catch {
      // JSON parse errors can include the offending input.
      throw new Error(`Invalid Slack session file ${path}. Check its contents and permissions (0600).`);
    }
  }
  if (!sessions.size) throw new Error('Configure a workspace in SLACK_SESSIONS_DIR (default /sessions).');
  return sessions;
}

class SlackSession {
  #token;
  #cookie;
  #csid = randomBytes(9).toString('base64url');

  constructor(subdomain, token, cookie, route, versionTs = browserBuildTimestamp) {
    this.origin = `https://${subdomain}.slack.com`;
    this.route = route;
    this.versionTs = versionTs;
    this.#token = token;
    // Some cookie viewers display decoded base64. Preserve existing % escapes.
    this.#cookie = 'd=' + cookie.replace(/[+/=]/g, encodeURIComponent);
  }

  async refreshVersion() {
    const url = this.route ? `https://app.slack.com/client/${this.route}` : `${this.origin}/`;
    const response = await fetch(url, {
      headers: {'User-Agent': userAgent, Cookie: this.#cookie},
      redirect: 'follow', signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new SlackError(`Slack version check returned HTTP ${response.status}.`);
    const html = await response.text();
    const match = html.match(/data-version-ts="(\d{10,11})"/);
    if (!match) throw new SlackError('Slack did not expose a web client build version.');
    this.versionTs = match[1];
  }

  async #post(method, fields) {
    const form = {token: this.#token};
    for (const [key, value] of Object.entries(fields)) {
      if (value != null) form[key] = String(value);
    }
    if (requestReasons.has(method) && !form._x_reason) form._x_reason = requestReasons.get(method);
    Object.assign(form, modeLessMethods.has(method)
      ? {_x_app_name: 'client', _x_sonic: 'true'}
      : {_x_mode: 'online', _x_app_name: 'client', _x_sonic: 'true'});
    const {body, contentType} = multipart(form);
    const query = new URLSearchParams({
      _x_id: `${randomUUID().slice(0, 8)}-${(Date.now() / 1000).toFixed(3)}`,
      _x_gantry: 'true', _x_desktop_ia: '4', _x_ia_version: 'ia4', _x_csid: this.#csid,
      ...(this.route ? {slack_route: this.route} : {}),
      _x_version_ts: this.versionTs, _x_foreground: 'true', _x_fg_v2: 'true',
      _x_fg_src: 'focus_event', _x_fg_chk: '001101000', _x_frontend_build_type: 'current',
      fp: randomBytes(1).toString('hex'), _x_num_retries: '0',
    });
    const response = await fetch(`${this.origin}/api/${method}?${query}`, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: {
        'User-Agent': userAgent,
        Accept: '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br, zstd',
        'Content-Type': contentType,
        Origin: 'https://app.slack.com',
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-site',
        Connection: 'keep-alive',
        'Alt-Used': new URL(this.origin).host,
        Cookie: this.#cookie,
        ...(priorityMethods.has(method) ? {Priority: 'u=0'} : {}),
        Pragma: 'no-cache',
        'Cache-Control': 'no-cache',
        TE: 'trailers',
      },
    });
    if (response.status === 429) throw new SlackError('Slack rate limit reached. Try again later.');
    if (!response.ok) throw new SlackError(`Slack ${method} returned HTTP ${response.status}.`);
    return response.json();
  }

  async read(method, fields = {}) {
    if (!reads.has(method)) throw new SlackError('Slack user API method is not allowed.');
    return checked(method, await this.#post(method, fields));
  }

  async createDraft({channel_id, thread_ts, text, file_ids = []}) {
    const destination = thread_ts ? {channel_id, thread_ts, broadcast: false} : {channel_id};
    // A timeout may mean Slack already saved it. Never retry or overwrite a draft.
    const data = await this.#post('drafts.create', {
      blocks: JSON.stringify(text ? richTextBlocks(text) : []),
      client_msg_id: randomUUID(), attachments: '[]', destinations: JSON.stringify([destination]),
      file_ids: JSON.stringify(file_ids), is_from_composer: false,
    }).catch(() => null);
    checkSession('drafts.create', data);
    if (['attached_draft_exists', 'draft_already_exists'].includes(data?.error)) {
      throw new SlackError('A draft already exists. Review it in Slack.');
    }
    const id = data?.draft?.id ?? data?.draft_id;
    if (data?.ok !== true || typeof id !== 'string' || !id.length) {
      throw new SlackError('Slack did not confirm a draft. Check Drafts & sent before trying again.');
    }
    return {draft_id: id, channel_id, thread_ts, sent: false};
  }

  async listDrafts() {
    return checked('drafts.list', await this.#post('drafts.list', {is_active: true, limit: 25}));
  }

  async updateDraft({draft_id, text, file_ids}) {
    const {drafts} = await this.listDrafts();
    const draft = drafts?.find(item => item.id === draft_id);
    if (!draft) throw new SlackError('Draft not found. Use list_drafts to find an active draft ID.');
    const data = await this.#post('drafts.update', {
      blocks: JSON.stringify(text === undefined ? (draft.blocks ?? []) : richTextBlocks(text)),
      client_last_updated_ts: String(Date.now()), attachments: JSON.stringify(draft.attachments ?? []),
      destinations: JSON.stringify(draft.destinations ?? []), draft_id,
      file_ids: JSON.stringify(file_ids ?? draft.file_ids ?? []), is_from_composer: draft.is_from_composer ?? false,
    }).catch(() => null);
    checkSession('drafts.update', data);
    if (data?.ok !== true || data?.draft?.id !== draft_id) {
      throw new SlackError('Slack did not confirm the draft update. Review Drafts & sent before trying again.');
    }
    return {draft_id, updated: true, sent: false};
  }

  async upload({filename, title, alt_text}, bytes) {
    if (!bytes.length || bytes.length > maxUploadBytes) throw new SlackError('Upload a nonempty file up to 32 MiB.');
    const reserve = 'files.getUploadURL';
    const {file: file_id, upload_url} = checked(reserve, await this.#post(reserve, {
      filename, length: bytes.length, client_context_team_id: this.route, alt_txt: alt_text,
    }));
    if (typeof file_id !== 'string' || !/^F[A-Z0-9]{2,30}$/.test(file_id)
        || typeof upload_url !== 'string' || !/^https:\/\/files\.slack\.com\/upload\/v1\/[A-Za-z0-9_+=-]+$/.test(upload_url)) {
      throw new SlackError('Slack returned an invalid file upload destination.');
    }
    // The single-use URL is its own credential. Never include the session or follow redirects.
    const upload = await fetch(upload_url, {
      method: 'POST', body: bytes, headers: {'Content-Type': 'application/octet-stream'},
      redirect: 'error', signal: AbortSignal.timeout(60_000),
    });
    await upload.body?.cancel();
    if (upload.status !== 200) throw new SlackError(`Slack file transfer failed (HTTP ${upload.status}).`);

    // Completion is the only step capable of sharing. The gateway validates this exact shape too.
    const method = 'files.completeUpload';
    const result = await this.#post(method, {
      files: JSON.stringify([{id: file_id, title}]),
    }).catch(() => null);
    if (result?.ok === false) checked(method, result);
    if (result?.ok !== true || result.files?.[0]?.id !== file_id) {
      throw new SlackError('Slack did not confirm the upload. Check your files before trying again.');
    }
    return {file_id, filename, title, size: bytes.length, shared: false, sent: false};
  }

  async download(file, remaining = maxFileBytes) {
    if (!file.url_private_download && !file.url_private) throw new SlackError('Slack has no downloadable copy of this file.');
    const url = new URL(file.url_private_download || file.url_private);
    if (url.origin !== 'https://files.slack.com' || url.username || url.password
        || !url.pathname.startsWith('/files-pri/') || /\.\.|%2e/i.test(url.pathname)) {
      throw new SlackError('Invalid private Slack file URL.');
    }
    const tooLarge = 'Slack files exceed the 100 MiB total download limit.';
    if (file.size > remaining) throw new SlackError(tooLarge);
    const response = await fetch(url, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: {Authorization: 'Bearer ' + this.#token, Cookie: this.#cookie},
    });
    if (!response.ok || !response.body) throw new SlackError('Slack file download failed.');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > remaining) throw new SlackError(tooLarge);
      chunks.push(chunk);
    }
    if (file.size != null && size !== file.size) throw new SlackError('Slack file size mismatch.');
    return Buffer.concat(chunks, size);
  }
}
