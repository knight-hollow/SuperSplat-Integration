import { Button, Container, Label } from '@playcanvas/pcui';

import { ElementType } from '../element';
import { Events } from '../events';
import { importFileFromUrl, type UrlImportProgress } from '../url-import';
import {
    findGs4DemoVariant,
    gs4DemoSequences,
    isGs4DemoEnabled,
    resolveGs4DemoAssetUrl,
    type Gs4DemoSequence,
    type Gs4DemoVariant
} from '../vpcc/gs4-demo-config';
import { codecCandidates } from '../vpcc/gs4-live-smoke';

// Public GS4 / V-PCC demo selector.
//
// The panel only resolves an HTTP URL for the selected bitstream and hands it to
// `importFileFromUrl`, which is the same URL -> File -> `import` path the
// file-handler test hook uses. Parsing, WebCodecs decoding, reconstruction,
// GSplatData construction, timeline handling and disposal all stay inside the
// existing GS4 implementation.

type DemoStage =
    | 'idle'
    | 'checking'
    | 'connecting'
    | 'downloading'
    | 'parsing'
    | 'reconstructing'
    | 'ready'
    | 'cancelled'
    | 'error';

type DemoStatus = {
    stage: DemoStage;
    sequenceId: string | null;
    rate: string | null;
    receivedBytes: number;
    totalBytes: number | null;
    frameCount: number | null;
    error: string | null;
};

