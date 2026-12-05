// Sprites are painted once per showing. The animation needs no image downloads.
function makeSprites() {
    return Array.from({ length: 7 }, (_, index) => {
        const tile = document.createElement('canvas');
        tile.width = tile.height = 64;
        const ctx = tile.getContext('2d');
        ctx.translate(32, 32);
        if (index < 2) {
            const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, 27);
            glow.addColorStop(0, '#fff');
            glow.addColorStop(.28, 'rgba(255,255,255,.86)');
            glow.addColorStop(.63, 'rgba(145,167,184,.55)');
            glow.addColorStop(1, 'rgba(145,167,184,0)');
            ctx.fillStyle = glow;
            ctx.fillRect(-31, -31, 62, 62);
        } else {
            ctx.strokeStyle = '#fff';
            ctx.shadowColor = 'rgba(112,137,158,.72)';
            ctx.shadowBlur = 3;
            ctx.shadowOffsetY = 1;
            ctx.lineCap = 'round';
            ctx.lineWidth = index % 2 ? 2.1 : 2.7;
            ctx.beginPath();
            for (let arm = 0; arm < 6; arm++) {
                ctx.rotate(Math.PI / 3);
                ctx.moveTo(0, 0);
                ctx.lineTo(0, -23 - index % 4);
                for (let branch = 1; branch <= 3; branch++) {
                    const y = -branch * 5, length = (4 - branch) * 2 + index % 3;
                    for (const side of [-1, 1]) {
                        ctx.moveTo(0, y);
                        ctx.lineTo(side * length, y - length * .86);
                    }
                }
            }
            ctx.stroke();
        }
        return tile;
    });
}

const capHeight = 58;
const capBaseline = capHeight - 4;
const snowbankHalfLifeSeconds = 20;

function paintSnowbank(surface, ledge, x, y) {
    const heights = ledge.live;
    // Two continuous contours give the powder a sunlit crown and a shaded front face.
    const front = surface.createLinearGradient(0, y - 23, 0, y + 2);
    front.addColorStop(0, '#edf5fb');
    front.addColorStop(.74, '#dae8f2');
    front.addColorStop(1, '#bdcfdd');
    const powder = surface.createLinearGradient(0, y - 43, 0, y);
    powder.addColorStop(0, '#ffffff');
    powder.addColorStop(.48, '#f4f9fd');
    powder.addColorStop(1, '#e5eff7');
    for (const crown of [false, true]) {
        surface.fillStyle = crown ? powder : front;
        surface.beginPath();
        surface.moveTo(x, y);
        for (let i = 0; i < heights.length; i++) {
            surface.lineTo(x + i * 3, y - heights[i]);
        }
        for (let i = heights.length - 1; i >= 0; i--) {
            const fraction = .32 + .10 * Math.sin(i * .098 + ledge.phase);
            const lower = crown ? -heights[i] * fraction : Math.min(2.4, heights[i] * .14);
            surface.lineTo(x + i * 3, y + lower);
        }
        surface.closePath();
        surface.fill();
    }
    surface.fillStyle = 'rgba(134,166,187,.28)';
    for (let i = 3; i < heights.length - 1; i += 4) {
        if (heights[i] < 5) continue;
        const grain = .55 + .22 * Math.sin(i * 1.76 + ledge.phase);
        surface.fillRect(x + i * 3, y - heights[i] * grain, 1.2, .8);
    }
}

