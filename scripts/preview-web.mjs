import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { webResources } from './build-web.mjs';

// Keep the origin stable across launches so the browser can reopen its data.
const host = '127.0.0.1';
const port = Number(process.env.CAINFLOW_WEB_PORT ?? 8768);
const types = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
    '.json': 'application/json', '.mp3': 'audio/mpeg'
};
const files = webResources();
const server = createServer((request, response) => {
    if (request.headers.host !== host + ':' + server.address().port) return response.writeHead(403).end();
    if (!['GET', 'HEAD'].includes(request.method)) return response.writeHead(405).end();
    const path = request.url.split('?')[0];
    const name = path === '/' ? 'index.html' : path.slice(1);
    if (!files.has(name)) return response.writeHead(404).end();
    response.writeHead(200, {
        'Content-Type': types[extname(name)] ?? 'text/plain',
        'Cache-Control': 'no-store'
    }).end(files.get(name));
});

server.on('error', error => {
    console.error(error.code === 'EADDRINUSE'
        ? 'Port ' + port + ' is in use. Stop the other server before starting Web preview.'
        : error.message);
    process.exitCode = 1;
});
server.listen(port, host, () => {
    const url = 'http://' + host + ':' + server.address().port + '/';
    console.log('CainFlow Web: ' + url);
    console.log('Press Enter to stop. Restart the preview after editing source files.');
    if (process.platform === 'win32' && !process.env.CAINFLOW_WEB_NO_OPEN) {
        execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true }, error => {
            if (error) console.error('Open this URL in your browser: ' + url);
        });
    }
    process.stdin.once('data', () => {
        process.stdin.pause();
        server.close();
        server.closeAllConnections();
    });
});
