/**
 * Tdarr classic plugin: Intel QSV -> MKV + 8-bit HEVC, capped at maxWidth x maxHeight.
 *
 * Rules:
 *  - already HEVC (any resolution/container) -> skipped
 *  - video bitrate already <= minKbps         -> skipped (re-encode would only grow it)
 *  - anything else                             -> 8-bit QSV HEVC encode into MKV (downscaled to fit maxWidth x maxHeight)
 *  - rate control: bitrate-targeted VBR derived from the source bitrate (bitrateRatio > 0),
 *    or fixed-quality ICQ (bitrateRatio = 0 or source bitrate unknown)
 *  - audio, subtitles, attachments are always stream-copied
 *    (only mov_text subs are converted to srt, since MKV cannot hold them)
 */
const details = () => ({
    id: 'Tdarr_Plugin_local_QSV_HEVC_MKV_720p',
    Stage: 'Pre-processing',
    Name: 'Intel QSV: MKV + 8-bit HEVC + max 720p (Skip HEVC)',
    Type: 'Video',
    Operation: 'Transcode',
    Description: 'Skips files already encoded in HEVC. Converts non-HEVC video to MKV/8-bit HEVC with Intel QSV, '
        + 'downscales to fit 1280x720, targets a bitrate derived from the source so output cannot balloon, '
        + 'and copies audio/subs.\n\n',
    Version: '2.04',
    Tags: 'pre-processing,ffmpeg,video only,h265,intel qsv,configurable',

    Inputs: [
        {
            name: 'bitrateRatio',
            type: 'number',
            defaultValue: 0.6,
            inputUI: { type: 'text' },
            tooltip: 'Target video bitrate = source bitrate x codec efficiency x (pixel ratio)^0.75 x this. '
                + '0 = ignore and use ICQ globalQuality instead. Lower = smaller files.',
        },
        {
            name: 'minKbps',
            type: 'number',
            defaultValue: 400,
            inputUI: { type: 'text' },
            tooltip: 'Skip files whose video bitrate is already at/below this (kbps). Also the floor for the computed target.',
        },
        {
            name: 'globalQuality',
            type: 'number',
            defaultValue: 23,
            inputUI: { type: 'text' },
            tooltip: 'ICQ quality (1-51, higher = smaller). Only used when bitrateRatio is 0 or the source bitrate is unknown. Default 23.',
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

/** Rough bitrate HEVC needs for equal quality, relative to the source codec. */
const CODEC_EFFICIENCY = {
    h264: 0.6, mpeg2video: 0.35, mpeg4: 0.45, vc1: 0.55, vp9: 0.9, av1: 1.0,
};

/**
 * Best-effort video bitrate in bps.
 * Order: stream tag -> container total minus known audio -> 0 (unknown).
 */
const videoBitrate = (file, streams, video) => {
    const streamBr = toNum(video.bit_rate, 0);
    if (streamBr > 0) return streamBr;
    const fmt = (file.ffProbeData && file.ffProbeData.format) || {};
    const total = toNum(fmt.bit_rate, 0) || toNum(file.bit_rate, 0);
    if (total <= 0) return 0;
    const audio = streams
        .filter((s) => s.codec_type === 'audio')
        .reduce((sum, s) => sum + toNum(s.bit_rate, 0), 0);
    return Math.max(total - audio, total * 0.7);
};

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
    const bitrateRatio = toNum(inputs.bitrateRatio, 0.6);
    const minKbps = toNum(inputs.minKbps, 400);

    const codec = String(video.codec_name).toLowerCase();
    const w = toNum(video.width, 0);
    const h = toNum(video.height, 0);

    response.infoLog += `Source: ${video.codec_name} ${w}x${h}, container ${file.container}\n`;

    // Skip all HEVC files regardless of resolution or container.
    if (codec === 'hevc') {
        response.infoLog += 'Already HEVC, skipping.\n';
        return response;
    }

    const ratio = w > 0 && h > 0 ? Math.min(maxW / w, maxH / h) : 1;
    const needScale = ratio < 1;
    const outW = needScale ? even(w * ratio) : w;
    const outH = needScale ? even(h * ratio) : h;

    // Shared mapping: first real video, all audio/subs/attachments; drops data streams & cover-art video.
    const map = '-map 0:V:0 -map 0:a? -map 0:s? -map 0:t?';
    // MKV cannot hold mov_text; convert only those subtitle streams using output subtitle stream index.
    const subFix = streams
        .filter((s) => s.codec_type === 'subtitle')
        .map((s, outSubIdx) => (s.codec_name === 'mov_text' ? `-c:s:${outSubIdx} srt` : ''))
        .filter(Boolean)
        .join(' ');
    const tail = `${subFix} -max_muxing_queue_size 9999`.trim();

    // Encode path: always 8-bit (main profile / nv12).
    const src10 = toNum(video.bits_per_raw_sample, 8) >= 10 || /10(le|be)/.test(video.pix_fmt || '');
    const is420 = /420/.test(video.pix_fmt || '');
    const hwDecode = is420 && (
        HW_DECODE_ANY_DEPTH.includes(codec)
        || (HW_DECODE_8BIT_ONLY.includes(codec) && !src10)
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

    // Rate control: source-derived VBR target when possible, else fixed-quality ICQ.
    const srcBr = videoBitrate(file, streams, video);
    let rate;
    let rateLog;
    if (bitrateRatio > 0 && srcBr > 0) {
        if (srcBr / 1000 <= minKbps) {
            response.infoLog += `Source video ~${Math.round(srcBr / 1000)} kbps <= ${minKbps} kbps, skipping.\n`;
            return response;
        }
        const eff = CODEC_EFFICIENCY[codec] || 0.6;
        const pixelRatio = w > 0 && h > 0 ? (outW * outH) / (w * h) : 1;
        const targetK = Math.max(
            minKbps,
            Math.round((srcBr * eff * Math.pow(pixelRatio, 0.75) * bitrateRatio) / 1000),
        );
        rate = `-b:v ${targetK}k -maxrate ${Math.round(targetK * 1.5)}k -bufsize ${targetK * 3}k`;
        rateLog = `VBR target ${targetK} kbps (source ~${Math.round(srcBr / 1000)} kbps)`;
    } else {
        rate = `-global_quality ${quality}`;
        rateLog = `ICQ ${quality}${bitrateRatio > 0 ? ' (source bitrate unknown)' : ''}`;
    }

    const enc = `-c:v hevc_qsv -preset ${inputs.ffmpegPreset} ${rate}`
        + ' -extbrc 1 -look_ahead 1 -look_ahead_depth 32 -refs 6'
        + ` -bf ${bframe} -b_strategy 1 -profile:v main -a53cc 0`;

    response.preset = `${pre} <io> ${map} ${vf} -c copy ${enc} ${tail}`.replace(/\s+/g, ' ');

    response.infoLog += `Decode: ${hwDecode ? 'hardware' : 'software'}; `
        + `${needScale ? `scale to ${outW}x${outH}` : 'no scale'}; `
        + `8-bit; ${rateLog}\n`;
    response.processFile = true;
    return response;
};

module.exports.details = details;
module.exports.plugin = plugin;
