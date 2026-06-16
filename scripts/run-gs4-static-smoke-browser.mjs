import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const supersplatRoot = path.resolve(import.meta.dirname, '..');
const workspaceRoot = path.resolve(supersplatRoot, '..');
const distDir = path.join(supersplatRoot, 'dist');
const artifactDir = path.join(workspaceRoot, 'webcodecs_test', 'artifacts');
const fixturePath = process.env.GS4_STATIC_GOF0_PATH ||
    path.join(workspaceRoot, 'Result', 'bartender_semitracked', 'test8bit3', 'reconstruct_from_maps_capi_slab_bytes', 'frame_0000.reconstructed.bin');

const jsonArtifactPath = path.join(artifactDir, 'supersplat_gs4_static_gof0_local_browser.json');
const screenshotArtifactPath = path.join(artifactDir, 'supersplat_gs4_static_gof0_local_browser.png');
const diagnosticsArtifactPath = path.join(artifactDir, 'supersplat_gs4_static_browser_diagnostics.json');

const appPort = Number(process.env.GS4_STATIC_APP_PORT || 3100);
const apiPort = Number(process.env.GS4_STATIC_API_PORT || 3101);
const healthPort = Number(process.env.GS4_STATIC_HEALTH_PORT || 3102);
const diagnosticTimeoutMs = Number(process.env.GS4_BROWSER_DIAGNOSTIC_TIMEOUT_MS || 10000);

const commonBrowserArgs = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-component-update',
    '--disable-features=Translate,OptimizationHints,MediaRouter',
    '--remote-debugging-port=0'
];

const launchModes = [
    {
        name: 'default headless',
        args: ['--headless=new']
    },
    {
        name: 'headless new disabled GPU',
        args: ['--headless=new', '--disable-gpu']
    },
    {
        name: 'SwiftShader',
        args: ['--headless=new', '--use-gl=swiftshader', '--enable-unsafe-swiftshader']
    },
    {
        name: 'software rendering',
        args: ['--headless=new', '--disable-gpu', '--disable-software-rasterizer=false']
    },
    {
        name: 'in-process GPU',
        args: ['--headless=new', '--in-process-gpu']
    }
];

const contentTypes = new Map([
    ['.html', 'text/html; charset=utf-8'],
    ['.js', 'text/javascript; charset=utf-8'],
    ['.css', 'text/css; charset=utf-8'],
    ['.json', 'application/json; charset=utf-8'],
    ['.wasm', 'application/wasm'],
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.svg', 'image/svg+xml'],
    ['.ico', 'image/x-icon'],
    ['.woff2', 'font/woff2']
]);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const firstLines = (text, maxLines = 12) => text.split(/\r?\n/).filter(Boolean).slice(0, maxLines);

const parseArgs = () => {
    const options = {
        browser: null,
        browserExecutable: null,
        diagnostics: false
    };

    for (const arg of process.argv.slice(2)) {
        if (arg === '--browser-diagnostics') {
            options.diagnostics = true;
        } else if (arg.startsWith('--browser=')) {
            options.browser = arg.slice('--browser='.length);
        } else if (arg.startsWith('--browser-executable=')) {
            options.browserExecutable = arg.slice('--browser-executable='.length);
        }
    }

    return options;
};

