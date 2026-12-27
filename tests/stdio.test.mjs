import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

test('standalone stdio client discovers read-only tools and calls Slack offline', async t => {
  const root = mkdtempSync(join(tmpdir(), 'slack-stdio-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  writeFileSync(join(root, 'demo'), JSON.stringify({
    subdomain: 'example', token: 'xoxc-fake', cookie: 'xoxd-fake',
  }), {mode: 0o600});
  const stub = join(root, 'offline.mjs');
  writeFileSync(stub, `
    globalThis.fetch = async url => {
      if (new URL(url).pathname === '/') return new Response('data-version-ts="1798076254"');
      if (new URL(url).pathname === '/api/search.modules.people') {
        return Response.json({ok: true, items: [], pagination: {page_count: 1}});
      }
      throw new Error('Unexpected Slack call');
    };
  `);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', stub, fileURLToPath(new URL('../slack-user.mjs', import.meta.url)), '--stdio'],
    env: {SLACK_SESSIONS_DIR: root},
    stderr: 'pipe',
  });
  const client = new Client({name: 'offline', version: '1.0.0'});
  let log = '';
  transport.stderr.on('data', chunk => { log += chunk; });
  try {
    await client.connect(transport);
    const {tools} = await client.listTools();
    assert.ok(tools.some(tool => tool.name === 'find_users'));
    assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
    const result = await client.callTool({name: 'find_users', arguments: {workspace: 'demo', query: 'unlisted'}});
    assert.deepEqual(JSON.parse(result.content[0].text), {count: 0, users: []});
  } finally {
    await client.close();
  }
  assert.match(log, /find_users/);
  assert.doesNotMatch(log, /xox|unlisted/);
});
