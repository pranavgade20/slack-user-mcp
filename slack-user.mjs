import {randomUUID} from 'node:crypto';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod/v4';
import {serveSlack} from './slack-host-network.mjs';
import {loadSessions, SlackError} from './slack-session.mjs';
import {fileIds, fileTools, messageFiles, registerFiles} from './slack-files.mjs';

const nextCursor = page => page.response_metadata?.next_cursor || undefined;
const chronological = (a, b) => Number(a.ts) - Number(b.ts);

function timestamp(value) {
  if (value == null || /^\d{9,11}(\.\d{1,6})?$/.test(value)) return value;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new SlackError('Use a Slack timestamp or an ISO date for the time range.');
  return (time / 1000).toFixed(6);
}

// Cache only the directory, separately for each workspace. Failed loads can be retried.
function cached(load) {
  let pending, expires;
  return () => {
    if (!pending || Date.now() >= expires) {
      expires = Date.now() + 60_000;
      pending = load().catch(error => { pending = undefined; throw error; });
    }
    return pending;
  };
}

async function collect(session, method, key, fields = {}) {
  const rows = [], seen = new Set();
  let cursor;
  do {
    const page = await session.read(method, {...fields, limit: fields.limit ?? 200, cursor});
    rows.push(...page[key]);
    cursor = nextCursor(page);
    if (seen.has(cursor)) throw new SlackError('Slack returned a repeated cursor.');
    seen.add(cursor);
  } while (cursor);
  return rows;
}

async function peopleDirectory(session) {
  const browseSessionId = randomUUID(), members = [];
  let page = 1, pageCount = 1;
  do {
    const data = await session.read('search.modules.people', {
      module: 'people', query: '', page, client_req_id: randomUUID(), browse_session_id: browseSessionId,
      extracts: 0, highlight: 0, extra_message_data: 1, no_user_profile: 1, count: 50,
      file_title_only: false, query_rewrite_disabled: false, include_files_shares: 1,
      browse: 'standard', search_context: 'desktop_people_browser', max_filter_suggestions: 10,
      sort: 'name', sort_dir: 'asc', hide_deactivated_users: 1, custom_fields: '{}',
    });
    if (!Array.isArray(data.items) || !Number.isInteger(data.pagination?.page_count)
        || data.pagination.page_count < 0 || data.pagination.page_count > 10000) {
      throw new SlackError('Slack returned an invalid people directory.');
    }
    members.push(...data.items);
    pageCount = data.pagination.page_count;
    page++;
  } while (page <= pageCount);
  return members;
}

function person({id, username, profile}) {
  return {
    id, name: profile?.real_name || profile?.display_name || username || id,
    display_name: profile?.display_name || '', username: username || '', title: profile?.title || '',
    mention: `<@${id}>`,
  };
}

function draftDetails(draft) {
  return {
    draft_id: draft.id, date_created: draft.date_created, last_updated_ts: draft.last_updated_ts,
    client_last_updated_ts: draft.client_last_updated_ts, blocks: draft.blocks ?? [],
    file_ids: draft.file_ids ?? [], destinations: draft.destinations ?? [],
    is_deleted: draft.is_deleted === true, is_sent: draft.is_sent === true,
  };
}

async function peopleSearch(session, query) {
  const searchSessionId = randomUUID(), members = [];
  let page = 1, pageCount = 1;
  do {
    const data = await session.read('search.modules.people', {
      module: 'people', query, page, client_req_id: randomUUID(), search_session_id: searchSessionId,
      extracts: 1, highlight: 1, max_extract_len: 200, extra_message_data: 1, no_user_profile: 1,
      count: 20, file_title_only: false, query_rewrite_disabled: false, include_files_shares: 1,
      search_context: 'desktop_people_tab', tz: '0', external_shared_team_ids: '[]', custom_fields: '{}',
      hide_deactivated_users: 0, request_context: '{}', spell_correction: 'FUZZY_MATCH',
      sort: 'relevant', sort_dir: 'desc', search_only_team: '', profile_location: '', profile_title: '',
      profile_division: '', profile_department: '', profile_celebration: '', _x_reason: 'search-new-query',
    });
    if (!Array.isArray(data.items) || !Number.isInteger(data.pagination?.page_count)
        || data.pagination.page_count < 0 || data.pagination.page_count > 10000) {
      throw new SlackError('Slack returned an invalid people search.');
    }
    members.push(...data.items);
    pageCount = data.pagination.page_count;
    page++;
  } while (page <= pageCount);
  return members;
}