export function startSnow() {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    canvas.id = 'winter-snow';
    canvas.setAttribute('aria-hidden', 'true');
    const resize = () => {
        canvas.width = innerWidth;
        canvas.height = innerHeight;
    };
    resize();
    const sprites = makeSprites();
    const flakes = Array.from({ length: 78 }, (_, i) => {
        const far = i < 44, near = i > 73;
        return {
            x: Math.random() * innerWidth, y: Math.random() * innerHeight, phase: Math.random() * 6.28,
            size: far ? 2 + Math.random() * 3 : near ? 17 + Math.random() * 9 : 7 + Math.random() * 7,
            sprite: far || near ? i % 2 : 2 + i % 5,
            speed: far ? 18 + Math.random() * 17 : near ? 89 + Math.random() * 31 : 37 + Math.random() * 24,
            alpha: far ? .37 : near ? .3 : .8
        };
    });
    let ledges = [], lastPointer, interactiveUntil = 0;
    const powder = [];
    const fallingBanks = [];
    const settings = document.getElementById('settings-modal');
    const settingsOpen = () => settings?.classList.contains('hidden') === false;
    function placeCanvas() {
        const parent = settingsOpen() ? settings : document.body;
        if (canvas.parentElement !== parent) parent.append(canvas);
    }
    const settingsVisibility = new MutationObserver(placeCanvas);
    if (settings) settingsVisibility.observe(settings, { attributes: true, attributeFilter: ['class'] });
    const layer = document.getElementById('nodes-layer');
    const viewport = document.getElementById('canvas-container');
    const candidates = new Map();
    const visibility = new IntersectionObserver(entries => {
        for (const { target, isIntersecting } of entries) {
            if (isIntersecting && target.parentElement === layer) {
                if (!candidates.has(target)) candidates.set(target, makeLedge(target));
            } else {
                discard(target);
            }
        }
    }, { root: viewport });
    function makeLedge(el) {
        return { el, live: [], depth: [], lastSlide: -Infinity, phase: Math.random() * Math.PI * 2 };
    }
    function discard(el) {
        candidates.get(el)?.cap?.remove();
        candidates.delete(el);
    }
    function observeCard(el) {
        if (el.classList?.contains('node')) visibility.observe(el);
    }
    const membership = new MutationObserver(records => {
        for (const record of records) {
            for (const el of record.removedNodes) {
                if (el.nodeType !== 1 || el.parentElement === layer) continue;
                visibility.unobserve(el);
                discard(el);
            }
            for (const el of record.addedNodes) observeCard(el);
        }
    });
    if (layer) {
        for (const card of layer.children) observeCard(card);
        membership.observe(layer, { childList: true });
    }
    const agentPanel = document.querySelector('.prompt-agent-panel');
    const inputRow = agentPanel?.querySelector('.prompt-agent-input-row');
    const agentHeader = agentPanel?.querySelector('.prompt-agent-header');
    const inputLedge = inputRow && makeLedge(inputRow);
    const headerLedge = agentHeader && makeLedge(agentHeader);
    const agentLedges = [headerLedge, inputLedge].filter(Boolean);
    function position(ledge, rect) {
        // The node owns the settled snow so the compositor moves both on the same frame.
        if (ledge !== headerLedge && !ledge.cap?.isConnected) {
            const cap = document.createElement('canvas');
            cap.className = 'winter-snow-cap';
            cap.setAttribute('aria-hidden', 'true');
            cap.width = 0;
            cap.height = capHeight;
            cap.style.cssText = 'position:absolute;left:10px;pointer-events:none';
            cap.style.top = -capBaseline + 'px';
            cap.style.height = capHeight + 'px';
            ledge.el.append(cap);
            ledge.cap = cap;
            ledge.ctx = cap.getContext('2d');
        }
        const width = ledge.cap ? ledge.el.clientWidth : rect.width;
        const scale = ledge.cap ? rect.width / (ledge.el.offsetWidth || 1) : 1;
        ledge.x = rect.left + (10 + (ledge.cap ? ledge.el.clientLeft : 0)) * scale;
        ledge.y = rect.top + (ledge.cap ? ledge.el.clientTop * scale : 0);
        ledge.step = 3 * scale;
        const span = Math.max(0, Math.floor(width - 20));
        if (ledge.cap && ledge.cap.width !== span) {
            ledge.cap.width = span;
            ledge.cap.style.width = span + 'px';
        }
        const count = Math.ceil(span / 3);
        if (ledge.live.length !== count) {
            ledge.live = Array(count).fill(0);
            ledge.strokeFloor = Array(count).fill(0);
            ledge.strokeMark = Array(count).fill(-1);
            ledge.depth = ledge.live.map((_, i) => {
                const x = i / Math.max(1, count - 1);
                const drift = .32 + .12 * Math.sin(ledge.phase);
                const mound = Math.exp(-((x - drift) ** 2) / .034);
                const ripples = 3 * Math.cos(x * 17 + ledge.phase) + 1.2 * Math.sin(i * .36 + ledge.phase);
                const shoulder = Math.exp(-((x - .77) ** 2) / .018);
                const height = Math.sin(Math.PI * x) ** .48 * (24 + 24 * mound + 9 * shoulder + ripples);
                return ledge === inputLedge ? height * .23 : height;
            });
        }
    }
    function slideEdge(ledge, index, direction, pushed, now) {
        const count = ledge.live.length;
        const edgeDistance = direction < 0 ? index : count - 1 - index;
        const width = Math.min(10, Math.floor(count / 4));
        if (width < 3 || edgeDistance > width || now - ledge.lastSlide < (pushed ? 1100 : 9000)) return;
        const shoulder = direction < 0 ? width - 1 : count - width;
        const height = ledge.live[shoulder];
        const small = ledge === inputLedge;
        if (height < (small ? 2.4 : 6) || (!pushed && height < ledge.depth[shoulder] * .9)) return;
        let volume = 0;
        for (let k = 0; k < width; k++) {
            const i = direction < 0 ? k : count - 1 - k;
            const removed = ledge.live[i] * .66 * (1 - k / width);
            ledge.live[i] -= removed;
            volume += removed;
        }
        ledge.lastSlide = now;
        interactiveUntil = Math.max(interactiveUntil, now + 660);
        const scale = ledge.step / 3;
        const radius = Math.min(small ? 2.6 : 7, Math.sqrt(volume) * .76) * scale;
        const pieces = small ? 3 : 7;
        for (let j = 0; j < pieces && powder.length < 120; j++) {
            const distance = j === 0 ? 2 : Math.random() * width;
            const r = j === 0 ? radius : radius * (.16 + .29 * Math.random());
            powder.push({
                x: ledge.x + (direction < 0 ? distance : count - 1 - distance) * ledge.step,
                y: ledge.y - height * scale * .42, age: 0, r, clump: j === 0,
                vx: direction * (pushed ? 65 : 48) * (.8 + .4 * Math.random()) * scale,
                vy: -scale * (3 + Math.random() * 14)
            });
        }
    }

    let stroke = 0, lastDirection = 0;
    function sweep(event) {
        if (settingsOpen()) {
            lastPointer = null;
            return;
        }
        const from = lastPointer;
        lastPointer = event.buttons ? null : event;
        if (!from || !lastPointer || from.pointerId !== event.pointerId) { stroke++; return; }

        const dx = event.clientX - from.clientX;
        const dy = event.clientY - from.clientY;
        if (!dx && !dy) return;
        const speed = Math.hypot(dx, dy) / Math.max(4, event.timeStamp - from.timeStamp);
        const intensity = Math.max(0, Math.min(1, (speed - .12) / .65));
        const direction = Math.sign(dx);
        if (event.timeStamp - from.timeStamp > 150 || (direction && direction !== lastDirection)) stroke++;
        if (direction) lastDirection = direction;
        for (const l of ledges) {
            if (!l.step || Math.min(from.clientY, event.clientY) > l.y + 8 ||
                Math.max(from.clientY, event.clientY) < l.y - capBaseline * l.step / 3 - 3) continue;
            const start = Math.max(0, Math.floor((Math.min(from.clientX, event.clientX) - l.x) / l.step) - 5);
            const end = Math.min(l.live.length, Math.ceil((Math.max(from.clientX, event.clientX) - l.x) / l.step) + 6);
            let pushed = 0;
            let leading = -1;
            for (let i = start; i < end; i++) {
                const height = l.live[i];
                if (height < 1.3) continue;
                const x = l.x + i * l.step;
                // Intersect the stroke with this column's brush width, then with its snow height.
                const radius = 5 * l.step;
                if (!dx && Math.abs(from.clientX - x) > radius) continue;
                const center = dx ? (x - from.clientX) / dx : 0;
                const reach = dx ? radius / Math.abs(dx) : 1;
                const enter = Math.max(0, center - reach);
                const leave = Math.min(1, center + reach);
                if (enter > leave) continue;
                const y1 = from.clientY + dy * enter, y2 = from.clientY + dy * leave;
                if (Math.max(y1, y2) < l.y - height * l.step / 3 - 3 || Math.min(y1, y2) > l.y + 8) continue;
                // A slow pass skims the crown. Repeated samples over one column keep the same groove.
                if (l.strokeMark[i] !== stroke) {
                    l.strokeMark[i] = stroke;
                    l.strokeFloor[i] = height;
                }
                const remaining = Math.min(height, l.strokeFloor[i] * (.64 - .52 * intensity));
                const removed = height - remaining;
                if (removed < .05) continue;
                l.live[i] = remaining;
                pushed += removed * .55 * (1 - intensity);
                if (leading < 0 || direction >= 0) leading = i;
                const input = l === inputLedge;
                if (intensity > .22 && height > 3 && (!input || i % 4 === 0) && powder.length < (input ? 24 : 120)) {
                    const r = .7 + Math.random() * 1.6;
                    powder.push({ x, y: l.y - height * l.step / 3, age: 0, r: input ? r * .65 : r,
                        vx: (direction || (Math.random() < .5 ? -1 : 1)) * intensity * (75 + Math.random() * 90) / r * (input ? .5 : 1),
                        vy: -(24 + intensity * 60) * (.55 + Math.random() * .6) * (input ? .5 : 1) });
                }
                interactiveUntil = event.timeStamp + 220;
            }
            if (leading >= 0 && direction && pushed > 0) {
                const limit = l === inputLedge ? 12 : capBaseline - 1;
                for (let offset = 1; offset <= 5; offset++) {
                    const i = leading + direction * offset;
                    if (i < 0 || i >= l.live.length) break;
                    if (l.strokeMark[i] !== stroke) {
                        l.strokeMark[i] = stroke;
                        l.strokeFloor[i] = l.live[i];
                    }
                    l.live[i] = Math.min(limit, l.live[i] + pushed * (6 - offset) / 15);
                }
                if (intensity < .35) slideEdge(l, leading, direction, true, event.timeStamp);
            }
        }
    }

    const events = new AbortController();
    layer?.addEventListener('canvas-node-removing', ({ target }) => {
        const ledge = candidates.get(target);
        if (fallingBanks.length >= 3 || !ledge?.cap?.isConnected || !ledge.live.some(h => h > 2)) return;
        const rect = ledge.cap.getBoundingClientRect();
        const bounds = viewport.getBoundingClientRect();
        if (!rect.width || !rect.height || rect.right <= bounds.left || rect.left >= bounds.right ||
            rect.bottom <= bounds.top || rect.top >= bounds.bottom) return;
        const start = performance.now();
        fallingBanks.push({ cap: ledge.cap, id: target.id, rect, start });
        interactiveUntil = Math.max(interactiveUntil, start + 830);
    }, { signal: events.signal });

    function drawFallingBanks(now) {
        for (let i = fallingBanks.length - 1; i >= 0; i--) {
            const { cap, id, rect, start } = fallingBanks[i];
            const age = (now - start) / 1000;
            if (age >= .83 || document.getElementById(id)) {
                fallingBanks.splice(i, 1);
                continue;
            }
            // Reuse the last painted snowbank, including any grooves the pointer left behind.
            for (let piece = 0; piece < 3; piece++) {
                const left = Math.round(cap.width * piece / 3);
                const width = Math.round(cap.width * (piece + 1) / 3) - left;
                if (!width) continue;
                const t = Math.max(0, age - .14 - piece * .035);
                const scale = rect.width / cap.width;
                const drift = piece - 1;
                ctx.save();
                ctx.globalAlpha = Math.max(0, 1 - t / .62);
                ctx.translate(rect.left + (left + width / 2) * scale + drift * 24 * t,
                    rect.bottom + (210 + 40 * piece) * t * t);
                ctx.rotate(drift * t * .55);
                ctx.drawImage(cap, left, 0, width, cap.height, -width * scale / 2, -rect.height,
                    width * scale, rect.height);
                ctx.restore();
            }
        }
    }

    let request, previous = performance.now(), started = previous;
    function stop() {
        cancelAnimationFrame(request);
        events.abort();
        membership.disconnect();
        visibility.disconnect();
        settingsVisibility.disconnect();
        for (const ledge of candidates.values()) ledge.cap?.remove();
        candidates.clear();
        inputLedge?.cap?.remove();
        canvas.remove();

    }
    function frame(now) {
        const t = (now - started) / 1000;
        const interval = now < interactiveUntil ? 1000 / 64 : 1000 / 32;
        if (now - previous < interval) {
            request = requestAnimationFrame(frame);
            return;
        }
        const dt = Math.min(.08, (now - previous) / 1000);
        previous = now;
        const growth = -Math.expm1(-Math.LN2 * dt / snowbankHalfLifeSeconds);
        ledges.length = 0;
        const bounds = candidates.size && viewport?.getBoundingClientRect();
        for (const ledge of candidates.values()) {
            const rect = ledge.el.getBoundingClientRect();
            if (!bounds || !rect.width || !rect.height || rect.top < bounds.top || rect.top >= bounds.bottom ||
                rect.right <= bounds.left || rect.left >= bounds.right || ledge.el.classList.contains('is-virtualized')) {
                ledge.cap?.remove();
                continue;
            }
            position(ledge, rect);
            ledges.push(ledge);
        }
        if (agentPanel?.classList.contains('active')) {
            for (const ledge of agentLedges) {
                const rect = ledge.el.getBoundingClientRect();
                if (!rect.width || !rect.height || rect.top < 0 || rect.top >= innerHeight ||
                    rect.right <= 0 || rect.left >= innerWidth) continue;
                position(ledge, rect);
                ledges.push(ledge);
            }
        } else if (inputLedge?.cap?.isConnected) {
            inputLedge.cap.remove();
        }
        const fade = Math.min(1, t / .7);
        const crystalScale = settingsOpen() ? 1.25 : 1;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        for (const p of flakes) {
            const oldY = p.y;
            p.x += (12 + 15 * Math.sin(t * .82 + p.phase) + 8 * Math.sin(t * 1.5 + p.y * .01)) * dt;
            p.y += p.speed * dt;
            if (p.x > innerWidth + 15) p.x = -14;
            if (p.y > innerHeight + 15) { p.y = -10; p.x = Math.random() * innerWidth; }
            for (const l of ledges) {
                const i = Math.floor((p.x - l.x) / l.step);
                if (p.sprite < 2 || i < 0 || i >= l.live.length) continue;
                const snowTop = l.y - l.live[i] * l.step / 3;
                if (oldY > snowTop || p.y < snowTop) continue;
                l.live[i] = Math.min(l === inputLedge ? 12 : capBaseline - 1, l.live[i] + .35);
                slideEdge(l, i, i < l.live.length / 2 ? -1 : 1, false, now);
                p.y = -10;
                p.x = Math.random() * innerWidth;
                break;
            }
            ctx.save(); ctx.globalAlpha = p.alpha * fade;
            ctx.translate(p.x, p.y); ctx.rotate(p.phase + t * .34);
            ctx.scale(.69 + .31 * Math.cos(p.phase + t * .8) ** 2, 1);
            const size = p.sprite >= 2 ? p.size * crystalScale : p.size;
            ctx.drawImage(sprites[p.sprite], -size / 2, -size / 2, size, size);
            ctx.restore();
        }
        ctx.globalAlpha = fade;
        drawFallingBanks(now);
        for (const l of ledges) {
            if (!l.live.length) continue;
            const surface = l.ctx || ctx;
            const x = l.cap ? 0 : l.x;
            const y = l.cap ? capBaseline : l.y;
            if (l.cap) {
                surface.clearRect(0, 0, l.cap.width, l.cap.height);
                surface.globalAlpha = fade;
            }
            for (let i = 0; i < l.live.length; i++) {
                l.live[i] += (l.depth[i] - l.live[i]) * growth;
            }
            paintSnowbank(surface, l, x, y);
        }
        for (let i = powder.length - 1; i >= 0; i--) {
            const p = powder[i]; p.age += dt;
            if (p.age > 1) { powder.splice(i, 1); continue; }
            p.vy += (75 + 65 * p.r) * dt; p.x += p.vx * dt; p.y += p.vy * dt;
            ctx.globalAlpha = fade * (1 - p.age); ctx.fillStyle = '#fbfdff';
            ctx.beginPath();
            if (p.clump) {
                ctx.fillStyle = '#e1edf6';
                ctx.ellipse(p.x, p.y, p.r, p.r * .65, Math.sign(p.vx) * p.age * 3, 0, Math.PI * 2);
                ctx.fill();
                ctx.beginPath();
                ctx.fillStyle = '#fbfdff';
                ctx.ellipse(p.x, p.y - p.r * .16, p.r * .82, p.r * .44, Math.sign(p.vx) * p.age * 3, 0, Math.PI * 2);
            } else {
                ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
            }
            ctx.fill();
        }
        ctx.globalAlpha = 1;
        request = requestAnimationFrame(frame);
    }
    placeCanvas();
    const options = { signal: events.signal, passive: true };
    document.addEventListener('pointermove', sweep, options);
    const resetStroke = () => { lastPointer = null; };
    for (const type of ['pointerdown', 'pointercancel', 'pointerup']) {
        document.addEventListener(type, resetStroke, options);
    }
    document.addEventListener('pointerout', event => {
        if (!event.relatedTarget) resetStroke();
    }, options);
    window.addEventListener('blur', resetStroke, options);
    window.addEventListener('resize', resize, options);
    request = requestAnimationFrame(frame);
    return stop;
}
