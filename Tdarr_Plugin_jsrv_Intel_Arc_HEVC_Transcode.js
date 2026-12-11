/**
 * Tdarr classic plugin: Intel QSV -> MKV + 8-bit HEVC, capped at maxWidth x maxHeight.
 *
 * Rules:
 *  - already HEVC + MKV + within size cap -> skipped
 *  - HEVC (not MKV) within size cap       -> lossless remux to MKV (-c copy)
 *  - anything else                        -> 8-bit QSV HEVC encode into MKV
 *  - audio, subtitles, attachments are always stream-copied
 *    (only mov_text subs are converted to srt, since MKV cannot hold them)
 */
const details = () => ({
    id: 'Tdarr_Plugin_local_QSV_HEVC_MKV_720p',
    Stage: 'Pre-processing',
    Name: 'Intel QSV: MKV + 8-bit HEVC + max 720p',
    Type: 'Video',
    Operation: 'Transcode',
    Description: 'Converts to MKV/8-bit HEVC with Intel QSV, downscales to fit 1280x720, copies audio/subs. '
        + 'Files already HEVC+MKV within the cap are skipped.\n\n',
    Version: '2.02',
    Tags: 'pre-processing,ffmpeg,video only,h265,intel qsv,configurable',

    Inputs: [
        {
            name: 'globalQuality',
            type: 'number',
            defaultValue: 23,
            inputUI: { type: 'text' },
            tooltip: 'Global quality (ICQ, 1-51, higher = smaller/lower bitrate). Default 23.',
        },
        {
            name: 'ffmpegPreset',
            type: 'string',
            defaultValue: 'medium',
            inputUI: {
                type: 'dropdown',
                options: ['veryslow', 'slower', 'slow', 'medium', 'fast', 'faster', 'veryfast'],
            },
            tooltip: 'QSV preset.',
        },
        {
            name: 'bframe',
            type: 'number',
            defaultValue: 3,
            inputUI: { type: 'text' },
            tooltip: 'B-frames (0-16). Default 3.',
        },
        {
            name: 'force10bit',
            type: 'boolean',
            defaultValue: false,
            inputUI: { type: 'dropdown', options: ['false', 'true'] },
            tooltip: 'Ignored: this plugin always outputs 8-bit (main profile / nv12).',
        },
        {
            name: 'maxHeight',
            type: 'number',
            defaultValue: 720,
            inputUI: { type: 'text' },
            tooltip: 'Max output height. Default 720.',
        },
        {
            name: 'maxWidth',
            type: 'number',
            defaultValue: 1280,
            inputUI: { type: 'text' },
            tooltip: 'Max output width (keeps scope/letterboxed 1080p from becoming wider than 720p). Default 1280.',
        },
    ],
});

/** Coerce to finite number or fall back to default. */
const toNum = (v, d) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
};

/** Round to nearest even integer (>= 2); encoders require even dimensions. */
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/** Apply plugin defaults without crashing if Tdarr's lib helper is absent in runner context. */
const applyDefaults = (rawInputs) => {
    const defaults = {};
    for (const item of details().Inputs || []) {
        defaults[item.name] = item.defaultValue;
    }
    const merged = { ...defaults };
    if (rawInputs && typeof rawInputs === 'object') {
        for (const [k, v] of Object.entries(rawInputs)) {
            if (v !== undefined && v !== '') {
                merged[k] = v;
            }
        }
    }
    return merged;
};

const loadInputs = (inputs) => {
    try {
        const lib = require('../../../../../methods/lib')();
        if (lib && typeof lib.loadDefaultValues === 'function') {
            return lib.loadDefaultValues(inputs, details);
        }
    } catch (_) {
        // Rust classicRunner executes from a path where ../../../../../methods/lib may not exist.
    }
    return applyDefaults(inputs);
};

// Codecs the Intel iGPU/Arc can decode in hardware (h264/mpeg2 8-bit only).
const HW_DECODE_ANY_DEPTH = ['hevc', 'vp9', 'av1'];
const HW_DECODE_8BIT_ONLY = ['h264', 'mpeg2video'];