const megabytes = (bytes: number): string => {
    const mb = bytes / (1024 * 1024);
    return `${mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
};

// Cheap pre-flight check so an unsupported browser is told before it downloads
// hundreds of megabytes. The real decode path re-probes with the actual stream
// dimensions, so a negative result here is a warning rather than a hard block.
const probeWebCodecsHevc = async () => {
    if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
        return { webCodecs: false, hevc: false, codec: null as string | null };
    }

    for (const codec of codecCandidates) {
        try {
            const support = await VideoDecoder.isConfigSupported({
                codec,
                codedWidth: 1024,
                codedHeight: 512
            });
            if (support.supported) {
                return { webCodecs: true, hevc: true, codec };
            }
        } catch (error) {
            console.warn('[GS4 demo] codec probe failed', codec, error);
        }
    }

    return { webCodecs: true, hevc: false, codec: null };
};

class Gs4DemoPanel extends Container {
    constructor(events: Events, args = {}) {
        args = {
            ...args,
            id: 'gs4-demo-root'
        };

        super(args);

        const enabled = isGs4DemoEnabled();

        const overlay = new Container({ id: 'gs4-demo-overlay' });
        const dialog = new Container({ id: 'gs4-demo-dialog' });
        const title = new Label({
            class: 'gs4-demo-title',
            text: 'GS4 / V-PCC Gaussian Splatting Web Demo'
        });
        const subtitle = new Label({
            class: 'gs4-demo-subtitle',
            text: 'Browser-side decoding and rendering with SuperSplat'
        });
        const notice = new Label({ class: 'gs4-demo-notice', hidden: true });
        const grid = new Container({ id: 'gs4-demo-grid' });

        const status = new Container({ id: 'gs4-demo-status', hidden: true });
        const stageLabel = new Label({ class: 'gs4-demo-stage', text: '' });
        const progressTrack = new Container({ class: 'gs4-demo-progress-track', hidden: true });
        const progressFill = new Container({ class: 'gs4-demo-progress-fill' });
        const detailLabel = new Label({ class: 'gs4-demo-detail', text: '' });
        const cancelButton = new Button({ class: 'gs4-demo-cancel', text: 'Cancel download', hidden: true });

        progressTrack.append(progressFill);
        status.append(stageLabel);
        status.append(progressTrack);
        status.append(detailLabel);
        status.append(cancelButton);

        const errorLabel = new Label({ class: 'gs4-demo-error', hidden: true });

        const footer = new Container({ id: 'gs4-demo-footer' });
        const footerHint = new Label({
            class: 'gs4-demo-hint',
            text: 'Sequences are decoded in the browser: V3C parsing and Gaussian reconstruction run in WebAssembly, HEVC video is decoded with WebCodecs. You can also drag and drop your own PLY or .bin file.'
        });
        const closeButton = new Button({ class: 'gs4-demo-close', text: 'Close' });
        footer.append(footerHint);
        footer.append(closeButton);

        dialog.append(title);
        dialog.append(subtitle);
        dialog.append(notice);
        dialog.append(grid);
        dialog.append(status);
        dialog.append(errorLabel);
        dialog.append(footer);
        overlay.append(dialog);

        // compact badge shown once a demo sequence is rendering
        const badge = new Container({ id: 'gs4-demo-badge', hidden: true });
        const badgeSequence = new Label({ class: 'gs4-demo-badge-line', text: '' });
        const badgeRate = new Label({ class: 'gs4-demo-badge-line', text: '' });
        const badgeFrames = new Label({ class: 'gs4-demo-badge-line', text: '' });
        const ratingRow = new Container({ class: 'gs4-demo-rating' });
        const ratingLabel = new Label({ class: 'gs4-demo-rating-label', text: 'Visual quality' });
        ratingRow.append(ratingLabel);
        const badgeButtons = new Container({ class: 'gs4-demo-badge-buttons' });
        const changeButton = new Button({ class: 'gs4-demo-badge-button', text: 'Change sequence' });
        const timelineButton = new Button({ class: 'gs4-demo-badge-button', text: 'Timeline' });
        badgeButtons.append(changeButton);
        badgeButtons.append(timelineButton);
        badge.append(badgeSequence);
        badge.append(badgeRate);
        badge.append(badgeFrames);
        badge.append(ratingRow);
        badge.append(badgeButtons);

        this.append(overlay);
        this.append(badge);

        // ratings are frontend-only state for subjective A/B comparison
        const ratings = new Map<string, number>();
        const ratingButtons: Button[] = [];
        let activeKey: string | null = null;

        const refreshRating = () => {
            const value = activeKey ? ratings.get(activeKey) ?? 0 : 0;
            ratingButtons.forEach((button, index) => {
                button.dom.classList[index < value ? 'add' : 'remove']('selected');
            });
        };

        const createRatingButton = (score: number) => {
            const button = new Button({ class: 'gs4-demo-rating-button', text: String(score) });
            button.on('click', () => {
                if (!activeKey) return;
                ratings.set(activeKey, ratings.get(activeKey) === score ? 0 : score);
                refreshRating();
            });
            ratingButtons.push(button);
            ratingRow.append(button);
        };

        for (let score = 1; score <= 5; score++) {
            createRatingButton(score);
        }

        const variantButtons: Button[] = [];

        const state: DemoStatus = {
            stage: 'idle',
            sequenceId: null,
            rate: null,
            receivedBytes: 0,
            totalBytes: null,
            frameCount: null,
            error: null
        };

        let controller: AbortController | null = null;
        let busy = false;

        const setStage = (stage: DemoStage, text: string, detail = '') => {
            state.stage = stage;
            status.hidden = false;
            stageLabel.text = text;
            detailLabel.text = detail;
        };

        const setProgress = (received: number, total: number | null) => {
            state.receivedBytes = received;
            state.totalBytes = total;
            if (total) {
                progressTrack.hidden = false;
                progressFill.dom.style.width = `${Math.min(100, (received / total) * 100).toFixed(1)}%`;
                detailLabel.text = `Downloaded ${megabytes(received)} / ${megabytes(total)}`;
            } else {
                // no usable Content-Length: report transferred bytes without a percentage
                progressTrack.hidden = true;
                detailLabel.text = `Downloaded ${megabytes(received)}`;
            }
        };

        const setBusy = (value: boolean) => {
            busy = value;
            variantButtons.forEach((button) => {
                button.enabled = !value;
            });
            cancelButton.hidden = !value;
        };

        const showError = (stage: DemoStage, error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            state.stage = 'error';
            state.error = `${stage}: ${message}`;
            errorLabel.hidden = false;
            errorLabel.text = 'Failed to load this GS4/V-PCC sequence. See the browser console for diagnostic details.';
            stageLabel.text = `Failed while ${stage}`;
            detailLabel.text = message;
            progressTrack.hidden = true;
            console.error(`[GS4 demo] failed during ${stage}`, error);
        };

        const load = async (sequenceId: string, rate: string) => {
            if (busy) {
                return false;
            }

            const entry = findGs4DemoVariant(sequenceId, rate);
            if (!entry) {
                showError('idle', new Error(`Unknown demo variant '${sequenceId}' / '${rate}'`));
                return false;
            }

            const { sequence, variant } = entry;
            const url = resolveGs4DemoAssetUrl(variant);

            overlay.hidden = false;
            errorLabel.hidden = true;
            state.error = null;
            state.sequenceId = sequence.id;
            state.rate = variant.rate;
            state.frameCount = null;
            controller = new AbortController();
            setBusy(true);

            try {
                setStage('checking', 'Checking browser support...');
                const support = await probeWebCodecsHevc();
                if (!support.webCodecs) {
                    throw new Error('This browser has no WebCodecs VideoDecoder. Chrome is the validated browser for this demo.');
                }
                if (support.hevc) {
                    notice.hidden = true;
                } else {
                    notice.hidden = false;
                    notice.text = 'Warning: no HEVC configuration was reported as supported by this browser. Decoding may fail.';
                }

                setStage('connecting', 'Connecting...');
                console.log('[GS4 demo] loading', { sequence: sequence.name, rate: variant.rate, url });

                await importFileFromUrl(events, url, variant.filename, {
                    signal: controller.signal,
                    onProgress: (progress: UrlImportProgress) => {
                        if (progress.stage === 'downloading') {
                            if (state.stage !== 'downloading') {
                                setStage('downloading', 'Downloading bitstream...');
                            }
                            setProgress(progress.receivedBytes, progress.totalBytes);
                        } else if (progress.stage === 'importing') {
                            setStage('parsing', 'Parsing V-PCC stream...', 'Reading V3C units, atlas metadata and HEVC substreams');
                            progressTrack.hidden = true;
                            // past the point where aborting the download helps
                            cancelButton.hidden = true;
                        }
                    }
                });

                controller = null;

                if (!events.functions.has('gs4sequence.setFrameAsync')) {
                    throw new Error('The GS4 sequence controller was not installed for this bitstream');
                }

                setStage('reconstructing', 'Decoding frame 0 and reconstructing Gaussian splats...');
                const splat = await events.invoke('gs4sequence.setFrameAsync', 0);
                if (!splat) {
                    throw new Error('Frame 0 did not finish decoding or reconstructing');
                }

                state.frameCount = (events.invoke('gs4sequence.getFrameCount') as number) ?? null;
                setStage('ready', 'Ready', '');
                status.hidden = true;

                activeKey = `${sequence.id}:${variant.rate}`;
                badgeSequence.text = `Sequence: ${sequence.name}`;
                badgeRate.text = `Rate: ${variant.label}`;
                badgeFrames.text = state.frameCount !== null ? `Frames: ${state.frameCount}` : '';
                badgeFrames.hidden = state.frameCount === null;
                badge.hidden = false;
                refreshRating();
                overlay.hidden = true;
                return true;
            } catch (error) {
                if (error instanceof DOMException && error.name === 'AbortError') {
                    state.stage = 'cancelled';
                    setStage('cancelled', 'Download cancelled', '');
                    progressTrack.hidden = true;
                } else {
                    showError(state.stage, error);
                }
                return false;
            } finally {
                controller = null;
                setBusy(false);
            }
        };

        const createCard = (sequence: Gs4DemoSequence) => {
            const card = new Container({ class: 'gs4-demo-card' });
            const name = new Label({ class: 'gs4-demo-card-name', text: sequence.name });
            const description = new Label({ class: 'gs4-demo-card-description', text: sequence.description });
            const rates = new Container({ class: 'gs4-demo-card-rates' });

            sequence.variants.forEach((variant: Gs4DemoVariant) => {
                const button = new Button({
                    class: 'gs4-demo-variant',
                    text: `${variant.label}   ${megabytes(variant.approxBytes)}`
                });
                button.on('click', () => {
                    load(sequence.id, variant.rate);
                });
                variantButtons.push(button);
                rates.append(button);
            });

            card.append(name);
            card.append(description);
            card.append(rates);
            return card;
        };

        gs4DemoSequences.forEach((sequence) => {
            grid.append(createCard(sequence));
        });

        cancelButton.on('click', () => {
            controller?.abort();
        });

        closeButton.on('click', () => {
            overlay.hidden = true;
        });

        changeButton.on('click', () => {
            overlay.hidden = false;
        });

        timelineButton.on('click', () => {
            events.fire('timelinePanel.toggle');
        });

        // an import from any other source (drag-drop, file picker, ?load=) takes
        // over the viewer, so the selector must not stay in the way. Once a demo
        // sequence is active the user drives the selector explicitly, and the
        // controller adds a new splat on every frame switch.
        events.on('scene.elementAdded', (element: { type?: string }) => {
            if (!busy && activeKey === null && element?.type === ElementType.splat) {
                overlay.hidden = true;
            }
        });

        if (!enabled) {
            this.hidden = true;
        }

        // test/automation hook over the same production entry point
        (window as any).__gs4Demo = {
            load,
            open: () => {
                overlay.hidden = false;
            },
            close: () => {
                overlay.hidden = true;
            },
            status: () => ({ ...state, busy })
        };
    }
}

export { Gs4DemoPanel };
