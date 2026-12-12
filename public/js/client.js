const urlInput = document.getElementById('url');
const downloadBtn = document.getElementById('downloadBtn');
const statusEl = document.getElementById('status');
const progressEl = document.getElementById('progress');
const bar = document.getElementById('bar');

// Edit/extend: used if the live list from api.invidious.io can't be fetched.
const FALLBACK_INSTANCES = ['https://yewtu.be', 'https://inv.nadeko.net', 'https://invidious.nerdvpn.de'];

function setStatus(text, isError = false) {
    statusEl.textContent = text;
    statusEl.classList.toggle('error', isError);
}
function setBar(p) {
    bar.classList.remove('indeterminate', 'error');
    bar.style.width = p + '%';
}

function extractId(input) {
    input = (input || '').trim();
    if (/^[\w-]{11}$/.test(input)) return input;
    try {
        const u = new URL(input);
        if (u.hostname === 'youtu.be') return u.pathname.slice(1, 12);
        if (u.hostname.endsWith('youtube.com')) {
            if (u.searchParams.get('v')) return u.searchParams.get('v');
            const m = u.pathname.match(/^\/(shorts|embed|live)\/([\w-]{11})/);
            if (m) return m[2];
        }
    } catch {}
    return null;
}

async function getInstances() {
    try {
        const r = await fetch('https://api.invidious.io/instances.json?sort_by=health', { signal: AbortSignal.timeout(6000) });
        const list = (await r.json())
            .filter(([, i]) => i.api === true && i.type === 'https')
            .map(([, i]) => i.uri.replace(/\/$/, ''));
        if (list.length) return [...list.slice(0, 8), ...FALLBACK_INSTANCES];
    } catch {}
    return FALLBACK_INSTANCES;
}

async function getVideo(id) {
    for (const base of await getInstances()) {
        try {
            setStatus(`Asking ${new URL(base).hostname}…`);
            const r = await fetch(`${base}/api/v1/videos/${id}?local=true`, { signal: AbortSignal.timeout(10000) });
            if (!r.ok) continue;
            const info = await r.json();
            if (info.adaptiveFormats?.length) return { base, info };
        } catch {}
    }
    throw new Error('No Invidious instance responded. Try again later or use the standalone app.');
}

const mimeOf = f => (f.type || '').split(';')[0];
const heightOf = f => parseInt(f.resolution) || 0;
const bitrateOf = f => Number(f.bitrate) || 0;

function pickStreams(info, isAudio, format, quality) {
    const af = info.adaptiveFormats;
    const audios = af.filter(f => mimeOf(f).startsWith('audio/')).sort((a, b) => bitrateOf(b) - bitrateOf(a));
    if (!audios.length) throw new Error('No audio stream available');
    const wantA = (format === 'webm' || format === 'opus') ? 'audio/webm' : 'audio/mp4';
    const audio = audios.find(f => mimeOf(f) === wantA) || audios[0];
    if (isAudio) return { audio };

    const videos = af.filter(f => mimeOf(f).startsWith('video/'));
    const max = quality === 'best' ? Infinity : Number(quality);
    const wantV = format === 'webm' ? 'video/webm' : 'video/mp4';
    let pool = videos.filter(f => mimeOf(f) === wantV);
    if (!pool.length) pool = videos;
    const ok = pool.filter(f => heightOf(f) <= max);
    pool = (ok.length ? ok : pool).sort((a, b) => heightOf(b) - heightOf(a) || bitrateOf(b) - bitrateOf(a));
    return { video: pool[0], audio };
}

// Streams a file into memory, reporting bytes as they arrive.
async function fetchBytes(url, expected, onBytes) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    const chunks = [];
    let got = 0;
    const reader = res.body.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.length;
        onBytes(got);
    }
    const out = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
}

let ffmpegPromise;
function loadScript(src) {
    return new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = src; s.onload = res; s.onerror = () => rej(new Error('Failed to load ' + src));
        document.head.appendChild(s);
    });
}
function getFFmpeg() {
    ffmpegPromise ??= (async () => {
        await loadScript('/vendor/ffmpeg/dist/umd/ffmpeg.js');
        const ff = new FFmpegWASM.FFmpeg();
        await ff.load({
            coreURL: '/vendor/core/dist/umd/ffmpeg-core.js',
            wasmURL: '/vendor/core/dist/umd/ffmpeg-core.wasm'
        });
        return ff;
    })();
    ffmpegPromise.catch(() => (ffmpegPromise = null));
    return ffmpegPromise;
}