const plugin = (file, librarySettings, inputs, otherArguments) => {
    inputs = loadInputs(inputs);

    const response = {
        processFile: false,
        preset: '',
        container: '.mkv',
        handBrakeMode: false,
        FFmpegMode: true,
        reQueueAfter: true,
        infoLog: '',
    };

    const streams = (file.ffProbeData && file.ffProbeData.streams) || [];
    const video = streams.find(
        (s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic),
    );
    if (!video) {
        response.infoLog += 'No video stream found, skipping.\n';
        return response;
    }

    const quality = toNum(inputs.globalQuality, 23);
    const bframe = toNum(inputs.bframe, 3);
    const maxH = toNum(inputs.maxHeight, 720);
    const maxW = toNum(inputs.maxWidth, 1280);

    const isMkv = String(file.container).toLowerCase() === 'mkv';
    const isHevc = video.codec_name === 'hevc';

    const w = toNum(video.width, 0);
    const h = toNum(video.height, 0);
    const ratio = w > 0 && h > 0 ? Math.min(maxW / w, maxH / h) : 1;
    const needScale = ratio < 1;
    const outW = needScale ? even(w * ratio) : w;
    const outH = needScale ? even(h * ratio) : h;

    response.infoLog += `Source: ${video.codec_name} ${w}x${h}, container ${file.container}\n`;

    // Already HEVC + MKV + within cap -> leave alone.
    if (isHevc && isMkv && !needScale) {
        response.infoLog += 'Already HEVC/MKV within size cap, skipping.\n';
        return response;
    }

    // Shared mapping: first real video, all audio/subs/attachments; drops data streams & cover-art video.
    const map = '-map 0:V:0 -map 0:a? -map 0:s? -map 0:t?';
    // MKV cannot hold mov_text; convert only those subtitle streams using output subtitle stream index.
    const subFix = streams
        .filter((s) => s.codec_type === 'subtitle')
        .map((s, outSubIdx) => (s.codec_name === 'mov_text' ? `-c:s:${outSubIdx} srt` : ''))
        .filter(Boolean)
        .join(' ');
    const tail = `${subFix} -max_muxing_queue_size 9999`.trim();

    // Remux only: HEVC in non-MKV container within cap.
    if (isHevc && !needScale) {
        response.preset = `<io> ${map} -c copy ${tail}`;
        response.infoLog += 'HEVC within cap, remuxing to MKV (no re-encode).\n';
        response.processFile = true;
        return response;
    }

    // Encode path: always 8-bit (main profile / nv12).
    const src10 = toNum(video.bits_per_raw_sample, 8) >= 10 || /10(le|be)/.test(video.pix_fmt || '');
    const is420 = /420/.test(video.pix_fmt || '');
    const hwDecode = is420 && (
        HW_DECODE_ANY_DEPTH.includes(video.codec_name)
        || (HW_DECODE_8BIT_ONLY.includes(video.codec_name) && !src10)
    );

    let pre;
    let vf = '';
    if (hwDecode) {
        // Full GPU path: decode -> scale_qsv -> encode (nv12 / 8-bit).
        pre = '-hwaccel qsv -hwaccel_output_format qsv';
        const opts = ['format=nv12'];
        if (needScale) opts.push(`w=${outW}`, `h=${outH}`);
        vf = `-vf scale_qsv=${opts.join(':')}`;
    } else {
        // Software decode (+ software scale) -> upload to QSV as nv12 -> encode.
        pre = '-init_hw_device qsv=hw -filter_hw_device hw';
        const f = [];
        if (needScale) f.push(`scale=${outW}:${outH}:flags=lanczos`);
        f.push('format=nv12', 'hwupload=extra_hw_frames=64');
        vf = `-vf ${f.join(',')}`;
    }

    const enc = `-c:v hevc_qsv -preset ${inputs.ffmpegPreset} -global_quality ${quality}`
        + ' -extbrc 1 -look_ahead 1 -look_ahead_depth 32 -refs 6'
        + ` -bf ${bframe} -b_strategy 1 -profile:v main -a53cc 0`;

    response.preset = `${pre} <io> ${map} ${vf} -c copy ${enc} ${tail}`.replace(/\s+/g, ' ');

    response.infoLog += `Decode: ${hwDecode ? 'hardware' : 'software'}; `
        + `${needScale ? `scale to ${outW}x${outH}` : 'no scale'}; `
        + `8-bit; CQ ${quality}\n`;
    response.processFile = true;
    return response;
};

module.exports.details = details;
module.exports.plugin = plugin;
