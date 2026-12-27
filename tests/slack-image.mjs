// Run on stdin in fen-slack-user:local with --network none. Drive the real
// MCP server and SDK with simulated Slack responses and no live credentials.
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {loadSessions} from './slack-session.mjs';
import {userService} from './slack-user.mjs';

const root = mkdtempSync('/tmp/slack-image-');
writeFileSync(root + '/example', JSON.stringify({
  subdomain: 'example-team', token: 'xoxc-fake', cookie: 'xoxd-fake%3D',
  route: 'TEXAMPLE123', version_ts: '1797966456',
}), {mode: 0o600});

function checkApiRequest(req) {
  const url = new URL(req.url);
  assert.equal(url.origin, 'https://example-team.slack.com');
  assert.deepEqual([...url.searchParams.keys()], ['_x_id', '_x_gantry', '_x_desktop_ia', '_x_ia_version', '_x_csid',
    'slack_route', '_x_version_ts', '_x_foreground', '_x_fg_v2', '_x_fg_src', '_x_fg_chk', '_x_frontend_build_type', 'fp', '_x_num_retries']);
  assert.match(url.searchParams.get('_x_id'), /^[0-9a-f]{8}-\d+\.\d{3}$/);
  assert.match(url.searchParams.get('_x_csid'), /^[A-Za-z0-9_-]{12}$/);
  assert.match(url.searchParams.get('fp'), /^[0-9a-f]{2}$/);
  assert.equal(url.searchParams.get('slack_route'), 'TEXAMPLE123');
  assert.equal(url.searchParams.get('_x_version_ts'), '1797966456');
  assert.equal(req.method, 'POST');
  assert.equal(req.redirect, 'error');
  assert.equal(req.headers.get('accept'), '*/*');
  assert.equal(req.headers.get('accept-language'), 'en-US,en;q=0.9');
  assert.equal(req.headers.get('accept-encoding'), 'gzip, deflate, br, zstd');
  assert.equal(req.headers.get('origin'), 'https://app.slack.com');
  assert.equal(req.headers.get('user-agent'), 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:161.0) Gecko/20100101 Firefox/161.0');
  assert.equal(req.headers.get('sec-fetch-dest'), 'empty');
  assert.equal(req.headers.get('sec-fetch-mode'), 'cors');
  assert.equal(req.headers.get('sec-fetch-site'), 'same-site');
  assert.equal(req.headers.get('connection'), 'keep-alive');
  assert.equal(req.headers.get('alt-used'), 'example-team.slack.com');
  assert.equal(req.headers.get('priority'),
    ['/api/conversations.replies', '/api/search.modules.people', '/api/files.list'].includes(url.pathname) ? 'u=0' : null);
  assert.equal(req.headers.get('te'), 'trailers');
  assert.equal(req.headers.get('cache-control'), 'no-cache');
  assert.equal(req.headers.get('pragma'), 'no-cache');
  assert.match(req.headers.get('content-type'), /^multipart\/form-data; boundary=----geckoformboundary[0-9a-f]{32}$/);
  assert.equal(req.headers.get('authorization'), null);
  assert.equal(req.headers.get('cookie'), 'd=xoxd-fake%3D');
}

function apiFields(form, method) {
  const fields = Object.fromEntries(form);
  if (['client.init', 'client.channels'].includes(method)) assert.equal(fields._x_mode, undefined);
  else assert.equal(fields._x_mode, 'online');
  assert.equal(fields._x_app_name, 'client');
  assert.equal(fields._x_sonic, 'true');
  for (const key of ['_x_reason', '_x_mode', '_x_app_name', '_x_sonic']) delete fields[key];
  return fields;
}