const makeUserDataDir = (name) => {
    const dir = path.join(os.tmpdir(), `${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
};

const sendJson = (response, statusCode, payload) => {
    response.writeHead(statusCode, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Cache-Control': 'no-store',
        'Content-Type': 'application/json; charset=utf-8'
    });
    response.end(JSON.stringify(payload));
};

const readBody = (request) => new Promise((resolve, reject) => {
    let body = '';
    request.on('data', (chunk) => {
        body += chunk.toString();
    });
    request.on('end', () => resolve(body));
    request.on('error', reject);
});

const listen = (server, port, host = '127.0.0.1') => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
});

const closeServer = async (server) => {
    if (!server) return;
    await new Promise((resolve) => server.close(resolve));
};

const discoverBrowserCandidates = async (options = {}) => {
    const candidates = [];

    if (options.browserExecutable) {
        candidates.push({
            id: 'browser-executable',
            label: 'Explicit browser executable',
            executablePath: options.browserExecutable,
            source: '--browser-executable'
        });
    }

    try {
        const playwright = await import('playwright');
        candidates.push({
            id: 'playwright-chromium',
            label: 'Playwright Chromium',
            executablePath: playwright.chromium?.executablePath?.(),
            source: 'playwright.chromium.executablePath()'
        });
    } catch {
        candidates.push({
            id: 'playwright-chromium',
            label: 'Playwright Chromium',
            executablePath: null,
            source: 'playwright not installed'
        });
    }

    try {
        const puppeteer = await import('puppeteer');
        candidates.push({
            id: 'puppeteer-chromium',
            label: 'Puppeteer Chromium',
            executablePath: puppeteer.default?.executablePath?.() || puppeteer.executablePath?.(),
            source: 'puppeteer.executablePath()'
        });
    } catch {
        candidates.push({
            id: 'puppeteer-chromium',
            label: 'Puppeteer Chromium',
            executablePath: null,
            source: 'puppeteer not installed'
        });
    }

    candidates.push(
        {
            id: 'system-chrome',
            label: 'System Chrome',
            executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            source: 'fixed path'
        },
        {
            id: 'system-edge',
            label: 'System Edge',
            executablePath: process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
            source: 'fixed path'
        },
        {
            id: 'system-edge-program-files',
            label: 'System Edge',
            executablePath: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
            source: 'fixed path'
        }
    );

    const seen = new Set();
    const uniqueCandidates = candidates
        .filter((candidate) => {
            const key = candidate.executablePath || candidate.id;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        })
        .map((candidate) => ({
            ...candidate,
            found: !!candidate.executablePath && fs.existsSync(candidate.executablePath)
        }));

    if (options.browserExecutable) {
        return uniqueCandidates.filter((candidate) => candidate.id === 'browser-executable');
    }

    if (options.browser) {
        return uniqueCandidates.filter((candidate) => candidate.id === options.browser);
    }

    return uniqueCandidates;
};

const startHealthServer = () => {
    const state = {
        requestObserved: false,
        requestUrls: [],
        hosts: []
    };
    const server = http.createServer((request, response) => {
        state.requestObserved = true;
        state.requestUrls.push(request.url || '');
        state.hosts.push(request.headers.host || '');
        response.writeHead(200, {
            'Cache-Control': 'no-store',
            'Content-Type': 'text/html; charset=utf-8'
        });
        response.end('<!doctype html><title>gs4-smoke-health</title><body>GS4_SMOKE_HEALTH_OK</body>');
    });
    return { server, state };
};

const startAppServer = () => http.createServer((request, response) => {
    const requestUrl = new URL(request.url || '/', `http://127.0.0.1:${appPort}`);
    let pathname = decodeURIComponent(requestUrl.pathname);
    if (pathname === '/') pathname = '/index.html';

    const resolvedPath = path.resolve(distDir, `.${pathname}`);
    if (!resolvedPath.startsWith(path.resolve(distDir))) {
        response.writeHead(403);
        response.end('Forbidden');
        return;
    }

    const filePath = fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()
        ? resolvedPath
        : path.join(distDir, 'index.html');
    const contentType = contentTypes.get(path.extname(filePath).toLowerCase()) || 'application/octet-stream';
    response.writeHead(200, {
        'Cache-Control': 'no-store',
        'Content-Type': contentType
    });
    fs.createReadStream(filePath).pipe(response);
});