function audioArgs(format, quality, srcMime) {
    const fromWebm = srcMime === 'audio/webm';
    switch (format) {
        case 'm4a': return fromWebm ? ['-c:a', 'aac', '-b:a', '192k'] : ['-c:a', 'copy'];
        case 'opus': return fromWebm ? ['-c:a', 'copy'] : ['-c:a', 'libopus'];
        case 'wav': return ['-c:a', 'pcm_s16le'];
        default: return quality === 'best' ? ['-c:a', 'libmp3lame', '-q:a', '0'] : ['-c:a', 'libmp3lame', '-b:a', quality + 'k'];
    }
}

async function run({ url, type, format, quality }) {
    const id = extractId(url);
    if (!id) throw new Error('Invalid YouTube URL or video ID');
    const isAudio = type === 'audio';

    const { base, info } = await getVideo(id);
    const { video, audio } = pickStreams(info, isAudio, format, quality);
    const parts = [video, audio].filter(Boolean);
    const total = parts.reduce((s, f) => s + (Number(f.clen) || 0), 0);
    const done = new Array(parts.length).fill(0);

    const files = [];
    for (let i = 0; i < parts.length; i++) {
        const f = parts[i];
        const bytes = await fetchBytes(new URL(f.url, base).href, f.clen, n => {
            done[i] = n;
            const sum = done.reduce((a, b) => a + b, 0);
            if (total) {
                setBar(Math.min((sum / total) * 90, 90).toFixed(1));
                setStatus(`Downloading ${(sum / total * 100).toFixed(1)}% (${(sum / 1048576).toFixed(1)} MB)`);
            } else setStatus(`Downloading ${(sum / 1048576).toFixed(1)} MB`);
        });
        files.push(bytes);
    }

    bar.classList.add('indeterminate');
    setStatus('Loading converter…');
    const ff = await getFFmpeg();
    ff.on('progress', ({ progress }) => {
        if (progress > 0 && progress <= 1) { setBar((90 + progress * 10).toFixed(1)); setStatus(`Processing ${(progress * 100).toFixed(0)}%`); }
    });
    setStatus('Processing (merging / converting)…');

    const ext = (m) => (m === 'audio/webm' ? 'webm' : m === 'audio/mp4' ? 'm4a' : m.split('/')[1]);
    const inputs = [], args = [];
    for (let i = 0; i < parts.length; i++) {
        const name = `in${i}.${ext(mimeOf(parts[i]))}`;
        await ff.writeFile(name, files[i]);
        files[i] = null; // let GC reclaim
        inputs.push(name);
        args.push('-i', name);
    }
    const out = `out.${format}`;
    args.push(...(isAudio ? ['-vn', ...audioArgs(format, quality, mimeOf(audio))] : ['-c', 'copy']), out);
    const code = await ff.exec(args);
    if (code !== 0) throw new Error('Conversion failed');

    const data = await ff.readFile(out);
    for (const n of [...inputs, out]) await ff.deleteFile(n).catch(() => {});

    const title = (info.title || id).replace(/[^\w\- ]+/g, '').trim().slice(0, 80) || id;
    return { blob: new Blob([data]), filename: `${title}.${format}` };
}

downloadBtn.addEventListener('click', async () => {
    const url = urlInput.value.trim();
    if (!url) return setStatus('Enter a URL or video ID first.', true);

    downloadBtn.disabled = true;
    progressEl.hidden = false;
    setBar(0);
    bar.classList.add('indeterminate');
    setStatus('Starting…');

    try {
        const { blob, filename } = await run({
            url, type: typeSelect.value, format: formatSelect.value, quality: qualitySelect.value
        });
        setBar(100);
        setStatus('Done! Saving ' + filename);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
        document.getElementById('askToDownload').hidden = false;
    } catch (err) {
        bar.classList.remove('indeterminate');
        bar.classList.add('error');
        setStatus('Error: ' + err.message, true);
        console.error('[downlol]', err);
    } finally {
        downloadBtn.disabled = false;
    }
});