async function checkDrafts(client, log) {
  const requests = [];
  let response = {ok: true, draft: {id: 'Dr123'}};
  const stored = {id: 'Dr123', date_created: 1, last_updated_ts: '1.000000',
    blocks: [{type: 'rich_text', elements: [{type: 'rich_text_section', elements: [{type: 'text', text: 'Existing'}]}]}],
    file_ids: ['F123'], destinations: [{channel_id: 'C123'}], is_from_composer: false};
  globalThis.fetch = async (...args) => {
    const request = new Request(...args);
    requests.push(request);
    const path = new URL(request.url).pathname;
    if (path.endsWith('/files.info')) {
      const id = (await request.formData()).get('file');
      return Response.json({ok: true, file: {id, channels: [id === 'F123' ? 'D123' : 'G999']}});
    }
    if (path.endsWith('/drafts.list')) return Response.json({ok: true, drafts: [stored], has_more: false});
    if (path.endsWith('/drafts.update')) {
      const fields = Object.fromEntries(await request.clone().formData());
      return Response.json({ok: true, draft: {...stored, blocks: JSON.parse(fields.blocks),
        file_ids: JSON.parse(fields.file_ids), client_last_updated_ts: fields.client_last_updated_ts}});
    }
    if (response instanceof Error) throw response;
    return Response.json(response);
  };
  const draft = {workspace: 'example', channel_id: 'C123', text: 'First line\nSecond line'};
  const create = args => client.callTool({name: 'create_draft', arguments: {...draft, ...args}});
  for (const invalid of [{send: true}, {method: 'chat.postMessage'}, {post_at: 123}, {broadcast: true},
      {workspace: 'other'}, {channel_id: 'U123'}, {text: '  '}, {thread_ts: 'invalid'}]) {
    assert.ok((await create(invalid)).isError);
  }
  assert.equal(requests.length, 0);
  for (const args of [{}, {channel_id: 'D123', thread_ts: '1720000000.123456'}]) {
    const result = await create(args);
    assert.ok(!result.isError, JSON.stringify(result.content));
    const saved = JSON.parse(result.content[0].text);
    assert.equal(saved.sent, false);
    assert.equal(saved.draft_id, 'Dr123');
    const req = requests.at(-1);
    const draftUrl = new URL(req.url);
    assert.equal(draftUrl.origin + draftUrl.pathname, 'https://example-team.slack.com/api/drafts.create');
    checkApiRequest(req);
    const fields = await req.formData();
    assert.deepEqual([...fields.keys()].sort(), ['blocks', 'client_msg_id', 'attachments', 'destinations', 'file_ids', 'is_from_composer', 'token',
      '_x_reason', '_x_app_name', '_x_mode', '_x_sonic'].sort());
    assert.equal(fields.get('token'), 'xoxc-fake');
    assert.equal(fields.get('attachments'), '[]');
    assert.equal(fields.get('_x_reason'), 'MessageInput:updateDraft');
    assert.deepEqual(JSON.parse(fields.get('destinations')), [args.thread_ts ? {...args, broadcast: false} : {channel_id: 'C123'}]);
    assert.equal(JSON.parse(fields.get('blocks'))[0].elements[0].elements[0].text, draft.text);
  }
  assert.equal(requests.length, 2);
  assert.ok((await create({file_ids: ['F999']})).isError);
  assert.equal(requests.length, 3);
  assert.ok(!(await create({file_ids: ['F123']})).isError);
  const attached = await requests.at(-1).formData();
  assert.equal(attached.get('file_ids'), '["F123"]');
  assert.equal(JSON.parse(attached.get('blocks'))[0].elements[0].elements[0].text, draft.text);
  assert.ok(!(await create({text: '# Title\n\n**bold** and [Example](https://example.com)'})).isError);
  const rich = JSON.parse((await requests.at(-1).formData()).get('blocks'))[0].elements;
  assert.deepEqual(rich[0], {type: 'rich_text_header', level: 1, elements: [{type: 'text', text: 'Title'}]});
  assert.equal(rich[1].elements[0].style.bold, true);
  assert.deepEqual(rich[1].elements.at(-1), {type: 'link', url: 'https://example.com', text: 'Example'});
  const listed = await client.callTool({name: 'list_drafts', arguments: {workspace: 'example'}});
  assert.ok(!listed.isError, JSON.stringify(listed.content));
  const listing = JSON.parse(listed.content[0].text);
  assert.equal(listing.count, 1);
  assert.equal(listing.drafts[0].draft_id, 'Dr123');
  assert.deepEqual(listing.drafts[0].file_ids, ['F123']);
  assert.deepEqual(listing.drafts[0].destinations, [{channel_id: 'C123'}]);
  const updated = await client.callTool({name: 'update_draft',
    arguments: {workspace: 'example', draft_id: 'Dr123', text: '**updated**'}});
  assert.ok(!updated.isError, JSON.stringify(updated.content));
  assert.deepEqual(JSON.parse(updated.content[0].text), {draft_id: 'Dr123', updated: true, sent: false});
  const updateReq = requests.at(-1);
  checkApiRequest(updateReq);
  const updateFields = await updateReq.formData();
  assert.deepEqual([...updateFields.keys()].sort(), ['blocks', 'client_last_updated_ts', 'attachments', 'destinations',
    'draft_id', 'file_ids', 'is_from_composer', 'token', '_x_reason', '_x_app_name', '_x_mode', '_x_sonic'].sort());
  assert.match(updateFields.get('client_last_updated_ts'), /^\d{13}$/);
  assert.equal(updateFields.get('draft_id'), 'Dr123');
  assert.equal(updateFields.get('file_ids'), '["F123"]');
  assert.deepEqual(JSON.parse(updateFields.get('destinations')), [{channel_id: 'C123'}]);
  assert.equal(JSON.parse(updateFields.get('blocks'))[0].elements[0].elements[0].style.bold, true);
  assert.equal(updateFields.get('_x_reason'), 'MessageInput:updateDraft');
  assert.ok((await client.callTool({name: 'update_draft', arguments: {workspace: 'example', draft_id: 'Dr123'}})).isError);
  assert.ok((await client.callTool({name: 'update_draft', arguments: {workspace: 'example', draft_id: 'Dr999', text: 'no'}})).isError);
  for (response of [{ok: true}, {ok: false, error: 'attached_draft_exists'},
    {ok: false, error: 'token_expired', detail: 'xoxc-fake'}, new Error('xoxc-fake')]) {
    const count = requests.length;
    const result = await create({});
    assert.ok(result.isError);
    assert.equal(requests.length, count + 1);
    if (response.error === 'token_expired') {
      assert.match(result.content[0].text, /drafts\.create failed \(token_expired\)/);
    }
    assert.doesNotMatch(JSON.stringify([result, log]), /xox|First line/);
  }
}