const startApiServer = (onReport) => http.createServer(async (request, response) => {
    try {
        const requestUrl = new URL(request.url || '/', `http://127.0.0.1:${apiPort}`);
        if (request.method === 'OPTIONS') {
            response.writeHead(204, {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type'
            });
            response.end();
            return;
        }

        if (request.method === 'GET' && requestUrl.pathname === '/api/vpcc/health') {
            sendJson(response, 200, {
                ok: true,
                gs4StaticGof0Path: fixturePath,
                gs4StaticGof0Exists: fs.existsSync(fixturePath)
            });
            return;
        }

        if (request.method === 'GET' && requestUrl.pathname === '/api/vpcc/gs4-static-gof0') {
            if (!fs.existsSync(fixturePath)) {
                sendJson(response, 404, {
                    error: `GS4 GOF0 fixture not found at '${fixturePath}'`
                });
                return;
            }
            const stat = fs.statSync(fixturePath);
            response.writeHead(200, {
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-store',
                'Content-Type': 'application/octet-stream',
                'Content-Length': stat.size
            });
            fs.createReadStream(fixturePath).pipe(response);
            return;
        }

        if (request.method === 'POST' && requestUrl.pathname === '/api/vpcc/gs4-static-report') {
            const report = JSON.parse(await readBody(request));
            onReport(report);
            sendJson(response, 200, { ok: true });
            return;
        }

        sendJson(response, 404, { error: 'Not found' });
    } catch (error) {
        sendJson(response, 500, { error: error.message || String(error) });
    }
});

const runBrowser = async (executablePath, args, timeoutMs) => {
    const stdout = [];
    const stderr = [];
    let launched = false;
    let launchError = null;

    let child;
    try {
        child = spawn(executablePath, args, {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        launched = true;
    } catch (error) {
        launchError = error.message || String(error);
    }

    if (!child) {
        return {
            launched,
            launchError,
            exit: null,
            stdout: '',
            stderr: ''
        };
    }

    child.stdout.on('data', (chunk) => stdout.push(chunk.toString()));
    child.stderr.on('data', (chunk) => stderr.push(chunk.toString()));

    const exit = await Promise.race([
        new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, timedOut: false }))),
        delay(timeoutMs).then(() => ({ code: null, signal: null, timedOut: true }))
    ]);

    if (exit.timedOut) child.kill();

    return {
        launched,
        launchError,
        exit,
        stdout: stdout.join(''),
        stderr: stderr.join('')
    };
};

const makeTempFileTarget = () => {
    const filePath = path.join(os.tmpdir(), `gs4-static-browser-diagnostic-${Date.now()}.html`);
    fs.writeFileSync(filePath, '<!doctype html><title>gs4-smoke-file</title><body>GS4_SMOKE_FILE_OK</body>');
    return {
        filePath,
        url: pathToFileURL(filePath).href
    };
};

const targetDefinitions = () => {
    const file = makeTempFileTarget();
    return [
        {
            id: 'about-blank',
            label: 'about:blank',
            url: 'about:blank',
            expectedStdout: '',
            server: false
        },
        {
            id: 'data-url',
            label: 'data:text/html',
            url: 'data:text/html,%3Chtml%3E%3Cbody%3EGS4_SMOKE_DATA_OK%3C/body%3E%3C/html%3E',
            expectedStdout: 'GS4_SMOKE_DATA_OK',
            server: false
        },
        {
            id: 'file-url',
            label: 'file:// minimal temporary HTML',
            url: file.url,
            expectedStdout: 'GS4_SMOKE_FILE_OK',
            server: false,
            cleanupPath: file.filePath
        },
        {
            id: 'http-127',
            label: `http://127.0.0.1:${healthPort}/health`,
            url: `http://127.0.0.1:${healthPort}/health`,
            expectedStdout: 'GS4_SMOKE_HEALTH_OK',
            server: true,
            serverHost: '127.0.0.1'
        },
        {
            id: 'http-localhost',
            label: `http://localhost:${healthPort}/health`,
            url: `http://localhost:${healthPort}/health`,
            expectedStdout: 'GS4_SMOKE_HEALTH_OK',
            server: true,
            serverHost: '127.0.0.1'
        }
    ];
};

