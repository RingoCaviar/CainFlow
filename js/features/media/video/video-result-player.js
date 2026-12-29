const icons = {
    play: 'M7 4.8a1 1 0 0 1 1.52-.85l11.1 7.2a1 1 0 0 1 0 1.7l-11.1 7.2A1 1 0 0 1 7 19.2Z',
    pause: 'M6 5h4v14H6zM14 5h4v14h-4z',
    sound: 'M3 9h4l5-4v14l-5-4H3zM15.5 9a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12',
    muted: 'M3 9h4l5-4v14l-5-4H3zM16 10l5 5m0-5-5 5',
    expand: 'M9 4H4v5M15 4h5v5M4 15v5h5m11-5v5h-5',
    shrink: 'M4 9h5V4m6 0v5h5M9 20v-5H4m16 0h-5v5',
    loop: 'M16 2.8 19.5 6 16 9.2M19 6H7a4 4 0 0 0-4 4v1m5 10-3.5-3.2L8 14.5M5 17.8h12a4 4 0 0 0 4-4v-1'
};

function clock(seconds) {
    if (!Number.isFinite(seconds)) return '--:--';
    return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
}

function label(button, name, icon) {
    button.title = name;
    button.setAttribute('aria-label', name);
    if (!icon) return;
    const fill = icon === 'play' || icon === 'pause' ? 'currentColor' : 'none';
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.85"
        stroke-linecap="round" stroke-linejoin="round" fill="${fill}"><path d="${icons[icon]}"/></svg>`;
}

// Keep all listeners on the node. The existing result binding alone owns the video source.
export function createVideoResultPlayer(root, surfaces) {
    const doc = root.ownerDocument;
    root.tabIndex = 0;
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', '视频播放器');
    root.innerHTML = `
        <video playsinline preload="metadata" aria-label="生成的视频"></video>
        <div class="video-playback">
            <div class="video-scrubber">
                <input type="range" min="0" max="1000" value="0" aria-label="播放进度" disabled>
                <span hidden></span>
            </div>
            <div class="video-transport">
                <button type="button" data-playback="play"></button>
                <div class="video-volume">
                    <button type="button" data-playback="mute"></button>
                    <input type="range" min="0" max="1" step=".01" value="1" aria-label="音量">
                </div>
                <span class="video-clock"><b>0:00</b><span> / </span><span>--:--</span></span>
                <button type="button" data-playback="loop" aria-pressed="false"></button>
                <button type="button" data-playback="speed">1×</button>
                <button type="button" data-playback="full"></button>
            </div>
        </div>
        <span class="video-playback-error" role="status" hidden></span>`;
    const video = root.querySelector('video');
    const controls = root.querySelector('.video-playback');
    // These controls only affect viewing. A run lock must not restore a stale disabled slider.
    for (const control of controls.querySelectorAll('button,input')) control.setAttribute('data-node-read-action', '');
    const progress = controls.querySelector('.video-scrubber input');
    const hint = progress.nextElementSibling;
    const volume = controls.querySelector('.video-volume input');
    const time = controls.querySelector('.video-clock');
    const error = root.querySelector('.video-playback-error');
    const [play, mute, loop, speed, full] = controls.querySelectorAll('button');
    const rates = [0.5, 0.75, 1, 1.25, 1.5, 2];
    let idle;
    function reveal() {
        clearTimeout(idle);
        root.classList.remove('controls-idle');
        if (!video.paused && !video.ended) idle = setTimeout(() => {
            if (!controls.matches(':hover, :has(:focus-visible)')) {
                root.classList.add('controls-idle');
            }
        }, 1750);
    }
    function showError(message) {
        error.textContent = message;
        error.hidden = !message;
    }
    function togglePlay() {
        if (!video.paused) return video.pause();
        video.play().catch(reason => {
            if (reason.name !== 'AbortError') showError('播放失败，请重试或下载后查看。');
        });
    }
    function syncPlayback() {
        const playing = !video.paused && !video.ended;
        if (playing) showError('');
        label(play, playing ? '暂停' : '播放', playing ? 'pause' : 'play');
        reveal();
    }
    function syncVolume() {
        const silent = video.muted || !video.volume;
        volume.value = silent ? 0 : video.volume;
        label(mute, silent ? '取消静音' : '静音', silent ? 'muted' : 'sound');
    }
    function syncRate() {
        speed.textContent = video.playbackRate + '×';
        label(speed, '切换倍速，当前 ' + video.playbackRate + ' 倍');
    }
    const isExpanded = () => doc.fullscreenElement === root || root.hasAttribute('popover');
    function syncFullscreen() {
        const expanded = isExpanded();
        label(full, expanded ? '退出全屏' : '全屏', expanded ? 'shrink' : 'expand');
        reveal();
    }
    function closeWindowPreview() {
        if (root.matches(':popover-open')) root.hidePopover();
        root.removeAttribute('popover');
        syncFullscreen();
    }
    async function toggleFullscreen() {
        if (root.hasAttribute('popover')) {
            surfaces?.forgetPopover(root);
            closeWindowPreview();
            full.focus({ preventScroll: true });
            return;
        }
        try {
            if (doc.fullscreenElement === root) return await doc.exitFullscreen();
            if (doc.fullscreenEnabled) return await root.requestFullscreen();
            if (video.webkitEnterFullscreen) return video.webkitEnterFullscreen();
        } catch {
            if (doc.fullscreenElement === root) return;
        }
        // A desktop WebView may expose the Fullscreen API but deny requests.
        // Use the top layer so the canvas transform cannot clip the player.
        if (!root.isConnected) return;
        if (!root.showPopover) return showError('当前窗口无法进入全屏。');
        root.setAttribute('popover', 'manual');
        root.showPopover();
        surfaces?.openPopover(root, { element: root, trigger: full, close: closeWindowPreview });
        root.focus({ preventScroll: true });
        syncFullscreen();
    }
    function syncTime() {
        const { currentTime, duration } = video;
        progress.disabled = !Number.isFinite(duration) || duration <= 0;
        progress.value = progress.disabled ? 0 : currentTime / duration * 1000;
        progress.style.setProperty('--played', Number(progress.value) / 10 + '%');
        const now = clock(currentTime), total = clock(duration);
        if (time.firstElementChild.textContent !== now) time.firstElementChild.textContent = now;
        if (time.lastElementChild.textContent !== total) time.lastElementChild.textContent = total;
        progress.setAttribute('aria-valuetext', now + ' / ' + total);
    }
    function seek(seconds) {
        if (progress.disabled) return;
        video.currentTime = Math.max(0, Math.min(seconds, video.duration));
        syncTime();
    }

    // The inline picture is a canvas drag surface. Keep controls and fullscreen local.
    for (const type of ['mousedown', 'pointerdown', 'dblclick', 'click', 'input', 'change']) {
        root.addEventListener(type, event => {
            if (event.target !== video || isExpanded()) event.stopPropagation();
        });
    }
    root.addEventListener('keydown', event => {
        if (event.altKey || event.metaKey || event.ctrlKey) return;
        if (event.key === 'Escape' && root.hasAttribute('popover')) {
            event.stopPropagation();
            toggleFullscreen();
            return;
        }
        if (event.target.matches('input,button')) {
            if (event.key !== 'Escape') event.stopPropagation();
            return;
        }
        switch (event.key.toLowerCase()) {
            case ' ': case 'k': togglePlay(); break;
            case 'm': mute.click(); break;
            case 'f': if (!full.hidden) toggleFullscreen(); break;
            case 'arrowleft': seek(video.currentTime - 1); break;
            case 'arrowright': seek(video.currentTime + 1); break;
            default: return;
        }
        event.preventDefault();
        event.stopPropagation();
        reveal();
    });
    for (const type of ['pointermove', 'pointerleave', 'focusin', 'focusout']) root.addEventListener(type, reveal);
    root.addEventListener('fullscreenchange', syncFullscreen);
    video.addEventListener('click', () => { if (isExpanded()) togglePlay(); });
    play.addEventListener('click', togglePlay);
    mute.addEventListener('click', () => {
        if (!video.volume) { video.volume = 0.7; video.muted = false; }
        else video.muted = !video.muted;
    });
    volume.addEventListener('input', () => {
        video.muted = false;
        video.volume = Number(volume.value);
    });
    label(loop, '循环播放', 'loop');
    loop.addEventListener('click', () => {
        video.loop = !video.loop;
        loop.setAttribute('aria-pressed', String(video.loop));
    });
    speed.addEventListener('click', () => {
        video.playbackRate = rates[(rates.indexOf(video.playbackRate) + 1) % rates.length];
    });
    full.hidden = !doc.fullscreenEnabled && !video.webkitEnterFullscreen && !root.showPopover;
    full.addEventListener('click', toggleFullscreen);
    progress.addEventListener('input', () => seek(video.duration * progress.value / 1000));
    progress.addEventListener('pointermove', event => {
        if (progress.disabled) return;
        const bounds = progress.getBoundingClientRect();
        const fraction = Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width));
        hint.textContent = clock(fraction * video.duration);
        hint.style.left = 'clamp(26px, ' + fraction * 100 + '%, 100% - 26px)';
        hint.hidden = false;
    });
    progress.addEventListener('pointerleave', () => { hint.hidden = true; });
    video.addEventListener('loadstart', () => showError(''));
    video.addEventListener('error', () => {
        if (video.hasAttribute('src')) showError('无法播放此视频，请下载后查看。');
    });
    for (const type of ['play', 'pause', 'ended', 'emptied']) video.addEventListener(type, syncPlayback);
    for (const type of ['timeupdate', 'durationchange', 'loadedmetadata', 'emptied']) video.addEventListener(type, syncTime);
    video.addEventListener('volumechange', syncVolume);
    video.addEventListener('ratechange', syncRate);
    syncPlayback();
    syncVolume();
    syncRate();
    syncFullscreen();
    return { player: video, togglePlay };
}