function workspace(session) {
  const users = cached(async () => {
    const members = await peopleDirectory(session);
    return new Map(members.map(member => [member.id, person(member)]));
  });

  const channels = cached(async () => {
    const [people, channelData, dmData] = await Promise.all([
      users(),
      session.read('client.channels', {
        version_open_channels: false, return_all_relevant_mpdms: true, min_channel_updated: 0,
      }),
      session.read('client.dms', {
        count: 250, include_closed: true, include_channel: true, exclude_bots: false, priority_mode: 'priority',
      }),
    ]);
    const conversations = [
      ...(channelData.channels?.channels ?? []), ...(channelData.channels?.ims ?? []),
      ...(channelData.channels?.mpims ?? []),
      ...(dmData.ims ?? []).map(item => item.channel ?? item),
      ...(dmData.mpims ?? []).map(item => item.channel ?? item),
    ];
    return [...new Map(conversations.filter(c => !c.is_archived).map(c => [c.id, c])).values()].map(c => ({
      id: c.id, name: c.is_im ? '@' + (people.get(c.user)?.name || c.user) : c.name,
      kind: c.is_im ? 'im' : c.is_mpim ? 'mpim' : c.is_private ? 'private_channel' : 'public_channel',
      user: c.is_im ? c.user : undefined, purpose: c.purpose?.value || '',
    }));
  });

  async function resolve(input) {
    const list = await channels();
    const idMatch = list.find(c => c.id === input || c.user === input);
    if (idMatch) return {id: idMatch.id, name: idMatch.name};
    const name = input.replace(/^#/, '').toLowerCase();
    const matches = list.filter(c => c.name?.toLowerCase() === name);
    if (matches.length !== 1) throw new SlackError('Channel unknown or ambiguous. Use an ID from list_channels.');
    return {id: matches[0].id, name: matches[0].name};
  }

  function message(m, channel, people) {
    const {ts, user, text, thread_ts, reply_count} = m;
    const thread = thread_ts && thread_ts !== ts ? thread_ts : undefined;
    const suffix = thread ? `?thread_ts=${thread}&cid=${channel}` : '';
    return {
      ts, time: new Date(Number(ts) * 1000).toISOString(), user,
      author: people.get(user)?.name || m.username || m.bot_profile?.name || user || 'Unknown',
      text: text || '', thread_ts: thread, reply_count: reply_count || undefined,
      ...messageFiles(m),
      permalink: m.permalink || `${session.origin}/archives/${channel}/p${ts.replace('.', '')}${suffix}`,
    };
  }

  async function thread(channel, ts) {
    const rows = await collect(session, 'conversations.replies', 'messages', {
      channel, ts, inclusive: true, limit: 28, cached_latest_updates: '{}',
    });
    const people = await users();
    return rows.sort(chronological).map(m => message(m, channel, people));
  }

  async function history(input, {oldest, latest, include_replies, cursor, limit, max_messages}) {
    const channel = await resolve(input);
    const messages = [], seen = new Set();
    const people = await users();
    do {
      const size = max_messages ? Math.min(200, max_messages - messages.length) : limit;
      const page = await session.read('conversations.history', {
        channel: channel.id, limit: size, include_pin_count: true, inclusive: true,
        no_user_profile: true, include_free_team_extra_messages: true, include_date_joined: true,
        oldest: timestamp(oldest), latest: timestamp(latest), cached_latest_updates: '{}', cursor,
      });
      for (const row of page.messages) {
        const item = message(row, channel.id, people);
        if (include_replies && item.reply_count) {
          item.replies = (await thread(channel.id, item.ts)).filter(reply => reply.ts !== item.ts);
        }
        messages.push(item);
      }
      if (cursor) seen.add(cursor);
      cursor = nextCursor(page);
      if (seen.has(cursor)) throw new SlackError('Slack returned a repeated cursor.');
    } while (max_messages && cursor && messages.length < max_messages);
    return {channel, count: messages.length, messages: messages.sort(chronological), next_cursor: cursor,
      truncated: max_messages ? Boolean(cursor) : undefined};
  }

  const files = fileTools(session, channels, resolve, timestamp);

  return {
    async list_channels() {
      const list = await channels();
      return {count: list.length, channels: list};
    },
    async find_users({query}) {
      const matches = await peopleSearch(session, query);
      return {count: matches.length, users: matches.map(person)};
    },
    read_channel: args => history(args.channel, args),
    async read_thread({channel, ts}) {
      const target = await resolve(channel);
      const messages = await thread(target.id, ts);
      return {channel: target, count: messages.length, messages};
    },
    async export_channels(args) {
      const results = [];
      for (const input of args.channels) results.push(await history(input, args));
      return {channels: results};
    },
    async search_messages({query, sort, count, page}) {
      const data = await session.read('search.modules.messages', {
        module: 'messages', query, page, client_req_id: randomUUID(), search_session_id: randomUUID(),
        extracts: 1, highlight: 1, max_extract_len: 200, extra_message_data: 1, no_user_profile: 1,
        count, file_title_only: false, query_rewrite_disabled: false, include_files_shares: 1,
        search_context: 'desktop_messages_tab', search_exclude_bots: false, search_only_my_channels: false,
        spell_correction: 'FUZZY_MATCH', search_only_team: '', facets_result_count: 5,
        query_refinement_suggestions_version: 1, recent_channels: '[]', sort, sort_dir: 'desc',
        max_filter_suggestions: 10, request_context: '{}', search_tab_filter: 'messages', search_tab_sort: sort,
      });
      const people = await users();
      const matches = (data.items ?? []).flatMap(item => (item.messages ?? []).map(m => ({
        ...message(m, item.channel.id, people), channel: {id: item.channel.id, name: item.channel.name},
      })));
      return {total: data.pagination?.total_count, page, pages: data.pagination?.page_count,
        count: matches.length, matches};
    },
    ...files,
    async list_attachments(args) {
      const result = args.thread_ts
        ? await this.read_thread({channel: args.channel, ts: args.thread_ts})
        : await history(args.channel, args);
      const messages = result.messages.flatMap(m => [m, ...(m.replies || [])])
        .filter(m => m.files || m.attachments)
        .map(({replies, ...message}) => message).sort(chronological);
      return {...result, count: messages.length, messages};
    },
    async list_drafts() {
      const data = await session.listDrafts();
      const drafts = (data.drafts ?? []).map(draftDetails);
      return {count: drafts.length, has_more: data.has_more === true, drafts};
    },
    async create_draft(args) {
      if (!args.text && !args.file_ids) throw new SlackError('A draft needs text or at least one file.');
      for (const file_id of args.file_ids ?? []) await files.get_file_info({file_id});
      return session.createDraft(args);
    },
    async update_draft(args) {
      if (args.text === undefined && args.file_ids === undefined) {
        throw new SlackError('Provide text or file_ids to update a draft.');
      }
      for (const file_id of args.file_ids ?? []) await files.get_file_info({file_id});
      return session.updateDraft(args);
    },
  };
}

const channel = z.string().min(1).describe('Channel ID or #name, @Person or user ID from list_channels');
const range = {
  oldest: z.string().min(1).optional().describe('Inclusive start, Slack timestamp or ISO date'),
  latest: z.string().min(1).optional().describe('Inclusive end, Slack timestamp or ISO date'),
};

// The stateless HTTPS transport gets a fresh MCP server per request, with shared workspace caches.
export function userService(sessions, drafts = false, uploads = false) {
  const workspaces = new Map([...sessions].map(([name, session]) => [name, workspace(session)]));
  return log => {
    const server = new McpServer({name: 'slack_user', version: '1.0.0'});
    function register(name, description, fields) {
      const eventName = ['create_draft', 'update_draft'].includes(name) ? 'slack_draft' : name === 'upload_file' ? 'slack_upload' : 'slack_read';
      const read = eventName === 'slack_read';
      server.registerTool(name, {
        description,
        inputSchema: z.object({workspace: z.enum([...workspaces.keys()]), ...fields}).strict(),
        annotations: {readOnlyHint: read, destructiveHint: false, idempotentHint: read, openWorldHint: true},
      }, async ({workspace, ...args}) => {
        const event = {event: eventName, workspace, tool: name};
        try {
          const result = await workspaces.get(workspace)[name](args);
          const content = [{type: 'text', text: JSON.stringify(result.data ?? result)}];
          if (result.content) content.push(...result.content);
          log({...event, ok: true});
          return {content};
        } catch (error) {
          log({...event, ok: false});
          const text = error instanceof SlackError ? error.message : 'Slack request failed.';
          return {isError: true, content: [{type: 'text', text}]};
        }
      });
    }

    register('list_channels', 'List readable channels, DMs (@Person) and group DMs.', {});
    register('find_users', 'Find people by name, display name or username. Every word must match.', {
      query: z.string().trim().min(1).max(100),
    });
    const historyFields = {
      channel, ...range, limit: z.number().int().min(1).max(1000).default(200),
      include_replies: z.boolean().default(false), cursor: z.string().min(1).optional(),
    };
    register('read_channel', 'Read messages including file IDs and attachments. Use next_cursor for older messages.', historyFields);
    register('list_attachments', 'List messages with Slack files, link previews and attachments. Scans one page of messages even if none match. Supply thread_ts to scan a whole thread instead.', {
      ...historyFields, thread_ts: z.string().regex(/^\d{9,11}(\.\d{1,6})?$/).optional(),
    });
    register('read_thread', 'Read a thread including its parent and all replies oldest first.', {
      channel, ts: z.string().regex(/^\d{9,11}(\.\d{1,6})?$/).describe('Parent message timestamp'),
    });
    register('export_channels', 'Export channel histories with optional replies. Check truncated for more pages.', {
      channels: z.array(channel).min(1).max(20), ...range,
      max_messages: z.number().int().min(1).max(20000).default(5000).describe('Top-level messages per channel'),
      include_replies: z.boolean().default(true),
    });
    registerFiles(register, {channel, range, uploads: uploads === true});
    register('search_messages', 'Search visible messages using Slack syntax, including public channels outside your memberships.', {
      query: z.string().min(1).max(1000), sort: z.enum(['score', 'timestamp']).default('timestamp'),
      count: z.number().int().min(1).max(100).default(20), page: z.number().int().min(1).max(100).default(1),
    });
    if (drafts === true) {
      register('list_drafts', 'List active unsent drafts with rich-text blocks, files, destinations and timestamps.', {});
      register('create_draft', 'Save an unsent draft with text, existing Slack file IDs, or both. Never posts or schedules.', {
        channel_id: z.string().regex(/^[CDG][A-Z0-9]{1,31}$/),
        text: z.string().max(12000).regex(/\S/).optional().describe('Markdown-style rich text: headings, styles, code, links, quotes and lists'),
        file_ids: fileIds.optional(), thread_ts: z.string().regex(/^\d+\.\d{6}$/).optional(),
      });
      register('update_draft', 'Update an active unsent draft by ID. Preserves existing blocks, files and destinations unless replaced. Never posts or schedules.', {
        draft_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        text: z.string().max(12000).regex(/\S/).optional().describe('Replacement Markdown-style rich text; omit to preserve existing blocks'),
        file_ids: fileIds.optional().describe('Replacement Slack file IDs; omit to preserve existing files'),
      });
    }
    return server;
  };
}

if (import.meta.main) {
  const mode = process.argv[2] ?? '--stdio';
  if (process.argv.length > 3 || !['--stdio', '--https'].includes(mode)) {
    throw new Error('Usage: node slack-user.mjs [--stdio | --https]');
  }
  const uploads = process.env.FEN_SLACK_USER_UPLOADS === 'true';
  const drafts = process.env.FEN_SLACK_USER_DRAFTS === 'true';
  const sessions = loadSessions(process.env.SLACK_SESSIONS_DIR || '/sessions');
  await Promise.all([...sessions.values()].map(async session => {
    try { await session.refreshVersion(); } catch { console.error(JSON.stringify({event: 'slack_version', ok: false})); }
  }));
  const service = userService(sessions, drafts, uploads);
  if (mode === '--stdio') {
    const server = service(event => console.error(JSON.stringify(event)));
    await server.connect(new StdioServerTransport());
  } else {
    // Allow the bridge's 32 MiB file plus base64 and JSON overhead only in upload mode.
    serveSlack(service, uploads ? 44 * 1024 * 1024 : undefined);
  }
}
