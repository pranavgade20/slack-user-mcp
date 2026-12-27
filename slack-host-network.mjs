import https from 'node:https';
import {readFileSync} from 'node:fs';
import {createHash, timingSafeEqual} from 'node:crypto';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export function serveSlack(createServer, maxRequestBytes = 4 * 1024 * 1024) {
  const log = event => console.error(JSON.stringify({time:new Date().toISOString(), event:'slack_read', ...event}));
  const digest = value => createHash('sha256').update(value).digest();
  const key = readFileSync('/auth/mcp-key','utf8').trim();
  if (!key) throw new Error('Missing MCP bearer key.');
  const expected = digest('Bearer ' + key);
  const reply = (res, status) => {res.writeHead(status, {'content-type':'application/json'}); res.end(JSON.stringify({status}));};
  https.createServer({cert:readFileSync('/tls/server.crt'),key:readFileSync('/tls/server.key'),minVersion:'TLSv1.2'}, async(req,res)=>{
    if (req.headers.origin || !timingSafeEqual(expected,digest(req.headers.authorization ?? ''))) return reply(res,401);
    if (req.url !== '/mcp') return reply(res,404);
    if (req.method !== 'POST') return reply(res,405);
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return reply(res,415);
    let server;
    try {
      let size=0; const chunks=[];
      for await (const chunk of req) {
        size+=chunk.length;
        if(size > maxRequestBytes) {reply(res,413); return;}
        chunks.push(chunk);
      }
      const body=JSON.parse(Buffer.concat(chunks).toString());
      if(!body || typeof body!=='object' || Array.isArray(body)) return reply(res,400);
      server=createServer(log);
      const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
      res.once('close',()=>void server.close().catch(()=>{}));
      await server.connect(transport);
      await transport.handleRequest(req,res,body);
    } catch {
      if(server) await server.close().catch(()=>{});
      if(!res.headersSent) reply(res,500); else res.end();
    }
  }).listen(8443,'0.0.0.0');
}
