export class TransportError extends Error {
    constructor(code, facts = {}) {
        super(code);
        this.name = 'TransportError';
        this.code = code;
        this.delivery = facts.delivery ?? 'possibly_sent';
        this.headers = !!facts.headers;
        this.partial = !!facts.partial;
        this.status = facts.status;
        this.retryAfter = facts.retryAfter;
    }
}

export async function* eventFrames(bytes, limit) {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let line = '', event = '', id = '', size = 0, cr = false;
    let data = [];
    function consume() {
        const current = line;
        line = '';
        if (!current) {
            const frame = data.length ? { event: event || 'message', id, data: data.join('\n') } : undefined;
            data = [];
            event = '';
            size = 0;
            return frame;
        }
        if (current.startsWith(':')) {
            size -= current.length;
            return;
        }
        const split = current.indexOf(':');
        const key = split < 0 ? current : current.slice(0, split);
        const value = split < 0 ? '' : current.slice(split + 1).replace(/^ /, '');
        if (key === 'data') data.push(value);
        if (key === 'event') event = value;
        if (key === 'id' && !value.includes('\0')) id = value;
    }
    const decode = block => {
        try { return decoder.decode(block, { stream: !!block }); }
        catch { throw new TransportError('invalid_utf8', { delivery: 'response_received', headers: true, partial: true }); }
    };
    for await (const block of bytes) {
        for (const c of decode(block)) {
            if (cr && c === '\n') { cr = false; continue; }
            cr = c === '\r';
            if (cr || c === '\n') {
                const frame = consume();
                if (frame) yield frame;
            } else {
                size += c.length;
                if (size > limit) throw new TransportError('event_limit', { delivery: 'response_received', headers: true, partial: true });
                line += c;
            }
        }
    }
    decode();
    if (line || data.length) throw new TransportError('incomplete_event', { delivery: 'response_received', headers: true, partial: true });
}
