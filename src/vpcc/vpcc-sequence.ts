import { GSplatData } from 'playcanvas';

import { AssetLoader } from '../asset-loader';
import { Events } from '../events';
import { Scene } from '../scene';
import { Splat } from '../splat';

const registerVpccSequenceEvents = (
    events: Events,
    scene: Scene,
    assetLoader: AssetLoader
) => {
    let frames: GSplatData[] = [];
    let sequenceFilename = 'vpcc-sequence';
    let currentSplat: Splat | null = null;
    let currentFrameIndex = -1;
    let sequenceLoading = false;
    let nextPendingFrame = -1;

    const waitForRender = () => new Promise<void>((resolve) => {
        const off = events.on('postrender', () => {
            off.off();
            resolve();
        });
    });

    const setFrame = async (frameIndex: number) => {
        if (frameIndex < 0 || frameIndex >= frames.length) return;
        if (frameIndex === currentFrameIndex && !sequenceLoading) return;

        if (sequenceLoading) {
            nextPendingFrame = frameIndex;
            return;
        }

        sequenceLoading = true;

        try {
            const gsplatData = frames[frameIndex];
            const displayName = `${sequenceFilename}-frame${frameIndex}.decoded.ply`;
            console.log('[VPCC][sequence] set frame', {
                frameIndex,
                splats: gsplatData.numSplats
            });

            const newSplat = await assetLoader.loadFromGSplatData(
                displayName,
                gsplatData,
                true
            );

            await scene.add(newSplat);

            if (currentSplat) {
                newSplat.move(
                    currentSplat.entity.getLocalPosition(),
                    currentSplat.entity.getLocalRotation(),
                    currentSplat.entity.getLocalScale()
                );
            }

            scene.forceRender = true;
            await waitForRender();

            const oldSplat = currentSplat;
            currentSplat = newSplat;
            currentFrameIndex = frameIndex;

            if (oldSplat) {
                scene.remove(oldSplat);
                oldSplat.destroy();
            }
        } finally {
            sequenceLoading = false;

            if (nextPendingFrame !== -1) {
                const pending = nextPendingFrame;
                nextPendingFrame = -1;
                await setFrame(pending);
            }
        }
    };

    events.on('vpccsequence.setFrames', async (payload: { frames: GSplatData[]; filename: string }) => {
        if (currentSplat) {
            scene.remove(currentSplat);
            currentSplat.destroy();
            currentSplat = null;
        }

        currentFrameIndex = -1;
        nextPendingFrame = -1;
        sequenceLoading = false;

        frames = payload.frames;
        sequenceFilename = payload.filename || 'vpcc-sequence';

        console.log('[VPCC][sequence] frames installed', {
            filename: sequenceFilename,
            frameCount: frames.length,
            frames: frames.map((frame, index) => ({
                index,
                splats: frame.numSplats
            }))
        });

        if (frames.length === 0) return;

        events.fire('timeline.setFrames', frames.length);
        events.fire('timeline.setFrame', 0);
        await setFrame(0);
    });

    events.on('timeline.frame', async (frameIndex: number) => {
        if (frames.length === 0) return;
        await setFrame(frameIndex);
    });

    events.function('vpccsequence.setFrameAsync', async (frameIndex: number): Promise<Splat | null> => {
        if (frameIndex < 0 || frameIndex >= frames.length) return null;
        if (frameIndex === currentFrameIndex && !sequenceLoading) return null;

        await setFrame(frameIndex);
        return currentSplat;
    });

    events.function('vpccsequence.getFrameCount', () => frames.length);
    events.function('vpccsequence.getCurrentFrame', () => currentFrameIndex);
};

export { registerVpccSequenceEvents };
