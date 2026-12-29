import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';

export async function serveDashboard(snapshot, control) {
    const base = '/' + randomUUID() + '/';
    const files = new Map([['', 'text/html'], ['app.js', 'text/javascript'], ['chooser.js', 'text/javascript'], ['style.css', 'text/css']].map(([path, type]) =>
        [base + path, { type, body: readFileSync(new URL('../../test-progress/' + (path || 'index.html'), import.meta.url)) }]));
    const clients = new Set();
    let connected;
    const ready = new Promise(resolve => { connected = resolve; });
    let origin, timer, lastRound;
    const event = data => 'data: ' + JSON.stringify(data) + '\n\n';
    const versions = [];
    function flush() {
        clearTimeout(timer);
        timer = null;
        if (!clients.size) return;
        const state = snapshot();
        const { items, ...header } = state;
        const reset = lastRound !== state.round || !items;
        lastRound = state.round;
        const updates = [];
        items?.forEach((item, index) => {
            const version = JSON.stringify([item.status, item.current, item.cases.length, item.ms]);
            if (version !== versions[index]) updates.push([index, item]);
            versions[index] = version;
        });
        const data = event(reset ? state : { ...header, updates });
        for (const client of clients) {
            if (!header.end && client.writableLength > 4 * 1024 * 1024) client.destroy();
            else client.write(data);
        }
    }
    const server = createServer(async (request, response) => {
        const { method, url, headers } = request;
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('Referrer-Policy', 'no-referrer');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        const end = (code, content = '') => { response.writeHead(code); response.end(content); };
        if ('http://' + headers.host !== origin || (headers.origin && headers.origin !== origin)) return end(403);
        if (method === 'GET' && files.has(url)) {
            const file = files.get(url);
            response.setHeader('Content-Type', file.type + '; charset=utf-8');
            return end(200, file.body);
        }
        if (method === 'GET' && url === base + 'events') {
            response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            clients.add(response);
            response.on('close', () => clients.delete(response));
            response.write(event(snapshot()));
            connected();
            return;
        }
        if (method === 'POST' && url.startsWith(base)) {
            if (headers.origin !== origin || headers['x-cainflow'] !== 'test') return end(403);
            let body = '';
            try {
                request.setEncoding('utf8');
                for await (const chunk of request) {
                    body += chunk;
                    if (body.length > 256 * 1024) return end(413);
                }
                const data = body ? JSON.parse(body) : {};
                if (!data || typeof data !== 'object' || Array.isArray(data)) return end(400);
                return end(control(url.slice(base.length), data) ? 204 : 409);
            } catch (error) {
                response.setHeader('Content-Type', 'text/plain; charset=utf-8');
                return end(400, error.message);
            }
        }
        end(404);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
    return {
        url: origin + base,
        ready,
        get viewers() { return clients.size; },
        notify() { timer ??= setTimeout(flush, 100); },
        close() {
            flush();
            for (const client of clients) client.end('event: shutdown\ndata: closed\n\n');
            server.close();
        }
    };
}