const runDiagnosticTarget = async (candidate, mode, target) => {
    let server = null;
    let serverState = null;
    if (target.server) {
        const health = startHealthServer();
        server = health.server;
        serverState = health.state;
        await listen(server, healthPort, target.serverHost);
    }

    const args = [
        ...mode.args,
        ...commonBrowserArgs,
        `--user-data-dir=${makeUserDataDir('gs4-static-browser-diagnostic')}`,
        '--dump-dom',
        target.url
    ];

    try {
        const result = await runBrowser(candidate.executablePath, args, diagnosticTimeoutMs);
        const navigationSucceeded = target.id === 'about-blank'
            ? result.launched && result.exit?.code === 0
            : result.exit?.code === 0 && result.stdout.includes(target.expectedStdout);

        return {
            browserId: candidate.id,
            browserLabel: candidate.label,
            browserExecutable: candidate.executablePath,
            launchMode: mode.name,
            target: target.label,
            url: target.url,
            args,
            launchSucceeded: result.launched && !result.launchError,
            navigationSucceeded,
            serverObservedRequest: !!serverState?.requestObserved,
            serverRequestUrls: serverState?.requestUrls || [],
            serverHosts: serverState?.hosts || [],
            exit: result.exit,
            launchError: result.launchError,
            stdoutFirstLines: firstLines(result.stdout, 5),
            stderrFirstLines: firstLines(result.stderr),
            timeoutPoint: result.exit?.timedOut ? 'browser process did not exit before timeout' : null,
            pageError: navigationSucceeded ? null : 'Expected marker was not observed in browser stdout'
        };
    } finally {
        await closeServer(server);
        if (target.cleanupPath && fs.existsSync(target.cleanupPath)) {
            fs.rmSync(target.cleanupPath, { force: true });
        }
    }
};

const makeSkippedAttempt = (candidate, mode, target, reason) => ({
    browserId: candidate.id,
    browserLabel: candidate.label,
    browserExecutable: candidate.executablePath,
    launchMode: mode.name,
    target: target.label,
    url: target.url,
    args: [],
    launchSucceeded: false,
    navigationSucceeded: false,
    serverObservedRequest: false,
    serverRequestUrls: [],
    serverHosts: [],
    exit: null,
    launchError: null,
    stdoutFirstLines: [],
    stderrFirstLines: [],
    timeoutPoint: null,
    pageError: reason,
    skipped: true
});

