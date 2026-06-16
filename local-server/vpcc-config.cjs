const path = require('path');

const supersplatRoot = path.resolve(__dirname, '..');
const workspaceRoot = path.resolve(supersplatRoot, '..');
const vpccRoot = path.resolve(workspaceRoot, 'GS4-vpcc', 'mpeg-pcc-tmc2');
const test8bit3Root = path.join(workspaceRoot, 'Result', 'bartender_semitracked', 'test8bit3');
const actualTmc2Root = path.join(workspaceRoot, 'tmc2-8bit', 'mpeg-pcc-tmc2');

const config = {
    host: process.env.VPCC_SERVER_HOST || '127.0.0.1',
    port: Number(process.env.VPCC_SERVER_PORT || 3001),
    publicOrigin: process.env.VPCC_PUBLIC_ORIGIN || null,
    maxUploadBytes: Number(process.env.VPCC_MAX_UPLOAD_BYTES || 1024 * 1024 * 1024),
    jobsDir: process.env.VPCC_JOBS_DIR || path.join(supersplatRoot, '.vpcc-jobs'),
    gs4StaticGof0Path: process.env.GS4_STATIC_GOF0_PATH ||
        path.join(workspaceRoot, 'Result', 'bartender_semitracked', 'test8bit3', 'reconstruct_from_maps_capi_slab_bytes', 'frame_0000.reconstructed.bin'),
    gs4Live: {
        sequencePath: process.env.GS4_LIVE_SEQUENCE_PATH ||
            path.join(test8bit3Root, 'sequence.bin'),
        referencePath: process.env.GS4_LIVE_REFERENCE_PATH ||
            path.join(test8bit3Root, 'frame_0000.verify.8bitdecoder.decoded.bin'),
        geometryGof0Path: process.env.GS4_LIVE_GEOMETRY_GOF0_PATH ||
            path.join(test8bit3Root, 'extracted_validate', 'segments', 'geometry_gof_0.hevc'),
        packed0Gof0Path: process.env.GS4_LIVE_PACKED0_GOF0_PATH ||
            path.join(test8bit3Root, 'extracted_validate', 'segments', 'packed_0_gof_0.hevc'),
        packed1Gof0Path: process.env.GS4_LIVE_PACKED1_GOF0_PATH ||
            path.join(test8bit3Root, 'extracted_validate', 'segments', 'packed_1_gof_0.hevc'),
        wasmJsPath: process.env.GS4_WASM_JS_PATH ||
            path.join(actualTmc2Root, 'bin', 'gs4-reconstruction-wasm.js'),
        wasmWasmPath: process.env.GS4_WASM_WASM_PATH ||
            path.join(actualTmc2Root, 'bin', 'gs4-reconstruction-wasm.wasm')
    },
    successfulJobRetentionMs: Number(process.env.VPCC_JOB_RETENTION_MS || 10 * 60 * 1000),
    decoderPath: process.env.VPCC_DECODER_PATH || path.join(vpccRoot, 'bin', 'Release', 'PccAppDecoder.exe'),
    decoderWorkingDirectory: process.env.VPCC_DECODER_CWD || path.join(vpccRoot, 'bin', 'Release'),
    supportedExtensions: new Set(['.bin', '.v3c'])
};

module.exports = {
    config
};