const reads = ['list_channels', 'find_users', 'read_channel', 'list_attachments', 'read_thread', 'export_channels',
  'list_files', 'search_files', 'get_file_info', 'read_file', 'download_file', 'download_files', 'search_messages'];
const draftReads = ['list_drafts'];

async function checkReads(client) {
  const calls = [];
  const parent = {user: 'U123', text: 'parent', ts: '1720000000.000001', reply_count: 1};
  const reply = {user: 'U123', text: 'reply', ts: '1720000001.000001', thread_ts: parent.ts,
    attachments: [{title: 'Details', fields: [{title: 'Status', value: 'ok'}], actions: [{url: 'private'}],
      title_link: 'https://example.com/post?token=private', files: [{id: 'F123', name: 'report.txt'}],
      blocks: [{type: 'section', text: {type: 'plain_text', text: 'Summary'}}]}],
    blocks: [{type: 'image', slack_file: {id: 'F123'}}]};
  const older = {user: 'U123', text: 'older', ts: '1710000000.000001', files: [{id: 'F123', name: 'report.txt'}]};
  const page = (fields, next_cursor = '') => Response.json({ok: true, ...fields, response_metadata: {next_cursor}});
  globalThis.fetch = async (...args) => {
    const req = new Request(...args);
    const url = new URL(req.url);
    if (url.host === 'files.slack.com') {
      assert.equal(req.headers.get('cookie'), 'd=xoxd-fake%3D');
      assert.equal(req.redirect, 'error');
      assert.equal(req.headers.get('origin'), null);
      assert.equal(req.headers.get('pragma'), null);
      calls.push({method: 'GET'});
      return new Response(url.pathname.endsWith('.pdf') ? '%PDF-1' : 'report');
    }
    checkApiRequest(req);
    const method = url.pathname.slice(5);
    const {token, ...fields} = apiFields(await req.formData(), method);
    assert.equal(token, 'xoxc-fake');
    calls.push({method, fields});
    switch (method) {
      case 'search.modules.people':
        if (fields.query) return page({items: [{id: 'U123', username: 'ada', profile: {real_name: 'Ada Lovelace'}}],
          pagination: {page: 1, page_count: 1}});
        return fields.page === '1'
          ? page({items: [], pagination: {page: 1, page_count: 2}})
          : page({items: [{id: 'U123', username: 'ada', profile: {real_name: 'Ada Lovelace'}}],
            pagination: {page: 2, page_count: 2}});
      case 'client.channels':
        return page({channels: {channels: [{id: 'C123', name: 'ops'}], ims: [], mpims: []}});
      case 'client.dms':
        return page({ims: [{channel: {id: 'D123', is_im: true, user: 'U123'}}], mpims: []});
      case 'conversations.history':
        return fields.cursor ? page({messages: [older]}) : page({messages: [parent]}, 'older');
      case 'conversations.replies':
        assert.equal(fields.ts, parent.ts);
        return fields.cursor ? page({messages: [reply]}) : page({messages: [parent]}, 'replies');
      case 'search.modules.messages':
        return page({items: [{channel: {id: 'C123', name: 'ops'}, messages: [parent]}],
          pagination: {total_count: 1, page_count: 1}});
      case 'client.init': return page({self: {id: 'U123'}});
      case 'files.list':
      case 'search.modules.files': {
        const files = [{id: 'F123', channels: ['D123'], url_private: 'secret'}, {id: 'F456', user: 'U123'},
          {id: 'F999', user: 'U999', channels: ['G999']}];
        return method === 'files.list' ? page({files, paging: {pages: 2}})
          : page({items: files, pagination: {page_count: 2}});
      }
      case 'files.info':
        if (fields.file === 'F456') return page({file: {id: 'F456', user: 'U123', name: 'own.png',
          size: 6, mimetype: 'image/png', url_private: 'https://files.slack.com/files-pri/T-F/own.png'}});
        if (fields.file === 'F789') return page({file: {id: 'F789', user: 'U123', preview: 'short preview'}});
        if (fields.file === 'F777') return page({file: {id: 'F777', user: 'U123', name: 'report.pdf',
          size: 6, mimetype: 'application/pdf', url_private: 'https://files.slack.com/files-pri/T-F/report.pdf'}});
        return page({file: {id: fields.file, name: 'report.txt', size: 6, mimetype: 'text/plain',
          shares: {private: {[fields.file === 'F123' ? 'D123' : 'G999']: []}},
          url_private_download: 'https://files.slack.com/files-pri/T-F/download/report.txt'}});
      default: assert.fail(method);
    }
  };
  const call = (name, args) => client.callTool({name, arguments: {workspace: 'example', ...args}});
  async function read(name, args) {
    const result = await call(name, args);
    assert.ok(!result.isError, JSON.stringify(result.content));
    return JSON.parse(result.content[0].text);
  }
  assert.equal((await read('list_channels')).channels.find(c => c.id === 'D123').name, '@Ada Lovelace');
  assert.equal((await read('find_users', {query: 'Lovelace ADA'})).users[0].mention, '<@U123>');
  const {client_req_id, browse_session_id, ...peopleFields} = calls.find(c => c.method === 'search.modules.people').fields;
  assert.match(client_req_id, /^[0-9a-f-]{36}$/);
  assert.match(browse_session_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(peopleFields, {module: 'people', query: '', page: '1', extracts: '0', highlight: '0',
    extra_message_data: '1', no_user_profile: '1', count: '50', file_title_only: 'false', query_rewrite_disabled: 'false',
    include_files_shares: '1', browse: 'standard', search_context: 'desktop_people_browser', max_filter_suggestions: '10',
    sort: 'name', sort_dir: 'asc', hide_deactivated_users: '1', custom_fields: '{}'});
  const history = await read('read_channel', {channel: 'U123', limit: 28, latest: parent.ts, include_replies: true});
  assert.equal(history.channel.id, 'D123');
  assert.equal(history.next_cursor, 'older');
  assert.equal(history.messages[0].replies.length, 1);
  assert.equal(history.messages[0].replies[0].permalink,
    'https://example-team.slack.com/archives/D123/p1720000001000001?thread_ts=1720000000.000001&cid=D123');
  assert.deepEqual(calls.find(c => c.method === 'conversations.history').fields,
    {channel: 'D123', limit: '28', include_pin_count: 'true', inclusive: 'true', no_user_profile: 'true',
      include_free_team_extra_messages: 'true', include_date_joined: 'true', latest: parent.ts, cached_latest_updates: '{}'});
  const thread = await read('read_thread', {channel: '@Ada Lovelace', ts: parent.ts});
  assert.deepEqual(thread.messages.map(m => m.text), ['parent', 'reply']);
  const exported = await read('export_channels', {channels: ['#ops', 'D123']});
  assert.deepEqual(exported.channels[0].messages.map(m => m.text), ['older', 'parent']);
  assert.equal(exported.channels[1].messages[0].files[0].id, 'F123');
  assert.equal(exported.channels[1].truncated, false);
  assert.equal((await read('export_channels', {channels: ['#ops'], max_messages: 1})).channels[0].truncated, true);
  assert.equal((await read('search_messages', {query: 'in:ops'})).matches[0].author, 'Ada Lovelace');
  const file = await call('download_file', {file_id: 'F123'});
  assert.equal(file.content[1].resource.blob, Buffer.from('report').toString('base64'));
  assert.ok((await call('download_file', {file_id: 'F999'})).isError);
  assert.equal(calls.filter(c => c.method === 'GET').length, 1);
  const attached = await read('list_attachments', {channel: 'D123', thread_ts: parent.ts});
  assert.equal(attached.count, 1);
  assert.equal(attached.messages[0].files.length, 1);
  assert.equal(attached.messages[0].attachments[0].fields[0].value, 'ok');
  assert.deepEqual(attached.messages[0].attachments[0].block_text, ['Summary']);
  assert.doesNotMatch(JSON.stringify(attached), /private|actions/);
  assert.equal((await read('list_attachments', {channel: 'D123'})).next_cursor, 'older');
  assert.equal((await read('list_attachments', {channel: 'D123', include_replies: true})).count, 1);
  const listing = await read('list_files', {channel: 'U123', types: 'images', oldest: parent.ts});
  assert.deepEqual(listing.files.map(f => f.id), ['F123', 'F456']);
  assert.doesNotMatch(JSON.stringify(listing), /secret|F999/);
  assert.deepEqual(calls.find(c => c.method === 'files.list').fields,
    {channel: 'D123', types: 'images', ts_from: '1720000000', count: '20', page: '1'});
  assert.equal(listing.next_page, 2);
  assert.equal((await read('search_files', {query: 'report'})).count, 2);
  const info = await read('get_file_info', {file_id: 'F123'});
  assert.deepEqual(info.channels, ['D123']);
  assert.doesNotMatch(JSON.stringify(info), /url_private|files-pri/);
  const snippet = await read('read_file', {file_id: 'F123', offset: 1, limit: 3});
  assert.equal(snippet.text, 'epo');
  assert.equal(snippet.next_offset, 4);
  assert.equal((await call('read_file', {file_id: 'F456'})).content[1].type, 'image');
  assert.equal((await read('read_file', {file_id: 'F789'})).preview_only, true);
  const pdf = (await call('read_file', {file_id: 'F777', offset: 4, limit: 500})).content[1];
  assert.equal(pdf.resource.mimeType, 'application/pdf');
  assert.deepEqual(pdf._meta['fen/document'], {offset: 4, limit: 500});
  const batch = await call('download_files', {file_ids: ['F123', 'F456']});
  assert.equal(batch.content.length, 3);
  assert.match(batch.content[1].resource.uri, /F123-report/);
  const one = await call('download_files', {file_ids: ['F123']});
  assert.match(one.content[1].resource.uri, /F123-report/);
  assert.ok((await call('download_files', {file_ids: ['F123', 'F123']})).isError);
  assert.ok((await call('read_file', {file_id: 'F999'})).isError);
  assert.equal(calls.filter(c => c.method === 'search.modules.people' && !c.fields.query).length, 2);
  const count = calls.length;
  assert.ok((await call('read_channel', {channel: 'C999'})).isError);
  assert.ok((await call('read_channel', {channel: 'C123', method: 'chat.postMessage'})).isError);
  assert.equal(calls.length, count);
}

async function checkUploads(client, log, drafts) {
  const requests = [];
  const data = Buffer.from([0, 1, 255, 254]);
  const url = 'https://files.slack.com/upload/v1/test-capability';
  let destination = url, complete = {ok: true, files: [{id: 'F456'}]}, failTransfer = false;
  globalThis.fetch = async (...args) => {
    const req = new Request(...args);
    requests.push(req);
    const result = obj => Response.json({ok: true, ...obj});
    switch (new URL(req.url).pathname) {
      case '/api/files.getUploadURL': return result({file: 'F456', upload_url: destination});
      case '/upload/v1/test-capability': return new Response('test', {status: failTransfer ? 400 : 200});
      case '/api/files.completeUpload': return Response.json(complete);
      case '/api/files.info': return result({file: {id: 'F456', user: 'U123'}});
      case '/api/client.init': return result({self: {id: 'U123'}});
      case '/api/drafts.create': return result({draft_id: 'Dr123'});
      default: assert.fail('Unknown endpoint');
    }
  };
  const call = (name, args) => client.callTool({name, arguments: {workspace: 'example', ...args}});
  const upload = args => call('upload_file', {filename: 'example.bin', content_base64: data.toString('base64'), ...args});
  for (const invalid of [{channel_id: 'D123'}, {initial_comment: 'x'}, {channels: 'C123'}, {thread_ts: '1720000000.000001'},
    {text: 'abc'}, {content_base64: '!'}, {filename: '../bad'}, {url}, {path: '/etc/passwd'}]) {
    assert.ok((await upload(invalid)).isError);
  }
  assert.equal(requests.length, 0);
  const saved = await upload({title: 'My file', alt_text: 'example'});
  assert.ok(!saved.isError, JSON.stringify(saved.content));
  assert.deepEqual(JSON.parse(saved.content[0].text),
    {file_id: 'F456', filename: 'example.bin', title: 'My file', size: 4, shared: false, sent: false});
  assert.equal(requests.length, 3);
  const [reserve, transfer, done] = requests;
  checkApiRequest(reserve);
  assert.deepEqual(apiFields(await reserve.formData(), 'files.getUploadURL'),
    {filename: 'example.bin', length: '4', client_context_team_id: 'TEXAMPLE123', alt_txt: 'example', token: 'xoxc-fake'});
  assert.equal(transfer.url, url);
  assert.equal(transfer.headers.get('authorization'), null);
  assert.equal(transfer.headers.get('cookie'), null);
  assert.equal(transfer.headers.get('content-type'), 'application/octet-stream');
  assert.deepEqual(Buffer.from(await transfer.arrayBuffer()), data);
  const doneUrl = new URL(done.url);
  assert.equal(doneUrl.origin + doneUrl.pathname, 'https://example-team.slack.com/api/files.completeUpload');
  checkApiRequest(done);
  const completed = apiFields(await done.formData(), 'files.completeUpload');
  assert.equal(completed.token, 'xoxc-fake');
  assert.deepEqual(JSON.parse(completed.files), [{id: 'F456', title: 'My file'}]);
  for (const request of requests) assert.equal(request.redirect, 'error');
  assert.ok(!(await call('upload_file', {filename: 'note.txt', text: 'café'})).isError);
  assert.equal((await requests[3].formData()).get('length'), '5');
  if (drafts) {
    const draft = await call('create_draft', {channel_id: 'D123', file_ids: ['F456']});
    assert.equal(JSON.parse(draft.content[0].text).sent, false);
    const body = await requests.at(-1).formData();
    assert.equal(body.get('file_ids'), '["F456"]');
    assert.equal(body.get('blocks'), '[]');
  }
  for (destination of ['https://example.test/upload/v1/test', url + '?share=true',
    'http://files.slack.com/upload/v1/test', 'https://files.slack.com/files-pri/test']) {
    const before = requests.length;
    assert.ok((await upload({})).isError);
    assert.equal(requests.length, before + 1);
  }
  destination = url;
  failTransfer = true;
  const before = requests.length;
  assert.ok((await upload({})).isError);
  assert.equal(requests.length, before + 2);
  failTransfer = false;
  complete = {ok: true};
  const ambiguous = await upload({});
  assert.ok(ambiguous.isError);
  assert.equal(requests.length, before + 5);
  assert.doesNotMatch(JSON.stringify([log, ambiguous]), /capability|xox|example.bin|café/);
  if (!drafts) {
    const limit = 32 * 1024 * 1024;
    complete = {ok: true, files: [{id: 'F456'}]};
    const full = await upload({content_base64: Buffer.alloc(limit).toString('base64')});
    assert.equal(JSON.parse(full.content[0].text).size, limit);
    const count = requests.length;
    assert.ok((await upload({content_base64: Buffer.alloc(limit + 1).toString('base64')})).isError);
    assert.equal(requests.length, count);
  }
}

async function check(drafts, uploads) {
  const log = [];
  const server = userService(loadSessions(root), drafts, uploads)(event => log.push(event));
  const client = new Client({name: 'fen-test', version: '1'});
  const [left, right] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(left);
    await client.connect(right);
    const tools = (await client.listTools()).tools;
    const names = tools.map(tool => tool.name);
    assert.deepEqual(names.sort(), [...reads, ...(uploads ? ['upload_file'] : []),
      ...(drafts ? [...draftReads, 'create_draft', 'update_draft'] : [])].sort());
    for (const tool of tools) assert.equal(tool.annotations.readOnlyHint, [...reads, ...draftReads].includes(tool.name));
    if (uploads) assert.equal(tools.find(t => t.name === 'upload_file').inputSchema.properties.content_base64.contentEncoding, 'base64');
    let requests = 0;
    globalThis.fetch = async () => { requests++; throw new Error('Unexpected request'); };
    const blocked = ['post_message', 'schedule_message', 'send_message'];
    if (!uploads) blocked.push('upload_file');
    if (!drafts) blocked.push('create_draft', 'update_draft', 'list_drafts');
    for (const name of blocked) {
      const result = await client.callTool({name, arguments: {workspace: 'example', channel_id: 'D123', text: 'test'}});
      assert.ok(result.isError, name);
    }
    assert.equal(requests, 0);
    await checkReads(client);
    if (drafts) await checkDrafts(client, log);
    if (uploads) await checkUploads(client, log, drafts);
    assert.doesNotMatch(JSON.stringify(log), /xox|First line|Ada Lovelace|in:ops/);
  } finally {
    await client.close();
    await server.close();
  }
}

try {
  await check();
  await check(true);
  await check(false, true);
  await check(true, true);
  console.log('All Slack user MCP tools passed offline checks.');
} finally {
  rmSync(root, {recursive: true, force: true});
}