const runBrowserDiagnostics = async (options = {}) => {
    fs.mkdirSync(artifactDir, { recursive: true });
    const candidates = await discoverBrowserCandidates(options);
    const artifact = {
        ok: false,
        mode: 'browser-diagnostics',
        startedAt: new Date().toISOString(),
        requestedBrowser: options.browser || null,
        requestedBrowserExecutable: options.browserExecutable || null,
        candidates,
        attempts: [],
        firstDataUrlSuccess: null,
        firstFileUrlSuccess: null,
        first127HealthSuccess: null,
        firstLocalhostHealthSuccess: null,
        selectedCandidate: null,
        selectedLaunchMode: null,
        firstFailurePoint: null
    };

    const foundCandidates = candidates.filter((candidate) => candidate.found);
    if (foundCandidates.length === 0) {
        artifact.firstFailurePoint = 'No browser candidates were found.';
        fs.writeFileSync(diagnosticsArtifactPath, JSON.stringify(artifact, null, 2));
        process.exitCode = 1;
        return artifact;
    }

    for (const candidate of foundCandidates) {
        for (const mode of launchModes) {
            const targets = targetDefinitions();
            for (let targetIndex = 0; targetIndex < targets.length; targetIndex++) {
                const target = targets[targetIndex];
                const attempt = await runDiagnosticTarget(candidate, mode, target);
                artifact.attempts.push(attempt);

                if (attempt.target === 'data:text/html' && attempt.navigationSucceeded && !artifact.firstDataUrlSuccess) {
                    artifact.firstDataUrlSuccess = attempt;
                }
                if (attempt.target === 'file:// minimal temporary HTML' && attempt.navigationSucceeded && !artifact.firstFileUrlSuccess) {
                    artifact.firstFileUrlSuccess = attempt;
                }
                if (attempt.target.startsWith('http://127.0.0.1') && attempt.navigationSucceeded && !artifact.first127HealthSuccess) {
                    artifact.first127HealthSuccess = attempt;
                }
                if (attempt.target.startsWith('http://localhost') && attempt.navigationSucceeded && !artifact.firstLocalhostHealthSuccess) {
                    artifact.firstLocalhostHealthSuccess = attempt;
                }

                fs.writeFileSync(diagnosticsArtifactPath, JSON.stringify(artifact, null, 2));

                if (target.id === 'about-blank' && !attempt.navigationSucceeded) {
                    const reason = 'Skipped because about:blank did not load for this browser/mode.';
                    for (const skippedTarget of targets.slice(targetIndex + 1)) {
                        artifact.attempts.push(makeSkippedAttempt(candidate, mode, skippedTarget, reason));
                    }
                    fs.writeFileSync(diagnosticsArtifactPath, JSON.stringify(artifact, null, 2));
                    break;
                }
            }

            const healthSuccess = artifact.attempts.find((attempt) =>
                attempt.browserId === candidate.id &&
                attempt.launchMode === mode.name &&
                attempt.target.startsWith('http://127.0.0.1') &&
                attempt.navigationSucceeded
            );
            if (healthSuccess) {
                artifact.selectedCandidate = candidate;
                artifact.selectedLaunchMode = mode;
                artifact.ok = true;
                fs.writeFileSync(diagnosticsArtifactPath, JSON.stringify(artifact, null, 2));
                return artifact;
            }
        }
    }

    if (artifact.firstDataUrlSuccess || artifact.firstFileUrlSuccess) {
        artifact.firstFailurePoint = 'A browser can load data/file URLs, but no candidate reached the localhost health page.';
    } else {
        artifact.firstFailurePoint = 'No browser candidate loaded data/file URLs or localhost health.';
    }

    fs.writeFileSync(diagnosticsArtifactPath, JSON.stringify(artifact, null, 2));
    process.exitCode = 1;
    return artifact;
};

const runFullSmoke = async (candidate, mode) => {
    let smokeReport = null;
    let resolveReport;
    const reportPromise = new Promise((resolve) => {
        resolveReport = resolve;
    });

    const appServer = startAppServer();
    const apiServer = startApiServer((report) => {
        smokeReport = report;
        resolveReport(report);
    });
    await listen(appServer, appPort, '127.0.0.1');
    await listen(apiServer, apiPort, '127.0.0.1');

    const sourceUrl = `http://127.0.0.1:${apiPort}/api/vpcc/gs4-static-gof0`;
    const reportUrl = `http://127.0.0.1:${apiPort}/api/vpcc/gs4-static-report`;
    const smokeUrl = `http://127.0.0.1:${appPort}/?gs4StaticSmoke=1&gs4ShMode=channel-major&gs4Url=${encodeURIComponent(sourceUrl)}&gs4ReportUrl=${encodeURIComponent(reportUrl)}`;
    const args = [
        ...mode.args,
        ...commonBrowserArgs,
        `--user-data-dir=${makeUserDataDir('gs4-static-smoke-full')}`,
        '--window-size=1280,720',
        `--screenshot=${screenshotArtifactPath}`,
        '--timeout=300000',
        smokeUrl
    ];

    try {
        const browserPromise = runBrowser(candidate.executablePath, args, 330000);
        const reportOrTimeout = await Promise.race([
            reportPromise,
            delay(320000).then(() => ({ timeout: true }))
        ]);
        const browserResult = await browserPromise;
        const screenshotExists = fs.existsSync(screenshotArtifactPath);
        const screenshotBytes = screenshotExists ? fs.statSync(screenshotArtifactPath).size : 0;
        const ok = !!smokeReport?.ok && screenshotExists && screenshotBytes > 0;

        return {
            ok,
            browserId: candidate.id,
            browserLabel: candidate.label,
            browserExecutable: candidate.executablePath,
            launchMode: mode.name,
            args,
            smokeUrl,
            report: smokeReport || reportOrTimeout,
            browserExit: browserResult.exit,
            screenshotPath: screenshotExists ? screenshotArtifactPath : null,
            screenshotBytes,
            stderrFirstLines: firstLines(browserResult.stderr),
            stdoutFirstLines: firstLines(browserResult.stdout, 5)
        };
    } finally {
        await closeServer(appServer);
        await closeServer(apiServer);
    }
};

const runMain = async () => {
    fs.mkdirSync(artifactDir, { recursive: true });

    const options = parseArgs();
    const diagnostics = await runBrowserDiagnostics(options);
    const artifact = {
        ok: false,
        startedAt: new Date().toISOString(),
        fixturePath,
        fixtureExists: fs.existsSync(fixturePath),
        fixtureBytes: fs.existsSync(fixturePath) ? fs.statSync(fixturePath).size : 0,
        diagnosticsArtifactPath,
        selectedCandidate: diagnostics.selectedCandidate,
        selectedLaunchMode: diagnostics.selectedLaunchMode,
        smoke: null,
        firstFailurePoint: null
    };

    if (!fs.existsSync(distDir)) {
        artifact.firstFailurePoint = `SuperSplat dist directory not found at '${distDir}'. Run npm.cmd run build first.`;
        fs.writeFileSync(jsonArtifactPath, JSON.stringify(artifact, null, 2));
        process.exitCode = 1;
        return;
    }

    if (!artifact.fixtureExists) {
        artifact.firstFailurePoint = `GOF0 fixture not found at '${fixturePath}'`;
        fs.writeFileSync(jsonArtifactPath, JSON.stringify(artifact, null, 2));
        process.exitCode = 1;
        return;
    }

    if (!diagnostics.selectedCandidate || !diagnostics.selectedLaunchMode) {
        artifact.firstFailurePoint = diagnostics.firstFailurePoint || 'No browser candidate reached the minimal localhost health page.';
        fs.writeFileSync(jsonArtifactPath, JSON.stringify(artifact, null, 2));
        process.exitCode = 1;
        return;
    }

    artifact.smoke = await runFullSmoke(diagnostics.selectedCandidate, diagnostics.selectedLaunchMode);
    artifact.ok = !!artifact.smoke.ok;
    if (!artifact.ok) {
        artifact.firstFailurePoint = 'GOF0 static smoke page did not produce a successful render report and screenshot.';
    }

    fs.writeFileSync(jsonArtifactPath, JSON.stringify(artifact, null, 2));
    process.exitCode = artifact.ok ? 0 : 1;
};

const options = parseArgs();

if (options.diagnostics) {
    runBrowserDiagnostics(options).catch((error) => {
        fs.mkdirSync(artifactDir, { recursive: true });
        fs.writeFileSync(diagnosticsArtifactPath, JSON.stringify({
            ok: false,
            mode: 'browser-diagnostics',
            firstFailurePoint: error.message || String(error),
            stack: error.stack
        }, null, 2));
        console.error(error);
        process.exitCode = 1;
    });
} else {
    runMain().catch((error) => {
        fs.mkdirSync(artifactDir, { recursive: true });
        fs.writeFileSync(jsonArtifactPath, JSON.stringify({
            ok: false,
            firstFailurePoint: error.message || String(error),
            stack: error.stack
        }, null, 2));
        console.error(error);
        process.exitCode = 1;
    });
}
